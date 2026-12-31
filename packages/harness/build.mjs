// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

// Emit one CommonJS module per source file so every public entry resolves to the same services.
// Keep dynamic import() for loading file: URLs. TypeScript emits the declarations separately.
await build({
	entryPoints: readdirSync('src', { recursive: true })
		.filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'))
		.map(file => join('src', file)),
	outbase: 'src',
	outdir: 'dist',
	format: 'cjs',
	platform: 'node',
	target: 'node22',
	sourcemap: true,
	sourcesContent: false,
});
