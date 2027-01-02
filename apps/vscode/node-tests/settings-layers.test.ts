// SPDX-License-Identifier: AGPL-3.0-only
// From apps/vscode, run node ../../scripts/test-node.mjs node-tests.
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { suite, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileFunction } from 'node:vm';
import type {} from '@comonad/harness'; // Cordis context declarations
import type { SettingsScope } from '@comonad/harness/host';
import type { SettingsGuestMessage, SettingsHostMessage } from '@comonad/ui-chat/shared/settings-protocol';

const importFromApp = createRequire(join(process.cwd(), 'package.json'));
const { buildSync } = importFromApp('esbuild') as typeof import('esbuild');
const { createTestKernel, waitFor } = importFromApp('@comonad/harness/testing') as typeof import('@comonad/harness/testing');
const { readSettings, writeSettings } = importFromApp('@comonad/harness/host') as typeof import('@comonad/harness/host');
const { providerSecretKey, workspaceProviderSecretKey } = importFromApp('@comonad/model') as typeof import('@comonad/model');
// Compile the production panel with its command registration. Only the native shell is a stub.
const loadPanel = compileFunction(buildSync({
	entryPoints: ['src/ui/settings-panel.ts'], bundle: true, platform: 'node', packages: 'external',
	format: 'cjs', write: false,
}).outputFiles[0].text, ['require', 'module']);

async function fixture(t: TestContext, user: Record<string, unknown> = {}, workspace: Record<string, unknown> = {}) {
	const kernel = await createTestKernel({ config: { providers: {}, ...user } });
	const { host, ctx } = kernel;
	const file = (scope: SettingsScope) => host.settingsPath(scope);
	const read = (scope: SettingsScope) => readSettings(file(scope)).data;
	writeSettings(file('user'), host.values);
	writeSettings(file('workspace'), workspace);
	host.layers = () => ({ user: read('user'), workspace: host.trusted() && host.workspace() ? read('workspace') : {} });
	host.config = () => ({ ...host.layers().user, ...host.layers().workspace });
	host.updateMany = async (entries, scope) => {
		if (scope === 'workspace' && (!host.trusted() || !host.workspace())) {
			throw new Error('Workspace unavailable');
		}
		writeSettings(file(scope), { ...read(scope), ...entries });
	};
	host.update = (key, value, scope = 'user') => host.updateMany({ [key]: value }, scope);
	const commands = new Map<string, (scope?: string) => void>();
	let receive: (message: SettingsGuestMessage) => void;
	let dispose: () => void;
	const out: SettingsHostMessage[] = [];
	const prompts = {
		input: (_options: { prompt: string; password: boolean }): string | undefined => undefined,
		confirm: (_text: string, _options: { modal?: boolean }): string | undefined => undefined,
	};
	const listing = { probe: async (): Promise<{ ids: string[] }> => ({ ids: [] }) };
	const panel = {
		webview: {
			asWebviewUri: (uri: string) => uri,
			onDidReceiveMessage: (listener: typeof receive) => { receive = listener; },
			postMessage: (payload: SettingsHostMessage) => { out.push(structuredClone(payload)); },
		},
		onDidDispose: (listener: () => void) => { dispose = listener; },
	};
	const shell = {
		Uri: { file: (fsPath: string) => ({ fsPath }), joinPath: () => 'test:' },
		ViewColumn: { Active: 1 },
		commands: { registerCommand: (id: string, run: () => void) => commands.set(id, run) },
		window: {
			createWebviewPanel: () => ({ ...panel }),
			showInputBox: (options: Parameters<typeof prompts.input>[0]) => prompts.input(options),
			showWarningMessage: (...args: Parameters<typeof prompts.confirm>) => prompts.confirm(...args),
		},
	};
	const loaded: { exports?: any } = {};
	loadPanel((id: string) => id === 'vscode' ? shell : importFromApp(id), loaded);
	const mcp = { reload: async () => {}, ensure: async () => {}, status: (): { name: string; error?: string }[] => [] };
	const tool = { name: 'read_file', description: '', parameters: {} };
	loaded.exports.settingsPanel({
		host: { ...host, resourceRoot: kernel.root }, settings: ctx.settings, sessions: ctx.sessions, mcp,
		on: ctx.on.bind(ctx), effect: (start: () => void) => start(), get: () => undefined,
		catalog: { agents: [] }, tools: { all: () => [tool], layout: () => [{ tool, enabled: false }], visible: () => [] },
		model: {
			availableModels: async () => [], definitions: () => [], localStatus: () => ({}),
			localProviders: () => [{ id: 'desktop' }], keyInfo: async () => ({}), probeModels: () => listing.probe(),
			known: ctx.model.known.bind(ctx.model), resolveRoute: ctx.model.resolveRoute.bind(ctx.model),
			providerFor: ctx.model.providerFor.bind(ctx.model), modelInfo: ctx.model.modelInfo.bind(ctx.model),
			thinkingFor: ctx.model.thinkingFor.bind(ctx.model), invalidateCatalog() {},
			setSecret: ctx.model.setSecret.bind(ctx.model), forgetSecret: ctx.model.forgetSecret.bind(ctx.model),
		},
		agent: { policyFor: ctx.agent.policyFor.bind(ctx.agent), promptBlocks: async () => [] },
	});
	t.after(async () => { dispose?.(); await kernel.dispose(); });
	const show = (scope: string) => commands.get('comonad.openSettings')!(scope);
	const open = async (scope: string) => {
		show(scope);
		receive({ type: 'ready' });
		await setImmediate();
	};
	let counter = 0;
	const send = async (message: SettingsGuestMessage) => {
		const requestId = ++counter;
		receive({ ...message, requestId });
		await setImmediate();
		const response = out.find(msg => msg.requestId === requestId);
		assert.ok(response, `expected a matching reply to ${message.type}`);
		return response;
	};
	const state = () => out.findLast(msg => msg.type === 'state')!;
	return { ctx, host, show, open, send, read, file, mcp, state, prompts, listing, out, close: () => dispose(), enqueue: (msg: SettingsGuestMessage) => receive(msg) };
}

suite('Settings panel host', () => {
	const first = { id: 'shared', base: 'https://personal.invalid/v1', model: 'first' };
	const second = { id: 'shared', base: 'https://project.invalid/api', model: 'second' };
	const personal = { providers: { shared: first } };
	const project = { providers: { shared: second } };

	test('the first ready message produces one settings state and one credential probe', async t => {
		const { show, enqueue, out, close, ctx } = await fixture(t, personal, project);
		show('user');
		await setImmediate();
		assert.equal(out.length, 0);
		enqueue({ type: 'ready' });
		await setImmediate();
		assert.equal(out.filter(msg => msg.type === 'state').length, 1);
		assert.equal(out.filter(msg => msg.type === 'providerStatus').length, 2, 'credentials then listing');
		assert.equal(out.filter(msg => msg.type === 'models').length, 1);
		const state = out.find(msg => msg.type === 'state')!;
		assert.equal(state.layerConfigs.user.providers.shared.base, first.base);
		assert.equal(state.layerConfigs.workspace.providers.shared.base, second.base);
		assert.ok(!('providers' in state.config) && !('providerEntries' in state));
		close();
		const calls = t.mock.method(ctx.sessions, 'active');
		ctx.emit('sessions/changed', 'another');
		ctx.emit('settings/changed');
		await setImmediate();
		assert.equal(calls.mock.callCount(), 0);
	});

	test('a slow model probe cannot block a scope change or publish after the panel closed', async t => {
		const { open, send, enqueue, close, out, listing } = await fixture(t, personal);
		await open('user');
		let finish!: () => void;
		const probe = new Promise<{ ids: string[] }>(resolve => { finish = () => resolve({ ids: ['late'] }); });
		const started = t.mock.method(listing, 'probe', () => probe);
		enqueue({ type: 'probeProviders' });
		const reply = await send({ type: 'selectScope', scope: 'workspace' });
		assert.equal(started.mock.callCount(), 1);
		assert.equal(reply.type, 'state');
		close();
		const count = out.length;
		finish();
		await setImmediate();
		assert.equal(out.length, count);
	});

	test('same-id keys are bound to the selected endpoint and scope, including Forget', async t => {
		const { open, send, host, prompts, enqueue, out } = await fixture(t, personal, project);
		const writes = t.mock.method(host, 'setSecret');
		const deletions = t.mock.method(host, 'deleteSecret');
		await open('user');
		const userKey = providerSecretKey(first.base);
		const projectKey = workspaceProviderSecretKey(host.workspace(), second.base);
		const user = { type: 'setProviderKey', scope: 'user', id: first.id, base: first.base } as const;
		const folder = { ...user, scope: 'workspace', base: second.base };
		const values = ['fixture-user-secret', 'fixture-project-secret'];
		const notes: string[] = [];
		prompts.input = options => {
			assert.equal(options.password, true);
			notes.push(options.prompt);
			return values[notes.length - 1];
		};
		assert.equal((await send(user)).type, 'ok');
		await send({ type: 'selectScope', scope: 'workspace' });
		assert.equal((await send(folder)).type, 'ok');
		assert.equal(notes.length, 2);
		assert.match(notes[0]!, /user.*shared.*personal\.invalid\/v1/);
		assert.match(notes[1]!, /workspace.*shared.*project\.invalid\/api/);
		assert.equal(writes.mock.callCount(), 2);
		assert.equal(host.secretValues.get(userKey), values[0]);
		assert.equal(host.secretValues.get(projectKey), values[1]);

		// Rejected values and both native Cancel paths must never become a deletion.
		prompts.input = () => '   ';
		assert.equal((await send(folder)).type, 'error');
		prompts.input = () => undefined;
		enqueue(folder);
		enqueue({ ...folder, type: 'forgetKey' });
		await send({ type: 'selectScope', scope: 'user' }); // drain both cancelled prompts
		assert.equal(writes.mock.callCount(), 2);
		assert.equal(deletions.mock.callCount(), 0);
		prompts.confirm = (text, options) => {
			assert.match(text, /user.*shared.*personal\.invalid\/v1/);
			assert.equal(options.modal, true);
			return 'Forget';
		};
		assert.equal((await send({ ...user, type: 'forgetKey' })).type, 'ok');
		assert.equal(deletions.mock.callCount(), 1);
		assert.equal(host.secretValues.has(userKey), false);
		assert.equal(host.secretValues.get(projectKey), values[1]);
		for (const value of values) {
			assert.equal(JSON.stringify(out).includes(value), false, 'no webview response contains a key');
		}
	});

	test('endpoint changes before and during a native prompt block stale key writes and deletions', async t => {
		const { open, send, host, prompts, file } = await fixture(t, personal, project);
		const writes = t.mock.method(host, 'setSecret');
		const deletions = t.mock.method(host, 'deleteSecret');
		const user = { type: 'setProviderKey', scope: 'user', id: first.id, base: first.base } as const;
		await open('user');
		let shown = 0;
		prompts.input = () => {
			shown++;
			writeSettings(file('user'), project);
			return 'fixture-stale-secret';
		};
		assert.equal((await send({ ...user, base: second.base })).type, 'error');
		assert.equal(shown, 0);
		assert.equal((await send(user)).type, 'error');
		assert.equal(shown, 1);
		prompts.confirm = () => {
			writeSettings(file('user'), personal);
			return 'Forget';
		};
		assert.equal((await send({ ...user, type: 'forgetKey', base: second.base })).type, 'error');
		assert.equal(writes.mock.callCount(), 0);
		assert.equal(deletions.mock.callCount(), 0);
	});

	test('closing and reopening during a native key prompt invalidates the old panel', async t => {
		const { open, close, enqueue, host, prompts } = await fixture(t, personal, project);
		const writes = t.mock.method(host, 'setSecret');
		const deletions = t.mock.method(host, 'deleteSecret');
		const entry = { scope: 'user', id: first.id, base: first.base };
		let shown = 0;
		const reopen = () => { shown++; close(); void open('user'); };
		await open('user');
		prompts.input = () => { reopen(); return 'fixture-stale-secret'; };
		enqueue({ ...entry, type: 'setProviderKey' });
		await setImmediate();
		assert.equal(shown, 1);
		assert.equal(writes.mock.callCount(), 0);
		prompts.confirm = () => { reopen(); return 'Forget'; };
		enqueue({ ...entry, type: 'forgetKey' });
		await setImmediate();
		assert.equal(shown, 2);
		assert.equal(deletions.mock.callCount(), 0);
	});

	test('an external edit of the selected provider layer invalidates both form and JSON saves', async t => {
		const { open, send, state, read, file } = await fixture(t, personal, project);
		await open('user');
		const baseJson = JSON.stringify(state().providerLayers.user);
		const entry = { ...first, model: 'new-model' };
		const external = { providers: { ...personal.providers, other: { ...first, id: 'other' } } };
		writeSettings(file('user'), external);
		assert.equal((await send({ type: 'saveProvider', scope: 'user', baseJson, entry })).type, 'error');
		assert.equal((await send({ type: 'saveProviders', scope: 'user', baseJson, json: '{}' })).type, 'error');
		assert.deepEqual(read('user'), external);
		assert.deepEqual(read('workspace'), project);
	});

	test('a damaged sibling blocks provider actions without leaking or deleting the original row', async t => {
		const broken = { base: 'https://invalid.example/v1', headers: { Authorization: 'sensitive-fixture' } };
		const invalid = { providers: { shared: first, broken } };
		const { open, send, state, read, file, host } = await fixture(t, invalid, project);
		const writes = t.mock.method(host, 'updateMany');
		await open('user');
		const baseJson = JSON.stringify(state().providerLayers.user);
		assert.equal(JSON.parse(baseJson).broken, undefined, 'the editor cannot render the damaged row');
		const row = { scope: 'user', id: first.id, base: first.base };
		const actions: SettingsGuestMessage[] = [
			{ type: 'saveProvider', scope: 'user', baseJson, entry: { ...first, model: 'changed' } },
			{ type: 'saveProviders', scope: 'user', baseJson, json: '{}' },
			{ type: 'disableProvider', ...row }, { type: 'deleteProvider', ...row },
			{ type: 'resetProvider', id: first.id, scope: 'user', expected: first },
			{ type: 'setKeySource', ...row, source: 'env' }, { type: 'editKeyEnv', ...row },
		];
		for (const action of actions) {
			const response = await send(action);
			assert.equal(response.type, 'error', action.type);
			assert.match(response.message, /open .*settings\.json.*repair/i);
			assert.doesNotMatch(response.message, /sensitive-fixture/);
		}
		assert.deepEqual(read('user').providers, invalid.providers);
		// Two spellings that normalize to the same key are also a lossy round trip.
		writeSettings(file('user'), { providers: { shared: first, SHARED: second } });
		assert.equal((await send(actions[0]!)).type, 'error');
		assert.equal(writes.mock.callCount(), 0);
		assert.deepEqual(read('workspace'), project);
	});

	test('Reset and Enable only remove the override the displayed action targeted', async t => {
		const { open, send, read, file } = await fixture(t, personal, { providers: { shared: null } });
		await open('workspace');
		const reset = { type: 'resetProvider', scope: 'workspace', id: first.id } as const;
		const changed = { ...second, model: 'switched' };
		writeSettings(file('workspace'), { providers: { shared: changed } });
		assert.equal((await send({ ...reset, expected: null })).type, 'error', 'stale Enable');
		assert.equal((await send({ ...reset, expected: second })).type, 'error', 'same endpoint, edited row');
		assert.deepEqual(read('workspace').providers, { shared: changed });
		assert.equal((await send({ ...reset, expected: changed })).type, 'ok');
		assert.deepEqual(read('workspace').providers, {});
		writeSettings(file('workspace'), { providers: { shared: null } });
		assert.equal((await send({ ...reset, expected: null })).type, 'ok');
		assert.deepEqual(read('workspace').providers, {});
		assert.deepEqual(read('user').providers, personal.providers);
	});

	test('a delayed file watcher cannot authorize stale native prompts, including inherited endpoints', async t => {
		const { open, send, host, prompts, file, read } = await fixture(t, personal, {});
		const cached = host.layers();
		host.layers = () => cached;
		const writes = t.mock.method(host, 'setSecret');
		const deletions = t.mock.method(host, 'deleteSecret');
		const action = { scope: 'workspace', id: first.id, base: first.base };
		await open('workspace');
		prompts.input = () => {
			writeSettings(file('user'), project);
			return 'fixture-key';
		};
		assert.equal((await send({ type: 'setProviderKey', ...action })).type, 'error');
		writeSettings(file('user'), personal);
		prompts.confirm = () => {
			// The cached User row still has this URL but Workspace now owns it.
			writeSettings(file('workspace'), personal);
			return 'Forget';
		};
		assert.equal((await send({ type: 'forgetKey', ...action })).type, 'error');
		assert.equal(writes.mock.callCount(), 0);
		assert.equal(deletions.mock.callCount(), 0);
		assert.deepEqual(read('workspace'), personal);
	});

	test('late same-URL edits cancel native Delete, while unrelated raw siblings survive row updates', async t => {
		const { open, send, host, prompts, file, read, state } = await fixture(t, personal);
		await open('user');
		const action = { scope: 'user', id: first.id, base: first.base };
		const edited = { ...first, model: 'new' };
		prompts.confirm = () => {
			writeSettings(file('user'), { providers: { shared: edited } });
			return 'Delete';
		};
		assert.equal((await send({ type: 'deleteProvider', ...action })).type, 'error');
		assert.deepEqual(read('user').providers, { shared: edited });
		const sibling = { base: 'https://sibling.invalid', model: 'other', headers: {} };
		writeSettings(file('user'), { providers: { shared: first, Sibling: sibling } });
		await send({ type: 'selectScope', scope: 'user' });
		const baseJson = JSON.stringify(state().providerLayers.user);
		const cached = host.layers();
		host.layers = () => cached;
		assert.equal((await send({ type: 'saveProvider', scope: 'user', entry: edited, baseJson })).type, 'ok');
		assert.deepEqual(read('user').providers, { shared: edited, Sibling: sibling });
		assert.equal((await send({ type: 'setKeySource', ...action, source: 'env' })).type, 'error', 'watcher still stale');
		cached.user = read('user');
		assert.equal((await send({ type: 'setKeySource', ...action, source: 'env' })).type, 'ok');
		assert.deepEqual(read('user').providers, { shared: { ...edited, keySource: 'env' }, Sibling: sibling });
	});

	test('a Workspace override that would copy User headers requires confirmation and rechecks both files', async t => {
		const inherited = { ...first, headers: { Authorization: 'sensitive-fixture' } };
		const { open, send, read, file, prompts } = await fixture(t, { providers: { shared: inherited } });
		await open('workspace');
		const source = { type: 'setKeySource', scope: 'workspace', id: first.id, base: first.base, source: 'env' } as const;
		const save = { type: 'saveProvider', scope: 'workspace', baseJson: '{}', entry: inherited } as const;
		const confirmations: string[] = [];
		prompts.confirm = (text, options) => {
			confirmations.push(text);
			assert.equal(options.modal, true);
			assert.doesNotMatch(JSON.stringify([text, options]), /sensitive-fixture/);
			return undefined;
		};
		assert.equal((await send(source)).type, 'error');
		assert.equal((await send(save)).type, 'error');
		assert.equal(confirmations.length, 2);
		assert.deepEqual(read('workspace'), {});
		prompts.confirm = () => {
			writeSettings(file('workspace'), project);
			return 'Create override';
		};
		assert.equal((await send(save)).type, 'error');
		assert.deepEqual(read('workspace'), project);
		writeSettings(file('workspace'), {});
		prompts.confirm = () => {
			writeSettings(file('user'), project);
			return 'Create override';
		};
		assert.equal((await send(source)).type, 'error');
		assert.deepEqual(read('workspace'), {});
		writeSettings(file('user'), { providers: { shared: inherited } });
		prompts.confirm = () => 'Create override';
		assert.equal((await send(source)).type, 'ok');
		assert.deepEqual(read('workspace').providers, { shared: { ...inherited, keySource: 'env' } });
	});

	test('a whole-layer save rejects missing or ambiguous payloads and retains Auto order', async t => {
		const both = { shared: first, another: { ...second, id: 'another' } };
		const { open, send, state, read, file } = await fixture(t, { providers: both });
		await open('user');
		const save = { type: 'saveProviders', scope: 'user', baseJson: JSON.stringify(state().providerLayers.user) } as const;
		assert.equal((await send(save)).type, 'error');
		assert.equal((await send({ ...save, json: JSON.stringify({ shared: first, SHARED: second }) })).type, 'error');
		assert.deepEqual(read('user').providers, both);
		writeSettings(file('user'), { providers: { another: both.another, shared: first } });
		assert.equal((await send({ ...save, json: '{}' })).type, 'error');
		assert.deepEqual(Object.keys(read('user').providers as object), ['another', 'shared']);
	});

	test('the selected file supplies nested edits even while the chat and Workspace override User', async t => {
		const workspace = { mode: 'sw', budget: { tools: 22 }, permissions: { deny: ['write_file'] } };
		const { open, send, read, state, ctx } = await fixture(t, {
			mode: 'ro', budget: { tools: 11 }, permissions: { allow: ['read_file'] },
		}, workspace);
		const chat = ctx.sessions.create(ctx.agent.policyFor(), 'chat');
		ctx.sessions.updateSettings(chat, { mode: 'plan' });
		await open('user');
		assert.equal(state().layerConfigs.user.mode, 'ro');
		assert.equal(state().layerConfigs.workspace.mode, 'sw');
		assert.equal(state().config.mode, 'sw');
		assert.equal(state().sessionConfig.mode, 'plan');
		assert.deepEqual(state().layerKeys.workspace.sort(), Object.keys(workspace).sort());
		await send({ type: 'saveAgent', scope: 'user', config: { mode: 'sw', budget: { turns: 8 }, ask: ['write_file'] } });
		assert.equal(read('user').mode, 'sw', 'the choice matches Workspace but updates User');
		assert.equal((read('user').budget as any).tools, 11);
		assert.deepEqual(read('user').permissions, { allow: ['read_file'], ask: ['write_file'], deny: [] });
		assert.deepEqual(read('workspace'), workspace);
		assert.equal(ctx.settings.get(chat).mode, 'plan');
		await send({ type: 'resetSetting', scope: 'workspace', key: 'permissions' });
		assert.equal(Object.hasOwn(read('workspace'), 'permissions'), false);
		assert.deepEqual(ctx.settings.get().permissions, read('user').permissions);
	});

	test('chat changes while viewing User, stale edits, a burst of own saves and per-key resets', async t => {
		const { open, send, read, state, ctx } = await fixture(t);
		const a = ctx.sessions.create(ctx.agent.policyFor(), 'a');
		const b = ctx.sessions.create(ctx.agent.policyFor(), 'b');
		ctx.sessions.setActive(a.id);
		await open('user');
		const files = [read('user'), read('workspace')];
		const stale = { sessionId: a.id, revision: state().session.revision };
		ctx.sessions.setActive(b.id);
		await waitFor('the second chat in User scope', () => state().session?.id === b.id);
		const cached = state().session.revision;
		const selection = await send({ type: 'selectScope', scope: 'session' });
		const target = { sessionId: b.id, revision: selection.session.revision };
		assert.equal((await send({ type: 'resetSession', sessionId: b.id, revision: cached })).type, 'error');
		assert.equal((await send({ type: 'resetSession', ...stale })).type, 'error');
		assert.equal((await send({ type: 'saveAgent', scope: 'session', config: { mode: 'plan' }, ...stale })).type, 'error');
		assert.equal(ctx.settings.get(b).mode, 'sw');
		const results = await Promise.all([{ mode: 'plan' }, { contextWindow: 2048 }, { reasoningEffort: 'high' }]
			.map(config => send({ type: 'saveAgent', scope: 'session', ...target, config })));
		assert.deepEqual(results.map(reply => reply.type), ['ok', 'ok', 'ok']);
		assert.equal(ctx.settings.get(b).mode, 'plan');
		assert.equal(ctx.settings.get(a).mode, 'sw');
		assert.equal((await send({ type: 'resetSetting', scope: 'session', ...target, key: 'contextWindow' })).type, 'ok');
		assert.equal(b.contextWindow, undefined);
		assert.equal(b.reasoningEffort, 'high');
		ctx.sessions.updateSettings(b, { mode: 'ro' });
		assert.equal((await send({ type: 'resetSession', ...target })).type, 'error', 'external change');
		const latest = await send({ type: 'selectScope', scope: 'session' });
		assert.deepEqual(latest.session.overrides.sort(), ['contextForm', 'mode', 'reasoningEffort']);
		ctx.sessions.setActive(a.id);
		ctx.sessions.setActive(b.id);
		assert.equal((await send({ type: 'resetSession', sessionId: b.id, revision: latest.session.revision })).type, 'error');
		const current = await send({ type: 'selectScope', scope: 'session' });
		assert.equal((await send({ type: 'resetSession', sessionId: b.id, revision: current.session.revision })).type, 'ok');
		assert.deepEqual(ctx.settings.sessionOverlay(b), {});
		assert.deepEqual([read('user'), read('workspace')], files);
	});

	test('closing and reopening discards commands still queued by the previous panel', async t => {
		const { open, close, enqueue, send, read } = await fixture(t);
		await open('user');
		enqueue({ type: 'saveAgent', scope: 'user', config: { mode: 'plan' } });
		close();
		await open('workspace');
		await send({ type: 'selectScope', scope: 'workspace' });
		assert.equal(read('user').mode, 'sw');
		assert.equal(read('workspace').mode, undefined);
	});

	test('an unavailable chat or workspace cannot be silently created or redirected', async t => {
		const { open, send, ctx, state, read, host } = await fixture(t, {}, { mode: 'aw' });
		host.trusted = () => false;
		await open('session');
		assert.equal(state().session, null);
		assert.equal(state().selectedScope, 'user');
		assert.deepEqual(state().layerKeys.workspace, []);
		assert.equal((await send({ type: 'saveAgent', scope: 'session', config: { mode: 'plan' } })).type, 'error');
		assert.equal(ctx.sessions.active(), undefined);
		assert.equal((await send({ type: 'resetSetting', scope: 'workspace', key: 'mode' })).type, 'error');
		assert.equal(read('workspace').mode, 'aw');
		host.workspace = () => '';
		assert.equal((await send({ type: 'selectScope', scope: 'workspace' })).selectedScope, 'user');
	});

	test('MCP edits preserve unrelated fields and the other file, and distinguish reload from save', async t => {
		const A = { command: 'fixture-a' };
		const B = {
			command: 'fixture-b', args: ['--test'], timeoutMs: 3000, writeTools: ['write'],
			exclude: ['private'], overrides: { read: { capability: 'ro' } }, extra: { preserve: true },
		};
		const C = { url: 'https://fixture.invalid' };
		const { open, send, read, file, state, mcp } = await fixture(t, { mcpServers: { A } }, { mcpServers: { B } });
		await open('user');
		assert.deepEqual(state().mcpLayers, { user: { A }, workspace: { B } });
		assert.deepEqual(state().mcpServers, { B });
		let reloads = 0;
		mcp.reload = async () => { reloads++; };
		const saved = await send({ type: 'saveMcp', scope: 'user', baseJson: JSON.stringify({ A }), json: JSON.stringify({ A, C }) });
		assert.equal(saved.type, 'ok');
		assert.equal(reloads, 0, 'a masked User edit does not restart Workspace processes');
		assert.deepEqual(read('user').mcpServers, { A, C });
		assert.deepEqual(read('workspace').mcpServers, { B });
		const changed = { B: { ...B, timeoutMs: 9000 } };
		mcp.status = () => [{ name: 'B', error: 'simulated start failure' }];
		const result = await send({ type: 'saveMcp', scope: 'workspace', baseJson: JSON.stringify({ B }), json: JSON.stringify(changed) });
		assert.equal(result.type, 'ok', 'file commit succeeded');
		assert.equal(result.reloadFailed, true);
		assert.equal(reloads, 1);
		assert.deepEqual(read('workspace').mcpServers, changed);
		assert.deepEqual(read('user').mcpServers, { A, C });
		writeSettings(file('workspace'), { mcpServers: { C } });
		const old = await send({ type: 'saveMcp', scope: 'workspace', baseJson: JSON.stringify(changed), json: '{}' });
		assert.equal(old.type, 'error', 'the stale JSON must not delete another edit');
		assert.equal((await send({ type: 'saveMcp', scope: 'workspace', json: 'invalid' })).type, 'error');
		assert.equal((await send({ type: 'saveAgent', scope: 'workspace', config: { mcpServers: {} } })).type, 'error');
		assert.deepEqual(read('workspace').mcpServers, { C });
		assert.equal(reloads, 1);
		mcp.reload = async () => { throw new Error('stub'); };
		assert.equal((await send({ type: 'reloadMcp' })).type, 'error');
		const reset = await send({ type: 'resetSetting', key: 'mcpServers', scope: 'workspace' });
		assert.equal(reset.type, 'ok');
		assert.equal(reset.reloadFailed, true);
		assert.equal(Object.hasOwn(read('workspace'), 'mcpServers'), false);
	});

	test('routes parse explicit local and remote prefixes against the edited layer', async t => {
		const { open, send, read } = await fixture(t, {
			providers: { remotea: { id: 'remotea', base: 'https://a.invalid', model: 'default' } },
			modelRoutes: { softRoute: 'local/offline:kept' },
		}, {
			providers: { project: { id: 'project', base: 'https://project.invalid', model: 'default' } },
			modelRoutes: { hook: 'project:default' },
		});
		await open('user');
		const routes = { hook: 'local/desktop:nested/model:2', compaction: 'remote/remotea:1', softRoute: 'local/offline:kept' };
		const result = await send({ type: 'saveRoutes', scope: 'user', routes });
		assert.equal(result.type, 'ok', result.message);
		assert.deepEqual(read('user').modelRoutes, routes);
		for (const hook of ['remote/desktop:1', 'local/remotea:1', 'project:1']) {
			assert.equal((await send({ type: 'saveRoutes', scope: 'user', routes: { hook } })).type, 'error', hook);
		}
		assert.deepEqual(read('user').modelRoutes, routes);
		await send({ type: 'saveRoutes', scope: 'user', routes: { compaction: '' } });
		assert.deepEqual(read('user').modelRoutes, { hook: routes.hook, softRoute: routes.softRoute });
		assert.deepEqual(read('workspace').modelRoutes, { hook: 'project:default' });
	});

	test('prompts, tools and subagents edit User while preserving unregistered entries', async t => {
		const workspace = {
			prompts: [{ id: 'comonad', prefix: 'workspace' }],
			toolPrompts: [{ name: 'project-only', enabled: true }, { name: 'read_file', enabled: false }],
			subagents: { project: { files: true, test: false } },
		};
		const { open, send, read } = await fixture(t, {
			prompts: [{ id: 'comonad', prefix: 'user' }],
			toolPrompts: [{ name: 'unloaded', enabled: false }, { name: 'read_file', enabled: true }],
			subagents: { previous: { files: false, test: true } },
		}, workspace);
		await open('user');
		const layout = await send({ type: 'prompts', scope: 'user' });
		assert.equal(layout.scope, 'user');
		assert.equal(layout.prompts.comonad[0].prefix, 'user');
		assert.equal(layout.prompts.tools[0].enabled, true);
		const project = await send({ type: 'prompts', scope: 'workspace' });
		assert.equal(project.prompts.comonad[0].prefix, 'workspace');
		assert.equal(project.prompts.tools[0].enabled, false);
		const edited = await send({ type: 'savePrompts', scope: 'user', prompts: [{ id: 'comonad', prefix: 'edited' }] });
		assert.equal(edited.prompts.comonad[0].prefix, 'edited');
		await send({ type: 'saveTools', scope: 'user', toolPrompts: [{ name: 'read_file', enabled: false }] });
		assert.deepEqual(read('user').toolPrompts, [{ name: 'unloaded', enabled: false }, { name: 'read_file', enabled: false }]);
		await send({ type: 'saveSubagents', scope: 'user', subagents: { custom: { files: true, test: true } } });
		assert.deepEqual(read('user').subagents, { previous: { files: false, test: true }, custom: { files: true, test: true } });
		assert.deepEqual(read('workspace'), workspace);
	});
});
