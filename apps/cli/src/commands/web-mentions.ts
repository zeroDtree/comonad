// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import {
	pathEntry,
	rankEntries,
	REFERENCE_LIMITS,
	referenceKey,
} from '@comonad/harness/host';
import type { ReferenceRequest } from '@comonad/harness';

const execFileAsync = promisify(execFile);

const EXCLUDED_DIRS = new Set([
	'node_modules',
	'.git',
	'bower_components',
	'.next',
	'dist',
	'out',
	'build',
	'vendor',
]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export type MentionKind = 'file' | 'folder' | 'symbol' | 'selection';

export interface MentionResultItem {
	readonly kind: MentionKind;
	readonly label: string;
	readonly description: string;
	readonly badge?: 'image' | 'pdf' | 'text';
	readonly reference: ReferenceRequest;
}

export interface ActiveSelection {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
}

function badgeOf(path: string): 'image' | 'pdf' | 'text' {
	const ext = extname(path).toLowerCase();
	if (IMAGE_EXTS.has(ext)) {
		return 'image';
	}
	if (ext === '.pdf') {
		return 'pdf';
	}
	return 'text';
}

function parentOf(rel: string): string {
	const cut = rel.lastIndexOf('/');
	return cut > 0 ? rel.slice(0, cut) : 'workspace root';
}

function loadGitignoreNames(root: string): Set<string> {
	const file = join(root, '.gitignore');
	const patterns = new Set<string>();
	if (!existsSync(file)) {
		return patterns;
	}
	try {
		const raw = readFileSync(file, 'utf8');
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim().replace(/^\/+/, '').replace(/\/+$/, '');
			if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
				continue;
			}
			patterns.add(trimmed);
		}
	} catch {
		// Ignore unreadable .gitignore.
	}
	return patterns;
}

export class WebMentionsService {
	private cacheKey = '';
	private cacheAt = 0;
	private cachedFiles: string[] = [];
	private truncated = false;
	private watcher: FSWatcher | undefined;
	private watchTimer: NodeJS.Timeout | undefined;
	private watchedRoot = '';

	clear(): void {
		this.cacheKey = '';
		this.cacheAt = 0;
		this.cachedFiles = [];
		this.truncated = false;
	}

	dispose(): void {
		if (this.watchTimer) {
			clearTimeout(this.watchTimer);
			this.watchTimer = undefined;
		}
		if (this.watcher) {
			try {
				this.watcher.close();
			} catch { /* ignore */ }
			this.watcher = undefined;
		}
	}

	private ensureWatcher(root: string): void {
		if (this.watchedRoot === root && this.watcher) {
			return;
		}
		this.dispose();
		this.watchedRoot = root;
		try {
			this.watcher = watch(root, { recursive: true, persistent: false }, (_event, name) => {
				if (!name) {
					return;
				}
				const norm = String(name).replace(/\\/g, '/');
				if (norm.split('/').some(part => EXCLUDED_DIRS.has(part))) {
					return;
				}
				if (this.watchTimer) {
					clearTimeout(this.watchTimer);
				}
				this.watchTimer = setTimeout(() => this.clear(), 1_000);
			});
			this.watcher.on('error', () => {});
		} catch {
			// Fallback to TTL expiration when recursive fs.watch is unavailable.
		}
	}

	private async listFiles(
		root: string,
		excludeGitignored: boolean,
		excludeComonad: boolean,
	): Promise<{ files: string[]; truncated: boolean }> {
		this.ensureWatcher(root);
		const key = `${root}\0${excludeGitignored}\0${excludeComonad}`;
		if (this.cacheKey === key && Date.now() - this.cacheAt < 30_000) {
			return { files: this.cachedFiles, truncated: this.truncated };
		}
		const limit = REFERENCE_LIMITS.indexFiles + 1;
		let files: string[] = [];
		let usedGit = false;
		if (excludeGitignored) {
			try {
				const { stdout } = await execFileAsync(
					'git',
					['ls-files', '--cached', '--others', '--exclude-standard'],
					{ cwd: root, maxBuffer: 16 * 1024 * 1024, timeout: 8_000 },
				);
				files = stdout
					.split(/\r?\n/)
					.map(line => line.trim())
					.filter(Boolean)
					.filter(p => !p.split('/').some(seg => EXCLUDED_DIRS.has(seg)))
					.filter(p => !excludeComonad || (p !== '.comonad' && !p.startsWith('.comonad/')));
				usedGit = true;
			} catch {
				// Not a git repo or git unavailable; fall back to filesystem walk.
			}
		}
		if (!usedGit) {
			const ignored = excludeGitignored ? loadGitignoreNames(root) : new Set<string>();
			const walk = (dir: string): void => {
				if (files.length >= limit) {
					return;
				}
				let entries;
				try {
					entries = readdirSync(dir, { withFileTypes: true });
				} catch {
					return;
				}
				for (const entry of entries) {
					if (files.length >= limit) {
						return;
					}
					if (EXCLUDED_DIRS.has(entry.name)) {
						continue;
					}
					if (excludeComonad && entry.name === '.comonad') {
						continue;
					}
					if (ignored.has(entry.name)) {
						continue;
					}
					const full = join(dir, entry.name);
					if (entry.isDirectory()) {
						walk(full);
					} else if (entry.isFile()) {
						const rel = relative(root, full).split(sep).join('/');
						files.push(rel);
					}
				}
			};
			walk(root);
		}
		const truncated = files.length > REFERENCE_LIMITS.indexFiles;
		if (truncated) {
			files = files.slice(0, REFERENCE_LIMITS.indexFiles);
		}
		this.cacheKey = key;
		this.cacheAt = Date.now();
		this.cachedFiles = files;
		this.truncated = truncated;
		return { files, truncated };
	}

	async query(options: {
		workspace: string;
		kind: MentionKind;
		query: string;
		excludeGitignored: boolean;
		excludeComonad: boolean;
		pdfSupported: boolean;
		activeSelection?: ActiveSelection | null;
	}): Promise<{ items: MentionResultItem[]; hint?: string }> {
		const { workspace, kind, query, excludeGitignored, excludeComonad, pdfSupported, activeSelection } = options;
		if (kind === 'selection') {
			if (!activeSelection) {
				return { items: [], hint: 'Select code in the viewer or File Review editor first.' };
			}
			const ref: ReferenceRequest = {
				kind: 'file',
				path: activeSelection.path,
				range: { start: activeSelection.startLine, end: activeSelection.endLine },
			};
			return {
				items: [{
					kind: 'selection',
					label: `${activeSelection.path}:${activeSelection.startLine}-${activeSelection.endLine}`,
					description: parentOf(activeSelection.path),
					badge: badgeOf(activeSelection.path),
					reference: ref,
				}],
			};
		}

		const { files, truncated } = await this.listFiles(workspace, excludeGitignored, excludeComonad);

		if (kind === 'file') {
			const ranked = rankEntries(query, files.map(p => pathEntry(p)), REFERENCE_LIMITS.mentionItems);
			const items: MentionResultItem[] = ranked.map(entry => {
				const badge = badgeOf(entry.path);
				const pdfHint = badge === 'pdf' && !pdfSupported ? ' · PDF plugin not installed' : '';
				return {
					kind: 'file',
					label: entry.path,
					description: `${parentOf(entry.path)}${pdfHint}`,
					badge,
					reference: { kind: 'file', path: entry.path },
				};
			});
			const hint = items.length === 0 && truncated
				? 'Workspace index is truncated — type a more specific path.'
				: undefined;
			return { items, hint };
		}

		if (kind === 'folder') {
			const folders = new Set<string>();
			for (const file of files) {
				const parts = file.split('/');
				for (let i = 1; i < parts.length; i++) {
					folders.add(parts.slice(0, i).join('/'));
				}
			}
			const ranked = rankEntries(query, [...folders].sort().map(p => pathEntry(p)), REFERENCE_LIMITS.mentionItems);
			return {
				items: ranked.map(entry => ({
					kind: 'folder',
					label: `${entry.path}/`,
					description: parentOf(entry.path),
					reference: { kind: 'folder', path: entry.path },
				})),
			};
		}

		// kind === 'symbol' — lightweight regex symbol indexer across workspace code files.
		const needle = query.trim().toLowerCase();
		if (!needle) {
			return { items: [], hint: 'Type to search symbols' };
		}
		const symbolRe = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|def|fn|struct|impl)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
		const codeExts = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.cpp', '.h']);
		const seen = new Set<string>();
		const items: MentionResultItem[] = [];
		for (const rel of files) {
			if (items.length >= REFERENCE_LIMITS.mentionItems) {
				break;
			}
			if (!codeExts.has(extname(rel).toLowerCase())) {
				continue;
			}
			let text: string;
			try {
				text = readFileSync(join(workspace, rel), 'utf8');
			} catch {
				continue;
			}
			symbolRe.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = symbolRe.exec(text)) !== null) {
				const symbol = match[1];
				if (!symbol.toLowerCase().includes(needle)) {
					continue;
				}
				const ref: ReferenceRequest = { kind: 'symbol', path: rel, symbol };
				const key = referenceKey(ref);
				if (seen.has(key)) {
					continue;
				}
				seen.add(key);
				const line = text.slice(0, match.index).split('\n').length;
				items.push({
					kind: 'symbol',
					label: symbol,
					description: `${rel}:${line}`,
					reference: ref,
				});
				if (items.length >= REFERENCE_LIMITS.mentionItems) {
					break;
				}
			}
		}
		return { items };
	}
}
