// SPDX-License-Identifier: AGPL-3.0-only
import { PROTOCOL_LIMITS } from '@comonad/protocol';
import type { Socket } from 'node:net';

const MAX_FRAME = PROTOCOL_LIMITS.maxBodyBytes + 64 * 1024;
export const MAX_BUFFERED = 2 * MAX_FRAME;
export const MAX_PENDING = PROTOCOL_LIMITS.maxConcurrentStreams * 4 + 8;
export const IDLE_MS = PROTOCOL_LIMITS.maxRequestMs + 30_000;

export function send(socket: Socket, value: unknown): void {
	const json = JSON.stringify(value);
	const length = Buffer.byteLength(json);
	if (length > MAX_FRAME || socket.writableLength + length + 4 > MAX_BUFFERED) {
		throw new Error('SSH bridge output limit exceeded');
	}
	const frame = Buffer.allocUnsafe(length + 4);
	frame.writeUInt32BE(length, 0);
	frame.write(json, 4, 'utf8');
	socket.write(frame);
}

/** A fixed header prevents a peer from accumulating an unlimited partial line. */
export function receive(socket: Socket, handler: (value: unknown, bytes: number) => void): void {
	const header = Buffer.alloc(4);
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let target: Buffer = header;
	let filled = 0;
	socket.on('data', (chunk: Buffer) => {
		try {
			let offset = 0;
			while (offset < chunk.length && !socket.destroyed) {
				const n = chunk.copy(target, filled, offset);
				offset += n;
				filled += n;
				if (filled < target.length) {
					continue;
				}
				if (target === header) {
					const length = header.readUInt32BE();
					if (!length || length > MAX_FRAME) {
						return socket.destroy();
					}
					target = Buffer.allocUnsafe(length);
				} else {
					handler(JSON.parse(decoder.decode(target)), target.length);
					target = header;
				}
				filled = 0;
			}
		} catch {
			// Do not echo malformed payloads or the contents of decoder exceptions.
			socket.destroy();
		}
	});
}
