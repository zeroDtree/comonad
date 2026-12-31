// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from 'cordis';
import { ModelError, parseModelRef, type ChatRequest, type ChatResult, type InvocationContext, type UsageRecord } from '@comonad/model';
import type { CompleteCall, QuietCall } from '@comonad/model-host';
import {
	PROTOCOL_LIMITS,
	PROTOCOL_VERSION,
	RpcRemoteError,
	hasCapability,
	type HelloResult,
	type ModelCatalogResult,
	type ModelChunkParams,
	type ModelCompleteParams,
	type ModelCompleteQuietParams,
	type ModelContextWire,
	type ModelNextParams,
	type ModelNextResult,
	type ModelOpenResult,
	type ModelStartParams,
	type ModelStartResult,
	type RpcResponse,
} from '@comonad/protocol';
import { HostTransportMissingError, type HostTransport } from '../contracts/host-transport';
import { ModelBridgePausedError, cancellation, sendRpc, waitForSignal } from './model-bridge-rpc';

export { ModelBridgePausedError };

export type LocalModelState = 'idle' | 'connecting' | 'ready' | 'degraded' | 'incompatible' | 'missing';

export interface LocalModelStatus {
	state: LocalModelState;
	localVersion?: string;
	error?: string;
	lastOkAt?: number;
	reconnects: number;
}

export interface ModelBridgeOptions {
	/** Extra time to restore a previously established connection before pausing a turn. */
	reconnectWaitMs?: number;
	/** An explicit runtime provider, eligible only if the bridge never dispatched the request. */
	fallbackModel?: string;
}

const LEASE_GUARD_MS = 20_000;
const PING_TIMEOUT_MS = 8_000;

/** Older v3 hosts return text alone. Newer hosts can include usage for each attempt. */
type CompletionResult = { text: string; usage?: UsageRecord[] };
type ModelCalls = {
	'model.catalog': [{ refresh?: boolean }, ModelCatalogResult];
	'model.open': [Record<string, never>, ModelOpenResult];
	'model.chunk': [ModelChunkParams, { ok: true }];
	'model.start': [ModelStartParams, ModelStartResult];
	'model.next': [ModelNextParams, ModelNextResult];
	'model.complete': [ModelCompleteParams, CompletionResult];
	'model.completeQuiet': [ModelCompleteQuietParams, CompletionResult];
};

function contextOf({ conversationId, turnId, requestId, attributes }: InvocationContext): ModelContextWire {
	return { conversationId, turnId, requestId, ...(attributes ? { attributes } : {}) };
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function validUsage(row: UsageRecord): boolean {
	return Number.isSafeInteger(row?.input) && row.input >= 0
		&& Number.isSafeInteger(row?.output) && row.output >= 0
		&& [row.cached, row.cacheWrite].every((count) => count === undefined || (Number.isSafeInteger(count) && count >= 0));
}

/** One model RPC lease. Provider URLs and credentials stay with the host that owns the model. */
export class ModelBridgeClient {
	readonly hostId: string;
	readonly fallbackModel?: string;
	private readonly connectionId = randomUUID();
	private readonly shutdown = new AbortController();
	private readonly running = new Set<string>();
	private readonly completing = new Set<string>();
	private readonly stopWatching?: () => void;
	private readonly reconnectWaitMs: number;
	private state: LocalModelState = 'idle';
	private negotiated?: HelloResult;
	private lastError?: string;
	private lastOkAt?: number;
	private reconnects = 0;
	private pending?: Promise<boolean>;
	private closing?: Promise<void>;

	constructor(
		private readonly transport?: HostTransport,
		options: ModelBridgeOptions = {},
		private readonly log?: (message: string) => void,
	) {
		this.hostId = transport?.hostId.trim() ?? 'local';
		if (!this.hostId || this.hostId === 'runtime') {
			throw new Error('Model transport requires a nonempty hostId other than "runtime"');
		}
		this.reconnectWaitMs = options.reconnectWaitMs ?? 2_000;
		if (!Number.isSafeInteger(this.reconnectWaitMs) || this.reconnectWaitMs < 0 || this.reconnectWaitMs > PROTOCOL_LIMITS.maxRequestMs) {
			throw new Error('Invalid model bridge reconnectWaitMs');
		}
		if (transport && options.fallbackModel) {
			const ref = parseModelRef(options.fallbackModel);
			if (!ref.providerId || ref.scope === 'local') {
				throw new Error('Model bridge fallback must name a runtime provider');
			}
			this.fallbackModel = options.fallbackModel.trim().replace(/^remote\//, '');
		}
		this.stopWatching = transport?.onWake?.(() => void this.check());
	}

	get active(): boolean {
		return this.state === 'ready';
	}

	status(): LocalModelStatus {
		return {
			state: this.state,
			...(this.negotiated ? { localVersion: this.negotiated.localVersion } : {}),
			...(this.lastError ? { error: this.lastError } : {}),
			...(this.lastOkAt ? { lastOkAt: this.lastOkAt } : {}),
			reconnects: this.reconnects,
		};
	}

	ensureReady(): Promise<boolean> {
		return this.check();
	}

	/** Concurrent calls, including wake notifications, share one lease probe or handshake. */
	check(): Promise<boolean> {
		return this.connect(false);
	}

	reconnect(): Promise<boolean> {
		return this.connect(true);
	}

	private connect(force: boolean): Promise<boolean> {
		if (this.shutdown.signal.aborted || !this.transport) {
			return Promise.resolve(false);
		}
		if (this.pending) {
			return this.pending;
		}
		try {
			if (this.transport.available?.() === false && !(force && this.transport.reconnect)) {
				this.state = this.negotiated ? 'degraded' : 'idle';
				return Promise.resolve(false);
			}
		} catch (error) {
			this.disconnected(error);
			return Promise.resolve(false);
		}
		if (!force && this.active && Date.now() - (this.lastOkAt ?? 0) < LEASE_GUARD_MS) {
			return Promise.resolve(true);
		}
		this.pending = this.hello(this.transport, force).finally(() => {
			this.pending = undefined;
		});
		return this.pending;
	}

	private async hello(transport: HostTransport, force: boolean): Promise<boolean> {
		const signal = this.shutdown.signal;
		if (!force && this.active) {
			try {
				const response = await sendRpc(transport, this.connectionId, 'bridge.ping', undefined, { signal, timeoutMs: PING_TIMEOUT_MS });
				if (response.ok) {
					this.lastOkAt = Date.now();
					return true;
				}
			} catch {
				// A cold lease can expire while the machine sleeps. Try one new hello.
			}
		}
		if (signal.aborted) {
			return false;
		}
		const restore = force || Boolean(this.negotiated) || this.state === 'degraded';
		this.state = 'connecting';
		try {
			const params = transport.hello?.() ?? { clientVersion: '0.0.0' };
			const response = await sendRpc(transport, this.connectionId, 'bridge.hello', params, { signal, restore });
			if (signal.aborted) {
				return false;
			}
			if (!response.ok) {
				throw new ModelError(response.error.code === 'protocol_mismatch' ? 'protocol' : 'transport', response.error.message);
			}
			const result = response.result as HelloResult;
			if (result?.protocol !== PROTOCOL_VERSION || result.connectionId !== this.connectionId
				|| typeof result.localVersion !== 'string'
				|| ![result.maxBodyBytes, result.maxBatchEvents, result.waitMs].every((n) => Number.isSafeInteger(n) && n > 0)
				|| !Array.isArray(result.capabilities) || !hasCapability(result, 'model.v1')) {
				throw new ModelError('protocol', `Model host must support protocol ${PROTOCOL_VERSION} and model.v1`);
			}
			if (this.negotiated) {
				this.reconnects += 1;
			}
			this.negotiated = result;
			this.lastOkAt = Date.now();
			this.state = 'ready';
			this.lastError = undefined;
			this.log?.(`Model host ${this.hostId} connected (${result.localVersion}, reconnects ${this.reconnects})`);
			return true;
		} catch (error) {
			this.disconnected(error);
			return false;
		}
	}

	private disconnected(error: unknown): void {
		if (this.shutdown.signal.aborted) {
			return;
		}
		this.state = error instanceof HostTransportMissingError ? 'missing'
			: error instanceof ModelError && error.code === 'protocol' ? 'incompatible' : 'degraded';
		this.lastError = messageOf(error);
	}

	/** Retry only discovery. Once an RPC may have run, a caller must explicitly resume. */
	private async ready(method: keyof ModelCalls, signal: AbortSignal): Promise<{ hello: HelloResult; transport: HostTransport }> {
		if (signal.aborted) {
			throw cancellation(signal);
		}
		let ready = await waitForSignal(this.check(), signal);
		if (!ready && this.negotiated && this.state === 'degraded' && this.reconnectWaitMs && method !== 'model.catalog') {
			const deadline = AbortSignal.timeout(this.reconnectWaitMs);
			const waiting = AbortSignal.any([signal, deadline]);
			try {
				while (!ready && this.state === 'degraded') {
					await delay(200, undefined, { signal: waiting });
					ready = await waitForSignal(this.check(), waiting);
				}
			} catch (error) {
				if (!waiting.aborted) {
					throw error;
				}
			}
		}
		if (signal.aborted) {
			throw cancellation(signal);
		}
		const outcome = method === 'model.next' ? 'unknown' : 'not-sent';
		if (!ready || !this.negotiated || !this.transport) {
			throw new ModelBridgePausedError(outcome, this.lastError ?? 'Local model host is not available',
				this.state === 'incompatible' ? 'protocol' : 'transport');
		}
		const capability = method === 'model.catalog' ? 'model.v1'
			: method === 'model.complete' || method === 'model.completeQuiet' ? 'model.complete' : 'model.streaming';
		if (!hasCapability(this.negotiated, capability)) {
			throw new ModelBridgePausedError(outcome, `Model host does not support ${capability}`, 'protocol');
		}
		return { hello: this.negotiated, transport: this.transport };
	}

	async catalog(options: { refresh?: boolean } = {}, signal?: AbortSignal): Promise<ModelCatalogResult> {
		const active = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
		const result = await this.call('model.catalog', { refresh: options.refresh }, active, 60_000);
		if (!Array.isArray(result?.choices) || !result.profiles || typeof result.profiles !== 'object'
			|| Array.isArray(result.profiles) || result.choices.some((row) => typeof row?.id !== 'string' || !row.id
				|| typeof row.label !== 'string' || typeof row.needsKey !== 'boolean')) {
			throw new ModelError('protocol', 'Invalid model catalog');
		}
		return result;
	}

	/** A per-message timeout alone cannot bound a host that keeps returning empty batches. */
	private async request<T>(ctx: InvocationContext, run: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T> {
		const timeout = Math.min(timeoutMs ?? PROTOCOL_LIMITS.maxRequestMs, PROTOCOL_LIMITS.maxRequestMs);
		if (!Number.isFinite(timeout) || timeout < 0) {
			throw new ModelError('invalid_request', 'Invalid model deadline');
		}
		const deadline = new AbortController();
		const timer = setTimeout(() => {
			const error = new ModelBridgePausedError('unknown', 'Model request timed out', 'timeout');
			this.disconnected(error);
			deadline.abort(error);
		}, timeout);
		try {
			return await run(AbortSignal.any([ctx.signal, this.shutdown.signal, deadline.signal]));
		} finally {
			clearTimeout(timer);
		}
	}

	chat(request: ChatRequest): Promise<ChatResult> {
		return this.request(request.ctx, (signal) => this.stream(request, signal));
	}

	private async stream(request: ChatRequest, signal: AbortSignal): Promise<ChatResult> {
		const { hello } = await this.ready('model.start', signal);
		const context = contextOf(request.ctx);
		let start: ModelStartParams = {
			model: request.model,
			messages: request.messages,
			tools: request.tools,
			options: request.options,
			context,
		};
		const payload = JSON.stringify(start);
		const bytes = Buffer.byteLength(payload);
		if (bytes > Math.min(hello.maxBodyBytes, PROTOCOL_LIMITS.maxBodyBytes)) {
			throw new ModelError('invalid_request', 'Model request exceeds the payload limit');
		}
		if (bytes > PROTOCOL_LIMITS.maxChunkBytes) {
			const opened = await this.call('model.open', {}, signal);
			if (typeof opened?.bufferId !== 'string' || !opened.bufferId) {
				throw new ModelBridgePausedError('not-sent', 'Model host did not return a buffer id', 'protocol');
			}
			const { bufferId } = opened;
			const chunks = splitUtf8(payload, PROTOCOL_LIMITS.maxChunkBytes);
			const upload = new AbortController();
			const uploading = AbortSignal.any([signal, upload.signal]);
			try {
				await mapPool(chunks.length, 4, (index) => this.call('model.chunk', { bufferId, index, data: chunks[index] }, uploading));
			} catch (error) {
				upload.abort();
				throw error;
			}
			start = { model: request.model, messages: [], tools: [], context, bufferId };
		}
		const opened = await this.call('model.start', start, signal);
		if (typeof opened?.streamId !== 'string' || !opened.streamId) {
			throw new ModelBridgePausedError('unknown', 'Model host did not return a stream id', 'protocol');
		}
		const { streamId } = opened;
		if (this.running.has(streamId) || this.completing.has(streamId)) {
			throw new ModelBridgePausedError('unknown', 'Model host returned an active stream id', 'protocol');
		}
		this.running.add(streamId);
		const waitMs = Math.min(hello.waitMs, PROTOCOL_LIMITS.waitMs);
		const maxEvents = Math.min(hello.maxBatchEvents, PROTOCOL_LIMITS.maxBatchEvents);
		try {
			for (;;) {
				const next = await this.call('model.next', { streamId, waitMs }, signal, waitMs + 9_000);
				if (!Array.isArray(next?.events) || next.events.length > maxEvents || typeof next.done !== 'boolean') {
					throw new ModelBridgePausedError('unknown', 'Invalid model stream batch', 'protocol');
				}
				for (const event of next.events) {
					if (signal.aborted) {
						throw cancellation(signal);
					}
					if (typeof event?.type !== 'string' || (event.type === 'usage' && !validUsage(event.usage))) {
						throw new ModelBridgePausedError('unknown', 'Invalid model stream event', 'protocol');
					}
					request.onEvent?.(event);
				}
				if (signal.aborted) {
					throw cancellation(signal);
				}
				if (next.error) {
					throw new ModelBridgePausedError('unknown', next.error.message);
				}
				if (next.done) {
					if (typeof next.result?.message?.content !== 'string' || !Array.isArray(next.result.toolCalls)
						|| (next.result.usage !== undefined && !validUsage(next.result.usage))) {
						throw new ModelBridgePausedError('unknown', 'Model stream ended without a result', 'protocol');
					}
					this.running.delete(streamId);
					return next.result;
				}
			}
		} finally {
			if (this.running.delete(streamId)) {
				void this.cancel(streamId);
			}
		}
	}

	complete(call: CompleteCall): Promise<string> {
		return this.completeCall('model.complete', call);
	}

	completeQuiet(call: QuietCall): Promise<string> {
		return this.completeCall('model.completeQuiet', call);
	}

	private async completeCall(method: 'model.complete' | 'model.completeQuiet', call: CompleteCall | QuietCall): Promise<string> {
		const { ctx, onUsage, model, system, prompt, options, timeoutMs, rejectReasoningOnly } = call;
		const requestId = ctx.requestId || randomUUID();
		if (this.completing.has(requestId) || this.running.has(requestId)) {
			throw new ModelError('invalid_request', 'A completion with this request id is already running');
		}
		const context = { ...contextOf(ctx), requestId };
		const params = {
			model, system, prompt, options, timeoutMs, rejectReasoningOnly, context, requestId,
			...('maxTokens' in call ? { maxTokens: call.maxTokens, thinkingMaxTokens: call.thinkingMaxTokens } : {}),
		};
		this.completing.add(requestId);
		try {
			const result = await this.request(ctx, (signal) => this.call(method, params, signal, PROTOCOL_LIMITS.maxRequestMs), timeoutMs);
			if (typeof result?.text !== 'string'
				|| (result.usage !== undefined && (!Array.isArray(result.usage) || !result.usage.every(validUsage)))) {
				throw new ModelBridgePausedError('unknown', 'Invalid completion result', 'protocol');
			}
			for (const usage of result.usage ?? []) {
				onUsage?.(usage);
			}
			return result.text;
		} finally {
			this.completing.delete(requestId);
			if (this.running.delete(requestId)) {
				void this.cancel(requestId);
			}
		}
	}

	private async call<M extends keyof ModelCalls>(
		method: M, params: ModelCalls[M][0], signal: AbortSignal, timeoutMs?: number,
	): Promise<ModelCalls[M][1]> {
		const outcome = method === 'model.start' || method === 'model.next' || method === 'model.complete' || method === 'model.completeQuiet'
			? 'unknown' : 'not-sent';
		for (let attempt = 0; ; attempt += 1) {
			const { hello, transport } = await this.ready(method, signal);
			if ('requestId' in params) {
				if (Buffer.byteLength(JSON.stringify(params)) > Math.min(hello.maxBodyBytes, PROTOCOL_LIMITS.maxBodyBytes)) {
					throw new ModelError('invalid_request', 'Model request exceeds the payload limit');
				}
				this.running.add(params.requestId);
			}
			let response: RpcResponse;
			try {
				response = await sendRpc(transport, this.connectionId, method, params, {
					signal,
					timeoutMs,
					onLateStart: method === 'model.start' ? (id) => {
						if (!this.shutdown.signal.aborted) {
							void this.cancel(id);
						}
					} : undefined,
				});
			} catch (error) {
				if (signal.aborted) {
					throw cancellation(signal);
				}
				this.disconnected(error);
				const code = error instanceof ModelError && (error.code === 'timeout' || error.code === 'protocol') ? error.code : 'transport';
				const notSent = method !== 'model.next' && (error instanceof HostTransportMissingError
					|| (error instanceof ModelError && error.outcome === 'not-sent'));
				throw new ModelBridgePausedError(notSent ? 'not-sent' : outcome, messageOf(error), code);
			}
			// An acknowledged completion, including a refusal, no longer needs cancellation.
			// A late cancel could otherwise terminate a later attempt reusing the context.
			if ('requestId' in params) {
				this.running.delete(params.requestId);
			}
			if (response.ok) {
				this.lastOkAt = Date.now();
				return response.result as ModelCalls[M][1];
			}
			const { code, message, retryable } = response.error;
			if (code === 'connection_closed') {
				// v3 rejects a missing lease before dispatch. This is the only safe replay.
				this.disconnected(new Error(message));
				if (!attempt) {
					continue;
				}
				throw new ModelBridgePausedError(method === 'model.next' ? 'unknown' : 'not-sent', message);
			}
			if (code === 'aborted') {
				throw new ModelError('aborted', message);
			}
			if (code === 'timeout' || code === 'transport' || code === 'internal' || (method === 'model.next' && /unknown model stream/i.test(message))) {
				throw new ModelBridgePausedError(outcome, message, code === 'timeout' ? 'timeout' : 'transport');
			}
			throw new RpcRemoteError(code, message, retryable);
		}
	}

	/** Cleanup must never wait for a reconnect, create a new lease, or mask a caller's error. */
	private async cleanup(method: 'model.cancel' | 'bridge.close', params?: unknown): Promise<void> {
		if (!this.transport) {
			return;
		}
		try {
			await sendRpc(this.transport, this.connectionId, method, params, { timeoutMs: 1_000 });
		} catch {
			// A disconnected host reclaims this lease itself.
		}
	}

	private cancel(streamId: string): Promise<void> {
		return this.cleanup('model.cancel', { streamId });
	}

	dispose(): Promise<void> {
		return this.closing ??= this.close();
	}

	private async close(): Promise<void> {
		const opened = Boolean(this.negotiated || this.pending);
		this.shutdown.abort();
		this.state = 'idle';
		try {
			this.stopWatching?.();
		} finally {
			const running = [...this.running];
			this.running.clear();
			await Promise.all(running.map((id) => this.cancel(id)));
			if (opened) {
				await this.cleanup('bridge.close');
			}
			await this.transport?.dispose?.();
		}
	}
}

function splitUtf8(text: string, maxBytes: number): string[] {
	const buffer = Buffer.from(text, 'utf8');
	const chunks: string[] = [];
	let offset = 0;
	while (offset < buffer.length) {
		let end = Math.min(offset + maxBytes, buffer.length);
		while (end > offset && end < buffer.length && (buffer[end]! & 0xc0) === 0x80) {
			end -= 1;
		}
		if (end === offset) {
			end = Math.min(offset + maxBytes, buffer.length);
		}
		chunks.push(buffer.subarray(offset, end).toString('utf8'));
		offset = end;
	}
	return chunks;
}

async function mapPool(count: number, limit: number, worker: (index: number) => Promise<unknown>): Promise<void> {
	let next = 0;
	const run = async (): Promise<void> => {
		while (next < count) {
			const index = next;
			next += 1;
			await worker(index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, count) }, () => run()));
}

declare module 'cordis' {
	interface Context {
		localModelClient: ModelBridgeClient;
	}
}

export function createModelBridgePlugin(transport?: HostTransport, options?: ModelBridgeOptions) {
	function localModelClient(ctx: Context): void {
		const client = new ModelBridgeClient(transport, options, (line) => ctx.log.message(line));
		ctx.provide('localModelClient', client);
		ctx.effect(() => () => client.dispose());
	}
	localModelClient.inject = ['log'];
	return localModelClient;
}

export const localModelClientPlugin = createModelBridgePlugin();
