#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Validate all five manifests before changing any of them.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { check: { type: 'boolean' }, set: { type: 'string' } } });
const valid = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const documents = [
	'package.json',
	'apps/vscode/package.json',
	'apps/vscode-local/package.json',
	'apps/cli/package.json',
	'packaging/comonad-extension-pack/package.json',
];
const snippets = ['README.md', 'README.zh-CN.md', 'apps/vscode/README.md', 'apps/vscode/README.zh-CN.md', 'docs/index.md', 'docs/zh/index.md', 'apps/cli/README.md'];
const archive = /\b(comonad(?:-local|-cli)?-)(\d+\.\d+\.\d+)(\.(?:vsix|tgz))\b/g;
const files = [...documents, ...snippets].map(file => ({ file, text: readFileSync(join(root, file), 'utf8') }));
const current = JSON.parse(files[0].text).version;
const version = values.set ?? current;
if (!valid.test(current) || !valid.test(version) || (values.check && values.set)) {
	throw new Error('Expected --check or --set x.y.z and a valid root version.');
}
const edits = [];
for (const { file, text } of files) {
	if (file.endsWith('.json')) {
		const found = JSON.parse(text).version;
		if (found !== current) {
			throw new Error(`${file} is ${found}, expected ${current}.`);
		}
		const next = text.replace(/("version"\s*:\s*")[^"]+"/, (_, prefix) => `${prefix}${version}"`);
		if (JSON.parse(next).version !== version) {
			throw new Error(`Unable to update ${file}.`);
		}
		edits.push({ file, text, next });
	} else {
		const next = text.replace(archive, (_, prefix, _old, suffix) => prefix + version + suffix);
		if (values.check && next !== text) {
			throw new Error(`Stale archive reference in ${file}. Run node scripts/sync-vsix-version.mjs.`);
		}
		edits.push({ file, text, next });
	}
}
for (const { file, text, next } of edits) {
	if (!values.check && text !== next) {
		writeFileSync(join(root, file), next);
	}
}
console.log(`Comonad ${version} · ${documents.length} manifests · ${snippets.length} install guides`);
