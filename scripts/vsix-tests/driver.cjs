// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join, relative } = require('node:path');
const vscode = require('vscode');

exports.run = async function () {
	const { phase, root, expected } = JSON.parse(process.env.COMONAD_VSIX_CASE);
	assert.equal(process.env.COMONAD_HOME, root);
	assert.equal(homedir(), root);
	const installed = id => {
		const extension = vscode.extensions.getExtension(`zeroDtree.${id}`);
		assert.ok(extension, `missing installed ${id}`);
		assert.ok(!relative(join(root, 'ext'), extension.extensionPath).startsWith('..'));
		return extension;
	};
	const pack = installed('comonad-extension-pack');
	assert.deepEqual(pack.packageJSON.extensionPack, ['zeroDtree.comonad', 'zeroDtree.comonad-local']);
	for (const id of ['comonad-local', 'comonad']) {
		const extension = installed(id);
		const bytes = readFileSync(join(extension.extensionPath, extension.packageJSON.main));
		assert.equal(createHash('sha256').update(bytes).digest('hex'), expected[id], `unexpected ${id} bundle`);
		await extension.activate();
		assert.ok(extension.isActive);
	}
	const result = await vscode.commands.executeCommand('comonad.vsix.probe', phase);
	assert.ok(result);
	writeFileSync(join(root, `${phase}.json`), JSON.stringify({ vscode: vscode.version, ...result }));
};
