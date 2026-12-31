// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const LEASE_MS = 30_000;
const RENEW_MS = LEASE_MS / 3;

export class SessionOwnershipError extends Error {}

/** A dead local process need not hold up a restart for the rest of its lease. */
function exited(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ESRCH';
	}
}

/**
 * Sessions remain ordinary JSON documents. One local SQLite sidecar serializes the short,
 * synchronous commits to those files and the checkpoint journals. BEGIN IMMEDIATE spans
 * both the generation check and the rename, so even a suspended writer cannot be overtaken
 * between them. Never hold the transaction open across a model, tool or network call.
 */
export class SessionOwnership {
	private readonly generation = randomUUID();
	private readonly claimed = new Set<string>();
	private readonly roots = new Map<string, string>();
	private db?: DatabaseSync;
	private renewal?: NodeJS.Timeout;
	private closed = false;

	constructor(private readonly dir: string, private readonly report: (error: unknown) => void) {}

	/** Lazy even for an existing store. Listing must work in an absent or read-only directory. */
	private database(): DatabaseSync {
		if (this.closed) {
			throw new SessionOwnershipError('session store is closed');
		}
		if (!this.db) {
			const sqlite = process.getBuiltinModule('node:sqlite');
			if (!sqlite?.DatabaseSync) {
				throw new SessionOwnershipError('session writes require a Node runtime with node:sqlite enabled');
			}
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			const db = new sqlite.DatabaseSync(join(this.dir, '.ownership.sqlite'), { timeout: 2_000 });
			try {
				if (typeof db.isTransaction !== 'boolean') {
					throw new SessionOwnershipError('Session transactions need Node 22.16+ or Node 24+.');
				}
				db.exec(`CREATE TABLE IF NOT EXISTS writers (
					root TEXT PRIMARY KEY, generation TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL
				)`);
			} catch (error) {
				db.close();
				throw error;
			}
			this.db = db;
		}
		return this.db;
	}

	private transaction<T>(action: (db: DatabaseSync) => T): T {
		const db = this.database();
		db.exec('BEGIN IMMEDIATE');
		try {
			const result = action(db);
			db.exec('COMMIT');
			return result;
		} finally {
			if (db.isTransaction) {
				db.exec('ROLLBACK');
			}
		}
	}

	write<T>(id: string, resolveRoot: () => string, commit: () => T): T {
		const { root, result } = this.transaction((db) => {
			const root = resolveRoot();
			// A removed child must not turn into a fresh root when a late journal write
			// can no longer find its parent on disk.
			const previous = this.roots.get(id);
			if (previous && previous !== root) {
				throw new SessionOwnershipError(`session ${id} no longer belongs to ${previous}`);
			}
			const row = db.prepare('SELECT generation, pid, expires FROM writers WHERE root = ?').get(root);
			if (row?.generation !== this.generation) {
				// A lost lease stays lost, even after the successor itself has shut down. Reopening
				// the client creates a new generation and reloads the successor's documents.
				if (this.claimed.has(root)) {
					throw new SessionOwnershipError(`lost ownership of session ${root}. Restart the client before writing again.`);
				}
				if (row && Number(row.expires) > Date.now() && !exited(Number(row.pid))) {
					throw new SessionOwnershipError(`session ${root} is busy in another client`);
				}
				db.prepare('INSERT OR REPLACE INTO writers VALUES (?, ?, ?, ?)')
					.run(root, this.generation, process.pid, Date.now() + LEASE_MS);
			} else if (Number(row.expires) - Date.now() < RENEW_MS) {
				// The event loop can resume from sleep before the periodic renewal callback runs.
				db.prepare('UPDATE writers SET expires = ? WHERE root = ?').run(Date.now() + LEASE_MS, root);
			}
			return { root, result: commit() };
		});
		this.claimed.add(root);
		this.roots.set(id, root);
		if (!this.renewal) {
			this.renewal = setInterval(() => {
				try {
					// Never reclaim a row that now belongs to a successor.
					this.database().prepare('UPDATE writers SET expires = ? WHERE generation = ?')
						.run(Date.now() + LEASE_MS, this.generation);
				} catch (error) {
					this.report(error);
				}
			}, RENEW_MS);
			this.renewal.unref();
		}
		return result;
	}

	/** Defer a store-wide pass when another client may still hold unpublished references. */
	maintain<T>(action: () => T): T | undefined {
		return this.transaction((db) => {
			const owned = db.prepare('SELECT count(*) AS count FROM writers WHERE generation = ?').get(this.generation);
			if (owned?.count !== this.claimed.size) {
				return undefined;
			}
			for (const row of db.prepare('SELECT DISTINCT pid FROM writers WHERE generation <> ?').all(this.generation)) {
				if (!exited(Number(row.pid))) {
					return undefined;
				}
			}
			return action();
		});
	}

	close(): void {
		clearInterval(this.renewal);
		this.closed = true;
		if (this.db) {
			try {
				if (this.claimed.size) {
					this.db.prepare('DELETE FROM writers WHERE generation = ?').run(this.generation);
				}
			} finally {
				this.db.close();
				this.db = undefined;
			}
		}
	}
}
