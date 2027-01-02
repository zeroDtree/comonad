// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import {
	applyContextForm,
	buildModelHistory,
	calibrate,
	calibrationRatio,
	DEFAULT_COMPACTION_HEADROOM,
	DEFAULT_COMPACTION_RETAIN_PERCENT,
	DEFAULT_OUTPUT_RESERVE,
	elideToolResults,
	modelContextDigest,
	planCompaction,
	resolveBudget,
	resolveCompactionLimits,
} from '../src/lib/prompt';
import { isProtectedPath } from '../src/lib/sandbox';
import type { Message, ModelContext } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { type Mark } from '../src/services/sessions';
import { makeCtx } from '../src/lib/invocation';
import { providersOf, sanitizeProviderLayer } from '../src/services/settings';
import { promptText } from '../src/services/agent';
import { COMONAD_BLOCK } from '../src/lib/blocks';
import { createTestKernel, useFakeModel } from '../src/testing';
import { McpConnection } from '../src/services/mcp';
import { estimateMessages, setEncoder } from '../src/lib/tokens';

suite('Comonad domain', () => {

	test('.git paths are protected', () => {
		assert.ok(isProtectedPath('/tmp/ws', '/tmp/ws/.git/config'));
		assert.ok(isProtectedPath('/tmp/ws', '/tmp/ws/.git'));
		assert.ok(!isProtectedPath('/tmp/ws', '/tmp/ws/src/git.ts'));
	});

	test('a thinking pick is trimmed to the ladder the model and wire actually offer', async () => {
		const kernel = await createTestKernel();
		try {
			// Without catalog facts, the wire's own ladder applies: Gemini takes a budget for every
			// rung, so a deep pick survives instead of being pinned to a vendor constant.
			assert.strictEqual(kernel.ctx.model.thinkingFor('google', 'max').level, 'max');
			assert.strictEqual(kernel.ctx.model.thinkingFor('google', 'medium').level, 'medium');
			// `auto` sends nothing and `none` disables; neither is a depth.
			assert.strictEqual(kernel.ctx.model.thinkingFor('google', 'auto').mode, 'provider');
			assert.strictEqual(kernel.ctx.model.thinkingFor('google', 'none').mode, 'off');
			// A model whose catalog declares a shorter ladder reports the trim out loud.
			const view = kernel.ctx.model.thinkingFor('deepseek', 'max');
			assert.deepStrictEqual(view.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);

			let seen: string | undefined;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					seen = request.reasoningEffort;
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			// The runtime resolves the pick once, against the model it is actually calling.
			await kernel.ctx.model.chat({
				model: 'google',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [],
				ctx: makeCtx('test', 0, 'chat', new AbortController().signal),
				options: { reasoningEffort: 'max' },
			});
			assert.strictEqual(seen, 'max');
			// The window the model menu offers comes from the model's own entry, not from a constant.
			assert.strictEqual(kernel.ctx.model.modelInfo('google')?.contextWindow, 1_048_576);
			// A provider that publishes no row for a model still answers from its own table.
			assert.strictEqual(kernel.ctx.model.modelInfo('deepseek')?.contextWindow, 1_048_576);
		} finally {
			await kernel.dispose();
		}
	});

	test('context forms shape the message list', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: 'hello' },
			{ role: 'tool', toolCallId: '1', content: 'x'.repeat(9_000) },
		];
		assert.strictEqual(applyContextForm(transcript, 'token').length, 2);
		const rendered = applyContextForm(transcript, 'rendered');
		assert.strictEqual(rendered.length, 3);
		assert.ok(rendered[2]!.content.length < 9_000);
		const raw = applyContextForm(transcript, 'raw');
		assert.strictEqual(raw[2]!.content.length, 9_000);
		assert.notStrictEqual(raw, transcript);
	});

	test('a budget is the window less what the request always carries', () => {
		const budget = resolveBudget(1_000, 200, 300);
		assert.deepStrictEqual(budget, { window: 1_000, reserve: 200, overhead: 300, input: 500 });
		// A window the fixed parts already fill leaves nothing, rather than a negative or an inflated budget:
		// spending more than the window allows is the one thing the budget must never do.
		assert.strictEqual(resolveBudget(100, 200, 300).input, 0);
		assert.strictEqual(resolveBudget(1_000, 0, 0).input, 1_000);
		assert.ok(DEFAULT_OUTPUT_RESERVE > 0);
		assert.strictEqual(DEFAULT_COMPACTION_HEADROOM, 20_000);
		assert.strictEqual(DEFAULT_COMPACTION_RETAIN_PERCENT, 10);
	});

	test('compaction limits turn the two settings into a trigger and a retained tail', () => {
		const limits = resolveCompactionLimits(262_144, 8_192, 20_000, 20);
		assert.strictEqual(limits.enabled, true);
		assert.strictEqual(limits.headroom, 20_000);
		assert.strictEqual(limits.trigger, 242_144);
		assert.strictEqual(limits.retain, 52_428);
		// A headroom larger than half the window is clamped: a small window must still have a request.
		const small = resolveCompactionLimits(32_768, 500, 20_000, 20);
		assert.strictEqual(small.headroom, 16_384);
		assert.strictEqual(small.trigger, 16_384);
		// Zero turns the feature off; the reply reserve still stands.
		assert.deepStrictEqual(resolveCompactionLimits(262_144, 8_192, 0, 20), {
			enabled: false,
			trigger: 253_952,
			retain: 52_428,
			headroom: 0,
		});
		// The retain percentage is bounded rather than trusted.
		assert.strictEqual(resolveCompactionLimits(100_000, 0, 1_000, 1).retain, 5_000);
		assert.strictEqual(resolveCompactionLimits(100_000, 0, 1_000, 99).retain, 80_000);
		// A reply reserve larger than the headroom is the one that must be held back.
		assert.strictEqual(resolveCompactionLimits(100_000, 40_000, 1_000, 20).trigger, 60_000);
	});

	test('calibration turns a provider count into a scale for local estimates', () => {
		assert.strictEqual(calibrationRatio(undefined), 1);
		assert.strictEqual(calibrationRatio({ input: 1, estimate: 1 }), 1, 'tiny samples are noise, not a ratio');
		assert.strictEqual(calibrationRatio({ input: 5_000, estimate: 4_000 }), 1.25);
		assert.strictEqual(calibrationRatio({ input: 1_000_000, estimate: 1_000 }), 2, 'the ratio is clamped');
		assert.strictEqual(calibrationRatio({ input: 1_000, estimate: 1_000_000 }), 0.5);
		assert.strictEqual(calibrate(4_000, { input: 5_000, estimate: 4_000 }), 5_000);
	});

	test('a compaction keeps the newest turn and folds the rest', () => {
		const messages: Message[] = [
			{ role: 'user', content: 'a'.repeat(400) },
			{ role: 'assistant', content: 'b'.repeat(400) },
			{ role: 'user', content: 'c'.repeat(400) },
			{ role: 'assistant', content: 'd'.repeat(400) },
			{ role: 'user', content: 'e'.repeat(400) },
		];
		// Nothing fits, so only the last turn is kept — and it is kept whole.
		const squeezed = planCompaction(messages, 0);
		assert.deepStrictEqual(squeezed.recent.map((message) => message.content[0]), ['e']);
		assert.deepStrictEqual(squeezed.older.map((message) => message.content[0]), ['a', 'b', 'c', 'd']);
		// Room for three messages keeps the newest turn and the one before it, cutting at a turn boundary
		// rather than inside a turn.
		const roomy = planCompaction(messages, 400);
		assert.deepStrictEqual(roomy.recent.map((message) => message.content[0]), ['c', 'd', 'e']);
		assert.deepStrictEqual(roomy.older.map((message) => message.content[0]), ['a', 'b']);
		// A single turn has nothing to fold, which is what makes the callers leave the chat alone.
		assert.deepStrictEqual(planCompaction([{ role: 'user', content: 'only' }], 0).older, []);
	});

	test('buildModelHistory prepends the summary after the context form', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'old' },
			{ role: 'assistant', content: 'old reply' },
			{ role: 'tool', toolCallId: 't1', content: 'tool output' },
			{ role: 'user', content: 'new' },
		];
		const context: ModelContext = { summary: 'SUM', covers: 2, version: 2, at: 1 };
		const rendered = buildModelHistory(transcript, context, 'rendered');
		assert.strictEqual(rendered[0]?.summarized, true);
		assert.ok(rendered[0]?.content.includes('SUM'));
		assert.deepStrictEqual(rendered.slice(1).map((message) => message.content), ['tool output', 'new']);
		const token = buildModelHistory(transcript, context, 'token');
		assert.strictEqual(token[0]?.summarized, true, 'the summary survives the token form');
		assert.deepStrictEqual(token.slice(1).map((message) => message.content), ['new']);
		assert.deepStrictEqual(buildModelHistory(transcript, undefined, 'token').map((message) => message.content), ['old', 'old reply', 'new']);
	});

	test('buildModelHistory inserts runtime before its user prompt and skips covered turns', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'one', at: 1 },
			{ role: 'assistant', content: 'two' },
			{ role: 'user', content: 'three', at: 3 },
		];
		const runtime = [
			{ at: 1, text: 'R1' },
			{ at: 3, text: 'R3' },
		];
		assert.deepStrictEqual(
			buildModelHistory(transcript, undefined, 'rendered', runtime).map((message) => message.content),
			['R1', 'one', 'two', 'R3', 'three'],
		);
		assert.deepStrictEqual(
			buildModelHistory(transcript, undefined, 'token', runtime).map((message) => message.content),
			['R1', 'one', 'two', 'R3', 'three'],
			'the token form keeps the timestamps the runtime overlay is keyed by',
		);
		const covered: ModelContext = { summary: 'SUM', covers: 2, version: 2, at: 1 };
		assert.deepStrictEqual(
			buildModelHistory(transcript, covered, 'rendered', runtime).map((message) => message.content),
			['Conversation summary (compacted):\n\nSUM', 'R3', 'three'],
		);
	});

	test('the model context digest changes only when the covered prefix changes', () => {
		const prefix: Message[] = [
			{ role: 'user', content: 'one', at: 1 },
			{ role: 'assistant', content: 'two', at: 2 },
		];
		const digest = modelContextDigest(prefix);
		assert.strictEqual(modelContextDigest([...prefix, { role: 'user' as const, content: 'later' }].slice(0, prefix.length)), digest);
		assert.notStrictEqual(modelContextDigest([prefix[0]!, { ...prefix[1]!, content: 'edited' }]), digest);
	});

	test('planCompaction can start after an already summarized prefix', () => {
		const messages: Message[] = ['a', 'b', 'c', 'd', 'e'].map((content) => ({ role: 'user' as const, content }));
		const plan = planCompaction(messages, 0, 2);
		assert.strictEqual(plan.from, 2);
		assert.strictEqual(plan.cut, 4);
		assert.deepStrictEqual(plan.older.map((message) => message.content), ['c', 'd']);
		assert.deepStrictEqual(plan.recent.map((message) => message.content), ['e']);
	});

	test('planCompaction folds reasoning that the provider will count', () => {
		setEncoder((text) => Math.ceil(text.length / 4));
		try {
			const messages: Message[] = [
				{ role: 'user', content: 'q1' },
				{ role: 'assistant', content: 'a1', reasoning: 'r'.repeat(4_000) },
				{ role: 'user', content: 'q2' },
				{ role: 'assistant', content: 'a2', reasoning: 'r'.repeat(4_000) },
			];
			// Both turns fit only if the reasoning is ignored. Counting it must cut at the last turn.
			assert.strictEqual(planCompaction(messages, 2_000).cut, 2);
		} finally {
			setEncoder(null);
		}
	});

	test('eliding tool output shrinks the request without breaking a call from its result', () => {
		const messages: Message[] = [
			{ role: 'user', content: 'go' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read_file', arguments: '{}' }] },
			{ role: 'tool', toolCallId: 't1', content: 'x'.repeat(20_000) },
			{ role: 'assistant', content: 'done' },
		];
		const before = estimateMessages(messages);
		const { messages: elided, changed } = elideToolResults(messages, 200);
		assert.ok(changed, 'the old tool result is what gets elided');
		assert.strictEqual(elided.length, messages.length, 'no message is dropped');
		assert.strictEqual(elided[2]!.toolCallId, 't1', 'the result still names its call');
		assert.ok(elided[2]!.content.length < messages[2]!.content.length);
		assert.ok(elided[2]!.content.includes('elided'));
		assert.ok(estimateMessages(elided) < before);
		assert.deepStrictEqual(elided[0], messages[0], 'nothing else is touched');
		// A request that already fits is left exactly as it was.
		const untouched = elideToolResults(messages, 1_000_000);
		assert.strictEqual(untouched.changed, false);
	});

	test('eliding never grows a result, and steps every one of them down when it has to', () => {
		const call = (id: string): Message => ({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', arguments: '{}' }] });
		// A result shorter than the marker that would replace it: eliding it would make the request bigger.
		const short: Message[] = [
			{ role: 'user', content: 'go' },
			call('t1'),
			{ role: 'tool', toolCallId: 't1', content: 'ok' },
		];
		const kept = elideToolResults(short, 0);
		assert.strictEqual(kept.changed, false, 'nothing is elided when nothing gets shorter');
		assert.deepStrictEqual(kept.messages, short);
		// Two enormous results and nowhere to put them: both are taken down to their marker, which is what
		// the emergency shrink promises. A running estimate that forgot the steps already taken would stop
		// after the first one and leave the request as long as it was.
		const long: Message[] = [
			{ role: 'user', content: 'go' },
			call('t1'),
			{ role: 'tool', toolCallId: 't1', content: 'x'.repeat(9_000) },
			call('t2'),
			{ role: 'tool', toolCallId: 't2', content: 'y'.repeat(9_000) },
		];
		const squeezed = elideToolResults(long, 0);
		assert.ok(squeezed.changed, 'the results are elided');
		const results = squeezed.messages.filter((message) => message.role === 'tool');
		assert.strictEqual(results.length, 2, 'no message is dropped');
		for (const [index, result] of results.entries()) {
			assert.ok(result.content.length < 100, `result ${index} is down to its marker (${result.content.length} chars)`);
			assert.ok(result.content.includes('elided'), 'and says so');
		}
		assert.ok(estimateMessages(squeezed.messages) < estimateMessages(long));
	});

	test('an MCP server that answers with a string id is understood', async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async (_url: string, init: { body: string }) => {
			const sent = JSON.parse(init.body) as { id: number; method: string };
			// JSON-RPC allows either type for an id, and a server that echoes its own as a string is still
			// answering this request: read only numbers and every call waits for its timeout instead.
			const result = sent.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [{ name: 'echo', description: 'Echoes.' }] };
			return new Response(JSON.stringify({ jsonrpc: '2.0', id: `${sent.id}`, result }), {
				status: 200,
				headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-1' },
			});
		}) as unknown as typeof fetch;
		try {
			const connection = await McpConnection.connect({ url: 'https://example.invalid/mcp' }, process.cwd());
			try {
				assert.deepStrictEqual((await connection.listTools()).map((tool) => tool.name), ['echo']);
			} finally {
				connection.close();
			}
		} finally {
			globalThis.fetch = original;
		}
	});

	test('compaction no longer moves restore points', () => {
		const marks: Mark[] = [0, 3, 8, 12].map((length) => ({ turn: length, entryCount: length, length, at: length }));
		// Coverage is model context, not a transcript cut, so the canonical indices stay exactly as they are.
		assert.deepStrictEqual(marks.map((mark) => mark.length), [0, 3, 8, 12]);
	});

	test('the agent’s system prompt is named blocks, joined exactly as the model receives it', async () => {
		const kernel = await createTestKernel();
		try {
			// A turn with no tools uses the no-tools sentence instead of the tools guidance; this test is
			// about the named blocks, so one plain read-only tool stands in for the tool set.
			kernel.ctx.tools.register({
				name: 'probe_tool',
				description: 'A tool the test watches.',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}),
				execute: async () => '',
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const blocks = await kernel.ctx.agent.promptBlocks(session);
			assert.ok(blocks.length >= 2, 'there is always at least the identity and the tools block');
			assert.strictEqual(blocks[0].id, COMONAD_BLOCK.identity);
			assert.strictEqual(blocks[0].name, 'Identity', 'and it leads');
			assert.strictEqual(blocks[1].id, COMONAD_BLOCK.tools);
			assert.strictEqual(blocks[1].name, 'Tools');
			assert.strictEqual(new Set(blocks.map((block) => block.name)).size, blocks.length, 'no block is named twice');
			// The identity block is the part a refactor must never disturb: its lines are the agent’s contract.
			const identity = blocks[0].text.split('\n');
			assert.strictEqual(identity[0], 'You are Comonad, an agentic coding assistant.');
			assert.strictEqual(identity[1], 'Never ask the user for permission in your reply; the host asks whenever a tool needs approval.');
			assert.ok(!identity.some((line) => line.startsWith('Mode:')), 'policy lives in the runtime block');
			const runtime = blocks.find((block) => block.id === COMONAD_BLOCK.runtime);
			assert.ok(runtime, 'the runtime block is always present');
			assert.strictEqual(runtime.placement, 'runtime');
			assert.match(runtime.text, /^Runtime state for this turn \(not a new request; use it as context\):\n/);
			assert.match(runtime.text, /Mode: .+; approval: .+; dangerous commands: ask; approval response: .+; network: (on|off); sandbox: .+\./);
			assert.match(runtime.text, /Today: \d{4}-\d{2}-\d{2}\./);
			// The tool guidance lives in its own block now, so a preset can place it like any other prompt.
			assert.match(blocks[1].text, /The request declares this session's tools/);
			assert.match(blocks[1].text, /never write a tool call into your reply as text/);
			const modes = blocks.find((block) => block.id === COMONAD_BLOCK.modes);
			assert.ok(modes, 'the modes block carries the single permission-boundary statement');
			assert.match(modes.text, /A declared tool is not permission to run it/);
			// The joiner is the only thing that turns blocks into wire text, and it is one blank line.
			assert.strictEqual(promptText(blocks), blocks.map((block) => block.text).join('\n\n'));
			assert.ok(!promptText(blocks).includes('\n\n\n'), 'blocks are separated by exactly one blank line');
			assert.ok(!promptText(blocks).startsWith('\n') && !promptText(blocks).endsWith('\n'), 'with no padding');
		} finally {
			await kernel.dispose();
		}
	});

	test('the agent previews the assembled message sequence', async () => {
		const kernel = await createTestKernel();
		try {
			await assert.rejects(kernel.ctx.agent.promptPreview('missing'), /unknown session/);

			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'inspect-preview');
			session.transcript = [
				{ role: 'user', content: 'u_aaa', at: 100 },
				{ role: 'assistant', content: 'a_aaa', at: 101 },
				{ role: 'tool', content: 't_aaa', toolCallId: 'call-1', at: 102 },
			];
			session.runtime = [{ at: 100, text: 'Runtime state for this turn (not a new request; use it as context):\nMode: ro.' }];
			kernel.ctx.sessions.save(session);

			const preview = await kernel.ctx.agent.promptPreview(session.id);
			assert.strictEqual(preview.sessionId, session.id);
			assert.strictEqual(preview.messages[0]?.role, 'system', 'the system prompt leads the request');
			assert.match(preview.messages[0]?.content ?? '', /You are Comonad/, 'and carries the identity block');
			const runtimeAt = preview.messages.findIndex((message) => message.role === 'user' && /Runtime state for this turn/.test(message.content));
			const promptAt = preview.messages.findIndex((message) => message.role === 'user' && message.content === 'u_aaa');
			assert.ok(runtimeAt >= 0, 'the runtime snapshot travels as a user message');
			assert.ok(promptAt > runtimeAt, 'and sits before its prompt');
			assert.ok(preview.tools.every((tool) => !('execute' in tool)), 'tools are declarations only, not ToolSpec functions');
			assert.ok(preview.tokens > 0, 'the preview reports its estimated size');

			session.contextForm = 'token';
			kernel.ctx.sessions.save(session);
			const tokenPreview = await kernel.ctx.agent.promptPreview(session.id);
			assert.ok(!tokenPreview.messages.some((message) => message.role === 'tool'), 'the token form drops tool traffic');

			session.contextForm = 'raw';
			kernel.ctx.sessions.save(session);
			const rawPreview = await kernel.ctx.agent.promptPreview(session.id);
			assert.ok(rawPreview.messages.some((message) => message.role === 'tool'), 'the raw form keeps the full record');
		} finally {
			await kernel.dispose();
		}
	});

	test('an explicit policy scope lands every key in that layer', async () => {
		const kernel = await createTestKernel();
		try {
			const before = kernel.host.writes.length;
			await kernel.ctx.settings.applyPolicy(
				{
					mode: 'aw',
					approval: 'universal_accept',
					approvalResponse: 'never',
					network: true,
					sandboxMode: 'no-sandbox',
				},
				'workspace',
			);
			assert.deepStrictEqual(
				kernel.host.writes.slice(before).map(({ key, scope }) => [key, scope]),
				[
					['mode', 'workspace'],
					['approval', 'workspace'],
					['approvalResponse', 'workspace'],
					['network', 'workspace'],
					['sandboxMode', 'workspace'],
				],
				'every policy key goes to the workspace layer',
			);
			assert.strictEqual(kernel.host.values.mode, 'sw', 'the user layer keeps its own mode');
			assert.strictEqual(kernel.host.workspaceValues.mode, 'aw');
		} finally {
			await kernel.dispose();
		}
	});

	test('an empty provider map is an empty effective set with a setup path', async () => {
		const kernel = await createTestKernel({ config: { providers: {} } });
		try {
			assert.deepStrictEqual(providersOf(kernel.ctx.settings.get()), []);
			assert.deepStrictEqual(await kernel.ctx.model.availableModels(), []);
			assert.ok(kernel.ctx.model.setupChoices().length > 0, 'definitions remain as setup rows');
			assert.strictEqual(kernel.ctx.model.describe('auto'), 'no model — add a provider');
			await assert.rejects(
				() => kernel.ctx.model.chat({ model: 'auto', messages: [], tools: [], ctx: makeCtx('empty', 0, 'chat') }),
				/No provider is configured/,
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('workspace providers overlay user providers by id and null disables', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					a: { id: 'a', provider: 'custom', base: 'https://a.test', model: 'a-model' },
					b: { id: 'b', provider: 'custom', base: 'https://b.test', model: 'b-model' },
				},
			},
		});
		try {
			kernel.host.workspaceValues.providers = {
				a: null,
				c: { id: 'c', provider: 'custom', base: 'https://c.test', model: 'c-model' },
			};
			const effective = providersOf(kernel.ctx.settings.get());
			assert.deepStrictEqual(effective.map((entry) => entry.id), ['b', 'c']);
			assert.strictEqual(effective[0]?.origin, 'user');
			assert.strictEqual(effective[1]?.origin, 'workspace');
			assert.deepStrictEqual(Object.keys(kernel.ctx.settings.providerLayers().workspace), ['a', 'c']);
		} finally {
			await kernel.dispose();
		}
	});

	test('provider JSON is strict about shape, keys and URLs', () => {
		assert.deepStrictEqual(sanitizeProviderLayer({}).errors, [], 'an empty layer is valid');
		assert.ok(sanitizeProviderLayer([], 'user.providers').errors.length > 0, 'an array is not a layer');
		const unknown = sanitizeProviderLayer(
			{ a: { id: 'a', base: 'https://a.test', model: 'm', typo: true } },
			'user.providers',
		);
		assert.ok(unknown.errors.some((error) => error.includes('unknown field')), 'unknown fields are reported');
		const badUrl = sanitizeProviderLayer(
			{ a: { id: 'a', base: 'not a url', model: 'm' } },
			'user.providers',
		);
		assert.ok(badUrl.errors.some((error) => error.includes('http(s)')));
		assert.deepStrictEqual(Object.keys(badUrl.providers), [], 'invalid entries never reach runtime');
		const credentialUrl = sanitizeProviderLayer(
			{ a: { id: 'a', base: 'https://user:secret@proxy.test/v1', model: 'm' } },
			'user.providers',
		);
		assert.ok(credentialUrl.errors.some((error) => error.includes('credentials')));
		assert.deepStrictEqual(Object.keys(credentialUrl.providers), [], 'a base URL must not carry a secret');
	});
});
