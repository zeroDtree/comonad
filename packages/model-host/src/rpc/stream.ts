// SPDX-License-Identifier: AGPL-3.0-only
import type { ChatResult, RuntimeStreamEvent } from '@comonad/model';
import { PROTOCOL_LIMITS as limits, type ModelNextParams, type ModelNextResult, type ModelStartParams } from '@comonad/protocol';
import type { ModelHost } from '../model-host';
import { RpcFault, wireError } from './errors';

/** A single-consumer queue. Every terminal path unblocks the outstanding long poll. */
export class ModelStream {
	private readonly controller = new AbortController();
	private readonly queue: { event: RuntimeStreamEvent; bytes: number }[] = [];
	private readonly deadline: NodeJS.Timeout;
	private queuedBytes = 0;
	private totalBytes = 0;
	private result?: ChatResult;
	private resultBytes = 0;
	private error?: RpcFault;
	private wake?: () => void;
	lastSeen = Date.now();

	constructor(host: Pick<ModelHost, 'chat'>, input: ModelStartParams) {
		this.deadline = setTimeout(() => this.stop(new RpcFault('timeout', 'stream timed out')), limits.maxRequestMs);
		this.deadline.unref();
		void this.run(host, input);
	}

	private async run(host: Pick<ModelHost, 'chat'>, input: ModelStartParams): Promise<void> {
		try {
			const result = await host.chat({
				model: input.model,
				messages: input.messages,
				tools: input.tools,
				options: input.options,
				ctx: { ...input.context, signal: this.controller.signal },
				onEvent: (event) => this.enqueue(event),
			});
			if (this.error) {
				return;
			}
			this.resultBytes = Buffer.byteLength(JSON.stringify(result));
			if (this.resultBytes > limits.maxBodyBytes || this.resultBytes + this.totalBytes > limits.maxStreamBytes) {
				throw new RpcFault('stream_limit_exceeded', 'model response exceeds the payload limit');
			}
			this.result = result;
		} catch (error) {
			this.stop(wireError(error));
		} finally {
			clearTimeout(this.deadline);
			this.wake?.();
		}
	}

	private enqueue(event: RuntimeStreamEvent): void {
		if (this.error || this.result) {
			return;
		}
		const bytes = Buffer.byteLength(JSON.stringify(event));
		if (bytes > limits.maxEventBytes || this.totalBytes + bytes > limits.maxStreamBytes) {
			this.stop(new RpcFault('stream_limit_exceeded', 'stream exceeds the payload limit'));
			return;
		}
		if (bytes + 2 > limits.maxBatchBytes && (event.type === 'text' || event.type === 'reasoning')) {
			// A single provider delta can span batches. Split only additive text, preserving Unicode.
			const slice = Math.floor(limits.maxBatchBytes / 8);
			for (let i = 0; i < event.text.length && !this.error;) {
				let end = Math.min(i + slice, event.text.length);
				if (end < event.text.length && /[\uD800-\uDBFF]/.test(event.text[end - 1])) {
					end--;
				}
				this.enqueue({ type: event.type, text: event.text.slice(i, end) });
				i = end;
			}
			return;
		}
		if (bytes + 2 > limits.maxBatchBytes || this.queue.length >= limits.maxQueueEvents || this.queuedBytes + bytes > limits.maxQueueBytes) {
			this.stop(new RpcFault('stream_limit_exceeded', 'stream queue limit reached'));
			return;
		}
		this.totalBytes += bytes;
		this.queuedBytes += bytes;
		this.queue.push({ event, bytes });
		this.wake?.();
	}

	polling = false;

	async next(params: ModelNextParams): Promise<ModelNextResult> {
		this.lastSeen = Date.now();
		const waitMs = Math.min(params.waitMs ?? limits.waitMs, limits.waitMs);
		if (waitMs && !this.queue.length && !this.result && !this.error) {
			await new Promise<void>((resolve) => {
				const timeout = setTimeout(resolve, waitMs);
				this.wake = () => {
					clearTimeout(timeout);
					resolve();
				};
			});
			this.wake = undefined;
		}
		if (this.error) {
			throw this.error;
		}
		const maxBytes = Math.min(params.maxBytes ?? limits.maxBatchBytes, limits.maxBatchBytes);
		const maxEvents = Math.min(params.maxEvents ?? limits.maxBatchEvents, limits.maxBatchEvents);
		const events: RuntimeStreamEvent[] = [];
		let bytes = 2; // JSON array delimiters.
		while (this.queue.length && events.length < maxEvents) {
			const entry = this.queue[0];
			const size = entry.bytes + (events.length ? 1 : 0);
			// A client's smaller preferred batch must never strand an indivisible event.
			if (events.length && bytes + size > maxBytes) {
				break;
			}
			this.queue.shift();
			this.queuedBytes -= entry.bytes;
			bytes += size;
			events.push(entry.event);
		}
		const done = !!this.result && !this.queue.length && (!events.length || this.resultBytes + bytes <= limits.maxBodyBytes);
		return { events, done, ...(done ? { result: this.result } : {}) };
	}

	stop(fault = new RpcFault('aborted', 'stream cancelled')): void {
		if (this.error) {
			return;
		}
		clearTimeout(this.deadline);
		this.error = fault;
		this.result = undefined;
		this.queue.length = 0;
		this.controller.abort(fault);
		this.wake?.();
	}
}
