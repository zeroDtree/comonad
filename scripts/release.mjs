#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Local packaging only. No tags, signing credentials, publication or editor installation.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createVSIX } from '@vscode/vsce';

const root = resolve(import.meta.dirname, '..');
const mode = process.argv[2] ?? 'all';
if (!['all', 'pair', 'pack', 'cli'].includes(mode) || process.argv.length > 3) {
	throw new Error('Usage: node scripts/release.mjs [all|pair|pack|cli]');
}
const options = { cwd: root, stdio: 'inherit' };
execFileSync(process.execPath, ['scripts/sync-vsix-version.mjs', '--check'], options);
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
if (!lstatSync(dist).isDirectory()) {
	throw new Error('dist must be a local directory');
}
const scratch = mkdtempSync(join(dist, '.build-'));
const stage = join(scratch, 'candidate');
const previous = join(scratch, 'previous');
mkdirSync(stage);
const files = [];
async function vsix(dir, name) {
	await createVSIX({ cwd: join(root, dir), packagePath: join(stage, name), dependencies: false });
	files.push(name);
}

function pnpm(...args) {
	// npm_execpath is the pnpm CLI when invoked by a workspace script.
	const runner = process.env.npm_execpath;
	if (runner && /pnpm\.[cm]?js$/.test(runner)) {
		execFileSync(process.execPath, [runner, ...args], options);
	} else {
		execFileSync('pnpm', args, options);
	}
}

// Replace only a previous release generated here. Preserve unexpected files, even under dist/.
function finish() {
	const destination = join(dist, 'release');
	const sums = files.sort().map(name => {
		const hash = createHash('sha256').update(readFileSync(join(stage, name))).digest('hex');
		return `${hash}  ${name}\n`;
	}).join('');
	writeFileSync(join(stage, 'SHA256SUMS'), sums);
	if (existsSync(destination)) {
		const generated = /^(?:SHA256SUMS|comonad-extension-pack\.vsix|comonad(?:-local)?-\d+\.\d+\.\d+\.vsix|comonad-cli-\d+\.\d+\.\d+\.tgz)$/;
		if (!lstatSync(destination).isDirectory() || readdirSync(destination, { withFileTypes: true })
			.some(file => !file.isFile() || !generated.test(file.name))) {
			throw new Error('Unexpected files under dist/release. Move them before rebuilding.');
		}
		renameSync(destination, previous);
	}
	try {
		renameSync(stage, destination);
	} catch (error) {
		if (existsSync(previous)) {
			renameSync(previous, destination);
		}
		throw error;
	}
	rmSync(previous, { force: true, recursive: true });
	console.log(`${destination}\n${sums}`);
}

try {
	if (mode !== 'pack') {
		pnpm('build:test-deps');
	}
	if (mode === 'all' || mode === 'pair') {
		await vsix('apps/vscode', `comonad-${version}.vsix`);
		await vsix('apps/vscode-local', `comonad-local-${version}.vsix`);
	}
	if (mode === 'all' || mode === 'pack') {
		await vsix('packaging/comonad-extension-pack', 'comonad-extension-pack.vsix');
	}
	if (mode === 'all' || mode === 'cli') {
		pnpm('--filter', '@comonad/cli', 'pack', '--pack-destination', stage);
		files.push(`comonad-cli-${version}.tgz`);
	}
	if (mode === 'all') {
		finish();
	} else {
		const destination = mode === 'cli' ? dist : root;
		for (const name of files) {
			renameSync(join(stage, name), join(destination, name));
			console.log(join(destination, name));
		}
	}
} finally {
	// If rollback itself failed, keep the previous artifacts for manual recovery.
	if (existsSync(previous)) {
		console.error('Previous artifacts retained at', previous);
	} else {
		rmSync(scratch, { recursive: true, force: true });
	}
}
