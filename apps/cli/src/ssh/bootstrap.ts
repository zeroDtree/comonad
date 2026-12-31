// SPDX-License-Identifier: AGPL-3.0-only
import { closeSync, fstatSync, readlinkSync, writeSync } from 'node:fs';
import { Socket } from 'node:net';

export function portNumber(value: unknown, allowZero = false): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 65535) {
		throw new Error('Invalid SSH bridge port');
	}
	return value;
}

function anonymousPipe(fd: number): boolean {
	const stat = fstatSync(fd);
	return stat.isFIFO() && (stat.nlink === 0 ||
		(process.platform === 'linux' && /^pipe:\[\d+\]$/.test(readlinkSync(`/proc/self/fd/${fd}`))));
}

/** Accept a dedicated anonymous pipe or the Unix socket pair created by Node's child_process.spawn. */
export async function writeBootstrap(fd: number, port: number, key: Buffer): Promise<void> {
	if (!Number.isSafeInteger(fd) || fd < 3) {
		throw new Error('A private bootstrap pipe on fd 3 or higher is required');
	}
	const stat = fstatSync(fd);
	for (const standard of [0, 1, 2]) {
		const other = fstatSync(standard);
		if (stat.dev === other.dev && stat.ino === other.ino) {
			throw new Error('The bootstrap pipe must be separate from standard I/O');
		}
	}
	const line = JSON.stringify({ port, token: key.toString('base64url') }) + '\n';
	if (anonymousPipe(fd)) {
		try {
			if (writeSync(fd, line) !== line.length) {
				throw new Error('Could not deliver SSH bootstrap');
			}
		} finally {
			closeSync(fd);
		}
		return;
	}
	if (!stat.isSocket()) {
		throw new Error('SSH bootstrap requires an anonymous pipe');
	}
	// Node usually implements child-process "pipes" as Unix socket pairs.
	const pipe = new Socket({ fd, readable: false, writable: true });
	try {
		if (pipe.localAddress || pipe.remoteAddress) {
			throw new Error('A network socket cannot be a bootstrap pipe');
		}
		await new Promise<void>((resolve, reject) => {
			pipe.once('error', reject);
			pipe.setTimeout(5_000, () => pipe.destroy(new Error('Bootstrap pipe timeout')));
			pipe.end(line, resolve);
		});
	} finally {
		pipe.destroy();
	}
}

function parseBootstrap(line: Buffer): { key: Buffer; port: number } {
	try {
		const { token, port } = JSON.parse(line.toString('utf8'));
		if (typeof token === 'string' && /^[\w-]{43}$/.test(token)) {
			const key = Buffer.from(token, 'base64url');
			if (key.toString('base64url') === token) {
				return { key, port: portNumber(port) };
			}
		}
	} catch {
		// JSON parse errors can include the input. Do not expose them, even as a cause.
	}
	throw new Error('Invalid SSH bridge bootstrap');
}

/** Consume one bounded line. The SSH process may keep stdin open after delivery. */
export async function readBootstrap(input: NodeJS.ReadableStream, signal: AbortSignal) {
	if (input === process.stdin && !anonymousPipe(0)) {
		if (!fstatSync(0).isSocket() || !(input instanceof Socket) || input.localAddress || input.remoteAddress) {
			throw new Error('SSH bootstrap requires piped stdin');
		}
	}
	signal.throwIfAborted();
	const line = Buffer.alloc(256);
	let used = 0;
	try {
		await new Promise<void>((resolve, reject) => {
			function finish(ok: boolean) {
				input.pause();
				input.off('data', data);
				input.off('error', fail);
				input.off('end', fail);
				input.off('close', fail);
				signal.removeEventListener('abort', fail);
				if (ok) {
					resolve();
				} else {
					reject(new Error('Could not read SSH bridge bootstrap'));
				}
			}
			const fail = () => finish(false);
			function data(chunk: Buffer | string) {
				if (!Buffer.isBuffer(chunk) && typeof chunk !== 'string') {
					return fail();
				}
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				const end = bytes.indexOf(10);
				const count = end < 0 ? bytes.length : end;
				if (used + count > line.length) {
					return fail();
				}
				used += bytes.copy(line, used, 0, count);
				if (end >= 0) {
					finish(true);
				}
			}
			input.once('error', fail);
			input.once('end', fail);
			input.once('close', fail);
			signal.addEventListener('abort', fail, { once: true });
			input.on('data', data);
		});
		return parseBootstrap(line.subarray(0, used));
	} finally {
		line.fill(0);
	}
}
