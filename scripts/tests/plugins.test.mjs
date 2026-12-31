// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverPlugins, stagePlugins, verifyPlugin } from '../plugins.cjs';

function fixture(t) {
	const scratch = mkdtempSync(join(tmpdir(), 'comonad-plugin-test-'));
	const root = join(scratch, 'plugins');
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	function plugin(dir, name, extra = {}) {
		mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ name, main: './dist/index.js', comonad: { plugin: true, ...extra } }));
	}
	return { root, plugin, stage: join(scratch, 'packages') };
}

test('discovery assigns the manifest ID and rejects duplicate IDs before staging', (t) => {
	const { root, plugin } = fixture(t);
	plugin('math', 'comonad-plugin-math');
	assert.deepEqual(discoverPlugins(root).map(p => p.name), ['comonad-plugin-math']);
	plugin('other', 'comonad-plugin-math');
	assert.throws(() => discoverPlugins(root), /Duplicate.*comonad-plugin-math.*package.json/);
});

test('a broken declaration fails with the manifest path', (t) => {
	const { root, plugin } = fixture(t);
	for (const name of [undefined, '', '../unsafe', 'a/b']) {
		plugin('bad', name);
		assert.throws(() => discoverPlugins(root), /bad[/\\]package.json/);
	}
	writeFileSync(join(root, 'bad', 'package.json'), '{');
	assert.throws(() => discoverPlugins(root), /bad[/\\]package.json/);
});

test('an incomplete bundle cannot reach the VSIX', (t) => {
	const { root, plugin } = fixture(t);
	plugin('preview', 'preview', { assets: ['resources/preview.css'] });
	const [target] = discoverPlugins(root);
	assert.throws(() => verifyPlugin(target), /index.js/);
	mkdirSync(join(target.dir, 'dist'));
	writeFileSync(target.outfile, 'module.exports = {};');
	assert.throws(() => verifyPlugin(target), /preview.css/);
	mkdirSync(join(target.dir, 'resources'));
	writeFileSync(join(target.dir, 'resources', 'preview.css'), 'body {}');
	verifyPlugin(target);
});

test('malformed capabilities and copy destinations are rejected at the manifest', (t) => {
	const { root, plugin } = fixture(t);
	for (const invalid of [
		{ requires: 'chatWebview' },
		{ localGlobals: ['not.an.identifier'] },
		{ bundledDefault: 'true' },
		{ webview: { entry: 'src/browser.ts', outfile: 'resources/../../outside.js' } },
		{ copy: [{ from: 'node_modules/a', to: 'resources/../src/index.ts' }] },
		{ assets: ['resources/../../.env'] },
	]) {
		plugin('broken', 'demo', invalid);
		assert.throws(() => discoverPlugins(root), /broken[/\\]package.json/);
	}
});

test('staging includes runtime files only and preserves the previous good bundle after a failure', (t) => {
	const { root, plugin, stage } = fixture(t);
	plugin('short', 'comonad-plugin-example');
	const [target] = discoverPlugins(root);
	mkdirSync(join(target.dir, 'dist'));
	mkdirSync(join(target.dir, 'src'));
	writeFileSync(target.outfile, 'module.exports = {};');
	writeFileSync(target.outfile + '.map', 'map');
	writeFileSync(join(target.dir, 'dist', 'index.d.ts'), 'export {};');
	stagePlugins(root, stage);
	assert.deepEqual(readdirSync(stage), [target.name]);
	assert.deepEqual(readdirSync(join(stage, target.name)).sort(), ['dist', 'package.json']);
	assert.deepEqual(readdirSync(join(stage, target.name, 'dist')), ['index.js']);
	if (process.platform !== 'win32') {
		symlinkSync(join(target.dir, 'src'), join(target.dir, 'dist', 'outside'));
		assert.throws(() => stagePlugins(root, stage), /symbolic link/);
	}
	rmSync(target.outfile);
	assert.throws(() => stagePlugins(root, stage), /index.js/);
	assert.equal(readFileSync(join(stage, target.name, 'dist', 'index.js'), 'utf8'), 'module.exports = {};');
});
