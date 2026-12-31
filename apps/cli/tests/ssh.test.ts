// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, statSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:tls';
import { ModelBridgeClient, ModelBridgePausedError, type HostTransport } from '@comonad/harness';
import { RpcServer } from '@comonad/model-host';
import { PROTOCOL_LIMITS, PROTOCOL_VERSION, type RpcMethod } from '@comonad/protocol';
import { connectSshBridge, listenSshBridge } from '../src/ssh';
import { IDENTITY, LOOPBACK, TLS_OPTIONS } from '../src/ssh/connection';
import { MAX_PENDING, send } from '../src/ssh/frames';

const fixture = '--ssh-server-fixture';
const mockSecret = 'dummy-provider-secret-never-exported';

async function runFixture() {
	let modelCalls = 0;
	let cancelled = 0;
	const rpc = new RpcServer({
		localVersion: 'test',
		host: {
			async catalog() { return { choices: [], profiles: {}, setup: [] }; },
			async complete({ prompt }) {
				if (prompt === 'error') {
					throw new Error(mockSecret);
				}
				return 'ok';
			},
			async completeQuiet() { return 'quiet'; },
			async chat({ ctx, messages, onEvent }) {
				modelCalls++;
				const prompt = messages[0]?.content ?? '';
				onEvent?.({ type: 'text', text: 'hello' });
				if (prompt === 'hold') {
					await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => {
						cancelled++;
						resolve();
					}, { once: true }));
				}
				return {
					message: { role: 'assistant', content: String(Buffer.byteLength(prompt)) },
					toolCalls: [], attempts: [], finish: 'stop',
				};
			},
		},
	});
	try {
		const listener = await listenSshBridge(rpc, {
			bootstrapFd: 3, ttlMs: Number(process.argv[3]), idleMs: Number(process.argv[4]),
		});
		await listener.closed;
	} finally {
		rpc.dispose();
	}
	console.log(JSON.stringify({ modelCalls, cancelled }));
}

async function server(t: TestContext, ttlMs = 5_000, idleMs = 5_000) {
	const child = spawn(process.execPath, [__filename, fixture, String(ttlMs), String(idleMs)], {
		stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH },
	});
	t.after(() => { if (child.exitCode === null) { child.kill(); } });
	let out = '';
	let err = '';
	child.stdout!.on('data', chunk => out += chunk);
	child.stderr!.on('data', chunk => err += chunk);
	const exit = once(child, 'close');
	const pipe = child.stdio[3] as Readable;
	let line = '';
	for await (const chunk of pipe) {
		line += chunk;
	}
	assert.ok(line.length > 0 && line.length <= 256, 'one bootstrap line must arrive on fd3');
	const { port, token } = JSON.parse(line) as { port: number; token: string };
	assert.ok(!child.spawnargs.join(' ').includes(token));
	return {
		port, token, child,
		connect: (credential = token) => connectSshBridge({ input: Readable.from([JSON.stringify({ port, token: credential }), '\n']) }),
		async stats() {
			const [code] = await exit;
			assert.equal(code, 0);
			assert.ok(!out.includes(token) && !err.includes(token));
			assert.ok(!out.includes(mockSecret) && !err.includes(mockSecret));
			return JSON.parse(out);
		},
	};
}

function invoke(host: HostTransport, method: RpcMethod, params?: unknown, connectionId = 'trusted') {
	return host.invoke({ protocol: PROTOCOL_VERSION, requestId: randomUUID(), connectionId, method, params }, AbortSignal.timeout(3_000));
}

function startParams(text = 'hold') {
	return {
		model: 'local/fake:one',
		messages: [{ role: 'user' as const, content: text }], tools: [],
		context: { conversationId: 'conversation', turnId: 'turn', requestId: randomUUID() },
	};
}

if (process.argv[2] === fixture) {
	void runFixture();
} else {
	test('SSH authenticates once, rejects wrong credentials, expires and rejects replay', async t => {
		const listener = await server(t);
		await assert.rejects(listener.connect(randomBytes(32).toString('base64url')), /authentication failed/);
		const peers = await Promise.allSettled([listener.connect(), listener.connect()]);
		assert.equal(peers.filter(x => x.status === 'fulfilled').length, 1);
		const winner = peers.find(x => x.status === 'fulfilled')!.value;
		assert.equal((await invoke(winner, 'bridge.hello', { clientVersion: 'test' })).ok, true);
		await assert.rejects(listener.connect(), /authentication failed/);
		winner.dispose?.();
		assert.equal((await listener.stats()).modelCalls, 0);

		const expired = await server(t, 30);
		await expired.stats();
		await assert.rejects(expired.connect(), /authentication failed/);
	});

	test('SSH binds stream operations to one connection and cancels live work on disconnect', async t => {
		const listener = await server(t);
		const host = await listener.connect();
		await invoke(host, 'bridge.hello', { clientVersion: 'test' });
		const started = await invoke(host, 'model.start', startParams());
		assert.ok(started.ok);
		const streamId = (started.result as { streamId: string }).streamId;
		for (const method of ['model.cancel', 'model.next'] as const) {
			const foreign = await invoke(host, method, { streamId }, 'stranger');
			assert.ok(!foreign.ok);
			assert.equal(foreign.error.code, 'connection_closed');
		}
		assert.ok((await invoke(host, 'model.next', { streamId })).ok);
		const hanging = invoke(host, 'model.next', { streamId });
		host.dispose?.();
		await assert.rejects(hanging, /disconnected/);
		assert.deepEqual(await listener.stats(), { modelCalls: 1, cancelled: 1 });
	});

	test('a lost SSH response pauses the turn without replaying an accepted model request', async t => {
		const listener = await server(t);
		const transport = await listener.connect();
		const client = new ModelBridgeClient(transport, { reconnectWaitMs: 5 });
		t.after(() => client.dispose());
		const { context, ...input } = startParams();
		await assert.rejects(client.chat({
			...input, ctx: { ...context, signal: AbortSignal.timeout(3_000) },
			onEvent: () => { void transport.dispose?.(); },
		}), error => error instanceof ModelBridgePausedError && error.outcome === 'unknown' && !error.retryable);
		assert.deepEqual(await listener.stats(), { modelCalls: 1, cancelled: 1 });
	});

	test('SSH carries v3 chunked UTF-8 requests, stream events, cancellation and quiet completion', async t => {
		const listener = await server(t);
		const client = new ModelBridgeClient(await listener.connect());
		t.after(() => client.dispose());
		const events: string[] = [];
		const large = '文本'.repeat(130_000);
		const { context, ...input } = startParams(large);
		const result = await client.chat({
			...input, ctx: { ...context, signal: AbortSignal.timeout(3_000) },
			onEvent: event => { if (event.type === 'text') { events.push(event.text); } },
		});
		assert.deepEqual(events, ['hello']);
		assert.equal(Number(result.message.content), Buffer.byteLength(large));
		const controller = new AbortController();
		const hold = startParams();
		await assert.rejects(client.chat({
			...hold, ctx: { ...hold.context, signal: controller.signal },
			onEvent: () => controller.abort(),
		}), /cancel|abort/i);
		const complete = { model: input.model, system: '', prompt: 'hi', ctx: { ...context, requestId: randomUUID(), signal: AbortSignal.timeout(3_000) } };
		assert.equal(await client.completeQuiet({ ...complete, maxTokens: 10, thinkingMaxTokens: 1 }), 'quiet');
		await assert.rejects(client.complete({ ...complete, prompt: 'error', ctx: { ...complete.ctx, requestId: randomUUID() } }),
			error => error instanceof Error && !error.message.includes(mockSecret));
		await client.dispose();
		assert.deepEqual(await listener.stats(), { modelCalls: 2, cancelled: 1 });
	});

	test('SSH caps live streams and independently expires idle connections', async t => {
		const listener = await server(t, 3_000, 100);
		const host = await listener.connect();
		await invoke(host, 'bridge.hello', { clientVersion: 'test' });
		for (let n = 0; n < PROTOCOL_LIMITS.maxConcurrentStreams; n++) {
			assert.ok((await invoke(host, 'model.start', startParams())).ok);
		}
		const over = await invoke(host, 'model.start', startParams());
		assert.ok(!over.ok);
		assert.equal(over.error.code, 'request_limit');
		assert.equal((await listener.stats()).cancelled, PROTOCOL_LIMITS.maxConcurrentStreams);
		await assert.rejects(invoke(host, 'bridge.ping'), /disconnected/);
	});

	test('SSH limits incomplete unauthenticated sockets and rejects an oversized frame before dispatch', async t => {
		const listener = await server(t);
		const stale = createConnection(listener.port, LOOPBACK);
		await once(stale, 'connect');
		const closed = once(stale, 'close');
		const socket = connect({
			...TLS_OPTIONS, host: LOOPBACK, port: listener.port, ca: [],
			pskCallback: () => ({ identity: IDENTITY, psk: Buffer.from(listener.token, 'base64url') }),
		});
		await once(socket, 'data');
		await closed;
		const header = Buffer.alloc(4);
		header.writeUInt32BE(PROTOCOL_LIMITS.maxBodyBytes * 2);
		socket.write(header);
		await once(socket, 'close');
		assert.equal((await listener.stats()).modelCalls, 0);
	});

	test('SSH bounds pending calls even if the peer pipelines many small frames together', { timeout: 3_000 }, async t => {
		const listener = await server(t);
		const socket = connect({
			...TLS_OPTIONS, host: LOOPBACK, port: listener.port, ca: [],
			pskCallback: () => ({ identity: IDENTITY, psk: Buffer.from(listener.token, 'base64url') }),
		});
		await once(socket, 'data');
		socket.cork();
		for (let i = 0; i <= MAX_PENDING; i++) {
			send(socket, { protocol: PROTOCOL_VERSION, connectionId: 'test', method: 'bridge.ping', requestId: String(i) });
		}
		socket.uncork();
		await once(socket, 'close');
		assert.equal((await listener.stats()).modelCalls, 0);
	});

	test('SSH aborting bootstrap promptly releases a waiting reader', async () => {
		const input = new Readable({ read() {} });
		const controller = new AbortController();
		const connecting = connectSshBridge({ input, signal: controller.signal });
		await delay(1);
		controller.abort();
		await assert.rejects(connecting, /bootstrap/);
		assert.equal(input.listenerCount('data'), 0);
		input.destroy();
	});

	test('SSH refuses a TCP connection passed in place of the private bootstrap pipe', async t => {
		const receiver = createServer();
		receiver.listen(0, LOOPBACK);
		await once(receiver, 'listening');
		t.after(() => { receiver.close(); });
		const address = receiver.address();
		assert.ok(address && typeof address !== 'string');
		const peer = createConnection(address.port, LOOPBACK);
		t.after(() => { peer.destroy(); });
		const [connection] = await once(receiver, 'connection');
		t.after(() => connection.destroy());
		let received = 0;
		peer.on('data', bytes => received += bytes.length);
		const child = spawn(process.execPath, [__filename, fixture, '500', '500'], {
			stdio: ['ignore', 'ignore', 'ignore', connection], env: { PATH: process.env.PATH },
		});
		t.after(() => { if (child.exitCode === null) { child.kill(); } });
		const [code] = await once(child, 'close');
		assert.notEqual(code, 0);
		connection.destroy();
		await once(peer, 'close');
		assert.equal(received, 0);
	});

	test('SSH refuses ordinary files and standard handles for bootstrap, never echoes malformed data', async t => {
		const dir = mkdtempSync(join(tmpdir(), 'comonad-shared-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, 'secret');
		const fd = openSync(path, 'wx');
		try {
			for (const bootstrapFd of [1, 2, fd]) {
				await assert.rejects(listenSshBridge({ bind: () => assert.fail() }, { bootstrapFd }), /pipe/);
			}
			assert.equal(statSync(path).size, 0);
		} finally {
			closeSync(fd);
		}
		for (const line of [mockSecret + '\n', 'x'.repeat(257), '{"port":0}\n', '']) {
			await assert.rejects(connectSshBridge({ input: Readable.from([line]) }),
				error => error instanceof Error && !error.message.includes(mockSecret));
		}
	});
}
