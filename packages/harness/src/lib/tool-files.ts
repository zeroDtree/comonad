// SPDX-License-Identifier: AGPL-3.0-only
import { dirname, join, relative, sep } from 'node:path';
import type { Ignore } from 'ignore';
import { missingAncestor } from './created';
import { executionFor } from './local-execution';
import { guardPath, isDeniedRead, isInside, PathEscapeError } from './sandbox';
import type { ToolContext } from './types';
import { DEFAULT_IGNORE_OPTIONS, WorkspaceIgnore } from './workspace-ignore';

export function readable({ policy, signal }: ToolContext, path: string): Promise<string> {
	signal.throwIfAborted();
	return guardPath(policy.workingDirectory, path, {
		access: 'read',
		sandboxMode: policy.sandboxMode,
		denyReadPaths: policy.denyReadPaths,
		canonical: true,
	});
}

/**
 * File and plan tools share the journal lock. Both the read in a read-modify-write and the
 * existence checks for deletion provenance must happen after any earlier write has settled.
 */
export async function writeText(ctx: ToolContext, path: string, change: string | ((current: string) => string)): Promise<void> {
	const { policy, signal } = ctx;
	signal.throwIfAborted();
	const { workingDirectory, sandboxMode, denyReadPaths } = policy;
	const guard = { access: 'write', sandboxMode, denyReadPaths } as const;
	const target = await guardPath(workingDirectory, path, guard);
	const execution = executionFor(ctx);
	const destination = () => guardPath(workingDirectory, target, { ...guard, canonical: true });
	const write = async () => {
		signal.throwIfAborted();
		const real = await destination();
		let created = false;
		let createdDir: string | undefined;
		let content: string;
		if (typeof change === 'string') {
			content = change;
			try {
				await execution.lstat(real);
			} catch (error) {
				// An inaccessible file never counts as a new one.
				created = (error as NodeJS.ErrnoException).code === 'ENOENT';
			}
			if (created) {
				createdDir = await missingAncestor(dirname(target), workingDirectory, execution);
			}
		} else {
			content = change((await execution.read(real, { signal })).toString('utf8'));
		}
		if ((await destination()) !== real) {
			throw new PathEscapeError(`the write destination changed: ${path}`);
		}
		signal.throwIfAborted();
		await execution.write(real, content, signal);
		if (createdDir) {
			ctx.noteCreatedDir?.(createdDir);
		}
		if (created) {
			ctx.noteCreated?.(target);
		}
	};
	if (ctx.edit) {
		await ctx.edit(target, write);
	} else {
		await write();
	}
}

/**
 * Walk only the requested subtree, loading .gitignore rules as we descend. Never follow
 * directory links, open denied paths for ignore discovery, or share rules between policies.
 * A visitor returning false stops the walk.
 */
export async function walkFiles(
	ctx: ToolContext,
	workspace: string,
	root: string,
	visit: (file: string) => boolean | Promise<boolean>,
): Promise<void> {
	const execution = executionFor(ctx);
	const base = isInside(workspace, root) ? workspace : root;
	const ignores = new WorkspaceIgnore(base, execution);
	const allowed = (path: string) => !isDeniedRead(workspace, path, ctx.policy.denyReadPaths);
	const walk = async (directory: string, parent?: Ignore): Promise<boolean> => {
		ctx.signal.throwIfAborted();
		let entries;
		try {
			entries = await execution.list(directory);
		} catch (error) {
			if (directory === root) {
				throw error;
			}
			return true;
		}
		const matcher = await ignores.loadDirectory(directory, parent, allowed);
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			ctx.signal.throwIfAborted();
			if (!entry.isDirectory() && !entry.isFile()) {
				continue;
			}
			const path = join(directory, entry.name);
			if (!allowed(path) || ignores.ignoredWith(matcher, path, entry.isDirectory(), DEFAULT_IGNORE_OPTIONS)) {
				continue;
			}
			if (!(entry.isDirectory() ? await walk(path, matcher) : await visit(path))) {
				return false;
			}
		}
		return true;
	};

	// A grep scoped to a subdirectory must still obey rules in its parents.
	let ancestor = base;
	let parent: Ignore | undefined;
	for (const part of relative(base, root).split(sep).filter(Boolean)) {
		ctx.signal.throwIfAborted();
		parent = await ignores.loadDirectory(ancestor, parent, allowed);
		ancestor = join(ancestor, part);
		if (!allowed(ancestor) || ignores.ignoredWith(parent, ancestor, true, DEFAULT_IGNORE_OPTIONS)) {
			return;
		}
	}
	await walk(root, parent);
	ctx.signal.throwIfAborted();
}
