// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// A minimal RFC 6455 client for tests: the server sends unmasked text frames and the
// tests only need to read them and send a masked ping.

const crypto = require('node:crypto');
const http = require('node:http');

class TestSocket {
	constructor(socket, head) {
		this.socket = socket;
		this.buffer = Buffer.alloc(0);
		this.queue = [];
		this.waiters = [];
		this.ended = false;
		this.closeCode = undefined;
		socket.on('data', chunk => this.receive(chunk));
		socket.on('close', () => { this.ended = true; this.flush(); });
		socket.on('error', () => { this.ended = true; this.flush(); });
		if (head && head.length) {
			this.receive(head);
		}
	}

	receive(chunk) {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			if (this.buffer.length < 2) {
				return;
			}
			const opcode = this.buffer[0] & 0x0f;
			let length = this.buffer[1] & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (this.buffer.length < 4) {
					return;
				}
				length = this.buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (this.buffer.length < 10) {
					return;
				}
				length = Number(this.buffer.readBigUInt64BE(2));
				offset = 10;
			}
			if (this.buffer.length < offset + length) {
				return;
			}
			const payload = this.buffer.subarray(offset, offset + length);
			this.buffer = this.buffer.subarray(offset + length);
			if (opcode === 0x1) {
				this.push(JSON.parse(payload.toString('utf8')));
			} else if (opcode === 0x8) {
				this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
				this.socket.destroy();
			}
		}
	}

	push(item) {
		const waiter = this.waiters.shift();
		if (waiter) {
			waiter.resolve(item);
		} else {
			this.queue.push(item);
		}
	}

	flush() {
		while (this.waiters.length) {
			this.waiters.shift().reject(new Error('socket closed'));
		}
	}

	next(timeout = 4000) {
		if (this.queue.length) {
			return Promise.resolve(this.queue.shift());
		}
		if (this.ended) {
			return Promise.reject(new Error('socket closed'));
		}
		return new Promise((resolve, reject) => {
			const waiter = {
				resolve: (value) => { clearTimeout(timer); resolve(value); },
				reject: (error) => { clearTimeout(timer); reject(error); },
			};
			const timer = setTimeout(() => {
				const index = this.waiters.indexOf(waiter);
				if (index >= 0) {
					this.waiters.splice(index, 1);
				}
				reject(new Error('timed out waiting for an event'));
			}, timeout);
			this.waiters.push(waiter);
		});
	}

	/** Send one masked text frame. */
	sendText(text) {
		const payload = Buffer.from(text, 'utf8');
		const mask = crypto.randomBytes(4);
		const masked = Buffer.alloc(payload.length);
		for (let index = 0; index < payload.length; index++) {
			masked[index] = payload[index] ^ mask[index & 3];
		}
		const header = payload.length < 126
			? Buffer.from([0x81, 0x80 | payload.length])
			: Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
		this.socket.write(Buffer.concat([header, mask, masked]));
	}

	close() {
		this.socket.destroy();
	}
}

function connect(url, headers = {}) {
	const target = new URL(url);
	return new Promise((resolve, reject) => {
		const request = http.request({
			host: target.hostname.replace(/^\[|\]$/g, ''),
			port: target.port,
			path: target.pathname + target.search,
			headers: {
				Connection: 'Upgrade',
				Upgrade: 'websocket',
				'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
				'Sec-WebSocket-Version': '13',
				...headers,
			},
		});
		request.on('upgrade', (response, socket, head) => resolve(new TestSocket(socket, head)));
		request.on('response', (response) => {
			response.resume();
			reject(Object.assign(new Error('upgrade refused: ' + response.statusCode), { status: response.statusCode }));
		});
		request.on('error', reject);
		request.end();
	});
}

module.exports = { connect };
