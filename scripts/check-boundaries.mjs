#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { checkConsumers } from './check-consumers.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workspace = new Map();
for (const kind of ['packages', 'plugins', 'apps']) {
	for (const name of readdirSync(join(root, kind))) {
		const dir = join(root, kind, name);
		const manifest = join(dir, 'package.json');
		if (existsSync(manifest)) {
			const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
			assert.ok(!workspace.has(pkg.name), 'Duplicate workspace name ' + pkg.name);
			workspace.set(pkg.name, { kind, dir, pkg });
		}
	}
}

function inside(base, path) {
	const rel = relative(base, path);
	return !isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..';
}

function checkImport(file, specifier, { kind, dir, pkg }) {
	const context = relative(root, file) + ' imports ' + specifier;
	if (specifier.startsWith('.') || isAbsolute(specifier)) {
		assert.ok(inside(dir, resolve(dirname(file), specifier)), context + ' outside its workspace');
		return;
	}
	if (kind !== 'apps' || pkg.name === '@comonad/cli') {
		assert.notEqual(specifier, 'vscode', context);
	}
	const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
	const target = workspace.get(name);
	if (!target) {
		assert.ok(!specifier.startsWith('@comonad/'), context + ' via an undeclared namespace');
		return;
	}
	assert.notEqual(target.kind, 'apps', context + ' from an application');
	if (name !== pkg.name) {
		const declared = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
		assert.equal(declared, 'workspace:*', context + ' without an explicit workspace dependency');
	}
	const subpath = '.' + specifier.slice(name.length);
	assert.ok(Object.hasOwn(target.pkg.exports ?? {}, subpath), context + ' via a private entry');
	if (kind === 'plugins' && name === '@comonad/harness') {
		assert.equal(subpath, './plugin-api', context);
	}
}

let checked = 0;
for (const info of workspace.values()) {
	for (const name of ['src', 'tests', 'dist']) {
		const parent = join(info.dir, name);
		if (!existsSync(parent)) {
			continue;
		}
		const pattern = name === 'dist' ? /\.d\.[cm]?ts$/ : /\.[cm]?[jt]sx?$/;
		for (const path of readdirSync(parent, { recursive: true })) {
			if (path.split(sep).includes('node_modules') || !pattern.test(path)) {
				continue;
			}
			const file = join(parent, path);
			const source = readFileSync(file, 'utf8');
			const parsed = ts.preProcessFile(source, true, true);
			for (const { fileName } of parsed.importedFiles) {
				checkImport(file, fileName, info);
			}
			checked++;
		}
	}
}

const harness = workspace.get('@comonad/harness').dir;
const { build } = createRequire(join(harness, 'package.json'))('esbuild');
// The shared chat guests live in @comonad/ui-chat; only the local-model extension keeps guests in-app.
const webviewDirs = [
	join(root, 'packages', 'ui-chat', 'src', 'webview'),
	join(root, 'apps', 'vscode-local', 'src', 'webview'),
];
const webviewEntries = webviewDirs.flatMap(dir =>
	readdirSync(dir).filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts')).map(file => join(dir, file)));

async function graph(platform, entryPoints, external = []) {
	const result = await build({
		entryPoints,
		platform,
		external,
		bundle: true,
		outdir: 'out/boundary',
		write: false,
		metafile: true,
		logLevel: 'silent',
	});
	const inputs = Object.entries(result.metafile.inputs);
	for (const [file, { imports }] of inputs) {
		if (platform === 'browser') {
			assert.doesNotMatch(file, /[/\\](cordis|schemastery|@vscode)[/\\]/);
			assert.ok(!imports.some(item => isBuiltin(item.path)), file + ' needs Node');
		} else {
			assert.ok(!inside(join(root, 'apps'), resolve(file)), file + ' is application code');
			assert.ok(!imports.some(item => item.path === 'vscode'), file + ' needs VS Code');
		}
	}
	return inputs.length;
}

for (const path of ['index', 'host', 'testing', 'browser', 'plugin-api']) {
	assert.ok(existsSync(join(harness, 'dist', path + '.d.ts')), 'Build the harness before checking its declarations');
}
const node = await graph('node', ['index', 'host', 'testing'].map(name => join(harness, 'dist', name + '.js')), ['@agnai/web-tokenizers', 'gpt-tokenizer/*']);
const browser = await graph('browser', [join(harness, 'dist', 'browser.js'), ...webviewEntries]);
await checkConsumers(root, workspace);
console.log('External browser, plugin and headless application consumers verified.');
console.log('Boundaries verified across ' + checked + ' source and declaration files, ' + node + ' Node inputs and ' + browser + ' browser inputs.');
