// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import type { UsageRecord } from '@comonad/model';
import {
	CAPABILITIES,
	PROTOCOL_LIMITS as limits,
	PROTOCOL_VERSION as protocol,
	hasValidParams,
	isRpcId,
	isRpcMethod,
	isRpcRequest,
	type HelloResult,
	type ModelCompleteParams,
	type ModelCompleteQuietParams,
	type ModelCompleteResult,
	type RpcCall,
	type RpcRequest,
	type RpcResponse,
} from '@comonad/protocol';
import type { ModelHost } from '../model-host';
import { RpcFault, wireError } from './errors';
import { Lease, type Peer } from './lease';
import { ModelStream } from './stream';

export interface RpcServerOptions {
	host: Pick<ModelHost, 'catalog' | 'chat' | 'complete' | 'completeQuiet'>;
	localVersion: string;
	connectionTtlMs?: number;
	log?: (line: string) => void;
}

export interface RpcChannel {
	handle(value: unknown): Promise<RpcResponse>;
	dispose(): void;
}

function requestOf(value: unknown): RpcCall {
	if (!isRpcRequest(value)) {
		if (value && typeof value === 'object' && 'protocol' in value && value.protocol !== protocol) {
			throw new RpcFault('protocol_mismatch', 'protocol ' + protocol + ' required');
		}
		if (value && typeof value === 'object' && 'method' in value && !isRpcMethod(value.method)) {
			throw new RpcFault('method_not_found', 'unknown model method');
		}
		throw new RpcFault('invalid_request', 'invalid RPC request');
	}
	if (!hasValidParams(value)) {
		throw new RpcFault('invalid_request', 'invalid RPC parameters');
	}
	if (value.method === 'model.start' || value.method === 'model.complete' || value.method === 'model.completeQuiet') {
		let bytes: number;
		try {
			bytes = Buffer.byteLength(JSON.stringify(value.params));
		} catch {
			throw new RpcFault('invalid_request', 'invalid model request JSON');
		}
		if (bytes > limits.maxBodyBytes) {
			throw new RpcFault('request_limit', 'model request exceeds the payload limit');
		}
	}
	return value;
}

/** Shared v3 endpoint. SSH authenticates the socket before allocating its channel. */
export class RpcServer implements RpcChannel {
	private readonly connections = new Map<string, Lease>();
	private readonly cleanupTimer: NodeJS.Timeout;
	private readonly ttl: number;
	private closed = false;

	constructor(private readonly options: RpcServerOptions) {
		this.ttl = options.connectionTtlMs ?? 45_000;
		if (!Number.isSafeInteger(this.ttl) || this.ttl < 1) {
			throw new RangeError('invalid model connection lifetime');
		}
		this.cleanupTimer = setInterval(() => this.cleanup(), Math.min(this.ttl, 15_000));
		this.cleanupTimer.unref();
	}

	/** Allocate one per authenticated socket. The first valid hello binds its identity. */
	bind(): RpcChannel {
		const peer: Peer = { closed: false };
		return {
			handle: (value) => this.dispatch(value, peer),
			dispose: () => {
				peer.closed = true;
				if (peer.id && this.connections.get(peer.id)?.peer === peer) {
					this.close(peer.id);
				}
			},
		};
	}

	/** Trusted, multiplexed command bridge only. Socket transports must use bind(). */
	handle(value: unknown): Promise<RpcResponse> {
		return this.dispatch(value);
	}

	private async dispatch(value: unknown, peer?: Peer): Promise<RpcResponse> {
		let requestId = 'unknown';
		let request: RpcRequest | undefined;
		try {
			if (value && typeof value === 'object' && 'requestId' in value && isRpcId(value.requestId)) {
				requestId = value.requestId;
			}
			const call = requestOf(value);
			request = call;
			const id = call.connectionId;
			let lease = this.connections.get(id);
			if (lease && this.expired(lease)) {
				this.close(id);
				lease = undefined;
			}
			if (this.closed || peer?.closed || (peer?.id && peer.id !== id) || (lease && lease.peer !== peer)) {
				throw new RpcFault('connection_closed', 'connection is not open');
			}
			if (call.method === 'bridge.hello') {
				return { protocol, requestId, ok: true, result: this.hello(id, lease, peer) };
			}
			// Only a refusal before dispatch may be returned as connection_closed: a client
			// may re-hello and safely retry it. A later disconnect aborts the request instead.
			if (!lease) {
				throw new RpcFault('connection_closed', 'connection is not open');
			}
			lease.inFlight++;
			try {
				const result = await this.execute(call, lease);
				return { protocol, requestId, ok: true, result };
			} finally {
				lease.inFlight--;
				lease.lastSeen = Date.now();
			}
		} catch (error) {
			const { code, message } = wireError(error);
			this.options.log?.('request ' + (request?.method ?? 'invalid') + ' failed: ' + code);
			return { protocol, requestId, ok: false, error: { code, message } };
		}
	}

	private hello(id: string, lease?: Lease, peer?: Peer): HelloResult {
		if (lease) {
			lease.lastSeen = Date.now();
		} else {
			this.cleanup();
			if (this.connections.size >= limits.maxConnections) {
				throw new RpcFault('request_limit', 'connection limit reached');
			}
			if (peer) {
				peer.id = id;
			}
			this.connections.set(id, new Lease(peer));
		}
		this.options.log?.('hello (' + this.connections.size + ' connections)');
		return {
			protocol,
			localVersion: this.options.localVersion,
			connectionId: id,
			capabilities: [...CAPABILITIES],
			maxBodyBytes: limits.maxBodyBytes,
			maxBatchBytes: limits.maxBatchBytes,
			maxBatchEvents: limits.maxBatchEvents,
			waitMs: limits.waitMs,
		};
	}

	private execute(call: RpcCall, lease: Lease): unknown {
		switch (call.method) {
			case 'bridge.ping':
				return { ok: true, protocol };
			case 'bridge.close':
				this.close(call.connectionId);
				return { ok: true, protocol };
			case 'model.open':
				return lease.open();
			case 'model.chunk': {
				let available: number = limits.maxBufferedBytes;
				for (const other of this.connections.values()) {
					available -= other.buffered;
				}
				lease.chunk(call.params, available);
				return { ok: true };
			}
			case 'model.next':
				return lease.next(call.params);
			case 'model.cancel':
				lease.cancel(call.params.streamId);
				return { ok: true };
			case 'model.catalog':
				this.checkCapacity(lease);
				return lease.run(randomUUID(), async (signal) => {
					const catalog = await this.options.host.catalog({ refresh: call.params?.refresh, signal });
					return bounded(catalog);
				});
			case 'model.start': {
				this.checkCapacity(lease);
				const input = lease.startParams(call.params);
				lease.reserve(call.requestId);
				const streamId = randomUUID();
				lease.streams.set(streamId, new ModelStream(this.options.host, input));
				return { streamId };
			}
			case 'model.complete':
			case 'model.completeQuiet':
				this.checkCapacity(lease);
				lease.reserve(call.requestId);
				return this.complete(lease, call.params);
		}
	}

	private checkCapacity(lease: Lease): void {
		let total = 0;
		for (const other of this.connections.values()) {
			total += other.active;
		}
		if (lease.active >= limits.maxConcurrentStreams || total >= limits.maxActiveModels) {
			throw new RpcFault('request_limit', 'concurrent model request limit reached');
		}
	}

	private complete(lease: Lease, params: ModelCompleteParams | ModelCompleteQuietParams): Promise<ModelCompleteResult> {
		return lease.run(params.requestId, async (signal) => {
			const usage: UsageRecord[] = [];
			const call = {
				model: params.model,
				system: params.system,
				prompt: params.prompt,
				options: params.options,
				timeoutMs: Math.min(params.timeoutMs ?? limits.maxRequestMs, limits.maxRequestMs),
				rejectReasoningOnly: params.rejectReasoningOnly,
				ctx: { ...params.context, signal },
				onUsage: (record: UsageRecord) => usage.push(record),
			};
			const text = 'maxTokens' in params
				? await this.options.host.completeQuiet({ ...call, maxTokens: params.maxTokens, thinkingMaxTokens: params.thinkingMaxTokens })
				: await this.options.host.complete(call);
			return bounded({ text, ...(usage.length ? { usage } : {}) });
		}, params.timeoutMs);
	}

	private expired(lease: Lease): boolean {
		return !lease.inFlight && Date.now() - lease.lastSeen > this.ttl;
	}

	private cleanup(): void {
		const cutoff = Date.now() - this.ttl;
		for (const [id, lease] of this.connections) {
			if (this.expired(lease)) {
				this.close(id);
				this.options.log?.('connection ttl-expired');
			} else {
				lease.expire(cutoff);
			}
		}
	}

	private close(id: string): void {
		const lease = this.connections.get(id);
		this.connections.delete(id);
		lease?.dispose();
	}

	dispose(): void {
		clearInterval(this.cleanupTimer);
		this.closed = true;
		for (const id of this.connections.keys()) {
			this.close(id);
		}
	}
}

function bounded<T>(result: T): T {
	if (Buffer.byteLength(JSON.stringify(result)) > limits.maxBodyBytes) {
		throw new RpcFault('stream_limit_exceeded', 'model response exceeds the payload limit');
	}
	return result;
}
