// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = import.meta.dirname;
const dist = join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await build({
	entryPoints: [join(root, 'src', 'main.ts')],
	outfile: join(dist, 'main.js'),
	bundle: true,
	format: 'cjs',
	platform: 'node',
	target: 'node22',
	external: ['electron'],
	sourcemap: false,
});

await build({
	entryPoints: [join(root, 'src', 'preload.ts')],
	outfile: join(dist, 'preload.js'),
	bundle: true,
	format: 'cjs',
	platform: 'node',
	target: 'node22',
	external: ['electron'],
	sourcemap: false,
});
