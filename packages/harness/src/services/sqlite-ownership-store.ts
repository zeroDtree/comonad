// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SessionOwnershipError } from './session-ownership-error';
import type {
	SessionOwnershipAcquisition,
	SessionOwnershipLease,
	SessionOwnershipMaintenance,
	SessionOwnershipRequest,
	SessionOwnershipStore,
} from './session-ownership';

type SqliteModule = {
	DatabaseSync?: typeof DatabaseSync;
	/** Node 26 exposes the synchronous database as `Database`; `DatabaseSync` is its alias. */
	Database?: typeof DatabaseSync;
};

/**
 * Private node:sqlite implementation of the lease ledger. Everything that differs between Node
 * versions — `process.getBuiltinModule` availability and the `DatabaseSync`/`Database` name — is
 * kept in this one module. Each operation is a short synchronous transaction; nothing async is
 * ever awaited while SQLite holds the write lock.
 */
export function createSqliteOwnershipStore(dir: string): SessionOwnershipStore {
	return new SqliteOwnershipStore(openDatabase(dir));
}

class SqliteOwnershipStore implements SessionOwnershipStore {
	constructor(private readonly db: DatabaseSync) {}

	acquire(request: SessionOwnershipRequest, commit?: () => void): SessionOwnershipAcquisition {
		return this.transaction(() => {
			const root = typeof request.root === 'function' ? request.root() : request.root;
			const now = Date.now();
			const row = this.db.prepare('SELECT generation, pid, expires FROM writers WHERE root = ?').get(root);
			const lease: SessionOwnershipLease | undefined = row
				? {
					root,
					owner: String(row.generation),
					pid: Number(row.pid),
					expires: Number(row.expires),
				}
				: undefined;
			const claimed = typeof request.claimed === 'function' ? request.claimed(root) : request.claimed === true;
			if (lease?.owner !== request.owner) {
				// A lost lease stays lost, even after the successor itself has shut down. Reopening
				// the client creates a new generation and reloads the successor's documents.
				if (claimed) {
					return { status: 'lost', root };
				}
				if (lease && !(request.reclaim ? request.reclaim(lease) : lease.expires <= now)) {
					return { status: 'busy', root, lease };
				}
				this.db.prepare('INSERT OR REPLACE INTO writers VALUES (?, ?, ?, ?)')
					.run(root, request.owner, request.pid, request.expires);
				commit?.();
				return { status: 'acquired', root };
			}
			this.db.prepare('UPDATE writers SET expires = ? WHERE root = ?')
				.run(request.expires, root);
			commit?.();
			return { status: 'renewed', root };
		});
	}

	renew(owner: string, expires: number): void {
		this.db.prepare('UPDATE writers SET expires = ? WHERE generation = ?').run(expires, owner);
	}

	release(owner: string): void {
		this.db.prepare('DELETE FROM writers WHERE generation = ?').run(owner);
	}

	maintain<T>(request: SessionOwnershipMaintenance<T>): T | undefined {
		return this.transaction(() => {
			const owned = this.db.prepare('SELECT count(*) AS count FROM writers WHERE generation = ?').get(request.owner);
			if (Number(owned?.count) !== request.expected) {
				return undefined;
			}
			for (const row of this.db.prepare('SELECT DISTINCT pid FROM writers WHERE generation <> ?').all(request.owner)) {
				if (!request.exited(Number(row.pid))) {
					return undefined;
				}
			}
			return request.action();
		});
	}

	close(): void {
		this.db.close();
	}

	private transaction<T>(action: () => T): T {
		this.db.exec('BEGIN IMMEDIATE');
		try {
			const result = action();
			this.db.exec('COMMIT');
			return result;
		} finally {
			if (this.db.isTransaction) {
				this.db.exec('ROLLBACK');
			}
		}
	}
}

function openDatabase(dir: string): DatabaseSync {
	const sqlite = process.getBuiltinModule('node:sqlite') as SqliteModule | undefined;
	// Node 24 uses DatabaseSync. Node 26 keeps it as a deprecated alias of Database, and a future
	// runtime may drop the alias, so accept either name without changing the rest of the harness.
	const Database = sqlite?.DatabaseSync ?? sqlite?.Database;
	if (!Database) {
		throw new SessionOwnershipError('session writes require a Node runtime with node:sqlite enabled');
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const db = new Database(join(dir, '.ownership.sqlite'), { timeout: 2_000 });
	try {
		if (typeof db.isTransaction !== 'boolean') {
			throw new SessionOwnershipError('Session transactions need Node 22.16+ or Node 24+.');
		}
		db.exec(`CREATE TABLE IF NOT EXISTS writers (
			root TEXT PRIMARY KEY, generation TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL
		)`);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}
