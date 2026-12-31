// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message, ToolCall } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { turnsOf } from '../src/lib/turns';
import { COMONAD_BLOCK, COMONAD_BLOCKS, type PromptBlock } from '../src/lib/blocks';
import { applyPromptLayout, defaultPromptLayout, mergeToolLayout, parsePromptLayout, parseToolLayout } from '../src/lib/prompt-layout';
import { createTestKernel, useFakeModel } from '../src/testing';

suite('Generations and prompt layout', () => {
	test('a prompt layout keeps its order, switches and prefixes, and a tool layout its own order', () => {
		const defaults = defaultPromptLayout();
		assert.deepStrictEqual(defaults.map((entry) => entry.id), COMONAD_BLOCKS.map((block) => block.id));
		assert.ok(defaults.every((entry) => entry.enabled && entry.prefix), 'the canonical layout is on, with default prefixes');
		const parsed = parsePromptLayout([
			{ id: COMONAD_BLOCK.runtime, enabled: true, prefix: 'Runtime:' },
			{ id: COMONAD_BLOCK.identity, enabled: false, prefix: '' },
			{ id: 'nope', enabled: false },
			{ id: COMONAD_BLOCK.runtime, enabled: false, prefix: 'duplicate' },
		]);
		assert.strictEqual(parsed[0]?.id, COMONAD_BLOCK.runtime, 'the saved order wins');
		assert.strictEqual(parsed[0]?.enabled, true);
		assert.strictEqual(parsed[0]?.prefix, 'Runtime:');
		assert.strictEqual(parsed.find((entry) => entry.id === COMONAD_BLOCK.identity)?.enabled, false);
		assert.strictEqual(parsed.find((entry) => entry.id === COMONAD_BLOCK.identity)?.prefix, '', 'an empty prefix is deliberate');
		assert.strictEqual(parsed.filter((entry) => entry.id === COMONAD_BLOCK.runtime).length, 1, 'a duplicate is dropped');
		assert.strictEqual(parsed.length, COMONAD_BLOCKS.length, 'every missing block is appended');

		const blocks: PromptBlock[] = [
			{ id: COMONAD_BLOCK.identity, name: 'Identity', prefix: 'I', body: 'body', text: 'I\nbody' },
			{ id: COMONAD_BLOCK.runtime, name: 'Runtime', prefix: 'R', body: 'runtime', text: 'R\nruntime', placement: 'runtime' },
		];
		assert.deepStrictEqual(
			applyPromptLayout(blocks, parsed).map((block) => block.id),
			[COMONAD_BLOCK.runtime],
			'disabled and empty blocks are left out, in layout order',
		);

		const merged = mergeToolLayout(
			[{ name: 'a' }, { name: 'b' }, { name: 'c' }],
			[
				{ name: 'c', enabled: false },
				{ name: 'a', enabled: true },
				{ name: 'gone', enabled: true },
			],
		);
		assert.deepStrictEqual(
			merged.map((entry) => [entry.tool.name, entry.enabled]),
			[
				['c', false],
				['a', true],
				['b', true],
			],
			'configured order first; the rest alphabetical and on',
		);
		assert.deepStrictEqual(
			parseToolLayout([{ name: 'a', enabled: false }, { name: 'a', enabled: true }, { name: '', enabled: true }]),
			[{ name: 'a', enabled: false }],
			'a duplicate or nameless tool is dropped',
		);
	});

	test('the core Tools block is the request’s tool switch', async () => {
		const layout = defaultPromptLayout().map((entry) => (entry.id === COMONAD_BLOCK.tools ? { ...entry, enabled: false } : entry));
		const kernel = await createTestKernel({ config: { prompts: layout } });
		try {
			let ran = 0;
			kernel.ctx.tools.register({
				name: 'probe_tool',
				description: 'A tool the test watches.',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}),
				execute: async () => {
					ran += 1;
					return 'ran';
				},
			});
			const requests: { tools: string[]; messages: Message[] }[] = [];
			let attempts = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					attempts += 1;
					requests.push({ tools: request.tools.map((tool) => tool.name), messages: request.messages });
					if (attempts === 1) {
						const call: ToolCall = { id: 'probe-1', name: 'probe_tool', arguments: '{}' };
						return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const result = await kernel.ctx.agent.runTurn({ text: 'use a tool', sessionId: kernel.sessionId });
			assert.strictEqual(result.text, 'done');
			assert.deepStrictEqual(requests[0]!.tools, [], 'the core Tools block being off sends no tools');
			assert.strictEqual(ran, 0, 'and a call made anyway never runs');
			assert.ok(
				requests[1]!.messages.some((message) => message.role === 'tool' && /Tools entry is off/.test(message.content)),
				'the model is told why',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('the tool layout orders and switches tools, and a switched-off call is refused', async () => {
		const kernel = await createTestKernel({
			config: {
				toolPrompts: [
					{ name: 'z_probe', enabled: true },
					{ name: 'a_probe', enabled: false },
				],
			},
		});
		try {
			const ran: string[] = [];
			for (const name of ['a_probe', 'z_probe']) {
				kernel.ctx.tools.register({
					name,
					description: `The ${name} tool.`,
					capability: 'ro',
					needsNetwork: false,
					needsWorkspace: false,
					parameters: objectSchema({}),
					execute: async () => {
						ran.push(name);
						return name;
					},
				});
			}
			const visible = kernel.ctx.tools.visible(kernel.ctx.agent.policyFor()).map((tool) => tool.name);
			assert.strictEqual(visible[0], 'z_probe', 'the configured order leads');
			assert.ok(!visible.includes('a_probe'), 'a switched-off tool is not offered');
			assert.strictEqual(kernel.ctx.tools.layout().find((entry) => entry.tool.name === 'a_probe')?.enabled, false, 'but it keeps its row and switch');

			const requests: { tools: string[]; messages: Message[] }[] = [];
			let attempts = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					attempts += 1;
					requests.push({ tools: request.tools.map((tool) => tool.name), messages: request.messages });
					if (attempts === 1) {
						const call: ToolCall = { id: 'a-1', name: 'a_probe', arguments: '{}' };
						return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const result = await kernel.ctx.agent.runTurn({ text: 'use a tool', sessionId: kernel.sessionId });
			assert.strictEqual(result.text, 'done');
			assert.strictEqual(attempts, 2, 'the rejection went back to the model once');
			assert.deepStrictEqual(requests[0]!.tools[0], 'z_probe', 'the offered list follows the configured order');
			assert.ok(!requests[0]!.tools.includes('a_probe'), 'and never offers the switched-off tool');
			assert.deepStrictEqual(ran, [], 'the switched-off tool never ran');
			assert.ok(
				requests[1]!.messages.some((message) => message.role === 'tool' && /switched off in Tools/.test(message.content)),
				'the model was told why the call was refused',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('the runtime overlay is model-only and the system prefix survives a turn', async () => {
		const kernel = await createTestKernel();
		try {
			const seen: Message[][] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					seen.push(request.messages);
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const first = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'one', surface: 'test' });
			await kernel.ctx.agent.runTurn({ text: 'two', surface: 'test', sessionId: first.sessionId });
			assert.strictEqual(seen[0]![0]!.content, seen[1]![0]!.content, 'the stable system prompt did not move');
			const runtimeOf = (messages: Message[]) =>
				messages.filter((message) => message.role === 'user' && message.content.startsWith('Runtime state for this turn'));
			assert.strictEqual(runtimeOf(seen[0]!).length, 1);
			assert.strictEqual(runtimeOf(seen[1]!).length, 2, 'the previous runtime stays in the same place');
			const session = kernel.ctx.sessions.require(first.sessionId);
			assert.strictEqual(session.runtime?.length, 2);
			assert.ok(!session.transcript.some((message) => message.content.startsWith('Runtime state for this turn')));
		} finally {
			await kernel.dispose();
		}
	});

	test('the Prompts layout drives the system prompt', async () => {
		const layout = defaultPromptLayout().map((entry) => ({ ...entry }));
		layout.find((entry) => entry.id === COMONAD_BLOCK.identity)!.prefix = 'Custom identity.';
		layout.find((entry) => entry.id === COMONAD_BLOCK.instructions)!.enabled = false;

		const kernel = await createTestKernel({ config: { instructions: true, prompts: layout } });
		try {
			writeFileSync(join(kernel.root, 'ws', 'COMONAD.md'), 'Project rules.');
			let seen: Message[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					seen = request.messages;
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'layout');
			kernel.ctx.agent.pushContext('layout', 'CTX');
			await kernel.ctx.agent.runTurn({ text: 'hi', sessionId: 'layout' });
			const system = seen[0]!.content;
			const runtime = seen.find((message) => message.role === 'user' && message.content.startsWith('Runtime state for this turn'))?.content ?? '';
			assert.ok(system.startsWith('Custom identity.'), 'the edited prefix is used');
			assert.ok(!system.includes('CTX'), 'turn context is not in the stable system prompt');
			assert.ok(runtime.includes('Context:\nCTX'), 'the context block travels in the runtime message');
			assert.ok(!system.includes('Project instructions:'), 'the disabled Instructions block is left out');
		} finally {
			await kernel.dispose();
		}
	});

	test('a continue extends one message, while a quiet turn and an impersonation write none', async () => {
		const kernel = await createTestKernel();
		try {
			const replies = ['first.', 'second.', 'yours.', 'unwritten.'];
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant' as const, content: replies.shift() ?? 'x' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'types');
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'tell me about the salt', sessionId: 'types' });
			const written = (): string[] => kernel.ctx.sessions.require('types').transcript.map((message) => `${message.role}:${message.content}`);
			assert.deepStrictEqual(written(), ['user:tell me about the salt', 'assistant:first.']);

			// Continue: no prompt of its own, and the text lands in the message it carries on.
			await kernel.ctx.agent.runTurn({ text: '', trigger: 'continue', sessionId: 'types' });
			assert.deepStrictEqual(written(), ['user:tell me about the salt', 'assistant:first. second.']);
			assert.strictEqual(kernel.ctx.sessions.require('types').transcript[1]?.continued, true);
			assert.deepStrictEqual(
				turnsOf(kernel.ctx.sessions.require('types').transcript).map((turn) => turn.continued),
				[true],
				'a continuation belongs to the turn it continues',
			);

			// Quiet: the reply comes back to the caller and the transcript is left exactly as it was.
			const before = kernel.ctx.sessions.require('types').transcript;
			const quiet = await kernel.ctx.agent.runTurn({ text: 'answer this privately', trigger: 'quiet', sessionId: 'types' });
			assert.strictEqual(quiet.text, 'yours.', 'a quiet generation still answers');
			assert.deepStrictEqual(kernel.ctx.sessions.require('types').transcript, before, 'and leaves no trace');

			// Impersonate: the text streams back to the caller, so the chat keeps exactly what it had.
			const beforeImpersonation = kernel.ctx.sessions.require('types').transcript;
			const impersonated = await kernel.ctx.agent.runTurn({ text: '', trigger: 'impersonate', sessionId: 'types' });
			assert.strictEqual(impersonated.text, 'unwritten.', 'the text the model wrote for you comes back to the caller');
			assert.deepStrictEqual(kernel.ctx.sessions.require('types').transcript, beforeImpersonation, 'and the chat is left alone until you send it');
		} finally {
			await kernel.dispose();
		}
	});

	test('a continue grows only the last reply, and never cuts the transcript', async () => {
		const kernel = await createTestKernel();
		try {
			const replies = ['still here.'];
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant' as const, content: replies.shift() ?? 'x' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const written = (id: string): string[] => kernel.ctx.sessions.require(id).transcript.map((message) => `${message.role}:${message.content}`);

			// A turn waiting on a tool call has no reply of its own. Merging the continuation into an
			// *older* reply would slice away everything the turn did leave behind.
			const cut = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cut');
			cut.transcript = [
				{ role: 'user', content: 'the first thing' },
				{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
			];
			kernel.ctx.sessions.save(cut);
			await kernel.ctx.agent.runTurn({ text: '', trigger: 'continue', sessionId: 'cut' });
			assert.deepStrictEqual(written('cut'), ['user:the first thing', 'assistant:', 'assistant:still here.'], 'the answer is a turn of its own');

			// A chat that has said nothing has nothing to carry on.
			const empty = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'empty');
			kernel.ctx.sessions.save(empty);
			const refused = await kernel.ctx.agent.runTurn({ text: '', trigger: 'continue', sessionId: 'empty' });
			assert.strictEqual(refused.text, 'There is nothing to continue yet.');
			assert.deepStrictEqual(written('empty'), [], 'and nothing was written');
		} finally {
			await kernel.dispose();
		}
	});

	test('a swipe switches the turn the nav belongs to, not whatever replied last', async () => {
		const kernel = await createTestKernel();
		try {
			const replies = ['one.', 'two.', 'later.'];
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant' as const, content: replies.shift() ?? 'x' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'nav');
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'the first question', sessionId: 'nav' });
			await kernel.ctx.agent.runTurn({ text: '', trigger: 'swipe', sessionId: 'nav' });
			await kernel.ctx.agent.runTurn({ text: 'a second question', sessionId: 'nav' });

			const transcript = (): Message[] => kernel.ctx.sessions.require('nav').transcript;
			const first = turnsOf(transcript())[0]!;
			assert.deepStrictEqual(first.swipes, ['one.', 'two.'], 'the nav is drawn on the turn that carries the versions');
			assert.strictEqual(kernel.ctx.sessions.setSwipe('nav', 0, first.index), true);
			assert.strictEqual(transcript()[1]!.content, 'one.', 'the reply with the versions is the one the nav moves');
			assert.strictEqual(transcript()[transcript().length - 1]!.content, 'later.', 'and the last reply is left alone');
			assert.strictEqual(kernel.ctx.sessions.setSwipe('nav', 7, first.index), false, 'there is no eighth version of that reply');
			assert.strictEqual(transcript()[1]!.content, 'one.', 'a refused switch writes nothing');
		} finally {
			await kernel.dispose();
		}
	});

	test('a swipe keeps every version of a reply, and the first one is the only one replaced', async () => {
		const kernel = await createTestKernel();
		try {
			const replies = ['one.', 'two.', 'three.', 'again.', 'again again.'];
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant' as const, content: replies.shift() ?? 'x' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'swipes');
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'hello there', sessionId: 'swipes' });
			assert.deepStrictEqual(kernel.ctx.sessions.swipeCarry('swipes')?.swipes, ['one.'], 'the first reply is the only version so far');

			await kernel.ctx.agent.runTurn({ text: '', trigger: 'swipe', sessionId: 'swipes' });
			const reply = (id: string): Message => {
				const transcript = kernel.ctx.sessions.require(id).transcript;
				return transcript[transcript.length - 1]!;
			};
			assert.deepStrictEqual(reply('swipes').swipes, ['one.', 'two.'], 'a swipe grows the list instead of replacing it');
			assert.strictEqual(reply('swipes').swipeId, 1);
			assert.strictEqual(reply('swipes').content, 'two.', 'and the version it generated is the one showing');
			assert.strictEqual(reply('swipes').swipeInfo?.length, 2, 'one record per version');
			assert.strictEqual(
				kernel.ctx.sessions.require('swipes').transcript.filter((message) => message.role === 'user').length,
				1,
				'the prompt was not written down twice',
			);
			assert.deepStrictEqual(
				turnsOf(kernel.ctx.sessions.require('swipes').transcript).slice(-1)[0]?.swipes,
				['one.', 'two.'],
				'the turn carries the versions, which is what the panel walks',
			);

			assert.strictEqual(kernel.ctx.sessions.setSwipe('swipes', 0), true);
			assert.strictEqual(reply('swipes').content, 'one.', 'going back shows the version that was there first');
			assert.strictEqual(kernel.ctx.sessions.setSwipe('swipes', 7), false, 'there is no eighth version');

			await kernel.ctx.agent.runTurn({ text: '', trigger: 'regenerate', sessionId: 'swipes' });
			assert.deepStrictEqual(reply('swipes').swipes, ['one.', 'two.', 'three.'], 'a regenerate on a reply with versions adds one');
			assert.strictEqual(kernel.ctx.sessions.require('swipes').transcript.filter((message) => message.role === 'user').length, 1);

			const fresh = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'fresh');
			kernel.ctx.sessions.save(fresh);
			await kernel.ctx.agent.runTurn({ text: 'hello again', sessionId: 'fresh' });
			await kernel.ctx.agent.runTurn({ text: '', trigger: 'regenerate', sessionId: 'fresh' });
			assert.deepStrictEqual(reply('fresh').swipes, ['again again.'], 'one version, replaced');
			assert.strictEqual(reply('fresh').swipeId, 0);
		} finally {
			await kernel.dispose();
		}
	});
});
