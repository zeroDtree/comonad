// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
	closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
	renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type SecretRedactor } from '@comonad/harness';

function owned(dir: string, create: boolean): boolean {
	if (create) {
		mkdirSync(dir, { mode: 0o700, recursive: true });
	}
	const info = lstatSync(dir, { throwIfNoEntry: false });
	if (!info) {
		return false;
	}
	if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o022))) {
		throw new Error('Comonad state requires an owned directory without group or other write access.');
	}
	return true;
}

/** Atomic, owner-only records. No shared JSON file for concurrent changes to different providers. */
export class PrivateFiles {
	constructor(private readonly library: string, private readonly redactor: SecretRedactor) {}

	prepareState(): void {
		owned(this.library, true);
		owned(join(this.library, 'state'), true);
	}

	private directory(kind: 'credentials' | 'trust', create: boolean): string | undefined {
		if (process.platform === 'win32') {
			if (create) {
				throw new Error('Private file permissions cannot be verified here. Use environment credentials and --trust for this invocation.');
			}
			return undefined;
		}
		const dir = join(this.library, kind);
		return owned(this.library, create) && owned(dir, create) ? dir : undefined;
	}

	private read(kind: 'credentials' | 'trust', id: string): string | undefined {
		const dir = this.directory(kind, false);
		if (!dir) {
			return;
		}
		let fd: number;
		try {
			fd = openSync(join(dir, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return;
			}
			throw new Error('Cannot open private record safely.');
		}
		try {
			const st = fstatSync(fd);
			if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o600 || st.size > 65536) {
				throw new Error('Private records must be ordinary owner-only files with mode 0600.');
			}
			return readFileSync(fd, 'utf8').trim();
		} finally {
			closeSync(fd);
		}
	}

	private put(kind: 'credentials' | 'trust', id: string, value: string | undefined): void {
		const dir = this.directory(kind, value !== undefined);
		if (!dir) {
			return;
		}
		const file = join(dir, id);
		if (value === undefined) {
			rmSync(file, { force: true });
			return;
		}
		const temp = join(dir, '.' + randomUUID());
		const fd = openSync(temp, 'wx', 0o600);
		try {
			try {
				if ((fstatSync(fd).mode & 0o777) !== 0o600) {
					throw new Error('Cannot guarantee 0600 permissions. Nothing was saved.');
				}
				writeFileSync(fd, value);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			renameSync(temp, file);
		} finally {
			rmSync(temp, { force: true });
		}
	}

	secret(id: string): string | undefined {
		const value = this.read('credentials', digest(id));
		this.redactor.add(value);
		return value;
	}

	setSecret(id: string, value?: string): void {
		if (value !== undefined && (!value.trim() || Buffer.byteLength(value) > 65536 || /[\r\n\0]/.test(value))) {
			throw new Error('Expected a non-empty, single-line API key.');
		}
		this.redactor.add(value);
		this.put('credentials', digest(id), value);
	}

	trusted(workspace: string): boolean {
		return this.read('trust', digest(workspace)) === identity(workspace);
	}

	/**
	 * The signing secret for the local web session cookie. It is an ordinary owner-only
	 * 0600 record under the state directory, created on first use. On Windows the file
	 * permissions cannot be verified here, so the secret lives for this process only.
	 */
	webCookieSecret(): Buffer {
		if (process.platform === 'win32') {
			return randomBytes(32);
		}
		const dir = join(this.library, 'state');
		if (!owned(this.library, true) || !owned(dir, true)) {
			throw new Error('The state directory is unavailable.');
		}
		const file = join(dir, 'web-cookie.key');
		for (let attempt = 0; attempt < 2; attempt++) {
			let fd: number;
			try {
				fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw error;
				}
				const secret = randomBytes(32);
				try {
					fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
				} catch (createError) {
					if ((createError as NodeJS.ErrnoException).code === 'EEXIST') {
						continue;
					}
					throw createError;
				}
				try {
					writeFileSync(fd, secret.toString('base64url') + '\n');
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				return secret;
			}
			try {
				const info = fstatSync(fd);
				if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()
					|| (info.mode & 0o777) !== 0o600 || info.size > 4096) {
					throw new Error('The web cookie key must be an ordinary owner-only file with mode 0600.');
				}
				const secret = Buffer.from(readFileSync(fd, 'utf8').trim(), 'base64url');
				if (secret.length < 32) {
					throw new Error('The web cookie key is invalid. Remove it to generate a new one.');
				}
				return secret;
			} finally {
				closeSync(fd);
			}
		}
		throw new Error('Cannot create the web cookie key.');
	}

	trust(workspace: string, grant: boolean): void {
		this.put('trust', digest(workspace), grant ? identity(workspace) : undefined);
	}
}

function digest(input: string): string {
	return createHash('sha256').update(input).digest('hex');
}

/** The caller supplies a canonical path. Replacing a checkout must not inherit the old grant. */
function identity(workspace: string): string {
	const stat = statSync(workspace, { bigint: true });
	return digest([workspace, stat.dev, stat.ino, stat.birthtimeNs].join('\0'));
}
