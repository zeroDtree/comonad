// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortable } from '../src/lib/cancel';
import { runGraph, type CompiledGraph } from '../src/lib/graph';
import { runProcess } from '../src/lib/sandbox';
import { objectSchema, type Message, type ToolCall, type ToolContext } from '../src/lib/types';
import { sanitizeTodos, todosFromTranscript } from '../src/lib/util';
import { shellTools } from '../src/tools/shell';
import { todoTools } from '../src/tools/todo';
import { createTestKernel, useFakeModel, waitFor } from '../src/testing';

/** Fails a promise that outlives its budget instead of letting the suite hang. */
function within<T>(promise: Promise<T>, ms = 4_000): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms)),
	]);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function context(kernel: Awaited<ReturnType<typeof createTestKernel>>, signal: AbortSignal): ToolContext {
	return {
		sessionId: 'cancel',
		batch: 0,
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: kernel.ctx.tasks,
	};
}

suite('Cancellation', () => {
	test('an abort between graph nodes ends the turn before routing', async () => {
		const controller = new AbortController();
		let exits = 0;
		const graph: CompiledGraph<Record<string, never>> = {
			id: 'cancel',
			start: 'first',
			maxSteps: 4,
			nodes: new Map([
				[
					'first',
					{
						run: async (state) => {
							controller.abort();
							return state;
						},
						exit: async () => {
							exits += 1;
							return 'end';
						},
					},
				],
			]),
		};
		const outcome = await runGraph(graph, {}, { signal: controller.signal });
		assert.strictEqual(outcome.status, 'aborted');
		assert.strictEqual(exits, 0, 'the routing step did not run after the stop');
	});

	test('abortable settles at once and observes the work’s later failure', async () => {
		const controller = new AbortController();
		let failed = false;
		const work = new Promise<string>((_resolve, reject) =>
			setTimeout(() => {
				failed = true;
				reject(new Error('late'));
			}, 50),
		);
		const raced = abortable(controller.signal, work);
		controller.abort();
		await assert.rejects(raced);
		await waitFor('the late rejection to be handled', () => failed);
		assert.ok(true, 'the late rejection was handled');
	});

	test('already-aborted input starts no work and reports stopped', async () => {
		const kernel = await createTestKernel();
		try {
			let chats = 0;
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					chats += 1;
					return { message: { role: 'assistant', content: 'reply' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const controller = new AbortController();
			controller.abort();
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test', signal: controller.signal });
			assert.strictEqual(result.stopped, true);
			assert.strictEqual(chats, 0, 'the model was never asked');
		} finally {
			await kernel.dispose();
		}
	});

	test('stop during prompt building cancels the turn before the model', async () => {
		const kernel = await createTestKernel();
		try {
			let chats = 0;
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					chats += 1;
					return { message: { role: 'assistant', content: 'reply' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			let entered!: () => void;
			const building = new Promise<void>((resolvePromise) => {
				entered = resolvePromise;
			});
			const turn = kernel.ctx.agent.runTurn({
				sessionId: kernel.sessionId,
				text: 'go',
				surface: 'test',
				resolveAttachments: async () => {
					entered();
					await new Promise(() => undefined);
					return undefined;
				},
			});
			await building;
			assert.strictEqual(kernel.ctx.agent.stop(kernel.sessionId), true, 'the turn is owned before prompt building finishes');
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			assert.strictEqual(chats, 0, 'the model was never asked');
			// The panel drew the prompt as soon as Send was pressed; a stop must not make it vanish
			// from the chat on the next reload.
			assert.deepStrictEqual(
				kernel.ctx.sessions.active()?.transcript.map((message) => message.content),
				['go'],
				'the prompt that was shown is kept',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('stopping a swipe leaves the exchange it replaced in place', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'swipe-stop');
			session.transcript = [
				{ role: 'user', content: 'hello', at: 1 },
				{ role: 'assistant', content: 'hi', at: 2, swipes: ['hi'], swipeId: 0 },
			];
			kernel.ctx.sessions.save(session);
			const turn = kernel.ctx.agent.runTurn({
				text: '',
				trigger: 'swipe',
				sessionId: 'swipe-stop',
				surface: 'test',
			});
			assert.strictEqual(kernel.ctx.agent.stop(kernel.sessionId), true, 'the turn is owned as soon as runTurn starts');
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const after = kernel.ctx.sessions.require('swipe-stop').transcript;
			assert.deepStrictEqual(
				after.map((message) => message.content),
				['hello', 'hi'],
				'the prompt and the reply are both back',
			);
			assert.deepStrictEqual(after[1]?.swipes, ['hi'], 'and so are the variants');
		} finally {
			await kernel.dispose();
		}
	});

	test('stopping a swipe puts its fold markers back too', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'swipe-notes');
			session.transcript = [
				{ role: 'user', content: 'hello', at: 1 },
				{ role: 'assistant', content: 'hi', at: 2, swipes: ['hi'], swipeId: 0 },
			];
			session.notes = [{ anchor: 2, at: 3, version: 1, folded: 1, covers: 1, before: 100, after: 50, window: 1_000, summary: 'S' }];
			kernel.ctx.sessions.save(session);
			const turn = kernel.ctx.agent.runTurn({
				text: '',
				trigger: 'swipe',
				sessionId: 'swipe-notes',
				surface: 'test',
			});
			assert.strictEqual(kernel.ctx.agent.stop(kernel.sessionId), true, 'the turn is owned as soon as runTurn starts');
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const after = kernel.ctx.sessions.require('swipe-notes');
			assert.deepStrictEqual(after.transcript.map((message) => message.content), ['hello', 'hi'], 'the exchange is back');
			assert.deepStrictEqual(after.notes?.map((note) => note.anchor), [2], 'and so is the marker recorded inside it');
		} finally {
			await kernel.dispose();
		}
	});

	test('turn-start names the prompt that opened the turn', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					return { message: { role: 'assistant', content: 'reply' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const seen: string[] = [];
			kernel.ctx.on('agent/turn-start', (_ref, text) => {
				seen.push(text);
			});
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'the prompt', surface: 'test' });
			assert.deepStrictEqual(seen, ['the prompt'], 'a subscriber gets the prompt, not the previous reply');
		} finally {
			await kernel.dispose();
		}
	});

	test('a failing approval surface is reported, not read as a denial', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.on('approval/request', async () => {
				throw new Error('broken surface');
			});
			await assert.rejects(
				kernel.ctx.approval.request({
					calls: [],
					reason: 'probe',
					sessionId: 's',
					signal: new AbortController().signal,
				}),
				/broken surface/,
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('the approval response policy never denies without reaching a surface', async () => {
		const kernel = await createTestKernel();
		try {
			let seen = 0;
			kernel.ctx.on('approval/request', () => {
				seen += 1;
				return 'allow';
			});
			const answer = await kernel.ctx.approval.request({
				calls: [],
				reason: 'probe',
				sessionId: 's',
				signal: new AbortController().signal,
				response: 'never',
			});
			assert.strictEqual(answer, 'deny');
			assert.strictEqual(seen, 0, 'no surface was asked');
		} finally {
			await kernel.dispose();
		}
	});

	test('stop during a tool writes a stopped result and ends the turn', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			let entered!: () => void;
			const running = new Promise<void>((resolvePromise) => {
				entered = resolvePromise;
			});
			kernel.ctx.tools.register({
				name: 'hang',
				description: 'wait until stopped',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}, []),
				execute: async (_args, ctx) => {
					entered();
					await new Promise((_resolve, reject) => {
						ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
					});
					return 'never';
				},
			});
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					const call = { id: 'c1', name: 'hang', arguments: '{}' };
					return {
						message: { role: 'assistant', content: '', toolCalls: [call] },
						toolCalls: [call],
						usage: { input: 1, output: 1 },
					};
				},
			});
			const turn = kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			await running;
			assert.strictEqual(kernel.ctx.agent.stop(kernel.sessionId), true);
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const session = kernel.ctx.sessions.active();
			assert.ok(session);
			const tool = session.transcript.find((message): message is Message => message.role === 'tool');
			assert.strictEqual(tool?.content, 'Stopped by the user.');
			assert.strictEqual(session.cursor, null);
		} finally {
			await kernel.dispose();
		}
	});

	test('stop during an approval resolves deny and clears the suspension', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'manual' } });
		try {
			kernel.ctx.tools.register({
				name: 'probe',
				description: 'needs approval',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}, []),
				execute: async () => 'ran',
			});
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					const call = { id: 'c1', name: 'probe', arguments: '{}' };
					return {
						message: { role: 'assistant', content: '', toolCalls: [call] },
						toolCalls: [call],
						usage: { input: 1, output: 1 },
					};
				},
			});
			// A surface that never answers: only the turn's signal can settle this request.
			kernel.ctx.on('approval/request', () => new Promise(() => undefined));
			const turn = kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			await waitFor('the turn to suspend on the approval', () => Boolean(kernel.ctx.sessions.active()?.cursor));
			assert.strictEqual(kernel.ctx.agent.stop(kernel.sessionId), true);
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const session = kernel.ctx.sessions.active();
			assert.strictEqual(session?.cursor, null);
			const tool = session?.transcript.find((message): message is Message => message.role === 'tool');
			assert.strictEqual(tool?.content, 'Stopped by the user.', 'the pending call still has a result');
		} finally {
			await kernel.dispose();
		}
	});

	test('a reused synthetic call id still gets a result when the turn is stopped', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'manual' } });
		try {
			kernel.ctx.tools.register({
				name: 'probe',
				description: 'needs approval',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}, []),
				execute: async () => 'ran',
			});
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					const call = { id: 'call_0', name: 'probe', arguments: '{}' };
					return {
						message: { role: 'assistant', content: '', toolCalls: [call] },
						toolCalls: [call],
						usage: { input: 1, output: 1 },
					};
				},
			});
			// An endpoint that omits ids gives every response its own call_0. An older turn already
			// answered one, and that result must not be mistaken for this turn's pending call.
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'reused-id');
			session.transcript = [
				{ role: 'user', content: 'one', at: 1 },
				{ role: 'assistant', content: '', at: 2, toolCalls: [{ id: 'call_0', name: 'probe', arguments: '{}' }] },
				{ role: 'tool', toolCallId: 'call_0', content: 'old result', at: 3 },
				{ role: 'assistant', content: 'done', at: 4 },
			];
			kernel.ctx.sessions.save(session);
			kernel.ctx.on('approval/request', () => new Promise(() => undefined));
			const turn = kernel.ctx.agent.runTurn({ text: 'two', sessionId: 'reused-id', surface: 'test' });
			await waitFor('the resumed turn to suspend', () => Boolean(kernel.ctx.sessions.require('reused-id').cursor));
			assert.strictEqual(kernel.ctx.agent.stop(kernel.sessionId), true);
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const transcript = kernel.ctx.sessions.require('reused-id').transcript;
			assert.strictEqual(transcript[transcript.length - 1]?.role, 'tool', 'the answer ends with a tool result');
			assert.strictEqual(transcript[transcript.length - 1]?.content, 'Stopped by the user.');
			assert.strictEqual(
				transcript.filter((message) => message.role === 'tool' && message.toolCallId === 'call_0').length,
				2,
				'both the old and the pending call were answered',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('an already-aborted approval never reaches a surface', async () => {
		const kernel = await createTestKernel();
		try {
			let asked = 0;
			kernel.ctx.on('approval/request', () => {
				asked += 1;
				return 'allow';
			});
			const controller = new AbortController();
			controller.abort();
			const answer = await kernel.ctx.approval.request({
				calls: [],
				reason: 'none',
				sessionId: 's',
				signal: controller.signal,
			});
			assert.strictEqual(answer, 'deny');
			assert.strictEqual(asked, 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('run_shell stops a command when the turn signal aborts', async (t) => {
		if (process.env.COMONAD_BROKER_SOCKET) {
			// A nested test shell cannot grant full access; the abort path is covered on the host.
			t.skip();
			return;
		}
		// This checks the abort path, not the sandbox; full access keeps it runnable without bwrap.
		const kernel = await createTestKernel({ config: { sandboxMode: 'no-sandbox', network: true } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell');
			assert.ok(spec);
			const controller = new AbortController();
			const started = Date.now();
			const base = context(kernel, controller.signal);
			// Pass the full-access policy on the call itself as well: this test needs a runnable
			// command on a CI host with no bwrap, and it is about the abort, not the sandbox.
			const running = spec.execute(
				{ command: 'sleep 30' },
				{ ...base, policy: { ...base.policy, sandboxMode: 'no-sandbox', network: true } },
			);
			setTimeout(() => controller.abort(), 100);
			const result = await within(running, 3_000);
			assert.match(String(result), /exit_code:/);
			assert.ok(Date.now() - started < 3_000, 'the command did not run to its own timeout');
		} finally {
			await kernel.dispose();
		}
	});

	test('runProcess aborts the whole process group, including a background child', async () => {
		if (process.platform === 'win32') {
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'comonad-cancel-'));
		const pidFile = join(dir, 'child.pid');
		const controller = new AbortController();
		try {
			const running = runProcess(
				['/bin/sh', '-c', `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`],
				dir,
				60_000,
				process.env,
				controller.signal,
			);
			await waitFor('the child pid file', () => existsSync(pidFile));
			const child = Number(readFileSync(pidFile, 'utf8').trim());
			assert.ok(alive(child), 'the background child is running');
			controller.abort();
			const result = await within(running, 3_000);
			assert.strictEqual(result.aborted, true);
			await waitFor('the child to exit', () => !alive(child));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a pre-announced draft is the chat the turn writes to', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.sessions.active(), undefined, 'the workspace starts with no chat');
			assert.strictEqual(kernel.ctx.sessions.list().length, 0);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			assert.strictEqual(kernel.ctx.sessions.active()?.id, session.id, 'the draft is the active chat');
			assert.strictEqual(kernel.ctx.sessions.list().length, 0, 'an unused draft is not history');
			useFakeModel(kernel, {
				name: 'draft-test',
				async chat() {
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const announced: string[] = [];
			kernel.ctx.on('agent/turn-start', (ref) => announced.push(ref.sessionId));
			const result = await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'panel' });
			assert.deepStrictEqual(announced, [session.id], 'the turn runs in the chat the panel was told about');
			assert.strictEqual(result.sessionId, session.id);
			assert.deepStrictEqual(kernel.ctx.sessions.list().map((item) => item.id), [session.id], 'the used draft is now history');
		} finally {
			await kernel.dispose();
		}
	});
});

suite('Turn settlement', () => {
	const todoCall = (id: string, items: Array<{ text: string; status: string }>): ToolCall => ({
		id,
		name: 'todo_write',
		arguments: JSON.stringify({ items }),
	});

	const todoMessage = (calls: ToolCall[]): Message => ({ role: 'assistant', content: '', toolCalls: calls });
	const toolResult = (id: string, content: string): Message => ({ role: 'tool', toolCallId: id, content });

	const reply = (content: string): { message: Message; toolCalls: ToolCall[]; usage: { input: number; output: number } } => ({
		message: { role: 'assistant', content },
		toolCalls: [],
		usage: { input: 1, output: 1 },
	});

	test('a turn that finishes with an item in progress asks the model to close the list', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			const requests: Message[][] = [];
			useFakeModel(kernel, {
				name: 'todo-reminder',
				async chat(request) {
					requests.push(request.messages);
					if (requests.length === 1) {
						return {
							...reply(''),
							toolCalls: [todoCall('w1', [{ text: 'review the diff', status: 'in_progress' }, { text: 'summarize', status: 'pending' }])],
						};
					}
					if (requests.length === 2) {
						return reply('Summary.');
					}
					if (requests.length === 3) {
						return {
							...reply(''),
							toolCalls: [todoCall('w2', [{ text: 'review the diff', status: 'completed' }, { text: 'summarize', status: 'pending' }])],
						};
					}
					return reply('Done.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const result = await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.strictEqual(result.stopped, undefined);
			assert.strictEqual(requests.length, 4, 'a reminder round and the tool round it asks for');
			assert.ok(
				requests[2].some((message) => /\(hook\).*todo list still has/i.test(message.content)),
				'the reminder names the unfinished list',
			);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id).map((item) => item.status), ['completed', 'pending']);
		} finally {
			await kernel.dispose();
		}
	});

	test('the reminder is one round, not a loop, and never rewrites the list itself', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			let requests = 0;
			useFakeModel(kernel, {
				name: 'todo-reminder-ignored',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { ...reply(''), toolCalls: [todoCall('w1', [{ text: 'review the diff', status: 'in_progress' }])] };
					}
					return reply('Summary.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const result = await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.strictEqual(result.stopped, undefined);
			assert.strictEqual(requests, 3, 'one reminder, then the turn settles even if the model ignores it');
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id).map((item) => item.status), ['in_progress'], 'the host does not rewrite statuses');
		} finally {
			await kernel.dispose();
		}
	});

	test('a list with nothing in progress costs no extra round', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			let requests = 0;
			useFakeModel(kernel, {
				name: 'todo-reminder-quiet',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { ...reply(''), toolCalls: [todoCall('w1', [{ text: 'review the diff', status: 'completed' }])] };
					}
					return reply('Summary.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.strictEqual(requests, 2);
		} finally {
			await kernel.dispose();
		}
	});

	test('todo_write rejects more than one in-progress item without changing the list', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			const requests: Message[][] = [];
			let calls = 0;
			useFakeModel(kernel, {
				name: 'todo-at-most-one',
				async chat(request) {
					requests.push(request.messages);
					calls += 1;
					if (calls === 1) {
						return {
							...reply(''),
							toolCalls: [
								todoCall('w1', [
									{ text: 'first', status: 'in_progress' },
									{ text: 'second', status: 'in_progress' },
								]),
							],
						};
					}
					return reply('Done.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.ok(
				requests[1].some((message) => /at most one in_progress/i.test(message.content)),
				'the model is told how to repair the call',
			);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [], 'the invalid list is not installed');
		} finally {
			await kernel.dispose();
		}
	});

	test('the list is recovered from the last successful todo_write', () => {
		assert.strictEqual(todosFromTranscript([]), undefined, 'a chat that never had a list has none to recover');
		const transcript: Message[] = [
			{ role: 'user', content: 'go' },
			todoMessage([todoCall('a', [{ text: 'old', status: 'pending' }])]),
			toolResult('a', '[ ] old'),
			todoMessage([todoCall('b', [{ text: 'new', status: 'in_progress' }])]),
			toolResult('b', '[>] new'),
		];
		assert.deepStrictEqual(todosFromTranscript(transcript), [{ text: 'new', status: 'in_progress' }]);
		// Only a call that really ran proves anything: a denied, stopped or dangling one is skipped,
		// and the earlier successful call is the list the chat still has.
		for (const result of ['Error: denied by the approval surface', 'Stopped by the user.', undefined]) {
			const tail = [...transcript.slice(0, 3), todoMessage([todoCall('c', [{ text: 'lost', status: 'completed' }])])];
			if (result !== undefined) {
				tail.push(toolResult('c', result));
			}
			assert.deepStrictEqual(todosFromTranscript(tail), [{ text: 'old', status: 'pending' }], `skips ${result ?? 'a call with no result'}`);
		}
	});

	test('a new-list marker recovers only todo writes after the cut', () => {
		const transcript: Message[] = [
			todoMessage([todoCall('a', [{ text: 'old', status: 'pending' }])]),
			toolResult('a', '[ ] old'),
			{ role: 'user', content: 'new task' },
			todoMessage([todoCall('b', [{ text: 'new', status: 'in_progress' }])]),
			toolResult('b', '[>] new'),
		];
		assert.deepStrictEqual(todosFromTranscript(transcript, 3), [{ text: 'new', status: 'in_progress' }]);
		assert.strictEqual(todosFromTranscript(transcript, transcript.length), undefined);
		assert.strictEqual(todosFromTranscript(transcript, transcript.length + 1), undefined);
	});

	test('a transcript cut invalidates the cached todo list', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			session.transcript = [
				{ role: 'user', content: 'go' },
				todoMessage([todoCall('a', [{ text: 'old', status: 'pending' }])]),
				toolResult('a', '[ ] old'),
			];
			kernel.ctx.sessions.save(session);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [{ text: 'old', status: 'pending' }]);

			kernel.ctx.sessions.truncate(session.id, 1);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [], 'the cut cannot leave the old cache behind');
		} finally {
			await kernel.dispose();
		}
	});

	test('New list survives recovery and a later todo_write defines the fresh list', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			session.transcript = [
				{ role: 'user', content: 'old task' },
				todoMessage([todoCall('a', [{ text: 'old', status: 'completed' }])]),
				toolResult('a', '[x] old'),
			];
			kernel.ctx.sessions.save(session);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [{ text: 'old', status: 'completed' }]);

			assert.strictEqual(kernel.ctx.agent.clearTodos(session.id), true);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), []);
			const cleared = kernel.ctx.sessions.get(session.id)!;
			assert.strictEqual(cleared.todoResetAt, cleared.transcript.length);

			cleared.transcript.push(
				todoMessage([todoCall('b', [{ text: 'fresh', status: 'in_progress' }])]),
				toolResult('b', '[>] fresh'),
			);
			kernel.ctx.sessions.save(cleared);
			kernel.ctx.agent.invalidateTodos(session.id);
			assert.deepStrictEqual(
				kernel.ctx.agent.todos(session.id),
				[{ text: 'fresh', status: 'in_progress' }],
				'recovery starts at the New list marker, so the old list stays gone',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('reused synthetic call ids are matched inside their own round', () => {
		const transcript: Message[] = [
			todoMessage([todoCall('call_0', [{ text: 'earlier', status: 'pending' }])]),
			toolResult('call_0', '[ ] earlier'),
			{ role: 'user', content: 'again' },
			todoMessage([todoCall('call_0', [{ text: 'later', status: 'completed' }])]),
			toolResult('call_0', 'Error: denied by the approval surface'),
		];
		assert.deepStrictEqual(
			todosFromTranscript(transcript),
			[{ text: 'earlier', status: 'pending' }],
			'the denied call does not borrow the earlier round’s success',
		);
		transcript[4] = toolResult('call_0', '[x] later');
		assert.deepStrictEqual(
			todosFromTranscript(transcript),
			[{ text: 'later', status: 'completed' }],
			'the later round still replaces the list when its own call succeeds',
		);
	});

	test('an empty items array is a cleared list, not a missing one', () => {
		const transcript: Message[] = [
			todoMessage([todoCall('a', [{ text: 'done', status: 'completed' }])]),
			toolResult('a', '[x] done'),
			todoMessage([todoCall('b', [])]),
			toolResult('b', '(todo list cleared)'),
		];
		assert.deepStrictEqual(todosFromTranscript(transcript), []);
	});

	test('a hand-edited list is sanitized before it reaches the footer', () => {
		assert.strictEqual(sanitizeTodos('nope'), undefined);
		assert.deepStrictEqual(sanitizeTodos([]), []);
		assert.strictEqual(sanitizeTodos([{ text: '', status: 'pending' }]), undefined, 'an unusable list cannot clear a live one');
		assert.deepStrictEqual(
			sanitizeTodos([
				{ text: '  one\n two  ', status: 'completed' },
				{ text: '', status: 'pending' },
				{ text: 'two', status: 'not-a-status' },
				{ text: 3, status: 'pending' },
			]),
			[
				{ text: 'one two', status: 'completed' },
				{ text: 'two', status: 'pending' },
			],
		);
		const long = sanitizeTodos([{ text: 'x'.repeat(500), status: 'pending' }]);
		assert.strictEqual(long?.[0]?.text.length, 201, '200 characters plus the ellipsis');
		const many = sanitizeTodos(Array.from({ length: 60 }, (_, index) => ({ text: `t${index}`, status: 'pending' })));
		assert.strictEqual(many?.length, 50, 'the persisted list is bounded');
	});

	test('a fresh agent reads the list back from the session transcript', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'reload-todos');
			session.transcript.push(
				{ role: 'user', content: 'go', at: 1 },
				todoMessage([todoCall('a', [{ text: 'kept', status: 'pending' }])]),
				toolResult('a', '[ ] kept'),
				todoMessage([todoCall('b', [{ text: 'denied', status: 'completed' }])]),
				toolResult('b', 'Error: denied by the approval surface'),
			);
			kernel.ctx.sessions.save(session);
			// Nothing wrote this process's map: this is the first read after a window reload.
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [{ text: 'kept', status: 'pending' }]);
		} finally {
			await kernel.dispose();
		}
	});

	test('a real turn leaves a transcript a reloaded host can rebuild the list from', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		let reloaded: Awaited<ReturnType<typeof createTestKernel>> | undefined;
		try {
			await kernel.ctx.plugin(todoTools);
			let requests = 0;
			useFakeModel(kernel, {
				name: 'todo-persist',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { ...reply(''), toolCalls: [todoCall('w1', [{ text: 'ship the fix', status: 'completed' }])] };
					}
					return reply('Done.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			const file = JSON.parse(readFileSync(join(kernel.host.storage.sessions, `${session.id}.json`), 'utf8')) as {
				todos?: unknown;
			};
			assert.strictEqual(file.todos, undefined, 'the list is not a second source of truth on disk');

			// A second kernel is the window reload: same session file, empty Agent memo.
			reloaded = await createTestKernel();
			assert.deepStrictEqual(reloaded.ctx.sessions.list(), [], 'the reloaded host starts with no chat of its own');
			mkdirSync(reloaded.host.storage.sessions, { recursive: true });
			copyFileSync(
				join(kernel.host.storage.sessions, `${session.id}.json`),
				join(reloaded.host.storage.sessions, `${session.id}.json`),
			);
			assert.deepStrictEqual(reloaded.ctx.agent.todos(session.id), [{ text: 'ship the fix', status: 'completed' }]);
		} finally {
			await reloaded?.dispose();
			await kernel.dispose();
		}
	});
});
