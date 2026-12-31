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
	type ModelChoiceWire,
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

test('unmounting the model service aborts a pending Auto turn without starting a runtime request', async (t) => {
	let catalogSignal: AbortSignal | undefined;
	const { transport } = endpoint((request, signal) => {
		if (request.method === 'model.catalog') {
			catalogSignal = signal;
			return new Promise<never>(() => {});
		}
	});
	const ctx = await setup(t, transport);
	const fake = makeFakeProtocol();
	ctx.model.registerProtocol(fake.definition);
	const pending = ctx.model.chat({ ...chat(), model: 'auto' });
	const rejected = assert.rejects(pending, (error) => error instanceof ModelError && error.code === 'aborted');
	await nextTick();
	const [model] = ctx.registry.get(modelPlugin)!.fibers;
	await model.dispose();
	await rejected;
	assert.equal(catalogSignal?.aborted, true);
	assert.equal(fake.calls.length, 0);
});

test('host routes cover streams, chats, completions and a first Auto turn while discovery is pending', async (t) => {
	let release!: () => void;
	const choice = (id: string, needsKey: boolean): ModelChoiceWire => ({
		id: `fake:${id}`, label: id, definitionId: 'fake', providerLabel: 'Fake', description: id, needsKey,
	});
	const { transport, seen } = endpoint((request) => {
		if (request.method === 'model.catalog') {
			return new Promise<RpcResponse>((resolve) => {
				release = () => resolve(ok(request, { ...catalog, choices: [choice('first', true), choice('second', false)] }));
			});
		}
	});
	const ctx = await setup(t, transport);
	const fake = makeFakeProtocol();
	ctx.model.registerProtocol(fake.definition);
	assert.deepEqual(ctx.model.resolveRoute('local/fake:vendor/model'), { hostId: 'test-host', model: 'local/fake:vendor/model' });
	assert.deepEqual(ctx.model.resolveRoute('remote/fake:vendor/model'), { hostId: 'runtime', model: 'fake:vendor/model' });
	assert.deepEqual(ctx.model.resolveRoute('fake'), { hostId: 'runtime', model: 'fake' });
	const first = ctx.model.chat({ ...chat(), model: 'auto' });
	const controller = new AbortController();
	const cancelled = ctx.model.chat({ ...chat(controller.signal), model: 'auto' });
	controller.abort();
	await assert.rejects(cancelled, (error) => error instanceof ModelError && error.code === 'aborted');
	await nextTick();
	assert.equal(fake.calls.length, 0);
	release();
	assert.deepEqual(await first, result);
	assert.deepEqual(ctx.model.resolveRoute('auto'), { hostId: 'test-host', model: 'local/fake:second' });
	assert.equal(await ctx.model.resolveKey('local/fake:second'), '');
	assert.equal(await ctx.model.resolveKey('auto'), '');
	assert.deepEqual(await ctx.model.stream(chat()), result);
	assert.equal(await ctx.model.complete(complete()), 'hello');
	assert.equal(await ctx.model.completeQuiet({ ...complete(), maxTokens: 50, thinkingMaxTokens: 100 }), 'hello');
	assert.deepEqual(seen.filter((request) => request.method === 'model.start').map((request) => (request.params as ModelStartParams).model),
		['local/fake:second', 'local/fake:vendor/model']);
	assert.equal(fake.calls.length, 0);
	await ctx.model.stream({ ...chat(), model: 'remote/auto' });
	await ctx.model.chat({ ...chat(), model: 'fake:vendor/model' });
	await ctx.model.complete({ ...complete(), model: 'remote/fake' });
	await ctx.model.completeQuiet({ ...complete(), model: 'remote/fake:quiet', maxTokens: 50, thinkingMaxTokens: 100 });
	assert.deepEqual(fake.calls.map((call) => call.model), ['fake-small', 'vendor/model', 'fake-small', 'quiet']);
});

test('a bare local provider uses its default metadata and the catalog recovers after an explicit reconnect', async (t) => {
	const choice = (model: string, preferred: boolean) => ({
		id: `fake:${model}`, label: model, modelId: model, definitionId: 'fake', providerLabel: 'Fake',
		description: model, needsKey: false, default: preferred,
	});
	let offline = false;
	const { transport } = endpoint((request) => {
		if (offline) {
			throw new Error('Disconnected');
		}
		if (request.method === 'model.catalog') {
			return ok(request, {
				choices: [choice('small', false), choice('large', true)], setup: [],
				profiles: { 'fake:large': { model: 'large', maxTokens: 4_000, info: { id: 'large', contextWindow: 32_000 } } },
			});
		}
	});
	const ctx = await setup(t, transport, { reconnectWaitMs: 0 });
	ctx.model.registerProtocol(makeFakeProtocol().definition);
	await ctx.model.availableModels();
	assert.equal(ctx.model.modelName('local/fake'), 'large');
	assert.equal(ctx.model.maxTokensFor('local/fake'), 4_000);
	assert.equal(await ctx.model.keyReady('local/fake'), true);
	assert.equal(ctx.model.providerFor('local/fake'), undefined);
	assert.equal(ctx.model.known('remote/auto'), true);
	assert.equal(ctx.model.known('local/auto'), true);
	assert.equal(ctx.model.resolveRoute('local/fake').model, 'local/fake');
	offline = true;
	await assert.rejects(ctx.model.chat(chat()), paused('unknown'));
	assert.equal(ctx.model.localStatus().stale, true);
	assert.equal(ctx.model.known('local/fake:large'), true);
	offline = false;
	assert.equal(await ctx.model.reconnectLocalHost(), true);
	assert.equal(ctx.model.localStatus().stale, false);
	assert.equal(ctx.model.localStatus().catalogError, undefined);
});

test('soft routing delegates to the selected host and propagates an ambiguous failure', async (t) => {
	let dropped = false;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'model.complete') {
			return dropped ? failed(request, 'timeout') : ok(request, { text: '{"id":"b"}' });
		}
	});
	const ctx = await setup(t, transport);
	const choose = () => ctx.model.choose('local/fake', {
		instruct: 'Choose', choices: [{ id: 'a', description: 'first' }, { id: 'b', description: 'second' }],
	}, makeCtx('session', 3, 'soft-route'));
	assert.equal(await choose(), 'b');
	dropped = true;
	await assert.rejects(choose(), paused('unknown', 'timeout'));
	assert.equal(methods().filter((method) => method === 'model.complete').length, 2);
});

test('only a configured runtime fallback can replace an unavailable bridge before dispatch', async (t) => {
	for (const configured of [false, true]) {
		const { transport, methods } = endpoint();
		transport.available = () => false;
		const ctx = await setup(t, transport, configured ? { fallbackModel: 'remote/fake:backup' } : {});
		const fake = makeFakeProtocol();
		ctx.model.registerProtocol(fake.definition);
		const events: RuntimeStreamEvent[] = [];
		const pending = ctx.model.chat({ ...chat(), onEvent: (event) => events.push(event) });
		if (configured) {
			assert.equal((await pending).message.content, 'ok');
			assert.equal(events[0]?.type, 'notice');
			assert.match(JSON.stringify(events[0]), /fallback/);
			assert.equal(await ctx.model.complete(complete()), 'ok');
			assert.deepEqual(fake.calls.map((call) => call.model), ['backup', 'backup']);
		} else {
			await assert.rejects(pending, paused('not-sent'));
			assert.equal(fake.calls.length, 0);
		}
		assert.deepEqual(methods(), []);
	}
	assert.throws(() => new ModelBridgeClient(endpoint().transport, { fallbackModel: 'local/fake' }), /runtime provider/);
	assert.throws(() => new ModelBridgeClient(endpoint().transport, { fallbackModel: 'auto' }), /runtime provider/);
	assert.throws(() => new ModelBridgeClient({ ...endpoint().transport, hostId: 'runtime' }), /hostId/);
});

test('an explicit fallback cannot replay an ambiguous completion, stream or timeout', async (t) => {
	for (const lost of ['model.complete', 'model.completeQuiet', 'model.start', 'model.next']) {
		const { transport, methods } = endpoint((request) => {
			if (request.method === lost) {
				return failed(request, 'timeout');
			}
		});
		const ctx = await setup(t, transport, { fallbackModel: 'fake:backup' });
		const fake = makeFakeProtocol();
		ctx.model.registerProtocol(fake.definition);
		const pending = lost === 'model.complete' ? ctx.model.complete(complete())
			: lost === 'model.completeQuiet' ? ctx.model.completeQuiet({ ...complete(), maxTokens: 100, thinkingMaxTokens: 200 })
				: ctx.model.chat(chat());
		await assert.rejects(pending, paused('unknown', 'timeout'));
		assert.equal(fake.calls.length, 0);
		assert.equal(methods().filter((method) => method === lost).length, 1);
	}
});

test('shared catalog uses merged endpoint facts and excludes URL credentials and secrets', async () => {
	const fake = makeFakeProtocol({ listModels: async () => [{ id: 'fake-small', maxOutput: 2_000 }] });
	const entry = makeFakeEntry({
		base: 'https://account:credential@fake.example/v1?token=query-secret#private',
		models: { 'fake-small': { maxOutput: 3_000 } },
	});
	const host = new ModelHost({
		entries: () => [entry],
		keys: { keyFor: async () => 'secret-key', env: () => undefined },
		definitions: [],
		protocols: [fake.definition],
	});
	const registration = host.registerDefinition(makeFakeProvider());
	assert.equal(host.definitions().length, 1);
	const catalog = await host.catalog();
	assert.equal(catalog.profiles['fake:fake-small']?.info?.maxOutput, 3_000);
	assert.equal(catalog.profiles['fake:fake-small']?.family, 'chat-completions');
	assert.equal(catalog.profiles['fake:fake-small']?.base, 'https://fake.example/v1');
	assert.doesNotMatch(JSON.stringify(catalog), /account|credential|query-secret|secret-key|private/);
	registration.dispose();
	assert.deepEqual(host.definitions(), []);
	assert.deepEqual(await host.availableModels(), []);
});

test('an unconfigured host keeps the v3 catalog refusal and rejects model calls asynchronously', async () => {
	const entries = [makeFakeEntry()];
	const host = new ModelHost({
		entries: () => entries,
		keys: { keyFor: async () => 'test-only', env: () => undefined },
		definitions: [makeFakeProvider()],
		protocols: [makeFakeProtocol().definition],
	});
	assert.ok((await host.catalog()).choices.length);
	entries.length = 0;
	assert.deepEqual(await host.availableModels(), []);
	await assert.rejects(host.catalog({ refresh: true }), /No provider/);
	await assert.rejects(host.chat(chat()), /No provider/);
	await assert.rejects(host.stream(chat()), /No provider/);
	await assert.rejects(host.complete(complete()), /No provider/);
});

test('the menu preserves endpoint identity, key hints, defaults and labels from the shared catalog', async (t) => {
	const ctx = await setup(t);
	const providers = {
		one: makeFakeEntry({ id: 'one', base: 'https://a.example', keyEnv: 'KEY_A' }),
		two: makeFakeEntry({ id: 'two', base: 'https://a.example/', keyEnv: 'KEY_B' }),
		three: makeFakeEntry({ id: 'three', base: 'https://b.example', keyEnv: 'KEY_C' }),
	};
	t.mock.method(ctx.settings, 'get', () => ({ providers }));
	t.mock.method(ctx.host, 'secret', async () => undefined);
	t.mock.method(ctx.host, 'env', (name: string) => name === 'KEY_B' ? 'test-only' : undefined);
	ctx.model.registerProtocol(makeFakeProtocol({
		listModels: async () => [{ id: 'fake-small', label: 'Small' }],
	}).definition);
	const choices = await ctx.model.availableModels();
	assert.deepEqual(choices.map((row) => row.id), ['two:fake-small', 'three:fake-small', 'auto']);
	assert.equal(choices[0]?.default, true);
	assert.equal(choices[0]?.needsKey, false);
	assert.equal(choices[0]?.scope, 'remote');
	assert.match(choices[1]!.description, /no key — set KEY_C/);
	assert.equal(ctx.model.describe('two:fake-small'), 'Small');
	assert.ok(ctx.model.setupChoices().every((row) => row.providerId !== 'fake'));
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

test('disposing a pending handshake never revives a closed client', async () => {
	let release!: () => void;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'bridge.hello') {
			return new Promise<RpcResponse>((resolve) => {
				release = () => resolve(hello(request));
			});
		}
	});
	const client = new ModelBridgeClient(transport);
	const pending = client.ensureReady();
	await client.dispose();
	release();
	assert.equal(await pending, false);
	assert.equal(client.active, false);
	assert.equal(client.status().state, 'idle');
	assert.deepEqual(methods(), ['bridge.hello', 'bridge.close']);
});

test('a refused completion can re-establish its lease once without cancelling the later attempt', async (t) => {
	let refused = false;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'model.complete' && !refused) {
			refused = true;
			return failed(request, 'connection_closed');
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	assert.equal(await client.complete(complete()), 'hello');
	assert.deepEqual(methods(), ['bridge.hello', 'model.complete', 'bridge.hello', 'model.complete']);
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

test('a duplicate in-flight completion id cannot replace or cancel the original request', async (t) => {
	let release!: () => void;
	const { transport, methods } = endpoint((request) => {
		if (request.method === 'model.complete') {
			return new Promise<RpcResponse>((resolve) => {
				release = () => resolve(ok(request, { text: 'only once' }));
			});
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	const call = complete();
	const first = client.complete(call);
	await nextTick();
	await assert.rejects(client.complete(call), /already running/);
	release();
	assert.equal(await first, 'only once');
	assert.deepEqual(methods(), ['bridge.hello', 'model.complete']);
});

test('invalid usage and stream envelopes cannot influence accounting or trigger automatic fallback', async (t) => {
	const { transport } = endpoint((request) => {
		if (request.method === 'model.complete') {
			return ok(request, { text: 'untrusted', usage: [{ input: -1, output: 4 }] });
		}
		if (request.method === 'model.next') {
			return ok(request, { events: [], done: true, result: { usage: { input: 10, output: 20 } } });
		}
	});
	const client = new ModelBridgeClient(transport);
	t.after(() => client.dispose());
	let counted = false;
	await assert.rejects(client.complete({ ...complete(), onUsage: () => { counted = true; } }), paused('unknown', 'protocol'));
	assert.equal(counted, false);
	await assert.rejects(client.chat(chat()), paused('unknown', 'protocol'));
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
