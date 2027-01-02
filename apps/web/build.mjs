// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = import.meta.dirname;
const repoRoot = resolve(root, '..', '..');
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');

// 1. Build the React 19 Desktop/Web workbench shell.
execFileSync(process.execPath, [viteBin, 'build'], { cwd: root, stdio: 'inherit' });

// 2. Bundle every shared @comonad/ui-chat browser guest + bridge into dist/guests/.
const guestsOut = join(root, 'dist', 'guests');
rmSync(guestsOut, { recursive: true, force: true });
mkdirSync(guestsOut, { recursive: true });

const guestEntries = [
	['chat.js', join(repoRoot, 'packages', 'ui-chat', 'src', 'webview', 'chat.ts')],
	['composer.js', join(repoRoot, 'packages', 'ui-chat', 'src', 'webview', 'composer.ts')],
	['markdown.js', join(repoRoot, 'packages', 'ui-chat', 'src', 'webview', 'markdown.ts')],
	['settings.js', join(repoRoot, 'packages', 'ui-chat', 'src', 'webview', 'settings.ts')],
	['review.js', join(repoRoot, 'packages', 'ui-chat', 'src', 'webview', 'review.ts')],
	['file-review.js', join(repoRoot, 'packages', 'ui-chat', 'src', 'webview', 'file-review.ts')],
	['guest-bridge.js', join(root, 'src', 'guests', 'guest-bridge.ts')],
];

for (const [filename, entry] of guestEntries) {
	await build({
		entryPoints: [entry],
		outfile: join(guestsOut, filename),
		bundle: true,
		format: 'iife',
		platform: 'browser',
		target: 'es2022',
		minify: true,
		sourcemap: false,
		logLevel: 'warning',
	});
}

// 3. Copy guest stylesheets, theme bridge, and desktop visual polish layer.
for (const css of ['chat.css', 'settings.css', 'review.css', 'file-review.css']) {
	cpSync(join(repoRoot, 'packages', 'ui-chat', 'resources', css), join(guestsOut, css));
}
cpSync(join(root, 'src', 'guests', 'vscode-theme.css'), join(guestsOut, 'vscode-theme.css'));
cpSync(join(root, 'src', 'guests', 'desktop-polish.css'), join(guestsOut, 'desktop-polish.css'));

// 4. Copy bundled math plugin browser assets (KaTeX + copy-as-Markdown handler).
const mathRes = join(repoRoot, 'plugins', 'math', 'resources');
if (existsSync(mathRes)) {
	for (const item of ['math.js', 'math.css', 'katex.min.css']) {
		const src = join(mathRes, item);
		if (existsSync(src)) {
			cpSync(src, join(guestsOut, item));
		}
	}
	const fonts = join(mathRes, 'fonts');
	if (existsSync(fonts)) {
		cpSync(fonts, join(guestsOut, 'fonts'), { recursive: true });
	}
}
