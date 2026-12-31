// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** A generated subtree must stay inside its parent, including during an upgrade. */
export function ensurePrivateDirectory(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (!lstatSync(path).isDirectory()) {
		throw new Error(`Expected a local directory at ${path}`);
	}
}

/** Replace in the same directory. A reader with an open descriptor keeps its complete old file. */
export function writePrivateFile(path: string, content: string | Buffer, durable = true): void {
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const temp = join(parent, `.comonad-${randomUUID()}.tmp`);
	const fd = openSync(temp, 'wx', 0o600);
	try {
		try {
			writeFileSync(fd, content);
			if (durable) {
				fsyncSync(fd);
			}
		} finally {
			closeSync(fd);
		}
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Generated files are recoverable. Keep their timestamps unchanged across repeated starts. */
export function syncGeneratedFile(path: string, content: string | Buffer): boolean {
	const current = lstatSync(path, { throwIfNoEntry: false });
	if (current?.isFile() && current.size === Buffer.byteLength(content) && readFileSync(path).equals(typeof content === 'string' ? Buffer.from(content) : content)) {
		return false;
	}
	writePrivateFile(path, content, false);
	return true;
}
