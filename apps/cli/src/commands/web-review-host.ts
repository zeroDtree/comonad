// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Harness } from '@comonad/harness';
import {
	ChangedOutsideError,
	describe,
	DirtyEditorError,
	isInside,
	type FileChange,
} from '@comonad/harness/host';
import { fileSummary, findHunk, reviewState } from '@comonad/ui-chat/shared/review-model';
import type { ReviewGuestMessage, ReviewHostMessage, ReviewState } from '@comonad/ui-chat/shared/review-protocol';
import {
	keepHunkAction,
	journalPending,
	journalScope,
	SHELL_NOTE,
	undoHunkAction,
	undoPaths,
	type JournalScope,
} from './web-journal-actions';
import type { WebUiPrompt } from './web-ui-prompt';

export class WebReviewHost {
	private selectedPath: string | null = null;
	private model: ReviewState | null = null;
	private scopeKey = '';
	private generation = 0;
	private timer: NodeJS.Timeout | undefined;
	private dirtyTimer: NodeJS.Timeout | undefined;
	private lastDirty = '';
	private mutating = 0;
	private queue: Promise<void> = Promise.resolve();
	private activeClients = new Set<string>();

	constructor(
		private readonly harness: Harness,
		private readonly workspace: string,
		private readonly ui: WebUiPrompt,
		private readonly postToClient: (clientId: string | null, message: ReviewHostMessage) => void,
		private readonly isDirty: (path: string) => boolean,
		private readonly dirtyPaths: () => string[],
		private readonly writeText: (absPath: string, text: string) => void,
		private readonly onOpenFile: (path: string, line?: number) => void,
		private readonly onOpenDiff: (path: string, scope: JournalScope) => void,
	) {}

	private broadcast(message: ReviewHostMessage): void {
		this.postToClient(null, message);
	}

	private notice(level: 'info' | 'warn' | 'error', text: string): void {
		this.broadcast({ type: 'notice', level, text });
	}

	scheduleRefresh(delayMs = 150): void {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.mutating === 0) {
				void this.refresh();
			}
		}, delayMs);
	}

	scheduleDirty(): void {
		if (this.dirtyTimer) {
			clearTimeout(this.dirtyTimer);
		}
		this.dirtyTimer = setTimeout(() => {
			this.dirtyTimer = undefined;
			const paths = this.dirtyPaths().sort();
			const sig = JSON.stringify(paths);
			if (sig !== this.lastDirty) {
				this.lastDirty = sig;
				this.broadcast({ type: 'dirty', paths });
			}
		}, 120);
	}

	private pendingPath(raw: unknown): string | undefined {
		if (typeof raw !== 'string' || !raw || isAbsolute(raw) || raw.split('/').includes('..')) {
			return undefined;
		}
		return this.model?.files.some(f => f.path === raw) ? raw : undefined;
	}

	async refresh(): Promise<void> {
		const seq = ++this.generation;
		const scope = journalScope(this.harness, this.workspace);
		if (!scope) {
			this.scopeKey = '';
			this.selectedPath = null;
			this.model = reviewState({
				sessionId: null,
				workspace: this.workspace,
				files: [],
				activePath: null,
				active: null,
				available: false,
				note: SHELL_NOTE,
			});
			this.broadcast({ type: 'state', state: this.model });
			return;
		}
		const key = `${scope.sessionId}\0${scope.workspace}`;
		if (key !== this.scopeKey) {
			this.scopeKey = key;
			this.selectedPath = null;
		}
		try {
			const pending = await journalPending(this.harness, scope, this.isDirty);
			if (seq !== this.generation) {
				return;
			}
			const files = pending.files.map(file => fileSummary(file as never));
			const activePath = files.some(f => f.path === this.selectedPath)
				? this.selectedPath
				: (files[0]?.path ?? null);
			this.selectedPath = activePath;
			let active: FileChange | null = null;
			let activeError: string | undefined;
			if (activePath) {
				try {
					active = await this.harness.ctx.checkpoints.change(scope.workspace, scope.sessionId, activePath);
				} catch (error) {
					activeError = describe(error);
				}
			}
			if (seq !== this.generation) {
				return;
			}
			this.model = reviewState({
				sessionId: scope.sessionId,
				workspace: scope.workspace,
				files,
				activePath,
				active,
				activeError,
				available: pending.available,
				note: SHELL_NOTE,
			});
			this.broadcast({ type: 'state', state: this.model });
		} catch (error) {
			if (seq !== this.generation) {
				return;
			}
			this.model = reviewState({
				sessionId: scope.sessionId,
				workspace: scope.workspace,
				files: [],
				activePath: null,
				active: null,
				error: describe(error),
				available: false,
				note: SHELL_NOTE,
			});
			this.broadcast({ type: 'state', state: this.model });
		}
	}

	handle(clientId: string, raw: unknown): void {
		const message = raw as ReviewGuestMessage | null;
		if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
			return;
		}
		this.activeClients.add(clientId);
		this.queue = this.queue.then(() => this.dispatch(message)).catch((error) => {
			if (error instanceof DirtyEditorError || error instanceof ChangedOutsideError) {
				this.notice('warn', `${error.message}. Nothing was changed.`);
			} else {
				this.notice('error', describe(error));
			}
			void this.refresh();
		});
	}

	private async dispatch(message: ReviewGuestMessage): Promise<void> {
		const scope = journalScope(this.harness, this.workspace);
		switch (message.type) {
			case 'ready':
				await this.refresh();
				return;
			case 'selectFile': {
				const path = this.pendingPath(message.path);
				if (path) {
					this.selectedPath = path;
				}
				await this.refresh();
				return;
			}
			case 'openFile': {
				if (!scope || typeof message.path !== 'string') {
					return;
				}
				const target = resolve(scope.workspace, message.path);
				if (!isInside(scope.workspace, target) || !existsSync(target)) {
					this.notice('warn', 'File is no longer present on disk.');
					return;
				}
				this.onOpenFile(message.path, typeof message.line === 'number' ? message.line : undefined);
				return;
			}
			case 'openDiff': {
				if (!scope || typeof message.path !== 'string') {
					return;
				}
				this.onOpenDiff(message.path, scope);
				return;
			}
			case 'keepHunk': {
				const path = this.pendingPath(message.path);
				if (!scope || !path || typeof message.hunk !== 'string') {
					await this.refresh();
					return;
				}
				await this.mutate(async () => {
					let change: FileChange;
					try {
						change = await this.harness.ctx.checkpoints.change(scope.workspace, scope.sessionId, path);
					} catch {
						this.notice('info', 'This change moved — the review has been refreshed.');
						return;
					}
					if (change.binary || change.truncated) {
						this.notice('warn', 'Block actions are unavailable for binary or truncated files.');
						return;
					}
					const hunk = findHunk(change, message.hunk);
					if (!hunk) {
						this.notice('info', 'This change moved — the review has been refreshed.');
						return;
					}
					await keepHunkAction(this.harness, scope, path, hunk, this.isDirty);
				});
				return;
			}
			case 'undoHunk': {
				const path = this.pendingPath(message.path);
				if (!scope || !path || typeof message.hunk !== 'string') {
					await this.refresh();
					return;
				}
				await this.mutate(async () => {
					const res = await undoHunkAction(this.harness, scope, path, message.hunk, this.isDirty, this.writeText);
					if (res.kind === 'dirty') {
						this.notice('warn', `${res.error.message}. Nothing was changed.`);
					} else if (res.kind === 'stale') {
						this.notice('info', 'This change moved — the review has been refreshed.');
					}
				});
				return;
			}
			case 'keepFile': {
				const path = this.pendingPath(message.path);
				if (!scope || !path) {
					await this.refresh();
					return;
				}
				if (this.isDirty(path)) {
					this.notice('warn', 'Save the file first. Nothing was changed.');
					return;
				}
				await this.mutate(async () => {
					await this.harness.ctx.checkpoints.keep(scope.workspace, scope.sessionId, [path]);
				});
				return;
			}
			case 'undoFile': {
				const path = this.pendingPath(message.path);
				if (!scope || !path) {
					await this.refresh();
					return;
				}
				await this.mutate(async () => {
					await undoPaths(this.harness, this.ui, scope.workspace, scope.sessionId, [path], this.isDirty, { quiet: true });
				});
				return;
			}
			case 'keepAll': {
				if (!scope) {
					return;
				}
				await this.mutate(async () => {
					const pending = await journalPending(this.harness, scope, this.isDirty, { diff: false });
					if (!pending.files.length) {
						return;
					}
					const dirty = pending.files.filter(f => this.isDirty(f.path)).map(f => f.path);
					if (dirty.length) {
						this.notice('warn', `Save ${dirty.join(', ')} first. Nothing was changed.`);
						return;
					}
					await this.harness.ctx.checkpoints.keep(
						scope.workspace,
						scope.sessionId,
						pending.files.map(f => f.path),
					);
				});
				return;
			}
			case 'undoAll': {
				if (!scope) {
					return;
				}
				await this.mutate(async () => {
					const pending = await journalPending(this.harness, scope, this.isDirty, { diff: false });
					if (!pending.files.length) {
						return;
					}
					await undoPaths(
						this.harness,
						this.ui,
						scope.workspace,
						scope.sessionId,
						pending.files.map(f => f.path),
						this.isDirty,
						{ quiet: true },
					);
				});
				return;
			}
			default:
				return;
		}
	}

	private async mutate(fn: () => Promise<void>): Promise<void> {
		this.mutating++;
		try {
			await fn();
		} finally {
			this.mutating--;
			await this.refresh();
		}
	}

	dispose(): void {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		if (this.dirtyTimer) {
			clearTimeout(this.dirtyTimer);
		}
	}
}
