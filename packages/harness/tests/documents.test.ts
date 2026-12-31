// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { issueAuthorization } from '../src/lib/authorization';
import { fsTools } from '../src/tools/fs';
import { createTestKernel } from '../src/testing';

/** A tiny, valid PDF with one text line per page; enough for pdf.js without a binary fixture. */
function pdfOf(pages: readonly string[]): Buffer {
	const objects: string[] = [];
	const pageIds: number[] = [];
	const contentIds: number[] = [];
	let id = 3;
	for (let index = 0; index < pages.length; index += 1) {
		pageIds.push(id++);
		contentIds.push(id++);
	}
	const fontId = id++;
	objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
	objects[2] = `<< /Type /Pages /Kids [${pageIds.map((page) => `${page} 0 R`).join(' ')}] /Count ${pages.length} >>`;
	for (let index = 0; index < pages.length; index += 1) {
		objects[pageIds[index]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentIds[index]!} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
		const stream = `BT /F1 24 Tf 72 720 Td (${pages[index]}) Tj ET`;
		objects[contentIds[index]!] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
	}
	objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
	let out = '%PDF-1.4\n';
	const offsets: number[] = [0];
	for (let index = 1; index < objects.length; index += 1) {
		offsets[index] = Buffer.byteLength(out);
		out += `${index} 0 obj\n${objects[index]}\nendobj\n`;
	}
	const xref = Buffer.byteLength(out);
	out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
	for (let index = 1; index < objects.length; index += 1) {
		out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
	}
	out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, 'latin1');
}

/** Run a read-capability tool without a whole turn. */
function directToolContext(kernel: Awaited<ReturnType<typeof createTestKernel>>, callIds: readonly string[] = []) {
	const signal = new AbortController().signal;
	const sessionId = 'images';
	const batch = 0;
	return {
		sessionId,
		batch,
		authorization: issueAuthorization({ sessionId, batch, callIds }),
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		resolveReference: (path: string, options?: { range?: { start: number; end: number; unit: 'line' | 'page' } }) =>
			kernel.ctx.references.resolvePath(
				path,
				{
					workingDirectory: kernel.host.workspace(),
					sandboxMode: kernel.ctx.agent.policyFor().sandboxMode,
					denyReadPaths: kernel.ctx.agent.policyFor().denyReadPaths,
				},
				signal,
				options,
			),
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: {
			start: async () => ({ id: 't', command: '', cwd: '', startedAt: 0, output: '', exitCode: null }),
			read: () => '',
			stop: () => false,
			list: () => [],
		},
	};
}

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
