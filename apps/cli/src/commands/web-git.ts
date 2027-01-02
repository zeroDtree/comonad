// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveInside } from '@comonad/harness/host';

const execFileAsync = promisify(execFile);

export type GitGroup = 'merge' | 'staged' | 'changes' | 'untracked';

export interface GitChangeEntry {
	readonly repoRoot: string;
	readonly path: string;
	readonly relative: string;
	readonly group: GitGroup;
	readonly code: string;
}

export interface GitRepoState {
	readonly root: string;
	readonly name: string;
	readonly branch: string;
	readonly changes: readonly GitChangeEntry[];
}

export interface GitStatusPayload {
	readonly isRepo: boolean;
	readonly branch: string;
	readonly repos: readonly GitRepoState[];
	readonly changes: readonly GitChangeEntry[];
}

function statusLetter(xy: string, group: GitGroup): string {
	if (group === 'untracked') {
		return '?';
	}
	if (group === 'merge') {
		return 'U';
	}
	const ch = group === 'staged' ? xy[0] : xy[1];
	if (ch === 'A' || ch === 'M' || ch === 'D' || ch === 'R' || ch === 'C' || ch === 'U') {
		return ch;
	}
	return 'M';
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync('git', [...args], {
		cwd,
		maxBuffer: 12 * 1024 * 1024,
		timeout: 20_000,
	});
}

/** Discover the workspace root repo plus immediate nested git repos if the root isn't one. */
async function discoverRepos(workspace: string): Promise<string[]> {
	try {
		const { stdout } = await runGit(workspace, ['rev-parse', '--show-toplevel']);
		const top = stdout.trim();
		if (top) {
			return [resolve(top)];
		}
	} catch {
		// Check nested directories below.
	}
	const found: string[] = [];
	const { readdirSync } = await import('node:fs');
	let entries;
	try {
		entries = readdirSync(workspace, { withFileTypes: true });
	} catch {
		return found;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
			continue;
		}
		const candidate = join(workspace, entry.name);
		if (existsSync(join(candidate, '.git'))) {
			found.push(resolve(candidate));
		}
	}
	return found.sort();
}

export class WebGitService {
	private watchers: FSWatcher[] = [];
	private timer: NodeJS.Timeout | undefined;
	private disposed = false;

	constructor(
		private readonly workspace: string,
		private readonly onChanged: () => void,
	) {
		void this.setupWatchers();
	}

	private async setupWatchers(): Promise<void> {
		this.disposeWatchers();
		const repos = await discoverRepos(this.workspace);
		if (this.disposed) {
			return;
		}
		const schedule = () => {
			if (this.timer) {
				clearTimeout(this.timer);
			}
			this.timer = setTimeout(() => {
				this.timer = undefined;
				if (!this.disposed) {
					this.onChanged();
				}
			}, 120);
		};
		for (const repo of repos) {
			const gitDir = join(repo, '.git');
			if (!existsSync(gitDir)) {
				continue;
			}
			try {
				const w = watch(gitDir, { persistent: false }, (_event, name) => {
					if (name && (name.includes('lock') || name.startsWith('objects'))) {
						return;
					}
					schedule();
				});
				w.on('error', () => {});
				this.watchers.push(w);
			} catch {
				// Ignore unwatcheable git directories.
			}
		}
		try {
			const rootWatcher = watch(this.workspace, { recursive: true, persistent: false }, (_event, name) => {
				if (!name) {
					return;
				}
				const norm = String(name).replace(/\\/g, '/');
				if (
					norm.startsWith('.git/')
					|| norm.includes('/node_modules/')
					|| norm.startsWith('node_modules/')
					|| norm.includes('/dist/')
					|| norm.startsWith('dist/')
					|| norm.startsWith('.comonad/')
				) {
					return;
				}
				schedule();
			});
			rootWatcher.on('error', () => {});
			this.watchers.push(rootWatcher);
		} catch {
			// Recursive fs.watch may be unsupported on some platforms; manual refresh still works.
		}
	}

	private disposeWatchers(): void {
		for (const w of this.watchers) {
			try {
				w.close();
			} catch {
				// Ignore close errors.
			}
		}
		this.watchers = [];
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.disposeWatchers();
	}

	async status(): Promise<GitStatusPayload> {
		const repoRoots = await discoverRepos(this.workspace);
		if (repoRoots.length === 0) {
			return { isRepo: false, branch: '', repos: [], changes: [] };
		}
		const repos: GitRepoState[] = [];
		const allChanges: GitChangeEntry[] = [];
		for (const repoRoot of repoRoots) {
			let branch = '';
			try {
				const { stdout } = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
				branch = stdout.trim();
			} catch {
				branch = '';
			}
			let stdout = '';
			try {
				const res = await runGit(repoRoot, ['status', '--porcelain=v1', '-uall']);
				stdout = res.stdout;
			} catch {
				continue;
			}
			const seen = new Set<string>();
			const repoChanges: GitChangeEntry[] = [];
			const push = (rawPath: string, xy: string, group: GitGroup) => {
				const path = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()! : rawPath;
				const key = `${repoRoot}\0${group}\0${path}`;
				if (seen.has(key)) {
					return;
				}
				seen.add(key);
				const entry: GitChangeEntry = {
					repoRoot,
					path,
					relative: path,
					group,
					code: statusLetter(xy, group),
				};
				repoChanges.push(entry);
				allChanges.push(entry);
			};
			for (const line of stdout.split(/\r?\n/)) {
				if (line.length < 4) {
					continue;
				}
				const x = line[0];
				const y = line[1];
				const rawPath = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
				if (x === '!' && y === '!') {
					continue;
				}
				if (x === '?' && y === '?') {
					push(rawPath, x + y, 'untracked');
				} else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
					push(rawPath, x + y, 'merge');
				} else {
					if (x !== ' ') {
						push(rawPath, x + y, 'staged');
					}
					if (y !== ' ') {
						push(rawPath, x + y, 'changes');
					}
				}
			}
			const order: Record<GitGroup, number> = { merge: 0, staged: 1, changes: 2, untracked: 3 };
			repoChanges.sort((a, b) => order[a.group] - order[b.group] || a.path.localeCompare(b.path));
			const name = repoRoot.split(/[\\/]/).pop() || repoRoot;
			repos.push({ root: repoRoot, name, branch, changes: repoChanges });
		}
		return {
			isRepo: repos.length > 0,
			branch: repos[0]?.branch ?? '',
			repos,
			changes: allChanges,
		};
	}

	private async resolveRepo(repoRoot?: string): Promise<string> {
		const workspace = resolve(this.workspace);
		if (!repoRoot) {
			return workspace;
		}
		const candidate = resolve(repoRoot);
		const repos = await discoverRepos(workspace);
		const { realpathSync } = await import('node:fs');
		const canonical = (p: string): string => {
			try {
				return realpathSync(p);
			} catch {
				return resolve(p);
			}
		};
		const wanted = canonical(candidate);
		const matched = repos.find((repo) => canonical(repo.root) === wanted);
		if (!matched) {
			throw new Error(`Repository escapes workspace: ${repoRoot}`);
		}
		return canonical(matched.root);
	}

	async diff(relPath: string, group: GitGroup, repoRoot?: string): Promise<{ path: string; group: GitGroup; diff: string; leftLabel: string; rightLabel: string }> {
		const root = await this.resolveRepo(repoRoot);
		resolveInside(root, relPath);
		if (group === 'staged') {
			const { stdout } = await runGit(root, ['diff', '--cached', '--', relPath]);
			return { path: relPath, group, diff: stdout, leftLabel: 'HEAD', rightLabel: 'Index' };
		}
		if (group === 'merge') {
			let ours = '';
			let theirs = '';
			try {
				ours = (await runGit(root, ['show', `:2:${relPath}`])).stdout;
			} catch { /* empty */ }
			try {
				theirs = (await runGit(root, ['show', `:3:${relPath}`])).stdout;
			} catch { /* empty */ }
			const { stdout } = await runGit(root, ['diff', '--', relPath]).catch(() => ({ stdout: '' }));
			const body = stdout || `--- ours (:2:${relPath})\n${ours}\n+++ theirs (:3:${relPath})\n${theirs}`;
			return { path: relPath, group, diff: body, leftLabel: 'Ours (:2)', rightLabel: 'Theirs (:3)' };
		}
		if (group === 'untracked') {
			const full = resolveInside(root, relPath);
			const { readFileSync } = await import('node:fs');
			const content = readFileSync(full, 'utf8');
			const lines = content.split(/\r?\n/).map(line => '+' + line).join('\n');
			return { path: relPath, group, diff: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${content.split(/\r?\n/).length} @@\n${lines}`, leftLabel: 'Empty', rightLabel: 'Working Tree' };
		}
		const { stdout } = await runGit(root, ['diff', '--', relPath]);
		return { path: relPath, group, diff: stdout, leftLabel: 'Index', rightLabel: 'Working Tree' };
	}

	async stage(relPath: string, repoRoot?: string): Promise<GitStatusPayload> {
		const root = await this.resolveRepo(repoRoot);
		resolveInside(root, relPath);
		await runGit(root, ['add', '--', relPath]);
		return this.status();
	}

	async unstage(relPath: string, repoRoot?: string): Promise<GitStatusPayload> {
		const root = await this.resolveRepo(repoRoot);
		resolveInside(root, relPath);
		await runGit(root, ['restore', '--staged', '--', relPath]);
		return this.status();
	}

	async discard(relPath: string, untracked: boolean, repoRoot?: string): Promise<GitStatusPayload> {
		const root = await this.resolveRepo(repoRoot);
		resolveInside(root, relPath);
		if (untracked) {
			await runGit(root, ['clean', '-fd', '--', relPath]);
		} else {
			await runGit(root, ['restore', '--', relPath]);
		}
		return this.status();
	}

	async stageAll(repoRoot?: string): Promise<GitStatusPayload> {
		const repos = repoRoot ? [await this.resolveRepo(repoRoot)] : await discoverRepos(this.workspace);
		for (const root of repos) {
			await runGit(root, ['add', '-A']);
		}
		return this.status();
	}

	async unstageAll(repoRoot?: string): Promise<GitStatusPayload> {
		const repos = repoRoot ? [await this.resolveRepo(repoRoot)] : await discoverRepos(this.workspace);
		for (const root of repos) {
			await runGit(root, ['restore', '--staged', '.']).catch(async () => {
				await runGit(root, ['reset', 'HEAD']);
			});
		}
		return this.status();
	}
}
