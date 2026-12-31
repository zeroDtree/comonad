// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { isModelStart, PROTOCOL_LIMITS as limits, type ModelChunkParams, type ModelNextParams, type ModelStartParams } from '@comonad/protocol';
import { RpcFault } from './errors';
import { ModelStream } from './stream';

interface Upload {
	chunks: Map<number, string>;
	bytes: number;
	lastSeen: number;
}

export interface Peer {
	closed: boolean;
	id?: string;
}

/** All IDs (including client-chosen completion IDs) are scoped to this one lease. */
export class Lease {
	private readonly uploads = new Map<string, Upload>();
	private readonly requests = new Map<string, AbortController>();
	private readonly cancelled = new Map<string, number>();
	readonly streams = new Map<string, ModelStream>();
	private readonly dispatched = new Map<string, number>();
	lastSeen = Date.now();
	inFlight = 0;
	buffered = 0;

	constructor(readonly peer?: Peer) {}

	get active(): number {
		return this.streams.size + this.requests.size;
	}

	/** Retain replay protection through the maximum request lifetime, even after a lost response. */
	reserve(requestId: string): void {
		const now = Date.now();
		for (const [id, time] of this.dispatched) {
			if (now - time <= limits.maxRequestMs) {
				break;
			}
			this.dispatched.delete(id);
		}
		if (this.dispatched.has(requestId)) {
			throw new RpcFault('invalid_request', 'duplicate model request');
		}
		if (this.dispatched.size >= 4096) {
			throw new RpcFault('request_limit', 'model request rate limit reached');
		}
		this.dispatched.set(requestId, now);
	}

	open(): { bufferId: string } {
		if (this.uploads.size >= limits.maxOpenBuffers) {
			throw new RpcFault('request_limit', 'too many open model buffers');
		}
		const bufferId = randomUUID();
		this.uploads.set(bufferId, { chunks: new Map(), bytes: 0, lastSeen: Date.now() });
		return { bufferId };
	}

	chunk({ bufferId, index, data }: ModelChunkParams, available: number): void {
		const upload = this.uploads.get(bufferId);
		if (!upload || upload.chunks.has(index)) {
			throw new RpcFault('invalid_request', 'unknown model buffer or duplicate chunk');
		}
		const bytes = Buffer.byteLength(data);
		if (bytes > limits.maxChunkBytes || this.buffered + bytes > limits.maxBodyBytes || bytes > available) {
			throw new RpcFault('request_limit', 'model upload exceeds the buffer limit');
		}
		upload.chunks.set(index, data);
		upload.bytes += bytes;
		upload.lastSeen = Date.now();
		this.buffered += bytes;
	}

	startParams(input: ModelStartParams): ModelStartParams {
		if (!input.bufferId) {
			return input;
		}
		const upload = this.uploads.get(input.bufferId);
		if (!upload) {
			throw new RpcFault('invalid_request', 'unknown model buffer');
		}
		this.uploads.delete(input.bufferId);
		this.buffered -= upload.bytes;
		const chunks: string[] = [];
		for (let i = 0; i < upload.chunks.size; i++) {
			const part = upload.chunks.get(i);
			if (part === undefined) {
				throw new RpcFault('invalid_request', 'missing model upload chunk');
			}
			chunks.push(part);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(chunks.join(''));
		} catch {
			throw new RpcFault('invalid_request', 'invalid model upload JSON');
		}
		if (!isModelStart(parsed) || parsed.bufferId || parsed.model !== input.model ||
			parsed.context.requestId !== input.context.requestId || parsed.context.conversationId !== input.context.conversationId ||
			parsed.context.turnId !== input.context.turnId) {
			throw new RpcFault('invalid_request', 'model upload does not match its envelope');
		}
		return parsed;
	}

	async next(params: ModelNextParams) {
		const id = params.streamId;
		const stream = this.streams.get(id);
		if (!stream) {
			if (this.cancelled.has(id)) {
				throw new RpcFault('aborted', 'stream cancelled');
			}
			throw new RpcFault('invalid_request', 'unknown model stream');
		}
		if (stream.polling) {
			throw new RpcFault('invalid_request', 'model stream is already being polled');
		}
		stream.polling = true;
		try {
			const batch = await stream.next(params);
			if (batch.done) {
				this.streams.delete(id);
			}
			return batch;
		} catch (error) {
			this.streams.delete(id);
			throw error;
		} finally {
			stream.polling = false;
			stream.lastSeen = Date.now();
		}
	}

	cancel(id: string): void {
		const stream = this.streams.get(id);
		if (stream) {
			stream.stop();
			this.streams.delete(id);
			// Older v3 clients poll once more after cancelling. Keep only a small tombstone.
			if (this.cancelled.size >= 64) {
				this.cancelled.delete(this.cancelled.keys().next().value!);
			}
			this.cancelled.set(id, Date.now());
			return;
		}
		const request = this.requests.get(id);
		if (request) {
			request.abort(new RpcFault('aborted', 'model request cancelled'));
		} else if (!this.cancelled.has(id)) {
			throw new RpcFault('invalid_request', 'unknown model stream');
		}
	}

	async run<T>(id: string, task: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T> {
		if (this.requests.has(id) || this.streams.has(id) || this.cancelled.has(id)) {
			throw new RpcFault('invalid_request', 'duplicate model operation');
		}
		const controller = new AbortController();
		this.requests.set(id, controller);
		const { signal } = controller;
		const timeout = setTimeout(() => controller.abort(new RpcFault('timeout', 'model request timed out')),
			Math.min(timeoutMs ?? limits.maxRequestMs, limits.maxRequestMs));
		timeout.unref();
		// Even if a transport ignores cancellation, never leave its caller waiting on a closed socket.
		let abort: () => void;
		const aborted = new Promise<never>((_, reject) => {
			abort = () => reject(signal.reason);
			signal.addEventListener('abort', abort, { once: true });
		});
		try {
			return await Promise.race([task(signal), aborted]);
		} finally {
			clearTimeout(timeout);
			signal.removeEventListener('abort', abort!);
			this.requests.delete(id);
		}
	}

	/** A busy connection may still contain abandoned uploads or streams. */
	expire(cutoff: number): void {
		for (const [id, upload] of this.uploads) {
			if (upload.lastSeen < cutoff) {
				this.buffered -= upload.bytes;
				this.uploads.delete(id);
			}
		}
		for (const [id, stream] of this.streams) {
			if (!stream.polling && stream.lastSeen < cutoff) {
				stream.stop();
				this.streams.delete(id);
			}
		}
		for (const [id, time] of this.cancelled) {
			if (time < cutoff) {
				this.cancelled.delete(id);
			}
		}
	}

	dispose(): void {
		for (const stream of this.streams.values()) {
			stream.stop();
		}
		for (const request of this.requests.values()) {
			request.abort(new RpcFault('aborted', 'model connection closed'));
		}
		this.streams.clear();
		this.requests.clear();
		this.uploads.clear();
		this.cancelled.clear();
		this.dispatched.clear();
		this.buffered = 0;
	}
}
