// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert');
const { after, test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { LocalKeys, LocalModelHost, LocalModelSettings, RpcServer } = require('../dist/index.js');

const root = mkdtempSync(join(tmpdir(), 'comonad-local-'));
after(() => rmSync(root, { recursive: true, force: true }));

async function connect(host) {
	const server = new RpcServer({ host, localVersion: 'test' });
	const call = async (method, params) => {
		const response = await server.handle(rpc(method, 'c1', params));
		assert.equal(response.ok, true, JSON.stringify(response.error));
		return response.result;
	};
	await call('bridge.hello', { clientVersion: 'test' });
	return { server, call };
}

function secrets() {
	const values = new Map();
	return {
		values,
		get: async (key) => values.get(key),
		store: async (key, value) => values.set(key, value),
		delete: async (key) => values.delete(key),
	};
}

test('local provider settings survive a round trip', async () => {
	const path = join(mkdtempSync(join(root, 'case-')), 'settings.json');
	const settings = new LocalModelSettings(path);
	await settings.load();
	await settings.save({
		custom: { id: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	assert.equal(settings.entries().length, 1);
	assert.equal(settings.entries()[0].base, 'http://127.0.0.1:3425/v1');
});

test('overlapping provider edits preserve unrelated rows and refuse a damaged document', async () => {
	const dir = join(mkdtempSync(join(root, 'case-')), '.comonad-local');
	const path = join(dir, 'settings.json');
	const settings = new LocalModelSettings(path);
	const provider = id => ({ id, provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: id });
	await Promise.all([settings.saveOne(provider('one')), settings.saveOne(provider('two')), settings.load()]);
	assert.deepEqual(settings.entries().map(p => p.id), ['one', 'two']);
	if (process.platform !== 'win32') {
		assert.equal((await stat(dir)).mode & 0o777, 0o700);
		assert.equal((await stat(path)).mode & 0o777, 0o600);
	}
	const edited = { other: 'keep', providers: { ' ONE ': provider('one'), manual: { ...provider('manual'), custom: true } } };
	await writeFile(path, JSON.stringify(edited));
	await settings.delete('one');
	assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { other: 'keep', providers: { manual: edited.providers.manual } });
	await writeFile(path, '{invalid-private');
	await assert.rejects(settings.saveOne(provider('three')), /^Error: Invalid local model settings\./);
	assert.equal(await readFile(path, 'utf8'), '{invalid-private');
	await writeFile(path, '{}');
	await settings.saveOne(provider('repaired'));
	assert.equal(settings.entries()[0].id, 'repaired');
	assert.deepEqual(await readdir(dir), ['settings.json']);
});

test('provider validation rejects bad URLs and keeps advanced fields', async () => {
	const path = join(mkdtempSync(join(root, 'case-')), 'settings.json');
	const settings = new LocalModelSettings(path);
	await settings.load();
	const bad = settings.validate({ id: 'Bad Id', base: 'file:///tmp/x' });
	assert.ok(bad.errors.length >= 2);
	const good = settings.validate({
		id: 'custom',
		provider: 'custom',
		base: 'http://127.0.0.1:3425/v1',
		model: 'qwen3',
		wire: 'chat-completions',
		keyEnv: ['CUSTOM_KEY'],
		headers: { 'x-test': 'yes' },
		options: { reasoningEffort: 'high' },
		fallback: ['local/deepseek'],
		modelRules: { prefix: 'qwen' },
	});
	assert.deepEqual(good.errors, []);
	assert.equal(good.entry.fallback[0], 'deepseek');
	assert.equal(good.entry.headers['x-test'], 'yes');
	await settings.saveOne(good.entry);
	assert.equal(settings.provider('custom').options.reasoningEffort, 'high');
	await settings.delete('custom');
	assert.equal(settings.provider('custom'), undefined);
});

test('local keys keep secrets out of status results', async () => {
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-secret',
	);
	const status = await keys.status('http://127.0.0.1:3425/v1', [], 'keychain');
	assert.equal(status.stored, true);
	assert.equal('key' in status, false);
});

test('local model host catalogs and streams a configured provider', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	await settings.load();
	await settings.save({
		custom: { id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-local',
	);
	const transport = {
		async send(request) {
			if (request.url.endsWith('/models')) {
				return {
					status: 200,
					headers: {},
					text: async () => '{"data":[{"id":"qwen3"}]}',
					json: async () => ({ data: [{ id: 'qwen3' }] }),
					sse: async function* () {},
				};
			}
			return {
				status: 200,
				headers: {},
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {
					yield { data: '{"id":"x","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}' };
					yield { data: '[DONE]' };
				},
			};
		},
	};
	const host = new LocalModelHost(settings, keys, transport);
	const catalog = await host.catalog({ refresh: true });
	const qwen = catalog.choices.find((choice) => choice.id === 'custom:qwen3');
	assert.ok(qwen);
	assert.equal(qwen.default, true, 'the configured model is marked as the default');
	const probe = await host.probeEntry({ id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' });
	assert.deepEqual(probe.ids, ['qwen3']);
	const key = await host.keyStatusFor('http://127.0.0.1:3425/v1', 'custom');
	assert.equal(key.source, 'stored');
	const { server, call } = await connect(host);
	const stream = await call('model.start', {
		model: 'custom:qwen3',
		messages: [{ role: 'user', content: 'hello' }],
		tools: [],
		context: { conversationId: 'c1', turnId: 'c1:0', requestId: 'r1' },
	});
	let done = false;
	let text = '';
	for (let i = 0; i < 20 && !done; i += 1) {
		const batch = await call('model.next', { streamId: stream.streamId, waitMs: 200 });
		for (const event of batch.events) {
			if (event.type === 'text') {
				text += event.text;
			}
		}
		done = batch.done;
	}
	assert.equal(done, true);
	assert.equal(text, 'hi');
	server.dispose();
});

test('provider form puts save, reload and delete in the sticky editor header', () => {
	const html = require('node:fs').readFileSync(join(__dirname, '..', 'resources', 'model-settings.html'), 'utf8');
	const header = html.slice(html.indexOf('class="editor-head"'), html.indexOf('id="form-errors"'));
	assert.match(header, /id="save"/);
	assert.match(header, /id="reload"/);
	assert.match(header, /id="delete"/);
	assert.ok(!html.includes('class="actions"'), 'the old bottom action row is gone');
	assert.match(html, /id="empty-add"/);
	assert.match(html, /Default model/);
	assert.match(html, /id="model-combo"/);
	assert.match(html, /id="model-menu"/);
	assert.ok(!html.includes('datalist'), 'the native datalist is gone');
	assert.ok(!html.includes('id="model-pick"'), 'the duplicate model select is gone');
});

test('rpc handshake advertises protocol v3 and refuses unconfigured catalogs', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	await settings.load();
	const keys = new LocalKeys(secrets(), () => undefined);
	const host = new LocalModelHost(settings, keys);
	const server = new RpcServer({ host, localVersion: '0.1.0' });
	const hello = await server.handle({
		protocol: 3,
		connectionId: 'c1',
		requestId: 'r1',
		method: 'bridge.hello',
		params: { clientVersion: 'test' },
	});
	assert.equal(hello.ok, true);
	assert.equal(hello.result.protocol, 3);
	assert.ok(hello.result.capabilities.includes('model.v1'));
	const catalog = await server.handle({
		protocol: 3,
		connectionId: 'c1',
		requestId: 'r2',
		method: 'model.catalog',
	});
	assert.equal(catalog.ok, false);
	assert.equal(catalog.error.code, 'invalid_request');
	server.dispose();
});

function rpc(method, connectionId, params = {}) {
	return {
		protocol: 3,
		connectionId,
		requestId: 'r-' + Math.random().toString(36).slice(2),
		method,
		params,
	};
}

test('a lease survives an in-flight request and is re-helloable after it expires', async () => {
	let release;
	const host = {
		catalog: () => new Promise((resolve) => {
			release = () => resolve({ choices: [], setup: [], profiles: {} });
		}),
	};
	const server = new RpcServer({ host, localVersion: 'test', connectionTtlMs: 10 });
	const hello = await server.handle(rpc('bridge.hello', 'c1', { clientVersion: 'test' }));
	assert.equal(hello.ok, true);
	const pending = server.handle(rpc('model.catalog', 'c1'));
	await new Promise((resolve) => setTimeout(resolve, 30));
	// The wall clock is past the TTL, but a request is still running: the lease must stay.
	release();
	const catalog = await pending;
	assert.equal(catalog.ok, true);
	assert.equal((await server.handle(rpc('bridge.ping', 'c1'))).ok, true);
	// Idle now: the next sweep retires the lease, and the same id is accepted again by hello.
	await new Promise((resolve) => setTimeout(resolve, 30));
	const closed = await server.handle(rpc('bridge.ping', 'c1'));
	assert.equal(closed.ok, false);
	assert.equal(closed.error.code, 'connection_closed');
	assert.equal((await server.handle(rpc('bridge.hello', 'c1', { clientVersion: 'test' }))).ok, true);
	assert.equal((await server.handle(rpc('bridge.ping', 'c1'))).ok, true);
	server.dispose();
});

test('chunked uploads stay bound to the connection that opened them', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	await settings.load();
	const keys = new LocalKeys(secrets(), () => undefined);
	const host = new LocalModelHost(settings, keys);
	const server = new RpcServer({ host, localVersion: 'test' });
	assert.equal((await server.handle(rpc('bridge.hello', 'c1', { clientVersion: 'test' }))).ok, true);
	assert.equal((await server.handle(rpc('bridge.hello', 'c2', { clientVersion: 'test' }))).ok, true);
	const opened = await server.handle(rpc('model.open', 'c1'));
	assert.equal(opened.ok, true);
	const stolen = await server.handle(rpc('model.chunk', 'c2', { bufferId: opened.result.bufferId, index: 0, data: '{}' }));
	assert.equal(stolen.ok, false);
	server.dispose();
});

test('the local host refuses a ninth concurrent stream', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	await settings.load();
	await settings.save({
		custom: { id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-local',
	);
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const transport = {
		async send(request) {
			if (request.url.endsWith('/models')) {
				return {
					status: 200,
					headers: {},
					text: async () => '{"data":[{"id":"qwen3"}]}',
					json: async () => ({ data: [{ id: 'qwen3' }] }),
					sse: async function* () {},
				};
			}
			await held;
			return {
				status: 200,
				headers: {},
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {
					yield { data: '[DONE]' };
				},
			};
		},
	};
	const host = new LocalModelHost(settings, keys, transport);
	const { server, call } = await connect(host);
	const start = () =>
		call('model.start', {
			model: 'custom:qwen3',
			messages: [{ role: 'user', content: 'hello' }],
			tools: [],
			context: { conversationId: 'c1', turnId: 'c1:0', requestId: 'r1' },
		});
	for (let i = 0; i < 8; i += 1) {
		await start();
	}
	await assert.rejects(start, /request_limit/);
	release();
	server.dispose();
});

test('cancelling a complete aborts the in-flight local request', { timeout: 3_000 }, async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	await settings.load();
	await settings.save({
		custom: { id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-local',
	);
	let seen;
	let ready;
	const started = new Promise((resolve) => { ready = resolve; });
	const transport = {
		async send(request) {
			if (request.url.endsWith('/models')) {
				return {
					status: 200,
					headers: {},
					text: async () => '{"data":[{"id":"qwen3"}]}',
					json: async () => ({ data: [{ id: 'qwen3' }] }),
					sse: async function* () {},
				};
			}
			seen = request.signal;
			ready();
			await new Promise((resolve, reject) => {
				request.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
			});
			return {
				status: 200,
				headers: {},
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {},
			};
		},
	};
	const host = new LocalModelHost(settings, keys, transport);
	const { server, call } = await connect(host);
	const pending = server.handle(rpc('model.complete', 'c1', {
		model: 'custom:qwen3',
		system: 'sys',
		prompt: 'hello',
		requestId: 'complete-1',
		context: { conversationId: 'c1', turnId: 'c1:0', requestId: 'complete-1' },
	}));
	await started;
	await call('model.cancel', { streamId: 'complete-1' });
	assert.equal((await pending).error.code, 'aborted');
	assert.equal(seen?.aborted, true);
	server.dispose();
});

test('settings revision tells a real change from our own write', async () => {
	const path = join(mkdtempSync(join(root, 'case-')), 'settings.json');
	const settings = new LocalModelSettings(path);
	assert.equal(await settings.load(), true, 'the first read establishes the hash');
	assert.equal(await settings.load(), false, 'a re-read of the same file is not a change');
	await settings.saveOne({
		id: 'custom',
		provider: 'custom',
		base: 'http://127.0.0.1:3425/v1',
		model: 'qwen3',
	});
	const revision = settings.revision();
	assert.equal(await settings.load(), false, 'the write already moved the hash; the watcher must not notify again');
	const external = JSON.parse(await readFile(path, 'utf8'));
	external.providers.custom.model = 'qwen4';
	await writeFile(path, JSON.stringify(external), 'utf8');
	assert.equal(await settings.load(), true, 'an external edit is a change');
	assert.notEqual(settings.revision(), revision);
	await settings.delete('custom');
	assert.equal(await settings.load(), false);
	assert.equal(settings.entries().length, 0);
});

test('the shared runtime resolves VS Code keys once, using only the injected environment', async () => {
	const base = 'http://127.0.0.1:3425/v1';
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	await settings.load();
	const keys = new LocalKeys(secrets(), (name) => name === 'LOCAL_TEST_KEY' ? 'from-env' : undefined);
	await keys.promptStore(
		{ base, providerId: 'custom', label: 'custom', keyEnv: ['LOCAL_TEST_KEY'], preferred: 'keychain' },
		async () => 'from-secret-storage',
	);
	const auth = [];
	const host = new LocalModelHost(settings, keys, {
		async send(request) {
			auth.push(request.headers.authorization);
			return {
				status: 200,
				headers: {},
				json: async () => ({ data: [{ id: 'example' }] }),
				text: async () => '{"data":[{"id":"example"}]}',
				sse: async function* () {},
			};
		},
	});
	const { server, call } = await connect(host);
	try {
		for (const [source, expected] of [[undefined, 'from-secret-storage'], ['env', 'from-env'], ['keychain', 'from-secret-storage']]) {
			await settings.save({
				custom: { id: 'custom', provider: 'custom', base, model: 'example', keyEnv: ['LOCAL_TEST_KEY'], keySource: source },
			});
			const catalog = await call('model.catalog', { refresh: true });
			assert.ok(catalog.choices.length > 0);
			assert.doesNotMatch(JSON.stringify(catalog), /from-env|from-secret-storage/);
			assert.equal(auth.at(-1), 'Bearer ' + expected);
		}
	} finally {
		server.dispose();
	}
});

test('empty or canceled native inputs keep keys, and status follows ordered environment names', async () => {
	const storage = secrets();
	const writes = [];
	const keys = new LocalKeys({
		get: storage.get,
		store: (name, value) => { writes.push('store'); return storage.store(name, value); },
		delete: name => { writes.push('delete'); return storage.delete(name); },
	}, name => name === 'SECOND_KEY' || name === 'KIMI_API_KEY' ? 'mock-environment-value' : undefined);
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	const base = 'https://example.invalid/v1';
	const input = { base, providerId: 'one', label: 'one', keyEnv: [], preferred: 'keychain' };
	await keys.promptStore(input, async () => 'mock-stored-value');
	for (const answer of [undefined, '', '\t  ']) {
		const status = await keys.promptStore(input, async () => answer);
		assert.equal(status.source, 'stored');
	}
	assert.deepEqual(writes, ['store']);
	const validated = settings.validate({ id: 'one', provider: 'custom', base, keySource: 'env', keyEnv: 'FIRST_KEY, SECOND_KEY' });
	assert.deepEqual(validated.entry.keyEnv, ['FIRST_KEY', 'SECOND_KEY']);
	await settings.saveOne(validated.entry);
	await settings.saveOne({ id: 'two', provider: 'kimi', base, keySource: 'env' });
	await settings.load();
	const host = new LocalModelHost(settings, keys);
	assert.deepEqual(settings.provider('one').keyEnv, ['FIRST_KEY', 'SECOND_KEY']);
	const status = await host.keyStatusFor(base, 'one');
	assert.equal(status.source, 'env');
	assert.equal(status.envName, 'SECOND_KEY');
	assert.equal((await host.keyStatusFor(base, 'two')).envName, 'KIMI_API_KEY');
	assert.doesNotMatch(JSON.stringify(status), /mock-/);
	await host.forgetKey(base, 'one');
	assert.deepEqual(writes, ['store', 'delete']);
});

test('the opened row is checked on save and delete, including edits made outside the panel', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	const entry = { id: 'custom', base: 'https://example.invalid', timeouts: { idleMs: 12000 } };
	const handWritten = { ...entry, futureField: { preserve: true } };
	await writeFile(settings.path, JSON.stringify({ providers: { custom: handWritten } }));
	await settings.load();
	const opened = settings.provider('custom');
	await settings.saveOne({ ...opened, model: 'changed' }, opened);
	const actual = JSON.parse(await readFile(settings.path, 'utf8')).providers.custom;
	assert.deepStrictEqual(actual, { ...handWritten, model: 'changed' });
	await assert.rejects(settings.saveOne(entry, opened), /changed on disk/);
	await assert.rejects(settings.delete('custom', opened), /changed on disk/);
	await assert.rejects(settings.saveOne(entry, null), /changed on disk/);
	assert.equal(settings.provider('custom').model, 'changed');
	assert.equal(settings.provider('constructor'), undefined);
	assert.equal(settings.validate({ ...entry, headers: { before: 'ok', after: 0 } }).entry, undefined);
	assert.equal(settings.validate({ ...entry, keyEnv: 'KEY=private' }).entry, undefined);
});

test('explicit model lists isolate endpoints, discard reflected credentials and hide raw transport failures', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(root, 'case-')), 'settings.json'));
	const keys = new LocalKeys(secrets(), () => 'mock-environment-value');
	const urls = [];
	const host = new LocalModelHost(settings, keys, {
		async send(request) {
			urls.push(request.url);
			if (request.url.includes('/broken')) {
				throw new Error('mock-private-response');
			}
			const ids = [request.url.includes('/one') ? 'one' : 'two', 'mock-environment-value', 'mock-header-value'];
			const payload = { data: ids.map(id => ({ id })) };
			return { status: 200, headers: {}, json: async () => payload, text: async () => JSON.stringify(payload) };
		},
	});
	const probe = path => host.listForSettings({
		id: 'custom', base: 'https://example.invalid/' + path, keyEnv: ['TEST_KEY'],
		headers: { 'x-api-key': 'mock-header-value' },
	});
	assert.deepEqual((await probe('one')).models, ['one']);
	assert.deepEqual((await probe('two')).models, ['two']);
	assert.equal(urls.length, 2);
	assert.deepStrictEqual(await probe('broken'), { models: [], failed: true });
});
