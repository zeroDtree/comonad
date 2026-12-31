// SPDX-License-Identifier: AGPL-3.0-only
import type { HelloParams, RpcRequest, RpcResponse } from '@comonad/protocol';

/**
 * One connection to a model host. The bridge owns RPC ids, deadlines and lease renewal.
 * A transport must dispatch each request at most once, even if its response is lost.
 */
export interface HostTransport {
	/** Stable within a harness. The id "runtime" is reserved for in-process models. */
	readonly hostId: string;
	invoke(request: RpcRequest, signal: AbortSignal): Promise<RpcResponse>;
	/** Optional discovery and lifecycle hooks for interactive or reconnectable hosts. */
	available?(): boolean;
	hello?(): HelloParams;
	onWake?(check: () => void): () => void;
	/** Restore a dropped connection. Keep an existing healthy connection open. */
	reconnect?(signal: AbortSignal): Promise<void>;
	dispose?(): void | Promise<void>;
}

/** The adapter could establish that no endpoint is installed on this host. */
export class HostTransportMissingError extends Error {
	override readonly name = 'HostTransportMissingError';
}
