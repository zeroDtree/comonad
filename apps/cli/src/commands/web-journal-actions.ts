// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import {
	ChangedOutsideError,
	DirtyEditorError,
	type FileChange,
	resolveInside,
} from '@comonad/harness/host';
import type { Harness } from '@comonad/harness';
import { diffLines, editForHunk, revertHunk, type LineHunk } from '@comonad/harness/browser';
import { findHunk } from '@comonad/ui-chat/shared/review-model';
import type { WebUiPrompt } from './web-ui-prompt';

export const SHELL_NOTE = 'Changes made by shell commands are not tracked here — review them with git.';

export interface JournalScope {
	readonly sessionId: string;
	readonly workspace: string;
}

export function journalScope(harness: Harness, fallbackWorkspace: string): JournalScope | undefined {
	const session = harness.ctx.sessions.active();
	if (!session) {
		return undefined;
	}
	return {
		sessionId: session.id,
		workspace: session.policy.workingDirectory || fallbackWorkspace,
	};
}

export async function journalPending(
	harness: Harness,
	scope: JournalScope,
	isDirty: (path: string) => boolean,
	options?: { diff?: boolean; includeExcluded?: boolean; paths?: readonly string[] },
): Promise<{ available: boolean; files: { path: string; created?: boolean; deleted?: boolean; changedOutside?: boolean; dirty?: boolean; additions: number; deletions: number }[] }> {
	return harness.ctx.checkpoints.pending(scope.workspace, scope.sessionId, isDirty, options as never);
}

export async function decideOutside(
	ui: WebUiPrompt,
	paths: readonly string[],
): Promise<'all' | string[] | undefined> {
	if (!paths.length) {
		return 'all';
	}
	const noun = paths.length === 1 ? 'This file was' : `${paths.length} files were`;
	const action = await ui.confirm({
		title: 'Files changed outside Comonad',
		message: `${noun} modified outside the agent since the last write. Restoring will discard those edits.`,
		detail: paths.slice(0, 12).join('\n') + (paths.length > 12 ? `\n… and ${paths.length - 12} more` : ''),
		modal: true,
		buttons: [
			{ id: 'all', label: 'Restore all', kind: 'danger' },
			{ id: 'pick', label: 'Choose per file', kind: 'secondary' },
			{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
		],
	});
	if (action === 'all') {
		return 'all';
	}
	if (action !== 'pick') {
		return undefined;
	}
	const chosen = await ui.quickPick({
		title: 'Restore which changed files?',
		placeholder: 'Select files whose external edits may be overwritten',
		canPickMany: true,
		items: paths.map(path => ({ id: path, label: path, picked: false })),
	});
	if (!chosen || chosen.length === 0) {
		return undefined;
	}
	return chosen;
}

export function explainDirty(ui: WebUiPrompt, error: DirtyEditorError): void {
	ui.notify('warn', `Comonad: ${error.message}. Nothing was changed.`);
}

export async function restoreTo(
	harness: Harness,
	ui: WebUiPrompt,
	workspace: string,
	sessionId: string,
	mark: Parameters<Harness['ctx']['checkpoints']['revert']>[2],
	isDirty: (path: string) => boolean,
): Promise<boolean> {
	try {
		await harness.ctx.checkpoints.revert(workspace, sessionId, mark, { isDirty });
		return true;
	} catch (error) {
		if (error instanceof ChangedOutsideError) {
			const overwrite = await decideOutside(ui, error.paths);
			if (!overwrite) {
				return false;
			}
			const skip = overwrite === 'all' ? [] : error.paths.filter(p => !overwrite.includes(p));
			await harness.ctx.checkpoints.revert(workspace, sessionId, mark, {
				isDirty,
				overwrite,
				skip,
			});
			return true;
		}
		if (error instanceof DirtyEditorError) {
			explainDirty(ui, error);
			return false;
		}
		throw error;
	}
}

export async function undoPaths(
	harness: Harness,
	ui: WebUiPrompt,
	workspace: string,
	sessionId: string,
	paths: readonly string[],
	isDirty: (path: string) => boolean,
	options: { quiet?: boolean } = {},
): Promise<boolean> {
	if (!paths.length) {
		return false;
	}
	try {
		await harness.ctx.checkpoints.undo(workspace, sessionId, [...paths], { isDirty });
		if (!options.quiet) {
			ui.notify('info', `Undid changes in ${paths.length} file(s).`);
		}
		return true;
	} catch (error) {
		if (error instanceof ChangedOutsideError) {
			const overwrite = await decideOutside(ui, error.paths);
			if (!overwrite) {
				return false;
			}
			const wanted = overwrite === 'all'
				? [...paths]
				: paths.filter(p => overwrite.includes(p) || !error.paths.includes(p));
			if (!wanted.length) {
				return false;
			}
			await harness.ctx.checkpoints.undo(workspace, sessionId, wanted, { isDirty, overwrite });
			if (!options.quiet) {
				ui.notify('info', `Undid changes in ${wanted.length} file(s).`);
			}
			return true;
		}
		if (error instanceof DirtyEditorError) {
			explainDirty(ui, error);
			return false;
		}
		throw error;
	}
}

function sameDocumentText(left: string, right: string): boolean {
	return left.replace(/\r\n?/g, '\n') === right.replace(/\r\n?/g, '\n');
}

export async function keepHunkAction(
	harness: Harness,
	scope: JournalScope,
	path: string,
	hunk: LineHunk,
	isDirty: (path: string) => boolean,
): Promise<void> {
	await harness.ctx.checkpoints.keepHunk(scope.workspace, scope.sessionId, path, hunk, {
		isDirty,
		overwrite: 'all',
	});
}

export type UndoHunkOutcome =
	| { readonly kind: 'done'; readonly change: FileChange; readonly text: string }
	| { readonly kind: 'stale' }
	| { readonly kind: 'dirty'; readonly error: DirtyEditorError };

export async function undoHunkAction(
	harness: Harness,
	scope: JournalScope,
	path: string,
	key: string,
	isDirty: (path: string) => boolean,
	writeText: (absPath: string, text: string) => void,
): Promise<UndoHunkOutcome> {
	if (isDirty(path)) {
		return { kind: 'dirty', error: new DirtyEditorError([path]) };
	}
	let change: FileChange;
	try {
		change = await harness.ctx.checkpoints.change(scope.workspace, scope.sessionId, path);
	} catch {
		return { kind: 'stale' };
	}
	if (change.binary || change.truncated) {
		return { kind: 'stale' };
	}
	const located = findHunk(change, key);
	if (!located) {
		return { kind: 'stale' };
	}
	const absPath = resolveInside(scope.workspace, path);
	const diskText = readFileSync(absPath, 'utf8');
	if (!sameDocumentText(diskText, change.current)) {
		return { kind: 'stale' };
	}
	let nextText: string;
	try {
		revertHunk(diskText, located);
		const eol = diskText.includes('\r\n') ? '\r\n' : '\n';
		const edit = editForHunk(diskText, eol, located);
		if (edit.start === edit.end && edit.text === '') {
			return { kind: 'stale' };
		}
		nextText = diskText.slice(0, edit.start) + edit.text + diskText.slice(edit.end);
	} catch {
		return { kind: 'stale' };
	}
	harness.ctx.sessions.assertWritable?.(scope.sessionId);
	writeText(absPath, nextText);
	if (!change.changedOutside) {
		await harness.ctx.checkpoints.amend(scope.workspace, scope.sessionId, path);
	}
	const updated: FileChange = {
		...change,
		current: nextText,
		hunks: diffLines(change.baseline, nextText).hunks,
	};
	return { kind: 'done', change: updated, text: nextText };
}
