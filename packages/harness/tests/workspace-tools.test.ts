// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Context } from 'cordis';
import type { ToolContext } from '../src/lib/types';
import { sandboxAvailable } from '../src/lib/sandbox';
import { clearWorkspaceIgnoreCache, WorkspaceIgnore } from '../src/lib/workspace-ignore';
import { Tools } from '../src/services/tools';
import { fileLimit, findFiles, gitDiff, workspaceTools } from '../src/tools/workspace';

function context(workingDirectory: string, denyReadPaths: string[] = []): ToolContext {
	return {
		policy: { workingDirectory, sandboxMode: 'workspace-read', denyReadPaths },
		signal: new AbortController().signal,
	} as ToolContext;
}

function put(root: string, file: string, value = 'example\n'): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, value);
}

async function workspace(run: (root: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'comonad-workspace-tools-'));
	try {
		await run(root);
	} finally {
		clearWorkspaceIgnoreCache();
		rmSync(root, { recursive: true, force: true });
	}
}

suite('Node workspace tools', () => {
	test('the workspace row owns both tools and no editor capabilities', async () => {
		const ctx = new Context();
		ctx.provide('approval', {} as Context['approval']);
		const registry = ctx.plugin(Tools);
		await registry;
		try {
			const row = ctx.plugin(workspaceTools);
			await row;
			assert.deepStrictEqual(ctx.tools.all().map((tool) => tool.name), ['find_files', 'git_diff']);
			for (const tool of ctx.tools.all()) {
				assert.strictEqual(tool.capability, 'ro');
				assert.strictEqual(tool.needsWorkspace, true);
				assert.strictEqual(tool.needsNetwork, false);
			}
			await row.dispose();
			assert.deepStrictEqual(ctx.tools.all(), []);
		} finally {
			await registry.dispose();
		}
	});

	test('find_files respects nested rules, negations, fixed directories and policy before counting hits', () => workspace(async (root) => {
		put(root, '.git/info/exclude', 'hidden.ts\nkeep.ts\n');
		put(root, '.gitignore', '*.spec.ts\n!keep.ts\n');
		put(root, 'src/.gitignore', '!keep.spec.ts\n/root.ts\ngenerated/\n');
		for (const path of [
			'hidden.ts', 'keep.ts', 'drop.spec.ts', 'node_modules/a.ts', 'dist/a.ts', '.comonad/plan.ts',
			'src/deeper/generated/a.ts', 'src/root.ts', 'src/deeper/root.ts', 'src/keep.spec.ts',
			'other/keep.spec.ts', 'denied/a.ts', 'src/private.ts', 'src/token.ts', 'src/key.ts',
		]) {
			put(root, path);
		}
		const ctx = context(root, ['denied', 'src/private.ts', 'token.ts', join(root, 'src/key.ts')]);
		assert.strictEqual(await findFiles.execute({ glob: './**/*.ts' }, ctx), 'keep.ts\nsrc/deeper/root.ts\nsrc/keep.spec.ts');
		assert.strictEqual(await findFiles.execute({ glob: 'src/**/*.{js,ts}', max: 1 }, ctx), 'src/deeper/root.ts');
		assert.strictEqual(await findFiles.execute({ glob: '.comonad/**/*.ts' }, ctx), '(no files)');
		assert.strictEqual(await findFiles.execute({ glob: '../**/*.ts' }, ctx), '(no files)');
		assert.strictEqual(fileLimit(10_000), 400);
		assert.strictEqual(fileLimit(), 200);
	}));

	test('a restricted search never inherits cached ignore rules it cannot read', () => workspace(async (root) => {
		put(root, '.gitignore', 'a.ts\n');
		put(root, 'src/.gitignore', 'b.ts\n');
		put(root, '.git/info/exclude', 'c.ts\n');
		for (const path of ['a.ts', 'src/b.ts', 'c.ts', 'src/.env']) {
			put(root, path);
		}
		await new WorkspaceIgnore(root).load();
		const ctx = context(root, ['.gitignore', '.git', '**/.env']);
		assert.strictEqual(await findFiles.execute({ glob: '**/*.ts' }, ctx), 'a.ts\nc.ts\nsrc/b.ts');
		assert.strictEqual(await findFiles.execute({ glob: '**/.env' }, ctx), '(no files)');
		assert.strictEqual(await findFiles.execute({ glob: '**/*.ts' }, context(root)), '(no files)');
	}));

	test('find_files skips symlinked directories, files and ignore metadata', () => workspace(async (root) => {
		if (process.platform === 'win32') {
			return;
		}
		const project = join(root, 'project');
		put(project, 'visible.ts');
		put(root, 'outside/secret.ts');
		put(root, 'outside/.gitignore', 'visible.ts\n');
		put(root, 'outside/info/exclude', 'visible.ts\n');
		symlinkSync(join(root, 'outside'), join(project, 'linked'));
		symlinkSync(join(root, 'outside'), join(project, '.git'));
		symlinkSync(join(root, 'outside/secret.ts'), join(project, 'linked.ts'));
		symlinkSync(join(root, 'outside/.gitignore'), join(project, '.gitignore'));
		assert.strictEqual(await findFiles.execute({ glob: '**/*.ts' }, context(project)), 'visible.ts');
	}));

	test('cancellation, denied roots and missing workspaces stop discovery', () => workspace(async (root) => {
		await assert.rejects(findFiles.execute({ glob: '*' }, context('')), /no working directory/);
		await assert.rejects(findFiles.execute({ glob: '*' }, context(root, [root])), /denied by policy/);
		await assert.rejects(findFiles.execute({ glob: '*' }, { ...context(root), signal: AbortSignal.abort() }), { name: 'AbortError' });
	}));

	test('git_diff scopes status, unstaged and staged changes to readable workspace files', () => workspace(async (root) => {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
		const project = join(root, 'project');
		const ctx = context(project, ['**/.env', 'src/key.txt', 'vault', join(project, 'private.txt'), join(root, 'elsewhere')]);
		ctx.policy.sandboxMode = 'no-sandbox';
		git('init', '--quiet');
		const denied = ['src/.env', 'src/key.txt', 'private.txt', 'src/vault/credentials.txt'];
		for (const path of ['public.txt', ...denied]) {
			put(project, path);
		}
		put(root, 'outside.txt');
		git('add', '.');
		git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed');
		put(root, 'outside.txt', 'outside-change\n');
		put(project, 'public.txt', 'staged-change\n');
		for (const path of denied) {
			put(project, path, 'private-change\n');
		}
		git('add', '.');
		put(project, 'public.txt', 'working-change\n');
		if (!sandboxAvailable()) {
			await assert.rejects(gitDiff.execute({ staged: true }, ctx), /requires a usable OS sandbox/);
			return;
		}
		for (const staged of [true, false]) {
			const result = String(await gitDiff.execute({ staged }, ctx));
			assert.match(result, staged ? /\+staged-change/ : /\+working-change/);
			assert.doesNotMatch(result, /outside|private|\.env|key\.txt|vault/);
		}
	}));
});
