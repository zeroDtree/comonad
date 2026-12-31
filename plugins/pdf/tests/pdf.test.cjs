// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Context } = require('cordis');
const { default: plugin } = require('comonad-plugin-pdf');
const { pdfResolver } = require('comonad-plugin-pdf/extract');

test('the PDF resolver is registered once in the host Cordis context and disposed with the plugin', async () => {
	const ctx = new Context();
	const resolvers = new Set();
	ctx.provide('references', {
		register(resolver) {
			resolvers.add(resolver);
			return () => { resolvers.delete(resolver); };
		},
	});
	const fiber = await ctx.plugin(plugin);
	try {
		assert.deepEqual([...resolvers], [pdfResolver]);
	} finally {
		await fiber.dispose();
	}
	assert.equal(resolvers.size, 0);
});

test('PDF detection uses the header instead of trusting the filename', () => {
	assert.equal(pdfResolver.claim({ head: Buffer.from('prefix\n%PDF-1.5') }), true);
	assert.equal(pdfResolver.claim({ head: Buffer.from('plain text'), path: 'file.pdf' }), false);
});

test('the built resolver extracts only requested pages from a real two-page PDF', async () => {
	const bytes = new Uint8Array(pdfOf(['First page', 'Second page']));
	const [document] = await pdfResolver.resolve({
		displayPath: 'sample.pdf',
		reference: { range: { start: 2, end: 3 } },
		readBytes: async () => bytes,
		limits: { maxDocumentBytes: 65536, maxDocumentPages: 5 },
		signal: new AbortController().signal,
		store: async data => {
			assert.ok(data.byteLength > 0);
			return { id: 'stored' };
		},
	});
	assert.equal(document.id, 'stored');
	assert.equal(document.pageCount, 2);
	assert.deepEqual(document.pages, { start: 2, end: 2, unit: 'page' });
	assert.match(document.text, /Second page/);
	assert.doesNotMatch(document.text, /First page/);
});

function pdfOf(pages) {
	const objects = [];
	const pageIds = [];
	const contentIds = [];
	let id = 3;
	for (let index = 0; index < pages.length; index += 1) {
		pageIds.push(id++);
		contentIds.push(id++);
	}
	const fontId = id++;
	objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
	objects[2] = `<< /Type /Pages /Kids [${pageIds.map((page) => `${page} 0 R`).join(' ')}] /Count ${pages.length} >>`;
	for (let index = 0; index < pages.length; index += 1) {
		objects[pageIds[index]] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentIds[index]} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
		const stream = `BT /F1 24 Tf 72 720 Td (${pages[index]}) Tj ET`;
		objects[contentIds[index]] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
	}
	objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
	let out = '%PDF-1.4\n';
	const offsets = [0];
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
