// SPDX-License-Identifier: AGPL-3.0-only
const { readFileSync, readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

/** Sources have short directory names. Only a manifest can assign a stable plugin ID. */
function discoverPlugins(root) {
	const found = new Map();
	for (const child of readdirSync(root, { withFileTypes: true })) {
		if (!child.isDirectory() || child.name.startsWith('.')) {
			continue;
		}
		const dir = join(root, child.name);
		const path = join(dir, 'package.json');
		let manifest;
		try {
			manifest = JSON.parse(readFileSync(path, 'utf8'));
		} catch (cause) {
			throw new Error(`Cannot read plugin manifest ${path}`, { cause });
		}
		const name = manifest?.name;
		if (manifest?.comonad?.plugin !== true || typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
			throw new Error(`Invalid plugin name or comonad.plugin in ${path}`);
		}
		if (found.has(name)) {
			throw new Error(`Duplicate plugin ID ${name} in ${path} and ${found.get(name).dir}`);
		}
		found.set(name, { name, dir, manifest, entry: join(dir, 'src', 'index.ts'), outfile: join(dir, 'dist', 'index.js') });
	}
	return [...found.values()];
}

function verifyPlugin({ dir, manifest, outfile }) {
	const { webview, copy = [], assets = [] } = manifest.comonad;
	const paths = [outfile, ...assets.map(file => join(dir, file)), ...copy.map(({ to }) => join(dir, to))];
	if (webview) {
		paths.push(join(dir, webview.outfile));
	}
	for (const path of paths) {
		const stat = statSync(path, { throwIfNoEntry: false });
		if (!stat || (stat.isDirectory() ? !readdirSync(path).length : !stat.isFile() || !stat.size)) {
			throw new Error(`Missing or empty plugin asset: ${path}`);
		}
	}
}

module.exports = { discoverPlugins, verifyPlugin };
