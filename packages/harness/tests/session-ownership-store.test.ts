// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { SessionOwnership, SessionOwnershipError } from '../src/services/session-ownership';
import { createSqliteOwnershipStore } from '../src/services/sqlite-ownership-store';

const worker = '--ownership-store-fixture';

function runWorker(dir: string): void {
	const owner = new SessionOwnership(dir, (error) => {
		throw error;
	});
	process.on('message', (command) => {
		try {
			if (command === 'ready') {
				process.send!('ready');
			} else if (command === 'claim') {
				owner.write('root', () => 'root', () => 'claimed');
				process.send!('owned');
			} else if (command === 'release') {
				owner.close();
				process.send!('released');
			}
		} catch (error) {
			process.send!(error instanceof Error ? error.message : String(error));
		}
	});
}

async function ask(child: ChildProcess, command: string): Promise<unknown> {
	const response = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
	child.send(command);
	return (await response)[0];
}

async function crash(child: ChildProcess): Promise<void> {
	if (child.exitCode === null && child.signalCode === null) {
		const exited = once(child, 'exit');
		child.kill('SIGKILL');
		await exited;
	}
}

if (process.argv[2] === worker) {
	runWorker(process.argv[3]!);
} else {
	suite('SessionOwnershipStore', () => {
		test('two stores cannot lease the same session root and release frees it immediately', () => {
			const dir = mkdtempSync(join(tmpdir(), 'comonad-ownership-store-'));
			const first = createSqliteOwnershipStore(dir);
			const second = createSqliteOwnershipStore(dir);
			try {
				let commits = 0;
				const now = Date.now();
				assert.deepEqual(
					first.acquire({
						root: 'root', owner: 'first', pid: process.pid, expires: now + 60_000, reclaim: () => false,
					}, () => { commits += 1; }),
					{ status: 'acquired', root: 'root' },
				);
				assert.deepEqual(
					second.acquire({
						root: 'root', owner: 'second', pid: process.pid, expires: now + 60_000, reclaim: () => false,
					}, () => { commits += 1; }),
					{ status: 'busy', root: 'root', lease: { root: 'root', owner: 'first', pid: process.pid, expires: now + 60_000 } },
				);
				assert.equal(commits, 1, 'a blocked store never runs the commit');
				second.release('trespasser');
				assert.equal(
					second.acquire({
						root: 'root', owner: 'second', pid: process.pid, expires: now + 60_000, reclaim: () => false,
					}, () => { commits += 1; }).status,
					'busy',
					'a different owner cannot release the lease',
				);
				first.release('first');
				assert.deepEqual(
					second.acquire({
						root: 'root', owner: 'second', pid: process.pid, expires: now + 60_000, reclaim: () => false,
					}, () => { commits += 1; }),
					{ status: 'acquired', root: 'root' },
				);
				assert.equal(commits, 2);
			} finally {
				first.close();
				second.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test('renew keeps a lease and expired leases can be reclaimed', () => {
			const dir = mkdtempSync(join(tmpdir(), 'comonad-ownership-store-'));
			const store = createSqliteOwnershipStore(dir);
			const rival = createSqliteOwnershipStore(dir);
			const third = createSqliteOwnershipStore(dir);
			try {
				const now = Date.now();
				assert.deepEqual(
					store.acquire({ root: 'root', owner: 'old', pid: process.pid, expires: now - 1, reclaim: () => false }),
					{ status: 'acquired', root: 'root' },
				);
				store.renew('old', now + 60_000);
				assert.equal(
					rival.acquire({
						root: 'root', owner: 'new', pid: process.pid, expires: now + 60_000,
						reclaim: (lease) => lease.expires <= Date.now(),
					}).status,
					'busy',
					'a renewed lease is no longer expired',
				);
				store.release('old');
				assert.deepEqual(
					rival.acquire({ root: 'root', owner: 'new', pid: process.pid, expires: now - 1, reclaim: () => false }),
					{ status: 'acquired', root: 'root' },
				);
				assert.deepEqual(
					third.acquire({
						root: 'root', owner: 'reclaimer', pid: process.pid, expires: now + 60_000,
						reclaim: (lease) => lease.expires <= Date.now(),
					}),
					{ status: 'acquired', root: 'root' },
				);
			} finally {
				store.close();
				rival.close();
				third.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test('another process holds the session until its lease is released', async () => {
			const dir = mkdtempSync(join(tmpdir(), 'comonad-ownership-store-'));
			const child = fork(__filename, [worker, dir], { execArgv: [] });
			const local = new SessionOwnership(dir, () => undefined);
			try {
				assert.equal(await ask(child, 'ready'), 'ready');
				assert.equal(await ask(child, 'claim'), 'owned');
				assert.throws(
					() => local.write('root', () => 'root', () => 'local'),
					(error: unknown) => error instanceof SessionOwnershipError && /busy in another client/.test(error.message),
				);
				assert.equal(await ask(child, 'release'), 'released');
				assert.equal(local.write('root', () => 'root', () => 'local'), 'local');
			} finally {
				local.close();
				await crash(child);
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
}
