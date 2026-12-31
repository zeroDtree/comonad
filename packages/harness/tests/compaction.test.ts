// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { issueAuthorization } from '../src/lib/authorization';
import { normalizeEndpoint } from '../src/lib/endpoint';
import { gateCalls, type GateEnvironment } from '../src/lib/policy';
import type { SandboxKind } from '../src/lib/sandbox';
import type { ApprovalDecision, ApprovalRequest, QuestionRequest, ToolCall, ToolSpec } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { fsTools } from '../src/tools/fs';
import { parseModelRef } from '@comonad/model';
import { formatModelId, groupModelChoices, providerLabelFor } from '../src/services/model';
import { toolset } from '../src/services/tools';
import { askTools } from '../src/tools/misc';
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

suite('Cordis kernel', () => {

	test('an endpoint identity ignores spelling but keeps paths and queries', () => {
		assert.strictEqual(normalizeEndpoint(' HTTPS://API.DeepSeek.com/ '), 'https://api.deepseek.com');
		assert.strictEqual(normalizeEndpoint('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
		assert.strictEqual(normalizeEndpoint('https://api.deepseek.com/V1'), 'https://api.deepseek.com/V1', 'paths are case-sensitive');
		assert.strictEqual(normalizeEndpoint('https://x.test/base/?account=b#frag'), 'https://x.test/base?account=b');
		assert.strictEqual(normalizeEndpoint(''), '');
	});

	test('a model row binds to a provider that can actually run it', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					a: { provider: 'custom', base: 'https://a.test', model: 'only-a', keyEnv: 'A_KEY' },
					b: { provider: 'custom', base: 'https://b.test', model: 'only-b', keyEnv: 'B_KEY' },
				},
			},
		});
		try {
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels(base) {
					return base.includes('a.test') ? ['shared', 'only-a'] : ['shared', 'only-b'];
				},
			});
			kernel.host.envValues.B_KEY = 'sk-b';
			const choices = await kernel.ctx.model.availableModels({ refresh: true });
			// Different bases are different endpoints: the shared model stays pickable on each.
			const shared = choices.filter((choice) => choice.label === 'shared');
			assert.strictEqual(shared.length, 2, 'one row per endpoint, no cross-base collapse');
			assert.strictEqual(shared[0].id, 'a:shared');
			assert.strictEqual(shared[0].needsKey, true, 'the keyless endpoint is marked');
			assert.strictEqual(shared[1].id, 'b:shared');
			assert.strictEqual(shared[1].needsKey, false, 'the keyed endpoint runs it');
			const onlyA = choices.find((choice) => choice.label === 'only-a')!;
			assert.strictEqual(onlyA.id, 'a:only-a');
			assert.strictEqual(onlyA.needsKey, true, 'a keyless endpoint is marked before it is picked');
			assert.match(onlyA.description, /no key — set A_KEY/);
			const auto = choices.at(-1)!;
			assert.strictEqual(auto.label, 'Auto');
			assert.strictEqual(auto.needsKey, true, 'Auto runs on the first provider, which has no key');
		} finally {
			await kernel.dispose();
		}
	});

	test('an endpoint label becomes the menu label while the ref keeps the model id', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					p: { provider: 'custom', base: 'https://p.test', model: 'deepseek-v4.1-flash', keyEnv: 'P_KEY' },
				},
			},
		});
		try {
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					return [
						{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1017' },
						{ id: 'deepseek-v4-pro' },
					];
				},
			});
			kernel.host.envValues.P_KEY = 'sk-p';
			const choices = await kernel.ctx.model.availableModels({ refresh: true });
			const flash = choices.find((choice) => choice.id === 'p:deepseek-v4.1-flash')!;
			assert.strictEqual(flash.label, 'DeepSeek V4.1 Flash 1017');
			assert.strictEqual(flash.modelId, 'deepseek-v4.1-flash');
			assert.match(flash.description, /deepseek-v4\.1-flash · https:\/\/p\.test/);
			assert.strictEqual(kernel.ctx.model.describe('p:deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash 1017');
			const probe = await kernel.ctx.model.probeProvider(kernel.ctx.model.providerFor('p:deepseek-v4.1-flash')!, 'sk-p');
			assert.strictEqual(probe.models.find((model) => model.id === 'deepseek-v4.1-flash')?.label, 'DeepSeek V4.1 Flash 1017');
			const unlabelled = choices.find((choice) => choice.id === 'p:deepseek-v4-pro')!;
			assert.strictEqual(unlabelled.label, 'deepseek-v4-pro', 'a listing without a name falls back to the id');
			assert.strictEqual(unlabelled.modelId, 'deepseek-v4-pro');
		} finally {
			await kernel.dispose();
		}
	});

	test('same display name on two ids stays two rows', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					p: { provider: 'custom', base: 'https://p.test', model: 'a', keyEnv: 'P_KEY' },
				},
			},
		});
		try {
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					return [
						{ id: 'a', label: 'Same Name' },
						{ id: 'b', label: 'Same Name' },
					];
				},
			});
			kernel.host.envValues.P_KEY = 'sk-p';
			const choices = await kernel.ctx.model.availableModels({ refresh: true });
			const same = choices.filter((choice) => choice.label === 'Same Name');
			assert.deepStrictEqual(
				same.map((choice) => choice.modelId),
				['a', 'b'],
				'display names may repeat; the model id is the identity',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('two endpoints on one base collapse to the row that can run it', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					a1: { provider: 'custom', base: 'https://same.test/v1', model: 'm1', keyEnv: 'K1' },
					a2: { provider: 'custom', base: 'https://same.test/v1/', model: 'm2', keyEnv: 'K2' },
				},
			},
		});
		try {
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					return ['shared', 'only'];
				},
			});
			kernel.host.envValues.K2 = 'sk-2';
			const choices = await kernel.ctx.model.availableModels({ refresh: true });
			const shared = choices.filter((choice) => choice.label === 'shared');
			assert.strictEqual(shared.length, 1, 'one physical base shows the model once');
			assert.strictEqual(shared[0].id, 'a2:shared', 'the keyed endpoint wins the collapse');
			assert.strictEqual(shared[0].needsKey, false);
		} finally {
			await kernel.dispose();
		}
	});

	test('model choices group by definition, Auto excluded', () => {
		const choices = [
			{ id: 'deepseek:flash', label: 'flash', description: '', needsKey: false, definitionId: 'deepseek', providerLabel: 'DeepSeek' },
			{ id: 'gemini:flash', label: 'flash', description: '', needsKey: false, definitionId: 'google', providerLabel: 'Google' },
			{ id: 'deepseek:pro', label: 'pro', description: '', needsKey: false, definitionId: 'deepseek', providerLabel: 'DeepSeek' },
			{ id: 'auto', label: 'Auto', description: '', needsKey: false, definitionId: '', providerLabel: '' },
		];
		const groups = groupModelChoices(choices);
		assert.deepStrictEqual(
			groups.map((group) => [group.definitionId, group.choices.map((choice) => choice.id)]),
			[
				['deepseek', ['deepseek:flash', 'deepseek:pro']],
				['google', ['gemini:flash']],
			],
			'first-appearance order, Auto not grouped',
		);
		assert.strictEqual(providerLabelFor('opencode-go'), 'OpenCode Go');
		assert.strictEqual(providerLabelFor('glm'), 'GLM');
		assert.strictEqual(providerLabelFor('kimi'), 'Kimi');
		assert.strictEqual(providerLabelFor('mimo'), 'MiMo');
		assert.strictEqual(providerLabelFor('openrouter'), 'OpenRouter');
		assert.strictEqual(providerLabelFor('qwen'), 'Qwen');
		assert.strictEqual(providerLabelFor('some-new-vendor'), 'Some new vendor', 'unknown ids humanize');
	});

	test('setup rows cover unconfigured providers with a default base only', async () => {
		const kernel = await createTestKernel({
			config: { providers: { only: { provider: 'deepseek', base: 'https://api.deepseek.com', model: 'deepseek-flash' } } },
		});
		try {
			const rows = kernel.ctx.model.setupChoices();
			const ids = rows.map((row) => row.id);
			assert.ok(ids.every((id) => id.startsWith('__setup:')), 'setup ids never look like refs');
			// deepseek already has an endpoint; custom has no default base.
			assert.ok(!ids.some((id) => id.includes('deepseek') || id.includes('custom')));
			// opencode-go now ships its console origin, so it is a whole-provider setup row.
			assert.ok(ids.includes('__setup:opencode-go'), 'opencode-go is a setup row');
			for (const id of ['glm:glm-5.4', 'kimi:kimi-k3.1-pro', 'mimo:mimo-v2.6-pro', 'qwen', 'openrouter']) {
				assert.ok(ids.includes(`__setup:${id}`), `${id} is offered as a setup row`);
			}
			// openai ships no catalog: one whole-vendor row. google/anthropic ship catalogs: model rows.
			assert.ok(ids.includes('__setup:openai'), 'openai is a single setup row');
			assert.ok(ids.includes('__setup:google:gemini-3.8-flash'), 'google lists its catalog model');
			assert.ok(!ids.includes('__setup:google'), 'a catalog provider never gets a suffix-less row');
			assert.ok(ids.some((id) => id.startsWith('__setup:anthropic:')), 'anthropic lists its catalog models');
			for (const row of rows) {
				assert.ok(row.providerLabel, 'every row carries its display name');
			}
		} finally {
			await kernel.dispose();
		}
	});

	test('the model cache follows the key, so a new key is not stuck on the old list', async () => {
		const kernel = await createTestKernel({
			config: { providers: { p: { provider: 'custom', base: 'https://p.test', model: 'fallback', keyEnv: 'P_KEY' } } },
		});
		try {
			let asked = 0;
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					asked += 1;
					return ['one-model'];
				},
			});
			let choices = await kernel.ctx.model.availableModels();
			assert.deepStrictEqual(choices.map((choice) => choice.label), ['one-model', 'Auto']);
			assert.strictEqual(asked, 1);
			// The same read is cached.
			await kernel.ctx.model.availableModels();
			assert.strictEqual(asked, 1);
			// A key appears (stored, endpoint-scoped): the cached no-key list is not served.
			await kernel.ctx.model.setSecret('p', 'sk-p', 'https://p.test');
			choices = await kernel.ctx.model.availableModels();
			assert.strictEqual(asked, 2, 'the key change alone re-reads the endpoint');
			assert.strictEqual(choices[0]!.needsKey, false);
		} finally {
			await kernel.dispose();
		}
	});

	test('a provider catalog backs an endpoint that cannot list models', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					g: { provider: 'glm', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3' },
				},
			},
		});
		try {
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					throw new Error('models endpoint unavailable');
				},
			});
			const choices = await kernel.ctx.model.availableModels({ refresh: true });
			const labels = choices.filter((choice) => choice.id.startsWith('g:')).map((choice) => choice.label);
			assert.ok(labels.includes('GLM-5.4'), 'the definition catalog is the offline menu');
			assert.ok(choices.some((choice) => choice.modelId === 'glm-5.3'), 'the declared model is kept');
			const probe = await kernel.ctx.model.probeProvider(kernel.ctx.model.providerFor('g:glm-5.3')!, '');
			assert.ok(probe.models.some((model) => model.id === 'glm-5.4'), 'the wizard still offers catalog models');
			assert.match(probe.error ?? '', /models endpoint unavailable/);
		} finally {
			await kernel.dispose();
		}
	});

	test('OpenRouter model ids keep slashes and colon suffixes', () => {
		const ref = 'openrouter:openai/gpt-5.2:free';
		assert.deepStrictEqual(parseModelRef(ref), { providerId: 'openrouter', model: 'openai/gpt-5.2:free' });
		assert.strictEqual(formatModelId('openrouter', 'openai/gpt-5.2:free'), ref);
	});

	test('a failed model list keeps the error for the wizard', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					throw new Error('model list failed (401): invalid key');
				},
			});
			const probe = await kernel.ctx.model.probeProvider(kernel.ctx.model.providerFor('auto')!, '');
			assert.ok(probe.ids.includes('deepseek-flash'), 'the catalog backs the failed listing');
			assert.ok(probe.models.length > 0);
			assert.match(probe.error ?? '', /401/);
			const choices = await kernel.ctx.model.availableModels();
			assert.match(choices[0]!.description, /models not listed/);
		} finally {
			await kernel.dispose();
		}
	});

	test('agent runs the tool loop, streams events and records the transcript', async () => {
		const kernel = await createTestKernel();
		try {
			let calls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls += 1;
					if (calls === 1) {
						const toolCall: ToolCall = { id: 'c1', name: 'probe', arguments: JSON.stringify({ value: '42' }) };
						request.emit('working');
						return { message: { role: 'assistant', content: 'working', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 5, output: 3 } };
					}
					const last = [...request.messages].reverse().find((message) => message.role === 'tool');
					const text = `done: ${last?.content ?? ''}`;
					request.emit(text);
					return { message: { role: 'assistant', content: text }, toolCalls: [], usage: { input: 2, output: 2 } };
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: 'probe tool',
						parameters: objectSchema({ value: { type: 'string' } }, ['value']),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						async execute(args) {
							const { value } = args as { value: string };
							return `probe:${value}`;
						},
					},
				]),
			);
			const events: string[] = [];
			kernel.ctx.on('agent/token', () => events.push('token'));
			kernel.ctx.on('agent/tool-start', () => events.push('tool-start'));
			kernel.ctx.on('agent/tool-result', () => events.push('tool-result'));
			kernel.ctx.on('agent/turn-end', () => events.push('turn-end'));
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(result.text, 'done: probe:42');
			assert.deepStrictEqual(events, ['token', 'tool-start', 'tool-result', 'token', 'turn-end']);
			const session = kernel.ctx.sessions.require(result.sessionId);
			assert.deepStrictEqual(
				session.transcript.map((message) => message.role),
				['user', 'assistant', 'tool', 'assistant'],
			);
			assert.strictEqual(session.usage.requests, 2);
		} finally {
			await kernel.dispose();
		}
	});

	test('a session sums cache hits only from requests that report them', async () => {
		const kernel = await createTestKernel();
		try {
			const reports: Array<number | undefined> = [60, undefined, 0];
			let calls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					const cached = reports[Math.min(calls, reports.length - 1)];
					calls += 1;
					const usage =
						cached === undefined ? { input: 100, output: 10 } : { input: 100, output: 10, cached };
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage };
				},
			});
			const first = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'one', surface: 'test' });
			const session = () => kernel.ctx.sessions.require(first.sessionId);
			assert.strictEqual(session().usage.cachedTokens, 60);
			assert.strictEqual(session().usage.inputTokens, 100);
			await kernel.ctx.agent.runTurn({ text: 'two', surface: 'test', sessionId: first.sessionId });
			assert.strictEqual(session().usage.cachedTokens, 60, 'an unreported request adds nothing');
			assert.strictEqual(session().usage.inputTokens, 200);
			await kernel.ctx.agent.runTurn({ text: 'three', surface: 'test', sessionId: first.sessionId });
			assert.strictEqual(session().usage.cachedTokens, 60, 'a reported zero adds nothing and keeps the field');
			assert.strictEqual(session().usage.inputTokens, 300);
			assert.strictEqual(session().usage.last?.input, 100);
			assert.strictEqual(session().usage.last?.cached, 0, 'the last request keeps its own zero');
		} finally {
			await kernel.dispose();
		}
	});

	test('approval waterfall routes by surface: deny rejects, allow executes', async () => {
		const kernel = await createTestKernel({ config: { approval: 'manual' } });
		try {
			let calls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls += 1;
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = { id: `c${calls}`, name: 'probe', arguments: '{}' };
						return { message: { role: 'assistant', content: 'working', toolCalls: [toolCall] }, toolCalls: [toolCall] };
					}
					const text = last?.content.startsWith('Rejected') ? 'rejected ok' : 'executed ok';
					return { message: { role: 'assistant', content: text }, toolCalls: [] };
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: '',
						parameters: objectSchema({}),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						execute: async () => 'ran',
					},
				]),
			);
			const requests: ApprovalRequest[] = [];
			let decision: 'allow' | 'deny' = 'deny';
			kernel.ctx.on('approval/request', (request, next) => {
				if (request.surface !== 'test') {
					return next();
				}
				requests.push(request);
				return decision;
			});
			let toolStarts = 0;
			kernel.ctx.on('agent/tool-start', () => {
				toolStarts += 1;
			});

			const rejected = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(requests.length, 1);
			assert.strictEqual(toolStarts, 0);
			assert.strictEqual(rejected.text, 'rejected ok');
			assert.strictEqual(kernel.ctx.sessions.require(rejected.sessionId).cursor, null);

			decision = 'allow';
			const allowed = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(requests.length, 2);
			assert.strictEqual(toolStarts, 1);
			assert.strictEqual(allowed.text, 'executed ok');
		} finally {
			await kernel.dispose();
		}
	});

	test('ask_user renders through question/request and falls back to the native host', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.plugin(askTools);
			let calls = 0;
			const toolResults: string[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls += 1;
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = {
							id: `c${calls}`,
							name: 'ask_user',
							arguments: JSON.stringify({ question: 'Pick one', options: ['a', 'b'] }),
						};
						return { message: { role: 'assistant', content: 'asking', toolCalls: [toolCall] }, toolCalls: [toolCall] };
					}
					toolResults.push(last?.content ?? '');
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
				},
			});
			const seen: QuestionRequest[] = [];
			kernel.ctx.on('question/request', (request, next) => {
				if (request.surface !== 'test') {
					return next();
				}
				seen.push(request);
				return request.options?.length ? ['b'] : ['typed'];
			});
			let native = 0;
			kernel.host.ask = async () => {
				native += 1;
				return ['native'];
			};

			const panel = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(panel.text, 'done');
			assert.strictEqual(seen.length, 1);
			assert.deepStrictEqual(seen[0]?.options, ['a', 'b']);
			assert.strictEqual(seen[0]?.multi, undefined);
			assert.strictEqual(seen[0]?.sessionId, panel.sessionId);
			assert.strictEqual(toolResults[0], 'b');
			assert.strictEqual(native, 0);

			const other = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'other' });
			assert.strictEqual(other.text, 'done');
			assert.strictEqual(seen.length, 1, 'a different surface delegates');
			assert.strictEqual(toolResults[1], 'native');
			assert.strictEqual(native, 1);
		} finally {
			await kernel.dispose();
		}
	});

	test('a stopped ask_user question settles without an answer', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.plugin(askTools);
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					const toolCall: ToolCall = { id: 'c1', name: 'ask_user', arguments: JSON.stringify({ question: 'Pick' }) };
					return { message: { role: 'assistant', content: 'asking', toolCalls: [toolCall] }, toolCalls: [toolCall] };
				},
			});
			let request: QuestionRequest | undefined;
			let asked!: () => void;
			const seen = new Promise<void>((resolve) => {
				asked = resolve;
			});
			kernel.ctx.on('question/request', (value, next) => {
				if (value.surface !== 'test') {
					return next();
				}
				request = value;
				asked();
				return new Promise<string[]>((resolve) => {
					value.signal.addEventListener('abort', () => resolve([]), { once: true });
				});
			});
			const turn = kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			await seen;
			kernel.ctx.agent.stop(kernel.sessionId);
			const result = await turn;
			assert.ok(request);
			assert.strictEqual(request.signal.aborted, true);
			assert.ok(result.sessionId);
		} finally {
			await kernel.dispose();
		}
	});

	test('a turn suspended on approval keeps the work it has done in the session transcript', async () => {
		const kernel = await createTestKernel({ config: { approval: 'manual' } });
		try {
			let calls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					calls += 1;
					if (calls === 1) {
						const toolCall: ToolCall = { id: 'c1', name: 'probe', arguments: '{}' };
						return { message: { role: 'assistant', content: 'calling', toolCalls: [toolCall] }, toolCalls: [toolCall] };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: '',
						parameters: objectSchema({}),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						execute: async () => 'ran',
					},
				]),
			);
			// Hold the approval open: the turn parks at the gate, which is where the chat used to be
			// left with nothing but the prompt until the turn ended.
			let asked: (() => void) | undefined;
			let answer: ((decision: 'allow') => void) | undefined;
			const question = new Promise<void>((resolve) => {
				asked = resolve;
			});
			kernel.ctx.on('approval/request', (request, next) => {
				if (request.surface !== 'test') {
					return next();
				}
				asked?.();
				return new Promise<ApprovalDecision>((resolve) => {
					answer = resolve;
				});
			});
			const turn = kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			await question;
			const parked = kernel.ctx.sessions.active();
			assert.ok(parked, 'a session is active');
			assert.ok(parked.cursor, 'the turn is parked at the gate');
			assert.deepStrictEqual(
				parked.transcript.map((message) => message.role),
				['user', 'assistant'],
				'the parked turn keeps the assistant message that asked for the call',
			);
			assert.strictEqual(parked.transcript[1]?.toolCalls?.[0]?.name, 'probe');
			answer?.('allow');
			const result = await turn;
			assert.strictEqual(result.text, 'done');
			assert.deepStrictEqual(
				kernel.ctx.sessions.require(result.sessionId).transcript.map((message) => message.role),
				['user', 'assistant', 'tool', 'assistant'],
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('a host without an OS sandbox refuses a shell tool before it reaches a surface', async () => {
		const kernel = await createTestKernel({ config: { approval: 'universal_accept', mode: 'aw' } });
		try {
			kernel.host.sandboxValue = 'none';
			let calls = 0;
			let rejected = '';
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls += 1;
					const answer = request.messages.find((message) => message.role === 'tool');
					if (answer) {
						rejected = answer.content;
					}
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = { id: `c${calls}`, name: 'probe_shell', arguments: '{}' };
						return { message: { role: 'assistant', content: 'working', toolCalls: [toolCall] }, toolCalls: [toolCall] };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe_shell',
						description: '',
						parameters: objectSchema({}),
						capability: 'shell_ro',
						needsNetwork: false,
						needsWorkspace: false,
						execute: async () => 'ran',
					},
				]),
			);
			const requests: ApprovalRequest[] = [];
			kernel.ctx.on('approval/request', (request, next) => {
				if (request.surface !== 'test') {
					return next();
				}
				requests.push(request);
				return 'deny';
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(requests.length, 0, 'the unenforceable call never reaches a surface');
			assert.match(rejected, /Rejected: .*needs an OS sandbox/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a host without an OS sandbox treats the saved mode as No sandbox', async () => {
		const kernel = await createTestKernel({
			config: { sandboxMode: 'workspace-write', mode: 'aw', approval: 'universal_accept', network: false },
		});
		try {
			kernel.host.sandboxValue = 'none';
			assert.strictEqual(kernel.ctx.settings.get().sandboxMode, 'no-sandbox');
			await assert.rejects(() => kernel.ctx.settings.update('sandboxMode', 'workspace-write'), /no OS sandbox/);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			kernel.ctx.sessions.updateSettings(session, { sandboxMode: 'read-only' });
			assert.strictEqual(kernel.ctx.settings.get(session).sandboxMode, 'no-sandbox');
			assert.notStrictEqual(session.settings?.sandboxMode, 'read-only');

			await kernel.ctx.plugin(fsTools);
			const write = kernel.ctx.tools.get('write_file');
			assert.ok(write);
			const outside = join(kernel.root, 'outside.txt');
			const written = await write.execute({ path: outside, content: 'open' }, directToolContext(kernel));
			assert.match(String(written), /wrote /);
			assert.strictEqual(readFileSync(outside, 'utf8'), 'open');

			const rules = { allow: [], ask: [], deny: [] };
			const locked = kernel.ctx.agent.policyFor(session);
			assert.strictEqual(locked.sandboxMode, 'no-sandbox');
			assert.strictEqual(
				gateCalls([call('run_shell', { command: 'echo hi' })], lookup, locked, rules, gateEnv('none')).decision,
				'reject',
				'network off still refuses a writable shell',
			);
			assert.match(
				gateCalls([call('run_shell', { command: 'echo hi' })], lookup, locked, rules, gateEnv('none')).reason,
				/network access policy/,
			);
			await kernel.ctx.settings.update('network', true);
			const online = kernel.ctx.agent.policyFor(session);
			assert.strictEqual(
				gateCalls([call('run_shell', { command: 'echo hi' })], lookup, online, rules, gateEnv('none')).decision,
				'allow',
			);
			assert.strictEqual(
				gateCalls([call('run_shell_readonly', { command: 'echo hi' })], lookup, online, rules, gateEnv('none')).decision,
				'reject',
			);
			assert.strictEqual(
				gateCalls([call('run_shell_test', { command: 'npm test' })], lookup, { ...online, workMode: 'sw' }, rules, gateEnv('none'))
					.decision,
				'reject',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('an approval response policy of never denies without a surface', async () => {
		const kernel = await createTestKernel({ config: { approval: 'manual', approvalResponse: 'never', mode: 'aw' } });
		try {
			let calls = 0;
			let rejected = '';
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls += 1;
					const answer = request.messages.find((message) => message.role === 'tool');
					if (answer) {
						rejected = answer.content;
					}
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = { id: `c${calls}`, name: 'probe_read', arguments: '{}' };
						return { message: { role: 'assistant', content: 'working', toolCalls: [toolCall] }, toolCalls: [toolCall] };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
				},
			});
			let ran = 0;
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe_read',
						description: '',
						parameters: objectSchema({}),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						execute: async () => {
							ran += 1;
							return 'ran';
						},
					},
				]),
			);
			const requests: ApprovalRequest[] = [];
			kernel.ctx.on('approval/request', (request, next) => {
				if (request.surface !== 'test') {
					return next();
				}
				requests.push(request);
				return 'allow';
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(requests.length, 0, 'the request never reaches a surface');
			assert.strictEqual(ran, 0, 'the denied call did not run');
			assert.match(rejected, /Rejected: manual approval/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a custom graph that wires around the gate cannot run a tool', async () => {
		const graph = `%% default: agent

%% graph: agent
flowchart TD
  %% start: llm
  llm["llm.complete"] -->|route: agent.after-llm| calls["agent.calls"]
  llm -->|route: agent.after-llm| End
  calls --> tools["agent.tools"]
  tools --> llm
`;
		const kernel = await createTestKernel({ config: { mode: 'ro', approval: 'universal_accept', graph } });
		try {
			let ran = 0;
			let seen = '';
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					const answer = request.messages.find((message) => message.role === 'tool');
					if (answer) {
						seen = answer.content;
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
					}
					const toolCall: ToolCall = { id: 'c1', name: 'probe_read', arguments: '{}' };
					return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall] };
				},
			});
			await kernel.ctx.plugin(
				toolset([
					{
						name: 'probe_read',
						description: '',
						parameters: objectSchema({}),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						execute: async () => {
							ran += 1;
							return 'ran';
						},
					},
				]),
			);
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.strictEqual(ran, 0, 'the tool never ran');
			assert.match(seen, /not authorized by the tool policy/);
		} finally {
			await kernel.dispose();
		}
	});
});
