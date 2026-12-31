// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

// Run the real host with in-memory VS Code UI and credentials and an isolated settings file.
function createHost(t) {
	const dir = mkdtempSync(join(tmpdir(), 'comonad-local-panel-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const context = { subscriptions: [], extensionUri: { fsPath: join(__dirname, '..') } };
	const posted = [];
	const prompts = [];
	const notifications = [];
	const ui = {
		async showInputBox(options) {
			prompts.push(options);
			return ui.answer?.();
		},
		async showWarningMessage(title, options, action) {
			prompts.push({ title, ...options, action });
			return ui.confirm ? action : undefined;
		},
		createWebviewPanel() {
			const panel = {
				reveal() { panel.revealed = true; },
				onDidDispose(dispose) { panel.dispose = dispose; },
				webview: {
					cspSource: 'test',
					asWebviewUri: path => path,
					onDidReceiveMessage(handler) { panel.send = handler; return { dispose() {} }; },
					postMessage(message) { posted.push(structuredClone(message)); return Promise.resolve(true); },
				},
			};
			return panel;
		},
	};
	const vscode = {
		ViewColumn: { One: 1 }, window: ui, Uri: { joinPath: (_, ...segments) => join(...segments) },
		commands: { executeCommand: async (...args) => notifications.push(args) },
	};
	const code = buildSync({
		stdin: { contents: 'export * from "./model-panel"; export * from "./index";', resolveDir: join(__dirname, '..', 'src') },
		platform: 'node', format: 'cjs', bundle: true, external: ['vscode'], write: false,
	}).outputFiles[0].text;
	const mod = { exports: {} };
	compileFunction(code, ['require', 'module'])(name => name === 'vscode' ? vscode : require(name), mod);
	const { showModelSettings, LocalKeys, LocalModelSettings, LocalModelHost } = mod.exports;
	const settings = new LocalModelSettings(join(dir, 'settings.json'));
	const storage = new Map();
	const writes = [];
	const host = new LocalModelHost(settings, new LocalKeys({
		get: async name => storage.get(name),
		store: async (name, value) => { writes.push('store'); storage.set(name, value); },
		delete: async name => { writes.push('delete'); storage.delete(name); },
	}, () => undefined));
	const open = id => {
		showModelSettings(context, settings, host, id);
		return context.subscriptions.at(-1);
	};
	return { open, context, ui, settings, posted, last: type => posted.findLast(row => row.type === type), writes, prompts, notifications };
}

const a = { id: 'a', base: 'https://first.invalid/v1', provider: 'custom' };
const b = { id: 'b', base: 'https://second.invalid/v2?version=test-private', provider: 'custom' };

test('a requested id selects exactly its saved row. Reopening delegates to the current editor and missing rows stay missing', async t => {
	const { open, settings, last, context, posted } = createHost(t);
	await settings.save({ a, b });
	const panel = open('b');
	await panel.send({ type: 'ready' });
	assert.equal(last('draft').entry.id, 'b');
	assert.equal(last('draft').authentication, true);
	assert.doesNotMatch(JSON.stringify(last('state')), /test-private/);
	assert.equal(open('a'), panel);
	assert.equal(panel.revealed, true);
	assert.equal(context.subscriptions.length, 1);
	await panel.send({ type: 'ready' }); // Drain pending intents.
	assert.deepEqual(last('open'), { type: 'open', id: 'a' });
	assert.equal(last('draft').entry.id, 'b');
	await settings.delete('b');
	open('b');
	await panel.send({ type: 'ready' });
	assert.match(last('error').errors[0], /“b” is unavailable/);
	assert.equal(last('draft').entry.id, 'b');
	panel.dispose();
	posted.length = 0;
	await open('b').send({ type: 'ready' });
	assert.equal(last('draft'), undefined);
	assert.match(last('error').errors[0], /“b” is unavailable/);
});

test('key changes use only the host baseline, check the disk again and require an explicit Forget', async t => {
	const { open, ui, settings, posted, last, writes, prompts, notifications } = createHost(t);
	await settings.save({ a, b });
	const panel = open('b');
	await panel.send({ type: 'ready' });
	const session = last('draft').session;
	const set = id => panel.send({ type: 'setKey', requestId: id, session, id: 'b', draft: a });
	const forget = id => panel.send({ type: 'forgetKey', requestId: id, session, id: 'b' });
	ui.answer = () => 'mock-stored-value';
	await set(1);
	assert.equal(prompts[0].password, true);
	assert.match(prompts[0].title, /second.invalid\/v2/);
	assert.doesNotMatch(prompts[0].title, /test-private|first.invalid/);
	assert.equal(last('key').changed, true);
	assert.deepEqual(writes, ['store']);
	ui.answer = () => '   ';
	await set(2);
	assert.equal(last('key').changed, false);
	await forget(3);
	assert.equal(prompts.at(-1).modal, true);
	assert.match(prompts.at(-1).detail, /second.invalid\/v2/);
	assert.deepEqual(writes, ['store']);
	ui.confirm = true;
	await forget(4);
	assert.deepEqual(writes, ['store', 'delete']);
	ui.answer = async () => {
		await settings.saveOne({ ...b, base: 'https://changed.invalid/' });
		return 'mock-stored-value';
	};
	await set(5);
	assert.match(last('error').errors[0], /changed on disk/);
	assert.deepEqual(writes, ['store', 'delete']);
	assert.equal(notifications.length, 2);
	assert.equal(posted.filter(message => message.type === 'draft').length, 1);
	assert.doesNotMatch(JSON.stringify(posted), /mock-stored-value/);
});

test('stale sessions and invalid saves never replace the draft or another saved provider', async t => {
	const { open, settings, last, posted } = createHost(t);
	await settings.save({ a, b });
	const panel = open('a');
	await panel.send({ type: 'ready' });
	const old = last('draft').session;
	await panel.send({ type: 'select', requestId: 1, id: 'b' });
	const session = last('draft').session;
	const save = (requestId, draft, session) => panel.send({ type: 'save', requestId, session, draft });
	await save(2, a, old);
	assert.equal(last('error').requestId, 2);
	await save(3, a, session);
	assert.equal(last('error').requestId, 3);
	await save(4, { ...b, base: 'invalid' }, session);
	assert.equal(last('error').requestId, 4);
	assert.equal(posted.filter(message => message.type === 'draft').length, 2);
	await save(5, { ...b, model: 'next' }, session);
	assert.equal(last('saved').requestId, 5);
	assert.equal(settings.provider('b').model, 'next');
	assert.equal(settings.provider('a').model, undefined);
});
