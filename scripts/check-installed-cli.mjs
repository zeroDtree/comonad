#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Exercise the npm tarball in an empty project, including the binaries installed by npm.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repo = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: {
	candidate: { type: 'string', default: join(repo, 'dist', 'release') },
	ssh: { type: 'boolean' },
} });
const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const archive = resolve(values.candidate, `comonad-cli-${version}.tgz`);
const project = mkdtempSync(join(tmpdir(), 'comonad-installed-'));
try {
	const env = {
		PATH: process.env.PATH, HOME: project, USERPROFILE: project, COMONAD_HOME: project,
		SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(),
	};
	const options = { cwd: project, env, encoding: 'utf8', timeout: 180_000 };
	copyFileSync(archive, join(project, 'cli.tgz'));
	// npm.cmd is a script on Windows. This command and its arguments contain no user input.
	execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', './cli.tgz'],
		{ ...options, shell: process.platform === 'win32', stdio: 'inherit' });
	const pkg = join(project, 'node_modules', '@comonad', 'cli');
	const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
	assert.equal(manifest.version, version);
	assert.equal(manifest.license, 'AGPL-3.0-only');
	assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@agnai/web-tokenizers', 'gpt-tokenizer']);
	for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
		assert.deepEqual(readFileSync(join(pkg, name === 'LICENSE' ? name : 'dist/' + name)), readFileSync(join(repo, name)));
	}
	const cli = join(pkg, 'dist/comonad.cjs');
	for (const [name, target] of [['comonad', cli], ['comonad-ssh', join(pkg, 'dist/ssh-bridge.mjs')]]) {
		if (process.platform !== 'win32') {
			const bin = join(project, 'node_modules/.bin', name);
			assert.equal(realpathSync(bin), realpathSync(target));
			assert.match(execFileSync(bin, ['--help'], options), /comonad/i);
		} else {
			assert.match(execFileSync(process.execPath, [target, '--help'], options), /comonad/i);
		}
	}
	assert.equal(execFileSync(process.execPath, [cli, '--version'], options).trim(), version);
	execFileSync(process.execPath, [join(repo, 'scripts/test-node.mjs')], {
		cwd: join(repo, 'apps/cli'), stdio: 'inherit', timeout: 180_000, env: { ...env, COMONAD_TEST_EXECUTABLE: cli },
	});
	if (values.ssh) {
		execFileSync(process.env.COMONAD_SSH_PYTHON || 'python3', [join(repo, 'scripts/ssh-loopback.py'), cli],
			{ ...options, stdio: 'inherit' });
	}
	console.log(`Verified installed @comonad/cli ${version} on ${process.version}.`);
} finally {
	rmSync(project, { recursive: true, force: true });
}
