// SPDX-License-Identifier: AGPL-3.0-only
// Run from apps/vscode with node ../../scripts/test-node.mjs node-tests.
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileFunction } from 'node:vm';
import type {} from '@comonad/harness';
import type { FakeModelCall } from '@comonad/harness/testing';
import type { ChatGuestMessage, ChatHostMessage } from '@comonad/ui-chat/shared/chat-protocol';

const app = createRequire(join(process.cwd(), 'package.json'));
const { buildSync } = app('esbuild') as typeof import('esbuild');
const { createTestKernel, useFakeModel, waitFor } = app('@comonad/harness/testing') as typeof import('@comonad/harness/testing');
const loadPanel = compileFunction(buildSync({
	stdin: {
		contents: "export { chatPanel } from './src/ui/chat-panel'; export { slashCommands } from './src/ui/slash';",
		resolveDir: process.cwd(),
	},
	bundle: true, platform: 'node', packages: 'external',
	format: 'cjs', write: false,
}).outputFiles[0].text, ['require', 'module']);
const disposable = { dispose() {} };

function client() {
	const out: ChatHostMessage[] = [];
	let receive: (message: ChatGuestMessage) => void;
	let close = () => {};
	return {
		out, visible: true, reveal() {},
		onDidDispose(fn: () => void) { close = fn; return disposable; },
		onDidChangeVisibility() { return disposable; },
		onDidChangeViewState() { return disposable; },
		dispose() { close(); },
		webview: {
			asWebviewUri: (uri: string) => uri,
			onDidReceiveMessage(fn: typeof receive) { receive = fn; return disposable; },
			postMessage(message: ChatHostMessage) { out.push(structuredClone(message)); return true; },
		},
		send(message: ChatGuestMessage) { receive(message); },
		receipts(id: string) { return out.filter(m => m.type.startsWith('send-') && m.requestId === id); },
		async settled(id: string) {
			await waitFor('receipt for ' + id, () => this.receipts(id).some(m =>
				m.type === 'send-finished' || m.type === 'send-refused'));
			return this.receipts(id).map(m => m.type);
		},
	};
}

async function fixture(t: TestContext, waitForEditor = false) {
	const kernel = await createTestKernel({
		skip: ['checkpoints'],
		config: {
			model: 'deepseek:deepseek-flash',
			providers: { deepseek: { id: 'deepseek', base: 'https://provider.invalid/v1', model: 'deepseek-flash' } },
		},
	});
	const { ctx, host } = kernel;
	Object.assign(host, { resourceRoot: kernel.root });
	host.envValues.DEEPSEEK_API_KEY = 'fixture';
	const calls: FakeModelCall[] = [];
	useFakeModel(kernel, {
		listModels: async () => [],
		chat: async request => {
			calls.push(request);
			request.emit('Reply');
			return { message: { role: 'assistant', content: 'Reply' } };
		},
	});
	const sidebar = client(), editor = client();
	const commands = new Map<string, () => unknown>();
	const invoked: unknown[][] = [];
	let provider: { resolveWebviewView(view: object): void };
	const shell = {
		Uri: { file: (fsPath: string) => ({ fsPath }), joinPath: () => 'panel:' },
		ViewColumn: { Active: 1 },
		commands: {
			registerCommand(id: string, fn: () => unknown) { commands.set(id, fn); return disposable; },
			executeCommand: async (...args: unknown[]) => { invoked.push(args); },
		},
		workspace: { registerTextDocumentContentProvider: () => disposable },
		window: {
			activeTextEditor: {
				document: { uri: { scheme: 'file', fsPath: join(kernel.root, 'snippet.ts') } },
				selection: { isEmpty: false, start: { line: 2, character: 0 }, end: { line: 6, character: 0 } },
			},
			registerWebviewViewProvider(_id: string, impl: typeof provider) { provider = impl; return disposable; },
			createWebviewPanel: () => editor,
			showErrorMessage: assert.fail,
		},
	};
	const loaded: { exports?: typeof import('../src/ui/chat-panel') & typeof import('../src/ui/slash') } = {};
	loadPanel((id: string) => id === 'vscode' ? shell : app(id), loaded);
	const extension = ctx.plugin(loaded.exports!.chatPanel);
	t.after(async () => {
		sidebar.dispose();
		editor.dispose();
		// Dispose immediately, while session refreshes may still be queued.
		await extension.dispose();
		await kernel.dispose();
	});
	await extension;
	provider!.resolveWebviewView(sidebar);
	await commands.get('comonad.openChatWindow')!();
	for (const view of waitForEditor ? [sidebar] : [sidebar, editor]) {
		view.send({ type: 'ready' });
		assert.ok(view.out.some(m => m.type === 'state'));
	}
	await setImmediate();
	return { ctx, calls, sidebar, editor, invoked, commands, slashCommands: loaded.exports!.slashCommands };
}

test('a collapsed history reads no list on chat switches, then opens with fresh scoped rows', async t => {
	const { ctx, sidebar, commands } = await fixture(t);
	const reads = t.mock.method(ctx.sessions, 'history');
	const first = ctx.sessions.create(ctx.agent.policyFor(), 'first');
	first.title = 'From this workspace';
	ctx.sessions.save(first);
	const second = ctx.sessions.create(ctx.agent.policyFor(), 'next');
	await waitFor('the new chat', () => sidebar.out.some(m => m.type === 'turns' && m.sessionId === second.id));
	assert.equal(reads.mock.callCount(), 0);
	await commands.get('comonad.toggleHistory')!();
	const menu = sidebar.out.findLast(m => m.type === 'toggleHistory');
	assert.equal(menu?.sessionTotal, 1);
	assert.equal(menu?.sessions[0].id, first.id);
	sidebar.send({ type: 'historyVisibility', visible: true });
	sidebar.send({ type: 'setHistoryScope', scope: 'all' });
	assert.equal(sidebar.out.findLast(m => m.type === 'state')?.sessions[0].id, first.id);
	sidebar.send({ type: 'historyVisibility', visible: false });
	reads.mock.resetCalls();
	ctx.sessions.setActive(first.id);
	await waitFor('the previous chat', () => sidebar.out.some(m => m.type === 'turns' && m.sessionId === first.id));
	assert.equal(reads.mock.callCount(), 0);
});

test('streaming never reads the active document per chunk and only publishes the selected chat', async t => {
	const { ctx, sidebar } = await fixture(t);
	const session = ctx.sessions.create(ctx.agent.policyFor(), 'live');
	session.title = 'Persisted';
	ctx.sessions.save(session);
	const get = t.mock.method(ctx.sessions, 'get');
	const config = t.mock.method(ctx.settings, 'get');
	const ref = { sessionId: session.id, surface: 'panel' };
	for (let i = 0; i < 128; i++) {
		ctx.emit('agent/token', ref, 'a');
		ctx.emit('agent/reasoning', ref, 'b');
		ctx.emit('agent/token', { ...ref, sessionId: 'hidden' }, 'x');
	}
	assert.equal(get.mock.callCount(), 0);
	assert.equal(config.mock.callCount(), 0);
	await waitFor('one batch for each stream', () => sidebar.out.some(m => m.type === 'text'));
	const chunks = sidebar.out.filter(m => m.type === 'text' || m.type === 'reasoning');
	assert.deepEqual(chunks.map(m => [m.sessionId, m.text]), [[session.id, 'b'.repeat(128)], [session.id, 'a'.repeat(128)]]);
});

test('the first chunk paints on the next tick, then the stream batches consecutive chunks', async t => {
	const { ctx, sidebar } = await fixture(t);
	const session = ctx.sessions.create(ctx.agent.policyFor(), 'stream');
	await waitFor('chat ready', () => sidebar.out.some(m => m.type === 'turns' && m.sessionId === session.id));
	const ref = { sessionId: session.id, surface: 'panel' };
	const chunks = () => sidebar.out.filter(m => m.type === 'text' || m.type === 'reasoning').map(m => m.text);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	ctx.emit('agent/reasoning', ref, 'thinking');
	t.mock.timers.tick(1);
	assert.deepEqual(chunks(), ['thinking']);
	ctx.emit('agent/token', ref, 'first');
	t.mock.timers.tick(1);
	assert.deepEqual(chunks(), ['thinking', 'first']);
	ctx.emit('agent/token', ref, 'sec');
	t.mock.timers.tick(1);
	ctx.emit('agent/token', ref, 'ond');
	assert.deepEqual(chunks(), ['thinking', 'first']);
	t.mock.timers.tick(24);
	assert.deepEqual(chunks(), ['thinking', 'first', 'second']);
	t.mock.timers.reset();
});

test('a ready sibling receives the menu without refetching it after every turn', async t => {
	const { ctx, editor, sidebar } = await fixture(t, true);
	const lists = t.mock.method(ctx.model, 'availableModels');
	editor.send({ type: 'ready' });
	assert.ok(editor.out.some(m => m.type === 'models'));
	sidebar.send({ type: 'send', sessionId: null, text: 'One turn', requestId: 'cached' });
	assert.deepEqual(await sidebar.settled('cached'), ['send-accepted', 'send-finished']);
	assert.equal(lists.mock.callCount(), 0);
});

test('a settings edit only reloads a changed provider and never waits for an obsolete menu', async t => {
	const { ctx, sidebar } = await fixture(t);
	let finish!: () => void;
	const old = new Promise<[]>(resolve => { finish = () => resolve([]); });
	const signals: AbortSignal[] = [];
	t.mock.method(ctx.model, 'availableModels', async (options: { signal: AbortSignal }) => {
		signals.push(options.signal);
		return signals.length === 1 ? old : [];
	});
	sidebar.out.length = 0;
	await ctx.settings.update('mode', 'plan', 'user');
	await waitFor('new mode', () => sidebar.out.some(m => m.type === 'state' && m.mode === 'plan'));
	assert.equal(signals.length, 0);
	const edit = (base: string) => ctx.settings.update('providers', {
		deepseek: { id: 'deepseek', model: 'deepseek-flash', base },
	}, 'user');
	await edit('https://slow.invalid/v1');
	await waitFor('the first listing', () => signals.length === 1);
	await edit('https://replacement.invalid/v1');
	await waitFor('a fresh menu', () => sidebar.out.some(m => m.type === 'models'));
	assert.equal(signals[0]?.aborted, true);
	assert.equal(signals[1]?.aborted, false);
	finish();
	await setImmediate();
	assert.equal(sidebar.out.filter(m => m.type === 'models').length, 1);
});

test('the first prompt creates one session for both views and acknowledges only its sender', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	assert.equal(ctx.sessions.active(), undefined);
	const note = 'text '.repeat(1_000) + 'end of the entire note';
	sidebar.send({
		type: 'send', text: 'First prompt', sessionId: null, requestId: 'one',
		attachments: [{ kind: 'text', name: 'Sample', text: note }],
	});
	assert.deepEqual(await sidebar.settled('one'), ['send-accepted', 'send-finished']);
	assert.deepEqual(editor.receipts('one'), []);
	const session = ctx.sessions.active()!;
	for (const view of [sidebar, editor]) {
		assert.deepEqual(view.out.filter(m => ['session-created', 'turn-start', 'turn-end'].includes(m.type))
			.map(m => [m.type, m.sessionId]), [
			['session-created', session.id], ['turn-start', session.id], ['turn-end', session.id],
		]);
		const [preview] = view.out.find(m => m.type === 'turn-start')!.attachments;
		assert.equal(preview.name, 'Sample');
		assert.equal(preview.truncated, true);
		assert.doesNotMatch(preview.text, /end of the entire note/);
	}
	assert.equal(calls.length, 1);
	assert.match(JSON.stringify(session.transcript), /First prompt/);
	assert.match(JSON.stringify(session.transcript), /end of the entire note/);
	assert.match(JSON.stringify(calls[0].messages), /end of the entire note/);
	editor.send({ type: 'send', text: 'Stale draft', sessionId: null, requestId: 'two' });
	assert.deepEqual(await editor.settled('two'), ['send-refused']);
	assert.deepEqual(sidebar.receipts('two'), []);
	assert.equal(calls.length, 1);
	assert.doesNotMatch(JSON.stringify(session.transcript), /Stale draft/);
});

test('a failed model pick opens the exact key editor and setup preserves the target chat and whole model id', async t => {
	const { ctx, sidebar, editor, calls, invoked } = await fixture(t);
	const session = ctx.sessions.create(ctx.agent.policyFor());
	const sessionId = session.id;
	t.mock.method(ctx.model, 'keyReady', async () => false);
	const command = async (name: string) => {
		await waitFor(name, () => invoked.some(row => row[0] === name));
		return invoked.find(row => row[0] === name);
	};
	sidebar.send({ type: 'setModel', model: 'remote/deepseek:other', sessionId });
	assert.deepEqual(await command('comonad.openSettings'), [
		'comonad.openSettings', 'user', { tab: 'models', field: 'pe-set-key', providerId: 'deepseek', sessionId },
	]);
	editor.send({ type: 'setModel', model: 'local/desk:org/first', sessionId });
	assert.deepEqual(await command('comonad.openLocalModelSettings'), ['comonad.openLocalModelSettings', 'desk']);
	editor.send({ type: 'setModel', model: '__setup:deepseek:vendor/name:version', sessionId });
	assert.deepEqual(await command('comonad.configureModel'), [
		'comonad.configureModel', { providerId: 'deepseek', model: 'vendor/name:version', sessionId },
	]);
	assert.equal(calls.length, 0);
	assert.equal(ctx.settings.get(session).model, 'deepseek:deepseek-flash');
});

// Pause only the requested I/O. Other state refreshes must remain free to complete.
function gate() {
	let release!: () => void;
	const ready = new Promise<void>(resolve => { release = resolve; });
	return { ready, release };
}

function pauseNextKeyRead(t: TestContext, ctx: Awaited<ReturnType<typeof createTestKernel>>['ctx']) {
	const key = gate();
	const read = t.mock.method(ctx.model, 'keyReady', async () => {
		await key.ready;
		return true;
	}, { times: 1 });
	return { read, release: key.release };
}

for (const type of ['send', 'generate'] as const) {
	test(type + ' rejects a stale target, including a switch during the asynchronous key read', async t => {
		const { ctx, sidebar, editor, calls } = await fixture(t);
		const a = ctx.sessions.create(ctx.agent.policyFor(), 'first');
		const request = type === 'send' ? { type } : { type, trigger: 'quiet' };
		const { read, release } = pauseNextKeyRead(t, ctx);
		editor.send({ ...request, sessionId: a.id, requestId: 'pending', text: 'From A' });
		assert.equal(read.mock.callCount(), 1);
		const b = ctx.sessions.create(ctx.agent.policyFor(), 'second');
		release();
		assert.deepEqual(await editor.settled('pending'), ['send-refused']);
		sidebar.send({ ...request, sessionId: a.id, requestId: 'late', text: 'Still A' });
		assert.deepEqual(await sidebar.settled('late'), ['send-refused']);
		assert.deepEqual(sidebar.receipts('pending'), []);
		assert.deepEqual(editor.receipts('late'), []);
		assert.equal(calls.length, 0);
		assert.deepEqual(a.transcript, []);
		assert.deepEqual(b.transcript, []);
		assert.equal(ctx.sessions.active()?.id, b.id);
		for (const view of [sidebar, editor]) {
			assert.equal(view.out.some(m => m.type === 'turn-start'), false);
		}
	});
}

test('invalid attachments reject the entire draft before creating a first session', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	sidebar.send({
		type: 'send', sessionId: null, text: 'Do not send a partial message', requestId: 'bad',
		attachments: [{ kind: 'text', text: 'Valid text' }, { kind: 'image', data: 'invalid' }],
	});
	assert.deepEqual(await sidebar.settled('bad'), ['send-refused']);
	assert.deepEqual(editor.receipts('bad'), []);
	assert.equal(sidebar.out.some(m => m.type === 'notice' && /attachment/i.test(m.text)), true);
	assert.equal(editor.out.some(m => m.type === 'notice'), false);
	assert.equal(ctx.sessions.active(), undefined);
	assert.equal(calls.length, 0);
});

test('switching while an image is stored leaves both transcripts and the other composer untouched', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	const a = ctx.sessions.create(ctx.agent.policyFor(), 'first');
	const pending = gate();
	const put = ctx.attachments.putImage.bind(ctx.attachments);
	let stored = false;
	const image = t.mock.method(ctx.attachments, 'putImage', async (...args: Parameters<typeof put>) => {
		await pending.ready;
		const result = await put(...args);
		stored = true;
		return result;
	});
	const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
	sidebar.send({
		type: 'send', sessionId: a.id, requestId: 'image', text: 'From A',
		attachments: [{ kind: 'image', name: 'pixel.png', data }],
	});
	await waitFor('image storage', () => image.mock.callCount() === 1);
	assert.deepEqual(sidebar.receipts('image'), []);
	const b = ctx.sessions.create(ctx.agent.policyFor(), 'second');
	pending.release();
	assert.deepEqual(await sidebar.settled('image'), ['send-refused']);
	assert.equal(stored, true);
	assert.deepEqual(editor.receipts('image'), []);
	assert.equal(calls.length, 0);
	assert.deepEqual(a.transcript, []);
	assert.deepEqual(b.transcript, []);
	assert.equal(ctx.sessions.active()?.id, b.id);
	for (const view of [sidebar, editor]) {
		assert.equal(view.out.some(m => m.type === 'turn-start' || m.type === 'draft'), false);
	}
});

test('a slow preflight loses to a sibling that already started, with one private late refusal', async t => {
	const { ctx, sidebar, editor } = await fixture(t);
	const { id: sessionId } = ctx.sessions.create(ctx.agent.policyFor(), 'current');
	const { read, release } = pauseNextKeyRead(t, ctx);
	const pending = gate();
	const turns = t.mock.method(ctx.agent, 'runTurn', async () => {
		await pending.ready;
		return { sessionId, text: 'Rejected before execution', promptKept: false };
	});
	editor.send({ type: 'send', requestId: 'duplicate', sessionId, text: 'Other draft' });
	assert.equal(read.mock.callCount(), 1);
	sidebar.send({ type: 'send', requestId: 'owner', sessionId, text: 'Keep this draft' });
	await waitFor('first request to enter the agent', () => turns.mock.callCount() === 1);
	assert.deepEqual(sidebar.receipts('owner').map(m => m.type), ['send-accepted']);
	try {
		release();
		assert.deepEqual(await editor.settled('duplicate'), ['send-refused']);
		assert.equal(turns.mock.callCount(), 1);
	} finally {
		pending.release();
	}
	assert.deepEqual(await sidebar.settled('owner'), ['send-accepted', 'send-finished']);
	assert.equal(sidebar.receipts('owner')[1]?.refused, true);
	assert.deepEqual(sidebar.receipts('duplicate'), []);
	assert.deepEqual(editor.receipts('owner'), []);
	for (const view of [sidebar, editor]) {
		assert.equal(view.out.filter(m => m.type === 'turn-start').length, 1);
		assert.equal(view.out.some(m => m.type === 'draft'), false);
	}
});

test('quiet generation has sender-only receipts and never appends a normal prompt', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	const session = ctx.sessions.create(ctx.agent.policyFor(), 'current');
	editor.send({ type: 'generate', trigger: 'quiet', requestId: 'quiet', sessionId: session.id, text: 'Private prompt' });
	assert.deepEqual(await editor.settled('quiet'), ['send-accepted', 'send-finished']);
	assert.deepEqual(sidebar.receipts('quiet'), []);
	assert.equal(calls.length, 1);
	assert.deepEqual(session.transcript, []);
	for (const view of [sidebar, editor]) {
		const reply = view.out.find(m => m.type === 'quiet-reply');
		assert.equal(reply?.sessionId, session.id);
		assert.equal(reply?.text, 'Reply');
	}
});

test('a model selection changed during setup cannot silently run the draft on another model', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	const session = ctx.sessions.create(ctx.agent.policyFor(), 'current');
	const { read, release } = pauseNextKeyRead(t, ctx);
	sidebar.send({ type: 'send', requestId: 'model', sessionId: session.id, text: 'For the original model' });
	assert.equal(read.mock.callCount(), 1);
	ctx.sessions.updateSettings(session, { model: 'auto' });
	release();
	assert.deepEqual(await sidebar.settled('model'), ['send-refused']);
	assert.deepEqual(editor.receipts('model'), []);
	assert.equal(ctx.settings.get(session).model, 'auto');
	assert.equal(calls.length, 0);
	assert.deepEqual(session.transcript, []);
});

test('a first composer setting creates one shared target and stale picks cannot change it', async t => {
	const { ctx, sidebar, editor } = await fixture(t);
	sidebar.send({ type: 'setMode', sessionId: null, mode: 'plan' });
	const session = ctx.sessions.active()!;
	assert.equal(ctx.settings.get(session).mode, 'plan');
	for (const view of [sidebar, editor]) {
		assert.deepEqual(view.out.filter(m => m.type === 'session-created').map(m => m.sessionId), [session.id]);
	}
	const before = structuredClone(ctx.settings.sessionOverlay(session));
	editor.send({ type: 'setMode', sessionId: null, mode: 'sw' });
	editor.send({ type: 'setContextWindow', sessionId: 'previous', window: 8192 });
	editor.send({ type: 'setModel', sessionId: 'previous', model: 'auto' });
	await setImmediate();
	assert.deepEqual(ctx.settings.sessionOverlay(session), before);
	assert.equal(ctx.sessions.active()?.id, session.id);
});

test('regenerating from the menu gets the same sender-only receipts as other generation types', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	sidebar.send({ type: 'send', requestId: 'initial', sessionId: null, text: 'Rewrite the answer' });
	await sidebar.settled('initial');
	const sessionId = ctx.sessions.active()!.id;
	editor.send({ type: 'generate', trigger: 'regenerate', sessionId, requestId: 'retry' });
	const receipts = await editor.settled('retry');
	assert.equal(calls.length, 2);
	assert.deepEqual(receipts, ['send-accepted', 'send-finished']);
	assert.deepEqual(sidebar.receipts('retry'), []);
});

test('late turn and file actions cannot target a different chat with the same turn index', async t => {
	const { ctx, sidebar, editor, calls } = await fixture(t);
	const previous = ctx.sessions.create(ctx.agent.policyFor(), 'previous');
	editor.send({ type: 'send', requestId: 'old', sessionId: previous.id, text: 'Original first turn' });
	assert.deepEqual(await editor.settled('old'), ['send-accepted', 'send-finished']);
	const current = ctx.sessions.create(ctx.agent.policyFor(), 'current');
	sidebar.send({ type: 'send', requestId: 'initial', sessionId: current.id, text: 'Keep this reply' });
	assert.deepEqual(await sidebar.settled('initial'), ['send-accepted', 'send-finished']);
	const before = structuredClone(current.transcript);
	const sessionId = previous.id;
	const stale: ChatGuestMessage[] = [
		{ type: 'editPrompt', sessionId, turn: 0, text: 'Unrelated edit' },
		{ type: 'regenerate', sessionId, turn: 0 },
		{ type: 'setSwipe', sessionId, turn: 0, index: 1 },
		{ type: 'fork', sessionId, turn: 0 },
		{ type: 'review', sessionId }, { type: 'keepAll', sessionId }, { type: 'undoAll', sessionId },
		{ type: 'openFile', sessionId, path: 'stale.ts' },
	];
	const notices = (view: typeof editor) => view.out.filter(m => m.type === 'notice').length;
	const prior = { editor: notices(editor), sidebar: notices(sidebar) };
	for (const action of stale) {
		editor.send(action);
	}
	await setImmediate();
	assert.equal(notices(editor) - prior.editor, stale.length);
	assert.equal(notices(sidebar), prior.sidebar);
	assert.equal(ctx.sessions.active()?.id, current.id);
	assert.deepEqual(current.transcript, before);
	assert.equal(calls.length, 2);
});

test('a key read for one endpoint cannot authorize a replacement under the same model id', async t => {
	const { ctx, editor, calls } = await fixture(t);
	const session = ctx.sessions.create(ctx.agent.policyFor(), 'first');
	const pending = pauseNextKeyRead(t, ctx);
	editor.send({ type: 'send', sessionId: session.id, requestId: 'endpoint', text: 'Bound to the original endpoint' });
	assert.equal(pending.read.mock.callCount(), 1);
	await ctx.settings.update('providers', {
		deepseek: { id: 'deepseek', base: 'https://replacement.invalid/v1', model: 'deepseek-flash' },
	}, 'user');
	assert.equal(ctx.settings.get(session).model, 'deepseek:deepseek-flash');
	pending.release();
	assert.deepEqual(await editor.settled('endpoint'), ['send-refused']);
	assert.equal(calls.length, 0);
	assert.deepEqual(session.transcript, []);
});

for (const deleted of [false, true]) {
	test('slow /compact stays with the originating chat after ' + (deleted ? 'deletion' : 'switching'), async t => {
		const { ctx, sidebar, editor, slashCommands } = await fixture(t);
		await ctx.plugin(slashCommands);
		const a = ctx.sessions.create(ctx.agent.policyFor(), 'alpha');
		const pending = gate();
		const compact = t.mock.method(ctx.agent, 'compact', async (id: string) => {
			assert.equal(id, a.id);
			await pending.ready;
			return 'Summary for alpha only';
		});
		sidebar.send({ type: 'send', requestId: 'slow', sessionId: a.id, text: '/compact' });
		await waitFor('compact started', () => compact.mock.callCount() === 1);
		const b = ctx.sessions.create(ctx.agent.policyFor(), 'beta');
		editor.send({ type: 'switchSession', id: b.id });
		editor.send({ type: 'send', requestId: 'other', sessionId: b.id, text: 'Private beta turn' });
		await editor.settled('other');
		if (deleted) {
			ctx.sessions.remove(a.id);
		}
		const marks = [sidebar.out.length, editor.out.length];
		pending.release();
		assert.deepEqual(await sidebar.settled('slow'), ['send-accepted', 'send-finished']);
		for (const [index, view] of [sidebar, editor].entries()) {
			const end = view.out.slice(marks[index]).filter(m => m.type === 'turn-end');
			assert.deepEqual(end.map(m => m.sessionId), [a.id]);
			assert.deepEqual(end[0]?.steps, [], 'a deleted chat cannot settle from the active transcript');
			const answers = view.out.filter(m => m.type === 'command' && m.text === 'Summary for alpha only');
			assert.deepEqual(answers.map(m => m.sessionId), deleted ? [] : [a.id]);
		}
		assert.equal(ctx.sessions.active()?.id, b.id);
	});
}

for (const command of ['new', 'clear', 'fork']) {
	test('/' + command + ' confirms in the new chat and ends only its original turn', async t => {
		const { ctx, sidebar, editor, slashCommands } = await fixture(t);
		await ctx.plugin(slashCommands);
		const source = ctx.sessions.create(ctx.agent.policyFor(), 'source');
		sidebar.send({ type: 'send', requestId: command, sessionId: source.id, text: '/' + command });
		assert.deepEqual(await sidebar.settled(command), ['send-accepted', 'send-finished']);
		const created = ctx.sessions.active()!;
		assert.notEqual(created.id, source.id);
		for (const view of [sidebar, editor]) {
			const confirmations = view.out.filter(m => m.type === 'command');
			assert.deepEqual(confirmations.map(m => m.sessionId), [created.id]);
			const switched = view.out.findIndex(m => m.type === 'state' && m.sessionId === created.id);
			assert.ok(switched !== -1 && switched < view.out.indexOf(confirmations[0]!));
			assert.deepEqual(view.out.filter(m => m.type === 'turn-end').map(m => m.sessionId), [source.id]);
		}
	});
}

for (const changed of [false, true]) {
	test('selection queued for a loading editor ' + (changed ? 'expires on a chat switch' : 'stays with its chat and view'), async t => {
		const { ctx, sidebar, editor, commands } = await fixture(t, true);
		const a = ctx.sessions.create(ctx.agent.policyFor(), 'first');
		await commands.get('comonad.referenceSelection')!();
		sidebar.send({ type: 'ready' });
		assert.equal(sidebar.out.some(row => row.type === 'addReference'), false);
		if (changed) {
			ctx.sessions.create(ctx.agent.policyFor(), 'second');
		}
		editor.send({ type: 'ready' });
		editor.send({ type: 'ready' });
		const refs = editor.out.filter(row => row.type === 'addReference');
		assert.equal(refs.length, changed ? 0 : 1);
		if (!changed) {
			assert.equal(refs[0]!.sessionId, a.id);
			assert.deepEqual(refs[0]!.reference.range, { start: 3, end: 6 });
		}
	});
}

for (const failure of [false, true]) {
	test('a delayed command ' + (failure ? 'keeps its exception private' : 'cannot start a stale model request'), async t => {
		const { ctx, sidebar, editor, calls } = await fixture(t);
		const pending = gate();
		const handling = t.mock.method(ctx.commands, 'handle', async () => {
			await pending.ready;
			if (failure) {
				throw new Error('Private command failure');
			}
			return { done: false, text: 'Expanded command content' };
		});
		const a = ctx.sessions.create(ctx.agent.policyFor(), 'origin');
		sidebar.send({ type: 'send', requestId: 'late', sessionId: a.id, text: '/delayed' });
		await waitFor('command expansion', () => handling.mock.callCount() === 1);
		const b = ctx.sessions.create(ctx.agent.policyFor(), 'other');
		editor.send({ type: 'switchSession', id: b.id });
		pending.release();
		assert.deepEqual(await sidebar.settled('late'), ['send-accepted', 'send-finished']);
		assert.equal(sidebar.receipts('late')[1]?.refused, true);
		assert.equal(calls.length, 0);
		assert.deepEqual(a.transcript, []);
		assert.deepEqual(b.transcript, []);
		const failures = sidebar.out.filter(m => m.type === 'notice' && /Private command failure/.test(m.text));
		assert.deepEqual(failures.map(m => m.sessionId), failure ? [a.id] : []);
		assert.equal(editor.out.some(m => m.type === 'notice' && /Private command failure/.test(m.text)), false);
	});
}

test('resyncing during /compact does not mark the previous answer as a live command', async t => {
	const { ctx, sidebar, editor, slashCommands } = await fixture(t);
	await ctx.plugin(slashCommands);
	sidebar.send({ type: 'send', sessionId: null, requestId: 'first-prompt', text: 'First prompt' });
	await sidebar.settled('first-prompt');
	const sessionId = ctx.sessions.active()!.id;
	const pending = gate();
	const compact = t.mock.method(ctx.agent, 'compact', async () => {
		await pending.ready;
		return 'Summary complete';
	});
	sidebar.send({ type: 'send', requestId: 'summarize', sessionId, text: '/compact' });
	await waitFor('compact started', () => compact.mock.callCount() === 1);
	try {
		editor.send({ type: 'resync' });
		const page = editor.out.findLast(m => m.type === 'turns');
		assert.equal(page?.sessionId, sessionId);
		assert.equal(page?.running, true);
		assert.equal(page?.turns.at(-1)?.live, false);
	} finally {
		pending.release();
	}
	await sidebar.settled('summarize');
	const answer = editor.out.findLast(m => m.type === 'command');
	assert.equal(answer?.text, 'Summary complete');
	assert.equal(answer?.sessionId, sessionId);
});
