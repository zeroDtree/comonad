// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * A deliberately small RFC 6455 server side: text frames only, masked client frames,
 * fragmentation, ping/pong/close and hard message and buffer limits. The app server
 * carries one small JSON event stream and one ping uplink; anything else is refused.
 */

export interface WebSocketHandlers {
	message?: (text: string) => void;
	close?: () => void;
}

export interface WebSocketLimits {
	/** Largest reassembled message accepted from the client. */
	maxMessageBytes?: number;
	/** Outgoing bytes the peer may fall behind by before `send` reports failure. */
	maxBufferedBytes?: number;
}

export interface WebSocketChannel {
	send(text: string): boolean;
	close(code?: number, reason?: string): void;
	readonly bufferedBytes: number;
	readonly closed: boolean;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const KEY = /^[A-Za-z0-9+/]{22}==$/;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

function header(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

export function acceptKey(key: string): string {
	return createHash('sha1').update(key + GUID).digest('base64');
}

function frameOf(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.from([0x80 | opcode, length]);
	} else if (length < 65536) {
		header = Buffer.allocUnsafe(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.allocUnsafe(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([header, payload]);
}

/**
 * Complete the opening handshake and return the channel. Returns undefined when the
 * request is not a valid v13 WebSocket upgrade; callers reject the socket themselves.
 */
export function upgradeWebSocket(
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
	handlers: WebSocketHandlers = {},
	limits: WebSocketLimits = {},
): WebSocketChannel | undefined {
	const key = header(request.headers['sec-websocket-key']);
	const version = header(request.headers['sec-websocket-version']);
	const upgrade = header(request.headers.upgrade)?.toLowerCase();
	const connection = (header(request.headers.connection) ?? '').toLowerCase().split(',').map(part => part.trim());
	if (upgrade !== 'websocket' || !connection.includes('upgrade') || version !== '13' || !key || !KEY.test(key)) {
		return undefined;
	}
	(socket as { setNoDelay?: (flag: boolean) => void }).setNoDelay?.(true);
	socket.write(
		'HTTP/1.1 101 Switching Protocols\r\n'
		+ 'Upgrade: websocket\r\n'
		+ 'Connection: Upgrade\r\n'
		+ 'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n',
	);
	return new Connection(socket, handlers, limits, head);
}

class Connection implements WebSocketChannel {
	private buffer: Buffer = Buffer.alloc(0);
	private fragments: Buffer[] = [];
	private fragmentBytes = 0;
	private isClosed = false;
	private reported = false;
	private readonly maxMessageBytes: number;
	private readonly maxBufferedBytes: number;

	constructor(
		private readonly socket: Duplex,
		private readonly handlers: WebSocketHandlers,
		limits: WebSocketLimits,
		head: Buffer,
	) {
		this.maxMessageBytes = Math.max(1, limits.maxMessageBytes ?? 64 * 1024);
		this.maxBufferedBytes = Math.max(1, limits.maxBufferedBytes ?? 1024 * 1024);
		this.socket.on('data', (chunk: Buffer) => this.receive(chunk));
		this.socket.on('error', () => this.finish());
		this.socket.on('close', () => this.finish());
		if (head.length) {
			queueMicrotask(() => {
				if (!this.isClosed && !this.socket.destroyed) {
					this.receive(head);
				}
			});
		}
	}

	get closed(): boolean {
		return this.isClosed;
	}

	get bufferedBytes(): number {
		return this.socket.writableLength;
	}

	send(text: string): boolean {
		if (this.isClosed || this.socket.destroyed) {
			return false;
		}
		const frame = frameOf(OP_TEXT, Buffer.from(text, 'utf8'));
		if (this.socket.writableLength + frame.length > this.maxBufferedBytes) {
			return false;
		}
		this.socket.write(frame);
		return true;
	}

	close(code = 1000, reason = ''): void {
		if (this.isClosed) {
			return;
		}
		this.isClosed = true;
		try {
			const payload = Buffer.alloc(2 + Buffer.byteLength(reason, 'utf8'));
			payload.writeUInt16BE(code, 0);
			payload.write(reason, 2, 'utf8');
			this.socket.write(frameOf(OP_CLOSE, payload.subarray(0, 125)));
			this.socket.end();
		} catch {
			this.socket.destroy();
		}
		this.finish();
	}

	private finish(): void {
		if (this.reported) {
			return;
		}
		this.reported = true;
		this.handlers.close?.();
	}

	private receive(chunk: Buffer): void {
		if (this.isClosed) {
			return;
		}
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		while (!this.isClosed) {
			if (this.parse() === 0) {
				return;
			}
		}
	}

	/** Consume one frame; returns 0 when the buffered bytes are not a complete frame. */
	private parse(): number {
		const buffer = this.buffer;
		if (buffer.length < 2) {
			return 0;
		}
		const first = buffer[0];
		const second = buffer[1];
		if ((first & 0x70) !== 0) {
			this.close(1002);
			return 0;
		}
		if ((second & 0x80) === 0) {
			this.close(1002);
			return 0;
		}
		const fin = (first & 0x80) !== 0;
		const opcode = first & 0x0f;
		let length = second & 0x7f;
		let offset = 2;
		if (length === 126) {
			if (buffer.length < 4) {
				return 0;
			}
			length = buffer.readUInt16BE(2);
			offset = 4;
		} else if (length === 127) {
			if (buffer.length < 10) {
				return 0;
			}
			const large = buffer.readBigUInt64BE(2);
			if (large > BigInt(Number.MAX_SAFE_INTEGER)) {
				this.close(1009);
				return 0;
			}
			length = Number(large);
			offset = 10;
		}
		const control = opcode >= 0x8;
		if (control && (!fin || length > 125)) {
			this.close(1002);
			return 0;
		}
		if (length > this.maxMessageBytes) {
			this.close(1009);
			return 0;
		}
		if (buffer.length < offset + 4 + length) {
			return 0;
		}
		const mask = buffer.subarray(offset, offset + 4);
		offset += 4;
		const payload = Buffer.allocUnsafe(length);
		for (let index = 0; index < length; index++) {
			payload[index] = buffer[offset + index] ^ mask[index & 3];
		}
		this.buffer = buffer.subarray(offset + length);
		this.frame(opcode, fin, payload);
		return offset + length;
	}

	private frame(opcode: number, fin: boolean, payload: Buffer): void {
		switch (opcode) {
			case OP_CLOSE: {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
				this.close(code, '');
				return;
			}
			case OP_PING: {
				if (this.isClosed || this.socket.destroyed) {
					return;
				}
				const pong = frameOf(OP_PONG, payload);
				if (this.socket.writableLength + pong.length > this.maxBufferedBytes) {
					return;
				}
				this.socket.write(pong);
				return;
			}
			case OP_PONG:
				return;
			case OP_TEXT:
				if (this.fragments.length) {
					this.close(1002);
					return;
				}
				if (fin) {
					this.deliver(payload);
					return;
				}
				this.fragments.push(payload);
				this.fragmentBytes = payload.length;
				return;
			case OP_CONTINUATION: {
				if (!this.fragments.length) {
					this.close(1002);
					return;
				}
				this.fragmentBytes += payload.length;
				if (this.fragmentBytes > this.maxMessageBytes) {
					this.close(1009);
					return;
				}
				this.fragments.push(payload);
				if (!fin) {
					return;
				}
				const whole = Buffer.concat(this.fragments);
				this.fragments = [];
				this.fragmentBytes = 0;
				this.deliver(whole);
				return;
			}
			default:
				this.close(1003);
		}
	}

	private deliver(payload: Buffer): void {
		try {
			this.handlers.message?.(payload.toString('utf8'));
		} catch {
			// A failing handler does not by itself decide the connection state.
		}
	}
}
