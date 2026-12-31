// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { issueAuthorization } from '../src/lib/authorization';
import { isLoopbackBase } from '../src/lib/endpoint';
import { gateCalls, parseRules, type GateEnvironment } from '../src/lib/policy';
import { MAX_SHELL_TIMEOUT_SECONDS, MIN_SHELL_TIMEOUT_SECONDS, sandboxStatus, shellTimeoutSeconds, shellTools } from '../src/tools/shell';
import type { SandboxKind } from '../src/lib/sandbox';
import { bwrapArguments, DEFAULT_SANDBOX_MODE, runCommand, sandboxAvailable, sandboxKind, sanitizedEnv, shellArgv, type SandboxOptions } from '../src/lib/sandbox';
import type { SessionPolicy, ToolCall, ToolSpec } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { fsTools } from '../src/tools/fs';
import { createTestKernel, useFakeModel } from '../src/testing';

const readTool: ToolSpec = {
	name: 'read_file',
	description: '',
	parameters: { type: 'object', properties: {} },
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: true,
	execute: async () => '',
};

const writeTool: ToolSpec = { ...readTool, name: 'write_file', capability: 'rw' };

const shellTool: ToolSpec = { ...readTool, name: 'run_shell', capability: 'shell_rw' };

const readonlyShellTool: ToolSpec = { ...readTool, name: 'run_shell_readonly', capability: 'shell_ro' };

const testShellTool: ToolSpec = { ...readTool, name: 'run_shell_test', capability: 'shell_test' };

const unsandboxedTool: ToolSpec = { ...readTool, name: 'run_shell_unsandboxed', capability: 'shell_rw' };

const lookup = (name: string): ToolSpec | undefined =>
	[readTool, writeTool, shellTool, readonlyShellTool, testShellTool, unsandboxedTool].find((tool) => tool.name === name);

const gateEnv = (
	sandbox: SandboxKind = 'bwrap',
	created?: ReadonlySet<string>,
	deletionStaysInside?: (target: string) => boolean,
): GateEnvironment => ({ sandbox, created, deletionStaysInside });

const policy = (patch: Partial<SessionPolicy> = {}): SessionPolicy => ({
	workMode: 'sw',
	approval: 'manual',
	dangerousCommands: 'ask',
	approvalResponse: 'ask',
	network: false,
	sandboxMode: DEFAULT_SANDBOX_MODE,
	workingDirectory: '/tmp/workspace',
	commandTimeout: 60,
	commandTimeoutOverride: false,
	denyReadPaths: [],
	model: 'auto',
	...patch,
});

const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: '1', name, arguments: JSON.stringify(args) });

/** Run a read-capability tool without a whole turn. */
function directToolContext(kernel: Awaited<ReturnType<typeof createTestKernel>>, callIds: readonly string[] = []) {
	const signal = new AbortController().signal;
	const sessionId = 'images';
	const batch = 0;
	return {
		sessionId,
		batch,
		authorization: issueAuthorization({ sessionId, batch, callIds }),
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		resolveReference: (path: string, options?: { range?: { start: number; end: number; unit: 'line' | 'page' } }) =>
			kernel.ctx.references.resolvePath(
				path,
				{
					workingDirectory: kernel.host.workspace(),
					sandboxMode: kernel.ctx.agent.policyFor().sandboxMode,
					denyReadPaths: kernel.ctx.agent.policyFor().denyReadPaths,
				},
				signal,
				options,
			),
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: {
			start: async () => ({ id: 't', command: '', cwd: '', startedAt: 0, output: '', exitCode: null }),
			read: () => '',
			stop: () => false,
			list: () => [],
		},
	};
}

suite('Comonad domain', () => {
	test('macOS uses the system sandbox before looking at potentially remote PATH entries', {
		skip: process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec'),
	}, t => {
		const path = process.env.PATH;
		const probe = t.mock.method(fs, 'accessSync');
		try {
			process.env.PATH = '/unavailable/automount:/usr/bin';
			assert.equal(sandboxKind(), 'macos');
			assert.deepEqual(probe.mock.calls.map(call => call.arguments[0]), ['/usr/bin/sandbox-exec']);
		} finally {
			if (path === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = path;
			}
		}
	});


	test('run_shell notes files its command creates and proves removals', async (t) => {
		// A brokered child may only ask for its outer capability; a full-access request is wider than
		// the test shell that hosts this suite. The host run still exercises the direct path.
		if (process.env.COMONAD_BROKER_SOCKET) {
			t.skip();
			return;
		}
		// This exercises provenance, not the sandbox: run it under the explicit full-access mode so a
		// Linux host with no bwrap can still execute the command.
		const kernel = await createTestKernel({ config: { sandboxMode: 'no-sandbox', network: true } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell');
			assert.ok(spec);
			const workspace = kernel.host.workspace();
			const noted: string[] = [];
			const notedDirs: string[] = [];
			const removed: string[] = [];
			const context = {
				...directToolContext(kernel),
				noteCreated: (path: string) => noted.push(path),
				noteCreatedDir: (path: string) => notedDirs.push(path),
				noteDeleted: (path: string) => removed.push(path),
			};
			const made = await spec.execute({ command: 'touch made.txt && echo hi > out.txt' }, context);
			assert.match(String(made), /exit_code: 0/, String(made));
			assert.deepStrictEqual(noted.map((path) => basename(path)).sort(), ['made.txt', 'out.txt']);
			// `mkdir -p` owns the highest new ancestor, so the whole new tree is provenance.
			const dirs = await spec.execute({ command: 'mkdir -p tree/deep && touch tree/deep/x.txt' }, context);
			assert.match(String(dirs), /exit_code: 0/, String(dirs));
			assert.deepStrictEqual(notedDirs, [join(workspace, 'tree')]);
			writeFileSync(join(workspace, 'user.txt'), 'x');
			await spec.execute({ command: 'rm -f made.txt user.txt' }, context);
			assert.deepStrictEqual(removed.map((path) => basename(path)).sort(), ['made.txt', 'user.txt']);
		} finally {
			await kernel.dispose();
		}
	});

	test('a model-chosen shell timeout is clamped, or replaced by the user override', () => {
		const base = policy();
		assert.strictEqual(shellTimeoutSeconds(base, 30), 30);
		assert.strictEqual(shellTimeoutSeconds(base, '45'), 45);
		assert.strictEqual(shellTimeoutSeconds(base, 1.5), 1.5, 'fractional seconds are honored');
		assert.strictEqual(shellTimeoutSeconds(base, 0), MIN_SHELL_TIMEOUT_SECONDS);
		assert.strictEqual(shellTimeoutSeconds(base, -5), MIN_SHELL_TIMEOUT_SECONDS);
		assert.strictEqual(shellTimeoutSeconds(base, 5000), MAX_SHELL_TIMEOUT_SECONDS);
		assert.strictEqual(shellTimeoutSeconds(base, Infinity), MAX_SHELL_TIMEOUT_SECONDS);
		assert.strictEqual(shellTimeoutSeconds(base, -Infinity), MIN_SHELL_TIMEOUT_SECONDS);
		assert.strictEqual(shellTimeoutSeconds(base), 60, 'an omitted timeout falls back to the setting');
		for (const junk of [null, '', 'soon', Number.NaN, true, {}, []]) {
			assert.strictEqual(shellTimeoutSeconds(base, junk), 60, `junk ${String(junk)} falls back`);
		}

		const pinned = policy({ commandTimeout: 90, commandTimeoutOverride: true });
		assert.strictEqual(shellTimeoutSeconds(pinned, 5), 90, 'the override ignores the model');
		assert.strictEqual(shellTimeoutSeconds(pinned), 90);
		assert.strictEqual(shellTimeoutSeconds(policy({ commandTimeout: 600 })), 600, 'the human value is not held to the model cap');
		assert.strictEqual(shellTimeoutSeconds(policy({ commandTimeout: Number.NaN })), 60, 'a corrupt stored policy reads as the default');
		const huge = shellTimeoutSeconds(policy({ commandTimeout: Number.MAX_SAFE_INTEGER }));
		assert.ok(Number.isFinite(huge) && huge <= Math.floor(0x7fff_ffff / 1000), 'a huge stored value stays inside setTimeout’s range');
	});

	test('both foreground shell tools accept a title and an optional timeout in seconds', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(shellTools);
			for (const name of ['run_shell', 'run_shell_readonly', 'run_shell_test']) {
				const spec = kernel.ctx.tools.get(name);
				assert.ok(spec, name);
				const properties = spec.parameters.properties as Record<string, { type?: string; minimum?: number; maximum?: number; description?: string }>;
				const timeout = properties.timeout;
				assert.deepStrictEqual(spec.parameters.required, ['command', 'description'], `${name} requires a command and its title`);
				assert.strictEqual(properties.description?.type, 'string');
				assert.match(String(properties.description?.description), /5–10 word/, 'the model is told what the title is for');
				assert.strictEqual(timeout?.type, 'number');
				assert.strictEqual(timeout?.minimum, MIN_SHELL_TIMEOUT_SECONDS);
				assert.strictEqual(timeout?.maximum, MAX_SHELL_TIMEOUT_SECONDS);
				assert.match(String(timeout?.description), /1–300/, 'the model is told the clamp');
			}
			const background = kernel.ctx.tools.get('start_shell');
			assert.ok(background);
			assert.deepStrictEqual(background.parameters.required, ['command', 'description'], 'start_shell takes a title too');
			assert.ok(!('timeout' in background.parameters.properties), 'start_shell has no deadline');
		} finally {
			await kernel.dispose();
		}
	});

	test('run_shell_test writes only its scratch directory', async (t) => {
		if (!sandboxAvailable()) {
			return t.skip('needs a usable OS sandbox');
		}
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(shellTools);
			const workspace = kernel.host.workspace();
			const scratch = join(kernel.host.storage.tmp, 'shell', 'test');
			const context = { ...directToolContext(kernel, ['t']), scratchDirectory: scratch };
			const command = (text: string): ToolCall => ({ id: 't', name: 'run_shell_test', arguments: JSON.stringify({ command: text, description: 'test' }) });

			const wrote = await kernel.ctx.tools.invoke(command('printf hi > "$COMONAD_SCRATCH/out.txt"'), context);
			assert.strictEqual(wrote.isError, false, wrote.content);
			assert.match(wrote.content, /exit_code: 0/);
			assert.match(wrote.content, /scratch: /, 'the model is told where the output went');
			assert.strictEqual(readFileSync(join(scratch, 'out.txt'), 'utf8'), 'hi');

			const denied = await kernel.ctx.tools.invoke(command(`printf no > ${JSON.stringify(join(workspace, 'blocked.txt'))}`), context);
			assert.match(denied.content, /exit_code: [1-9]/);
			assert.ok(!existsSync(join(workspace, 'blocked.txt')), 'the workspace stayed read-only');
		} finally {
			await kernel.dispose();
		}
	});

	test('run_shell writes its workspace through the broker', async (t) => {
		if (!sandboxAvailable()) {
			return t.skip('needs a usable OS sandbox');
		}
		const kernel = await createTestKernel({ config: { sandboxMode: 'workspace-write', network: true } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell');
			assert.ok(spec);
			const workspace = kernel.host.workspace();
			const result = await spec.execute({ command: 'printf hi > made.txt' }, directToolContext(kernel));
			const content = typeof result === 'string' ? result : result.content;
			assert.match(content, /exit_code: 0/, content);
			assert.strictEqual(readFileSync(join(workspace, 'made.txt'), 'utf8'), 'hi');
		} finally {
			await kernel.dispose();
		}
	});

	test('run_shell kills a command that outlives the model-chosen timeout', async (t) => {
		if (process.env.COMONAD_BROKER_SOCKET) {
			t.skip();
			return;
		}
		// As above: this checks the deadline, and full access keeps it runnable without an OS sandbox.
		const kernel = await createTestKernel({ config: { sandboxMode: 'no-sandbox', network: true } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell');
			assert.ok(spec);
			const started = Date.now();
			const result = await spec.execute({ command: 'sleep 5', timeout: 1 }, directToolContext(kernel));
			assert.match(String(result), /timed_out: true/, String(result));
			assert.ok(Date.now() - started < 4000, 'the command was killed at the requested deadline, not the fallback');
		} finally {
			await kernel.dispose();
		}
	});

	test('No sandbox refuses a writable shell when network is off', async () => {
		const kernel = await createTestKernel({ config: { sandboxMode: 'no-sandbox', network: false, mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell');
			assert.ok(spec);
			const result = String(await spec.execute({ command: 'echo hi', description: 'Print hi' }, directToolContext(kernel)));
			assert.match(result, /network access policy/);
		} finally {
			await kernel.dispose();
		}
	});

	test('bwrap masks a directory before its children and still hides adjacent files', () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'comonad-mask-')));
		try {
			const dir = join(root, 'vault');
			const child = join(dir, 'key');
			const file = join(root, 'vault.json');
			mkdirSync(dir);
			writeFileSync(child, 'hidden');
			writeFileSync(file, 'hidden');
			const args = bwrapArguments('bwrap', ['true'], root, {
				sandboxMode: 'workspace-write', network: false, denyReadPaths: [child, file, dir, dir], timeoutMs: 1000,
			});
			const offset = args.indexOf(dir) - 1;
			assert.deepStrictEqual(args.slice(offset, offset + 7), ['--tmpfs', dir, '--remount-ro', dir, '--ro-bind', '/dev/null', file]);
			assert.ok(!args.includes(child));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('run_shell_readonly can read a public file but no denied files or subtrees', async (t) => {
		if (!sandboxAvailable() || process.env.COMONAD_BROKER_SOCKET) {
			return t.skip('needs a usable, non-nested OS sandbox');
		}
		const kernel = await createTestKernel({ config: { denyReadPaths: ['credentials.json', 'vault'], sandboxMode: 'workspace-write' } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell_readonly');
			assert.ok(spec);
			const workspace = kernel.host.workspace();
			mkdirSync(join(workspace, 'vault'));
			writeFileSync(join(workspace, 'vault', 'key'), 'SECRET=tree-hidden\n');
			writeFileSync(join(workspace, 'public.txt'), 'visible-file\n');
			writeFileSync(join(workspace, 'credentials.json'), 'SECRET=shell-hidden\n');
			const result = String(await spec.execute({ command: 'cat credentials.json vault/key public.txt', description: 'Check visibility' }, directToolContext(kernel)));
			assert.match(result, /visible-file/);
			assert.doesNotMatch(result, /shell-hidden|tree-hidden/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a later turn removes a file an earlier turn created without asking', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept', checkpoints: false } });
		try {
			await kernel.ctx.plugin(fsTools);
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'run_shell',
				description: 'test shell',
				capability: 'shell_rw',
				needsNetwork: false,
				needsWorkspace: true,
				parameters: objectSchema({ command: { type: 'string' } }, ['command']),
				execute: async () => {
					ran += 1;
					return 'ok';
				},
			});
			let calls = 0;
			useFakeModel(kernel, {
				name: 'created-delete',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'tool') {
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					calls += 1;
					const toolCall: ToolCall =
						calls === 1
							? { id: 'w', name: 'write_file', arguments: JSON.stringify({ path: 'made.txt', content: 'probe' }) }
							: { id: 'r', name: 'run_shell', arguments: JSON.stringify({ command: 'rm -f made.txt' }) };
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
				},
			});
			const workspace = kernel.host.workspace();
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'make it', surface: 'test' });
			assert.ok(existsSync(join(workspace, 'made.txt')), 'the first turn wrote the file');
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'clean it', surface: 'test' });
			assert.strictEqual(ran, 1, 'the owned rm reached the tool without an approval');
		} finally {
			await kernel.dispose();
		}
	});

	test('a command that creates and removes the same new path needs no approval', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept', checkpoints: false } });
		try {
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'run_shell',
				description: 'test shell',
				capability: 'shell_rw',
				needsNetwork: false,
				needsWorkspace: true,
				parameters: objectSchema({ command: { type: 'string' } }, ['command']),
				execute: async () => {
					ran += 1;
					return 'ok';
				},
			});
			useFakeModel(kernel, {
				name: 'same-command',
				async chat(request) {
					if (request.messages[request.messages.length - 1]?.role === 'tool') {
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const toolCall: ToolCall = {
						id: 'r',
						name: 'run_shell',
						arguments: JSON.stringify({ command: 'touch probe.txt && rm -f probe.txt' }),
					};
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'probe and clean', surface: 'test' });
			assert.strictEqual(ran, 1, 'the same-command create+delete reached the tool');
		} finally {
			await kernel.dispose();
		}
	});

	test('the journal backfills provenance for a file written before the session tracked it', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept', checkpoints: true } });
		try {
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'run_shell',
				description: 'test shell',
				capability: 'shell_rw',
				needsNetwork: false,
				needsWorkspace: true,
				parameters: objectSchema({ command: { type: 'string' } }, ['command']),
				execute: async () => {
					ran += 1;
					return 'ok';
				},
			});
			useFakeModel(kernel, {
				name: 'backfill',
				async chat(request) {
					if (request.messages[request.messages.length - 1]?.role === 'tool') {
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const toolCall: ToolCall = { id: 'r', name: 'run_shell', arguments: JSON.stringify({ command: 'rm -f legacy.txt' }) };
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
				},
			});
			const workspace = kernel.host.workspace();
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.checkpoints.record(workspace, session.id, 0, 'legacy.txt', null, '0000000000000000000000000000000000000000');
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'remove it', surface: 'test' });
			assert.strictEqual(ran, 1, 'the journal restored the created path');
		} finally {
			await kernel.dispose();
		}
	});

	test('dangerous commands confirm, and an unsandboxed tool needs the full-access mode', () => {
		const rules = { allow: [], ask: [], deny: [] };
		const accepted = policy({ approval: 'universal_accept', workMode: 'aw' });
		assert.strictEqual(gateCalls([call('run_shell', { command: 'npm test' })], lookup, accepted, rules, gateEnv()).decision, 'allow');
		const dangerous = gateCalls([call('run_shell', { command: 'rm -rf build' })], lookup, accepted, rules, gateEnv());
		assert.strictEqual(dangerous.decision, 'confirm');
		assert.match(dangerous.reason, /dangerous/);
		assert.strictEqual(dangerous.escalated, true);
		// A tool that runs outside the OS sandbox cannot satisfy a sandboxed mode.
		const refused = gateCalls([call('run_shell_unsandboxed', { command: 'ls' })], lookup, accepted, rules, gateEnv());
		assert.strictEqual(refused.decision, 'reject');
		assert.match(refused.reason, /No sandbox/);
		const full = policy({ approval: 'universal_accept', workMode: 'aw', sandboxMode: 'no-sandbox' as const });
		assert.strictEqual(gateCalls([call('run_shell_unsandboxed', { command: 'ls' })], lookup, full, rules, gateEnv()).decision, 'allow');
	});

	test('llm_review lets an independent model answer a dangerous confirmation', async () => {
		const kernel = await createTestKernel({
			config: { mode: 'aw', approval: 'universal_accept', dangerousCommands: 'llm_review', checkpoints: false },
		});
		try {
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'run_shell',
				description: 'test shell',
				capability: 'shell_rw',
				needsNetwork: false,
				needsWorkspace: true,
				parameters: objectSchema({ command: { type: 'string' } }, ['command']),
				execute: async () => {
					ran += 1;
					return 'ok';
				},
			});
			let approvals = 0;
			let reviews = 0;
			kernel.ctx.on('approval/request', () => {
				approvals += 1;
				return 'deny';
			});
			useFakeModel(kernel, {
				name: 'danger-review-allow',
				async chat(request) {
					if (request.messages[0]?.content.includes('independent safety reviewer')) {
						reviews += 1;
						return { message: { role: 'assistant', content: '{"allow":true,"reason":"a build scratch path"}' } };
					}
					if (request.messages[request.messages.length - 1]?.role === 'tool') {
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const toolCall: ToolCall = {
						id: 'r',
						name: 'run_shell',
						arguments: JSON.stringify({ command: 'rm -rf probe' }),
					};
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'clean probe', surface: 'test' });
			assert.strictEqual(reviews, 1, 'the reviewer was asked once');
			assert.strictEqual(approvals, 0, 'the reviewer answered without a surface');
			assert.strictEqual(ran, 1, 'the approved command ran');
			const recent = kernel.ctx.decisions.recent(1)[0];
			const view = recent ? kernel.ctx.decisions.reconstruct(recent.call_id) : undefined;
			assert.ok(view?.nodes.some((node) => node.layer === 'danger-review' && node.decision === 'allow'), 'the trace records the reviewer');
		} finally {
			await kernel.dispose();
		}
	});

	test('an llm_review decline falls back to the user with the reviewer reason', async () => {
		const kernel = await createTestKernel({
			config: { mode: 'aw', approval: 'universal_accept', dangerousCommands: 'llm_review', checkpoints: false },
		});
		try {
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'run_shell',
				description: 'test shell',
				capability: 'shell_rw',
				needsNetwork: false,
				needsWorkspace: true,
				parameters: objectSchema({ command: { type: 'string' } }, ['command']),
				execute: async () => {
					ran += 1;
					return 'ok';
				},
			});
			let asked: string | undefined;
			kernel.ctx.on('approval/request', (request) => {
				asked = request.reason;
				return 'deny';
			});
			useFakeModel(kernel, {
				name: 'danger-review-decline',
				async chat(request) {
					if (request.messages[0]?.content.includes('independent safety reviewer')) {
						return {
							message: { role: 'assistant', content: '{"allow":false,"reason":"it deletes a path I cannot verify"}' },
						};
					}
					if (request.messages[request.messages.length - 1]?.role === 'tool') {
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const toolCall: ToolCall = { id: 'r', name: 'run_shell', arguments: JSON.stringify({ command: 'rm -rf probe' }) };
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'clean probe', surface: 'test' });
			assert.strictEqual(ran, 0, 'a declined command does not run');
			assert.match(asked ?? '', /independent review declined/);
			assert.match(asked ?? '', /cannot verify/);
		} finally {
			await kernel.dispose();
		}
	});

	test('an unavailable reviewer falls back to the user', async () => {
		const kernel = await createTestKernel({
			config: { mode: 'aw', approval: 'universal_accept', dangerousCommands: 'llm_review', checkpoints: false },
		});
		try {
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'run_shell',
				description: 'test shell',
				capability: 'shell_rw',
				needsNetwork: false,
				needsWorkspace: true,
				parameters: objectSchema({ command: { type: 'string' } }, ['command']),
				execute: async () => {
					ran += 1;
					return 'ok';
				},
			});
			let asked: string | undefined;
			kernel.ctx.on('approval/request', (request) => {
				asked = request.reason;
				return 'deny';
			});
			useFakeModel(kernel, {
				name: 'danger-review-unavailable',
				async chat(request) {
					if (request.messages[0]?.content.includes('independent safety reviewer')) {
						throw new Error('review exploded');
					}
					if (request.messages[request.messages.length - 1]?.role === 'tool') {
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const toolCall: ToolCall = { id: 'r', name: 'run_shell', arguments: JSON.stringify({ command: 'rm -rf probe' }) };
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'clean probe', surface: 'test' });
			assert.strictEqual(ran, 0);
			assert.match(asked ?? '', /independent review unavailable/);
			assert.match(asked ?? '', /review exploded/);
		} finally {
			await kernel.dispose();
		}
	});

	test('dangerous-command allow and never skip the reviewer and the surface', async () => {
		for (const [dangerousCommands, approvalResponse, runExpected] of [
			['allow', 'ask', 1],
			['llm_review', 'never', 0],
		] as const) {
			const kernel = await createTestKernel({
				config: { mode: 'aw', approval: 'universal_accept', dangerousCommands, approvalResponse, checkpoints: false },
			});
			try {
				let ran = 0;
				let approvals = 0;
				let reviews = 0;
				kernel.ctx.tools.register({
					name: 'run_shell',
					description: 'test shell',
					capability: 'shell_rw',
					needsNetwork: false,
					needsWorkspace: true,
					parameters: objectSchema({ command: { type: 'string' } }, ['command']),
					execute: async () => {
						ran += 1;
						return 'ok';
					},
				});
				kernel.ctx.on('approval/request', () => {
					approvals += 1;
					return 'deny';
				});
				useFakeModel(kernel, {
					name: `danger-${dangerousCommands}-${approvalResponse}`,
					async chat(request) {
						if (request.messages[0]?.content.includes('independent safety reviewer')) {
							reviews += 1;
							return { message: { role: 'assistant', content: '{"allow":false,"reason":"declined"}' } };
						}
						if (request.messages[request.messages.length - 1]?.role === 'tool') {
							return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
						}
						const toolCall: ToolCall = { id: 'r', name: 'run_shell', arguments: JSON.stringify({ command: 'rm -rf probe' }) };
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					},
				});
				await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'clean probe', surface: 'test' });
				assert.strictEqual(ran, runExpected, `${dangerousCommands}/${approvalResponse}: run count`);
				assert.strictEqual(approvals, 0, `${dangerousCommands}/${approvalResponse}: no surface`);
				assert.strictEqual(reviews, dangerousCommands === 'llm_review' ? 1 : 0, `${dangerousCommands}/${approvalResponse}: review count`);
			} finally {
				await kernel.dispose();
			}
		}
	});

	test('no OS sandbox refuses shell calls unless the full-access mode is chosen', () => {
		const rules = { allow: [], ask: [], deny: [] };
		const accepted = policy({ approval: 'universal_accept', workMode: 'aw' });
		for (const name of ['run_shell', 'run_shell_readonly', 'run_shell_unsandboxed']) {
			const result = gateCalls([call(name, { command: 'ls' })], lookup, accepted, rules, gateEnv('none'));
			assert.strictEqual(result.decision, 'reject', name);
			assert.match(result.reason, /needs an OS sandbox/, name);
		}
		// The test shell cannot be enforced without one either.
		const testShell = gateCalls([call('run_shell_test', { command: 'npm test' })], lookup, accepted, rules, gateEnv('none'));
		assert.strictEqual(testShell.decision, 'reject');
		assert.match(testShell.reason, /needs an OS sandbox/);
		// A read needs no shell sandbox and keeps the policy's decision.
		assert.strictEqual(gateCalls([call('read_file', { path: 'a.ts' })], lookup, accepted, rules, gateEnv('none')).decision, 'allow');
		// The explicit full-access mode is the one way to run a writable command on such a host; the
		// network policy still has to be one the host can keep.
		const full = policy({ approval: 'universal_accept', workMode: 'aw', sandboxMode: 'no-sandbox' as const, network: true });
		assert.strictEqual(gateCalls([call('run_shell', { command: 'ls' })], lookup, full, rules, gateEnv('none')).decision, 'allow');
		const offline = gateCalls(
			[call('run_shell', { command: 'ls' })],
			lookup,
			policy({ approval: 'universal_accept', workMode: 'aw', sandboxMode: 'no-sandbox' as const }),
			rules,
			gateEnv('none'),
		);
		assert.strictEqual(offline.decision, 'reject');
		assert.match(offline.reason, /network access policy/);
		// The read-only and test shells promise an enforced view, so even full access cannot run them.
		const readonly = gateCalls([call('run_shell_readonly', { command: 'ls' })], lookup, full, rules, gateEnv('none'));
		assert.strictEqual(readonly.decision, 'reject');
		assert.match(readonly.reason, /keep the shell read-only/);
		const testShellFull = gateCalls([call('run_shell_test', { command: 'npm test' })], lookup, full, rules, gateEnv('none'));
		assert.strictEqual(testShellFull.decision, 'reject');
		assert.match(testShellFull.reason, /keep the workspace read-only/);
		assert.strictEqual(gateCalls([call('run_shell', { command: 'ls' })], lookup, accepted, rules, gateEnv('bwrap')).decision, 'allow');
		const openOffline = policy({ approval: 'universal_accept', workMode: 'aw', sandboxMode: 'no-sandbox' as const, network: false });
		const openOfflineShell = gateCalls([call('run_shell', { command: 'ls' })], lookup, openOffline, rules, gateEnv('bwrap'));
		assert.strictEqual(openOfflineShell.decision, 'reject', 'No sandbox cannot enforce network-off for a writable shell');
		assert.match(openOfflineShell.reason, /network access policy/);
		assert.strictEqual(
			gateCalls([call('run_shell_readonly', { command: 'ls' })], lookup, openOffline, rules, gateEnv('bwrap')).decision,
			'allow',
			'a read-only shell still wraps, so network-off can be enforced',
		);
		// The capability check runs before the rules, so an ask rule cannot turn it into a prompt.
		const asked = gateCalls([call('run_shell', { command: 'ls' })], lookup, accepted, parseRules({ ask: ['run_shell'] }), gateEnv('none'));
		assert.strictEqual(asked.decision, 'reject');
	});

	test('an explicit allow rule cannot override an unenforceable sandbox', () => {
		const rules = parseRules({ allow: ['run_shell(ls:*)'] });
		const accepted = policy({ approval: 'universal_accept', workMode: 'aw' });
		assert.strictEqual(gateCalls([call('run_shell', { command: 'ls -la' })], lookup, accepted, rules, gateEnv('none')).decision, 'reject');
		const full = policy({ approval: 'universal_accept', workMode: 'aw', sandboxMode: 'no-sandbox' as const, network: true });
		assert.strictEqual(gateCalls([call('run_shell', { command: 'ls -la' })], lookup, full, rules, gateEnv('none')).decision, 'allow');
	});

	test('a user allow rule runs before the tool approval policy', () => {
		const rejected = policy({ approval: 'universal_reject', workMode: 'aw' });
		const rules = parseRules({ allow: ['read_file(a.ts)'] });
		assert.strictEqual(gateCalls([call('read_file', { path: 'a.ts' })], lookup, rejected, rules, gateEnv()).decision, 'allow');
		assert.strictEqual(gateCalls([call('read_file', { path: 'b.ts' })], lookup, rejected, rules, gateEnv()).decision, 'reject');
		const asked = gateCalls([call('read_file', { path: 'a.ts' })], lookup, rejected, parseRules({ ask: ['read_file'] }), gateEnv());
		assert.strictEqual(asked.decision, 'confirm', 'an ask rule also runs before the policy');
		assert.strictEqual(asked.escalated, true);
		assert.strictEqual(
			gateCalls([call('run_shell', { command: 'sudo rm -rf /' })], lookup, rejected, { allow: [], ask: [], deny: [] }, gateEnv()).decision,
			'reject',
		);
	});

	test('ordinary confirmations are not escalated', () => {
		const result = gateCalls([call('write_file', { path: 'a.ts' })], lookup, policy(), { allow: [], ask: [], deny: [] }, gateEnv());
		assert.strictEqual(result.decision, 'confirm');
		assert.strictEqual(result.escalated, undefined);
	});

	test('the test shell is gated like a write and never runs without an OS sandbox', () => {
		const rules = { allow: [], ask: [], deny: [] };
		const testCall = call('run_shell_test', { command: 'npm test' });
		// sw grants it; ro does not.
		assert.strictEqual(
			gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'universal_accept' }), rules, gateEnv()).decision,
			'allow',
		);
		assert.strictEqual(
			gateCalls([testCall], lookup, policy({ workMode: 'ro', approval: 'universal_accept' }), rules, gateEnv()).decision,
			'reject',
		);
		// It is not a read-only default: the whitelist asks, the blacklist rejects, and an explicit
		// allow rule is what makes it run without a prompt.
		assert.strictEqual(gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'whitelist_accept' }), rules, gateEnv()).decision, 'confirm');
		assert.strictEqual(gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'blacklist_reject' }), rules, gateEnv()).decision, 'reject');
		assert.strictEqual(
			gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'whitelist_accept' }), parseRules({ allow: ['run_shell_test(npm test:*)'] }), gateEnv())
				.decision,
			'allow',
		);
		// A rule the user wrote to ask about is escalated so a subagent cannot answer it by delegation.
		const asked = gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'universal_accept' }), parseRules({ ask: ['run_shell_test'] }), gateEnv());
		assert.strictEqual(asked.decision, 'confirm');
		assert.strictEqual(asked.escalated, true);
		// The sandbox check cannot be turned off by a setting or a rule.
		assert.strictEqual(
			gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'universal_accept' }), parseRules({ allow: ['run_shell_test'] }), gateEnv('none'))
				.decision,
			'reject',
		);
		// Its scratch must be writable, so a mode that refuses every write rules it out too.
		for (const sandboxMode of ['read-only', 'workspace-read'] as const) {
			const result = gateCalls([testCall], lookup, policy({ workMode: 'sw', approval: 'universal_accept', sandboxMode }), rules, gateEnv());
			assert.strictEqual(result.decision, 'reject', sandboxMode);
			assert.match(result.reason, /needs a writable scratch tree/, sandboxMode);
		}
	});

	test('loopback model endpoints are recognized', () => {
		for (const base of ['http://localhost:11434/v1', 'https://127.0.0.1:8443', 'http://[::1]:8080', 'foo.localhost', 'localhost:8080']) {
			assert.ok(isLoopbackBase(base), base);
		}
		for (const base of ['https://api.deepseek.com', 'http://0.0.0.0:11434', 'http://192.168.1.2:8080', '', undefined, 'not a url ://']) {
			assert.ok(!isLoopbackBase(base), String(base));
		}
	});

	test('sandboxStatus names the engine and mode', () => {
		assert.match(sandboxStatus('workspace-write', 'bwrap'), /sandbox: bwrap/);
		assert.match(sandboxStatus('workspace-write', 'macos'), /sandbox: sandbox-exec/);
		assert.match(sandboxStatus('workspace-read', 'none'), /no OS sandbox available/);
		assert.match(sandboxStatus('workspace-read', 'bwrap'), /Workspace read: workspace reads, no writes/);
		assert.match(sandboxStatus('workspace-write', 'bwrap'), /all reads, workspace writes/);
		assert.match(sandboxStatus('no-sandbox', 'bwrap'), /unconfined · No sandbox: all reads, all writes/);
		assert.doesNotMatch(sandboxStatus('no-sandbox', 'macos'), /sandbox-exec/);
	});

	test('No sandbox with network on runs unconfined; narrowed calls still wrap', async (t) => {
		if (!sandboxAvailable() || process.env.COMONAD_BROKER_SOCKET) {
			return t.skip('needs a usable, non-nested OS sandbox');
		}
		const root = mkdtempSync(join(tmpdir(), 'comonad-unconfined-'));
		try {
			const open: SandboxOptions = { sandboxMode: 'no-sandbox', network: true, denyReadPaths: [], timeoutMs: 10_000 };
			const marker = await runCommand(shellArgv('printf %s "${COMONAD_SANDBOX_ACTIVE-}"'), root, open);
			assert.strictEqual(marker.code, 0, marker.stderr);
			assert.strictEqual(marker.stdout, '', 'an unconfined child is not marked sandboxed');

			const confined = await runCommand(shellArgv('printf %s "${COMONAD_SANDBOX_ACTIVE-}"'), root, {
				...open,
				sandboxMode: 'workspace-write',
			});
			assert.strictEqual(confined.stdout, '1', 'workspace-write still wraps');

			const readonly = await runCommand(shellArgv('printf %s "${COMONAD_SANDBOX_ACTIVE-}"'), root, { ...open, write: 'none' });
			assert.strictEqual(readonly.stdout, '1', 'a read-only call in No sandbox still wraps');

			const scratch = join(root, 'scratch');
			mkdirSync(scratch);
			const tested = await runCommand(shellArgv('printf %s "${COMONAD_SANDBOX_ACTIVE-}"'), root, {
				...open,
				write: 'scratch',
				scratch,
			});
			assert.strictEqual(tested.stdout, '1', 'a test shell in No sandbox still wraps');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('No sandbox lets Apple Events leave the process', async (t) => {
		if (process.platform !== 'darwin' || sandboxKind() !== 'macos') {
			t.skip();
			return;
		}
		const result = await runCommand(
			['/usr/bin/osascript', '-e', 'tell application "Finder" to get name'],
			tmpdir(),
			{ sandboxMode: 'no-sandbox', network: true, denyReadPaths: [], timeoutMs: 10_000 },
		);
		if (result.code !== 0 && /not authori[sz]ed|-1743|User canceled|Application isn't running/i.test(`${result.stderr}${result.stdout}`)) {
			t.skip();
			return;
		}
		assert.doesNotMatch(`${result.stderr}${result.stdout}`, /-10004/);
		assert.strictEqual(result.code, 0, result.stderr);
	});

	test('child environments exclude custom variables, SSH access and private git identity', () => {
		const prior = { ssh: process.env.SSH_AUTH_SOCK, author: process.env.GIT_AUTHOR_NAME };
		process.env.COMONAD_TEST_API_KEY = 'sk-x';
		process.env.COMONAD_TEST_TOKEN = 't';
		process.env.COMONAD_TEST_SECRET = 's';
		process.env.COMONAD_TEST_PLAIN = 'visible';
		process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
		process.env.GIT_AUTHOR_NAME = 'A User';
		try {
			const env = sanitizedEnv();
			assert.ok(!('COMONAD_TEST_API_KEY' in env));
			assert.ok(!('COMONAD_TEST_TOKEN' in env));
			assert.ok(!('COMONAD_TEST_SECRET' in env));
			assert.strictEqual(env.COMONAD_TEST_PLAIN, undefined);
			assert.strictEqual(env.SSH_AUTH_SOCK, undefined);
			assert.strictEqual(env.GIT_AUTHOR_NAME, undefined);
			assert.strictEqual(env.PATH, process.env.PATH);
			assert.strictEqual(sanitizedEnv({ COMONAD_TEST_PLAIN: 'explicit' }).COMONAD_TEST_PLAIN, 'explicit');
		} finally {
			delete process.env.COMONAD_TEST_API_KEY;
			delete process.env.COMONAD_TEST_TOKEN;
			delete process.env.COMONAD_TEST_SECRET;
			delete process.env.COMONAD_TEST_PLAIN;
			if (prior.ssh === undefined) {
				delete process.env.SSH_AUTH_SOCK;
			} else {
				process.env.SSH_AUTH_SOCK = prior.ssh;
			}
			if (prior.author === undefined) {
				delete process.env.GIT_AUTHOR_NAME;
			} else {
				process.env.GIT_AUTHOR_NAME = prior.author;
			}
		}
	});
});
