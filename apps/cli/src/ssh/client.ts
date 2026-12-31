// SPDX-License-Identifier: AGPL-3.0-only
import { connect } from 'node:tls';
import type { HostTransport } from '@comonad/harness';
import { PROTOCOL_VERSION, type RpcResponse } from '@comonad/protocol';
import { portNumber, readBootstrap } from './bootstrap';
import { HANDSHAKE_MS, IDENTITY, LOOPBACK, TLS_OPTIONS } from './connection';
import { IDLE_MS, MAX_PENDING, receive, send } from './frames';

interface Pending {
	resolve(response: RpcResponse): void;
	reject(error: Error): void;
}

export interface ConnectOptions {
	input?: NodeJS.ReadableStream;
	port?: number;
	signal?: AbortSignal;
	clientVersion?: string;
}

function deadline(signal: AbortSignal | undefined, ms: number): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Connect exactly once. A broken tunnel requires a fresh credential and explicit resumption. */
export async function connectSshBridge(options: ConnectOptions = {}): Promise<HostTransport> {
	const { key, port } = await readBootstrap(options.input ?? process.stdin, deadline(options.signal, 30_000));
	try {
		const handshake = deadline(options.signal, HANDSHAKE_MS);
		handshake.throwIfAborted();
		const socket = connect({
			...TLS_OPTIONS,
			host: LOOPBACK,
			port: portNumber(options.port ?? port),
			ca: [],
			pskCallback: () => ({ identity: IDENTITY, psk: key }),
		});
		const pending = new Map<string, Pending>();
		const dispose = () => { socket.destroy(); };
		socket.on('error', dispose);
		socket.setTimeout(IDLE_MS, dispose);
		options.signal?.addEventListener('abort', dispose, { once: true });
		await new Promise<void>((resolve, reject) => {
			let ready = false;
			handshake.addEventListener('abort', dispose, { once: true });
			socket.once('close', () => {
				handshake.removeEventListener('abort', dispose);
				options.signal?.removeEventListener('abort', dispose);
				if (!ready) {
					reject(new Error('SSH bridge unavailable or authentication failed'));
				}
				for (const call of pending.values()) {
					call.reject(new Error('SSH bridge disconnected'));
				}
				pending.clear();
			});
			receive(socket, value => {
				// Require a server acknowledgement. TLS clients can finish their side
				// of the handshake before the server consumes the single-use key.
				if (!ready) {
					if (!socket.isSessionReused() || !socket.authorized || (value as { ready?: unknown })?.ready !== true) {
						return dispose();
					}
					handshake.removeEventListener('abort', dispose);
					ready = true;
					return resolve();
				}
				const response = value as RpcResponse;
				const call = pending.get(response?.requestId);
				if (!call || response.protocol !== PROTOCOL_VERSION || typeof response.ok !== 'boolean') {
					return dispose();
				}
				pending.delete(response.requestId);
				call.resolve(response);
			});
		});
		return {
			hostId: 'ssh',
			hello: () => ({ clientVersion: options.clientVersion ?? '0.0.0' }),
			available: () => !socket.destroyed,
			async invoke(request, signal) {
				signal.throwIfAborted();
				if (socket.destroyed) {
					throw new Error('SSH bridge disconnected');
				}
				if (pending.size >= MAX_PENDING || pending.has(request.requestId)) {
					throw new Error('SSH bridge request limit or duplicate request');
				}
				// The bridge cancels model RPCs and releases late stream starts. Keep
				// correlating the reply after a local abort so it can do both.
				send(socket, request);
				return new Promise<RpcResponse>((resolve, reject) => pending.set(request.requestId, { resolve, reject }));
			},
			dispose,
		};
	} finally {
		key.fill(0);
	}
}
