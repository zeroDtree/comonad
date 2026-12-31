// SPDX-License-Identifier: AGPL-3.0-only
// Run the host suite with both the workspace extension and the local UI counterpart loaded.
// This exercises command routing in one extension host; real Remote-SSH validation stays manual.
import base from './.vscode-test.mjs';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(packageDir, '..', '..');
if (!existsSync(join(packageDir, 'out/test/local-extension.test.js'))) {
	throw new Error('Missing RPC handshake test. Run pnpm --filter comonad test:pair to build both extensions and their tests.');
}

export default {
	...base,
	env: { ...base.env, COMONAD_TEST_PAIR: '1' },
	extensionDevelopmentPath: [packageDir, join(repo, 'apps', 'vscode-local')],
};
