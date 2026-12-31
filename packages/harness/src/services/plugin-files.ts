// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { ensurePrivateDirectory, syncGeneratedFile } from '../lib/atomic-file';

export function validPluginId(id: string): boolean {
	return /^[a-z0-9][a-z0-9._-]*$/i.test(id) && id.toLowerCase() !== 'node_modules';
}

/**
 * Both bundled sources and manually selected folders are runtime packages. Never follow
 * nested links or copy vendored host modules. Publish the manifest after its entry files.
 */
export function syncPlugin(source: string, library: string, id: string, bundled: boolean): { changed: boolean; entry: string } {
	if (!validPluginId(id)) {
		throw new Error(`Invalid plugin ID: ${id}`);
	}
	ensurePrivateDirectory(library);
	const destination = join(realpathSync(library), id);
	const from = realpathSync(source);
	if (destination === from || destination.startsWith(from + sep) || from.startsWith(destination + sep)) {
		throw new Error('Select a plugin outside its installation directory.');
	}
	const metadata = join(from, 'package.json');
	if (!lstatSync(metadata).isFile()) {
		throw new Error(`Expected a regular manifest at ${metadata}`);
	}
	const contents = readFileSync(metadata);
	const pkg = JSON.parse(contents.toString('utf8'));
	if (bundled && (pkg.name !== id || pkg.comonad?.plugin !== true)) {
		throw new Error(`Expected bundled plugin ${id} at ${metadata}`);
	}
	const entry = String(pkg.main ?? 'dist/index.js').replace(/^\.\//, '');
	if (entry.includes('\\') || entry.includes(':') || entry.split('/').some(part => !part || ['.', '..', 'node_modules', '.git'].includes(part))
		|| !lstatSync(join(from, entry), { throwIfNoEntry: false })?.isFile()) {
		throw new Error(`Expected a built entry inside the plugin folder at ${metadata}`);
	}
	ensurePrivateDirectory(destination);
	const manifest = join(destination, 'package.json');
	if (bundled && existsSync(manifest)) {
		const installed = JSON.parse(readFileSync(manifest, 'utf8'));
		if (installed.name !== id || !installed.comonad?.plugin) {
			throw new Error(`Refusing to replace a different plugin under ${destination}`);
		}
	}
	let changed = false;
	function copy(dir: string, target: string): void {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === 'node_modules' || entry.name === '.git' || (dir === from && entry.name === 'package.json')) {
				continue;
			}
			const input = join(dir, entry.name);
			const output = join(target, entry.name);
			if (entry.isDirectory()) {
				ensurePrivateDirectory(output);
				copy(input, output);
			} else if (entry.isFile()) {
				changed = syncGeneratedFile(output, readFileSync(input)) || changed;
			} else {
				throw new Error(`Expected a regular plugin file at ${input}`);
			}
		}
	}
	copy(from, destination);
	return { changed: syncGeneratedFile(manifest, contents) || changed, entry };
}
