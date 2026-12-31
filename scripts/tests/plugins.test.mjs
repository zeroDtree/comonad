// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverPlugins, verifyPlugin } from '../plugins.cjs';

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'comonad-plugin-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function plugin(dir, name, extra = {}) {
		mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ name, main: './dist/index.js', comonad: { plugin: true, ...extra } }));
	}
	return { root, plugin };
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
	plugin('preview', 'preview', { assets: ['preview.css'] });
	const [target] = discoverPlugins(root);
	assert.throws(() => verifyPlugin(target), /index.js/);
	mkdirSync(join(target.dir, 'dist'));
	writeFileSync(target.outfile, 'module.exports = {};');
	assert.throws(() => verifyPlugin(target), /preview.css/);
	writeFileSync(join(target.dir, 'preview.css'), 'body {}');
	verifyPlugin(target);
});
