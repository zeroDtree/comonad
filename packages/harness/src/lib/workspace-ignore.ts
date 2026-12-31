// SPDX-License-Identifier: AGPL-3.0-only
import ignore, { type Ignore } from 'ignore';
import type { ExecutionHost } from '../contracts/execution';
import { executionFor } from './local-execution';
import { join, relative, sep } from 'node:path';

/**
 * The two @ discovery switches, read from settings. Fixed build/VCS directories are always left
 * out by the discovery callers; these flags only add `.gitignore` and `.comonad` to that set.
 */
export interface IgnoreOptions {
	excludeGitignored: boolean;
	excludeComonad: boolean;
}

export const DEFAULT_IGNORE_OPTIONS: IgnoreOptions = { excludeGitignored: true, excludeComonad: true };

/** Directories no picker ever searches, independent of the two user switches. */
const FIXED_DIRS = new Set(['node_modules', '.git', 'bower_components', '.next', 'dist', 'out', 'build', 'vendor']);
const CACHE_TTL_MS = 5_000;

interface CacheEntry {
	matcher: Ignore;
	at: number;
}

const cache = new Map<string, CacheEntry>();

/** Tests and a settings change can drop the parsed matchers; the next call re-reads the files. */
export function clearWorkspaceIgnoreCache(): void {
	cache.clear();
}

function slash(path: string): string {
	return path.split(sep).join('/');
}

function normalise(root: string, path: string): string {
	const relativePath = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? relative(root, path) : path;
	return slash(relativePath).replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * `.gitignore` for one workspace, parsed once and shared by the picker and the folder overview.
 * Patterns are evaluated with the `ignore` package, so globs, negations and directory rules match
 * git; nested files are folded in with their directory as a prefix. `.comonad` is decided by its
 * own switch before the matcher, because this repository gitignores it and the switch must still
 * be able to reveal it.
 */
export class WorkspaceIgnore {
	constructor(
		readonly root: string,
		private readonly execution: ExecutionHost = executionFor(),
	) {}

	async ignored(path: string, directory: boolean, options: IgnoreOptions): Promise<boolean> {
		return this.ignoredWith(await this.matcher(), path, directory, options);
	}

	/** Same test as `ignored`, against a matcher the caller already loaded. */
	ignoredWith(matcher: Ignore, path: string, directory: boolean, options: IgnoreOptions): boolean {
		const relativePath = normalise(this.root, path);
		if (!relativePath || relativePath === '.') {
			return false;
		}
		const parts = relativePath.split('/');
		if (parts.some((part) => FIXED_DIRS.has(part))) {
			return true;
		}
		if (parts[0] === '.comonad') {
			return options.excludeComonad;
		}
		if (!options.excludeGitignored) {
			return false;
		}
		return matcher.ignores(directory ? `${relativePath}/` : relativePath);
	}

	/** The parsed matcher, for a caller that will test many paths. */
	async load(): Promise<Ignore> {
		return this.matcher();
	}

	/**
	 * Load rules on descent, after the caller has checked the directory. A restricted walk must
	 * neither scan denied subtrees nor use cached rules read under another session's policy.
	 * Siblings can share their parent's matcher until they have rules of their own.
	 */
	async loadDirectory(directory: string, parent: Ignore | undefined, readable: (path: string) => boolean): Promise<Ignore> {
		const rules = await readRules(this.execution, join(directory, '.gitignore'), readable);
		if (!parent) {
			const matcher = ignore();
			const git = join(directory, '.git');
			const info = join(git, 'info');
			// info/exclude has lower priority. Do not follow worktree pointers or symlinked metadata.
			if (readable(git) && (await isDirectory(this.execution, git)) && readable(info) && (await isDirectory(this.execution, info))) {
				matcher.add(await readRules(this.execution, join(info, 'exclude'), readable));
			}
			return matcher.add(rules);
		}
		if (!rules) {
			return parent;
		}
		const matcher = ignore().add(parent);
		addNested(matcher, relative(this.root, directory), rules);
		return matcher;
	}

	private async matcher(): Promise<Ignore> {
		const cached = cache.get(this.root);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
			return cached.matcher;
		}
		const readable = () => true;
		const matcher = await this.loadDirectory(this.root, undefined, readable);
		const walk = async (directory: string): Promise<void> => {
			let children;
			try {
				children = await this.execution.list(directory);
			} catch {
				return;
			}
			for (const child of children) {
				if (!child.isDirectory() || FIXED_DIRS.has(child.name) || child.name === '.comonad') {
					continue;
				}
				const absolute = join(directory, child.name);
				const rules = await readRules(this.execution, join(absolute, '.gitignore'), readable);
				if (rules) {
					addNested(matcher, relative(this.root, absolute), rules);
				}
				await walk(absolute);
			}
		};
		await walk(this.root);
		cache.set(this.root, { matcher, at: Date.now() });
		return matcher;
	}
}

/** Fold a nested file in with its directory prefix; a bare name matches at any depth below it. */
function addNested(matcher: Ignore, directory: string, text: string): void {
	const prefix = slash(directory).replace(/[\\*?\[\]]/g, '\\$&');
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		const negated = trimmed.startsWith('!');
		const rule = negated ? trimmed.slice(1) : trimmed;
		const body = rule.replace(/^\/+/, '');
		if (!body) {
			continue;
		}
		// A leading or internal slash anchors the name. A trailing slash only selects directories.
		const anchored = rule.replace(/\/$/, '').includes('/');
		matcher.add(`${negated ? '!' : ''}/${prefix}/${anchored ? '' : '**/'}${body}`);
	}
}

async function isDirectory(execution: ExecutionHost, path: string): Promise<boolean> {
	try {
		return (await execution.lstat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function readRules(execution: ExecutionHost, path: string, readable: (path: string) => boolean): Promise<string> {
	if (!readable(path)) {
		return '';
	}
	try {
		return (await execution.lstat(path)).isFile() ? (await execution.read(path)).toString('utf8') : '';
	} catch {
		return '';
	}
}
