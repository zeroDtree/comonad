// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message, NoticeDetail, ToolCall, TurnNote } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { turnsOf } from '../src/lib/turns';
import { type SessionUsage } from '../src/services/sessions';
import { makeCtx } from '../src/lib/invocation';
import { toolset } from '../src/services/tools';
import { createTestKernel, useFakeModel } from '../src/testing';
import { estimateMessages } from '../src/lib/tokens';

/* ------------------------------------------------------------------ images */

/** A chunk with a zero CRC: enough for a reader that never validates one. */
function rawChunk(type: string, data: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, 'latin1');
	return Buffer.concat([head, data, Buffer.alloc(4)]);
}

/** A PNG whose IHDR carries real dimensions; `barePng` writes the signature and chunks only. */
function barePng(): Buffer {
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		rawChunk('IHDR', Buffer.alloc(13)),
		rawChunk('IDAT', Buffer.from([1, 2, 3])),
		rawChunk('IEND', Buffer.alloc(0)),
	]);
}

function pngOf(width: number, height: number): Buffer {
	const png = barePng();
	png.writeUInt32BE(width, 16);
	png.writeUInt32BE(height, 20);
	return png;
}

suite('Cordis kernel', () => {

	test('every completed model round trip publishes the usage it charged', async () => {
		const kernel = await createTestKernel();
		try {
			const reports = [
				{ input: 100, output: 10, cached: 60 },
				{ input: 200, output: 20, cached: 100 },
			];
			let calls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					const usage = reports[Math.min(calls, reports.length - 1)];
					calls += 1;
					if (calls === 1) {
						const toolCall: ToolCall = { id: 'c1', name: 'probe', arguments: JSON.stringify({ value: '42' }) };
						return { message: { role: 'assistant', content: 'working', toolCalls: [toolCall] }, toolCalls: [toolCall], usage };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage };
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
							return `probe:${(args as { value: string }).value}`;
						},
					},
				]),
			);
			const order: string[] = [];
			const measured: Array<{ sessionId: string; turnIndex: number; lastInputTokens?: number; window: number; usage: SessionUsage; context: Record<string, number>; windowSource: string }> = [];
			const estimates: Array<{ sessionId: string; turnIndex: number; estimateTokens: number; window: number; requests: number; context: Record<string, number> }> = [];
			kernel.ctx.on('agent/usage', (ref, snapshot) => {
				order.push('usage');
				measured.push({ sessionId: ref.sessionId, ...snapshot });
			});
			kernel.ctx.on('agent/estimate', (ref, snapshot) => {
				order.push('estimate');
				estimates.push({
					sessionId: ref.sessionId,
					turnIndex: snapshot.turnIndex,
					estimateTokens: snapshot.estimateTokens,
					window: snapshot.window,
					requests: snapshot.usage.requests,
					context: snapshot.context,
				});
			});
			kernel.ctx.on('agent/tool-start', () => order.push('tool-start'));
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			assert.deepStrictEqual(
				order,
				['estimate', 'usage', 'tool-start', 'usage'],
				'the first reply is estimated before it is measured; later round trips are measured',
			);
			assert.strictEqual(measured.length, 2);
			const session = kernel.ctx.sessions.require(result.sessionId);
			assert.strictEqual(estimates.length, 1, 'only the request with no provider count is estimated');
			assert.strictEqual(estimates[0]!.sessionId, result.sessionId);
			assert.strictEqual(estimates[0]!.turnIndex, 0);
			assert.strictEqual(estimates[0]!.requests, 0, 'painted before the provider charged anything');
			assert.strictEqual(estimates[0]!.window, kernel.ctx.agent.windowFor(session));
			assert.ok(estimates[0]!.estimateTokens > 0);
			assert.ok((estimates[0]!.context.identity ?? 0) > 0, 'the provisional card carries the system-prompt rows');
			assert.ok((estimates[0]!.context.conversation ?? 0) > 0, 'and the conversation row');
			for (const event of measured) {
				assert.strictEqual(event.sessionId, result.sessionId);
				assert.strictEqual(event.window, kernel.ctx.agent.windowFor(session));
				assert.strictEqual(event.turnIndex, 0, 'the index flips only when the turn finishes');
			}
			assert.deepStrictEqual(
				[measured[0]!.usage.inputTokens, measured[0]!.usage.outputTokens, measured[0]!.usage.requests, measured[0]!.usage.cachedTokens],
				[100, 10, 1, 60],
			);
			assert.deepStrictEqual(
				[measured[1]!.usage.inputTokens, measured[1]!.usage.outputTokens, measured[1]!.usage.requests, measured[1]!.usage.cachedTokens],
				[300, 30, 2, 160],
			);
			assert.deepStrictEqual(
				measured.map((event) => event.lastInputTokens),
				[100, 200],
				'each event reports the prompt size the provider just measured',
			);
			assert.strictEqual(measured[1]!.usage.cost, session.usage.cost, 'the last event carries the settled cost');
			assert.strictEqual(measured[0]!.usage.inputTokens, 100, 'the event carries a snapshot, not the live object');
			assert.ok((measured[0]!.context.identity ?? 0) > 0, 'a measured event carries the breakdown');
			assert.ok(['chat', 'model', 'fallback'].includes(measured[0]!.windowSource), 'and where its window came from');
			assert.deepStrictEqual(session.lastContext, measured[1]!.context, 'the session keeps the last measured breakdown');
			assert.strictEqual(session.turnIndex, 1);
		} finally {
			await kernel.dispose();
		}
	});

	test('the estimate painted before the first reply is that request\'s calibration sample', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 100, output: 10 } };
				},
			});
			const estimates: number[] = [];
			kernel.ctx.on('agent/estimate', (_ref, snapshot) => estimates.push(snapshot.estimateTokens));
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			const session = kernel.ctx.sessions.require(result.sessionId);
			assert.strictEqual(estimates.length, 1);
			assert.strictEqual(
				estimates[0],
				session.lastEstimateTokens,
				'the painted estimate is the calibration sample for the same request',
			);
			assert.strictEqual(session.lastInputTokens, 100);
		} finally {
			await kernel.dispose();
		}
	});

	test('a provider that reports no usage keeps a fresh estimate for every request', async () => {
		const kernel = await createTestKernel();
		try {
			let calls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					calls += 1;
					if (calls === 1) {
						const toolCall: ToolCall = { id: 'c1', name: 'probe', arguments: JSON.stringify({ value: '42' }) };
						return { message: { role: 'assistant', content: 'working', toolCalls: [toolCall] }, toolCalls: [toolCall] };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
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
							return `probe:${(args as { value: string }).value}`;
						},
					},
				]),
			);
			const estimates: number[] = [];
			let measured = 0;
			kernel.ctx.on('agent/estimate', (_ref, snapshot) => estimates.push(snapshot.estimateTokens));
			kernel.ctx.on('agent/usage', () => {
				measured += 1;
			});
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			const session = kernel.ctx.sessions.require(result.sessionId);
			assert.strictEqual(estimates.length, 2, 'each round trip repaints its own estimate');
			assert.ok(estimates[1]! > estimates[0]!, 'the tool result grew the request');
			assert.strictEqual(measured, 0, 'no provider count was ever published');
			assert.strictEqual(session.lastInputTokens, undefined, 'the chat has no measurement to show');
		} finally {
			await kernel.dispose();
		}
	});

	test('chat carries the stable declaration but executes no tool', async () => {
		const kernel = await createTestKernel({ config: { mode: 'chat' } });
		try {
			let executed = 0;
			kernel.ctx.tools.register({
				name: 'probe_chat_tool',
				description: 'A tool Chat may see but not run.',
				capability: 'rw',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}),
				execute: async () => {
					executed += 1;
					return 'ran';
				},
			});
			let offered: string[] = [];
			const replies: { content: string; toolCalls?: ToolCall[] }[] = [
				{ content: '', toolCalls: [{ id: 'chat-1', name: 'probe_chat_tool', arguments: '{}' }] },
				{ content: 'hello' },
			];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					offered = request.tools.map((tool) => tool.name);
					const reply = replies.shift() ?? { content: 'x' };
					return { message: { role: 'assistant', content: reply.content, toolCalls: reply.toolCalls }, toolCalls: reply.toolCalls ?? [], usage: { input: 1, output: 1 } };
				},
			});
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'hi' });
			assert.strictEqual(result.text, 'hello');
			assert.deepStrictEqual(offered, kernel.ctx.tools.declared().map((tool) => tool.name), 'Chat carries the full declaration');
			assert.strictEqual(executed, 0, 'but its gate rejects every tool');
		} finally {
			await kernel.dispose();
		}
	});

	test('the agent applies the chat context form to model messages', async () => {
		const kernel = await createTestKernel();
		try {
			let seen: Message[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					seen = request.messages;
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'form');
			session.contextForm = 'token';
			session.transcript.push({ role: 'tool', content: 'tool-output', toolCallId: 'x' });
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'hi', sessionId: 'form' });
			assert.ok(seen.some((message) => message.role === 'user'));
			assert.ok(!seen.some((message) => message.role === 'tool'), 'token form drops tool traffic');
		} finally {
			await kernel.dispose();
		}
	});

	test('the agent forwards the chat reasoning effort and summarizes a conversation that no longer fits', async () => {
		const kernel = await createTestKernel();
		try {
			let seen: Message[] = [];
			let effort: string | undefined;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					// The summarization call is the one with two messages and a summarizing system prompt.
					if (request.messages.length === 2 && request.messages[0]!.content.startsWith('You summarize')) {
						return { message: { role: 'assistant', content: 'SUMMARY OF THE EARLIER TURNS' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					seen = request.messages;
					effort = request.reasoningEffort;
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'gen');
			session.reasoningEffort = 'high';
			// A conversation far past the window, so the fold happens whatever the tool definitions cost.
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `ask ${turn} ${'a'.repeat(4_000)}` },
					{ role: 'assistant', content: `answer ${turn} ${'b'.repeat(4_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'gen' });

			assert.strictEqual(effort, 'high');
			// The turns before this one are gone from the request, and the model is told what they said.
			assert.ok(!seen.some((message) => message.content.startsWith('ask 0 ')), 'the folded turns are no longer sent verbatim');
			assert.ok(seen.some((message) => message.content.includes('SUMMARY OF THE EARLIER TURNS')), 'and the summary stands in for them');
			// The newest request is kept word for word, which is the whole point of folding rather than cutting.
			assert.ok(seen.some((message) => message.role === 'user' && message.content === 'the newest ask'));
			// Compaction only changed the model context: the canonical transcript still has every turn.
			const folded = kernel.ctx.sessions.require('gen');
			assert.ok(folded.transcript.some((message) => message.content.startsWith('ask 0 ')), 'the full chat is kept');
			assert.ok(folded.modelContext && folded.modelContext.covers > 0, 'the summary records what it stands in for');
			assert.ok(folded.modelContext!.summary.includes('SUMMARY OF THE EARLIER TURNS'));
		} finally {
			await kernel.dispose();
		}
	});

	test('a request at the configured headroom is summarized before the hard limit', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			let summaryCalls = 0;
			let seen: Message[] = [];
			const notices: { text: string; detail?: NoticeDetail }[] = [];
			kernel.ctx.on('agent/notice', (_ref, text, detail) => notices.push({ text, detail }));
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						summaryCalls += 1;
						return { message: { role: 'assistant', content: 'PROACTIVE SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					seen = request.messages;
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'proactive');
			session.contextWindow = 40_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `old ask ${turn} ${'a'.repeat(8_000)}` },
					{ role: 'assistant', content: `old answer ${turn} ${'b'.repeat(8_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);

			await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'proactive' });

			assert.strictEqual(summaryCalls, 1, 'the turn-start pressure triggered one summary');
			assert.ok(seen.some((message) => message.content.includes('PROACTIVE SUMMARY')), 'the summary stands in for the folded turns');
			assert.ok(!seen.some((message) => message.content.startsWith('old ask 0 ')), 'the oldest turns are gone from the request');
			assert.ok(seen.some((message) => message.role === 'user' && message.content === 'the newest ask'));
			const folded = kernel.ctx.sessions.require('proactive');
			assert.ok(folded.modelContext && folded.modelContext.covers > 0);
			assert.ok(estimateMessages(seen) < 20_000, `the compacted request stays small (${estimateMessages(seen)})`);
			const announced = notices.find((entry) => entry.detail?.kind === 'compaction');
			assert.ok(announced, 'the fold announces a marker');
			assert.ok(announced!.text.startsWith('Summarized '), 'the text notice still travels for other surfaces');
			const note = (announced!.detail as { kind: 'compaction'; note: TurnNote }).note;
			assert.strictEqual(note.anchor, 11, 'the marker follows the committed prompt');
			assert.strictEqual(note.version, folded.modelContext!.version);
			assert.strictEqual(note.covers, folded.modelContext!.covers);
			assert.strictEqual(note.summary, 'PROACTIVE SUMMARY');
			assert.ok(note.folded > 0);
			assert.deepStrictEqual(folded.notes?.map((entry) => entry.anchor), [11]);
			const replay = turnsOf(folded.transcript, 0, folded.notes ?? []);
			assert.deepStrictEqual(replay[replay.length - 1]!.steps.map((step) => step.kind), ['note', 'text'], 'the card opens the newest turn on replay');
		} finally {
			await kernel.dispose();
		}
	});

	test('a growing turn is summarized before its tool output is elided', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			const notices: { text: string; detail?: NoticeDetail }[] = [];
			kernel.ctx.on('agent/notice', (_ref, text, detail) => notices.push({ text, detail }));
			kernel.ctx.tools.register({
				name: 'big_read',
				description: 'Reads something enormous.',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}),
				execute: async () => `START ${'x'.repeat(80_000)} END`,
			});
			let summaryCalls = 0;
			let last: Message[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						summaryCalls += 1;
						return { message: { role: 'assistant', content: 'MIDTURN SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					last = request.messages;
					if (request.tools.some((tool) => tool.name === 'big_read') && !request.messages.some((message) => message.role === 'tool')) {
						const toolCall: ToolCall = { id: 'big-1', name: 'big_read', arguments: '{}' };
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'read it' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'midturn');
			session.contextWindow = 40_000;
			session.policy.maxTokens = 500;
			session.transcript.push(
				{ role: 'user', content: `old ask ${'a'.repeat(4_000)}` },
				{ role: 'assistant', content: `old answer ${'b'.repeat(4_000)}` },
			);
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'read everything', sessionId: 'midturn' });

			assert.strictEqual(result.text, 'read it');
			assert.strictEqual(summaryCalls, 1, 'the turn grew past the headroom and was summarized');
			assert.ok(last.some((message) => message.content.includes('MIDTURN SUMMARY')), 'the summary travels with the next request');
			assert.ok(!last.some((message) => message.content.startsWith('old ask')), 'the earlier turn was folded');
			const toolText = last.filter((message) => message.role === 'tool').map((message) => message.content).join('');
			assert.ok(toolText.includes('x'.repeat(1_000)), 'the current turn’s tool result is still there in full');
			assert.ok(!toolText.includes('elided'), 'the summary made elision unnecessary');
			assert.ok(!notices.some((entry) => entry.text.startsWith('Trimmed older tool output')), 'no trim notice was needed');
			const announced = notices.find((entry) => entry.detail?.kind === 'compaction');
			assert.ok(announced, 'the mid-turn fold announces a marker');
			const note = (announced!.detail as { kind: 'compaction'; note: TurnNote }).note;
			const after = kernel.ctx.sessions.require('midturn');
			assert.strictEqual(note.anchor, 5, 'after the prompt, the call and its result');
			assert.deepStrictEqual(after.notes?.map((entry) => entry.anchor), [5]);
			const replay = turnsOf(after.transcript, 0, after.notes ?? []);
			assert.deepStrictEqual(
				replay[replay.length - 1]!.steps.map((step) => step.kind),
				['tool', 'note', 'text'],
				'the card sits between the step it followed and the next one',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('a provider count calibrates the compaction pressure', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			let summaryCalls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						summaryCalls += 1;
						return { message: { role: 'assistant', content: 'CALIBRATED SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					// The endpoint counts far more than the local estimate: the sample is usable.
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 100_000, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'calibrated');
			session.contextWindow = 1_000_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 4; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `seed ${turn} ${'a'.repeat(1_000)}` },
					{ role: 'assistant', content: `seed answer ${turn} ${'b'.repeat(1_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);

			await kernel.ctx.agent.runTurn({ text: 'first', sessionId: 'calibrated' });
			const measured = kernel.ctx.sessions.require('calibrated');
			const estimate = measured.lastEstimateTokens ?? 0;
			assert.ok(estimate >= 1_000, `the first request leaves a usable sample (${estimate})`);
			assert.strictEqual(measured.lastInputTokens, 100_000);
			// Trigger at local estimate + 2,000: the raw next request fits, twice it does not.
			const window = Math.ceil((estimate + 2_000) * 2);
			measured.contextWindow = window;
			kernel.ctx.sessions.save(measured);
			await kernel.ctx.settings.update('compactionHeadroom', window);

			const before = summaryCalls;
			await kernel.ctx.agent.runTurn({ text: 'second', sessionId: 'calibrated' });

			assert.strictEqual(summaryCalls, before + 1, 'the calibrated pressure crossed the trigger');
			const folded = kernel.ctx.sessions.require('calibrated');
			assert.ok(folded.modelContext && folded.modelContext.covers > 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('a proactive summary that fails is reported once and the turn continues', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			const notices: string[] = [];
			kernel.ctx.on('agent/notice', (_ref, text) => notices.push(text));
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						throw new Error('summarizer down');
					}
					return { message: { role: 'assistant', content: 'still answered' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'failing');
			session.contextWindow = 40_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `old ask ${turn} ${'a'.repeat(8_000)}` },
					{ role: 'assistant', content: `old answer ${turn} ${'b'.repeat(8_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'failing' });

			assert.strictEqual(result.text, 'still answered');
			assert.strictEqual(notices.filter((text) => text.startsWith('Could not summarize')).length, 1, 'one failure notice');
			const after = kernel.ctx.sessions.require('failing');
			assert.strictEqual(after.modelContext, undefined, 'nothing was recorded');
			assert.ok(after.transcript.some((message) => message.content.startsWith('old ask 0 ')), 'the full chat is kept');
		} finally {
			await kernel.dispose();
		}
	});

	test('a reasoning-only summary is reported as reasoning, not as an empty summary', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			const notices: string[] = [];
			kernel.ctx.on('agent/notice', (_ref, text) => notices.push(text));
			let summaryCalls = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						summaryCalls += 1;
					}
					// The summary asks for no thinking; this endpoint thinks anyway, at either level.
					if (request.reasoningEffort === 'none' || request.reasoningEffort === 'low') {
						return { message: { role: 'assistant', content: '', reasoning: 'thinking hard' }, toolCalls: [], usage: { input: 10, output: 5 } };
					}
					return { message: { role: 'assistant', content: 'still answered' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			// A reasoning-only completion is an error with or without the opt-in hint: an empty
			// answer is not a successful one.
			await assert.rejects(
				kernel.ctx.model.complete({
					model: 'auto',
					system: 'sys',
					prompt: 'user',
					ctx: makeCtx('test', 0, 'compaction'),
					options: { reasoningEffort: 'none' },
					rejectReasoningOnly: true,
				}),
				/reasoning but no text/,
			);
			await assert.rejects(
				kernel.ctx.model.complete({ model: 'auto', system: 'sys', prompt: 'user', ctx: makeCtx('test', 0, 'compaction'), options: { reasoningEffort: 'none' } }),
				/reasoning but no text/,
			);

			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'reasoning-only');
			session.contextWindow = 40_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `old ask ${turn} ${'a'.repeat(8_000)}` },
					{ role: 'assistant', content: `old answer ${turn} ${'b'.repeat(8_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'reasoning-only' });

			assert.strictEqual(result.text, 'still answered', 'the turn continues');
			assert.strictEqual(notices.filter((text) => text.includes('reasoning but no text')).length, 1, 'the cause is named once');
			assert.strictEqual(kernel.ctx.sessions.require('reasoning-only').modelContext, undefined, 'nothing was recorded');
			assert.strictEqual(summaryCalls, 2, 'one quiet call and one bounded retry, no more');
		} finally {
			await kernel.dispose();
		}
	});

	test('a summary that came back reasoning-only is retried with thinking headroom', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			const notices: string[] = [];
			kernel.ctx.on('agent/notice', (_ref, text) => notices.push(text));
			const summaries: { effort?: string; maxTokens?: number }[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						summaries.push({ effort: request.reasoningEffort, maxTokens: request.maxTokens });
						if (request.reasoningEffort === 'none') {
							return { message: { role: 'assistant', content: '', reasoning: 'thinking hard' }, toolCalls: [], usage: { input: 10, output: 5 } };
						}
						return { message: { role: 'assistant', content: 'a real summary' }, toolCalls: [], usage: { input: 10, output: 5 } };
					}
					return { message: { role: 'assistant', content: 'still answered' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'thinking-summary');
			session.contextWindow = 40_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `old ask ${turn} ${'a'.repeat(8_000)}` },
					{ role: 'assistant', content: `old answer ${turn} ${'b'.repeat(8_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'thinking-summary' });

			assert.strictEqual(result.text, 'still answered');
			assert.strictEqual(kernel.ctx.sessions.require('thinking-summary').modelContext?.summary, 'a real summary', 'the fold was recorded');
			assert.strictEqual(notices.filter((text) => text.startsWith('Could not summarize')).length, 0, 'the fold succeeded');
			assert.deepStrictEqual(summaries.map((call) => call.effort), ['none', 'low']);
			assert.deepStrictEqual(summaries.map((call) => call.maxTokens), [3_072, 8_192]);
		} finally {
			await kernel.dispose();
		}
	});

	test('a model known to think instead of answering starts quiet calls escalated', async () => {
		const kernel = await createTestKernel();
		try {
			const calls: { effort?: string; maxTokens?: number }[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls.push({ effort: request.reasoningEffort, maxTokens: request.maxTokens });
					if (request.reasoningEffort === 'none') {
						return { message: { role: 'assistant', content: '', reasoning: 'thinking hard' }, toolCalls: [], usage: { input: 10, output: 5 } };
					}
					return { message: { role: 'assistant', content: 'quiet answer' }, toolCalls: [], usage: { input: 10, output: 5 } };
				},
			});
			const quiet = (): Promise<string> =>
				kernel.ctx.model.completeQuiet({
					model: 'auto',
					system: 'sys',
					prompt: 'user',
					ctx: makeCtx('test', 0, 'compaction'),
					maxTokens: 3_072,
					thinkingMaxTokens: 8_192,
				});

			assert.strictEqual(await quiet(), 'quiet answer');
			assert.deepStrictEqual(calls.map((row) => row.effort), ['none', 'low'], 'the probe is retried once');
			assert.deepStrictEqual(calls.map((row) => row.maxTokens), [3_072, 8_192]);

			calls.length = 0;
			assert.strictEqual(await quiet(), 'quiet answer');
			assert.deepStrictEqual(calls.map((row) => row.effort), ['low'], 'the endpoint is remembered');
			assert.deepStrictEqual(calls.map((row) => row.maxTokens), [8_192]);
		} finally {
			await kernel.dispose();
		}
	});

	test('a summary that answers without thinking is not retried', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000 } });
		try {
			const summaries: { effort?: string; maxTokens?: number }[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages.some((message) => message.content.startsWith('You summarize'))) {
						summaries.push({ effort: request.reasoningEffort, maxTokens: request.maxTokens });
						return { message: { role: 'assistant', content: 'a real summary' }, toolCalls: [], usage: { input: 10, output: 5 } };
					}
					return { message: { role: 'assistant', content: 'still answered' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet-summary');
			session.contextWindow = 40_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `old ask ${turn} ${'a'.repeat(8_000)}` },
					{ role: 'assistant', content: `old answer ${turn} ${'b'.repeat(8_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'quiet-summary' });

			assert.strictEqual(result.text, 'still answered');
			assert.strictEqual(kernel.ctx.sessions.require('quiet-summary').modelContext?.summary, 'a real summary');
			assert.deepStrictEqual(summaries, [{ effort: 'none', maxTokens: 3_072 }], 'no retry when the first answer is text');
		} finally {
			await kernel.dispose();
		}
	});

	test('a hand-edited session cannot feed the compaction trigger', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'calib-file');
			session.transcript.push({ role: 'user', content: 'hi' });
			kernel.ctx.sessions.save(session);
			const file = join(kernel.host.storage.sessions, 'calib-file.json');
			const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
			stored.lastInputTokens = 'wrong';
			stored.lastEstimateTokens = -1;
			stored.lastInputModel = 42;
			writeFileSync(file, JSON.stringify(stored));

			const loaded = kernel.ctx.sessions.require('calib-file');
			assert.strictEqual(loaded.lastInputTokens, undefined);
			assert.strictEqual(loaded.lastEstimateTokens, undefined);
			assert.strictEqual(loaded.lastInputModel, undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('a hand-edited notice card is bounded before it reaches the chat', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'notice-file');
			session.transcript.push({
				role: 'user',
				content: '[automated runtime event] Background task update.',
				synthetic: true,
				origin: 'runtime',
				notice: { title: 'Task update', counts: { accepted: 1 }, items: [{ id: 'a', role: 'coder', title: 'A', kind: 'accepted' }] },
			});
			kernel.ctx.sessions.save(session);
			const file = join(kernel.host.storage.sessions, 'notice-file.json');
			const stored = JSON.parse(readFileSync(file, 'utf8')) as { transcript: Array<Record<string, unknown>> };
			// A card is drawn as DOM, so a hand-edited one is bounded and re-worded here, not in the guest.
			stored.transcript[0]!.notice = {
				title: 'x'.repeat(500),
				counts: { accepted: 2, 'not-a-kind': 3, rejected: -1 },
				items: [
					{ id: ' ok ', role: 7, title: null, kind: 'accepted' },
					{ id: 'dropped', role: 'coder', title: 'x', kind: 'exploded' },
					...Array.from({ length: 80 }, (_, index) => ({ id: `n${index}`, role: 'coder', title: 't', kind: 'paused' })),
				],
				more: 'lots',
			};
			writeFileSync(file, JSON.stringify(stored));

			const loaded = kernel.ctx.sessions.require('notice-file');
			const notice = loaded.transcript[0]!.notice;
			assert.ok(notice, 'the card survives a reload');
			assert.strictEqual(notice.title.length, 200, 'the title is bounded');
			assert.deepStrictEqual(notice.counts, { accepted: 2 }, 'only a known status word with a positive count is kept');
			assert.ok(notice.items.length <= 50, `the list is bounded, was ${notice.items.length}`);
			assert.strictEqual(notice.items[0]!.id, 'ok', 'a padded id is trimmed');
			assert.strictEqual(notice.items[0]!.role, 'agent', 'a role that is not a string falls back');
			assert.strictEqual(notice.items[0]!.title, 'ok', 'a missing title falls back to the id');
			assert.ok(
				notice.items.every((item) => item.kind !== 'dropped' && item.kind !== 'exploded'),
				'an unknown status word is dropped, not drawn',
			);
			assert.strictEqual(notice.more, undefined, 'a tail that is not a number is dropped');
		} finally {
			await kernel.dispose();
		}
	});

	test('/context reports the compaction trigger, retain target and pressure', async () => {
		const kernel = await createTestKernel({ config: { compactionHeadroom: 20_000, compactionRetainPercent: 10 } });
		try {
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'context-check');
			session.contextWindow = 262_144;
			session.policy.maxTokens = 8_192;
			session.transcript.push({ role: 'user', content: 'hi' });
			kernel.ctx.sessions.save(session);
			kernel.ctx.sessions.setActive('context-check');

			const measured = kernel.ctx.sessions.require('context-check');
			measured.lastInputTokens = 252_285;
			measured.lastEstimateTokens = 200_000;
			measured.lastInputModel = measured.policy.model;
			kernel.ctx.sessions.save(measured);

			const report = kernel.ctx.agent.contextReport(kernel.sessionId);
			assert.ok(report.includes('automatic compaction: summarize at 242144 tokens'), report);
			assert.ok(report.includes('keep 26214 tokens (10% of the window)'), report);
			assert.ok(report.includes('current pressure:'), report);
			assert.ok(report.includes('×1.26'), report);
		} finally {
			await kernel.dispose();
		}
	});

	test('a compacted token-form chat still sends the summary', async () => {
		const kernel = await createTestKernel();
		try {
			let seen: Message[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						return { message: { role: 'assistant', content: 'TOKEN SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					seen = request.messages;
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'token-sum');
			session.contextForm = 'token';
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `ask ${turn} ${'a'.repeat(4_000)}` },
					{ role: 'assistant', content: `answer ${turn} ${'b'.repeat(4_000)}` },
					{ role: 'tool', toolCallId: `t${turn}`, content: `tool ${turn}` },
				);
			}
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'newest', sessionId: 'token-sum' });
			assert.ok(seen.some((message) => message.summarized === true && message.content.includes('TOKEN SUMMARY')), 'the summary is not filtered by the token form');
			assert.ok(!seen.some((message) => message.role === 'tool'), 'tool traffic is still filtered');
			const after = kernel.ctx.sessions.require('token-sum');
			assert.ok(after.transcript.some((message) => message.content.startsWith('ask 0')), 'the canonical chat is kept');
		} finally {
			await kernel.dispose();
		}
	});

	test('a summarized turn keeps its attachments in the canonical history', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						return { message: { role: 'assistant', content: 'SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const stored = await kernel.ctx.attachments.putImage(pngOf(3, 2), 'pic.png');
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'keep-att');
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			session.transcript.push(
				{ role: 'user', content: `ask 0 ${'a'.repeat(4_000)}`, attachments: [{ ...stored, origin: 'user' }] },
				{ role: 'assistant', content: `answer 0 ${'b'.repeat(4_000)}` },
			);
			for (let turn = 1; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `ask ${turn} ${'a'.repeat(4_000)}` },
					{ role: 'assistant', content: `answer ${turn} ${'b'.repeat(4_000)}` },
				);
			}
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'newest', sessionId: 'keep-att' });
			const after = kernel.ctx.sessions.require('keep-att');
			assert.ok(after.transcript.some((message) => message.attachments?.some((part) => part.kind === 'image' && part.id === stored.id)));
			assert.ok(kernel.ctx.sessions.attachmentIds().has(stored.id), 'the attachment is still referenced');
			assert.ok(kernel.ctx.attachments.read(stored.id), 'and still on disk');
		} finally {
			await kernel.dispose();
		}
	});

	test('cuts below the summarized prefix clear the model context; cuts above keep it', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cut');
			session.transcript = [
				{ role: 'user', content: 'u0' },
				{ role: 'assistant', content: 'a1' },
				{ role: 'user', content: 'u2' },
				{ role: 'assistant', content: 'a3' },
				{ role: 'user', content: 'u4' },
				{ role: 'assistant', content: 'a5' },
				{ role: 'user', content: 'u6' },
				{ role: 'assistant', content: 'a7' },
			];
			kernel.ctx.sessions.recordModelContext(session, 'SUMMARY', 4);
			assert.ok(session.modelContext);
			assert.strictEqual(kernel.ctx.sessions.rewriteAt(session, 6), undefined);
			assert.ok(session.modelContext, 'an edit after the covered prefix keeps the summary');
			const second = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cut2');
			second.transcript = session.transcript.map((message) => ({ ...message }));
			kernel.ctx.sessions.recordModelContext(second, 'SUMMARY', 4);
			assert.strictEqual(kernel.ctx.sessions.rewriteAt(second, 2), undefined);
			assert.strictEqual(second.modelContext, undefined, 'an edit inside the covered prefix clears it');
			const third = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cut3');
			third.transcript = session.transcript.map((message) => ({ ...message }));
			kernel.ctx.sessions.recordModelContext(third, 'SUMMARY', 4);
			kernel.ctx.sessions.truncate('cut3', 2);
			assert.strictEqual(kernel.ctx.sessions.require('cut3').modelContext, undefined, 'truncating below coverage clears it');
			const fourth = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cut4');
			fourth.transcript = session.transcript.map((message) => ({ ...message }));
			kernel.ctx.sessions.recordModelContext(fourth, 'SUMMARY', 4);
			kernel.ctx.sessions.truncate('cut4', 6);
			assert.ok(kernel.ctx.sessions.require('cut4').modelContext, 'truncating above coverage keeps it');
		} finally {
			await kernel.dispose();
		}
	});

	test('a hand-edited covered prefix makes the summary stale', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'stale');
			session.transcript = [
				{ role: 'user', content: 'one' },
				{ role: 'assistant', content: 'two' },
				{ role: 'user', content: 'three' },
			];
			kernel.ctx.sessions.recordModelContext(session, 'SUMMARY', 2);
			session.transcript[0]!.content = 'edited';
			kernel.ctx.sessions.save(session);
			const reloaded = kernel.ctx.sessions.get('stale')!;
			assert.strictEqual(kernel.ctx.sessions.verifyModelContext(reloaded), false);
			assert.strictEqual(reloaded.modelContext, undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('a legacy summary message migrates to model context without entering the canonical log', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'legacy');
			session.transcript = [{ role: 'user', content: 'seed' }];
			kernel.ctx.sessions.save(session);
			const file = join(kernel.host.storage.sessions, 'legacy.json');
			const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
			raw.transcript = [
				{ role: 'system', content: 'Conversation summary (compacted):\n\nOLD SUMMARY', summarized: true, at: 1 },
				{ role: 'user', content: 'recent', at: 2 },
			];
			raw.summary = { text: 'OLD SUMMARY', covers: 5, at: 1 };
			writeFileSync(file, JSON.stringify(raw));
			const loaded = kernel.ctx.sessions.get('legacy')!;
			assert.strictEqual(loaded.modelContext?.summary, 'OLD SUMMARY');
			assert.strictEqual(loaded.modelContext?.covers, 0);
			assert.deepStrictEqual(loaded.transcript.map((message) => message.content), ['recent']);
			assert.strictEqual('summary' in loaded, false, 'the legacy field is stripped');
		} finally {
			await kernel.dispose();
		}
	});
});
