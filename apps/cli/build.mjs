// SPDX-License-Identifier: AGPL-3.0-only
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { stagePlugins } from '../../scripts/plugins.cjs';

const output = 'dist/comonad.cjs';
rmSync('dist', { force: true, recursive: true });
mkdirSync('dist');
await build({
	entryPoints: ['src/main.ts'],
	outfile: output,
	platform: 'node',
	bundle: true,
	format: 'cjs',
	target: 'node22',
	banner: { js: '#!/usr/bin/env node' },
	legalComments: 'eof',
	external: ['@agnai/web-tokenizers', 'gpt-tokenizer/*'],
});
chmodSync(output, 0o755);
stagePlugins(resolve('../../plugins'), resolve('dist/plugins'));
