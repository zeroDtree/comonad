// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fsTools } from '../src/tools/fs';
import { createTestKernel, directToolContext, pdfOf } from '../src/testing';

suite('PDF documents', () => {
	const scopeOf = (kernel: Awaited<ReturnType<typeof createTestKernel>>) => ({
		workingDirectory: kernel.host.workspace(),
		sandboxMode: 'no-sandbox' as const,
		denyReadPaths: [] as string[],
	});

	test('without the resolver a PDF gets an install hint, not mojibake', async () => {
		const kernel = await createTestKernel();
		try {
			writeFileSync(join(kernel.host.workspace(), 'doc.pdf'), pdfOf(['Hello']));
			const result = await kernel.ctx.references.resolveAll([{ kind: 'file', path: 'doc.pdf' }], scopeOf(kernel), new AbortController().signal);
			assert.strictEqual(result.errors?.length, 1);
			assert.match(result.errors![0]!.message, /PDF support is not installed/);
			const error = result.attachments.find((part) => part.kind === 'text' && part.form === 'error');
			assert.ok(error?.kind === 'text' && error.text.includes('@doc.pdf'), 'the model gets an actionable error note for the pick');
			assert.deepStrictEqual(error.source.request, { kind: 'file', path: 'doc.pdf' });
		} finally {
			await kernel.dispose();
		}
	});

	test('a byte-attached PDF without the plugin says what is missing', async () => {
		const kernel = await createTestKernel();
		try {
			const stored = await kernel.ctx.attachments.putDocument(pdfOf(['Composer page']), 'doc.pdf');
			const part = await kernel.ctx.references.completeDocument({ ...stored, origin: 'user' }, new AbortController().signal);
			assert.strictEqual(part.textUnavailable, true);
			assert.match(part.text ?? '', /install the PDF documents plugin/);
		} finally {
			await kernel.dispose();
		}
	});

	test('read_file explains a missing PDF resolver instead of decoding bytes', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(fsTools);
			writeFileSync(join(kernel.host.workspace(), 'doc.pdf'), pdfOf(['Hello']));
			const text = await kernel.ctx.tools.get('read_file')!.execute({ path: 'doc.pdf' }, directToolContext(kernel));
			assert.match(String(text), /PDF support is not installed/);
		} finally {
			await kernel.dispose();
		}
	});
});
