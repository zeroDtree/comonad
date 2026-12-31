// SPDX-License-Identifier: AGPL-3.0-only
const esbuild = require("esbuild");
const { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const repoRoot = resolve(__dirname, '..', '..');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');
// A plugin package is built as its own bundle: a plugin is loaded by the host at runtime, from a file
// beside its own resources, so it cannot be folded into the extension's one file.
const plugin = process.argv.includes('--plugin');

/**
 * Every package under `packages/` that declares itself a plugin row, with the bundle it builds to.
 * The list is read rather than written down, so a plugin added to the tree needs no build change.
 */
function pluginPackages() {
	const found = [];
	const packagesDir = join(repoRoot, 'packages');
	for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) {
			continue;
		}
		const dir = join(packagesDir, entry.name);
		try {
			const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
			if (manifest.comonad && manifest.comonad.plugin) {
				found.push({
					name: manifest.name ?? entry.name,
					dir,
					manifest,
					entry: join(dir, 'src', 'index.ts'),
					outfile: join(dir, 'dist', 'index.js'),
				});
			}
		} catch {
			// A folder without a readable manifest is not a plugin package.
		}
	}
	return found;
}

/** A browser bundle a plugin declares (its webview half), and the files it copies from the repo. */
/**
 * A VSIX is an isolated folder, so the plugin packages that ship beside the extension must be
 * copied below its own `packages/` directory. Runtime installation reads from
 * `extensionUri/packages`.
 */
function syncBundledPlugins() {
	const targetRoot = join(__dirname, 'packages');
	rmSync(targetRoot, { recursive: true, force: true });
	mkdirSync(targetRoot, { recursive: true });
	for (const target of pluginPackages()) {
		const destination = join(targetRoot, target.name);
		mkdirSync(destination, { recursive: true });
		copyFileSync(join(target.dir, 'package.json'), join(destination, 'package.json'));
		if (existsSync(join(target.dir, 'dist'))) {
			cpSync(join(target.dir, 'dist'), join(destination, 'dist'), { recursive: true });
		}
		if (existsSync(join(target.dir, 'resources'))) {
			cpSync(join(target.dir, 'resources'), join(destination, 'resources'), { recursive: true });
		}
		if (existsSync(join(target.dir, 'src'))) {
			cpSync(join(target.dir, 'src'), join(destination, 'src'), { recursive: true });
		}
	}
	// The boundary tests inspect the publishable model package from the extension folder,
	// exactly as they did before the monorepo move. It is not loaded from there at runtime.
	const modelSource = join(repoRoot, 'packages', 'comonad-model');
	const modelDestination = join(targetRoot, 'comonad-model');
	mkdirSync(modelDestination, { recursive: true });
	copyFileSync(join(modelSource, 'package.json'), join(modelDestination, 'package.json'));
	if (existsSync(join(modelSource, 'src'))) {
		cpSync(join(modelSource, 'src'), join(modelDestination, 'src'), { recursive: true });
	}
}

/**
 * The packages above are left `external` in the bundle (see `common.external`), so `dist/extension.js`
 * `require`s them from `node_modules` at run time instead of folding them in — the tokenizers carry
 * megabytes of rank tables and an inlined wasm blob that would otherwise be parsed at every activation.
 *
 * The catch: a VSIX is an isolated folder, so those packages must ship *inside it*, and vsce refuses
 * to include anything under a package-root `node_modules/**` (that is where pnpm hoists the repo's
 * dependencies). The copy target is therefore `dist/node_modules`: Node resolves `require()` from
 * `dist/extension.js` by looking there first, and vsce's root-anchored `node_modules/**` ignore does
 * not match a nested `dist/node_modules`. (The previous layout copied into the extension's own
 * `node_modules`, which vsce silently dropped — so the first `require('@agnai/web-tokenizers')` at load
 * threw and the extension never activated, chat included.)
 */
const RUNTIME_DEPS = ['@agnai/web-tokenizers', 'gpt-tokenizer'];

/** The directory a package resolved from the extension (or the repo root) actually lives in. */
function resolvePackageDir(name) {
	// The repo root first: under the monorepo the extension's real package lives there (hoisted by
	// pnpm, or a plain install). The `dist/node_modules` copy target is never a resolution source
	// (the root and extension dirs are), so a re-run cannot resolve to its own output.
	const searchPaths = [repoRoot, __dirname];
	// Prefer the exported `./package.json`: it points straight at the package root. Walking up from
	// the entry instead would land on a nested manifest — gpt-tokenizer repeats `"name"` in both
	// `cjs/package.json` and `esm/package.json`, so the first `package.json` above `cjs/main.js` is
	// `cjs/`, not the package root.
	try {
		return dirname(require.resolve(`${name}/package.json`, { paths: searchPaths }));
	} catch {
		// Not exported (e.g. @agnai/web-tokenizers): walk up from the main entry to the nearest
		// package.json whose `name` is the package we want.
		const entry = require.resolve(name, { paths: searchPaths });
		let dir = dirname(entry);
		while (dir !== dirname(dir)) {
			const manifest = join(dir, 'package.json');
			if (existsSync(manifest)) {
				try {
					if (JSON.parse(readFileSync(manifest, 'utf8')).name === name) {
						return dir;
					}
				} catch {
					// Not a parseable manifest; keep walking up.
				}
			}
			dir = dirname(dir);
		}
	}
	throw new Error(`cannot locate the ${name} package to ship with the extension`);
}

/**
 * Copies every external runtime dependency into `dist/node_modules`, beside the bundle that requires
 * them. `dereference: true` because pnpm stores the real files behind a symlink into `.pnpm`, and a
 * copied symlink would point outside the VSIX.
 */
function syncRuntimeDeps() {
	const targetRoot = join(__dirname, 'dist', 'node_modules');
	for (const name of RUNTIME_DEPS) {
		const source = resolvePackageDir(name);
		const destination = join(targetRoot, name);
		// Guard against a source that resolves to the copy target itself (never expected, but a
		// directory copied into itself throws).
		try {
			if (realpathSync(source) === realpathSync(destination)) {
				continue;
			}
		} catch {
			// Destination does not exist yet: fall through and copy.
		}
		rmSync(destination, { recursive: true, force: true });
		mkdirSync(dirname(destination), { recursive: true });
		cpSync(source, destination, { recursive: true, force: true, dereference: true });
	}
}

async function buildPluginAssets(target) {
	const webview = target.manifest.comonad?.webview;
	if (webview) {
		const ctx = await esbuild.context({
			entryPoints: [join(target.dir, webview.entry)],
			outfile: join(target.dir, webview.outfile),
			bundle: true,
			format: 'iife',
			platform: 'browser',
			target: 'es2022',
			minify: production,
			sourcemap: !production,
			sourcesContent: false,
			logLevel: 'silent',
			plugins: [esbuildProblemMatcherPlugin],
		});
		if (watch) {
			await ctx.watch();
		} else {
			await ctx.rebuild();
			await ctx.dispose();
		}
	}
	for (const item of target.manifest.comonad?.copy ?? []) {
		const from = existsSync(join(repoRoot, item.from)) ? join(repoRoot, item.from) : join(target.dir, item.from);
		const to = join(target.dir, item.to);
		if (!existsSync(from)) {
			throw new Error(`[${target.name}] missing asset ${item.from} — run npm install first`);
		}
		mkdirSync(dirname(to), { recursive: true });
		if (statSync(from).isDirectory()) {
			cpSync(from, to, { recursive: true, force: true });
		} else {
			copyFileSync(from, to);
		}
	}
}

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

/** A browser bundle for a webview: IIFE, no node externals, minified only for a release. */
async function buildWebview(entry, outfile) {
	const context = await esbuild.context({
		entryPoints: [entry],
		outfile,
		bundle: true,
		format: 'iife',
		platform: 'browser',
		target: 'es2022',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		logLevel: 'silent',
		plugins: [esbuildProblemMatcherPlugin],
	});
	if (watch) {
		await context.watch();
	} else {
		await context.rebuild();
		await context.dispose();
	}
}

// Each .test.ts is an entry point. Keep the same out/test depth for fixtures using __dirname.
function testEntries() {
	const entries = {};
	for (const [dir, prefix] of [['src/test', ''], ['../comonad-model/tests', 'model-']]) {
		for (const path of readdirSync(dir, { recursive: true }).sort()) {
			if (!path.endsWith('.test.ts')) {
				continue;
			}
			const name = prefix + path.slice(0, -3).replace(/[\\/]/g, '-');
			if (entries[name]) {
				throw new Error(`Duplicate test entry: ${name}`);
			}
			entries[name] = join(dir, path);
		}
	}
	return entries;
}

async function main() {
	if (tests) {
		rmSync(join(__dirname, 'out', 'test'), { recursive: true, force: true });
	}
	const common = {
		bundle: true,
		format: 'cjs',
		platform: 'node',
		// The tokenizers are megabytes of rank tables and an inlined wasm blob. Bundling them would put
		// that in front of every activation; left external they are read from `node_modules` the first
		// time a token is actually counted. `.vscodeignore` re-includes them for the packaged build.
		external: ['vscode', '@agnai/web-tokenizers', 'gpt-tokenizer/*'],
		logLevel: 'silent',
		plugins: [
			/* add to the end of plugins array */
			esbuildProblemMatcherPlugin,
		],
	};
	// Every plugin package, each as its own bundle: the platform modules are the host's, and it lends
	// them to the plugin at run time (`src/services/plugin-modules.ts`) — bundling a second cordis would
	// give the plugin a context class no Comonad service belongs to.
	if (plugin) {
		for (const target of pluginPackages()) {
			const ctx = await esbuild.context({
				...common,
				entryPoints: [target.entry],
				outfile: target.outfile,
				external: ['vscode', 'cordis', 'schemastery'],
				minify: production,
				sourcemap: !production,
				sourcesContent: false,
			});
			if (watch) {
				await ctx.watch();
			} else {
				await ctx.rebuild();
				await ctx.dispose();
			}
			await buildPluginAssets(target);
		}
		syncBundledPlugins();
		return;
	}

	// The chat's markdown renderer, as its own browser bundle: it carries markdown-it, the highlighter
	// and the math hooks, is loaded before chat.js, and exposes the `__comonadMarkdown` global. Built
	// here (not as a plugin) because every chat uses it.
	await buildWebview('src/webview/markdown.ts', 'resources/markdown.js');
	// The Review tab's guest: one browser bundle against the resource directory, so the tab has no
	// runtime dependency beyond the extension's own files.
	await buildWebview('src/webview/review.ts', 'resources/review.js');
	// The File Review tab's guest: CodeMirror plus the unified merge view, which draws removed lines
	// as real rows. Bundled the same way — no runtime dependency outside the resource directory.
	await buildWebview('src/webview/file-review.ts', 'resources/file-review.js');
	// The composer's guest: the CodeMirror editor chat.js sends prompts through, exposing the
	// `window.__comonadComposer` facade. A browser bundle beside the other resources, like the rest.
	await buildWebview('src/webview/composer.ts', 'resources/composer.js');
	// The chat and settings guests: converted from handwritten IIFEs, still loaded as resources/*.js.
	await buildWebview('src/webview/chat.ts', 'resources/chat.js');
	await buildWebview('src/webview/settings.ts', 'resources/settings.js');

	const ctx = await esbuild.context(
		tests
			? {
					...common,
					entryPoints: testEntries(),
					outdir: 'out/test',
					sourcemap: true,
				}
			: {
					...common,
					entryPoints: ['src/main.ts'],
					outfile: 'dist/extension.js',
					minify: production,
					sourcemap: !production,
					sourcesContent: false,
				},
	);
	if (watch) {
		await ctx.watch();
	} else {
		await ctx.rebuild();
		await ctx.dispose();
	}
	syncBundledPlugins();
	syncRuntimeDeps();
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
