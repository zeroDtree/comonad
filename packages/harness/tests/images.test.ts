// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { issueAuthorization } from '../src/lib/authorization';
import { applyContextForm, dropPromptAttachments, elideToolResults, hasImageAttachments, stripImageAttachments } from '../src/lib/prompt';
import { ModelError, isImageUnsupported, isTransportFailure, modelHttpError, renderAttachments, toOpenAiMessages } from '@comonad/model';
import { MAX_IMAGE_BYTES, estimateImageTokens, sniffImage } from '../src/lib/images';
import { MAX_PASTED_TEXT_CHARS, asImageAttachment, asPastedTextAttachment, asTextAttachment } from '../src/lib/attachments';
import type { ImageAttachment, ImagePart, Message, ToolCall } from '../src/lib/types';
import { fsTools } from '../src/tools/fs';
import { createTestKernel, useFakeModel } from '../src/testing';
import { estimateMessages } from '../src/lib/tokens';

/* ------------------------------------------------------------------ images */

/** A chunk with a zero CRC: enough for a reader that never validates one. */
function rawChunk(type: string, data: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, 'latin1');
	return Buffer.concat([head, data, Buffer.alloc(4)]);
}

/** A PNG whose IHDR carries real dimensions; `barePng` writes the signature and chunks only. */
function barePng(): Buffer {
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		rawChunk('IHDR', Buffer.alloc(13)),
		rawChunk('IDAT', Buffer.from([1, 2, 3])),
		rawChunk('IEND', Buffer.alloc(0)),
	]);
}

function pngOf(width: number, height: number): Buffer {
	const png = barePng();
	png.writeUInt32BE(width, 16);
	png.writeUInt32BE(height, 20);
	return png;
}

function gifOf(width: number, height: number): Buffer {
	const gif = Buffer.alloc(10);
	gif.write('GIF89a', 0, 'latin1');
	gif.writeUInt16LE(width, 6);
	gif.writeUInt16LE(height, 8);
	return gif;
}

function jpegOf(width: number, height: number): Buffer {
	return Buffer.from([
		0xff, 0xd8, // SOI
		0xff, 0xc0, 0x00, 0x11, 0x08, // SOF0, length, precision
		(height >> 8) & 0xff, height & 0xff,
		(width >> 8) & 0xff, width & 0xff,
		0x03, // a component count, enough to make the header non-empty
	]);
}

function webpOf(width: number, height: number): Buffer {
	const webp = Buffer.alloc(30);
	webp.write('RIFF', 0, 'latin1');
	webp.write('WEBP', 8, 'latin1');
	webp.write('VP8X', 12, 'latin1');
	const w = width - 1;
	const h = height - 1;
	webp[24] = w & 0xff;
	webp[25] = (w >> 8) & 0xff;
	webp[26] = (w >> 16) & 0xff;
	webp[27] = h & 0xff;
	webp[28] = (h >> 8) & 0xff;
	webp[29] = (h >> 16) & 0xff;
	return webp;
}

function imagePart(letter: string, width = 1024, height = 1024): ImagePart {
	return { id: letter.repeat(64).slice(0, 64) + '.png', mime: 'image/png', width, height };
}

function imageAttachment(letter: string, origin: ImageAttachment['origin'] = 'user', width = 1024, height = 1024): ImageAttachment {
	return { kind: 'image', origin, ...imagePart(letter, width, height) };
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

suite('Images', () => {
	test('the four accepted formats are sniffed from their headers', () => {
		assert.deepStrictEqual(sniffImage(pngOf(3, 2)), { mime: 'image/png', width: 3, height: 2 });
		assert.deepStrictEqual(sniffImage(gifOf(7, 5)), { mime: 'image/gif', width: 7, height: 5 });
		assert.deepStrictEqual(sniffImage(jpegOf(640, 480)), { mime: 'image/jpeg', width: 640, height: 480 });
		assert.deepStrictEqual(sniffImage(webpOf(800, 600)), { mime: 'image/webp', width: 800, height: 600 });
		assert.strictEqual(sniffImage(Buffer.from('plain text')), undefined);
		assert.strictEqual(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47])), undefined, 'a signature alone is not an image');
		assert.strictEqual(sniffImage(Buffer.alloc(0)), undefined);
	});

	test('image tokens follow the high-detail tiling estimate', () => {
		assert.strictEqual(estimateImageTokens({ width: 1024, height: 1024 }), 85 + 170 * 4);
		assert.strictEqual(estimateImageTokens({ width: 4000, height: 2000 }), 1_105);
		assert.strictEqual(estimateImageTokens({}), 1_105);
		assert.strictEqual(estimateImageTokens({ width: 0, height: 100 }), 1_105);
	});

	test('a stored id decides the type and malformed references are dropped', () => {
		const part = asImageAttachment({ kind: 'image', origin: 'user', id: 'a'.repeat(64) + '.png', mime: 'image/gif', width: 10, height: 20, name: 'x.png', dataUrl: 'nope' });
		assert.strictEqual(part?.mime, 'image/png', 'the id wins over the claimed type');
		assert.strictEqual(part?.dataUrl, undefined, 'a persisted part never carries bytes');
		assert.strictEqual(part?.name, 'x.png');
		assert.strictEqual(asImageAttachment({ kind: 'image', origin: 'user', id: '../x.png' }), undefined);
		assert.strictEqual(asImageAttachment({ kind: 'image', origin: 'user', id: 'A'.repeat(64) + '.png' }), undefined);
		assert.strictEqual(asImageAttachment(null), undefined);
	});

	test('a pasted block becomes a named user note, after the instruction', () => {
		const pasted = asPastedTextAttachment({ kind: 'text', name: '  Pasted\n text 1 ', text: 'first line\nsecond' });
		assert.deepStrictEqual(pasted.part, {
			kind: 'text',
			origin: 'user',
			form: 'note',
			source: {},
			name: 'Pasted text 1',
			text: 'first line\nsecond',
		});
		assert.strictEqual(pasted.clipped, undefined);
		// The model reads the instruction first, then the block as its attached material.
		assert.strictEqual(renderAttachments([pasted.part!]), 'first line\nsecond');
		const wire = toOpenAiMessages([{ role: 'user', content: 'Summarize', attachments: [pasted.part!] }]);
		assert.strictEqual(wire[0]!.content, 'Summarize\n\nfirst line\nsecond');
		// What the webview sends is bounded here too, at the size a session can read back.
		const huge = asPastedTextAttachment({ kind: 'text', name: 'Pasted text 2', text: 'a'.repeat(MAX_PASTED_TEXT_CHARS + 7) });
		assert.strictEqual(huge.part?.text.length, MAX_PASTED_TEXT_CHARS);
		assert.strictEqual(huge.clipped, MAX_PASTED_TEXT_CHARS + 7);
		// A cut through an emoji's surrogate pair drops the half rather than leaving broken UTF-16.
		const split = asPastedTextAttachment({ kind: 'text', text: 'a'.repeat(MAX_PASTED_TEXT_CHARS - 1) + '😀' });
		assert.strictEqual(split.part?.text.length, MAX_PASTED_TEXT_CHARS - 1);
		assert.ok(!/[\uD800-\uDBFF]$/.test(split.part?.text ?? ''));
		assert.strictEqual(asPastedTextAttachment({ kind: 'text', text: ' \n\t ' }).part, undefined, 'blank text is not a block');
		assert.strictEqual(asPastedTextAttachment({ kind: 'image', text: 'x' }).part, undefined);
		assert.strictEqual(asPastedTextAttachment(null).part, undefined);
		// A session read keeps the name, so the transcript chip reads the same after a reload.
		const back = asTextAttachment({ kind: 'text', origin: 'user', form: 'note', source: {}, name: 'Pasted text 1', text: 'body' });
		assert.strictEqual(back?.name, 'Pasted text 1');
	});

	test('the attachment store round-trips, dedupes and refuses bad input', async () => {
		const kernel = await createTestKernel();
		try {
			const bytes = pngOf(3, 2);
			const first = await kernel.ctx.attachments.putImage(bytes, '/tmp/pic.png');
			assert.match(first.id, /^[a-f0-9]{64}\.png$/);
			assert.strictEqual(first.mime, 'image/png');
			assert.deepStrictEqual([first.width, first.height], [3, 2]);
			assert.strictEqual(first.name, 'pic.png');
			const same = await kernel.ctx.attachments.putImage(bytes, 'other.png');
			assert.strictEqual(same.id, first.id, 'the same bytes are one file');
			assert.ok(kernel.ctx.attachments.read(first.id)?.data.equals(bytes));
			assert.ok(kernel.ctx.attachments.dataUrl(first)?.startsWith('data:image/png;base64,'));

			const attachment: ImageAttachment = { ...first, origin: 'user' };
			const [resolved] = kernel.ctx.attachments.resolveMessages([{ role: 'user', content: '', attachments: [attachment] }]);
			assert.ok(resolved?.attachments?.[0]?.kind === 'image' && resolved.attachments[0].dataUrl?.startsWith('data:image/png;base64,'));
			assert.strictEqual(first.dataUrl, undefined, 'the transcript copy is not mutated');
			const publicPart = kernel.ctx.attachments.publicAttachments([{ ...attachment, dataUrl: 'data:x' }])?.[0];
			assert.ok(publicPart?.kind === 'image');
			assert.strictEqual(publicPart.dataUrl, undefined);

			assert.strictEqual(kernel.ctx.attachments.read('../pic.png'), undefined);
			assert.strictEqual(kernel.ctx.attachments.read('a'.repeat(64) + '.png'), undefined);
			await assert.rejects(() => kernel.ctx.attachments.putImage(Buffer.from('not an image')));
			await assert.rejects(() => kernel.ctx.attachments.putImage(Buffer.concat([bytes, Buffer.alloc(MAX_IMAGE_BYTES)])));
		} finally {
			await kernel.dispose();
		}
	});

	test('a sweep removes only unreferenced files', async () => {
		const kernel = await createTestKernel();
		try {
			const kept = await kernel.ctx.attachments.putImage(pngOf(3, 2));
			const orphan = await kernel.ctx.attachments.putImage(pngOf(4, 2));
			// The age floor exists so a file written this millisecond is never mistaken for an orphan.
			const old = new Date(Date.now() - 60_000);
			utimesSync(join(kernel.host.storage.attachments, orphan.id), old, old);
			assert.strictEqual(kernel.ctx.attachments.sweep(new Set([kept.id]), 0), 1);
			assert.ok(kernel.ctx.attachments.read(kept.id));
			assert.strictEqual(kernel.ctx.attachments.read(orphan.id), undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('images count toward the budget and old tool pictures are elided first', () => {
		const user: Message = { role: 'user', content: 'look', attachments: [imageAttachment('a')] };
		const first: Message = { role: 'tool', toolCallId: '1', content: 'first', attachments: [imageAttachment('b', 'tool')] };
		const second: Message = { role: 'tool', toolCallId: '2', content: 'second', attachments: [imageAttachment('c', 'tool')] };
		const before = estimateMessages([user, first, second]);
		assert.ok(before > estimateMessages([user, first, second].map((message) => ({ ...message, attachments: undefined }))));
		const elided = elideToolResults([user, first, second], 1);
		assert.ok(elided.changed);
		assert.strictEqual(elided.messages[0]!.attachments?.length, 1, 'a prompt keeps its picture');
		assert.strictEqual(elided.messages[1]!.attachments, undefined);
		assert.strictEqual(elided.messages[2]!.attachments, undefined);
		assert.ok(hasImageAttachments([user]));
		assert.strictEqual(applyContextForm([user], 'token')[0]!.attachments?.length, 1, 'the token form keeps prompt images');

		const stripped = stripImageAttachments([{ role: 'user', content: '', attachments: [imageAttachment('d')] }]);
		assert.strictEqual(stripped[0]!.attachments, undefined);
		assert.ok(stripped[0]!.content.startsWith('[image omitted'));
		const dropped = dropPromptAttachments([user, { role: 'user', content: 'next' }], true);
		assert.strictEqual(dropped.changed, true);
		assert.strictEqual(dropped.messages[0]!.attachments, undefined);
		assert.strictEqual(dropped.messages[0]!.content, 'look');
	});

	test('the wire puts images on content parts and tool pictures after the tool run', () => {
		const dataUrl = 'data:image/png;base64,AAAA';
		const user: Message = { role: 'user', content: 'look', attachments: [{ ...imageAttachment('a'), dataUrl }] };
		const assistant: Message = {
			role: 'assistant',
			content: '',
			toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }],
		};
		const tool: Message = {
			role: 'tool',
			toolCallId: 'c1',
			content: 'Read image',
			attachments: [{ ...imageAttachment('b', 'tool'), dataUrl, name: 'a.png' }],
		};
		const wire = toOpenAiMessages([user, assistant, tool]);
		assert.deepStrictEqual(wire.map((message) => message.role), ['user', 'assistant', 'tool', 'user']);
		const parts = wire[0]!.content as { type: string; text?: string; image_url?: { url: string; detail: string } }[];
		assert.strictEqual(parts[0]!.type, 'text');
		assert.strictEqual(parts[1]!.type, 'image_url');
		assert.strictEqual(parts[1]!.image_url?.detail, 'high');
		assert.strictEqual(wire[2]!.tool_call_id, 'c1', 'the tool call is still paired with its result');
		const trailing = wire[3]!.content as { type: string; image_url?: { url: string } }[];
		assert.ok(trailing.some((part) => part.type === 'image_url' && part.image_url?.url === dataUrl));
		assert.strictEqual(toOpenAiMessages([{ role: 'user', content: 'hi' }])[0]!.content, 'hi', 'plain text is still a string');
	});

	test('an image refusal is told apart from a context refusal and a reset', () => {
		assert.ok(isImageUnsupported(modelHttpError(400, 'image input is not supported by this model')));
		assert.ok(isImageUnsupported(modelHttpError(422, 'vision is not enabled')));
		assert.ok(!isImageUnsupported(modelHttpError(400, 'maximum context length exceeded')));
		assert.ok(!isImageUnsupported(modelHttpError(413, 'request too large')));
		assert.ok(isTransportFailure(new TypeError('terminated')));
		assert.ok(isTransportFailure(Object.assign(new TypeError('fetch failed'), { cause: new Error('other side closed') })));
		assert.ok(!isTransportFailure(modelHttpError(500, 'boom')));
	});

	test('read_file attaches an image and leaves text behavior alone', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(fsTools);
			const workspace = kernel.host.workspace();
			writeFileSync(join(workspace, 'pic.png'), pngOf(3, 2));
			writeFileSync(join(workspace, 'note.txt'), 'hello\nworld\n');
			writeFileSync(join(workspace, 'broken.png'), 'not an image');
			const tool = kernel.ctx.tools.get('read_file')!;
			const context = directToolContext(kernel);
			const image = await tool.execute({ path: 'pic.png', startLine: 1 }, context);
			assert.ok(typeof image !== 'string', 'an image is a structured result');
			assert.ok(image.content.includes('image/png') && image.content.includes('3x2'));
			assert.strictEqual(image.images?.[0]?.mime, 'image/png');
			assert.ok(Buffer.from(image.images![0]!.data).equals(pngOf(3, 2)));
			assert.strictEqual(await tool.execute({ path: 'note.txt' }, context), 'hello\nworld\n');
			assert.match(String(await tool.execute({ path: 'note.txt', startLine: 2, lines: 1 }, context)), /^2\tworld/);
			const broken = await tool.execute({ path: 'broken.png' }, context);
			assert.ok(typeof broken === 'string' && broken.startsWith('Error:'), 'a fake image says so');
		} finally {
			await kernel.dispose();
		}
	});

	test('the agent stores a tool image, resolves it for the request and keeps only metadata', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(fsTools);
			writeFileSync(join(kernel.host.workspace(), 'pic.png'), pngOf(3, 2));
			let calls = 0;
			let second: Message[] = [];
			useFakeModel(kernel, {
				name: 'images',
				async chat(request) {
					calls += 1;
					if (calls === 1) {
						const call: ToolCall = { id: 'c1', name: 'read_file', arguments: JSON.stringify({ path: 'pic.png' }) };
						return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call], usage: { input: 1, output: 1 } };
					}
					second = request.messages;
					return { message: { role: 'assistant', content: 'saw it' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const seen: ImagePart[][] = [];
			kernel.ctx.on('agent/tool-result', (_ref, _call, _output, images) => seen.push(images ?? []));
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'look', surface: 'test' });
			assert.strictEqual(result.text, 'saw it');
			const session = kernel.ctx.sessions.require(result.sessionId);
			const tool = session.transcript.find((message) => message.role === 'tool');
			const stored = tool?.attachments?.[0];
			assert.ok(stored?.kind === 'image' && stored.id, 'the transcript keeps a reference');
			assert.strictEqual(stored.dataUrl, undefined, 'the transcript keeps no bytes');
			assert.strictEqual(seen[0]?.length, 1, 'the event carries the reference');
			const sentTool = second.find((message) => message.role === 'tool');
			const sent = sentTool?.attachments?.[0];
			assert.ok(sent?.kind === 'image' && sent.dataUrl?.startsWith('data:image/png;base64,'), 'the request resolves the bytes');
		} finally {
			await kernel.dispose();
		}
	});

	test('an image-only prompt runs, replays and degrades when the model refuses images', async () => {
		const kernel = await createTestKernel();
		try {
			const stored = await kernel.ctx.attachments.putImage(pngOf(3, 2), 'shot.png');
			const image: ImageAttachment = { ...stored, origin: 'user' };
			let calls = 0;
			let first: Message[] = [];
			useFakeModel(kernel, {
				name: 'vision',
				async chat(request) {
					calls += 1;
					if (calls === 1) {
						first = request.messages;
						throw modelHttpError(400, 'image input is not supported');
					}
					assert.ok(request.messages.every((message) => !message.attachments?.some((part) => part.kind === 'image')), 'the retry is text only');
					return { message: { role: 'assistant', content: 'text only' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: '', attachments: [image], surface: 'test' });
			assert.strictEqual(result.text, 'text only');
			assert.strictEqual(calls, 2, 'one refusal, one text retry');
			const carrying = first.filter((message) => message.attachments?.some((part) => part.kind === 'image'));
			assert.strictEqual(carrying.length, 1, 'the composed request carries the prompt image once');
			assert.strictEqual(carrying[0]!.role, 'user', 'and only on a user message');
			const session = kernel.ctx.sessions.require(result.sessionId);
			assert.strictEqual(session.title, 'Attachment prompt');
			const prompt = session.transcript.find((message) => message.role === 'user');
			assert.strictEqual(prompt?.content, '');
			const persisted = prompt?.attachments?.[0];
			assert.ok(persisted?.kind === 'image' && persisted.id === image.id, 'the transcript keeps the picture');

			// A regenerate takes the prompt back with its picture.
			const replayed = kernel.ctx.sessions.replayLast(session.id);
			assert.strictEqual(replayed.text, '');
			assert.ok(replayed.attachments?.some((part) => part.kind === 'image' && part.id === image.id));
			session.transcript = [{ role: 'user', content: '', attachments: [image] }];
			kernel.ctx.sessions.save(session);
			assert.ok(kernel.ctx.sessions.replayLast(session.id).attachments?.some((part) => part.kind === 'image'), 'a second look still finds it');
		} finally {
			await kernel.dispose();
		}
	});

	test('a lost image response is never replayed as a second image or a text request', async () => {
		const kernel = await createTestKernel();
		try {
			const stored = await kernel.ctx.attachments.putImage(pngOf(3, 2), 'shot.png');
			const image: ImageAttachment = { ...stored, origin: 'user' };
			let calls = 0;
			useFakeModel(kernel, {
				name: 'lost response',
				async chat() {
					calls += 1;
					throw new TypeError('terminated');
				},
			});
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: '', attachments: [image], surface: 'test' });
			assert.match(result.text, /terminated/);
			assert.strictEqual(calls, 1);
		} finally {
			await kernel.dispose();
		}
	});

	test('a known pre-dispatch refusal can retry the image and then fall back to text', async () => {
		const kernel = await createTestKernel();
		try {
			const stored = await kernel.ctx.attachments.putImage(pngOf(3, 2), 'shot.png');
			const image: ImageAttachment = { ...stored, origin: 'user' };
			let calls = 0;
			const sawImages: boolean[] = [];
			useFakeModel(kernel, {
				name: 'reset',
				async chat(request) {
					calls += 1;
					sawImages.push(hasImageAttachments(request.messages));
					if (calls <= 2) {
						throw new ModelError('transport', 'connection refused', { outcome: 'not-sent' });
					}
					return { message: { role: 'assistant', content: 'text only' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const result = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: '', attachments: [image], surface: 'test' });
			assert.strictEqual(result.text, 'text only');
			assert.strictEqual(calls, 3, 'the picture was tried twice, then the text was sent');
			assert.deepStrictEqual(sawImages, [true, true, false]);
		} finally {
			await kernel.dispose();
		}
	});
});
