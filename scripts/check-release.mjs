// SPDX-License-Identifier: AGPL-3.0-only
// Check the exact bytes and package identities before either publication job.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { releaseNotes } from './changelog.mjs';

const root = resolve(import.meta.dirname, '..');
const dir = join(root, 'dist/release');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const [tag = 'v' + version] = process.argv.slice(2);
assert.equal(tag, 'v' + version, 'The release tag must match the package version');
releaseNotes(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version);

const archives = new Map([
	[`comonad-${version}.vsix`, 'comonad'],
	[`comonad-local-${version}.vsix`, 'comonad-local'],
	['comonad-extension-pack.vsix', 'comonad-extension-pack'],
	[`comonad-cli-${version}.tgz`, '@comonad/cli'],
]);
assert.deepEqual(readdirSync(dir).sort(), [...archives.keys(), 'SHA256SUMS'].sort());
let sums = '';
for (const name of [...archives.keys()].sort()) {
	const file = join(dir, name);
	const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
	sums += `${hash}  ${name}\n`;
}
assert.equal(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'), sums, 'Release checksums do not match');

for (const [name, expected] of archives) {
	const vsix = name.endsWith('.vsix');
	const file = join(dir, name);
	const member = vsix ? 'extension/package.json' : 'package/package.json';
	const bytes = vsix && process.platform !== 'win32'
		? execFileSync('unzip', ['-p', file, member])
		: execFileSync('tar', ['-xOf', file, member]);
	const pkg = JSON.parse(bytes.toString('utf8'));
	assert.equal(pkg.name, expected, name);
	assert.equal(pkg.version, version, name);
	if (vsix) assert.equal(pkg.publisher, 'zeroDtree', name);
}
console.log(`Verified ${tag} release notes, four archives and SHA256SUMS.`);
