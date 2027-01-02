// SPDX-License-Identifier: AGPL-3.0-only
import { build } from 'esbuild';

// One CommonJS entry. Bare package imports stay external so a consuming bundle shares
// the same harness and cordis instances instead of inlining a second copy.
await build({
	entryPoints: ['src/index.ts'],
	outfile: 'dist/index.js',
	bundle: true,
	format: 'cjs',
	platform: 'node',
	target: 'node22',
	sourcemap: true,
	sourcesContent: false,
	packages: 'external',
});
