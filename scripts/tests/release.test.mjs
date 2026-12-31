// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const repo = resolve(import.meta.dirname, '../..');
const manifests = ['package.json', 'apps/vscode/package.json', 'apps/vscode-local/package.json',
	'apps/cli/package.json', 'packaging/comonad-extension-pack/package.json'];
const guides = ['README.md', 'README.zh-CN.md', 'apps/vscode/README.md', 'apps/vscode/README.zh-CN.md', 'apps/cli/README.md', 'docs/index.md', 'docs/zh/index.md'];
function fixture(t) {
	const cwd = mkdtempSync(join(tmpdir(), 'comonad-release-'));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const env = { PATH: process.env.PATH, HOME: cwd, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1' };
	const run = (file, ...args) => execFileSync(file, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
	const write = (file, data) => {
		mkdirSync(dirname(join(cwd, file)), { recursive: true });
		writeFileSync(join(cwd, file), data);
	};
	for (const name of manifests) {
		write(name, '{"version": "2.0.5"}\n');
	}
	for (const name of guides) {
		write(name, 'comonad-2.0.5.vsix comonad-local-2.0.5.vsix comonad-cli-2.0.5.tgz\n');
	}
	mkdirSync(join(cwd, 'scripts'));
	for (const file of ['bump-version.sh', 'sync-vsix-version.mjs']) {
		copyFileSync(join(repo, 'scripts', file), join(cwd, 'scripts', file));
	}
	return { run, write, read: file => readFileSync(join(cwd, file), 'utf8') };
}

test('local version preparation works with no remote, updates all archives and creates no tag', {
	skip: process.platform === 'win32',
}, t => {
	const { run, write, read } = fixture(t);
	write('CHANGELOG.md', '# Changelog\n\n## [2.0.5]\n');
	run('git', 'init', '--quiet', '-b', 'main');
	run('git', 'add', '.');
	run('git', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
	const head = run('git', 'rev-parse', 'HEAD');
	run('bash', 'scripts/bump-version.sh', 'patch', '--dry-run');
	assert.equal(run('git', 'status', '--porcelain'), '');
	run('bash', 'scripts/bump-version.sh', 'patch', '--no-commit', '--yes', '--notes', 'Local build');
	for (const name of manifests) {
		assert.equal(JSON.parse(read(name)).version, '2.0.6');
	}
	for (const name of guides) {
		assert.equal(read(name), 'comonad-2.0.6.vsix comonad-local-2.0.6.vsix comonad-cli-2.0.6.tgz\n');
	}
	assert.match(read('CHANGELOG.md'), /## \[2\.0\.6\][^]*Local build[^]*## \[2\.0\.5\]/);
	assert.equal(run('git', 'rev-parse', 'HEAD'), head);
	assert.equal(run('git', 'tag', '--list'), '');
});

test('mixed CLI versions and stale snippets fail before a release is staged', t => {
	const { run, read, write } = fixture(t);
	write('apps/cli/package.json', '{"version":"2.0.3"}');
	assert.throws(() => run(process.execPath, 'scripts/sync-vsix-version.mjs', '--set', '2.0.6'), /apps\/cli/);
	assert.equal(JSON.parse(read('package.json')).version, '2.0.5');
	write('apps/cli/package.json', read('package.json'));
	write('docs/index.md', 'comonad-cli-2.0.1.tgz');
	assert.throws(() => run(process.execPath, 'scripts/sync-vsix-version.mjs', '--check'), /Stale archive/);
});
