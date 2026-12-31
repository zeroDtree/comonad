// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ModelError } = require('@comonad/model');
const { PROTOCOL_LIMITS: limits } = require('@comonad/protocol');
const { RpcServer } = require('../dist/index.js');

const hello = { clientVersion: 'test' };
const context = { conversationId: 'chat', turnId: 'turn', requestId: 'model' };
const start = { context, model: 'provider:example', messages: [{ role: 'user', content: 'hi' }], tools: [] };
const complete = { context, requestId: 'model', model: 'provider:example', system: '', prompt: 'hi' };
const success = { message: { role: 'assistant', content: 'OK' }, toolCalls: [], finish: 'stop', attempts: [] };

function serverFor(t, host, options = {}) {
	const server = new RpcServer({ host, localVersion: 'test', ...options });
	t.after(() => server.dispose());
	return server;
}

function client(channel, connectionId) {
	let seq = 0;
	return (method, params, requestId = 'request-' + seq++) =>
		channel.handle({ protocol: 3, connectionId, requestId, method, params });
}

async function ok(pending) {
	const response = await pending;
	assert.equal(response.ok, true, JSON.stringify(response.error));
	return response.result;
}

async function failure(pending, code) {
	const response = await pending;
	assert.equal(response.ok, false);
	assert.equal(response.error.code, code, response.error.message);
	return response;
}

async function connect(server, connectionId) {
	const channel = server.bind();
	const rpc = client(channel, connectionId);
	await ok(rpc('bridge.hello', hello));
	return { channel, rpc };
}

function held({ ctx: { signal } }) {
	return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('an authenticated socket owns one connection and cannot steal, close or poll another one', async (t) => {
	let signal;
	const server = serverFor(t, { chat(call) { signal = call.ctx.signal; return held(call); } });
	const a = await connect(server, 'a');
	const b = await connect(server, 'b');
	const stream = await ok(a.rpc('model.start', start));
	for (const channel of [b.channel, server.bind(), server]) {
		const pretend = client(channel, 'a');
		await failure(pretend('bridge.hello', hello), 'connection_closed');
		await failure(pretend('bridge.close'), 'connection_closed');
		await failure(pretend('model.next', stream), 'connection_closed');
		await failure(pretend('model.cancel', stream), 'connection_closed');
	}
	await failure(b.rpc('model.next', stream), 'invalid_request');
	await failure(b.rpc('model.cancel', stream), 'invalid_request');
	await failure(client(a.channel, 'alias')('bridge.hello', hello), 'connection_closed');
	await ok(a.rpc('bridge.hello', hello));
	assert.equal(signal.aborted, false);
	const poll = a.rpc('model.next', stream);
	await failure(a.rpc('model.next', stream), 'invalid_request');
	await ok(a.rpc('model.cancel', stream));
	await failure(poll, 'aborted');
	await failure(a.rpc('model.next', stream), 'aborted');
	await failure(b.rpc('model.next', stream), 'invalid_request');
	assert.equal(signal.aborted, true);
});

test('a dropped socket aborts polls, completions and catalog work and frees all buffers', async (t) => {
	const signals = [];
	const hold = (call) => { signals.push(call.ctx.signal); return held(call); };
	const server = serverFor(t, { chat: hold, complete: hold, catalog: ({ signal }) => hold({ ctx: { signal } }) });
	const { channel, rpc } = await connect(server, 'a');
	const stream = await ok(rpc('model.start', start));
	const upload = await ok(rpc('model.open'));
	const pending = [rpc('model.next', stream), rpc('model.complete', complete), rpc('model.catalog')];
	channel.dispose();
	channel.dispose();
	for (const call of pending) {
		await failure(call, 'aborted');
	}
	assert.equal(signals.length, 3);
	assert.ok(signals.every((signal) => signal.aborted));
	await failure(rpc('bridge.hello', hello), 'connection_closed');
	const reopened = await connect(server, 'a');
	await failure(reopened.rpc('model.chunk', { ...upload, index: 0, data: 'x' }), 'invalid_request');
	await failure(reopened.rpc('model.next', stream), 'invalid_request');
	const again = reopened.rpc('model.complete', complete);
	server.dispose();
	await failure(again, 'aborted');
	await failure(reopened.rpc('bridge.ping'), 'connection_closed');
	await failure(client(server.bind(), 'fresh')('bridge.hello', hello), 'connection_closed');
});

test('untrusted client completion IDs cannot cancel another client or overwrite live requests', async (t) => {
	const signals = [];
	const server = serverFor(t, { complete(call) { signals.push(call.ctx.signal); return held(call); } });
	const a = await connect(server, 'a');
	const b = await connect(server, 'b');
	const id = { streamId: complete.requestId };
	const first = a.rpc('model.complete', complete);
	await failure(a.rpc('model.complete', complete), 'invalid_request');
	await failure(b.rpc('model.cancel', id), 'invalid_request');
	const second = b.rpc('model.complete', complete);
	await ok(b.rpc('model.cancel', id));
	await failure(second, 'aborted');
	assert.deepEqual(signals.map((s) => s.aborted), [false, true]);
	await ok(a.rpc('bridge.close'));
	await failure(first, 'aborted');
	assert.equal(signals[0].aborted, true);
});

test('quiet completion usage includes every attempt and lost responses cannot replay an envelope', async (t) => {
	let calls = 0;
	const usage = [{ input: 5, output: 0 }, { input: 7, output: 2 }];
	const server = serverFor(t, {
		async completeQuiet(call) {
			calls++;
			assert.equal(call.maxTokens, 8);
			assert.equal(call.thinkingMaxTokens, 50);
			usage.forEach(call.onUsage);
			return 'OK';
		},
	});
	const { rpc } = await connect(server, 'a');
	const params = { ...complete, maxTokens: 8, thinkingMaxTokens: 50 };
	const submit = () => rpc('model.completeQuiet', params, 'same-envelope');
	assert.deepEqual(await ok(submit()), { text: 'OK', usage });
	await ok(rpc('bridge.hello', hello));
	await failure(submit(), 'invalid_request');
	assert.equal(calls, 1);
});

test('timeouts abort the host signal and prevent redispatch even when the provider ignores cancellation', async (t) => {
	const signals = [];
	const server = serverFor(t, {
		complete(call) {
			signals.push(call.ctx.signal);
			return new Promise(() => {});
		},
	});
	const { rpc } = await connect(server, 'a');
	const submit = () => rpc('model.complete', { ...complete, timeoutMs: 5 }, 'lost');
	const guard = setTimeout(() => assert.fail('call did not time out'), 2_000);
	t.after(() => clearTimeout(guard));
	await failure(submit(), 'timeout');
	await failure(submit(), 'invalid_request');
	assert.equal(signals.length, 1);
	assert.equal(signals[0].aborted, true);
});

test('out-of-order UTF-8 upload chunks are single-use, validated and private', async (t) => {
	const received = [];
	const server = serverFor(t, { async chat(call) { received.push(call.messages); return success; } });
	const a = await connect(server, 'a');
	const b = await connect(server, 'b');
	const open = () => ok(a.rpc('model.open'));
	const chunk = (upload, index, data) => a.rpc('model.chunk', { ...upload, index, data });
	const send = (upload) => a.rpc('model.start', { ...start, messages: [], ...upload });
	const messages = [{ role: 'user', content: '消息 🙂' }];
	const payload = JSON.stringify({ ...start, messages });
	const upload = await open();
	const split = payload.indexOf('🙂');
	await ok(chunk(upload, 1, payload.slice(split)));
	await failure(chunk(upload, 1, 'again'), 'invalid_request');
	await failure(b.rpc('model.chunk', { ...upload, index: 0, data: '{}' }), 'invalid_request');
	await failure(b.rpc('model.start', { ...start, messages: [], ...upload }), 'invalid_request');
	await ok(chunk(upload, 0, payload.slice(0, split)));
	const stream = await ok(send(upload));
	assert.equal((await ok(a.rpc('model.next', stream))).done, true);
	await failure(send(upload), 'invalid_request');

	const missing = await open();
	await ok(chunk(missing, 1, payload));
	await failure(send(missing), 'invalid_request');
	for (const raw of ['{', '{}', JSON.stringify({ ...start, model: 'different' }),
		JSON.stringify({ ...start, headers: { Authorization: 'x' } }), JSON.stringify({ ...start, context: { ...context, requestId: 'other' } })]) {
		const invalid = await open();
		await ok(chunk(invalid, 0, raw));
		await failure(send(invalid), 'invalid_request');
	}
	assert.deepEqual(received, [messages]);
});

test('upload count, per-chunk, aggregate upload and inline body limits apply before inference', async (t) => {
	let calls = 0;
	const server = serverFor(t, { async chat() { calls++; return success; } });
	const { rpc } = await connect(server, 'a');
	const open = () => rpc('model.open');
	const upload = await ok(open());
	for (let n = 1; n < limits.maxOpenBuffers; n++) {
		await ok(open());
	}
	await failure(open(), 'request_limit');
	const chunk = (index, data) => rpc('model.chunk', { ...upload, index, data });
	await failure(chunk(0, '中'.repeat(Math.ceil(limits.maxChunkBytes / 3))), 'request_limit');
	const data = 'x'.repeat(limits.maxChunkBytes);
	const count = limits.maxBodyBytes / limits.maxChunkBytes;
	for (let i = 0; i < count; i++) {
		await ok(chunk(i, data));
	}
	await failure(chunk(count, 'x'), 'request_limit');
	await failure(rpc('model.start', { ...start, messages: [{ role: 'user', content: data.repeat(count) }] }), 'request_limit');
	assert.equal(calls, 0);
});

test('global and per-connection quotas are released by cancellation and socket close', async (t) => {
	const server = serverFor(t, { chat: held });
	const connections = [];
	for (let n = 0; n < limits.maxConnections; n++) {
		connections.push(await connect(server, 'client-' + n));
	}
	const first = connections[0];
	await failure(client(server.bind(), 'excess')('bridge.hello', hello), 'request_limit');
	for (let n = 0; n < limits.maxActiveModels; n++) {
		const connection = connections[Math.floor(n / limits.maxConcurrentStreams)];
		await ok(connection.rpc('model.start', start));
	}
	await failure(first.rpc('model.start', start), 'request_limit');
	const free = connections.at(-1);
	await failure(free.rpc('model.start', start), 'request_limit');
	first.channel.dispose();
	const stream = await ok(free.rpc('model.start', start));
	await ok(free.rpc('model.cancel', stream));
	await connect(server, 'new');
});

test('a long poll is woken once, bounded batches preserve Unicode, and cancellation frees a waiter', async (t) => {
	let emit;
	let finish;
	const server = serverFor(t, { chat(call) {
		emit = call.onEvent;
		return new Promise((resolve) => { finish = () => resolve(success); });
	} });
	const { rpc } = await connect(server, 'a');
	const stream = await ok(rpc('model.start', start));
	const poll = () => ok(rpc('model.next', { ...stream, maxEvents: 2 }));
	assert.deepEqual(await ok(rpc('model.next', { ...stream, waitMs: 0 })), { done: false, events: [] });
	const first = poll();
	const text = 'x' + '😀中'.repeat(25_000);
	emit({ type: 'text', text });
	finish();
	let batch = await first;
	let reply = '';
	for (;;) {
		assert.ok(batch.events.length <= 2);
		assert.ok(Buffer.byteLength(JSON.stringify(batch.events)) <= limits.maxBatchBytes);
		for (const event of batch.events) {
			assert.equal(event.text.isWellFormed(), true);
			reply += event.text;
		}
		if (batch.done) {
			break;
		}
		batch = await poll();
	}
	assert.equal(reply, text);
	assert.deepEqual(batch.result, success);
	await failure(rpc('model.next', stream), 'invalid_request');
});

test('oversized events, slow consumers and failed streams release their slots', async (t) => {
	const signals = [];
	let push;
	const server = serverFor(t, {
		async chat(call) {
			signals.push(call.ctx.signal);
			push(call.onEvent);
			return success;
		},
	});
	const { rpc } = await connect(server, 'a');
	for (push of [
		(emit) => emit({ type: 'text', text: 'x'.repeat(limits.maxEventBytes + 1) }),
		(emit) => {
			for (let i = 0; i <= limits.maxQueueEvents; i++) {
				emit({ type: 'text', text: 'x' });
			}
		},
		(emit) => {
			const text = 'x'.repeat(60_000);
			for (let i = 0; i <= limits.maxQueueBytes / 60_000; i++) {
				emit({ type: 'text', text });
			}
		},
	]) {
		const stream = await ok(rpc('model.start', start));
		await failure(rpc('model.next', stream), 'stream_limit_exceeded');
		await failure(rpc('model.next', stream), 'invalid_request');
	}
	assert.ok(signals.every((s) => s.aborted));
});

test('an abandoned stream and upload expire even when the connection continues to ping', async (t) => {
	let now = 0;
	t.mock.method(Date, 'now', () => now);
	let signal;
	const server = serverFor(t, { chat(call) { signal = call.ctx.signal; return held(call); } }, { connectionTtlMs: 1_000 });
	const { rpc } = await connect(server, 'a');
	const stream = await ok(rpc('model.start', start));
	const upload = await ok(rpc('model.open'));
	now = 900;
	await ok(rpc('bridge.ping'));
	now = 1100;
	await connect(server, 'b');
	assert.equal(signal.aborted, true);
	await failure(rpc('model.next', stream), 'invalid_request');
	await failure(rpc('model.chunk', { ...upload, index: 0, data: 'x' }), 'invalid_request');
	await ok(rpc('bridge.ping'));
	now = 3000;
	await failure(rpc('bridge.ping'), 'connection_closed');
	await ok(rpc('bridge.hello', hello));
});

test('malformed requests, logs and provider errors never expose sensitive data', async (t) => {
	const logs = [];
	const secret = 'private-probe-credential';
	const server = serverFor(t, {
		async chat() { throw new Error('transport: ' + secret); },
		async complete() { throw new ModelError('auth', secret, { detail: secret }); },
	}, { log: (line) => logs.push(line) });
	const { channel, rpc } = await connect(server, secret);
	const bad = { protocol: 2, method: 'bridge.hello', requestId: 'old', connectionId: 'old' };
	await failure(channel.handle(bad), 'protocol_mismatch');
	await failure(channel.handle({ ...bad, protocol: 3, method: 'http.start' }), 'method_not_found');
	await failure(channel.handle(null), 'invalid_request');
	const stream = await ok(rpc('model.start', start));
	const responses = [
		await failure(rpc('model.next', stream), 'internal'),
		await failure(rpc('model.complete', complete), 'missing_key'),
		await failure(rpc('model.start', { ...start, headers: { auth: secret } }), 'invalid_request'),
	];
	assert.ok(!JSON.stringify({ responses, logs }).includes(secret));
});

test('an expired lease can be reopened on another socket before the next timer tick', async (t) => {
	let now = 0;
	t.mock.method(Date, 'now', () => now);
	const server = serverFor(t, { chat: held }, { connectionTtlMs: 1_000 });
	const old = await connect(server, 'a');
	const stream = await ok(old.rpc('model.start', start));
	now = 1100;
	const current = await connect(server, 'a');
	await failure(current.rpc('model.next', stream), 'invalid_request');
	await failure(old.rpc('bridge.ping'), 'connection_closed');
	old.channel.dispose();
	await ok(current.rpc('bridge.ping'));
});

test('batch byte limits also cover JSON framing at the exact boundary', async (t) => {
	const first = { type: 'text', text: '' };
	const size = Buffer.byteLength(JSON.stringify(first));
	const text = 'x'.repeat(limits.maxBatchBytes - size);
	const server = serverFor(t, { async chat({ onEvent }) {
		onEvent({ type: 'text', text });
		return success;
	} });
	const { rpc } = await connect(server, 'a');
	const stream = await ok(rpc('model.start', start));
	let actual = '';
	for (;;) {
		const batch = await ok(rpc('model.next', stream));
		assert.ok(Buffer.byteLength(JSON.stringify(batch.events)) <= limits.maxBatchBytes);
		actual += batch.events.map((event) => event.text).join('');
		if (batch.done) {
			break;
		}
	}
	assert.equal(actual, text);
});
