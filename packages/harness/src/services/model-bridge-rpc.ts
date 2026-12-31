// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { ModelError } from '@comonad/model';
import { PROTOCOL_VERSION, type ModelStartResult, type RpcMethod, type RpcRequest, type RpcResponse } from '@comonad/protocol';
import type { HostTransport } from '../contracts/host-transport';

/** A host may resume explicitly. Only a proven refusal before dispatch permits fallback. */
export class ModelBridgePausedError extends ModelError {
	declare readonly outcome: 'not-sent' | 'unknown';

	constructor(
		outcome: 'not-sent' | 'unknown',
		message: string,
		code: 'transport' | 'timeout' | 'protocol' = 'transport',
	) {
		const instructions = outcome === 'unknown'
			? 'The model may have received the request. Check the result before resuming.'
			: 'Reconnect the model host or choose another model, then resume.';
		super(code, `${message.replace(/\.$/, '')}. ${instructions}`, { outcome, retryable: false });
		this.name = 'ModelBridgePausedError';
	}
}

export function cancellation(signal: AbortSignal): ModelError {
	return signal.reason instanceof ModelError
		? signal.reason
		: new ModelError('aborted', 'Model request cancelled', { cause: signal.reason });
}

/** Stop waiting for shared work without cancelling another caller's lease. */
export function waitForSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const abort = (): void => reject(cancellation(signal));
		if (signal.aborted) {
			abort();
		} else {
			signal.addEventListener('abort', abort, { once: true });
		}
		pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
	});
}

export interface RpcOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	restore?: boolean;
	/** An uncancellable command can return a newly allocated stream after the caller left. */
	onLateStart?(streamId: string): void;
}

/** Send one envelope. Even a transport that cannot honour AbortSignal has a hard deadline. */
export async function sendRpc(
	transport: HostTransport,
	connectionId: string,
	method: RpcMethod,
	params: unknown,
	options: RpcOptions,
): Promise<RpcResponse> {
	const request: RpcRequest = {
		protocol: PROTOCOL_VERSION,
		connectionId,
		requestId: randomUUID(),
		method,
		params,
	};
	const deadline = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
	const timer = setTimeout(() => {
		deadline.abort(new ModelError('timeout', `Model host did not answer ${method} in time`, { retryable: false }));
	}, options.timeoutMs ?? 5_000);
	try {
		if (signal.aborted) {
			throw cancellation(signal);
		}
		if (options.restore && transport.reconnect) {
			await waitForSignal(transport.reconnect(signal), signal);
		}
		if (signal.aborted) {
			throw cancellation(signal);
		}
		const pending = transport.invoke(request, signal).then((response) => {
			if (response?.protocol !== PROTOCOL_VERSION || response.requestId !== request.requestId
				|| typeof response.ok !== 'boolean' || (response.ok ? !('result' in response)
					: typeof response.error?.message !== 'string' || typeof response.error.code !== 'string')) {
				throw new ModelError('protocol', `Invalid or mismatched response to ${method}`);
			}
			return response;
		});
		try {
			return await waitForSignal(pending, signal);
		} catch (error) {
			if (signal.aborted && options.onLateStart) {
				// Cover a response arriving either side of the cancellation microtask.
				void pending.then((response) => {
					const id = response.ok && (response.result as ModelStartResult | undefined)?.streamId;
					if (typeof id === 'string' && id) {
						options.onLateStart?.(id);
					}
				}).catch(() => undefined);
			}
			throw error;
		}
	} finally {
		clearTimeout(timer);
	}
}
