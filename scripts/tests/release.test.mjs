// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { releaseNotes } from '../changelog.mjs';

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
	for (const file of ['bump-version.sh', 'sync-vsix-version.mjs', 'changelog.mjs', 'check-release.mjs']) {
		copyFileSync(join(repo, 'scripts', file), join(cwd, 'scripts', file));
	}
	const init = changelog => {
		write('CHANGELOG.md', changelog);
		run('git', 'init', '--quiet', '-b', 'main');
		run('git', 'config', 'user.name', 'fixture');
		run('git', 'config', 'user.email', 'fixture@example.invalid');
		run('git', 'add', '.');
		run('git', 'commit', '-qm', 'initial');
	};
	return { run, write, init, read: file => readFileSync(join(cwd, file), 'utf8') };
}

test('local version preparation works with no remote, updates all archives and creates no tag', {
	skip: process.platform === 'win32',
}, t => {
	const { run, init, read } = fixture(t);
	init('# Changelog\n\n## [2.0.5]\n');
	const head = run('git', 'rev-parse', 'HEAD');
	assert.match(run('bash', 'scripts/bump-version.sh', 'patch', '--dry-run'), /- initial/);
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

test('bump promotes the leading Unreleased notes and GitHub gets only that version', {
	skip: process.platform === 'win32',
}, t => {
	const { run, init, read } = fixture(t);
	const history = '## [2.0.5] — 2026-12-24\n\n- Previous\n\n## [Unreleased]\n\n- Historical notes\n';
	const notes = '### Added\n\n- New CLI\n\n### Changed\n\n- See [guide](docs/performance.md#cli) and [site](https://example.org).';
	init('# Changelog\n\n## Unreleased\n\n' + notes + '\n\n' + history);
	const preview = run('bash', 'scripts/bump-version.sh', 'minor', '--dry-run');
	assert.match(preview, /New CLI/);
	assert.doesNotMatch(preview, /Historical notes|initial/);
	assert.equal(run('git', 'status', '--porcelain'), '');
	run('bash', 'scripts/bump-version.sh', 'minor', '--yes');
	const result = read('CHANGELOG.md');
	assert.match(result, /^# Changelog\n\n## Unreleased\n\n## \[2\.1\.0\] — \d{4}-\d{2}-\d{2}\n/);
	assert.ok(result.endsWith(history));
	assert.equal(releaseNotes(result, '2.1.0'), notes);
	assert.equal(run('git', 'status', '--porcelain'), '');
	assert.equal(run('git', 'tag', '--list'), '');
	const base = 'https://github.com/example/project/blob/v2.1.0/';
	assert.equal(run(process.execPath, 'scripts/changelog.mjs', 'extract', '2.1.0', '--base-url', base),
		notes.replace('docs/', base + 'docs/') + '\n');
});

test('empty Unreleased falls back to new commits, while --no-changelog skips the file', {
	skip: process.platform === 'win32',
}, t => {
	const { run, init, read } = fixture(t);
	const original = '# Changelog\n\n## Unreleased\n\n## [2.0.5]\n\n- Previous\n';
	init(original);
	run('git', 'tag', 'v2.0.5');
	assert.throws(() => run('bash', 'scripts/bump-version.sh', 'patch', '--yes'), /No changes to release/);
	assert.equal(run('git', 'status', '--porcelain'), '');
	run('git', 'commit', '--allow-empty', '-qm', 'Fix startup');
	const preview = run('bash', 'scripts/bump-version.sh', 'patch', '--dry-run');
	assert.match(preview, /- Fix startup/);
	assert.doesNotMatch(preview, /- initial/);
	run('bash', 'scripts/bump-version.sh', 'patch', '--yes', '--no-commit', '--no-changelog');
	assert.equal(read('CHANGELOG.md'), original);
	assert.equal(JSON.parse(read('package.json')).version, '2.0.6');
});

test('explicit notes keep pending changes for a future release', t => {
	const { run, write, read } = fixture(t);
	write('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- In progress\n\n## [2.0.5]\n\n- Previous\n');
	run(process.execPath, 'scripts/changelog.mjs', 'prepare', '2.0.6', '--notes=- Hotfix', '--write');
	const result = read('CHANGELOG.md');
	assert.match(result, /## Unreleased\n\n- In progress\n\n## \[2\.0\.6\]/);
	assert.equal(releaseNotes(result, '2.0.6'), '- Hotfix');
});

test('duplicate release headings fail before any manifest changes', { skip: process.platform === 'win32' }, t => {
	const { run, init } = fixture(t);
	init('# Changelog\n\n## Unreleased\n\n- Pending\n\n## [2.0.6]\n\n- Existing\n');
	assert.throws(() => run('bash', 'scripts/bump-version.sh', 'patch', '--yes'), /already has a 2.0.6 section/);
	assert.equal(run('git', 'status', '--porcelain'), '');
});

test('release extraction rejects missing, empty and ambiguous notes', () => {
	for (const source of ['## [2.0.60]\n\n- Other', '## [2.0.6]\n\n## [2.0.5]\n\n- Earlier',
		'## [2.0.6]\n\n- One\n\n## [2.0.6]\n\n- Two']) {
		assert.throws(() => releaseNotes(source, '2.0.6'), /exactly one non-empty/);
	}
});

test('publication rejects a wrong tag, missing archives, stale checksums and unexpected files', t => {
	const { run, write } = fixture(t);
	const check = tag => run(process.execPath, 'scripts/check-release.mjs', tag);
	write('CHANGELOG.md', '## [2.0.5]\n\n- New version\n');
	assert.throws(() => check('v2.0.6'), /tag must match/);
	write('dist/release/SHA256SUMS', 'stale');
	assert.throws(() => check('v2.0.5'), /comonad-cli-2.0.5.tgz/);
	for (const file of ['comonad-2.0.5.vsix', 'comonad-local-2.0.5.vsix', 'comonad-extension-pack.vsix', 'comonad-cli-2.0.5.tgz']) {
		write('dist/release/' + file, 'altered');
	}
	assert.throws(() => check('v2.0.5'), /checksums do not match/);
	write('dist/release/extra.txt', 'unexpected');
	assert.throws(() => check('v2.0.5'), /extra.txt/);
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
