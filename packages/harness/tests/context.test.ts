// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { modelHttpError } from '@comonad/model';
import type { Message, ToolCall } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { makeCtx } from '../src/lib/invocation';
import { DEFAULT_CONTEXT_WINDOW, providersOf } from '../src/services/settings';
import { createTestKernel, useFakeModel } from '../src/testing';

suite('Cordis kernel', () => {

	test('a full rebuild reads the canonical transcript and does not extend the old summary', async () => {
		const kernel = await createTestKernel();
		try {
			let summaryPrompt = '';
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						summaryPrompt = request.messages[1]!.content;
						return { message: { role: 'assistant', content: 'REBUILT' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'rebuild');
			for (let turn = 0; turn < 6; turn += 1) {
				session.transcript.push({ role: 'user', content: `ask ${turn}` }, { role: 'assistant', content: `answer ${turn}` });
			}
			kernel.ctx.sessions.save(session);
			assert.match(await kernel.ctx.agent.compact('rebuild'), /Summarized/);
			const first = kernel.ctx.sessions.require('rebuild').modelContext!;
			assert.match(await kernel.ctx.agent.compact('rebuild', undefined, true), /Rebuilt/);
			assert.ok(!summaryPrompt.includes('extend that summary'), 'a rebuild starts from the canonical transcript');
			const rebuilt = kernel.ctx.sessions.require('rebuild').modelContext!;
			assert.strictEqual(rebuilt.summary, 'REBUILT');
			assert.ok(rebuilt.version > first.version);
			assert.strictEqual(kernel.ctx.sessions.require('rebuild').transcript.length, 12, 'the canonical transcript is kept');
		} finally {
			await kernel.dispose();
		}
	});

	test('a compaction keeps every restore point it can still honour', async () => {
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
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'marks');
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			// Five turns, each with a restore point recorded the way the agent records one: the transcript
			// length at the end of the turn.
			const original: Message[] = [];
			for (let turn = 0; turn < 5; turn += 1) {
				original.push({ role: 'user', content: `ask-${turn}-${'a'.repeat(4_000)}` });
				original.push({ role: 'assistant', content: `answer-${turn}-${'b'.repeat(4_000)}` });
				session.marks.push({ turn, entryCount: turn, length: original.length, at: turn });
			}
			session.transcript.push(...original);
			kernel.ctx.sessions.save(session);

			await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'marks' });

			const folded = kernel.ctx.sessions.require('marks');
			const covers = folded.modelContext?.covers ?? 0;
			assert.ok(covers > 0, 'the turn summarized the older turns for the model');

			// Compaction is model context only: every mark keeps its canonical message index and still
			// lands on the message it always meant.
			for (const length of [2, 4, 6, 8, 10]) {
				const kept = folded.marks.find((mark) => mark.turn === length / 2 - 1);
				assert.ok(kept, `the mark survives (length ${length})`);
				assert.strictEqual(kept.length, length, 'the mark keeps its canonical index');
				assert.strictEqual(folded.transcript[kept.length - 1]?.content, original[length - 1]?.content);
			}
			assert.ok(folded.marks.every((mark) => mark.length <= folded.transcript.length), 'no mark points past the transcript');
		} finally {
			await kernel.dispose();
		}
	});

	test('a long turn is shrunk mid-flight without ever orphaning a tool result', async () => {
		const kernel = await createTestKernel();
		try {
			// A tool whose output alone overruns the window, which is how a turn grows past it.
			kernel.ctx.tools.register({
				name: 'big_read',
				description: 'Reads something enormous.',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}),
				execute: async () => `START ${'x'.repeat(60_000)} END`,
			});
			const calls: Message[][] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					calls.push(request.messages);
					if (request.tools.some((tool) => tool.name === 'big_read') && !request.messages.some((message) => message.role === 'tool')) {
						const toolCall: ToolCall = { id: 'big-1', name: 'big_read', arguments: '{}' };
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'read it all' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'longturn');
			// The window plus the turn's own tool output is well past what one request may carry.
			session.contextWindow = 12_000;
			session.policy.maxTokens = 500;
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'read everything', sessionId: 'longturn' });
			assert.strictEqual(result.text, 'read it all');
			assert.ok(calls.length >= 2, 'the turn took more than one step');

			const last = calls[calls.length - 1]!;
			// The call and its result still travel together: an endpoint refuses a result with no call
			// behind it, so the shrink must never separate them.
			const answered = new Set<string>();
			for (const message of last) {
				if (message.role === 'assistant') {
					for (const call of message.toolCalls ?? []) {
						answered.add(call.id);
					}
				}
				if (message.role === 'tool') {
					assert.ok(answered.has(message.toolCallId ?? ''), `tool result ${message.toolCallId} still names its call`);
				}
			}
			// And the enormous result is no longer carried whole: that is what made room for the answer.
			const toolText = last.filter((message) => message.role === 'tool').map((message) => message.content).join('');
			assert.ok(toolText.includes('elided'), 'the oversized tool output was elided');
			assert.ok(toolText.length < 60_000, `and it shrank rather than being resent whole (${toolText.length} chars)`);
			// The prompt the turn is answering is still there, word for word.
			assert.ok(last.some((message) => message.role === 'user' && message.content === 'read everything'));
		} finally {
			await kernel.dispose();
		}
	});

	test('a fold during a continue moves the reply it extends, and never orphans a tool call', async () => {
		const kernel = await createTestKernel();
		try {
			// A tool whose output alone overruns the window, so the turn's own step is what forces the
			// fold after the request was built.
			kernel.ctx.tools.register({
				name: 'big_read',
				description: 'Reads something enormous.',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}),
				execute: async () => `START ${'x'.repeat(30_000)} END`,
			});
			let step = 0;
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						return { message: { role: 'assistant', content: 'SUMMARY OF THE EARLIER TURNS' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					step += 1;
					if (step === 1) {
						const call: ToolCall = { id: 'big-1', name: 'big_read', arguments: '{}' };
						return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'AND THEN' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cont');
			// A conversation far past the window, so the fold happens before the turn's own messages and
			// the reply a continue extends has to be found again in the transcript the fold leaves.
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 6; turn += 1) {
				session.transcript.push({ role: 'user', content: `ask ${turn} ${'a'.repeat(3_000)}` });
				session.transcript.push({ role: 'assistant', content: `answer ${turn} ${'b'.repeat(3_000)}` });
			}
			kernel.ctx.sessions.save(session);

			await kernel.ctx.agent.runTurn({ text: '', trigger: 'continue', sessionId: 'cont' });

			const after = kernel.ctx.sessions.require('cont');
			assert.ok(after.modelContext && after.modelContext.covers > 0, 'the conversation was summarized');
			assert.ok(after.transcript.some((message) => message.content.startsWith('ask 0')), 'the full chat is kept');
			// The continuation extends the reply it was asked to continue; the canonical index is stable.
			const last = after.transcript[after.transcript.length - 1]!;
			assert.ok(last.continued, 'the continuation is merged into the reply it extends');
			assert.ok(last.content.startsWith('answer 5'), `and lands on that reply (${last.content.slice(0, 20)})`);
			assert.strictEqual(last.content.split('AND THEN').length, 2, 'the continuation is written once');
			assert.ok(!last.toolCalls, 'and never on a call of its own');
			// An assistant call whose result is gone is refused by every endpoint, so the record must not
			// hold one.
			assert.deepStrictEqual(
				after.transcript.filter((message) => message.role === 'assistant' && message.toolCalls?.length),
				[],
				'no call is left without its result',
			);
			assert.ok(after.marks.every((mark) => mark.length <= after.transcript.length), 'no restore point is past the transcript');
		} finally {
			await kernel.dispose();
		}
	});

	test('a fold during a quiet turn leaves the record the summary it folded into', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						return { message: { role: 'assistant', content: 'SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'privately' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet-fold');
			session.contextWindow = 12_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 9; turn += 1) {
				session.transcript.push({ role: 'user', content: `ask ${turn} ${'a'.repeat(3_000)}` });
				session.transcript.push({ role: 'assistant', content: `answer ${turn} ${'b'.repeat(3_000)}` });
			}
			kernel.ctx.sessions.save(session);

			// A quiet turn writes nothing down, so the record it restores has to be the folded one: the
			// summary, the marks and the transcript are one account, and rolling the transcript back alone
			// would leave the other two describing turns that are still there.
			await kernel.ctx.agent.runTurn({ text: 'answer this privately', trigger: 'quiet', sessionId: 'quiet-fold' });

			const after = kernel.ctx.sessions.require('quiet-fold');
			assert.ok(after.modelContext && after.modelContext.covers > 0, 'the summary happened');
			assert.ok(after.transcript.some((message) => message.content.startsWith('ask 0')), 'the full chat is kept');
			assert.ok(after.transcript.some((message) => message.content.startsWith('answer 8')), 'including the newest turn');
			assert.ok(!after.transcript.some((message) => message.content === 'answer this privately'), 'while the quiet prompt is still not a turn of the chat');
			assert.ok(after.marks.every((mark) => mark.length <= after.transcript.length), 'no restore point is past the transcript');
			assert.strictEqual(after.notes, undefined, 'a quiet fold has no visible turn to mark');
		} finally {
			await kernel.dispose();
		}
	});

	test('extending a summary keeps what it already stood in for', async () => {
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
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'twice');
			for (let turn = 0; turn < 6; turn += 1) {
				session.transcript.push({ role: 'user', content: `ask ${turn} ${'a'.repeat(400)}` });
				session.transcript.push({ role: 'assistant', content: `answer ${turn} ${'b'.repeat(400)}` });
			}
			kernel.ctx.sessions.save(session);

			// `/summarize` covers everything before the last prompt, leaving the canonical chat intact.
			await kernel.ctx.agent.compact('twice');
			const covered = kernel.ctx.sessions.require('twice').modelContext!.covers;
			assert.ok(covered > 1, `the first summary stands in for the whole older stretch (${covered})`);
			// A second one has no new older messages to add; the existing summary stays.
			await kernel.ctx.agent.compact('twice');
			const after = kernel.ctx.sessions.require('twice');
			assert.strictEqual(after.modelContext!.covers, covered, 'the summary still stands in for the same turns');
			assert.strictEqual(after.transcript.length, 12, 'and the canonical transcript is untouched');
		} finally {
			await kernel.dispose();
		}
	});

	test('a model with no window of its own uses the fallback, and says so', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'test',
				async chat() {
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			// A provider is configured, but its model carries no window — which is every endpoint added by hand.
			await kernel.ctx.settings.update('providers', {
				custom: { provider: 'custom', base: 'https://example.invalid', model: 'whatever', keyEnv: 'K' },
			});
			await kernel.ctx.settings.update('model', 'custom');
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'nowin');
			assert.strictEqual(kernel.ctx.agent.windowFor(session), DEFAULT_CONTEXT_WINDOW, 'the fallback stands in');
			kernel.ctx.sessions.save(session);

			await kernel.ctx.agent.runTurn({ text: 'hi', sessionId: 'nowin' });
			const report = kernel.ctx.agent.contextReport(kernel.sessionId);
			assert.ok(report.includes(String(DEFAULT_CONTEXT_WINDOW)), 'the report names the window in use');
			assert.ok(report.includes('a fallback'), 'and does not pass a guess off as the model’s own number');
			assert.ok(report.includes('Set `contextWindow` on its provider'), 'and says how to correct it');
		} finally {
			await kernel.dispose();
		}
	});

	test('an endpoint that refuses the prompt as too long is retried once, shrunk', async () => {
		const kernel = await createTestKernel();
		try {
			let attempts = 0;
			let second: Message[] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						return { message: { role: 'assistant', content: 'SUMMARY' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					attempts += 1;
					if (attempts === 1) {
						// Worded the way an endpoint words it, with the status that means "too big".
						throw modelHttpError(400, "This model's maximum context length is 128000 tokens, but you requested 200000");
					}
					second = request.messages;
					return { message: { role: 'assistant', content: 'ok after retry' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'retry');
			// Big enough to fit, so the estimate alone would never have shrunk it: only the endpoint's
			// refusal starts the retry, which is the case the estimate cannot predict.
			session.contextWindow = 400_000;
			for (let turn = 0; turn < 4; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `ask ${turn} ${'a'.repeat(400)}` },
					{ role: 'assistant', content: `answer ${turn} ${'b'.repeat(400)}` },
				);
			}
			session.marks.push({ turn: 0, entryCount: 0, length: 2, at: 0 });
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'retry' });
			assert.strictEqual(result.text, 'ok after retry');
			assert.strictEqual(attempts, 2, 'the request was sent again exactly once');
			assert.ok(!second.some((message) => message.content.startsWith('ask 0')), 'and the retry carried a shrunk conversation');
			assert.ok(second.some((message) => message.role === 'user' && message.content === 'the newest ask'), 'with the newest request still whole');
			assert.strictEqual(second.filter((message) => message.summarized === true).length, 1, 'the retry carries exactly one summary');
			const after = kernel.ctx.sessions.require('retry');
			assert.ok(after.transcript.some((message) => message.content.startsWith('ask 0')), 'while the canonical chat is kept');
			assert.deepStrictEqual(after.marks.map((mark) => mark.length), [2], 'and restore points are untouched');
		} finally {
			await kernel.dispose();
		}
	});

	test('a summary that fails leaves the conversation exactly as it was', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						throw new Error('the summarizer is down');
					}
					return { message: { role: 'assistant', content: 'answered anyway' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'nosum');
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			for (let turn = 0; turn < 5; turn += 1) {
				session.transcript.push(
					{ role: 'user', content: `ask ${turn} ${'a'.repeat(4_000)}` },
					{ role: 'assistant', content: `answer ${turn} ${'b'.repeat(4_000)}` },
				);
			}
			const before = session.transcript.map((message) => message.content);
			kernel.ctx.sessions.save(session);

			const result = await kernel.ctx.agent.runTurn({ text: 'the newest ask', sessionId: 'nosum' });

			// The turn is answered, and nothing of the record was traded away for a summary that never came.
			assert.strictEqual(result.text, 'answered anyway');
			const after = kernel.ctx.sessions.require('nosum');
			assert.strictEqual(after.modelContext, undefined, 'no summary was recorded');
			assert.deepStrictEqual(after.transcript.slice(0, before.length).map((message) => message.content), before);
			assert.ok(after.transcript.some((message) => message.content.startsWith('ask 0')), 'the older turns are still there');
		} finally {
			await kernel.dispose();
		}
	});

	test('a second compaction extends the first summary instead of starting over', async () => {
		const kernel = await createTestKernel();
		try {
			let summaryPrompt = '';
			useFakeModel(kernel, {
				name: 'test',
				async chat(request) {
					if (request.messages[0]!.content.startsWith('You summarize')) {
						summaryPrompt = request.messages[1]!.content;
						return { message: { role: 'assistant', content: 'SUMMARY ONE' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'twice');
			session.contextWindow = 8_000;
			session.policy.maxTokens = 500;
			const grow = (from: number) => {
				for (let turn = from; turn < from + 5; turn += 1) {
					session.transcript.push(
						{ role: 'user', content: `ask ${turn} ${'a'.repeat(4_000)}` },
						{ role: 'assistant', content: `answer ${turn} ${'b'.repeat(4_000)}` },
					);
				}
			};
			grow(0);
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: 'first', sessionId: 'twice' });
			const first = kernel.ctx.sessions.require('twice');
			assert.strictEqual(first.modelContext?.summary, 'SUMMARY ONE');

			// The chat grows again, and the second summary is handed the first one to build on.
			first.transcript.push(
				{ role: 'user', content: `ask 5 ${'c'.repeat(4_000)}` },
				{ role: 'assistant', content: `answer 5 ${'d'.repeat(4_000)}` },
				{ role: 'user', content: `ask 6 ${'e'.repeat(4_000)}` },
				{ role: 'assistant', content: `answer 6 ${'f'.repeat(4_000)}` },
				{ role: 'user', content: `ask 7 ${'g'.repeat(4_000)}` },
				{ role: 'assistant', content: `answer 7 ${'h'.repeat(4_000)}` },
			);
			kernel.ctx.sessions.save(first);
			await kernel.ctx.agent.runTurn({ text: 'second', sessionId: 'twice' });
			assert.ok(summaryPrompt.includes('SUMMARY ONE'), 'the earlier summary travelled into the second one');
		} finally {
			await kernel.dispose();
		}
	});

	test('the model menu is read from the endpoints, then whatever you configure', async () => {
		const kernel = await createTestKernel();
		try {
			// With an endpoint that cannot answer the menu still renders: every instance offers the
			// model it declares.
			useFakeModel(kernel, {
				name: 'offline',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels() {
					throw new Error('offline');
				},
			});
			const shipped = await kernel.ctx.model.availableModels();
			assert.deepStrictEqual(shipped.map((choice) => choice.label), ['deepseek-flash', 'deepseek-v4-pro', 'gemini-3.8-flash', 'Auto']);
			assert.strictEqual(
				shipped[0]!.description,
				'deepseek-flash · https://api.deepseek.com · models not listed · no key — set DEEPSEEK_API_KEY',
			);
			assert.strictEqual(shipped[0]!.id, 'deepseek:deepseek-flash', 'a choice names provider and model');
			assert.match(shipped[3]!.description, /deepseek — the first provider, model deepseek-flash/);
			assert.ok(shipped.every((choice) => choice.needsKey), 'no key anywhere marks every row, including Auto');
			assert.deepStrictEqual(kernel.ctx.model.definitions().find((def) => def.id === 'deepseek')!.keyEnv, 'DEEPSEEK_API_KEY');
			// The shipped prices are DeepSeek's peak cache-miss input and output rates, with the much
			// cheaper cache-hit rate, so /cost is an upper bound rather than a guess. They ride the vendor.
			const flash = kernel.ctx.model.modelInfo('deepseek')!.pricing;
			assert.deepStrictEqual([flash?.inPerM, flash?.cachedInPerM, flash?.outPerM], [0.3, 0.006, 1.2]);
			const pro = kernel.ctx.model.modelInfo('deepseek:deepseek-v4-pro')!.pricing;
			assert.deepStrictEqual([pro?.inPerM, pro?.outPerM], [1.32, 3.96]);

			// With an endpoint that answers, the list is whatever it reports — a new model needs no release.
			let asked = 0;
			useFakeModel(kernel, {
				name: 'openai',
				async chat() {
					return { message: { role: 'assistant', content: '' }, toolCalls: [] };
				},
				async listModels(base) {
					asked += 1;
					return base.includes('googleapis') ? ['gemini-3.8-flash', 'gemini-3.9-pro'] : ['deepseek-v5-preview', 'deepseek-flash'];
				},
			});
			kernel.host.envValues.DEEPSEEK_API_KEY = 'sk-env';
			const live = await kernel.ctx.model.availableModels({ refresh: true });
			assert.deepStrictEqual(live.map((choice) => choice.label), ['deepseek-v5-preview', 'deepseek-flash', 'gemini-3.8-flash', 'gemini-3.9-pro', 'Auto']);
			assert.ok(!live[0]!.description.includes('no key'), 'the DeepSeek endpoint has a key now');
			assert.strictEqual(live[0]!.needsKey, false);
			assert.match(live[2]!.description, /no key — set GEMINI_API_KEY or GOOGLE_API_KEY/, 'Gemini still has none');
			assert.strictEqual(live[2]!.needsKey, true);
			assert.strictEqual(asked, 2, 'one request per endpoint');
			// The list is cached, so opening the menu is not a request storm; refresh asks again.
			await kernel.ctx.model.availableModels();
			assert.strictEqual(asked, 2, 'the cache answers the next call');
			await kernel.ctx.model.availableModels({ refresh: true });
			assert.strictEqual(asked, 4, 'a refresh re-reads the endpoints');

			// An explicit model id selects that model; a bare connection id keeps its declared default.
			// The label names the model the turn will run, not the provider that provides it.
			assert.strictEqual(kernel.ctx.model.describe('deepseek:deepseek-v5-preview'), 'deepseek-v5-preview');
			assert.strictEqual(kernel.ctx.model.describe('deepseek'), 'deepseek-flash');
			assert.strictEqual(kernel.ctx.model.known('google:gemini-3.9-pro'), true);
			assert.strictEqual(kernel.ctx.model.known('nope:any'), false);

			// An explicitly empty map means no provider at all; nothing is implicit.
			await kernel.ctx.settings.update('providers', {});
			assert.deepStrictEqual(providersOf(kernel.ctx.settings.get()), []);
			assert.deepStrictEqual((await kernel.ctx.model.availableModels({ refresh: true })).map((choice) => choice.label), []);
		} finally {
			await kernel.dispose();
		}
	});

	test('a provider resolves its key from storage and the environment', async () => {
		const kernel = await createTestKernel();
		try {
			let seen: { model: string } | undefined;
			let calls = 0;
			useFakeModel(kernel, {
				name: 'openai',
				async chat(request) {
					calls += 1;
					seen = { model: request.model };
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [] };
				},
			});
			assert.strictEqual(kernel.ctx.model.describe('auto'), 'deepseek-flash');
			assert.strictEqual(kernel.ctx.model.describe('deepseek:deepseek-v4-pro'), 'deepseek-v4-pro');
			assert.strictEqual(kernel.ctx.model.describe('google'), 'gemini-3.8-flash');
			assert.strictEqual(await kernel.ctx.model.resolveKey('auto'), '', 'no key anywhere');
			assert.strictEqual(await kernel.ctx.model.keyReady('auto'), false);

			// Cached input is billed at the cache rate: 1M fresh + 1M cached + 1M out, peak prices.
			assert.strictEqual(
				Number((kernel.ctx.model.costFor('deepseek', { input: 2_000_000, output: 1_000_000, cached: 1_000_000 }) ?? 0).toFixed(3)),
				0.3 + 0.006 + 1.2,
				'cache hits cost 2 % of a fresh prompt',
			);
			assert.strictEqual(kernel.ctx.model.costFor('google', { input: 1_000_000, output: 1_000_000 }), null, 'no prices, no estimate');

			// A stored key wins over the environment; the environment is the fallback.
			await kernel.ctx.model.setSecret('deepseek', 'sk-stored');
			assert.strictEqual(await kernel.ctx.model.resolveKey('auto'), 'sk-stored');
			await kernel.ctx.model.chat({ model: 'deepseek', messages: [], tools: [], ctx: makeCtx('t', 0, 'chat') });
			assert.strictEqual(seen?.model, 'deepseek-flash');
			await kernel.ctx.model.setSecret('deepseek', '');
			kernel.host.envValues.DEEPSEEK_API_KEY = 'sk-env';
			assert.strictEqual(await kernel.ctx.model.resolveKey('auto'), 'sk-env', 'the environment variable is read when nothing is stored');

			// A chat that remembers a removed provider says so once, then fails with a clear error
			// instead of silently running a different model.
			const notices: string[] = [];
			kernel.ctx.on('agent/notice', (_ref, text) => notices.push(text));
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'legacy');
			session.policy = { ...session.policy, model: 'copilot:deepseek-flash' };
			kernel.ctx.sessions.save(session);
			const beforeCalls = calls;
			await kernel.ctx.agent.runTurn({ text: 'hello', sessionId: 'legacy', policy: { model: 'copilot:deepseek-flash' } });
			assert.strictEqual(calls, beforeCalls, 'no fallback model ran');
			assert.deepStrictEqual(notices, [
				'Model profile "copilot:deepseek-flash" is gone — pick another model in the model menu.',
			]);
			assert.strictEqual(kernel.ctx.model.known('copilot:deepseek-flash'), false);
			assert.strictEqual(kernel.ctx.model.known('auto'), true);

			// A provider may name several variables; the first one that is set wins.
			await kernel.ctx.settings.update('providers', {
				multi: {
					provider: 'google',
					base: 'https://generativelanguage.googleapis.com/v1beta/openai',
					model: 'gemini-3.8-flash',
					keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
				},
			});
			kernel.host.envValues.GOOGLE_API_KEY = 'sk-google';
			assert.strictEqual(await kernel.ctx.model.resolveKey('multi'), 'sk-google');
			kernel.host.envValues.GEMINI_API_KEY = 'sk-gemini';
			assert.strictEqual(await kernel.ctx.model.resolveKey('multi'), 'sk-gemini', 'the first variable in the list wins');

			// When both sources hold a key, the endpoint's keySource preference picks the winner.
			await kernel.ctx.model.setSecret('multi', 'sk-stored');
			assert.strictEqual(await kernel.ctx.model.resolveKey('multi'), 'sk-stored', 'keychain is the default');
			let info = await kernel.ctx.model.keyInfo('multi');
			assert.strictEqual(info.source, 'stored');
			assert.strictEqual(info.stored, true, 'the UI is told both sources exist');
			assert.strictEqual(info.env, true);
			assert.strictEqual(info.preferred, 'keychain');
			await kernel.ctx.settings.update('providers', {
				multi: {
					provider: 'google',
					base: 'https://generativelanguage.googleapis.com/v1beta/openai',
					model: 'gemini-3.8-flash',
					keyEnv: ['GEMINI_API_KEY'],
					keySource: 'env',
				},
			});
			assert.strictEqual(await kernel.ctx.model.resolveKey('multi'), 'sk-gemini', 'the preference flips the winner');
			info = await kernel.ctx.model.keyInfo('multi');
			assert.strictEqual(info.source, 'env');
			assert.strictEqual(info.preferred, 'env');
			// The preference never leaves the endpoint keyless: env missing → stored wins again.
			kernel.host.envValues.GEMINI_API_KEY = '';
			assert.strictEqual(await kernel.ctx.model.resolveKey('multi'), 'sk-stored');
			info = await kernel.ctx.model.keyInfo('multi');
			assert.strictEqual(info.source, 'stored');
			assert.strictEqual(info.env, false, 'the UI knows the env source dried up');
		} finally {
			await kernel.dispose();
		}
	});

	test('a workspace key overrides and falls back to the user key', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.host.workspaceValues.providers = {
				deepseek: { id: 'deepseek', provider: 'deepseek', base: 'https://api.deepseek.com', model: 'deepseek-flash' },
			};
			await kernel.ctx.model.setSecret('deepseek', 'user-key', 'https://api.deepseek.com', 'user');
			await kernel.ctx.model.setSecret('deepseek', 'workspace-key', 'https://api.deepseek.com', 'workspace');
			assert.strictEqual(await kernel.ctx.model.resolveKey('deepseek'), 'workspace-key');
			await kernel.ctx.model.forgetSecret('deepseek', 'workspace');
			assert.strictEqual(await kernel.ctx.model.resolveKey('deepseek'), 'user-key', 'the user key is the fallback');
		} finally {
			await kernel.dispose();
		}
	});

	test('a key is shared by every provider on the same endpoint', async () => {
		const kernel = await createTestKernel({
			config: {
				providers: {
					deepseek: { provider: 'deepseek', base: 'https://api.deepseek.com', model: 'deepseek-flash' },
					ds2: { provider: 'deepseek', base: 'https://api.deepseek.com', model: 'deepseek-v4-pro' },
				},
			},
		});
		try {
			// The provider-scoped secret serves every entry on that base: rotating through
			// either one updates both.
			await kernel.ctx.model.setSecret('ds2', 'sk-new');
			assert.strictEqual(await kernel.ctx.model.resolveKey('deepseek'), 'sk-new');
			assert.strictEqual(await kernel.ctx.model.resolveKey('ds2'), 'sk-new');
			// Clearing it falls back to the environment.
			await kernel.ctx.model.setSecret('ds2', '');
			kernel.host.envValues.DEEPSEEK_API_KEY = 'sk-env';
			assert.strictEqual(await kernel.ctx.model.resolveKey('ds2'), 'sk-env');
		} finally {
			await kernel.dispose();
		}
	});
});
