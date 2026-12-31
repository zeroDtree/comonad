// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileGraphs, runGraph, type GraphRuntime } from '../src/lib/graph';
import { DEFAULT_GRAPH_SOURCE, parseGraphSource } from '../src/lib/mermaid';
import {
	gateCalls,
	MODE_CAPS,
	MODE_LABELS,
	parseRule,
	parseRules,
	presetPolicy,
	PRESET_LABELS,
	ruleMatches,
	SANDBOX_LABELS,
	suggestAllowRule,
	type GateEnvironment,
} from '../src/lib/policy';
import type { SandboxKind } from '../src/lib/sandbox';
import {
	asSandboxMode,
	DEFAULT_SANDBOX_MODE,
	isDeniedRead,
	loginShellArgv,
	mergePath,
	parseLoginPath,
	PathEscapeError,
	resolveInside,
	osSandboxApplies,
	sandboxEnv,
	type SandboxOptions,
} from '../src/lib/sandbox';
import { parseFrontmatter } from '../src/lib/frontmatter';
import type { Message, SessionPolicy, ToolCall, ToolSpec, WorkMode } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { BUILTIN_ROLE_BY_ID, type AgentRole } from '../src/lib/agents';
import {
	AGENT_KEYS,
	DEFAULT_AUTO_COLLAPSE_PROCESS,
	DEFAULT_PROMPT_FOLD_LINES,
	DEFAULT_SUBAGENT_GRANTS,
	normalizeAgentPatch,
	sanitizeSubagentGrants,
	subagentGrant,
} from '../src/services/settings';
import { mergeBudget, normalizeBudget, resolveSubagentBudget, RunBudget, sealPartial } from '../src/lib/budget';
import { toolset } from '../src/services/tools';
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

suite('Comonad domain', () => {
	test('policy presets', () => {
		assert.deepStrictEqual(Object.keys(PRESET_LABELS), ['ask', 'auto', 'readonly', 'full'], 'the Plan preset is removed; the rows keep insertion order');
		const ask = {
			workMode: 'sw' as const,
			approval: 'manual' as const,
			approvalResponse: 'ask' as const,
			network: false,
			sandboxMode: 'workspace-write' as const,
		};
		assert.deepStrictEqual(presetPolicy('ask'), ask);
		assert.deepStrictEqual(presetPolicy('plan'), ask, 'the removed name has no alias and falls through to Ask');
		assert.deepStrictEqual(presetPolicy('auto'), {
			workMode: 'aw',
			approval: 'universal_accept',
			approvalResponse: 'ask',
			network: false,
			sandboxMode: 'workspace-write' as const,
		});
		assert.deepStrictEqual(presetPolicy('readonly'), {
			workMode: 'ro',
			approval: 'whitelist_accept',
			approvalResponse: 'ask',
			network: false,
			sandboxMode: 'read-only' as const,
		});
		assert.strictEqual(presetPolicy('full').network, true);
		assert.strictEqual(presetPolicy('full').sandboxMode, 'no-sandbox', 'full is the preset that drops the file sandbox');
	});

	test('manual approval confirms and universal reject rejects', () => {
		const manual = gateCalls([call('read_file', { path: 'a.ts' })], lookup, policy(), { allow: [], ask: [], deny: [] }, gateEnv());
		assert.strictEqual(manual.decision, 'confirm');
		const rejected = gateCalls([call('read_file', { path: 'a.ts' })], lookup, policy({ approval: 'universal_reject' }), {
			allow: [],
			ask: [],
			deny: [],
		}, gateEnv());
		assert.strictEqual(rejected.decision, 'reject');
	});

	test('whitelist accepts reads and asks for writes', () => {
		const rules = { allow: [], ask: [], deny: [] };
		assert.strictEqual(gateCalls([call('read_file', { path: 'a.ts' })], lookup, policy({ approval: 'whitelist_accept' }), rules, gateEnv()).decision, 'allow');
		assert.strictEqual(gateCalls([call('write_file', { path: 'a.ts' })], lookup, policy({ approval: 'whitelist_accept' }), rules, gateEnv()).decision, 'confirm');
	});

	test('a user allow rule runs before the whitelist', () => {
		const rules = parseRules({ allow: ['write_file(a.ts)'] });
		const whitelist = policy({ approval: 'whitelist_accept' });
		assert.strictEqual(gateCalls([call('write_file', { path: 'a.ts' })], lookup, whitelist, rules, gateEnv()).decision, 'allow');
		assert.strictEqual(gateCalls([call('write_file', { path: 'b.ts' })], lookup, whitelist, rules, gateEnv()).decision, 'confirm');
	});

	test('the blacklist starts with the write-capable tools', () => {
		const empty = { allow: [], ask: [], deny: [] };
		const blacklist = policy({ approval: 'blacklist_reject' });
		assert.strictEqual(gateCalls([call('read_file', { path: 'a.ts' })], lookup, blacklist, empty, gateEnv()).decision, 'allow');
		assert.strictEqual(gateCalls([call('write_file', { path: 'a.ts' })], lookup, blacklist, empty, gateEnv()).decision, 'reject');
		assert.strictEqual(gateCalls([call('run_shell', { command: 'ls' })], lookup, blacklist, empty, gateEnv()).decision, 'reject');
		// A user deny rule is a layer of its own and rejects in every policy.
		const rules = parseRules({ deny: ['read_file(secret.ts)'] });
		assert.strictEqual(gateCalls([call('read_file', { path: 'secret.ts' })], lookup, blacklist, rules, gateEnv()).decision, 'reject');
		assert.strictEqual(gateCalls([call('read_file', { path: 'secret.ts' })], lookup, policy({ approval: 'universal_accept' }), rules, gateEnv()).decision, 'reject');
	});

	test('mode capabilities gate tools', () => {
		const rejected = gateCalls([call('write_file', { path: 'a.ts' })], lookup, policy({ workMode: 'ro' }), { allow: [], ask: [], deny: [] }, gateEnv());
		assert.strictEqual(rejected.decision, 'reject');
		assert.match(rejected.reason, /not allowed in mode ro/);
	});

	test('every work mode grants exactly the capabilities its label promises', () => {
		const caps = (mode: WorkMode) => [...MODE_CAPS[mode]].sort();
		assert.deepStrictEqual(caps('chat'), [], 'chat only has no tools at all');
		assert.deepStrictEqual(caps('ro'), ['ro', 'shell_ro']);
		assert.deepStrictEqual(caps('sw'), ['ro', 'rw', 'shell_ro', 'shell_test']);
		assert.deepStrictEqual(caps('aw'), ['ro', 'rw', 'shell_ro', 'shell_rw', 'shell_test']);
		assert.deepStrictEqual(caps('plan'), ['ro', 'ro_plan', 'rw_plan', 'shell_ro']);
		assert.match(MODE_LABELS.chat, /^Chat — no tools; plain conversation$/);
		assert.match(MODE_LABELS.ro, /^Read — read files, read-only shell$/);
		assert.match(MODE_LABELS.sw, /^Edit — change files; tests run in a scratch shell$/);
		assert.match(MODE_LABELS.aw, /^Execute — change files; any shell command$/);
		assert.match(MODE_LABELS.plan, /^Plan — research, then write a plan; everything else read-only$/);
		assert.ok(!MODE_LABELS.sw.includes('workspace'), 'the Edit label names the capability, not a range');
		assert.ok(!MODE_LABELS.aw.includes('workspace'), 'the Execute label names the capability, not a range');
		assert.strictEqual(SANDBOX_LABELS['no-sandbox'], 'No sandbox — read and write anywhere (careful)');
		assert.strictEqual(asSandboxMode('danger-full-access'), DEFAULT_SANDBOX_MODE, 'the old settings value is unknown');
		assert.ok(Object.values(SANDBOX_LABELS).every((label) => !label.startsWith('Full access')), 'the old sandbox label is gone');
		for (const label of Object.values(MODE_LABELS)) {
			assert.ok(label.includes(' — '), `the picker splits on an em dash: ${label}`);
		}
	});

	test('deny rules win over accept policies', () => {
		const rules = parseRules({ deny: ['run_shell(rm:*)'] });
		const result = gateCalls([call('run_shell', { command: 'rm -rf build' })], lookup, policy({ approval: 'universal_accept', workMode: 'aw' }), rules, gateEnv());
		assert.strictEqual(result.decision, 'reject');
	});

	test('allow rules satisfy manual approval when they match', () => {
		const rules = parseRules({ allow: ['read_file(./src/**)'] });
		assert.strictEqual(gateCalls([call('read_file', { path: 'src/a.ts' })], lookup, policy(), rules, gateEnv()).decision, 'allow');
		assert.strictEqual(gateCalls([call('read_file', { path: 'docs/a.md' })], lookup, policy(), rules, gateEnv()).decision, 'confirm');
	});

	test('rule syntax matches commands, paths and domains', () => {
		assert.ok(ruleMatches(parseRule('run_shell(npm run test:*)')!, call('run_shell', { command: 'npm run test:unit' }), shellTool));
		assert.ok(ruleMatches(parseRule('read_file(./.env)')!, call('read_file', { path: '.env' }), readTool));
		assert.ok(!ruleMatches(parseRule('read_file(./.env)')!, call('read_file', { path: 'src/.env.local' }), readTool));
		assert.ok(ruleMatches(parseRule('fetch_url(domain:example.com)')!, call('fetch_url', { url: 'https://example.com/docs' }), undefined));
	});

	test('suggestAllowRule builds usable rules', () => {
		assert.strictEqual(suggestAllowRule(call('run_shell', { command: 'npm run build' }), shellTool), 'run_shell(npm run:*)');
		assert.strictEqual(suggestAllowRule(call('write_file', { path: 'src/a.ts' }), writeTool), 'write_file(src/a.ts)');
	});

	test('default graph parses and compiles', () => {
		const config = parseGraphSource(DEFAULT_GRAPH_SOURCE);
		assert.strictEqual(config.default, 'agent');
		const graph = compileGraphs(config, { nodes: new Map(), routes: new Map() }, { ignoreMissing: true });
		assert.ok(graph.get('agent')?.nodes.has('llm'));
	});

	test('graphs run, suspend and resume', async () => {
		const source = `flowchart TD
  %% start: step
  step["gate"] --> endNode["finish"]
  endNode --> End
`;
		const config = parseGraphSource(source);
		let suspended = false;
		const registry = {
			nodes: new Map<string, (state: { value: number }, runtime: GraphRuntime) => Promise<{ value: number }>>([
				[
					'gate',
					async (state, runtime) => {
						if (!runtime.resuming) {
							suspended = true;
							runtime.suspend('ask');
						}
						return { value: state.value + 1 };
					},
				],
				['finish', async (state) => ({ value: state.value + 10 })],
			]),
			routes: new Map(),
		};
		const graph = compileGraphs(config, registry).get('agent')!;
		const first = await runGraph(graph, { value: 0 });
		assert.strictEqual(first.status, 'suspended');
		assert.ok(suspended);
		const second = await runGraph(graph, { value: 0 }, { resume: { node: 'step', value: true, payload: 'ask', step: 0 } });
		assert.strictEqual(second.status, 'done');
		assert.strictEqual(second.state.value, 11);
	});

	test('a graph run stops at the configured maxSteps', async () => {
		const config = parseGraphSource(`flowchart TD
  %% start: loop
  loop["loop"] --> loop
`);
		const registry = {
			nodes: new Map<string, (state: Record<string, never>) => Promise<Record<string, never>>>([
				['loop', async () => ({})],
			]),
			routes: new Map(),
		};
		const graph = compileGraphs(config, registry).get('agent')!;
		await assert.rejects(() => runGraph(graph, {}, { maxSteps: 3 }), /exceeded maxSteps \(3\)/);
	});

	test('the internal graph safety cap leaves a short graph alone', async () => {
		const config = parseGraphSource(`flowchart TD
  %% start: loop
  loop["loop"] -->|route: pick| loop
  loop -->|route: pick| End
`);
		const registry = {
			nodes: new Map<string, (state: { value: number }) => Promise<{ value: number }>>([
				['loop', async (state) => ({ value: state.value + 1 })],
			]),
			routes: new Map<string, (state: { value: number }) => Promise<string>>([
				['pick', async (state) => (state.value < 200 ? 'loop' : 'end')],
			]),
		};
		const graph = compileGraphs(config, registry).get('agent')!;
		const outcome = await runGraph(graph, { value: 0 });
		assert.strictEqual(outcome.status, 'done');
		assert.strictEqual(outcome.state.value, 200);
	});

	test('budgets are four independent dimensions with 0 as unlimited', () => {
		assert.deepStrictEqual(normalizeBudget({ turns: 3, tools: -1, tokens: 1.9, milliseconds: 500 }), {
			turns: 3,
			tools: 0,
			tokens: 1,
			milliseconds: 500,
		});
		assert.deepStrictEqual(mergeBudget({ turns: 10, tools: 5 }, { turns: 4, tokens: 100 }, { tokens: 50 }), {
			turns: 4,
			tools: 5,
			tokens: 50,
			milliseconds: 0,
		});
		const budget = new RunBudget({ turns: 2, tools: 3, tokens: 10, milliseconds: 1000 }, {}, 1000);
		assert.strictEqual(budget.check(1500), undefined);
		budget.spendTurn(1500);
		budget.spendTurn(1500);
		assert.strictEqual(budget.check(1500), 'turns');
		assert.strictEqual(budget.check(3000), 'turns', 'the first exhausted dimension wins even when time has passed');
		assert.deepStrictEqual(budget.report(1500).usage, { turns: 2, tools: 0, tokens: 0, milliseconds: 500 });
		const revived = RunBudget.from(JSON.parse(JSON.stringify(budget)));
		assert.ok(revived instanceof RunBudget, 'a cursor JSON round-trip revives the tracker methods');
		assert.strictEqual(revived.check(1500), 'turns');
	});

	test('a subagent inherits the parent limits or spends the custom stack', () => {
		const parent = { turns: 40, tools: 50 };
		const global = { turns: 1, tools: 1 };
		const role = { turns: 16, tools: 60 };
		assert.deepStrictEqual(resolveSubagentBudget({ mode: 'inherit', parent, global, role }), {
			turns: 40,
			tools: 50,
			tokens: 0,
			milliseconds: 0,
		});
		assert.deepStrictEqual(resolveSubagentBudget({ mode: 'inherit', parent, global, role, task: { turns: 5 } }), {
			turns: 5,
			tools: 50,
			tokens: 0,
			milliseconds: 0,
		});
		assert.deepStrictEqual(resolveSubagentBudget({ mode: 'custom', parent, global, role }), {
			turns: 1,
			tools: 1,
			tokens: 0,
			milliseconds: 0,
		});
		assert.deepStrictEqual(resolveSubagentBudget({ mode: 'custom', parent, global, role, task: { tokens: 100 } }), {
			turns: 1,
			tools: 1,
			tokens: 100,
			milliseconds: 0,
		});
	});

	test('a tool budget stops independently of turns and tokens', () => {
		const budget = new RunBudget({ tools: 2 });
		budget.spendTurn();
		budget.spendTools(2);
		assert.strictEqual(budget.check(), 'tools');
	});

	test('a native tool budget executes N calls and answers the rest', async () => {
		const kernel = await createTestKernel({
			config: { budget: { turns: 0, tools: 2, tokens: 0, milliseconds: 0 } },
		});
		try {
			let requests = 0;
			let executed = 0;
			const call = (id: string): ToolCall => ({
				id,
				name: 'probe',
				arguments: JSON.stringify({ value: id }),
			});
			useFakeModel(kernel, {
				name: 'tool-budget',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { message: { role: 'assistant', content: '' }, toolCalls: [call('a'), call('b'), call('c')], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: 'probe',
						parameters: objectSchema({ value: { type: 'string' } }, ['value']),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						async execute() {
							executed += 1;
							return 'ok';
						},
					},
				]),
			);
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(executed, 2);
			assert.strictEqual(requests, 1, 'the stop prevents the next model round');
			assert.strictEqual(result.stopped, true);
			assert.strictEqual(result.budget?.stopped, 'tools');
			const session = kernel.ctx.sessions.require(result.sessionId);
			const toolMessages = session.transcript.filter((message) => message.role === 'tool');
			assert.strictEqual(toolMessages.length, 3, 'every call gets a result');
			assert.match(toolMessages[2]?.content ?? '', /tool budget/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a native turn budget stops before the next model round', async () => {
		const kernel = await createTestKernel({
			config: { budget: { turns: 1, tools: 0, tokens: 0, milliseconds: 0 } },
		});
		try {
			let requests = 0;
			let executed = 0;
			useFakeModel(kernel, {
				name: 'turn-budget',
				async chat() {
					requests += 1;
					return {
						message: { role: 'assistant', content: requests === 1 ? '' : 'done' },
						toolCalls: requests === 1 ? [{ id: 'a', name: 'probe', arguments: JSON.stringify({ value: 'a' }) }] : [],
						usage: { input: 1, output: 1 },
					};
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: 'probe',
						parameters: objectSchema({ value: { type: 'string' } }, ['value']),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						async execute() {
							executed += 1;
							return 'ok';
						},
					},
				]),
			);
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(executed, 1, 'the first turn may still use its tools');
			assert.strictEqual(requests, 1, 'the second model round is not sent');
			assert.strictEqual(result.budget?.stopped, 'turns');
		} finally {
			await kernel.dispose();
		}
	});

	test('a native token budget stops before tool calls the response asked for', async () => {
		const kernel = await createTestKernel({
			config: { budget: { turns: 0, tools: 0, tokens: 100_000, milliseconds: 0 } },
		});
		try {
			let requests = 0;
			let executed = 0;
			useFakeModel(kernel, {
				name: 'token-budget',
				async chat() {
					requests += 1;
					return {
						message: { role: 'assistant', content: '' },
						toolCalls: [{ id: 'a', name: 'probe', arguments: JSON.stringify({ value: 'a' }) }],
						usage: { input: 100_000, output: 1 },
					};
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: 'probe',
						parameters: objectSchema({ value: { type: 'string' } }, ['value']),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						async execute() {
							executed += 1;
							return 'ok';
						},
					},
				]),
			);
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(requests, 1);
			assert.strictEqual(executed, 0, 'no tool runs after the token budget is spent');
			assert.strictEqual(result.budget?.stopped, 'tokens');
			const session = kernel.ctx.sessions.require(result.sessionId);
			assert.match(
				session.transcript.filter((message) => message.role === 'tool').map((message) => message.content).join('\n'),
				/token budget/,
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('a native time budget aborts a slow model round and seals the transcript', async () => {
		const kernel = await createTestKernel({
			config: { budget: { turns: 0, tools: 0, tokens: 0, milliseconds: 5 } },
		});
		try {
			useFakeModel(kernel, {
				name: 'time-budget',
				async chat() {
					await new Promise((resolve) => setTimeout(resolve, 40));
					return {
						message: { role: 'assistant', content: 'late' },
						toolCalls: [],
						usage: { input: 1, output: 1 },
					};
				},
			});
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(result.budget?.stopped, 'milliseconds');
			assert.strictEqual(result.stopped, true);
		} finally {
			await kernel.dispose();
		}
	});

	test('sealPartial answers every dangling tool call exactly once', () => {
		const messages: Message[] = [
			{
				role: 'assistant',
				content: '',
				toolCalls: [
					{ id: 'a', name: 'read_file', arguments: '{}' },
					{ id: 'b', name: 'read_file', arguments: '{}' },
				],
			},
			{ role: 'tool', toolCallId: 'a', content: 'ok' },
		];
		const transcript = messages.map((message) => ({ ...message }));
		assert.strictEqual(sealPartial(messages, transcript, 'turns'), '');
		assert.deepStrictEqual(
			transcript.filter((message) => message.role === 'tool').map((message) => message.toolCallId),
			['a', 'b'],
		);
		assert.match(transcript.find((message) => message.toolCallId === 'b')?.content ?? '', /turn budget/);
		sealPartial(messages, transcript, 'turns');
		assert.strictEqual(transcript.filter((message) => message.role === 'tool').length, 2);
	});

	test('invalid graphs are rejected', () => {
		assert.throws(() => parseGraphSource('flowchart TD\n  a --> b\n'), /outgoing edge|one of/);
	});

	test('frontmatter parses fields and lists', () => {
		const parsed = parseFrontmatter('---\nname: explore\ntools: Read, Grep\nmaxTurns: 5\n---\nBody text');
		assert.strictEqual(parsed.data.name, 'explore');
		assert.deepStrictEqual(parsed.data.tools, ['Read', 'Grep']);
		assert.strictEqual(parsed.data.maxTurns, 5);
		assert.strictEqual(parsed.body, 'Body text');
	});

	test('path guard rejects escapes', () => {
		assert.strictEqual(resolveInside('/tmp/ws', 'src/a.ts'), '/tmp/ws/src/a.ts');
		assert.throws(() => resolveInside('/tmp/ws', '../secrets'), PathEscapeError);
	});

	test('two leading dots in a file name are not a parent path segment', () => {
		const root = join(tmpdir(), 'workspace');
		const hidden = join(root, 'private', '..local');
		assert.strictEqual(resolveInside(root, '..local'), join(root, '..local'));
		assert.ok(isDeniedRead(root, hidden, [join(root, 'private')]));
		assert.throws(() => resolveInside(root, '../..local'), PathEscapeError);
	});

	test('the login-shell PATH is read between sentinels and merged without duplicates', () => {
		assert.strictEqual(
			parseLoginPath('a banner\n<<<COMONAD_PATH_START>>>/opt/bin:/usr/bin\n<<<COMONAD_PATH_END>>>\nnoise'),
			'/opt/bin:/usr/bin',
		);
		assert.strictEqual(parseLoginPath('no markers here'), undefined);
		assert.strictEqual(parseLoginPath('<<<COMONAD_PATH_START>>><<<COMONAD_PATH_END>>>'), undefined);
		assert.strictEqual(mergePath('/opt/bin:/usr/bin:/opt/bin', '/usr/bin:/bin'), '/opt/bin:/usr/bin:/bin');
		assert.strictEqual(mergePath(undefined, undefined), undefined);
		if (process.platform !== 'win32') {
			const argv = loginShellArgv('/bin/zsh');
			assert.ok(argv);
			assert.strictEqual(argv[0], '/bin/zsh');
			assert.strictEqual(argv[1], '-lic');
			assert.ok(argv[2]?.includes('printenv PATH'));
			assert.strictEqual(loginShellArgv('/bin/zsh', '-lc')?.[1], '-lc');
		}
	});

	test('the sandbox environment gives commands a writable TMPDIR and merges the login PATH', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-env-'));
		const ws = join(root, 'ws');
		mkdirSync(ws, { recursive: true });
		const scratch = join(realpathSync(ws), 'scratch');
		const base: SandboxOptions = { sandboxMode: 'workspace-write' as const, network: false, denyReadPaths: [], timeoutMs: 1_000, scratch };

		const bwrap = sandboxEnv(base, 'bwrap', '/login/bin:/usr/bin', ws);
		assert.strictEqual(bwrap?.TMPDIR, '/tmp', 'bwrap keeps its private per-command tmpfs');
		assert.ok(!existsSync(join(scratch, 'tmp')), 'bwrap does not create a workspace scratch');
		assert.ok(bwrap?.PATH?.startsWith('/login/bin:/usr/bin'), bwrap?.PATH);
		assert.strictEqual(sandboxEnv(base, 'macos', '/login/bin', ws)?.TMPDIR, join(scratch, 'tmp'), 'macOS points TMPDIR at the session scratch');
		assert.ok(existsSync(join(scratch, 'tmp')), 'the scratch tmp exists before the command starts');

		const open: SandboxOptions = { ...base, sandboxMode: 'no-sandbox' as const };
		assert.strictEqual(sandboxEnv(open, 'bwrap', '/login/bin', ws)?.TMPDIR, '/tmp', 'network-off still wraps, so bwrap keeps its private /tmp');
		assert.strictEqual(
			sandboxEnv(open, 'macos', '/login/bin', ws)?.TMPDIR,
			process.env.TMPDIR,
			'macOS keeps the host temp directory when writes are open',
		);
		const unconfined: SandboxOptions = { ...open, network: true };
		assert.strictEqual(osSandboxApplies(unconfined, 'macos'), false);
		assert.strictEqual(osSandboxApplies({ ...unconfined, write: 'none' }, 'macos'), true, 'a read-only call still needs the OS sandbox');
		assert.strictEqual(osSandboxApplies({ ...unconfined, write: 'scratch' }, 'macos'), true, 'a test shell still needs the OS sandbox');
		assert.strictEqual(sandboxEnv(unconfined, 'macos', '/login/bin', ws)?.COMONAD_SANDBOX_ACTIVE, undefined);
		assert.strictEqual(sandboxEnv(unconfined, 'bwrap', '/login/bin', ws)?.COMONAD_SANDBOX_ACTIVE, undefined);
		assert.strictEqual(sandboxEnv(unconfined, 'bwrap', '/login/bin', ws)?.TMPDIR, process.env.TMPDIR, 'an unconfined bwrap host keeps the host temp directory');
		assert.strictEqual(
			sandboxEnv({ ...base, sandboxMode: 'read-only' as const }, 'macos', '/login/bin', ws)?.TMPDIR,
			process.env.TMPDIR,
			'a read-only shell gets no writable scratch space',
		);
		assert.strictEqual(
			sandboxEnv({ ...base, write: 'none' }, 'macos', '/login/bin', ws)?.TMPDIR,
			process.env.TMPDIR,
			'a read-only shell capability gets no writable scratch space',
		);

		// The test shell gets its own hermetic tree: every place a test runner would write is
		// redirected there, and the tree exists before the command starts.
		const testScratch = join(root, 'test-scratch');
		const testEnv = sandboxEnv({ ...base, write: 'scratch', scratch: testScratch }, 'macos', '/login/bin', ws);
		assert.strictEqual(testEnv?.TMPDIR, join(testScratch, 'tmp'));
		assert.strictEqual(testEnv?.TMP, join(testScratch, 'tmp'));
		assert.strictEqual(testEnv?.TEMP, join(testScratch, 'tmp'));
		assert.strictEqual(testEnv?.HOME, join(testScratch, 'home'));
		assert.strictEqual(testEnv?.XDG_CACHE_HOME, join(testScratch, 'cache'));
		assert.strictEqual(testEnv?.COMONAD_SCRATCH, testScratch);
		assert.strictEqual(testEnv?.COMONAD_SANDBOX_ACTIVE, '1');
		assert.strictEqual(testEnv?.COMONAD_SANDBOX_BACKEND, 'seatbelt');
		assert.ok(existsSync(join(testScratch, 'tmp')), 'the test scratch tree exists before the command starts');

		const brokered = sandboxEnv(
			{ ...base, write: 'scratch', scratch: testScratch, broker: { socket: '/tmp/broker.sock', token: 't' } },
			'macos',
			'/login/bin',
			ws,
		);
		assert.strictEqual(brokered?.COMONAD_BROKER_SOCKET, '/tmp/broker.sock');
		assert.strictEqual(brokered?.COMONAD_BROKER_TOKEN, 't');
		rmSync(root, { recursive: true, force: true });
	});

	test('an agent-tab patch writes only the keys it carries', () => {
		const current = {
			model: 'auto',
			mode: 'sw' as const,
			approval: 'manual' as const,
			dangerousCommands: 'ask' as const,
			approvalResponse: 'ask' as const,
			displayForm: 'rendered' as const,
			toolCard: 'collapsed' as const,
			autoCollapseProcess: DEFAULT_AUTO_COLLAPSE_PROCESS,
			promptFoldLines: DEFAULT_PROMPT_FOLD_LINES,
			contextForm: 'rendered' as const,
			compactionHeadroom: 20_000,
			compactionRetainPercent: 20,
			questionNotification: true,
			excludeComonadFromReview: true,
			excludeGitignoredFromReferences: true,
			excludeComonadFromReferences: true,
			grepMaxHits: 1000,
			reasoningEffort: 'auto' as const,
			contextWindow: 0,
			chatWindow: false,
			allowFullAccess: true,
			budgetUsd: 0,
			skills: true,
			instructions: true,
			memory: true,
			checkpoints: true,
			network: false,
			sandboxMode: 'workspace-write' as const,
			workingDirectory: '/ws',
			commandTimeout: 60,
			commandTimeoutOverride: false,
			planDirectory: '',
			denyReadPaths: ['.env'],
			budget: { turns: 0, tools: 0, tokens: 0, milliseconds: 0 },
		};
		assert.deepStrictEqual(normalizeAgentPatch({ sandboxMode: 'read-only' as const }, current), { sandboxMode: 'read-only' as const });
		assert.deepStrictEqual(normalizeAgentPatch({ sandboxMode: 'nonsense' as const }, current), { sandboxMode: 'workspace-write' as const });
		assert.deepStrictEqual(normalizeAgentPatch({ dangerousCommands: 'llm_review' }, current), { dangerousCommands: 'llm_review' });
		assert.deepStrictEqual(normalizeAgentPatch({ dangerousCommands: 'nonsense' }, current), { dangerousCommands: 'ask' });
		assert.deepStrictEqual(normalizeAgentPatch({ approvalResponse: 'never' }, current), { approvalResponse: 'never' });
		assert.deepStrictEqual(normalizeAgentPatch({ approvalResponse: 'nonsense' }, current), { approvalResponse: 'ask' });
		assert.deepStrictEqual(normalizeAgentPatch({ commandTimeoutOverride: true }, current), { commandTimeoutOverride: true });
		assert.deepStrictEqual(normalizeAgentPatch({ commandTimeoutOverride: false }, current), { commandTimeoutOverride: false });
		assert.deepStrictEqual(normalizeAgentPatch({ toolCard: 'open' }, current), { toolCard: 'open' });
		assert.deepStrictEqual(normalizeAgentPatch({ toolCard: 'nonsense' }, current), { toolCard: 'collapsed' });
		assert.deepStrictEqual(normalizeAgentPatch({ autoCollapseProcess: true }, current), { autoCollapseProcess: true });
		assert.deepStrictEqual(normalizeAgentPatch({ autoCollapseProcess: false }, current), { autoCollapseProcess: false });
		assert.deepStrictEqual(normalizeAgentPatch({ autoCollapseProcess: 'nonsense' }, current), {
			autoCollapseProcess: DEFAULT_AUTO_COLLAPSE_PROCESS,
		});
		assert.deepStrictEqual(normalizeAgentPatch({ promptFoldLines: 4 }, current), { promptFoldLines: 4 });
		assert.deepStrictEqual(normalizeAgentPatch({ promptFoldLines: '12' }, current), { promptFoldLines: 12 });
		assert.deepStrictEqual(normalizeAgentPatch({ promptFoldLines: 0 }, current), { promptFoldLines: 3 });
		assert.deepStrictEqual(normalizeAgentPatch({ promptFoldLines: 999 }, current), { promptFoldLines: 40 });
		assert.deepStrictEqual(normalizeAgentPatch({ promptFoldLines: 'nonsense' }, current), {
			promptFoldLines: DEFAULT_PROMPT_FOLD_LINES,
		});
		assert.deepStrictEqual(normalizeAgentPatch({ questionNotification: false }, current), { questionNotification: false });
		assert.deepStrictEqual(normalizeAgentPatch({ questionNotification: true }, current), { questionNotification: true });
		assert.deepStrictEqual(normalizeAgentPatch({ excludeComonadFromReview: false }, current), {
			excludeComonadFromReview: false,
		});
		assert.deepStrictEqual(normalizeAgentPatch({ excludeComonadFromReview: 'nonsense' }, current), {
			excludeComonadFromReview: true,
		});
		assert.deepStrictEqual(normalizeAgentPatch({ excludeGitignoredFromReferences: false }, current), { excludeGitignoredFromReferences: false });
		assert.deepStrictEqual(normalizeAgentPatch({ excludeComonadFromReferences: false }, current), { excludeComonadFromReferences: false });
		assert.deepStrictEqual(normalizeAgentPatch({ grepMaxHits: 2500 }, current), { grepMaxHits: 2500 });
		assert.deepStrictEqual(normalizeAgentPatch({ grepMaxHits: 10 }, current), { grepMaxHits: 50 });
		assert.deepStrictEqual(normalizeAgentPatch({ grepMaxHits: 9000 }, current), { grepMaxHits: 5000 });
		assert.deepStrictEqual(normalizeAgentPatch({ excludeGitignoredFromReferences: 'nonsense' }, current), { excludeGitignoredFromReferences: true });
		assert.deepStrictEqual(normalizeAgentPatch({ compactionHeadroom: -5 }, current), { compactionHeadroom: 0 });
		assert.deepStrictEqual(normalizeAgentPatch({ compactionHeadroom: '45000' }, current), { compactionHeadroom: 45_000 });
		assert.deepStrictEqual(normalizeAgentPatch({ compactionHeadroom: 9_000_000 }, current), { compactionHeadroom: 2_000_000 });
		assert.deepStrictEqual(normalizeAgentPatch({ compactionRetainPercent: 1 }, current), { compactionRetainPercent: 5 });
		assert.deepStrictEqual(normalizeAgentPatch({ compactionRetainPercent: 200 }, current), { compactionRetainPercent: 80 });
		assert.deepStrictEqual(normalizeAgentPatch({ compactionRetainPercent: '33.6' }, current), { compactionRetainPercent: 34 });
		assert.deepStrictEqual(normalizeAgentPatch({ budget: { turns: 12 } }, current), {
			budget: { turns: 12, tools: 0, tokens: 0, milliseconds: 0 },
		});
		assert.deepStrictEqual(normalizeAgentPatch({ subagentBudget: { tools: 20 } }, current), {
			subagentBudget: { turns: 24, tools: 20, tokens: 0, milliseconds: 0 },
		});
		assert.deepStrictEqual(normalizeAgentPatch({ subagentBudgetMode: 'custom' }, current), {
			subagentBudgetMode: 'custom',
		});
		assert.deepStrictEqual(normalizeAgentPatch({ subagentBudgetMode: 'nonsense' }, current), {
			subagentBudgetMode: 'inherit',
		});
		assert.deepStrictEqual(normalizeAgentPatch({ subagentConcurrency: 2 }, current), { subagentConcurrency: 2 });
		assert.deepStrictEqual(normalizeAgentPatch({ subagentConcurrency: 99 }, current), { subagentConcurrency: 32 });
		assert.deepStrictEqual(normalizeAgentPatch({ orchestrationMode: 'auto' }, current), { orchestrationMode: 'auto' });
		assert.deepStrictEqual(normalizeAgentPatch({ orchestrationMode: 'nonsense' }, current), { orchestrationMode: 'model' });
		assert.deepStrictEqual(normalizeAgentPatch({ backgroundNotifications: false }, current), { backgroundNotifications: false });
		assert.deepStrictEqual(
			normalizeAgentPatch(
				{ workingDirectory: '  /next  ', commandTimeout: '45', denyReadPaths: 'a\n b ', mode: 'nonsense', network: true },
				current,
			),
			{ workingDirectory: '/next', commandTimeout: 45, denyReadPaths: ['a', 'b'], mode: 'sw', network: true },
		);
		assert.deepStrictEqual(
			[...AGENT_KEYS],
			[
				'model',
				'mode',
				'approval',
				'dangerousCommands',
				'approvalResponse',
				'displayForm',
				'toolCard',
				'autoCollapseProcess',
				'promptFoldLines',
				'contextForm',
				'compactionHeadroom',
				'compactionRetainPercent',
				'questionNotification',
				'excludeComonadFromReview',
				'excludeGitignoredFromReferences',
				'excludeComonadFromReferences',
				'grepMaxHits',
				'reasoningEffort',
				'contextWindow',
				'chatWindow',
				'allowFullAccess',
				'budgetUsd',
				'skills',
				'instructions',
				'memory',
				'checkpoints',
				'network',
				'sandboxMode',
				'workingDirectory',
				'commandTimeout',
				'commandTimeoutOverride',
				'planDirectory',
				'denyReadPaths',
				'budget',
			],
		);
	});

	test('subagent grants are sanitized, defaulted and scoped to built-ins', () => {
		// Only booleans are believed; names are lowercase slugs; prototype keys are dropped.
		assert.deepStrictEqual(
			sanitizeSubagentGrants({
				Implement: { files: true, test: 'yes' },
				'writer': { files: 1, test: true },
				'__proto__': { files: true },
				'bad name': { files: true },
				'nope': 'not an object',
			}),
			{
				implement: { files: true, test: false },
				writer: { files: false, test: true },
			},
		);
		assert.deepStrictEqual(sanitizeSubagentGrants(null), {});
		assert.deepStrictEqual(sanitizeSubagentGrants([]), {});

		const builtin = (id: string): AgentRole => BUILTIN_ROLE_BY_ID.get(id)!;
		const custom = (id: string): AgentRole => ({
			id,
			title: id,
			description: '',
			prompt: '',
			capabilities: ['ro'],
			network: false,
			grant: { files: false, test: false },
			risk: 'read',
			builtin: false,
		});
		const config = { subagents: sanitizeSubagentGrants({}) };
		// The built-in coder writes and tests out of the box; every other role is read-only by default.
		assert.deepStrictEqual(subagentGrant(config, builtin('coder')), DEFAULT_SUBAGENT_GRANTS.coder);
		assert.deepStrictEqual(subagentGrant(config, builtin('explorer')), { files: false, test: false });
		assert.deepStrictEqual(subagentGrant(config, custom('my-writer')), { files: false, test: false });
		// A project file that shadows a built-in id does not inherit its default.
		assert.deepStrictEqual(subagentGrant(config, { ...custom('coder'), id: 'coder' }), { files: false, test: false });

		// An explicit entry overrides the default outright, including turning it off.
		const off = { subagents: sanitizeSubagentGrants({ coder: {} }) };
		assert.deepStrictEqual(subagentGrant(off, builtin('coder')), { files: false, test: false });
		const granted = { subagents: sanitizeSubagentGrants({ 'my-writer': { files: true } }) };
		assert.deepStrictEqual(subagentGrant(granted, custom('my-writer')), { files: true, test: false });
	});
});
