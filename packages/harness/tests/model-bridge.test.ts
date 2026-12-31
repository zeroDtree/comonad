// SPDX-License-Identifier: AGPL-3.0-only
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { Context } from 'cordis';
import {
	ModelError,
	makeFakeEntry,
	makeFakeProtocol,
	makeFakeProvider,
	type ChatRequest,
	type ChatResult,
	type RuntimeStreamEvent,
	type UsageRecord,
} from '@comonad/model';
import { ModelHost } from '@comonad/model-host';
import {
	CAPABILITIES,
	PROTOCOL_LIMITS,
	PROTOCOL_VERSION,
	type HelloResult,
	type ModelChunkParams,
	type ModelStartParams,
	type RpcErrorCode,
	type RpcRequest,
	type RpcResponse,
} from '@comonad/protocol';
import { HostTransportMissingError, type HostTransport } from '../src/contracts/host-transport';
import { makeCtx } from '../src/lib/invocation';
import {
	ModelBridgeClient,
	ModelBridgePausedError,
	createModelBridgePlugin,
	type ModelBridgeOptions,
} from '../src/services/model-bridge-client';
import { logPlugin } from '../src/services/log';
import { modelPlugin } from '../src/services/model';

const catalog = { choices: [], setup: [], profiles: {} };
const result: ChatResult = {
	message: { role: 'assistant', content: 'hello' },
	toolCalls: [],
	usage: { input: 2, output: 1 },
	finish: 'stop',
	attempts: [],
};

function chat(signal?: AbortSignal): ChatRequest {
	return {
		model: 'local/fake:vendor/model',
		messages: [{ role: 'user', content: 'Hello' }],
		tools: [],
		ctx: makeCtx('session', 3, 'chat', signal),
	};
}

function complete(signal?: AbortSignal) {
	return { model: 'local/fake', system: 'system', prompt: 'prompt', ctx: makeCtx('session', 1, 'compaction', signal) };
}

function ok(request: RpcRequest, value: unknown): RpcResponse {
	return { protocol: PROTOCOL_VERSION, requestId: request.requestId, ok: true, result: value };
}

function failed(request: RpcRequest, code: RpcErrorCode): RpcResponse {
	return { protocol: PROTOCOL_VERSION, requestId: request.requestId, ok: false, error: { code, message: code } };
}

function hello(request: RpcRequest, options: Partial<HelloResult> = {}): RpcResponse {
	return ok(request, {
		...PROTOCOL_LIMITS,
		protocol: PROTOCOL_VERSION,
		localVersion: 'test',
		connectionId: request.connectionId,
		capabilities: [...CAPABILITIES],
		...options,
	} satisfies HelloResult);
}

type Handle = (request: RpcRequest, signal: AbortSignal) => RpcResponse | undefined | Promise<RpcResponse | undefined>;

function endpoint(handle?: Handle) {
	const seen: RpcRequest[] = [];
	const transport: HostTransport = {
		hostId: 'test-host',
		async invoke(request, signal) {
			seen.push(request);
			const response = await handle?.(request, signal);
			if (response) {
				return response;
			}
			switch (request.method) {
				case 'bridge.hello': return hello(request);
				case 'bridge.ping':
				case 'bridge.close':
				case 'model.cancel':
				case 'model.chunk': return ok(request, { ok: true });
				case 'model.catalog': return ok(request, catalog);
				case 'model.open': return ok(request, { bufferId: 'buffer' });
				case 'model.start': return ok(request, { streamId: 'stream' });
				case 'model.next': return ok(request, { events: [{ type: 'text', text: 'hello' }], done: true, result });
				case 'model.complete':
				case 'model.completeQuiet': return ok(request, { text: 'hello' });
			}
		},
	};
	return { transport, seen, methods: () => seen.map((request) => request.method) };
}

/** Exercise the real service with deterministic model and host dependencies, in plain Node. */
async function setup(t: TestContext, transport?: HostTransport, options?: ModelBridgeOptions): Promise<Context> {
	const root = new Context();
	const fixture = root.plugin(function fixture(ctx: Context) {
		ctx.provide('host', { secret: async () => 'test-only', workspace: () => '', env: () => undefined });
		ctx.provide('settings', { get: () => ({ providers: { fake: makeFakeEntry() } }) });
		ctx.plugin(logPlugin);
		ctx.plugin(createModelBridgePlugin(transport, options));
		ctx.plugin(modelPlugin);
	});
	t.after(() => fixture.dispose());
	await fixture;
	await root.inject(['model'], () => {});
	root.model.registerDefinition(makeFakeProvider());
	return root;
}

function paused(outcome: ModelBridgePausedError['outcome'], code = 'transport') {
	return (error: unknown) => error instanceof ModelBridgePausedError && !error.retryable
		&& error.code === code && error.outcome === outcome;
}

test('host and runtime resolve scoped models, retry explicit refusals and count quiet attempts equally', async (t) => {
	const ctx = await setup(t);
	const protocol = () => {
		let calls = 0;
		return makeFakeProtocol({
			async handler(call, emit) {
				if (++calls === 1) {
					throw new ModelError('rate_limited', 'limit', { retryAfterMs: 0 });
				}
				if (call.options.reasoningEffort === 'none') {
					return { message: { role: 'assistant', content: '', reasoning: 'thinking' }, usage: { input: 5, output: 2 } };
				}
				emit({ type: 'text', text: call.model });
				return { message: { role: 'assistant', content: call.model }, usage: { input: 5, output: 1 } };
			},
		});
	};
	const one = protocol();
	const two = protocol();
	ctx.model.registerProtocol(one.definition);
	const host = new ModelHost({
		entries: () => [makeFakeEntry()],
		keys: { keyFor: async () => 'test-only', env: () => undefined },
		definitions: [makeFakeProvider()],
		protocols: [two.definition],
	});
	const request = { ...chat(), model: 'remote/fake:vendor/model' };
	for (const target of [ctx.model, host]) {
		const events: RuntimeStreamEvent[] = [];
		const response = await target.chat({ ...request, onEvent: (event) => events.push(event) });
		assert.equal(response.message.content, 'vendor/model');
		assert.deepEqual(response.usage, { input: 5, output: 1 });
		assert.deepEqual(response.attempts.map((attempt) => attempt.ok), [false, true]);
		assert.deepEqual(events.map((event) => event.type), ['notice', 'text']);
		const usage: UsageRecord[] = [];
		const quiet = { ...complete(), model: 'auto', maxTokens: 123, thinkingMaxTokens: 345, onUsage: (row: UsageRecord) => usage.push(row) };
		assert.equal(await target.completeQuiet(quiet), 'fake-small');
		assert.equal(await target.completeQuiet(quiet), 'fake-small');
		assert.deepEqual(usage.map((row) => row.output), [2, 1, 1]);
	}
	assert.deepEqual(one.calls.map((call) => call.options), two.calls.map((call) => call.options));
	assert.deepEqual(one.calls.slice(2).map((call) => call.options.maxTokens), [123, 345, 345]);
});

test('headless mode keeps runtime models and rejects an explicitly local ref', async (t) => {
	const ctx = await setup(t);
	const fake = makeFakeProtocol();
	ctx.model.registerProtocol(fake.definition);
	assert.equal(ctx.localModelClient.status().state, 'idle');
	assert.equal(await ctx.localModelClient.check(), false);
	assert.equal(await ctx.localModelClient.reconnect(), false);
	await assert.rejects(ctx.model.chat(chat()), paused('not-sent'));
	await assert.rejects(ctx.model.complete(complete()), paused('not-sent'));
	for (const model of ['auto', 'remote/fake', 'fake:vendor/model']) {
		await ctx.model.chat({ ...chat(), model });
	}
	assert.deepEqual(fake.calls.map((call) => call.model), ['fake-small', 'fake-small', 'vendor/model']);
	await ctx.model.availableModels();
	assert.equal(ctx.model.localStatus().catalogError, undefined);
});

test('a forgotten lease is re-helloed and the refused call is retried just once', async (t) => {
	let refused = false;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'model.catalog' && !refused) {
			refused = true;
			return failed(request, 'connection_closed');
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	assert.deepEqual(await Promise.all([client.reconnect(), client.check(), client.ensureReady()]), [true, true, true]);
	assert.deepEqual(await client.catalog({ refresh: true }), catalog);
	assert.deepEqual(methods(), ['bridge.hello', 'model.catalog', 'bridge.hello', 'model.catalog']);
	assert.equal(client.status().state, 'ready');
	assert.equal(client.status().reconnects, 1);
});

test('a cold lease pings first and re-hellos when the ping is refused', async (t) => {
	const { transport, methods } = endpoint((request) => request.method === 'bridge.ping' ? failed(request, 'connection_closed') : undefined);
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	assert.equal(await client.ensureReady(), true);
	const later = Date.now() + 25_000;
	t.mock.method(Date, 'now', () => later);
	await client.catalog();
	assert.deepEqual(methods(), ['bridge.hello', 'bridge.ping', 'bridge.hello', 'model.catalog']);
	assert.equal(client.status().lastOkAt, later);
});

test('missing transport, wrong lease, unsupported v3 capabilities and mismatched responses are distinguished', async (t) => {
	const missing = endpoint(() => { throw new HostTransportMissingError('command not found'); });
	const client = new ModelBridgeClient(missing.transport);
	t.after(() => client.dispose());
	assert.equal(await client.reconnect(), false);
	assert.equal(client.status().state, 'missing');
	assert.match(client.status().error ?? '', /not found/);

	for (const handle of [
		(request: RpcRequest) => hello(request, { connectionId: 'another' }),
		(request: RpcRequest) => hello(request, { capabilities: [] }),
		(request: RpcRequest) => ({ ...hello(request), requestId: 'another' }),
		(request: RpcRequest) => failed(request, 'protocol_mismatch'),
	]) {
		const other = new ModelBridgeClient(endpoint(handle).transport);
		t.after(() => other.dispose());
		assert.equal(await other.ensureReady(), false);
		assert.equal(other.status().state, 'incompatible');
	}
	const partial = endpoint((request) => request.method === 'bridge.hello' ? hello(request, { capabilities: ['model.v1'] }) : undefined);
	const old = new ModelBridgeClient(partial.transport);
	t.after(() => old.dispose());
	assert.deepEqual(await old.catalog(), catalog);
	await assert.rejects(old.chat(chat()), paused('not-sent', 'protocol'));
	await assert.rejects(old.complete(complete()), paused('not-sent', 'protocol'));
	assert.deepEqual(partial.methods(), ['bridge.hello', 'model.catalog']);
});

test('multibyte chunks reassemble exactly once and carry events, usage and the original invocation context', async (t) => {
	const { transport, seen } = endpoint();
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	const request = chat();
	request.messages[0]!.content = '𠮷😀你好'.repeat(100_000);
	const events: RuntimeStreamEvent[] = [];
	assert.deepEqual(await client.chat({ ...request, onEvent: (event) => events.push(event) }), result);
	assert.deepEqual(events, [{ type: 'text', text: 'hello' }]);
	const chunks = seen.filter((rpc) => rpc.method === 'model.chunk').map((rpc) => rpc.params as ModelChunkParams);
	assert.ok(chunks.length > 4);
	assert.ok(chunks.every((part) => part.bufferId === 'buffer' && Buffer.byteLength(part.data) <= PROTOCOL_LIMITS.maxChunkBytes));
	const message = JSON.parse(chunks.sort((a, b) => a.index - b.index).map((part) => part.data).join('')) as ModelStartParams;
	assert.equal(message.model, request.model);
	assert.deepEqual(message.messages, request.messages);
	assert.equal(message.context.requestId, request.ctx.requestId);
	assert.equal('signal' in message.context, false);
	assert.equal(seen.filter((rpc) => rpc.method === 'model.start').length, 1);
});

test('the remote payload limit is enforced before opening a buffer or sending a request', async (t) => {
	const { transport, methods } = endpoint((request) => request.method === 'bridge.hello' ? hello(request, { maxBodyBytes: 10 }) : undefined);
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	await assert.rejects(client.chat(chat()), /payload limit/);
	await assert.rejects(client.complete(complete()), /payload limit/);
	assert.deepEqual(methods(), ['bridge.hello']);
});

test('one cancelled waiter does not abort discovery for another caller', async (t) => {
	let release!: () => void;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'bridge.hello') {
			return new Promise<RpcResponse>((resolve) => {
				release = () => resolve(hello(request));
			});
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	const controller = new AbortController();
	const pending = client.complete(complete(controller.signal));
	const second = client.catalog();
	controller.abort();
	await assert.rejects(pending, (error) => error instanceof ModelError && error.code === 'aborted');
	release();
	assert.deepEqual(await second, catalog);
	assert.deepEqual(methods(), ['bridge.hello', 'model.catalog']);
});

test('a lost stream or a missing start acknowledgement never causes a second model request', async (t) => {
	for (const lost of ['model.start', 'model.next']) {
		const { transport, methods } = endpoint((request) => {
			if (request.method === lost) {
				throw new Error('connection reset');
			}
		});
		const client = new ModelBridgeClient(transport);
		t.after(() => client.dispose());
		await assert.rejects(client.chat(chat()), paused('unknown'));
		assert.equal(client.active, false);
		assert.equal(await client.reconnect(), true);
		assert.equal(methods().filter((method) => method === 'model.start').length, 1);
		assert.equal(methods().filter((method) => method === lost).length, 1);
	}
});

test('a dropped lease waits for reconnect within a bounded window and remains explicitly resumable', async (t) => {
	const { transport, methods } = endpoint();
	let available = true;
	let restored = 0;
	transport.available = () => available;
	transport.reconnect = async () => { restored += 1; };
	const client = new ModelBridgeClient(transport, { reconnectWaitMs: 25 });
	t.after(() => client.dispose());
	assert.equal(await client.check(), true);
	available = false;
	await assert.rejects(client.chat(chat()), paused('not-sent'));
	assert.deepEqual(methods(), ['bridge.hello']);
	available = true;
	assert.equal(await client.reconnect(), true);
	assert.equal(restored, 1);
	assert.deepEqual(await client.chat(chat()), result);
	assert.deepEqual(methods(), ['bridge.hello', 'bridge.hello', 'model.start', 'model.next']);
});

test('a reconnected host can accept a pending pre-dispatch request exactly once', async (t) => {
	const { transport, methods } = endpoint();
	let probes = 0;
	transport.available = () => ++probes !== 2;
	const client = new ModelBridgeClient(transport, { reconnectWaitMs: 2_000 });
	t.after(() => client.dispose());
	assert.equal(await client.check(), true);
	assert.deepEqual(await client.chat(chat()), result);
	assert.equal(client.status().reconnects, 1);
	assert.deepEqual(methods(), ['bridge.hello', 'bridge.hello', 'model.start', 'model.next']);
});

test('a caller can abort before dispatch, during completion, or while waiting for the next batch', async (t) => {
	for (const method of ['model.next', 'model.complete']) {
		const controller = new AbortController();
		let signal: AbortSignal | undefined;
		const { transport, seen, methods } = endpoint((request, active) => {
			if (request.method === method) {
				signal = active;
				return new Promise<never>(() => {});
			}
		});
		const client = new ModelBridgeClient(transport);
		t.after(() => client.dispose());
		const aborted = (error: unknown) => error instanceof ModelError && error.code === 'aborted';
		await assert.rejects(client.chat(chat(AbortSignal.abort())), aborted);
		await assert.rejects(client.complete(complete(AbortSignal.abort())), aborted);
		assert.deepEqual(methods(), []);
		const call = complete(controller.signal);
		const pending = method === 'model.complete' ? client.complete(call) : client.chat(chat(controller.signal));
		await nextTick();
		assert.ok(signal);
		controller.abort();
		await assert.rejects(pending, aborted);
		assert.ok(signal.aborted);
		assert.equal(client.active, true);
		assert.deepEqual(seen.filter((rpc) => rpc.method === 'model.cancel').map((rpc) => rpc.params),
			[{ streamId: method === 'model.complete' ? call.ctx.requestId : 'stream' }]);
	}
});

test('an uncancellable model.start that returns after cancellation is reclaimed', async (t) => {
	let finish!: () => void;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'model.start') {
			return new Promise<RpcResponse>((resolve) => {
				finish = () => resolve(ok(request, { streamId: 'late' }));
			});
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	const controller = new AbortController();
	const pending = client.chat(chat(controller.signal));
	await nextTick();
	controller.abort();
	await assert.rejects(pending, (error: unknown) => error instanceof ModelError && error.code === 'aborted');
	finish();
	await nextTick();
	assert.deepEqual(methods(), ['bridge.hello', 'model.start', 'model.cancel']);
});

test('a lost completion response times out and cancels without replay', async (t) => {
	let signal: AbortSignal | undefined;
	const { transport, methods } = endpoint((request, active) => {
		if (request.method === 'model.complete') {
			signal = active;
			return new Promise<never>(() => {});
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	await assert.rejects(client.complete({ ...complete(), timeoutMs: 25 }), paused('unknown', 'timeout'));
	assert.equal(client.status().state, 'degraded');
	assert.ok(signal?.aborted);
	assert.deepEqual(methods(), ['bridge.hello', 'model.complete', 'model.cancel']);
});

test('a completion transmits data only and accepts usage reports from capable v3 hosts', async (t) => {
	const usage = [{ input: 2, output: 3 }, { input: 3, output: 4 }];
	const { transport, seen } = endpoint((request) => request.method === 'model.completeQuiet' ? ok(request, { text: 'ok', usage }) : undefined);
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	const received: UsageRecord[] = [];
	const call = { ...complete(), onUsage: (row: UsageRecord) => received.push(row), maxTokens: 5, thinkingMaxTokens: 8 };
	assert.equal(await client.completeQuiet(call), 'ok');
	assert.deepEqual(received, usage);
	assert.equal(await client.complete(call), 'hello');
	assert.deepEqual(received, usage);
	for (const rpc of seen.slice(1)) {
		const params = rpc.params as { context: Record<string, unknown> };
		assert.equal('signal' in params.context, false);
		assert.equal('onUsage' in params, false);
		assert.equal(params.context.requestId, call.ctx.requestId);
	}
});

test('dispose cancels active work, releases the lease and disconnects the adapter once', async () => {
	const { transport, methods } = endpoint((request) => request.method === 'model.next' ? new Promise<never>(() => {}) : undefined);
	let disposed = 0;
	let stopped = 0;
	let wake!: () => void;
	transport.dispose = () => { disposed += 1; };
	transport.onWake = (callback) => {
		wake = callback;
		return () => { stopped += 1; };
	};
	const client = new ModelBridgeClient(transport);
	wake();
	const pending = client.chat(chat());
	await nextTick();
	const rejected = assert.rejects(pending, (error: unknown) => error instanceof ModelError && error.code === 'aborted');
	await Promise.all([client.dispose(), client.dispose(), rejected]);
	assert.equal(disposed, 1);
	assert.equal(stopped, 1);
	assert.equal(await client.reconnect(), false);
	assert.equal(client.status().state, 'idle');
	assert.deepEqual(methods(), ['bridge.hello', 'model.start', 'model.next', 'model.cancel', 'bridge.close']);
});
