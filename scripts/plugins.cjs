// SPDX-License-Identifier: AGPL-3.0-only
const { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

/** Sources have short directory names. Only a manifest can assign a stable plugin ID. */
function pluginAt(dir) {
	const path = join(dir, 'package.json');
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(path, 'utf8'));
	} catch (cause) {
		throw new Error(`Cannot read plugin manifest ${path}`, { cause });
	}
	const name = manifest?.name;
	const config = manifest?.comonad;
	if (config?.plugin !== true || typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.toLowerCase() === 'node_modules') {
		throw new Error(`Invalid plugin name or comonad.plugin in ${path}`);
	}
	const { webview, copy = [], assets = [], requires = [], localGlobals = [] } = config;
	const validPath = (value, prefix) => typeof value === 'string' && value.startsWith(prefix)
		&& !value.includes('\\') && value.split('/').every(segment => segment && segment !== '.' && segment !== '..');
	const main = typeof manifest.main === 'string' ? manifest.main.replace(/^\.\//, '') : '';
	if (!validPath(main, 'dist/') || !main.endsWith('.js')
		|| (config.bundledDefault !== undefined && typeof config.bundledDefault !== 'boolean')
		|| !Array.isArray(assets) || !assets.every(file => validPath(file, 'resources/'))
		|| !Array.isArray(copy) || !copy.every(item => validPath(item?.from, 'node_modules/') && validPath(item?.to, 'resources/'))
		|| !Array.isArray(localGlobals) || !localGlobals.every(key => typeof key === 'string' && /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key))
		|| !Array.isArray(requires) || !requires.every(name => typeof name === 'string' && name.trim())
		|| (webview !== undefined && (!validPath(webview?.entry, 'src/') || !validPath(webview?.outfile, 'resources/')))) {
		throw new Error(`Invalid plugin declaration in ${path}`);
	}
	return { name, dir, manifest, entry: join(dir, 'src', 'index.ts'), outfile: join(dir, main) };
}

function discoverPlugins(root) {
	const found = new Map();
	for (const child of readdirSync(root, { withFileTypes: true })) {
		if (!child.isDirectory() || child.name.startsWith('.')) {
			continue;
		}
		const plugin = pluginAt(join(root, child.name));
		const key = plugin.name.toLowerCase();
		if (found.has(key)) {
			throw new Error(`Duplicate plugin ID ${plugin.name} in ${plugin.dir}/package.json and ${found.get(key).dir}`);
		}
		found.set(key, plugin);
	}
	return [...found.values()];
}

function verifyPlugin({ dir, manifest, outfile }) {
	const { webview, copy = [], assets = [] } = manifest.comonad;
	const verify = (path, allowDirectory = false) => {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat?.isFile() && stat.size > 0) {
			return;
		}
		if (allowDirectory && stat?.isDirectory() && readdirSync(path).length) {
			return;
		}
		throw new Error(`Missing or empty plugin asset: ${path}`);
	};
	verify(outfile);
	for (const file of assets) {
		verify(join(dir, file));
	}
	if (webview) {
		verify(join(dir, webview.outfile));
	}
	for (const { to } of copy) {
		verify(join(dir, to), true);
	}
}

function stagePlugin({ name, dir, manifest }, stageRoot) {
	const destination = join(stageRoot, name);
	mkdirSync(destination);
	const { version, displayName, description, license, main, comonad } = manifest;
	const files = ['dist'];
	if (lstatSync(join(dir, 'resources'), { throwIfNoEntry: false })) {
		files.push('resources');
	}
	// Staged manifests describe a runtime package. The build scripts and dev dependencies
	// only apply to the workspace that produced it.
	const runtime = { name, version, displayName, description, license, main, comonad, files };
	writeFileSync(join(destination, 'package.json'), JSON.stringify(runtime, null, '\t') + '\n');
	for (const folder of files) {
		cpSync(join(dir, folder), join(destination, folder), {
			recursive: true,
			filter(path) {
				if (lstatSync(path).isSymbolicLink()) {
					throw new Error(`Unexpected symbolic link in plugin bundle: ${path}`);
				}
				return !path.endsWith('.map') && !path.endsWith('.ts');
			},
		});
	}
}

/** A malformed bundle must not invalidate the previous build during watch. */
function stagePlugins(sourceRoot, stageRoot) {
	const plugins = discoverPlugins(sourceRoot);
	plugins.forEach(verifyPlugin);
	const staging = mkdtempSync(join(dirname(stageRoot), '.plugins-'));
	try {
		for (const plugin of plugins) {
			stagePlugin(plugin, staging);
		}
		rmSync(stageRoot, { recursive: true, force: true });
		renameSync(staging, stageRoot);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return plugins;
}

module.exports = { pluginAt, discoverPlugins, verifyPlugin, stagePlugins };
