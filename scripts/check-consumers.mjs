// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';

// Check emitted declarations from outside the repository, without the editor, global
// workspace types or skipLibCheck hiding missing public exports or accidental imports.
export async function checkConsumers(root, workspace) {
	const dir = mkdtempSync(join(tmpdir(), 'comonad-consumer-'));
	const compile = (name, source, { browser = false, bundler = false } = {}) => {
		const entry = join(dir, name + '.ts');
		writeFileSync(entry, source);
		const program = ts.createProgram([entry], {
			module: bundler ? ts.ModuleKind.Preserve : ts.ModuleKind.NodeNext,
			moduleResolution: bundler ? ts.ModuleResolutionKind.Bundler : ts.ModuleResolutionKind.NodeNext,
			target: ts.ScriptTarget.ES2023,
			lib: browser ? ['lib.es2023.d.ts', 'lib.dom.d.ts'] : ['lib.es2023.d.ts'],
			typeRoots: [join(root, 'node_modules/@types')],
			types: browser ? [] : ['node'],
			strict: true,
			noEmit: true,
		});
		const diagnostics = ts.getPreEmitDiagnostics(program);
		if (diagnostics.length) {
			throw new Error(name + ' declarations failed:\n' + ts.formatDiagnostics(diagnostics, ts.sys));
		}
	};

	try {
		for (const name of ['@comonad/harness', 'comonad-plugin-math', 'comonad-plugin-pdf']) {
			const link = join(dir, 'node_modules', name);
			mkdirSync(dirname(link), { recursive: true });
			symlinkSync(workspace.get(name).dir, link, 'junction');
		}
		compile('browser', `
			import { diffLines, formatReference } from '@comonad/harness/browser';
			document.body.textContent = formatReference({ kind: 'file', path: 'example' });
			diffLines('before', 'after');
		`, { browser: true });
		compile('resolver', `
			import type { ReferenceResolver } from '@comonad/harness/plugin-api';
			export const resolver: ReferenceResolver = {
				id: 'sample', claim: input => input.size === 0, resolve: async () => [],
			};
		`);
		compile('host', `
			import { createHarness, type Host } from '@comonad/harness';
			import type { ReferenceResolver } from '@comonad/harness/plugin-api';
			import { fakeHost } from '@comonad/harness/testing';
			import { pdfResolver } from 'comonad-plugin-pdf';
			import math from 'comonad-plugin-math';
			const pdf: ReferenceResolver = pdfResolver;
			const host: Host = fakeHost('.', {});
			async function ask(signal: AbortSignal) {
				const app = await createHarness({ host, plugins: { math } });
				try {
					const session = app.createSession();
					return await app.runTurn({ sessionId: session.id, text: 'hello', signal });
				} finally {
					await app.dispose();
				}
			}
		`, { bundler: true });

		const load = createRequire(join(dir, 'index.cjs'));
		assert.throws(() => load.resolve('@comonad/harness/dist/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
		assert.equal(typeof load('comonad-plugin-math').apply, 'function');
		assert.equal(load('comonad-plugin-pdf').pdfResolver.id, 'pdf');
		const host = load('@comonad/harness/testing').fakeHost(dir, {}, dir);
		const app = await load('@comonad/harness').createHarness({ host, pluginFiles: false });
		try {
			assert.ok(app.createSession().id);
		} finally {
			await app.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
