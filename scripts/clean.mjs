#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: { 'dry-run': { type: 'boolean' }, 'vsix-only': { type: 'boolean' } },
});
const root = resolve(import.meta.dirname, '..');
const outputs = [
	'apps/cli/out',
	'apps/vscode/out',
	'packages/comonad-model/out',
	'packages/harness/out',
	'docs/.vitepress/cache',
	'docs/.vitepress/dist',
];
const artifact = /^comonad(?:-local|-extension-pack)?(?:-\d+\.\d+\.\d+(?:-[\w.-]+)?)?\.vsix$/;

// Check every parent before removing anything. A linked workspace could lead outside the checkout.
function hasOutput(relative) {
	let path = root;
	for (const part of relative.split('/')) {
		path = join(path, part);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info) return false;
		if (!info.isDirectory()) throw new Error(`Expected a directory without symlinks at ${path}`);
	}
	return true;
}

const dirs = values['vsix-only'] ? [] : outputs.filter(hasOutput);
const files = readdirSync(root, { withFileTypes: true })
	.filter(entry => entry.isFile() && artifact.test(entry.name))
	.map(entry => entry.name);
const dryRun = values['dry-run'];
for (const name of [...dirs, ...files]) {
	if (!dryRun) {
		const path = join(root, name);
		if (dirs.includes(name)) rmSync(path, { recursive: true, maxRetries: 3 });
		else unlinkSync(path);
	}
	console.log(dryRun ? 'Would remove' : 'Removed', name);
}
if (!dirs.length && !files.length) console.log('Nothing to clean.');
