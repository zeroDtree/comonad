// SPDX-License-Identifier: AGPL-3.0-only
import { chmodSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { stageNotices } from '../../scripts/notices.cjs';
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
copyFileSync('../../scripts/ssh-bridge.mjs', 'dist/ssh-bridge.mjs');
chmodSync('dist/ssh-bridge.mjs', 0o755);
stageNotices('dist');
stagePlugins(resolve('../../plugins'), resolve('dist/plugins'));
