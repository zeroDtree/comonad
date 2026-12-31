// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

function fixture(t) {
	const scratch = mkdtempSync(join(tmpdir(), 'comonad-clean-'));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const root = join(scratch, 'repo');
	const script = join(root, 'scripts/clean.mjs');
	mkdirSync(dirname(script), { recursive: true });
	copyFileSync(new URL('../clean.mjs', import.meta.url), script);
	function put(name) {
		const file = join(root, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, 'fixture');
	}
	const run = (...args) => execFileSync(process.execPath, [script, ...args], {
		cwd: scratch, encoding: 'utf8', stdio: 'pipe',
	});
	return { root, put, run, exists: name => existsSync(join(root, name)) };
}

test('clean previews and removes only the known outputs, even when repeated', t => {
	const { put, run, exists } = fixture(t);
	const outputs = ['apps/cli/out', 'apps/vscode/out', 'packages/comonad-model/out', 'packages/harness/out',
		'docs/.vitepress/cache', 'docs/.vitepress/dist'];
	const vsix = ['comonad-1.4.0.vsix', 'comonad-local-1.4.0-rc.1.vsix', 'comonad-extension-pack.vsix'];
	const kept = ['node_modules/dep', 'pnpm-lock.yaml', 'apps/cli/dist/comonad.cjs', 'packages/harness/dist/index.js',
		'dist/release/comonad-1.4.0.vsix', 'dist/published/v1.4.0/SHA256SUMS', '.migration/extension.bundle',
		'ref-pkgs/demo/out/fixture', 'apps/other/out/fixture', 'comonad-backup.vsix', 'other.vsix', '../comonad.vsix'];
	for (const dir of outputs) put(dir + '/nested/fixture');
	for (const name of [...vsix, ...kept]) put(name);
	const preview = run('--dry-run');
	for (const name of [...outputs, ...vsix]) {
		assert.ok(preview.includes('Would remove ' + name), name);
		assert.ok(exists(name), name);
	}
	run('--vsix-only');
	for (const name of vsix) assert.ok(!exists(name), name);
	for (const name of outputs) assert.ok(exists(name), name);
	put('comonad.vsix');
	run();
	for (const name of [...outputs, 'comonad.vsix']) assert.ok(!exists(name), name);
	assert.match(run(), /Nothing to clean/);
	for (const name of kept) assert.ok(exists(name), name);
});

test('clean checks linked parents and rejects extra arguments before deleting any files', t => {
	const { root, put, run, exists } = fixture(t);
	put('apps/cli/out/fixture');
	put('../external/cache/fixture');
	put('comonad.vsix');
	assert.throws(() => run('dist'), /Unexpected argument/);
	assert.throws(() => run('--dryrun'), /Unknown option/);
	mkdirSync(join(root, 'docs'));
	symlinkSync(join(root, '../external'), join(root, 'docs/.vitepress'), 'junction');
	assert.throws(() => run(), /without symlinks/);
	for (const name of ['apps/cli/out/fixture', '../external/cache/fixture', 'comonad.vsix']) {
		assert.ok(exists(name), name);
	}
});
