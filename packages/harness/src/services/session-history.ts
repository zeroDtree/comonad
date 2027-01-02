// SPDX-License-Identifier: AGPL-3.0-only
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { writePrivateFile } from '../lib/atomic-file';
import { asStoredWorkMode } from '../lib/policy';
import { hasActiveWork } from '../lib/runs';
import { readyNodes } from '../lib/task-graph';
import type { Session, SessionStore } from './sessions';

/** The fields used by the two history menus and startup recovery. No transcript or permissions. */
export interface HistoryRow {
	id: string;
	title: string;
	updatedAt: number;
	workspace?: string;
	policy: Pick<Session['policy'], 'workMode' | 'workingDirectory'>;
	messageCount: number;
	paused: boolean;
	recovery: boolean;
}

/** Index all unread work, even if notifications are disabled until the next launch. */
export function needsRecovery(session: Session, notifications: boolean): boolean {
	const graph = session.taskGraph;
	if (session.goal?.status === 'active') {
		return true;
	}
	return Boolean(graph && (hasActiveWork(session) ||
		(graph.mode === 'auto' && readyNodes(graph).length > 0) ||
		(notifications && Array.isArray(session.inbox) && session.inbox.some(item => item && !item.readAt))));
}

export function historyRow(session: Session): HistoryRow {
	return {
		id: session.id,
		title: typeof session.title === 'string' ? session.title : 'New session',
		updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : 0,
		workspace: session.workspace,
		policy: {
			workMode: session.policy.workMode,
			workingDirectory: typeof session.policy.workingDirectory === 'string' ? session.policy.workingDirectory : '',
		},
		messageCount: session.transcript.length,
		paused: Boolean(session.cursor),
		recovery: needsRecovery(session, true),
	};
}

interface Entry {
	stamp: string;
	/** Child and unused documents still get a stamp so the next launch can skip their bodies. */
	row: HistoryRow | null;
}

function readEntry(id: string, entry: Entry): Entry | undefined {
	if (typeof id !== 'string' || typeof entry?.stamp !== 'string') {
		return;
	}
	const row = entry.row;
	if (row === null) {
		return { stamp: entry.stamp, row: null };
	}
	if (!row || row.id !== id || typeof row.title !== 'string' || !Number.isFinite(row.updatedAt) ||
		(row.workspace !== undefined && typeof row.workspace !== 'string') ||
		typeof row.policy?.workingDirectory !== 'string' || row.policy.workMode !== asStoredWorkMode(row.policy.workMode) ||
		!Number.isSafeInteger(row.messageCount) || row.messageCount < 0 ||
		typeof row.paused !== 'boolean' || typeof row.recovery !== 'boolean') {
		return;
	}
	const { title, updatedAt, workspace, messageCount, paused, recovery } = row;
	const { workMode, workingDirectory } = row.policy;
	return { stamp: entry.stamp, row: { id, title, updatedAt, workspace, policy: { workMode, workingDirectory }, messageCount, paused, recovery } };
}

/** Disposable, private editor cache. A missing, broken or read-only cache just costs a cold scan.
 * A document's identity comes from its open descriptor. Concurrent windows can replace the cache
 * in either order since every lookup is reconciled against the actual files on disk. */
export class SessionHistory {
	private readonly entries = new Map<string, Entry>();
	private snapshot?: readonly HistoryRow[];
	private directoryStamp?: string;
	private loaded = false;
	private scanId = 0;
	private preparing?: Promise<void>;
	private timer?: NodeJS.Timeout;
	private closed = false;

	constructor(
		private readonly file: string,
		private readonly store: SessionStore,
		private readonly unused: (session: Session) => boolean,
	) {}

	private load(): void {
		if (this.loaded) {
			return;
		}
		this.loaded = true;
		try {
			const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile() || stat.size > 16 * 1024 * 1024) {
					return;
				}
				for (const [id, value] of JSON.parse(readFileSync(fd, 'utf8'))) {
					const entry = readEntry(id, value);
					if (entry) {
						this.entries.set(id, entry);
					}
				}
			} finally {
				closeSync(fd);
			}
		} catch {
			this.entries.clear();
		}
	}

	remember(session: Session): void {
		const stamp = this.store.loadedStamp(session);
		if (!stamp || this.closed) {
			return;
		}
		this.load();
		if (this.entries.get(session.id)?.stamp === stamp) {
			return;
		}
		try {
			const hidden = session.parentId || session.subagent || this.unused(session);
			this.entries.set(session.id, { stamp, row: hidden ? null : historyRow(session) });
		} catch {
			// An unreadable summary must never turn a completed save into a failure.
			this.entries.delete(session.id);
		}
		this.changed();
	}

	remove(ids: readonly string[]): void {
		this.load();
		for (const id of ids) {
			this.entries.delete(id);
		}
		this.changed();
		this.flush();
	}

	private changed(): void {
		this.snapshot = undefined;
		if (!this.timer && !this.closed) {
			this.timer = setTimeout(() => this.flush(), 1000);
			this.timer.unref();
		}
	}

	private flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
			try {
				writePrivateFile(this.file, JSON.stringify([...this.entries]), false);
			} catch {
				// The JSON documents are already durable. A cache failure must never fail a save.
			}
		}
	}

	private *scan(): Generator<void> {
		const scanId = ++this.scanId;
		this.load();
		const stamp = this.store.directoryStamp(true);
		const ids = new Set(this.store.ids());
		for (const id of this.entries.keys()) {
			if (!ids.has(id)) {
				this.entries.delete(id);
				this.changed();
			}
		}
		for (const id of ids) {
			if (this.closed || scanId !== this.scanId) {
				return;
			}
			try {
				const entry = this.entries.get(id);
				if (!entry || entry.stamp !== this.store.stamp(id)) {
					const session = this.store.get(id);
					if (session) {
						this.remember(session);
					} else if (this.entries.delete(id)) {
						this.changed();
					}
				}
			} catch {
				// As in SessionStore.list, one bad file must not hide the other chats.
				if (this.entries.delete(id)) {
					this.changed();
				}
			}
			yield;
		}
		// A synchronous list may have overtaken this scan at the last yield.
		if (this.closed || scanId !== this.scanId) {
			return;
		}
		const rows: HistoryRow[] = [];
		for (const { row } of this.entries.values()) {
			if (row) {
				rows.push(row);
			}
		}
		this.directoryStamp = stamp;
		this.snapshot = rows.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	private current(): boolean {
		return Boolean(this.snapshot && this.directoryStamp && this.directoryStamp === this.store.directoryStamp(true));
	}

	prepare(): Promise<void> | undefined {
		if (this.closed || this.current()) {
			return;
		}
		return this.preparing ??= this.warm().finally(() => { this.preparing = undefined; });
	}

	private async warm(): Promise<void> {
		let start = performance.now();
		const scan = this.scan();
		while (!scan.next().done) {
			// Yield between documents on a first install so IPC, including bridge.hello, stays live.
			if (performance.now() - start >= 6) {
				await setImmediate();
				start = performance.now();
			}
		}
	}

	list(): readonly HistoryRow[] {
		if (this.closed) {
			return [];
		}
		if (!this.current()) {
			// Callers composing a synchronous UI snapshot can finish an in-progress warmup.
			const scan = this.scan();
			while (!scan.next().done) { /* consume */ }
		}
		return this.snapshot ?? [];
	}

	close(): void {
		this.closed = true;
		this.flush();
	}
}
