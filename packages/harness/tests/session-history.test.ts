// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionHistory } from '../src/services/session-history';
import { SessionStore, unusedChat } from '../src/services/sessions';
import { createTestKernel } from '../src/testing';

async function fixture(t: TestContext) {
	const kernel = await createTestKernel({ sessionHistory: true });
	t.after(() => kernel.dispose());
	const { ctx, root, host } = kernel;
	const file = host.sessionHistoryFile!;
	const store = new SessionStore(host.storage.sessions);
	const workspace = host.workspace();
	const seed = (id: string, folder = workspace) => {
		const session = store.build(ctx.agent.policyFor(), id, { workspace: folder });
		session.title = 'Title of ' + id;
		session.transcript.push({ role: 'user', content: 'Private transcript for ' + id, at: 1 });
		store.save(session);
		return session;
	};
	return { ctx, root, host, file, workspace, store, seed };
}

test('an editor restart lists history without reading bodies, including hidden documents', async t => {
	const { ctx, file, store, seed } = await fixture(t);
	const first = seed('first');
	const child = store.build(first.policy, 'child');
	child.parentId = first.id;
	child.subagent = 'worker';
	child.title = 'Private child title';
	store.save(child);
	const unused = store.build(first.policy, 'unused');
	store.save(unused);
	const cold = new SessionHistory(file, store, unusedChat);
	await cold.prepare();
	assert.deepEqual(cold.list().map(row => [row.id, row.title, row.messageCount]), [['first', first.title, 1]]);
	cold.close();
	const content = readFileSync(file, 'utf8');
	assert.doesNotMatch(content, /Private|transcript|capabilities|approval|modelContext/);
	if (process.platform !== 'win32') {
		assert.equal(statSync(file).mode & 0o777, 0o600);
	}
	const get = t.mock.method(SessionStore.prototype, 'get');
	const stamp = t.mock.method(SessionStore.prototype, 'stamp');
	await Promise.all([ctx.sessions.prepareHistory(), ctx.sessions.prepareHistory()]);
	assert.equal(ctx.sessions.history()[0]?.id, first.id);
	const calls = stamp.mock.callCount();
	assert.equal(calls, 3);
	for (let i = 0; i < 10; i++) {
		assert.equal(ctx.sessions.history().length, 1);
	}
	assert.equal(stamp.mock.callCount(), calls);
	assert.equal(get.mock.callCount(), 0);
	assert.equal(ctx.sessions.active()?.id, first.id);
	assert.deepEqual(get.mock.calls.map(call => call.arguments[0]), [first.id]);
});

test('another window can replace, add and remove a chat while a cached list is open', async t => {
	const { ctx, store, seed } = await fixture(t);
	const first = seed('first');
	seed('unchanged');
	await ctx.sessions.prepareHistory();
	const get = t.mock.method(SessionStore.prototype, 'get');
	first.title = 'Renamed';
	store.save(first);
	seed('new');
	await ctx.sessions.prepareHistory();
	assert.equal(get.mock.callCount(), 2);
	const rows = ctx.sessions.history();
	assert.equal(rows.find(row => row.id === 'first')?.title, 'Renamed');
	assert.equal(rows.length, 3);
	assert.deepEqual(get.mock.calls.map(call => call.arguments[0]).sort(), ['first', 'new']);
	store.removeTree(first);
	assert.deepEqual(ctx.sessions.history().map(row => row.id).sort(), ['new', 'unchanged']);
});

test('a broken index is rebuilt and a forged workspace cannot select another project', async t => {
	const { file, workspace, root, ctx, store, seed } = await fixture(t);
	seed('foreign', join(root, 'other'));
	writeFileSync(file, 'invalid');
	const cold = new SessionHistory(file, store, unusedChat);
	assert.equal(cold.list().length, 1);
	cold.close();
	const data = JSON.parse(readFileSync(file, 'utf8'));
	data[0][1].row.workspace = workspace;
	data[0][1].row.policy.permissions = ['injected'];
	data[0][1].row.transcript = ['unwanted'];
	writeFileSync(file, JSON.stringify(data));
	await ctx.sessions.prepareHistory();
	const row = ctx.sessions.history()[0]!;
	assert.ok(!('permissions' in row.policy));
	assert.ok(!('transcript' in row));
	assert.equal(ctx.sessions.active(), undefined);
	const current = ctx.sessions.create(ctx.agent.policyFor(), 'current');
	assert.equal(ctx.sessions.history().some(row => row.id === current.id), false);
	current.title = 'Used chat';
	ctx.sessions.save(current);
	assert.ok(ctx.sessions.history().some(row => row.id === current.id));
	ctx.sessions.remove(current.id);
	assert.doesNotMatch(readFileSync(file, 'utf8'), /Used chat/);
});

test('passive repaints reuse the current chat but notice external replacement and removal', async t => {
	const { ctx, store, seed } = await fixture(t);
	const stored = seed('active');
	const active = ctx.sessions.active();
	assert.equal(active?.id, stored.id);
	const get = t.mock.method(SessionStore.prototype, 'get');
	for (let i = 0; i < 20; i++) {
		assert.equal(ctx.sessions.displayActive(), active);
	}
	assert.equal(get.mock.callCount(), 0);
	stored.title = 'Updated from another window';
	store.save(stored);
	assert.equal(ctx.sessions.displayActive()?.title, stored.title);
	assert.equal(get.mock.callCount(), 1);
	assert.throws(() => ctx.sessions.save(active!));
	store.removeTree(stored);
	assert.equal(ctx.sessions.displayActive(), undefined);
});

test('the save path preserves suspended writes and tool sets across restarts', async t => {
	const { store, seed } = await fixture(t);
	const session = seed('paused');
	const state = { writes: new Set(['first', 'second']), allowedTools: new Set(['read_file']) };
	session.cursor = { node: 'step', step: 1, payload: null, state };
	store.save(session);
	assert.deepEqual(store.get(session.id)?.cursor?.state, state);
	session.cursor = null;
	store.save(session);
	assert.equal(store.get(session.id)?.cursor, null);
});

test('editor search filters before reading, stops at the page limit and honors cancellation', async t => {
	const { ctx, workspace, root, seed } = await fixture(t);
	seed('first');
	seed('second');
	seed('foreign', join(root, 'other'));
	await ctx.sessions.prepareHistory();
	const get = t.mock.method(SessionStore.prototype, 'get');
	const signal = new AbortController().signal;
	assert.deepEqual(await ctx.sessions.searchHistory('private', workspace, AbortSignal.abort()), []);
	assert.equal(get.mock.callCount(), 0);
	const page = await ctx.sessions.searchHistory('PRIVATE', workspace, signal, 1);
	assert.equal(page.length, 1);
	assert.match(page[0]!.snippet!, /Private transcript/);
	assert.equal(get.mock.callCount(), 1);
	assert.equal((await ctx.sessions.searchHistory('title', workspace, signal)).length, 2);
	assert.ok(get.mock.calls.every(call => call.arguments[0] !== 'foreign'));
	assert.equal((await ctx.sessions.searchHistory('title', undefined, signal)).length, 3);
});

test('a full list checks sandbox capability once and still applies it to every root', async t => {
	const { ctx, host, seed } = await fixture(t);
	for (let i = 0; i < 8; i++) {
		seed('entry-' + i);
	}
	const sandbox = t.mock.method(host, 'sandboxKind', () => 'none');
	const sessions = ctx.sessions.list();
	assert.equal(sandbox.mock.callCount(), 1);
	assert.equal(sessions.length, 8);
	assert.ok(sessions.every(session => session.policy.sandboxMode === 'no-sandbox'));
});
