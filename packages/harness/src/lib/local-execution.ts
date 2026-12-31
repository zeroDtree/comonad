// SPDX-License-Identifier: AGPL-3.0-only
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ExecutionHost } from '../contracts/execution';
import { runCommand, spawnSandboxed, type SandboxOptions } from './sandbox';

// The guard has already resolved a permitted symlink to its target. Never follow a replacement
// link, and do not block a turn on a named pipe disguised as a source file.
const FILE_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class LocalExecutionHost implements ExecutionHost {
	lstat(path: string) {
		return lstat(path);
	}

	list(path: string) {
		return readdir(path, { withFileTypes: true });
	}

	async read(path: string, { limit, signal }: { limit?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
		signal?.throwIfAborted();
		const file = await open(path, constants.O_RDONLY | FILE_FLAGS);
		try {
			if (!(await file.stat()).isFile()) {
				throw new Error('Expected a regular file.');
			}
			if (limit === undefined) {
				return await file.readFile({ signal });
			}
			const head = Buffer.alloc(limit);
			const { bytesRead } = await file.read(head, 0, limit, 0);
			signal?.throwIfAborted();
			return head.subarray(0, bytesRead);
		} finally {
			await file.close();
		}
	}

	async *lines(path: string, signal: AbortSignal): AsyncIterable<string> {
		signal.throwIfAborted();
		const file = await open(path, constants.O_RDONLY | FILE_FLAGS);
		try {
			if (!(await file.stat()).isFile()) {
				throw new Error('Expected a regular file.');
			}
			yield* file.readLines({ signal });
		} finally {
			await file.close();
		}
	}

	async write(path: string, content: string, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		await mkdir(dirname(path), { recursive: true });
		signal.throwIfAborted();
		// Check the opened object before truncating. A hard link could otherwise change a
		// second file outside the authorized tree without a corresponding journal entry.
		const file = await open(path, constants.O_WRONLY | constants.O_CREAT | FILE_FLAGS);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.nlink !== 1) {
				throw new Error('Can only write a regular file with one link.');
			}
			await file.truncate(0);
			await file.writeFile(content);
		} finally {
			await file.close();
		}
	}

	run(argv: string[], cwd: string, options: SandboxOptions) {
		return runCommand(argv, cwd, options);
	}

	spawn(argv: string[], cwd: string, options: SandboxOptions) {
		options.signal?.throwIfAborted();
		return spawnSandboxed(argv, cwd, options);
	}
}

const local: ExecutionHost = new LocalExecutionHost();

export function executionFor(source?: { readonly execution?: ExecutionHost }): ExecutionHost {
	return source?.execution ?? local;
}
