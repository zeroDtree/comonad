// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { SessionOwnershipError } from './session-ownership-error';
import { createSqliteOwnershipStore } from './sqlite-ownership-store';

export { SessionOwnershipError };

const LEASE_MS = 30_000;
const RENEW_MS = LEASE_MS / 3;

/** One row in the ownership ledger: `owner` (a client generation) holds `root` until `expires`. */
export interface SessionOwnershipLease {
	root: string;
	owner: string;
	pid: number;
	expires: number;
}

export interface SessionOwnershipRequest {
	/** The root lease to claim or refresh; a function runs after the transaction has begun. */
	root: string | (() => string);
	/** Client generation; leases from another generation are never renewed by this one. */
	owner: string;
	pid: number;
	/** Absolute lease expiry in milliseconds since the epoch. */
	expires: number;
	/**
	 * Whether this generation already claimed the root. A previously claimed lease that is gone or
	 * now belongs to a successor reports `lost` instead of being silently re-acquired.
	 */
	claimed?: boolean | ((root: string) => boolean);
	/**
	 * Whether an existing foreign lease is stale enough to reclaim, evaluated inside the same
	 * transaction. Defaults to an expired lease; `SessionOwnership` also accepts a dead pid.
	 */
	reclaim?: (lease: SessionOwnershipLease) => boolean;
}

export type SessionOwnershipAcquisition =
	| { status: 'acquired'; root: string }
	| { status: 'renewed'; root: string }
	| { status: 'busy'; root: string; lease: SessionOwnershipLease }
	| { status: 'lost'; root: string };

export interface SessionOwnershipMaintenance<T> {
	owner: string;
	/** How many roots this generation believes it still holds. */
	expected: number;
	/** Whether a foreign lease holder has exited and no longer blocks a store-wide pass. */
	exited(pid: number): boolean;
	action(): T;
}

/**
 * The storage seam behind session ownership. `acquire`/`renew`/`release` are short synchronous
 * transactions: `acquire` can run the caller's commit inside the same transaction so a lease
 * check can never be overtaken between verification and rename. Nothing asynchronous belongs in
 * any callback. The node:sqlite implementation is private to this package.
 */
export interface SessionOwnershipStore {
	/**
	 * In one short transaction: resolve `root`, claim or refresh this owner's lease unless a
	 * foreign lease blocks it, then run `commit` before the transaction ends.
	 */
	acquire(request: SessionOwnershipRequest, commit?: () => void): SessionOwnershipAcquisition;
	/** Extend every lease currently held by `owner`, never touching another generation's rows. */
	renew(owner: string, expires: number): void;
	/** Remove every lease held by `owner`. */
	release(owner: string): void;
	/**
	 * Run `action` in one short transaction only when `owner` holds exactly `expected` leases and
	 * every foreign holder has exited. Returns undefined when the pass must be deferred.
	 */
	maintain<T>(request: SessionOwnershipMaintenance<T>): T | undefined;
	/** Close the underlying handle. Leases are released by `release`, not by closing. */
	close(): void;
}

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
	private store?: SessionOwnershipStore;
	private renewal?: NodeJS.Timeout;
	private closed = false;

	constructor(private readonly dir: string, private readonly report: (error: unknown) => void) {}

	/** Lazy even for an existing store. Listing must work in an absent or read-only directory. */
	private storage(): SessionOwnershipStore {
		if (this.closed) {
			throw new SessionOwnershipError('session store is closed');
		}
		return this.store ??= createSqliteOwnershipStore(this.dir);
	}

	write<T>(id: string, resolveRoot: () => string, commit: () => T): T {
		const store = this.storage();
		let result!: T;
		const outcome = store.acquire({
			root: () => {
				const root = resolveRoot();
				// A removed child must not turn into a fresh root when a late journal write
				// can no longer find its parent on disk.
				const previous = this.roots.get(id);
				if (previous && previous !== root) {
					throw new SessionOwnershipError(`session ${id} no longer belongs to ${previous}`);
				}
				return root;
			},
			owner: this.generation,
			pid: process.pid,
			expires: Date.now() + LEASE_MS,
			claimed: (root) => this.claimed.has(root),
			reclaim: (lease) => lease.expires <= Date.now() || exited(lease.pid),
		}, () => {
			result = commit();
		});
		if (outcome.status === 'lost') {
			// A lost lease stays lost, even after the successor itself has shut down. Reopening
			// the client creates a new generation and reloads the successor's documents.
			throw new SessionOwnershipError(`lost ownership of session ${outcome.root}. Restart the client before writing again.`);
		}
		if (outcome.status === 'busy') {
			throw new SessionOwnershipError(`session ${outcome.root} is busy in another client`);
		}
		this.claimed.add(outcome.root);
		this.roots.set(id, outcome.root);
		if (!this.renewal) {
			this.renewal = setInterval(() => {
				try {
					// Never reclaim a row that now belongs to a successor.
					this.storage().renew(this.generation, Date.now() + LEASE_MS);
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
		return this.storage().maintain({
			owner: this.generation,
			expected: this.claimed.size,
			exited,
			action,
		});
	}

	close(): void {
		clearInterval(this.renewal);
		this.closed = true;
		if (this.store) {
			try {
				if (this.claimed.size) {
					this.store.release(this.generation);
				}
			} finally {
				this.store.close();
				this.store = undefined;
			}
		}
	}
}
