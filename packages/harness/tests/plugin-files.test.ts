// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import {
	closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { syncGeneratedFile, writePrivateFile } from '../src/lib/atomic-file';
import { syncPlugin } from '../src/services/plugin-files';
import { writeModuleShims } from '../src/services/plugin-modules';
import { pluginHost, writeRow } from '../src/services/plugins';
import { createTestKernel } from '../src/testing';

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'comonad-copy-'));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const source = join(root, 'source');
	const library = join(root, 'plugins');
	const dest = join(library, 'demo');
	mkdirSync(join(source, 'dist'), { recursive: true });
	writeFileSync(join(source, 'dist/index.js'), 'module.exports = () => {};');
	writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'demo', comonad: { plugin: true } }));
	return { root, source, library, dest };
}

test('lazy CommonJS and ESM imports use the host for their own plugin library', async t => {
	const left = fixture(t);
	const right = fixture(t);
	const first = { label: 'first' };
	const second = { label: 'second' };
	t.after(writeModuleShims(left.library, { sample: first }));
	t.after(writeModuleShims(right.library, { sample: second }));
	for (const [library, expected] of [[left.library, first], [right.library, second]] as const) {
		const load = createRequire(join(library, 'probe.cjs'));
		assert.equal(load('sample'), expected);
		const file = join(library, 'probe.mjs');
		writeFileSync(file, 'export { label, default } from "sample";');
		const esm = await import(pathToFileURL(file).href);
		assert.equal(esm.default, expected);
		assert.equal(esm.label, expected.label);
	}
});

test('a shared library keeps identical bindings until the last user releases them', t => {
	const { library } = fixture(t);
	const modules = { sample: { root: 'local', const: 42 }, other: { label: 'later' } };
	const release = writeModuleShims(library, modules);
	const last = writeModuleShims(library, modules);
	assert.throws(() => writeModuleShims(library, { sample: {} }), /separate plugin libraries/);
	release();
	release();
	const load = createRequire(join(library, 'probe.cjs'));
	assert.equal(load('sample'), modules.sample);
	last();
	assert.throws(() => load('other'), /No active Comonad host/);
});

test('a concurrent reader keeps the previous file and generated modules are only rewritten when needed', t => {
	const { library } = fixture(t);
	t.after(writeModuleShims(library));
	const file = join(library, 'node_modules/cordis/index.cjs');
	const original = readFileSync(file, 'utf8');
	const fd = openSync(file, 'r');
	try {
		assert.equal(syncGeneratedFile(file, original), false);
		assert.equal(syncGeneratedFile(file, 'new'), true);
		assert.equal(readFileSync(fd, 'utf8'), original);
		assert.equal(readFileSync(file, 'utf8'), 'new');
		if (process.platform !== 'win32') {
			assert.equal(statSync(file).mode & 0o777, 0o600);
		}
	} finally {
		closeSync(fd);
	}
	const entries = readdirSync(library);
	assert.throws(() => writePrivateFile(join(library, 'node_modules'), 'invalid'));
	assert.deepEqual(readdirSync(library), entries);
});

test('a shipped plugin never overwrites a different plugin with a colliding folder name', t => {
	const { source, library, dest } = fixture(t);
	mkdirSync(dest, { recursive: true });
	writeFileSync(join(dest, 'package.json'), '{"name":"custom"}');
	assert.throws(() => syncPlugin(source, library, 'demo', true), /different plugin/);
	assert.equal(readFileSync(join(dest, 'package.json'), 'utf8'), '{"name":"custom"}');
	assert.equal(existsSync(join(dest, 'dist')), false);
});

test('invalid entries and host module names cannot be installed', t => {
	const { source, library, dest } = fixture(t);
	for (const id of ['node_modules', 'Node_Modules', '..', 'a/b']) {
		assert.throws(() => syncPlugin(source, library, id, false), /Invalid plugin ID/);
	}
	for (const main of ['../other.js', './dist/missing.js', 'node_modules/cordis/index.cjs']) {
		writeFileSync(join(source, 'package.json'), JSON.stringify({ main }));
		assert.throws(() => syncPlugin(source, library, 'demo', false), /built entry/);
		assert.equal(existsSync(dest), false);
	}
});

test('refresh refuses redirected directories and never modifies the target of a file link', {
	skip: process.platform === 'win32',
}, t => {
	const { root, source, library, dest } = fixture(t);
	const other = join(root, 'other');
	mkdirSync(dest, { recursive: true });
	mkdirSync(other);
	symlinkSync(other, join(dest, 'dist'));
	assert.throws(() => syncPlugin(source, library, 'demo', true), /local directory/);
	assert.deepEqual(readdirSync(other), []);
	rmSync(join(dest, 'dist'));
	mkdirSync(join(dest, 'dist'));
	const userFile = join(other, 'mine.js');
	writeFileSync(userFile, 'mine');
	symlinkSync(userFile, join(dest, 'dist/index.js'));
	assert.equal(syncPlugin(source, library, 'demo', true).changed, true);
	assert.equal(readFileSync(userFile, 'utf8'), 'mine');
	assert.equal(syncPlugin(source, library, 'demo', true).changed, false);
});

test('removing a second row pointing inside an installed folder preserves the original plugin', async t => {
	const kernel = await createTestKernel();
	t.after(() => kernel.dispose());
	await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
	const plugins = kernel.ctx.plugins;
	const { source } = fixture(t);
	await plugins.install(source, 'demo');
	writeRow(plugins.userFile, { id: 'alias', name: './plugins/demo/dist/index.js', disabled: true });
	assert.equal(plugins.installedDirOf('alias'), undefined);
	await plugins.uninstall('alias');
	assert.ok(existsSync(join(plugins.library, 'demo/dist/index.js')));
	assert.ok(plugins.state().some(row => row.id === 'demo' && row.loaded));
});
