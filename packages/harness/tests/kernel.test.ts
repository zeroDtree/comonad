// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODE_CAPS } from '../src/lib/policy';
import { DEFAULT_SANDBOX_MODE } from '../src/lib/sandbox';
import type { Message, SessionPolicy, WorkMode } from '../src/lib/types';
import { objectSchema } from '../src/lib/types';
import { forkBoundary, turnsOf } from '../src/lib/turns';
import { Context, type Plugin } from 'cordis';
import { type QuietReply } from '../src/services/sessions';
import type { FakeModelCall } from '../src/testing';
import { toolset } from '../src/services/tools';
import { promptText } from '../src/services/agent';
import { pluginHost, readRows, writeRow } from '../src/services/plugins';
import { COMONAD_BLOCK } from '../src/lib/blocks';
import { createTestKernel, useFakeModel } from '../src/testing';

const policy = (patch: Partial<SessionPolicy> = {}): SessionPolicy => ({
	workMode: 'sw',
	approval: 'manual',
	dangerousCommands: 'ask',
	approvalResponse: 'ask',
	network: false,
	sandboxMode: DEFAULT_SANDBOX_MODE,
	workingDirectory: '/tmp/workspace',
	commandTimeout: 60,
	commandTimeoutOverride: false,
	denyReadPaths: [],
	model: 'auto',
	...patch,
});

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

suite('Cordis kernel', () => {
	test('tools register as plugin effects and unwind on dispose', async () => {
		const kernel = await createTestKernel();
		try {
			const fiber = kernel.ctx.plugin(
				toolset([
					{
						name: 'probe',
						description: 'probe tool',
						parameters: objectSchema({}),
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						execute: async () => 'ok',
					},
				]),
			);
			await fiber;
			assert.ok(kernel.ctx.tools.get('probe'));
			await fiber.dispose();
			assert.strictEqual(kernel.ctx.tools.get('probe'), undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('visible() filters by mode, network and workspace', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(
				toolset([
					{ name: 'a_ro', description: '', parameters: objectSchema({}), capability: 'ro', needsNetwork: false, needsWorkspace: false, execute: async () => '' },
					{ name: 'b_rw', description: '', parameters: objectSchema({}), capability: 'rw', needsNetwork: false, needsWorkspace: false, execute: async () => '' },
					{ name: 'c_net', description: '', parameters: objectSchema({}), capability: 'ro', needsNetwork: true, needsWorkspace: false, execute: async () => '' },
				]),
			);
			const names = (patch: Partial<SessionPolicy>) => kernel.ctx.tools.visible(policy(patch)).map((tool) => tool.name);
			assert.deepStrictEqual(names({ workMode: 'chat', network: true }), [], 'chat only exposes no tool');
			assert.deepStrictEqual(names({ workMode: 'ro', network: false }), ['a_ro']);
			assert.deepStrictEqual(names({ workMode: 'sw', network: true }), ['a_ro', 'b_rw', 'c_net']);
		} finally {
			await kernel.dispose();
		}
	});

	test('the declaration view is policy-independent across working modes', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(toolset([
				{ name: 'probe_rw', description: 'A write probe.', capability: 'rw', needsNetwork: false, needsWorkspace: false, parameters: objectSchema({}), execute: async () => '' },
				{ name: 'probe_ro', description: 'A read probe.', capability: 'ro', needsNetwork: false, needsWorkspace: false, parameters: objectSchema({}), execute: async () => '' },
			]));
			const declared = kernel.ctx.tools.declared();
			assert.ok(declared.some((tool) => tool.name === 'probe_rw'), 'a write tool is declared regardless of mode');
			assert.ok(!kernel.ctx.tools.visible(policy({ workMode: 'ro' })).some((tool) => tool.name === 'probe_rw'), 'but it stays unauthorized in Read');
			const systems: string[] = [];
			const toolNames: string[] = [];
			let working: ReturnType<typeof kernel.ctx.sessions.create> | undefined;
			for (const mode of ['ro', 'sw', 'aw', 'plan'] as WorkMode[]) {
				const session = kernel.ctx.sessions.create({
					...kernel.ctx.agent.policyFor(),
					workMode: mode,
					capabilities: [...MODE_CAPS[mode]],
				}, `stable-${mode}`);
				if (mode === 'sw') {
					working = session;
				}
				const blocks = await kernel.ctx.agent.promptBlocks(session);
				systems.push(promptText(blocks.filter((block) => block.placement !== 'runtime')));
				toolNames.push(declared.map((tool) => tool.name).join('\n'));
				const runtime = blocks.find((block) => block.id === COMONAD_BLOCK.runtime);
				assert.ok(runtime);
			}
			assert.strictEqual(new Set(systems).size, 1, 'the non-runtime system prompt is the same for every working mode');
			assert.strictEqual(new Set(toolNames).size, 1, 'the declared tool list is the same for every working mode');
			const chat = kernel.ctx.sessions.create({ ...kernel.ctx.agent.policyFor(), workMode: 'chat', capabilities: [] }, 'stable-chat');
			const chatBlocks = await kernel.ctx.agent.promptBlocks(chat);
			systems.push(promptText(chatBlocks.filter((block) => block.placement !== 'runtime')));
			const chatTools = chatBlocks.find((block) => block.id === COMONAD_BLOCK.tools);
			assert.ok(chatTools);
			assert.match(chatTools.text, /The request declares this session's tools/);
			assert.ok(working);
			for (const trigger of ['quiet', 'impersonate'] as const) {
				const blocks = await kernel.ctx.agent.promptBlocks(working, [], trigger);
				systems.push(promptText(blocks.filter((block) => block.placement !== 'runtime')));
			}
			assert.strictEqual(new Set(systems).size, 1, 'Chat, quiet and impersonation share the same non-runtime system prompt');
		} finally {
			await kernel.dispose();
		}
	});

	test('sessions create, persist and fork through the service', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'main');
			session.title = 'hello';
			session.transcript.push({ role: 'user', content: 'hello' });
			kernel.ctx.sessions.save(session);
			assert.strictEqual(kernel.ctx.sessions.get('main')?.transcript.length, 1);
			const copy = kernel.ctx.sessions.fork('main');
			assert.notStrictEqual(copy.id, 'main');
			assert.strictEqual(copy.title, 'hello (fork 1)', 'the first fork of a chat is "(fork 1)"');
			assert.strictEqual(kernel.ctx.sessions.fork('main').title, 'hello (fork 2)', 'the next fork counts up');
			assert.strictEqual(kernel.ctx.sessions.fork(copy.id).title, 'hello (fork 3)', 'a fork of a fork keeps one series');
			assert.strictEqual(copy.transcript.length, 1);
			assert.strictEqual(copy.cursor, null);
			copy.transcript.push({ role: 'user', content: 'more' });
			assert.strictEqual(kernel.ctx.sessions.get('main')?.transcript.length, 1);
		} finally {
			await kernel.dispose();
		}
	});

	test('a continue and an impersonation ask as the user, never ending on the model\u2019s own turn', async () => {
		const kernel = await createTestKernel();
		try {
			const seen: { role: string; content: string }[][] = [];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request: FakeModelCall) {
					seen.push(request.messages.map((message) => ({ role: message.role, content: message.content })));
					return { message: { role: 'assistant' as const, content: 'grown.' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'ask');
			kernel.ctx.sessions.save(session);
			await kernel.ctx.agent.runTurn({ text: '你好', sessionId: 'ask' });

			// Gemini refuses a request whose last turn is the model's own ("Requests ending with a model
			// turn are not supported"), which is exactly what a continue and an impersonation look like
			// until the ask is said as the user.
			await kernel.ctx.agent.runTurn({ text: '', trigger: 'continue', sessionId: 'ask' });
			const continued = seen[1]!;
			assert.strictEqual(continued[continued.length - 1]!.role, 'user', 'a continue ends on the user');
			assert.match(continued[continued.length - 1]!.content, /Continue the last message/);
			assert.strictEqual(continued[0]!.role, 'system');
			assert.ok(
				continued.some((message) => message.role === 'user' && /Continue the last message/.test(message.content)),
				'the runtime message keeps the standing instruction',
			);

			await kernel.ctx.agent.runTurn({ text: '', trigger: 'impersonate', sessionId: 'ask' });
			const asked = seen[2]!;
			assert.strictEqual(asked[asked.length - 1]!.role, 'user', 'an impersonation ends on the user');
			assert.match(asked[asked.length - 1]!.content, /Write the next message of this conversation/);

			// Quiet answers the prompt it was given, so that is the turn the request ends on — and the
			// transcript is still left exactly as it was.
			const before = kernel.ctx.sessions.require('ask').transcript;
			await kernel.ctx.agent.runTurn({ text: 'answer this privately', trigger: 'quiet', sessionId: 'ask' });
			const quiet = seen[3]!;
			assert.deepStrictEqual(quiet[quiet.length - 1], { role: 'user', content: 'answer this privately' });
			assert.deepStrictEqual(kernel.ctx.sessions.require('ask').transcript, before, 'a quiet prompt is never written down');
		} finally {
			await kernel.dispose();
		}
	});

	test('an impersonation keeps the stable tool declaration but runs none of it', async () => {
		const kernel = await createTestKernel();
		try {
			let executed = 0;
			kernel.ctx.tools.register({
				name: 'read_file',
				description: 'a write-capable probe',
				capability: 'rw',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: { type: 'object', properties: {}, required: [], additionalProperties: true },
				execute: async () => {
					executed += 1;
					return 'body';
				},
			} as never);
			const offered: string[][] = [];
			const replies: { content: string; toolCalls?: { id: string; name: string; arguments: string }[] }[] = [
				{ content: 'hi.' },
				// The model asks for the tool anyway: the impersonation declares it but may not execute it.
				{ content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
			];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request: FakeModelCall) {
					offered.push(request.tools.map((tool) => tool.name));
					const reply = replies.shift() ?? { content: 'x' };
					return { message: { role: 'assistant' as const, content: reply.content, toolCalls: reply.toolCalls }, toolCalls: reply.toolCalls ?? [], usage: { input: 1, output: 1 } };
				},
			});
			const policy = { approval: 'universal_accept' as const, workMode: 'sw' as const };
			kernel.ctx.sessions.save(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'impersonate'));
			await kernel.ctx.agent.runTurn({ text: 'hello', sessionId: 'impersonate', policy });
			const turns = kernel.ctx.sessions.require('impersonate').turnIndex;

			const result = await kernel.ctx.agent.runTurn({ text: '', trigger: 'impersonate', sessionId: 'impersonate', policy });
			const declared = kernel.ctx.tools.declared().map((tool) => tool.name);
			assert.ok(offered[0]!.length > 0, 'a normal turn is offered its tools');
			assert.deepStrictEqual(offered[1], declared, 'an impersonation carries the same complete declaration');
			assert.strictEqual(executed, 0, 'and a tool call it makes anyway is not run');
			assert.strictEqual(result.text, '', 'the turn ends on what it wrote, which is nothing here');
			assert.strictEqual(kernel.ctx.sessions.require('impersonate').turnIndex, turns, 'and it is not counted as a turn of the chat');
		} finally {
			await kernel.dispose();
		}
	});

	test('a quiet turn carries the full declaration but executes only read-only tools', async () => {
		const kernel = await createTestKernel();
		try {
			let reads = 0;
			let writes = 0;
			kernel.ctx.tools.register({
				name: 'read_file',
				description: 'a read-only probe',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: { type: 'object', properties: {}, required: [], additionalProperties: true },
				execute: async () => {
					reads += 1;
					return 'body';
				},
			} as never);
			kernel.ctx.tools.register({
				name: 'write_file',
				description: 'a write-capable probe',
				capability: 'rw',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: { type: 'object', properties: {}, required: [], additionalProperties: true },
				execute: async () => {
					writes += 1;
					return 'written';
				},
			} as never);
			const offered: string[][] = [];
			const replies: { content: string; toolCalls?: { id: string; name: string; arguments: string }[] }[] = [
				{ content: 'hi.' },
				// A quiet turn carries the complete declaration but only the read-only call may run.
				{ content: '', toolCalls: [{ id: 'q1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
				{ content: 'private answer' },
			];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request: FakeModelCall) {
					offered.push(request.tools.map((tool) => tool.name));
					const reply = replies.shift() ?? { content: 'x' };
					return { message: { role: 'assistant' as const, content: reply.content, toolCalls: reply.toolCalls }, toolCalls: reply.toolCalls ?? [], usage: { input: 1, output: 1 } };
				},
			});
			const policy = { approval: 'universal_accept' as const, workMode: 'sw' as const };
			kernel.ctx.sessions.save(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet'));
			await kernel.ctx.agent.runTurn({ text: 'hello', sessionId: 'quiet', policy });
			const before = kernel.ctx.sessions.require('quiet');
			const transcript = before.transcript;
			const turns = before.turnIndex;

			const result = await kernel.ctx.agent.runTurn({ text: 'answer this privately', trigger: 'quiet', sessionId: 'quiet', policy });
			assert.ok(offered[0]!.length > 0, 'a normal turn is still offered its tools');
			assert.ok(offered[1]!.includes('read_file'), 'a quiet turn carries the complete declaration');
			assert.ok(offered[1]!.includes('write_file'), 'including tools it may not execute');
			assert.strictEqual(reads, 1, 'the read-only call it made is run');
			assert.strictEqual(writes, 0, 'and no write tool is ever run');
			assert.strictEqual(result.text, 'private answer', 'the turn ends on what it wrote');
			assert.deepStrictEqual(kernel.ctx.sessions.require('quiet').transcript, transcript, 'the transcript is left exactly as it was');
			assert.strictEqual(kernel.ctx.sessions.require('quiet').turnIndex, turns, 'and it is not counted as a turn of the chat');

			replies.push(
				{ content: '', toolCalls: [{ id: 'q2', name: 'write_file', arguments: '{"path":"a.txt","content":"x"}' }] },
				{ content: 'no write' },
			);
			const blocked = await kernel.ctx.agent.runTurn({ text: 'do not write', trigger: 'quiet', sessionId: 'quiet', policy });
			assert.strictEqual(writes, 0, 'a quiet write tool is refused');
			assert.strictEqual(blocked.text, 'no write');
			assert.deepStrictEqual(kernel.ctx.sessions.require('quiet').transcript, transcript, 'the quiet transcript stays untouched');
		} finally {
			await kernel.dispose();
		}
	});

	test('a quiet turn rejects a tool outside its turn authorization', async () => {
		const kernel = await createTestKernel();
		try {
			let writes = 0;
			kernel.ctx.tools.register({
				name: 'write_file',
				description: 'a write-capable probe',
				capability: 'rw',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: { type: 'object', properties: {}, required: [], additionalProperties: true },
				execute: async () => {
					writes += 1;
					return 'written';
				},
			} as never);
			const seen: Message[][] = [];
			const replies: { content: string; toolCalls?: { id: string; name: string; arguments: string }[] }[] = [
				// The session policy would allow this call (sw + Accept all), but a quiet turn is not
				// offered a write: the gate must refuse it and tell the model why.
				{ content: '', toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"path":"a.txt","content":"x"}' }] },
				{ content: 'no write here' },
			];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request: FakeModelCall) {
					seen.push(request.messages);
					const reply = replies.shift() ?? { content: 'x' };
					return { message: { role: 'assistant' as const, content: reply.content, toolCalls: reply.toolCalls }, toolCalls: reply.toolCalls ?? [], usage: { input: 1, output: 1 } };
				},
			});
			const policy = { approval: 'universal_accept' as const, workMode: 'sw' as const };
			kernel.ctx.sessions.save(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet'));
			const transcript = kernel.ctx.sessions.require('quiet').transcript;

			const result = await kernel.ctx.agent.runTurn({ text: 'change a line', trigger: 'quiet', sessionId: 'quiet', policy });
			assert.strictEqual(writes, 0, 'a tool outside the turn authorization is never run');
			assert.strictEqual(result.text, 'no write here', 'the turn still ends on the reply it wrote');
			assert.deepStrictEqual(kernel.ctx.sessions.require('quiet').transcript, transcript, 'and nothing is written down');
			const refused = (seen[1] ?? [])
				.filter((message) => message.role === 'tool')
				.map((message) => message.content);
			assert.ok(
				refused.some((content) => /not allowed in this turn/.test(content)),
				'the model is told the tool is not allowed in this turn',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('a quiet turn denies a call that would need approval without asking', async () => {
		const kernel = await createTestKernel();
		try {
			let reads = 0;
			let asks = 0;
			kernel.ctx.tools.register({
				name: 'read_file',
				description: 'a read-only probe',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: { type: 'object', properties: {}, required: [], additionalProperties: true },
				execute: async () => {
					reads += 1;
					return 'body';
				},
			} as never);
			kernel.ctx.on('approval/request', () => {
				asks += 1;
				return 'deny';
			});
			const replies: { content: string; toolCalls?: { id: string; name: string; arguments: string }[] }[] = [
				{ content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
				{ content: 'private answer' },
			];
			useFakeModel(kernel, {
				name: 'test',
				async chat(request: FakeModelCall) {
					const reply = replies.shift() ?? { content: 'x' };
					return { message: { role: 'assistant' as const, content: reply.content, toolCalls: reply.toolCalls }, toolCalls: reply.toolCalls ?? [], usage: { input: 1, output: 1 } };
				},
			});
			// Manual approval makes every read-only call a confirmation — and a quiet turn has no
			// transcript to resume, so it must be denied outright instead of parking at a card.
			const policy = { approval: 'manual' as const, workMode: 'sw' as const };
			kernel.ctx.sessions.save(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet'));
			const transcript = kernel.ctx.sessions.require('quiet').transcript;
			const turns = kernel.ctx.sessions.require('quiet').turnIndex;

			const result = await kernel.ctx.agent.runTurn({ text: 'read it', trigger: 'quiet', sessionId: 'quiet', policy });
			assert.strictEqual(asks, 0, 'a quiet turn never opens an approval card');
			assert.strictEqual(reads, 0, 'and a call that would need one is not run');
			assert.strictEqual(kernel.ctx.sessions.require('quiet').cursor, null, 'the turn is not parked, since there is nothing to resume');
			assert.deepStrictEqual(kernel.ctx.sessions.require('quiet').transcript, transcript, 'the transcript is left exactly as it was');
			assert.strictEqual(kernel.ctx.sessions.require('quiet').turnIndex, turns, 'and it is not counted as a turn of the chat');
			assert.strictEqual(result.text, 'private answer', 'the reply still reaches the reader');
		} finally {
			await kernel.dispose();
		}
	});

	test('quiet replies are kept as a history of the chat, images included', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.sessions.save(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet-store'));
			const before = kernel.ctx.sessions.require('quiet-store');
			const transcript = before.transcript;
			const turns = before.turnIndex;
			const picture = await kernel.ctx.attachments.putImage(pngOf(3, 2), 'pic.png');
			const other = await kernel.ctx.attachments.putImage(pngOf(4, 2), 'other.png');
			// A hand-edited or oversized card is untrusted input: the text step, the image with an invalid
			// id, the unknown status and the over-long result must not survive the store.
			const first = kernel.ctx.sessions.addQuietReply('quiet-store', {
				text: 'first',
				at: 1,
				steps: [
					{ kind: 'text', text: 'drop me' },
					{ kind: 'thought', text: 'weighing it', ms: 2, images: [{ id: 'x' }] },
					{
						kind: 'tool',
						name: 'read_file',
						args: '{"path":"a.txt"}',
						result: 'x'.repeat(40_000),
						status: 'done',
						images: [
							{
								id: picture.id,
								mime: picture.mime,
								name: picture.name,
								width: picture.width,
								height: picture.height,
								dataUrl: 'data:image/png;base64,AAAA',
							},
							{ id: 'not-an-attachment', mime: 'image/png' },
						],
					},
				],
			} as unknown as Omit<QuietReply, 'id' | 'anchor'>);
			const second = kernel.ctx.sessions.addQuietReply('quiet-store', {
				text: 'second',
				at: 2,
				steps: [{ kind: 'tool', name: 'read_file', images: [{ id: other.id, mime: other.mime }] }],
			});

			assert.ok(first?.id, 'the service assigns an id');
			assert.ok(second?.id && second.id !== first?.id, 'each card has its own id');
			assert.strictEqual(first?.anchor, 0, 'a card asked in an empty chat names the start');
			assert.strictEqual(second?.anchor, 0, 'and so does the next one');
			const stored = kernel.ctx.sessions.require('quiet-store');
			assert.deepStrictEqual(stored.quietReplies?.map((reply) => reply.text), ['first', 'second'], 'oldest first');
			assert.deepStrictEqual(stored.quietReplies?.map((reply) => reply.id), [first?.id, second?.id]);
			const card = stored.quietReplies?.[0];
			assert.deepStrictEqual(card?.steps?.map((step) => step.kind), ['thought', 'tool']);
			assert.strictEqual(card?.steps?.[0]?.images, undefined, 'an image with no real attachment id is dropped');
			assert.strictEqual(card?.steps?.[1]?.images?.length, 1, 'the real tool image is kept');
			assert.strictEqual(card?.steps?.[1]?.images?.[0]?.id, picture.id);
			assert.strictEqual(card?.steps?.[1]?.images?.[0]?.dataUrl, undefined, 'the bytes are never written into the session');
			assert.deepStrictEqual(
				[card?.steps?.[1]?.images?.[0]?.mime, card?.steps?.[1]?.images?.[0]?.name, card?.steps?.[1]?.images?.[0]?.width, card?.steps?.[1]?.images?.[0]?.height],
				['image/png', 'pic.png', 3, 2],
			);
			assert.strictEqual(card?.steps?.[1]?.result?.length, 30_000, 'a tool result is bounded');
			assert.strictEqual(card?.steps?.[1]?.status, undefined, 'an unknown status is dropped');
			assert.deepStrictEqual(stored.transcript, transcript, 'a quiet card is not a transcript message');
			assert.strictEqual(stored.turnIndex, turns, 'and not a turn of the chat');

			const ids = kernel.ctx.sessions.attachmentIds();
			assert.ok(ids.has(picture.id) && ids.has(other.id), 'quiet images are references the sweep must keep');
			kernel.ctx.attachments.sweep(ids, 0);
			assert.ok(kernel.ctx.attachments.read(picture.id), 'the image survived the sweep');
			assert.match(kernel.ctx.attachments.dataUrlById(picture.id) ?? '', /^data:image\/png;base64,/);

			const seen: Message[][] = [];
			useFakeModel(kernel, {
				name: 'quiet-store',
				async chat(request: FakeModelCall) {
					seen.push(request.messages);
					return { message: { role: 'assistant' as const, content: 'next' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.agent.runTurn({ text: 'a normal turn', sessionId: 'quiet-store' });
			assert.ok(!JSON.stringify(seen).includes('first') && !JSON.stringify(seen).includes('second'), 'the cards never reach the model');
			assert.strictEqual(kernel.ctx.sessions.require('quiet-store').quietReplies?.length, 2, 'a normal turn leaves the history in place');

			// The place a card names is the transcript length quiet left alone: it does not move when
			// later turns arrive, and a hand-edited position past the end reads as the end.
			const anchored = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet-anchor');
			anchored.transcript = [
				{ role: 'user', content: 'q' },
				{ role: 'assistant', content: 'a' },
			];
			kernel.ctx.sessions.save(anchored);
			const placed = kernel.ctx.sessions.addQuietReply('quiet-anchor', { text: 'after one turn' });
			assert.strictEqual(placed?.anchor, 2, 'the card sits at the transcript length the quiet turn ended at');
			const grown = kernel.ctx.sessions.require('quiet-anchor');
			grown.transcript.push({ role: 'user', content: 'q2' }, { role: 'assistant', content: 'a2' });
			kernel.ctx.sessions.save(grown);
			assert.strictEqual(
				kernel.ctx.sessions.require('quiet-anchor').quietReplies?.[0]?.anchor,
				2,
				'a later turn does not move a card that is already placed',
			);
			// Simulate a real edit. Rewriting identical bytes can leave the entire file
			// stamp unchanged when the filesystem clock has not ticked yet.
			const quietFile = join(kernel.host.storage.sessions, 'quiet-anchor.json');
			const edited = JSON.parse(readFileSync(quietFile, 'utf8'));
			edited.quietReplies[0].anchor = 99;
			writeFileSync(quietFile, JSON.stringify(edited, null, 2));
			assert.strictEqual(
				kernel.ctx.sessions.require('quiet-anchor').quietReplies?.[0]?.anchor,
				4,
				'a position past the transcript is clamped to its end',
			);

			// No cap: a card is never dropped for being old, and a reload keeps the order.
			kernel.ctx.sessions.save(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'quiet-many'));
			for (let index = 0; index < 130; index += 1) {
				kernel.ctx.sessions.addQuietReply('quiet-many', { text: `card ${index}` });
			}
			const kept = kernel.ctx.sessions.require('quiet-many').quietReplies ?? [];
			assert.strictEqual(kept.length, 130, 'a card is never dropped for being old');
			assert.deepStrictEqual([kept[0]?.text, kept[129]?.text], ['card 0', 'card 129'], 'oldest first, both ends kept');

			const fork = kernel.ctx.sessions.fork('quiet-store');
			assert.strictEqual(fork.quietReplies, undefined, 'a fork starts without the source history');
			assert.strictEqual(kernel.ctx.sessions.require('quiet-store').quietReplies?.length, 2, 'the source keeps it');

			assert.strictEqual(kernel.ctx.sessions.dismissQuietReply('quiet-store', first!.id), true, 'the first card is dismissed');
			assert.deepStrictEqual(kernel.ctx.sessions.require('quiet-store').quietReplies?.map((reply) => reply.text), ['second']);
			assert.strictEqual(kernel.ctx.sessions.dismissQuietReply('quiet-store', second!.id), true);
			assert.strictEqual(kernel.ctx.sessions.require('quiet-store').quietReplies, undefined, 'dismissing the last card clears the field');
			assert.strictEqual(kernel.ctx.sessions.require('quiet-store').quietReplies, undefined, 'and a reload does not bring it back');
			assert.strictEqual(kernel.ctx.sessions.dismissQuietReply('quiet-store', 'gone'), false, 'an unknown card is a no-op');

			// A session written by the single-card build is migrated once, with a stable id; the old
			// field is not carried into the normalised object or the next save.
			const legacy = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'legacy-quiet');
			// A title makes it a used chat, so `save` writes the raw object instead of keeping a draft.
			legacy.title = 'legacy quiet card';
			kernel.ctx.sessions.save(legacy);
			const legacyFile = join(kernel.host.storage.sessions, 'legacy-quiet.json');
			const raw = JSON.parse(readFileSync(legacyFile, 'utf8'));
			raw.quietReply = { text: 'old card', at: 42, steps: [{ kind: 'thought', text: 'old thought' }] };
			writeFileSync(legacyFile, JSON.stringify(raw));
			const migrated = kernel.ctx.sessions.require('legacy-quiet');
			assert.strictEqual(migrated.quietReplies?.length, 1);
			assert.strictEqual(migrated.quietReplies?.[0]?.text, 'old card');
			assert.strictEqual(migrated.quietReplies?.[0]?.id, 'legacy-42', 'the migration id is deterministic');
			assert.strictEqual(migrated.quietReplies?.[0]?.anchor, 0, 'a migrated card sits at the end of a chat with no transcript');
			assert.ok(!('quietReply' in migrated), 'the legacy field is dropped on load');
			const reloaded = kernel.ctx.sessions.require('legacy-quiet');
			assert.strictEqual(reloaded.quietReplies?.[0]?.id, 'legacy-42', 'and stays stable across reloads');
			kernel.ctx.sessions.save(reloaded);
			assert.ok(!('quietReply' in kernel.ctx.sessions.require('legacy-quiet')), 'the next save writes only the history');
		} finally {
			await kernel.dispose();
		}
	});

	test('a chat can be forked from a turn and have its last turn replayed', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'main');
			session.transcript.push(
				{ role: 'user', content: 'one' },
				{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] },
				{ role: 'tool', content: 'body', toolCallId: 'c1' },
				{ role: 'assistant', content: 'a1' },
				{ role: 'user', content: 'two' },
				{ role: 'assistant', content: 'a2' },
			);
			kernel.ctx.sessions.save(session);

			// Fork from the first turn: the copy keeps the conversation through the end of that turn,
			// so a fork can never hold a tool call without the result that answers it.
			const turns = turnsOf(session.transcript);
			assert.strictEqual(turns[0]!.at, 4, 'the boundary sits after the whole turn');
			const forked = kernel.ctx.sessions.forkAt('main', turns[0]!.at);
			assert.deepStrictEqual(forked.transcript.map((message) => message.content), ['one', '', 'body', 'a1']);
			assert.strictEqual(kernel.ctx.sessions.active()?.id, forked.id, 'the fork becomes the active chat');
			assert.strictEqual(kernel.ctx.sessions.get('main')?.transcript.length, 6, 'the source chat is untouched');

			// Regenerate: the last prompt comes back and its output is gone.
			assert.strictEqual(kernel.ctx.sessions.replayLast('main').text, 'two');
			assert.deepStrictEqual(kernel.ctx.sessions.get('main')?.transcript.map((message) => message.content), ['one', '', 'body', 'a1']);
			// An empty chat has nothing to re-run, and says so instead of throwing.
			kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'empty');
			assert.strictEqual(kernel.ctx.sessions.replayLast('empty').text, '');

			// The fork the panel offers is per turn: from the middle turn of three, the copy stops where
			// that turn ended and the turns after it stay behind.
			const three = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'three');
			three.transcript.push(
				{ role: 'user', content: 'q1' },
				{ role: 'assistant', content: 'a1' },
				{ role: 'user', content: 'q2' },
				{ role: 'assistant', content: 'a2' },
				{ role: 'user', content: 'q3' },
				{ role: 'assistant', content: 'a3' },
			);
			kernel.ctx.sessions.save(three);
			const middle = turnsOf(kernel.ctx.sessions.get('three')!.transcript)[1]!;
			assert.strictEqual(middle.at, 4, 'the boundary sits at the end of the turn that was clicked');
			const half = kernel.ctx.sessions.forkAt('three', middle.at);
			assert.deepStrictEqual(half.transcript.map((message) => message.content), ['q1', 'a1', 'q2', 'a2']);
			assert.strictEqual(kernel.ctx.sessions.get('three')?.transcript.length, 6, 'and the chat it came from is whole');
			assert.ok(
				kernel.ctx.sessions.list().some((session) => session.id === half.id),
				'forkAt puts the copy in the history list without a later get()',
			);
			assert.ok(
				kernel.ctx.sessions.search(half.title).some((hit) => hit.id === half.id),
				'search sees the fork from the history cache',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('fork boundaries keep completed turns and refuse the unfinished tail', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'one' },
			{ role: 'assistant', content: 'a1' },
			{ role: 'user', content: 'two' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'shell', arguments: '{}' }] },
		];
		const turns = turnsOf(transcript);
		assert.deepStrictEqual(forkBoundary(turns, 0, false), { at: 2 });
		assert.deepStrictEqual(forkBoundary(turns, 1, false), { at: 4 });
		assert.deepStrictEqual(forkBoundary(turns, 0, true), { at: 2 }, 'an earlier turn is stable while the tail runs');
		assert.deepStrictEqual(forkBoundary(turns, 1, true), { blocked: 'in-flight' }, 'the unfinished tail is not a boundary');
		assert.deepStrictEqual(forkBoundary(turns, 9, true), { blocked: 'missing' });
	});

	test('forkAt cuts and cleans the copy before it becomes active', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'stream');
			session.transcript = [
				{ role: 'user', content: 'q1' },
				{ role: 'assistant', content: 'a1' },
				{ role: 'user', content: 'q2' },
				{ role: 'assistant', content: 'a2' },
				{ role: 'user', content: 'q3' },
				{ role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'shell', arguments: '{}' }] },
			];
			session.notes = [
				{ anchor: 1, at: 1, version: 1, folded: 1, covers: 1, before: 10, after: 8, window: 100, summary: 'a' },
				{ anchor: 4, at: 2, version: 1, folded: 2, covers: 3, before: 10, after: 8, window: 100, summary: 'b' },
				{ anchor: 6, at: 3, version: 1, folded: 1, covers: 4, before: 10, after: 8, window: 100, summary: 'c' },
			];
			session.modelContext = { summary: 'SUM', covers: 5, version: 1, at: 1 };
			session.cursor = { node: 'n', payload: {}, step: 0, state: {} };
			kernel.ctx.sessions.save(session);

			const seen: Array<{ id: string; length: number; active: string | undefined }> = [];
			kernel.ctx.on('sessions/changed', (id: string) => {
				seen.push({
					id,
					length: kernel.ctx.sessions.get(id)?.transcript.length ?? -1,
					active: kernel.ctx.sessions.active()?.id,
				});
			});

			const fork = kernel.ctx.sessions.forkAt('stream', 4);
			assert.deepStrictEqual(
				fork.transcript.map((message) => message.content),
				['q1', 'a1', 'q2', 'a2'],
				'the unfinished tool call stays behind',
			);
			assert.strictEqual(fork.cursor, null);
			assert.deepStrictEqual(fork.notes?.map((entry) => entry.anchor), [1, 4], 'notes after the cut are dropped');
			assert.strictEqual(fork.modelContext, undefined, 'a summary covering removed messages is dropped');
			assert.strictEqual(kernel.ctx.sessions.active()?.id, fork.id);
			const own = seen.filter((entry) => entry.id === fork.id);
			assert.deepStrictEqual(own, [{ id: fork.id, length: 4, active: fork.id }], 'the copy is trimmed before the one announcement');

			const empty = kernel.ctx.sessions.forkAt('stream', 0);
			assert.deepStrictEqual(empty.transcript, [], 'zero is a boundary, not "leave the transcript whole"');
			assert.strictEqual(empty.modelContext, undefined);
			assert.deepStrictEqual(empty.notes, undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('the plugin host mounts rows, and a cordis.yml is what decides them', async () => {
		const kernel = await createTestKernel();
		try {
			// A probe plugin: registering a tool is an effect, so it is visible while the row is loaded
			// and gone the moment it is not — which is the whole promise of a plugin row.
			const probe = (tool: string, log: string[]): Plugin => ({
				name: tool,
				// Injection is declared, never inferred: cordis refuses a property that was not asked for.
				inject: ['tools'],
				apply: (ctx: Context) => {
					log.push(`load ${tool}`);
					ctx.effect(() => () => void log.push(`unload ${tool}`));
					ctx.tools.register({
						name: tool,
						description: 'probe',
						capability: 'ro',
						needsNetwork: false,
						needsWorkspace: false,
						parameters: objectSchema({}),
						execute: async () => 'ok',
					});
				},
			});
			const log: string[] = [];
			await kernel.ctx.plugin(pluginHost, {
				rows: [{ id: 'alpha' }, { id: 'beta' }],
				plugins: { alpha: probe('probe_alpha', log), beta: probe('probe_beta', log) },
			});
			const plugins = kernel.ctx.plugins;
			assert.deepStrictEqual(log, ['load probe_alpha', 'load probe_beta']);
			assert.ok(kernel.ctx.tools.get('probe_alpha'), 'a row provides what its plugin provides');
			assert.deepStrictEqual(
				plugins.state().map((state) => [state.id, state.source, state.loaded]),
				[['alpha', 'builtin', true], ['beta', 'builtin', true]],
			);

			// A user's list turns a row off, gives another a config, and adds one of its own — the file
			// beside the yml, exactly as a Cordis row names it.
			const library = join(kernel.root, 'ws', '.comonad');
			mkdirSync(library, { recursive: true });
			writeFileSync(
				join(library, 'probe.js'),
				`module.exports = { name: 'gamma', inject: ['tools'], apply: (ctx) => { ctx.tools.register({ name: 'probe_gamma', description: 'probe', capability: 'ro', needsNetwork: false, needsWorkspace: false, parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }, execute: async () => 'ok' }); } };`,
			);
			writeRow(join(library, 'cordis.yml'), { id: 'gamma', name: './probe.js' });
			writeRow(join(library, 'cordis.yml'), { id: 'beta', disabled: true });
			assert.deepStrictEqual(
				readRows(join(library, 'cordis.yml')).map((row) => [row.id, row.name, row.disabled]),
				[['gamma', './probe.js', false], ['beta', undefined, true]],
			);

			await plugins.reload();
			assert.deepStrictEqual(
				log.slice(2),
				['unload probe_beta', 'unload probe_alpha', 'load probe_alpha'],
				'only the rows that are on are loaded',
			);
			assert.ok(kernel.ctx.tools.get('probe_alpha'), 'the row that is on is back');
			assert.ok(!kernel.ctx.tools.get('probe_beta'), 'a disabled row is not loaded');
			assert.ok(kernel.ctx.tools.get('probe_gamma'), 'a plugin from the workspace is loaded beside the built-ins');
			const gamma = plugins.state().find((state) => state.id === 'gamma');
			assert.deepStrictEqual([gamma?.source, gamma?.loaded], ['project', true]);

			// Turning a row back on is written into the project's own yml, and applied at once.
			await plugins.set('beta', { disabled: false });
			assert.ok(kernel.ctx.tools.get('probe_beta'));
			assert.strictEqual(readRows(join(library, 'cordis.yml')).find((row) => row.id === 'beta')?.disabled, false);
		} finally {
			await kernel.dispose();
		}
	});
});
