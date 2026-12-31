// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from 'cordis';
import { brokerFromEnv } from '../src/lib/broker-client';
import { brokerCapabilityFor, checkBrokerRequest, gitReadArgv, type BrokerExecRequest, type BrokerHandle } from '../src/lib/broker-protocol';
import { sandboxAvailable, sandboxNested } from '../src/lib/sandbox';
import { realPathFor } from '../src/lib/scratch';
import type { ToolContext } from '../src/lib/types';
import { LocalExecutionHost } from '../src/lib/local-execution';
import { Broker } from '../src/services/broker';
import { shellTools } from '../src/tools/shell';
import { createTestKernel } from '../src/testing';
import { gitDiff } from '../src/tools/workspace';

function policy(workingDirectory: string, denyReadPaths: string[] = []): ToolContext {
	return {
		policy: { workingDirectory, sandboxMode: 'workspace-write', denyReadPaths },
		signal: new AbortController().signal,
	} as ToolContext;
}

function capability(workspace: string, scratch: string) {
	return {
		sessionId: 'test',
		rootSessionId: 'test',
		workspace,
		scratch,
		sandboxMode: 'workspace-write' as const,
		write: 'scratch' as const,
		network: true,
		denyReadPaths: ['outer.txt'],
	};
}

async function nested<T>(endpoint: BrokerHandle | undefined, action: () => Promise<T>): Promise<T> {
	const keys = ['COMONAD_SANDBOX_ACTIVE', 'COMONAD_BROKER_SOCKET', 'COMONAD_BROKER_TOKEN'];
	const before = keys.map((key) => process.env[key]);
	try {
		process.env.COMONAD_SANDBOX_ACTIVE = '1';
		if (endpoint) {
			process.env.COMONAD_BROKER_SOCKET = endpoint.socket;
			process.env.COMONAD_BROKER_TOKEN = endpoint.token;
		} else {
			delete process.env.COMONAD_BROKER_SOCKET;
			delete process.env.COMONAD_BROKER_TOKEN;
		}
		return await action();
	} finally {
		keys.forEach((key, index) => {
			if (before[index] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = before[index];
			}
		});
	}
}

suite('Nested git_diff', () => {
	test('a nested process cannot fall back to a direct Git command without a broker', async () => {
		await nested(undefined, () => assert.rejects(gitDiff.execute({}, policy(tmpdir())), /NestedSandboxUnsupported/));
	});

	test('the broker retains both deny lists and accepts only fixed read-only Git operations', () => {
		const root = realPathFor(tmpdir());
		const cap = brokerCapabilityFor(capability(root, root));
		const command = { git: 'staged' as const, excludes: [":(exclude)quote's name"], denyReadPaths: [join(root, 'inner.txt')] };
		const request: BrokerExecRequest = {
			type: 'exec', tool: 'run_shell_readonly', command, workspace: root, cwd: root, mode: 'workspace-read',
		};
		const decision = checkBrokerRequest(cap, request);
		assert.ok(decision.ok);
		assert.strictEqual(decision.options.network, false);
		assert.strictEqual(decision.options.write, 'none');
		assert.strictEqual(decision.options.sandboxMode, 'workspace-read');
		assert.strictEqual(decision.child.network, false);
		assert.strictEqual(decision.child.read, 'workspace');
		assert.deepStrictEqual(decision.options.denyReadPaths, [join(root, 'outer.txt'), join(root, 'inner.txt')]);
		const argv = gitReadArgv(command, root, decision.options.denyReadPaths);
		assert.strictEqual(argv[0], 'git');
		assert.ok(argv.includes('--cached'));
		assert.ok(argv.includes(":(exclude)quote's name"));
		assert.ok(argv.includes(':(exclude,literal)outer.txt'));
		assert.ok(argv.includes(':(exclude,literal)inner.txt'));
		assert.strictEqual(checkBrokerRequest(cap, { ...request, tool: 'run_shell' }).ok, false);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, mode: 'workspace-write' }).ok, false);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, command: { ...command, excludes: ['--help'] } }).ok, false);
	});

	test('an authenticated broker runs Git without exposing either side’s denied staged contents', async t => {
		if (brokerFromEnv() || sandboxNested() || !sandboxAvailable()) {
			return t.skip('needs a local OS sandbox');
		}
		const root = mkdtempSync(join(tmpdir(), 'git-'));
		const project = join(root, "quoted 'work'");
		const scratch = join(root, 's');
		const ctx = new Context();
		ctx.provide('host', {} as Context['host']);
		const row = ctx.plugin(Broker);
		try {
			await row;
			mkdirSync(project);
			mkdirSync(scratch);
			const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' });
			git('init', '--quiet');
			writeFileSync(join(project, 'outer.txt'), 'hidden-outer\n');
			writeFileSync(join(project, "inner's file.txt"), 'hidden-inner\n');
			writeFileSync(join(project, 'allowed.txt'), 'visible\n');
			git('add', '.');
			const endpoint = await ctx.broker.open(capability(project, scratch));
			const tool = policy(project, ["inner's file.txt"]);
			const result = String(await nested(endpoint, () => gitDiff.execute({ staged: true }, tool)));
			assert.match(result, /\+visible/);
			assert.doesNotMatch(result, /outer|inner|hidden/);
			await assert.rejects(
				nested({ socket: endpoint.socket, token: 'invalid' }, () => gitDiff.execute({}, tool)),
				/unknown, expired|invalid token/i,
			);
		} finally {
			await row.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

suite('Nested shell execution', () => {
	test('the broker intersects read, write, network and deny policies at every depth', () => {
		const root = realPathFor(tmpdir());
		const scratch = join(root, 'scratch');
		const cap = brokerCapabilityFor(capability(root, scratch));
		const request: BrokerExecRequest = {
			type: 'exec', tool: 'run_shell_readonly', command: 'printf ready', workspace: root, cwd: root,
			mode: 'workspace-only', network: false, denyReadPaths: [join(root, 'inner.txt')],
			env: { HOME: scratch, LANG: 'C', VSCODE_TEST_OPTIONS: 'editor-only', DISPLAY: ':7', XAUTHORITY: 'private' },
		};
		const decision = checkBrokerRequest(cap, request);
		assert.ok(decision.ok);
		assert.deepStrictEqual(decision.options.extraEnv, { HOME: scratch, LANG: 'C' });
		assert.strictEqual(checkBrokerRequest(cap, { ...request, tool: 'vscodeTest' } as unknown as BrokerExecRequest).ok, false);
		assert.strictEqual(decision.options.network, false);
		assert.strictEqual(decision.options.sandboxMode, 'workspace-read');
		assert.strictEqual(decision.options.write, 'none');
		assert.strictEqual(decision.child.read, 'workspace');
		assert.strictEqual(decision.child.writeScope, 'none');
		assert.deepStrictEqual(decision.options.denyReadPaths, [join(root, 'outer.txt'), join(root, 'inner.txt')]);
		const child = checkBrokerRequest(decision.child, {
			...request, mode: 'workspace-read', network: true, denyReadPaths: [],
		});
		assert.ok(child.ok);
		assert.strictEqual(child.options.network, false);
		assert.deepStrictEqual(child.options.denyReadPaths, decision.options.denyReadPaths);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, denyReadPaths: ['relative.txt'] }).ok, false);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, cwd: scratch }).ok, false);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, scratch: join(root, '..') }).ok, false);
		const testShell = checkBrokerRequest(cap, {
			...request, tool: 'run_shell_test', network: true, scratch: join(scratch, 'inner'),
		});
		assert.ok(testShell.ok);
		assert.deepStrictEqual(testShell.options.extraEnv, { LANG: 'C' });
		assert.strictEqual(testShell.options.sandboxMode, 'workspace-only');
		assert.strictEqual(testShell.options.write, 'scratch');
		assert.strictEqual(testShell.options.network, true);
		assert.strictEqual(testShell.child.tools.has('vscodeTest'), false);
	});

	test('an authenticated nested tool spawns through the host with the inner restrictions', async t => {
		if (brokerFromEnv() || sandboxNested() || !sandboxAvailable()) {
			return t.skip('needs a local OS sandbox');
		}
		const kernel = await createTestKernel({ config: { providers: {} } });
		const scratch = mkdtempSync(join(tmpdir(), 'br-'));
		try {
			const execution = new LocalExecutionHost();
			Object.assign(kernel.host, { execution });
			const spawn = t.mock.method(execution, 'spawn');
			const run = t.mock.method(execution, 'run');
			const workspace = realPathFor(kernel.host.workspace());
			writeFileSync(join(workspace, 'inner.txt'), 'inner');
			writeFileSync(join(workspace, 'outer.txt'), 'outer');
			await kernel.ctx.plugin(shellTools);
			const endpoint = await kernel.ctx.broker.open(capability(workspace, scratch));
			const tool = kernel.ctx.tools.get('run_shell_readonly')!;
			const ctx = policy(workspace, ['inner.txt']);
			ctx.policy.network = false;
			ctx.policy.sandboxMode = 'workspace-only';
			const result = await nested(endpoint, () => tool.execute({ command: 'printf ready' }, { ...ctx, execution }));
			assert.match(String(result), /ready/);
			assert.strictEqual(run.mock.callCount(), 0);
			assert.strictEqual(spawn.mock.callCount(), 1);
			const [, cwd, options] = spawn.mock.calls[0]!.arguments;
			assert.strictEqual(cwd, workspace);
			assert.strictEqual(options.sandboxMode, 'workspace-read');
			assert.strictEqual(options.network, false);
			assert.deepStrictEqual(options.denyReadPaths, [join(workspace, 'outer.txt'), join(workspace, 'inner.txt')]);
		} finally {
			await kernel.dispose();
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});
