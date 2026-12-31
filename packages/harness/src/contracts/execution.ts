// SPDX-License-Identifier: AGPL-3.0-only
import type { ChildProcess } from 'node:child_process';
import type { Dirent, Stats } from 'node:fs';
import type { RunResult, SandboxOptions } from '../lib/sandbox';

/**
 * Terminal I/O for an already authorized tool. Paths live on the same machine as the
 * journal and broker. The harness resolves and guards them and owns the write lock.
 * Implementations must honor cancellation and enforce the supplied sandbox profile.
 */
export interface ExecutionHost {
	lstat(path: string): Promise<Pick<Stats, 'size' | 'isFile' | 'isDirectory'>>;
	list(path: string): Promise<Pick<Dirent, 'name' | 'isFile' | 'isDirectory'>[]>;
	read(path: string, options?: { limit?: number; signal?: AbortSignal }): Promise<Buffer>;
	lines(path: string, signal: AbortSignal): AsyncIterable<string>;
	/** Write a regular UTF-8 file, creating missing parents. */
	write(path: string, content: string, signal: AbortSignal): Promise<void>;
	run(argv: string[], cwd: string, options: SandboxOptions): Promise<RunResult>;
	/** Background tasks and authenticated broker children own the process until it exits. */
	spawn(argv: string[], cwd: string, options: SandboxOptions): ChildProcess;
}
