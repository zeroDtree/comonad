// SPDX-License-Identifier: AGPL-3.0-only
import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative } from 'node:path';
import type { Ignore } from 'ignore';
import { brokerFromEnv, runBrokerExec } from '../lib/broker-client';
import { gitReadArgv, type GitReadCommand } from '../lib/broker-protocol';
import { deniedFiles, deniedGitExcludes, formatResult, guardPath, isDeniedRead, isInside, runCommand, sandboxNested } from '../lib/sandbox';
import { objectSchema, type ToolContext, type ToolSpec } from '../lib/types';
import { DEFAULT_IGNORE_OPTIONS, WorkspaceIgnore } from '../lib/workspace-ignore';
import { toolset } from '../services/tools';

export function fileLimit(max = 200): number {
	return Number.isFinite(max) ? Math.min(400, Math.max(1, Math.floor(max))) : 200;
}

async function workspaceRoot({ policy, signal }: ToolContext): Promise<string> {
	signal.throwIfAborted();
	const root = await guardPath(policy.workingDirectory, '.', {
		access: 'read',
		sandboxMode: policy.sandboxMode,
		denyReadPaths: policy.denyReadPaths,
	});
	return realpath(root);
}

export const findFiles: ToolSpec = {
	name: 'find_files',
	description: 'Find files in the workspace by glob pattern, for example `**/*.test.ts`.',
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: true,
	parameters: objectSchema({ glob: { type: 'string' }, max: { type: 'number' } }, ['glob']),
	async execute(args, ctx) {
		const { glob, max } = args as { glob: string; max?: number };
		const root = await workspaceRoot(ctx);
		const ignores = new WorkspaceIgnore(root);
		const readable = (path: string) => !isDeniedRead(root, path, ctx.policy.denyReadPaths);
		const pattern = glob.replace(/^\.\//, '');
		const limit = fileLimit(max);
		const files: string[] = [];

		// The glob only filters relative names. It never controls which directory is opened.
		const walk = async (prefix: string, parent?: Ignore): Promise<void> => {
			ctx.signal.throwIfAborted();
			const directory = join(root, prefix);
			let entries;
			try {
				entries = await readdir(directory, { withFileTypes: true });
			} catch (error) {
				if (!prefix) {
					throw error;
				}
				return;
			}
			const matcher = await ignores.loadDirectory(directory, parent, readable);
			entries.sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of entries) {
				ctx.signal.throwIfAborted();
				if (files.length >= limit) {
					break;
				}
				if (!entry.isFile() && !entry.isDirectory()) {
					continue;
				}
				const name = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (ignores.ignoredWith(matcher, name, entry.isDirectory(), DEFAULT_IGNORE_OPTIONS) || !readable(join(root, name))) {
					continue;
				}
				if (entry.isDirectory()) {
					await walk(name, matcher);
				} else if (posix.matchesGlob(name, pattern)) {
					files.push(name);
				}
			}
		};
		await walk('');
		ctx.signal.throwIfAborted();
		return files.join('\n') || '(no files)';
	},
};

/** Git rejects absolute pathspecs outside its tree. Retain both the named and real paths inside. */
async function gitExcludes(root: string, { policy }: ToolContext): Promise<string[]> {
	const patterns = new Set<string>();
	for (const path of policy.denyReadPaths) {
		if (!isAbsolute(path)) {
			patterns.add(path);
			continue;
		}
		if (isInside(policy.workingDirectory, path)) {
			patterns.add(join(root, relative(policy.workingDirectory, path)));
		}
		const target = await realpath(path).catch(() => path);
		if (isInside(root, target)) {
			patterns.add(target);
		}
	}
	const excludes = deniedGitExcludes([...patterns]);
	for (const name of patterns) {
		// Git's **/name glob matches a file, but does not exclude a directory's descendants.
		if (name && name !== '.env' && !/[*/\\]/.test(name)) {
			excludes.push(`:(exclude,glob)**/${name}/**`);
		}
	}
	return excludes;
}

export const gitDiff: ToolSpec = {
	name: 'git_diff',
	description: 'Show the git status and the diff of the workspace. Useful before committing or reviewing changes.',
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: true,
	parameters: objectSchema({ staged: { type: 'boolean' } }),
	async execute(args, ctx) {
		const { staged } = args as { staged?: boolean };
		const workspace = await workspaceRoot(ctx);
		const broker = brokerFromEnv();
		if (!broker && sandboxNested()) {
			throw new Error('NestedSandboxUnsupported: git_diff requires an authenticated broker inside a sandbox');
		}
		const denyReadPaths = deniedFiles(workspace, ctx.policy.denyReadPaths);
		const excludes = await gitExcludes(workspace, ctx);
		const timeoutMs = 20_000;
		const run = (git: GitReadCommand['git']) => {
			ctx.signal.throwIfAborted();
			const command = { git, excludes, denyReadPaths };
			if (broker) {
				return runBrokerExec(broker, {
					type: 'exec',
					tool: 'run_shell_readonly',
					command,
					cwd: workspace,
					workspace,
					mode: ctx.policy.sandboxMode === 'workspace-read' ? 'workspace-read' : 'read-only',
					timeoutMs,
				}, ctx.signal);
			}
			return runCommand(gitReadArgv(command, workspace), workspace, {
				sandboxMode: ctx.policy.sandboxMode,
				write: 'none',
				network: false,
				filterEnv: true,
				denyReadPaths,
				timeoutMs,
				signal: ctx.signal,
			});
		};
		const status = await run('status');
		const diff = await run(staged ? 'staged' : 'diff');
		// Git may warn on stderr about directories the OS sandbox refused to enumerate. Those
		// names are themselves private. Successful commands only need their porcelain/patch.
		const output = (result: typeof status, limit: number) =>
			formatResult(result.code === 0 ? { ...result, stderr: '' } : result, limit);
		const parts = [output(status, 6_000)];
		if (diff.stdout.trim() || diff.code !== 0) {
			parts.push(output(diff, 30_000));
		}
		return parts.join('\n\n');
	},
};

/** Default workspace row. Editor hosts substitute their native search and editor capabilities. */
export const workspaceTools = toolset([findFiles, gitDiff]);
