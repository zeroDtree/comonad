// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { createServer, type TLSSocket } from 'node:tls';
import type { RpcChannel, RpcServer } from '@comonad/model-host';
import { isRpcRequest } from '@comonad/protocol';
import { portNumber, writeBootstrap } from './bootstrap';
import { HANDSHAKE_MS, IDENTITY, LOOPBACK, TLS_OPTIONS } from './connection';
import { IDLE_MS, MAX_BUFFERED, MAX_PENDING, receive, send } from './frames';

export interface BridgeOptions {
	bootstrapFd: number;
	port?: number;
	signal?: AbortSignal;
	ttlMs?: number;
	idleMs?: number;
}

export interface BridgeListener {
	readonly port: number;
	readonly closed: Promise<void>;
	dispose(): void;
}

function serve(socket: TLSSocket, channel: RpcChannel): void {
	const pending = new Set<string>();
	let bytes = 0;
	receive(socket, (request, length) => {
		if (!isRpcRequest(request) || pending.has(request.requestId) || pending.size >= MAX_PENDING || bytes + length > MAX_BUFFERED) {
			return socket.destroy();
		}
		bytes += length;
		pending.add(request.requestId);
		// Never block receipt of model.cancel behind a long model.next or completion.
		void channel.handle(request).then(result => {
			pending.delete(request.requestId);
			bytes -= length;
			if (!socket.destroyed) {
				send(socket, result);
			}
		}).catch(() => socket.destroy());
	});
	send(socket, { ready: true });
}

/** A listener grants exactly one authenticated transport. Reopening needs a new bootstrap. */
export async function listenSshBridge(server: Pick<RpcServer, 'bind'>, options: BridgeOptions): Promise<BridgeListener> {
	const { signal, ttlMs = 30_000, idleMs = IDLE_MS } = options;
	signal?.throwIfAborted();
	const requested = portNumber(options.port ?? 0, true);
	if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 120_000 ||
		!Number.isInteger(idleMs) || idleMs < 1 || idleMs > IDLE_MS) {
		throw new RangeError('Invalid SSH bridge lifetime');
	}
	const key = randomBytes(32);
	const peers = new Set<Socket>();
	let channel: RpcChannel | undefined;
	let active: TLSSocket | undefined;
	let expired = false;
	let stopped = false;
	let timer: NodeJS.Timeout;
	let deadline = 0;
	const accepting = () => !expired && performance.now() < deadline;
	const listener = createServer({
		...TLS_OPTIONS,
		handshakeTimeout: HANDSHAKE_MS,
		pskCallback: (_, identity) => accepting() && identity === IDENTITY ? key : null,
	});
	listener.maxConnections = 4;
	listener.on('connection', socket => {
		peers.add(socket);
		socket.once('close', () => peers.delete(socket));
		socket.on('error', () => socket.destroy());
	});
	function seal() {
		expired = true;
		key.fill(0);
		clearTimeout(timer);
		if (listener.listening) {
			listener.close();
		}
		for (const peer of peers) {
			if (!active || peer.remotePort !== active.remotePort) {
				peer.destroy();
			}
		}
	}
	function dispose() {
		if (stopped) {
			return;
		}
		stopped = true;
		signal?.removeEventListener('abort', dispose);
		channel?.dispose();
		active?.destroy();
		seal();
	}
	const closed = new Promise<void>(resolve => listener.once('close', () => {
		dispose();
		resolve();
	}));
	listener.on('secureConnection', socket => {
		if (!accepting() || !socket.isSessionReused() || socket.remoteAddress !== LOOPBACK) {
			return socket.destroy();
		}
		active = socket;
		seal();
		socket.once('close', dispose);
		socket.on('error', dispose);
		socket.setTimeout(idleMs, dispose);
		try {
			channel = server.bind();
			serve(socket, channel);
		} catch {
			dispose();
		}
	});
	try {
		listener.listen({ host: LOOPBACK, port: requested, exclusive: true });
		await once(listener, 'listening');
		listener.on('error', dispose);
		const address = listener.address();
		if (!address || typeof address === 'string' || address.address !== LOOPBACK) {
			throw new Error('Missing SSH bridge loopback address');
		}
		signal?.throwIfAborted();
		signal?.addEventListener('abort', dispose, { once: true });
		deadline = performance.now() + ttlMs;
		timer = setTimeout(dispose, ttlMs);
		await writeBootstrap(options.bootstrapFd, address.port, key);
		return { port: address.port, closed, dispose };
	} catch (error) {
		dispose();
		throw error;
	}
}
