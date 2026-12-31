// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

test('provider files and panel actions notify the remote catalog', () => {
	const local = join(__dirname, '..');
	const notify = readFileSync(join(local, 'src', 'notify.ts'), 'utf8');
	const panel = readFileSync(join(local, 'src', 'model-panel.ts'), 'utf8');
	const extension = readFileSync(join(local, 'src', 'extension.ts'), 'utf8');
	const settings = readFileSync(join(local, 'src', 'model', 'settings.ts'), 'utf8');
	assert.match(notify, /LOCAL_CATALOG_CHANGED_COMMAND/, 'the local sender uses it');
	assert.match(settings, /async load\(\): Promise<boolean>/, 'a read reports whether the file changed');
	assert.match(settings, /revision\(\): string/, 'and exposes the hash');
	assert.ok((panel.match(/notifyChanged\(\)/g) || []).length >= 4, 'save/delete/reload/keys all notify');
	assert.match(panel, /notifyRemoteCatalogChanged/, 'through the shared helper');
	assert.match(notify, /setCatalogNotifyLog/, 'a failed delivery is visible');
	assert.match(extension, /setCatalogNotifyLog/, 'wired to the local output channel');
	assert.match(extension, /createFileSystemWatcher/, 'a hand edit is watched too');
	assert.match(extension, /notifyRemoteCatalogChanged/, 'and notifies the same way');
});
