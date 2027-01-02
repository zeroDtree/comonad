// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { Harness } from '@comonad/harness';
import {
	ChangedOutsideError,
	describe,
	DirtyEditorError,
	resolveInside,
	StaleChangeError,
	type FileChange,
} from '@comonad/harness/host';
import { fileReviewIdle, fileReviewState } from '@comonad/ui-chat/shared/file-review-model';
import type {
	FileReviewChange,
	FileReviewGuestMessage,
	FileReviewHostMessage,
} from '@comonad/ui-chat/shared/file-review-protocol';
import { findHunk } from '@comonad/ui-chat/shared/review-model';
import {
	journalPending,
	journalScope,
	keepHunkAction,
	SHELL_NOTE,
	undoHunkAction,
	undoPaths,
	type JournalScope,
} from './web-journal-actions';
import type { WebUiPrompt } from './web-ui-prompt';

const MAX_TEXT = 4_000_000;
const normalizeEol = (text: string): string => text.replace(/\r\n?/g, '\n');

const EXT_TO_LANG: Record<string, string> = {
	'.ts': 'typescript',
	'.tsx': 'typescriptreact',
	'.js': 'javascript',
	'.jsx': 'javascriptreact',
	'.mjs': 'javascript',
	'.cjs': 'javascript',
	'.json': 'json',
	'.py': 'python',
	'.go': 'go',
	'.rs': 'rust',
	'.java': 'java',
	'.kt': 'kotlin',
	'.swift': 'swift',
	'.c': 'c',
	'.h': 'c',
	'.cpp': 'cpp',
	'.hpp': 'cpp',
	'.cs': 'csharp',
	'.rb': 'ruby',
	'.php': 'php',
	'.lua': 'lua',
	'.sh': 'shellscript',
	'.bash': 'shellscript',
	'.zsh': 'shellscript',
	'.css': 'css',
	'.scss': 'scss',
	'.less': 'less',
	'.html': 'html',
	'.xml': 'xml',
	'.svg': 'xml',
	'.yml': 'yaml',
	'.yaml': 'yaml',
	'.toml': 'toml',
	'.sql': 'sql',
	'.md': 'markdown',
	'.diff': 'diff',
	'.patch': 'diff',
	'.ps1': 'powershell',
};

interface OpenBuffer {
	readonly path: string;
	readonly scope: JournalScope;
	text: string;
	lastDiskText: string;
	eol: '\n' | '\r\n';
	dirty: boolean;
	lastChange?: FileChange;
	readonly clients: Set<string>;
}

function lineColOffset(text: string, line: number, ch: number): number {
	const lines = text.split('\n');
	if (line < 0 || line >= lines.length) {
		return -1;
	}
	if (ch < 0 || ch > lines[line].length) {
		return -1;
	}
	let offset = 0;
	for (let i = 0; i < line; i++) {
		offset += lines[i].length + 1;
	}
	return offset + ch;
}

function applyChanges(text: string, changes: readonly FileReviewChange[]): { ok: true; text: string } | { ok: false } {
	let current = normalizeEol(text);
	const sorted = [...changes].sort((a, b) => b.fromLine - a.fromLine || b.fromCh - a.fromCh);
	for (const change of sorted) {
		const start = lineColOffset(current, change.fromLine, change.fromCh);
		const end = lineColOffset(current, change.toLine, change.toCh);
		if (start < 0 || end < start) {
			return { ok: false };
		}
		if (current.slice(start, end) !== normalizeEol(change.removed)) {
			return { ok: false };
		}
		current = current.slice(0, start) + normalizeEol(change.text) + current.slice(end);
	}
	return { ok: true, text: current };
}

export class WebFileReviewHost {
	private readonly buffers = new Map<string, OpenBuffer>();
	private readonly queues = new Map<string, Promise<void>>();

	constructor(
		private readonly harness: Harness,
		private readonly workspace: string,
		private readonly ui: WebUiPrompt,
		private readonly postToClient: (path: string, clientId: string | null, message: FileReviewHostMessage) => void,
		private readonly onDirtyChanged: () => void,
		private readonly onOpenEditor: (path: string) => void,
		private readonly onOpenDiff: (path: string, scope: JournalScope) => void,
	) {}

	isDirty = (path: string): boolean => Boolean(this.buffers.get(path)?.dirty);

	dirtyPaths = (): string[] => [...this.buffers.values()].filter(b => b.dirty).map(b => b.path);

	writeDiskText = (absPath: string, text: string): void => {
		writeFileSync(absPath, text, 'utf8');
	};

	private ensureBuffer(path: string, clientId: string): OpenBuffer | undefined {
		let buf = this.buffers.get(path);
		if (buf) {
			buf.clients.add(clientId);
			return buf;
		}
		const scope = journalScope(this.harness, this.workspace);
		if (!scope) {
			return undefined;
		}
		let absPath: string;
		try {
			absPath = resolveInside(scope.workspace, path);
		} catch {
			return undefined;
		}
		const diskRaw = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
		const eol: '\n' | '\r\n' = diskRaw.includes('\r\n') ? '\r\n' : '\n';
		buf = {
			path,
			scope,
			text: diskRaw,
			lastDiskText: diskRaw,
			eol,
			dirty: false,
			clients: new Set([clientId]),
		};
		this.buffers.set(path, buf);
		return buf;
	}

	async refreshAll(): Promise<void> {
		for (const path of this.buffers.keys()) {
			await this.refreshPath(path);
		}
	}

	async refreshPath(path: string): Promise<void> {
		const buf = this.buffers.get(path);
		if (!buf) {
			return;
		}
		const absPath = resolveInside(buf.scope.workspace, path);
		if (existsSync(absPath)) {
			const disk = readFileSync(absPath, 'utf8');
			if (buf.dirty && disk !== buf.lastDiskText) {
				this.postToClient(path, null, {
					type: 'notice',
					level: 'warn',
					text: 'The file changed on disk while you had unsaved edits. Saving will overwrite that change.',
				});
			} else if (!buf.dirty && disk !== buf.text) {
				buf.text = disk;
				buf.lastDiskText = disk;
				this.postToClient(path, null, { type: 'replace', text: normalizeEol(disk) });
			}
		}
		if (Buffer.byteLength(buf.text, 'utf8') > MAX_TEXT) {
			this.postToClient(path, null, {
				type: 'state',
				state: fileReviewIdle(path, 'too-large', 'File is too large for inline review — use Open in Editor.'),
			});
			return;
		}
		try {
			const change = await this.harness.ctx.checkpoints.change(buf.scope.workspace, buf.scope.sessionId, path);
			buf.lastChange = change;
			this.postToClient(path, null, {
				type: 'state',
				state: fileReviewState(change, buf.dirty),
			});
		} catch (error) {
			buf.lastChange = undefined;
			try {
				const pending = await journalPending(this.harness, buf.scope, this.isDirty, {
					diff: false,
					includeExcluded: true,
					paths: [path],
				});
				if (!pending.files.some(f => f.path === path)) {
					this.postToClient(path, null, {
						type: 'state',
						state: fileReviewIdle(path, 'no-pending', 'No pending agent changes for this file.'),
					});
					return;
				}
			} catch {
				// Fall through to error message.
			}
			this.postToClient(path, null, {
				type: 'state',
				state: fileReviewIdle(path, 'error', `${describe(error)} ${SHELL_NOTE}`),
			});
		}
	}

	closePath(path: string): void {
		const hadDirty = this.buffers.get(path)?.dirty;
		this.buffers.delete(path);
		this.queues.delete(path);
		if (hadDirty) {
			this.onDirtyChanged();
		}
	}

	handle(path: string | undefined, clientId: string, raw: unknown): void {
		const message = raw as FileReviewGuestMessage | null;
		if (!path || !message || typeof message !== 'object' || typeof message.type !== 'string') {
			return;
		}
		const prev = this.queues.get(path) ?? Promise.resolve();
		const next = prev.then(() => this.dispatch(path, clientId, message)).catch((error) => {
			if (error instanceof DirtyEditorError || error instanceof ChangedOutsideError) {
				this.postToClient(path, null, { type: 'notice', level: 'warn', text: `${error.message}. Nothing was changed.` });
			} else if (error instanceof StaleChangeError) {
				this.postToClient(path, null, { type: 'notice', level: 'info', text: 'This change moved — refreshed.' });
			} else {
				this.postToClient(path, null, { type: 'notice', level: 'error', text: describe(error) });
			}
			void this.refreshPath(path);
		});
		this.queues.set(path, next);
	}

	private async dispatch(path: string, clientId: string, message: FileReviewGuestMessage): Promise<void> {
		const buf = this.ensureBuffer(path, clientId);
		if (!buf) {
			this.postToClient(path, clientId, {
				type: 'state',
				state: fileReviewIdle(path, 'error', 'No active session.'),
			});
			return;
		}
		const absPath = resolveInside(buf.scope.workspace, path);
		switch (message.type) {
			case 'ready': {
				const rawBytes = existsSync(absPath) ? readFileSync(absPath) : Buffer.alloc(0);
				if (rawBytes.length > MAX_TEXT) {
					this.postToClient(path, clientId, {
						type: 'state',
						state: fileReviewIdle(path, 'too-large', 'File is too large for inline review — use Open in Editor.'),
					});
					return;
				}
				const lang = EXT_TO_LANG[extname(path).toLowerCase()] ?? 'plaintext';
				this.postToClient(path, clientId, {
					type: 'document',
					text: normalizeEol(buf.text),
					languageId: lang,
					tabSize: 2,
				});
				await this.refreshPath(path);
				return;
			}
			case 'edit': {
				const changes = Array.isArray(message.changes) ? message.changes : [];
				const res = applyChanges(buf.text, changes);
				if (!res.ok || (typeof message.length === 'number' && res.text.length !== message.length)) {
					this.postToClient(path, null, {
						type: 'notice',
						level: 'error',
						text: 'The file changed while you were editing; the last change was not applied.',
					});
					this.postToClient(path, null, { type: 'replace', text: normalizeEol(buf.text) });
					return;
				}
				buf.text = buf.eol === '\r\n' ? res.text.replace(/\n/g, '\r\n') : res.text;
				const wasDirty = buf.dirty;
				buf.dirty = buf.text !== buf.lastDiskText;
				if (wasDirty !== buf.dirty) {
					this.onDirtyChanged();
					this.postToClient(path, null, { type: 'dirty', dirty: buf.dirty });
				}
				return;
			}
			case 'save': {
				writeFileSync(absPath, buf.text, 'utf8');
				buf.lastDiskText = buf.text;
				const wasDirty = buf.dirty;
				buf.dirty = false;
				if (wasDirty) {
					this.onDirtyChanged();
					this.postToClient(path, null, { type: 'dirty', dirty: false });
				}
				await this.refreshPath(path);
				return;
			}
			case 'keepHunk': {
				if (buf.dirty) {
					this.postToClient(path, null, { type: 'notice', level: 'warn', text: 'Save the file first.' });
					return;
				}
				const change = buf.lastChange ?? await this.harness.ctx.checkpoints.change(buf.scope.workspace, buf.scope.sessionId, path);
				let hunk = findHunk(change, message.hunk);
				if (!hunk) {
					const fresh = await this.harness.ctx.checkpoints.change(buf.scope.workspace, buf.scope.sessionId, path);
					hunk = findHunk(fresh, message.hunk);
				}
				if (!hunk) {
					this.postToClient(path, null, { type: 'notice', level: 'info', text: 'This change moved — refreshed.' });
					await this.refreshPath(path);
					return;
				}
				await keepHunkAction(this.harness, buf.scope, path, hunk, this.isDirty);
				await this.refreshPath(path);
				return;
			}
			case 'undoHunk': {
				const res = await undoHunkAction(this.harness, buf.scope, path, message.hunk, this.isDirty, this.writeDiskText);
				if (res.kind === 'dirty') {
					this.postToClient(path, null, { type: 'notice', level: 'warn', text: `${res.error.message}. Nothing was changed.` });
				} else if (res.kind === 'stale') {
					this.postToClient(path, null, { type: 'notice', level: 'info', text: 'This change moved — refreshed.' });
				} else {
					buf.text = res.text;
					buf.lastDiskText = res.text;
					buf.dirty = false;
					this.postToClient(path, null, { type: 'replace', text: normalizeEol(res.text) });
				}
				await this.refreshPath(path);
				return;
			}
			case 'keepFile': {
				if (buf.dirty) {
					this.postToClient(path, null, { type: 'notice', level: 'warn', text: 'Save the file first.' });
					return;
				}
				await this.harness.ctx.checkpoints.keep(buf.scope.workspace, buf.scope.sessionId, [path]);
				await this.refreshPath(path);
				return;
			}
			case 'undoFile': {
				if (buf.dirty) {
					this.postToClient(path, null, { type: 'notice', level: 'warn', text: 'Save the file first.' });
					return;
				}
				const ok = await undoPaths(this.harness, this.ui, buf.scope.workspace, buf.scope.sessionId, [path], this.isDirty, { quiet: true });
				if (ok && existsSync(absPath)) {
					const disk = readFileSync(absPath, 'utf8');
					buf.text = disk;
					buf.lastDiskText = disk;
					buf.dirty = false;
					this.postToClient(path, null, { type: 'replace', text: normalizeEol(disk) });
				}
				await this.refreshPath(path);
				return;
			}
			case 'openEditor':
				this.onOpenEditor(path);
				return;
			case 'openDiff':
				this.onOpenDiff(path, buf.scope);
				return;
			default:
				return;
		}
	}
}
