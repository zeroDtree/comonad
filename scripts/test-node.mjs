// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

// Run the exact set of TypeScript tests discovered in this package. Each file is isolated in
// its own process, including ownership fixtures that re-exec their own compiled entry point.
const root = process.argv[2] ?? 'tests';
const outdir = 'out/node-tests';
const entries = readdirSync(root, { recursive: true })
	.filter(name => name.endsWith('.test.ts'))
	.sort();
if (!entries.length) {
	throw new Error(`No Node tests found in ${resolve(root)}`);
}
rmSync(outdir, { force: true, recursive: true });
const { build } = createRequire(resolve('package.json'))('esbuild');
await build({
	entryPoints: entries.map(entry => join(root, entry)),
	outdir,
	outbase: root,
	bundle: true,
	platform: 'node',
	format: 'cjs',
	target: 'node22',
	tsconfig: 'tsconfig.json',
	external: ['@agnai/web-tokenizers', 'gpt-tokenizer/*'],
	sourcemap: true,
});
const tests = entries.map(entry => join(outdir, entry.replace(/\.ts$/, '.js')));
console.log(`Running ${tests.length} Node test files in ${process.cwd()}`);
const result = spawnSync(process.execPath, [
	'--enable-source-maps', '--test', '--test-concurrency=4', '--test-timeout=30000', ...tests,
], { stdio: 'inherit' });
if (result.error) {
	throw result.error;
}
process.exitCode = result.status ?? 1;
