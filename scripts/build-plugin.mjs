// SPDX-License-Identifier: AGPL-3.0-only
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pluginAt, verifyPlugin } from './plugins.cjs';

// The build is invoked from a plugin workspace, including its own pnpm dependencies.
const target = pluginAt(process.cwd());
const { dir, manifest, entry, outfile } = target;
const esbuild = createRequire(join(dir, 'package.json'))('esbuild');
const watch = process.argv.includes('--watch');
const { webview, copy = [], localGlobals = [] } = manifest.comonad;
const options = {
	absWorkingDir: dir,
	bundle: true,
	minify: !watch,
	sourcemap: watch,
	sourcesContent: false,
	plugins: [{
		name: 'plugin-contracts',
		setup(build) {
			// Public plugin contracts are type-only. Including the host would create another kernel.
			build.onResolve({ filter: /^@comonad\// }, ({ path }) => ({
				errors: [{ text: 'Use import type from @comonad/harness/plugin-api instead of bundling ' + path }],
			}));
		},
	}],
};
const bundles = [{
	...options,
	entryPoints: [entry],
	outfile,
	target: 'node22',
	format: 'cjs',
	platform: 'node',
	external: ['cordis', 'schemastery', 'vscode'],
	// Libraries such as PDF.js install browser globals. Keep their shims inside this
	// bundle so they never mutate the extension host or collide with another plugin.
	banner: localGlobals.length ? { js: '"use strict"; var pluginGlobals = Object.create(null);' } : undefined,
	define: Object.fromEntries(localGlobals.flatMap(key => [
		[key, `pluginGlobals.${key}`],
		[`globalThis.${key}`, `pluginGlobals.${key}`],
	])),
}];
if (webview) {
	bundles.push({
		...options,
		entryPoints: [webview.entry],
		outfile: webview.outfile,
		target: 'es2022',
		format: 'iife',
		platform: 'browser',
	});
}

for (const { from, to } of copy) {
	const destination = join(dir, to);
	mkdirSync(dirname(destination), { recursive: true });
	rmSync(destination, { recursive: true, force: true });
	cpSync(join(dir, from), destination, { recursive: true, dereference: true });
}

if (watch) {
	const contexts = await Promise.all(bundles.map(bundle => esbuild.context(bundle)));
	await Promise.all(contexts.map(context => context.watch()));
} else {
	await Promise.all(bundles.map(bundle => esbuild.build(bundle)));
	verifyPlugin(target);
}
