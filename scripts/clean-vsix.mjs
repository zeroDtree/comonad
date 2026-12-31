#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Packaging writes only these files at the repository root. Never descend into unrelated checkouts.
import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifact = /^comonad(?:-local|-extension-pack)?(?:-\d+\.\d+\.\d+(?:-[\w.-]+)?)?\.vsix$/;
for (const entry of readdirSync(root, { withFileTypes: true })) {
  if (entry.isFile() && artifact.test(entry.name)) {
    unlinkSync(join(root, entry.name));
    console.log('Removed', entry.name);
  }
}
