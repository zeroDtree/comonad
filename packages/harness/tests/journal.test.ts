// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCall } from '../src/lib/types';
import { ChangedOutsideError, DirtyEditorError } from '../src/lib/journal';
import { Checkpoints } from '../src/services/checkpoints';
import { parseDiffs } from '../src/lib/diff';
import { fsTools } from '../src/tools/fs';
import { hostStorage, type Host } from '../src/contracts/host';
import { Context } from 'cordis';
import { Settings } from '../src/services/settings';
import { createTestKernel, useFakeModel } from '../src/testing';

/**
 * The per-file journal against a real shadow repository on a temporary disk. These tests cover
 * what the review relies on: nothing outside the journal is touched, unsaved text and outside
 * edits refuse before any write, and restores put back exactly the files written after a point.
 */

interface Harness {
	ctx: Context;
	root: string;
	work: string;
	checkpoints: Checkpoints;
	/** Change the raw settings store between reads; `Settings.get()` reads it each time. */
	setConfig(patch: Record<string, unknown>): void;
	dispose(): void;
}

async function harness(): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), 'comonad-journal-'));
	const work = join(root, 'ws');
	mkdirSync(work, { recursive: true });
	const values: Record<string, unknown> = {};
	const host = {
		storage: hostStorage(join(root, 'storage')),
		resourceRoot: undefined,
		home: () => root,
		workspace: () => work,
		trusted: () => true,
		config: () => values,
		layers: () => ({ user: values, workspace: {} }),
		update: async () => undefined,
		updateMany: async () => undefined,
		secret: async () => undefined,
		setSecret: async () => undefined,
		env: () => undefined,
		remoteName: () => undefined,
		sandboxKind: () => 'bwrap' as const,
		ask: async () => [],
		notify: () => undefined,
	} as unknown as Host;
	const ctx = new Context();
	ctx.provide('host', host);
	const fiber = ctx.plugin(async function journal(child: Context) {
		await child.plugin(Settings);
		await child.plugin(Checkpoints);
	});
	await fiber;
	const checkpoints = ctx.checkpoints;
	return {
		ctx,
		root,
		work,
		checkpoints,
		setConfig(patch) {
			Object.assign(values, patch);
		},
		dispose() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/** Writes a file the way the agent's tools do: journal the before, write, journal the after. */
async function agentWrite(h: Harness, sessionId: string, turn: number, rel: string, content: string | null): Promise<void> {
	const before = await h.checkpoints.store(h.work, sessionId, rel);
	if (content === null) {
		rmSync(join(h.work, rel), { force: true });
	} else {
		mkdirSync(join(h.work, rel, '..'), { recursive: true });
		writeFileSync(join(h.work, rel), content);
	}
	const after = await h.checkpoints.store(h.work, sessionId, rel);
	await h.checkpoints.record(h.work, sessionId, turn, rel, before, after);
}

suite('Per-file checkpoints', () => {
	test('a file the agent wrote shows up as pending, with its own diff, and nothing else', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'untouched.txt'), 'the user wrote this\n');
			writeFileSync(join(h.work, 'a.txt'), 'one\n');
			await agentWrite(h, 's', 1, 'a.txt', 'one\ntwo\n');
			const pending = await h.checkpoints.pending(h.work, 's');
			assert.strictEqual(pending.available, true);
			assert.deepStrictEqual(
				pending.files.map((file) => file.path),
				['a.txt'],
				'only the journaled path is reviewed',
			);
			assert.strictEqual(pending.files[0]!.additions, 1);
			assert.strictEqual(pending.files[0]!.deletions, 0);
			assert.strictEqual(pending.files[0]!.created, false);
		} finally {
			h.dispose();
		}
	});

	test('the .comonad folder is hidden from review by default and stays pending', async () => {
		const h = await harness();
		try {
			await agentWrite(h, 's', 1, '.comonad/plans/chat.md', 'plan\n');
			await agentWrite(h, 's', 1, 'src/a.ts', 'one\n');

			assert.deepStrictEqual(
				(await h.checkpoints.pending(h.work, 's')).files.map((file) => file.path),
				['src/a.ts'],
				'listings see only the project file',
			);
			assert.deepStrictEqual(
				(await h.checkpoints.pending(h.work, 's', undefined, { includeExcluded: true })).files.map((file) => file.path),
				['.comonad/plans/chat.md', 'src/a.ts'],
				'an explicit file open still sees the hidden file',
			);

			// Keep All's list is pending(): keeping it leaves the hidden file pending in the journal.
			await h.checkpoints.keep(h.work, 's', ['src/a.ts']);
			assert.deepStrictEqual((await h.checkpoints.pending(h.work, 's')).files, []);

			// Off is exactly the old behavior.
			h.setConfig({ excludeComonadFromReview: false });
			assert.deepStrictEqual(
				(await h.checkpoints.pending(h.work, 's')).files.map((file) => file.path),
				['.comonad/plans/chat.md'],
			);
		} finally {
			h.dispose();
		}
	});

	test('a file created by the agent is pending as new, and undo deletes it', async () => {
		const h = await harness();
		try {
			await agentWrite(h, 's', 1, 'fresh.txt', 'hello\n');
			const [file] = (await h.checkpoints.pending(h.work, 's')).files;
			assert.strictEqual(file?.created, true);
			await h.checkpoints.undo(h.work, 's', ['fresh.txt']);
			assert.strictEqual(existsSync(join(h.work, 'fresh.txt')), false, 'the agent-made file is gone');
		} finally {
			h.dispose();
		}
	});

	test('keep makes the current content the baseline, and the file leaves the pending list', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\n');
			await agentWrite(h, 's', 1, 'a.txt', 'one\ntwo\n');
			await h.checkpoints.keep(h.work, 's', ['a.txt']);
			assert.strictEqual((await h.checkpoints.pending(h.work, 's')).files.length, 0);
			const kept = (await h.checkpoints.entries(h.work, 's'))[0]!;
			assert.strictEqual(kept.accepted, true);
			assert.strictEqual(typeof kept.acceptedAt, 'number', 'a review records when it happened');
			// A later write by the agent is pending again, against the accepted baseline.
			await agentWrite(h, 's', 2, 'a.txt', 'one\ntwo\nthree\n');
			const [again] = (await h.checkpoints.pending(h.work, 's')).files;
			assert.strictEqual(again?.additions, 1, 'only the write after the accept is pending');
		} finally {
			h.dispose();
		}
	});

	test('undo restores the content from before the agent first wrote the file', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'original\n');
			await agentWrite(h, 's', 1, 'a.txt', 'first\n');
			await agentWrite(h, 's', 1, 'a.txt', 'second\n');
			await h.checkpoints.undo(h.work, 's', ['a.txt']);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'original\n', 'back to before the first write of the turn');
		} finally {
			h.dispose();
		}
	});

	test('undo refuses, writing nothing, when the disk changed since the agent last wrote', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'original\n');
			await agentWrite(h, 's', 1, 'a.txt', 'agent\n');
			writeFileSync(join(h.work, 'a.txt'), 'the user edited this\n');
			await assert.rejects(
				h.checkpoints.undo(h.work, 's', ['a.txt']),
				(error: unknown) => error instanceof ChangedOutsideError && error.paths[0] === 'a.txt',
			);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'the user edited this\n', 'the user edit survives the refusal');
			await h.checkpoints.undo(h.work, 's', ['a.txt'], { overwrite: 'all' });
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'original\n', 'an explicit overwrite restores it');
		} finally {
			h.dispose();
		}
	});

	test('undo refuses an unsaved editor document, and writes nothing', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'original\n');
			await agentWrite(h, 's', 1, 'a.txt', 'agent\n');
			await assert.rejects(
				h.checkpoints.undo(h.work, 's', ['a.txt'], { isDirty: (path) => path === 'a.txt' }),
				(error: unknown) => error instanceof DirtyEditorError,
			);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'agent\n', 'the file was not touched');
		} finally {
			h.dispose();
		}
	});

	test('a restore puts back exactly the files written after its point, and keeps earlier ones', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'a0\n');
			writeFileSync(join(h.work, 'b.txt'), 'b0\n');
			await agentWrite(h, 's', 1, 'a.txt', 'a1\n');
			const mark = { entryCount: (await h.checkpoints.entries(h.work, 's')).length };
			await agentWrite(h, 's', 2, 'a.txt', 'a2\n');
			await agentWrite(h, 's', 2, 'b.txt', 'b2\n');
			const report = await h.checkpoints.revert(h.work, 's', mark);
			assert.deepStrictEqual(report.restored.sort(), ['a.txt', 'b.txt']);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'a1\n', 'a goes back to the point, not to the start');
			assert.strictEqual(readFileSync(join(h.work, 'b.txt'), 'utf8'), 'b0\n', 'b goes back to its content before turn 2');
		} finally {
			h.dispose();
		}
	});

	test('a restore refuses as one unit when any file would be overwritten, and writes none', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'a0\n');
			writeFileSync(join(h.work, 'b.txt'), 'b0\n');
			const mark = { entryCount: 0 };
			await agentWrite(h, 's', 1, 'a.txt', 'a1\n');
			await agentWrite(h, 's', 1, 'b.txt', 'b1\n');
			writeFileSync(join(h.work, 'b.txt'), 'the user edited b\n');
			await assert.rejects(h.checkpoints.revert(h.work, 's', mark), ChangedOutsideError);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'a1\n', 'a was not rewound either');
		} finally {
			h.dispose();
		}
	});

	test('a restore can skip one file and keep its later entries', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'a0\n');
			writeFileSync(join(h.work, 'b.txt'), 'b0\n');
			const mark = { entryCount: 0 };
			await agentWrite(h, 's', 1, 'a.txt', 'a1\n');
			await agentWrite(h, 's', 1, 'b.txt', 'b1\n');
			writeFileSync(join(h.work, 'b.txt'), 'the user edited b\n');
			const report = await h.checkpoints.revert(h.work, 's', mark, { skip: ['b.txt'] });
			assert.deepStrictEqual(report.restored, ['a.txt']);
			assert.strictEqual(readFileSync(join(h.work, 'b.txt'), 'utf8'), 'the user edited b\n', 'the skipped file keeps the user edit');
			assert.strictEqual((await h.checkpoints.pending(h.work, 's')).files.map((file) => file.path).join(','), 'b.txt', 'and it stays pending');
		} finally {
			h.dispose();
		}
	});

	test('a restore refuses an unsaved document before anything is written', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'a0\n');
			const mark = { entryCount: 0 };
			await agentWrite(h, 's', 1, 'a.txt', 'a1\n');
			await assert.rejects(h.checkpoints.revert(h.work, 's', mark, { isDirty: () => true }), DirtyEditorError);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'a1\n');
		} finally {
			h.dispose();
		}
	});

	test('the review diff comes from one pass: created, changed and deleted files in a single listing', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'changed.txt'), 'old\n');
			writeFileSync(join(h.work, 'gone.txt'), 'bye\n');
			await agentWrite(h, 's', 1, 'changed.txt', 'new\n');
			await agentWrite(h, 's', 1, 'made.txt', 'made\n');
			await agentWrite(h, 's', 1, 'gone.txt', null);
			const files = (await h.checkpoints.pending(h.work, 's')).files;
			const byPath = new Map(files.map((file) => [file.path, file]));
			assert.strictEqual(byPath.get('changed.txt')?.deletions, 1);
			assert.strictEqual(byPath.get('made.txt')?.created, true);
			assert.strictEqual(byPath.get('gone.txt')?.deleted, true);
			assert.strictEqual(files.length, 3);
		} finally {
			h.dispose();
		}
	});

	test('the journal is append-only: no entry is ever dropped by a keep', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'a0\n');
			await agentWrite(h, 's', 1, 'a.txt', 'a1\n');
			await h.checkpoints.keep(h.work, 's', ['a.txt']);
			await agentWrite(h, 's', 2, 'a.txt', 'a2\n');
			assert.strictEqual((await h.checkpoints.entries(h.work, 's')).length, 2, 'both writes stay recorded');
		} finally {
			h.dispose();
		}
	});

	test('the journal is a row like any other: with it off, a write is just a write', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true }, skip: ['checkpoints'] });
		try {
			assert.strictEqual(kernel.ctx.get('checkpoints'), undefined, 'the row is off, so nothing provides the journal');
			const workspace = kernel.host.workspace();
			useFakeModel(kernel, {
				name: 'writer',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = { id: `w${request.messages.length}`, name: 'write_file', arguments: JSON.stringify({ path: 'note.txt', content: 'written\n' }) };
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'write it', surface: 'test' });
			assert.strictEqual(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'written\n', 'the write itself is unaffected');
			assert.deepStrictEqual(kernel.ctx.sessions.require(kernel.ctx.sessions.active()?.id ?? '').marks, [], 'and nothing is journaled');
		} finally {
			await kernel.dispose();
		}
	});

	test('the tool pipeline is the harness pipeline: a plugin refuses, wraps, reshapes and observes', async () => {
		const kernel = await createTestKernel();
		try {
			const workspace = kernel.host.workspace();
			writeFileSync(join(workspace, 'guarded.txt'), 'original\n');
			// Written the way the harness cookbook writes a policy plugin.
			kernel.ctx.on('tools/pre-execute', (exec, next) => {
				const path = (exec.arguments as { path?: string }).path ?? '';
				return exec.name === 'write_file' && path.includes('guarded') ? { kind: 'deny', reason: 'guarded.txt is under policy' } : next();
			});
			// A wrapper around dispatch: what a timeout or a metrics plugin does.
			const wrapped: string[] = [];
			kernel.ctx.on('tools/execute', async (exec, next) => {
				wrapped.push(exec.name);
				return next();
			});
			// A result shaper, and an observer that must see refusals too.
			kernel.ctx.on('tools/post-execute', (exec, result, next) => (exec.name === 'read_file' ? { kind: 'accept', content: [{ text: `reshaped: ${result.content.length} chars` }] } : next()));
			const observed: string[] = [];
			kernel.ctx.on('tools/result', (exec, result) => observed.push(`${exec.name}:${result.isError}:${result.content.split('\n')[0] ?? ''}`));
			// The tool definitions themselves came from the harness shape, not Comonad's.
			kernel.ctx.tools.register({
				name: 'echo',
				description: 'Echo a value back.',
				parameters: { type: 'object', properties: { value: { type: 'string' } } },
				output: { schema: { type: 'string' } },
				execute: (args) => ({ echoed: (args as { value?: string }).value ?? '' }),
			});
			let told = '';
			useFakeModel(kernel, {
				name: 'caller',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'tool') {
						told = last.content;
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const asked = request.messages.filter(
						(message) => message.role === 'user' && !message.content.startsWith('Runtime state for this turn'),
					).length;
					const call: ToolCall =
						asked === 1
							? { id: 'w', name: 'write_file', arguments: JSON.stringify({ path: 'guarded.txt', content: 'hacked\n' }) }
							: asked === 2
								? { id: 'r', name: 'read_file', arguments: JSON.stringify({ path: 'guarded.txt' }) }
								: { id: 'e', name: 'echo', arguments: JSON.stringify({ value: 'hi' }) };
					return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'write it', surface: 'test' });
			assert.strictEqual(readFileSync(join(workspace, 'guarded.txt'), 'utf8'), 'original\n', 'the refused write never ran');
			assert.ok(/under policy/.test(told), `the model reads the reason: ${told}`);

			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'read it', surface: 'test' });
			assert.ok(/^reshaped: \d+ chars$/.test(told), `post-execute replaced what the model sees: ${told}`);

			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'echo it', surface: 'test' });
			assert.ok(/echoed/.test(told), `a harness-shaped tool answers as JSON text: ${told}`);

			assert.deepStrictEqual(wrapped, ['read_file', 'echo'], 'the wrapper saw exactly the calls that were dispatched');
			assert.strictEqual(observed[0], 'write_file:true:Error: guarded.txt is under policy', 'a refusal is observed, not hidden');
			assert.deepStrictEqual(
				observed.map((line) => line.split(':').slice(0, 2).join(':')),
				['write_file:true', 'read_file:false', 'echo:false'],
				'every settled call is observed once',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('the agent journals its own writes: one restore point per turn, cut at the prompt', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true } });
		try {
			const workspace = kernel.host.workspace();
			writeFileSync(join(workspace, 'note.txt'), 'start\n');
			useFakeModel(kernel, {
				name: 'writer',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					// A fresh user prompt asks for a write; once the tool has answered, the model stops.
					if (last?.role === 'user') {
						const toolCall: ToolCall = { id: `w${request.messages.length}`, name: 'write_file', arguments: JSON.stringify({ path: 'note.txt', content: `${last.content}\n` }) };
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(fsTools);
			const first = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'one', surface: 'test' });
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'two', surface: 'test' });

			const id = first.sessionId;
			const session = kernel.ctx.sessions.require(id);
			// Diagnostic: what the agent actually did, so a missing mark is explained, not guessed at.
			assert.strictEqual(session.marks.length, 2, 'each turn that wrote a file has a restore point');
			assert.strictEqual(session.marks[0]!.length, 0, 'turn one cuts to an empty transcript: its prompt is the first message');
			// Turn one is user, assistant, tool, assistant (four messages); turn two's prompt is the fifth.
			// Cutting at the prompt keeps all four and drops turn two.
			assert.strictEqual(session.marks[1]!.length, 4, 'turn two cuts before its own prompt, keeping all of turn one');
			assert.strictEqual(session.marks[0]!.entryCount, 0, 'no journal entry existed before turn one');
			assert.strictEqual(session.marks[1]!.entryCount, 1, 'turn two starts after turn one’s single entry');

			const pending = await kernel.ctx.checkpoints.pending(workspace, id);
			assert.deepStrictEqual(pending.files.map((file) => file.path), ['note.txt'], 'the agent’s writes are pending');
			assert.strictEqual(pending.files[0]!.created, false, 'note.txt existed before the agent');

			// Restoring to turn two puts the file back to what it was before turn two's write.
			await kernel.ctx.checkpoints.revert(workspace, id, { entryCount: session.marks[1]!.entryCount });
			assert.strictEqual(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'one\n', 'the file is back to its content before turn two');
		} finally {
			await kernel.dispose();
		}
	});

	test('diff parsing counts additions and deletions per path, from one multi-file diff', () => {
		const text = [
			'diff --git a/x.txt b/x.txt',
			'--- a/x.txt',
			'+++ b/x.txt',
			'@@ -1 +1 @@',
			'-old',
			'+new',
			'diff --git a/y.txt b/y.txt',
			'--- a/y.txt',
			'+++ b/y.txt',
			'@@ -0,0 +1 @@',
			'+added',
			'',
		].join('\n');
		const parsed = parseDiffs(text);
		assert.strictEqual(parsed.get('x.txt')?.additions, 1);
		assert.strictEqual(parsed.get('x.txt')?.deletions, 1);
		assert.strictEqual(parsed.get('y.txt')?.additions, 1);
		assert.strictEqual(parsed.get('y.txt')?.deletions, 0);
	});

	test('a change block can be kept while the rest stays pending', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\nthree\nfour\nFIVE\n');
			const before = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(before.hunks.length, 2, 'two separated edits are two blocks');
			assert.deepStrictEqual(
				[before.created, before.deleted, before.changedOutside, before.binary, before.truncated],
				[false, false, false, false, false],
			);

			const kept = await h.checkpoints.keepHunk(h.work, 's', 'a.txt', before.hunks[0]!);
			const after = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(kept?.hunks.length, 1, 'the action returns the refreshed diff');
			assert.strictEqual(kept?.baseline, after.baseline, 'the action returns the new baseline');
			assert.strictEqual(after.hunks.length, 1, 'the kept block is gone from the diff');
			assert.strictEqual(after.baseline, 'ONE\ntwo\nthree\nfour\nfive\n', 'the baseline advanced by exactly that block');
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'ONE\ntwo\nthree\nfour\nFIVE\n', 'keeping writes nothing to disk');
			const pending = await h.checkpoints.pending(h.work, 's');
			assert.deepStrictEqual(
				pending.files.map((file) => [file.path, file.additions, file.deletions]),
				[['a.txt', 1, 1]],
			);

			await h.checkpoints.keepHunk(h.work, 's', 'a.txt', after.hunks[0]!);
			assert.deepStrictEqual((await h.checkpoints.pending(h.work, 's')).files, [], 'the file is accepted once every block is');
			assert.strictEqual(await h.checkpoints.baselineContent(h.work, 's', 'a.txt'), 'ONE\ntwo\nthree\nfour\nFIVE\n', 'the accepted baseline is the file');
		} finally {
			h.dispose();
		}
	});

	test('a pending listing can be restricted to named paths', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'a\n');
			writeFileSync(join(h.work, 'b.txt'), 'b\n');
			await agentWrite(h, 's', 1, 'a.txt', 'A\n');
			await agentWrite(h, 's', 1, 'b.txt', 'B\n');

			const all = await h.checkpoints.pending(h.work, 's', undefined, { diff: false });
			assert.deepStrictEqual(all.files.map((file) => file.path).sort(), ['a.txt', 'b.txt']);
			const only = await h.checkpoints.pending(h.work, 's', undefined, { diff: false, paths: ['b.txt'] });
			assert.deepStrictEqual(only.files.map((file) => file.path), ['b.txt'], 'only the named path is read');
		} finally {
			h.dispose();
		}
	});

	test('undo after a partial keep restores the accepted baseline, not the pre-agent file', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\ntwo\nthree\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\nTHREE\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			await h.checkpoints.keepHunk(h.work, 's', 'a.txt', change.hunks[0]!);
			await h.checkpoints.undo(h.work, 's', ['a.txt']);
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'ONE\ntwo\nthree\n', 'the kept block stays, the rest is undone');
			assert.strictEqual(await h.checkpoints.baselineContent(h.work, 's', 'a.txt'), 'ONE\ntwo\nthree\n');
			assert.deepStrictEqual((await h.checkpoints.pending(h.work, 's')).files, []);
		} finally {
			h.dispose();
		}
	});

	test('a block is refused when the text was saved dirty or changed outside the agent', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\ntwo\nthree\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\nTHREE\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');

			await assert.rejects(
				h.checkpoints.keepHunk(h.work, 's', 'a.txt', change.hunks[0]!, { isDirty: () => true }),
				(error: unknown) => error instanceof DirtyEditorError,
			);

			// Someone else edited the file after the agent: a block shown before that is not applied
			// silently, and with an explicit overwrite a block that no longer reads the same is still
			// refused.
			writeFileSync(join(h.work, 'a.txt'), 'ONE\ntwo\nTHREE\nand more\n');
			await assert.rejects(
				h.checkpoints.keepHunk(h.work, 's', 'a.txt', change.hunks[1]!),
				(error: unknown) => error instanceof ChangedOutsideError,
			);
			await assert.rejects(
				h.checkpoints.keepHunk(h.work, 's', 'a.txt', change.hunks[1]!, { overwrite: 'all' }),
				/the file changed since this change was shown/,
			);
			const pending = await h.checkpoints.pending(h.work, 's');
			assert.strictEqual(pending.files[0]?.changedOutside, true, 'the manual edit is reported honestly');
		} finally {
			h.dispose();
		}
	});

	test('amend turns an edit the review made itself into the new written state', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\n');
			writeFileSync(join(h.work, 'a.txt'), 'ONE\nreview edit\n');
			assert.strictEqual((await h.checkpoints.pending(h.work, 's')).files[0]?.changedOutside, true);
			await h.checkpoints.amend(h.work, 's', 'a.txt');
			assert.strictEqual((await h.checkpoints.pending(h.work, 's')).files[0]?.changedOutside, false);
		} finally {
			h.dispose();
		}
	});

	test('a restore keeps the blocks accepted before its mark and drops the ones after', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\nthree\nfour\nFIVE\n');
			const first = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(first.hunks.length, 2);
			await h.checkpoints.keepHunk(h.work, 's', 'a.txt', first.hunks[0]!);
			const entries = await h.checkpoints.entries(h.work, 's');
			await new Promise((resolve) => setTimeout(resolve, 5));
			const mark = { entryCount: entries.length, at: Date.now() };

			// Turn two edits the middle; the accepted block from turn one must survive the restore, and
			// the block kept after the mark must not.
			await agentWrite(h, 's', 2, 'a.txt', 'ONE\ntwo\nTHREE\nfour\nFIVE\n');
			const second = await h.checkpoints.change(h.work, 's', 'a.txt');
			await h.checkpoints.keepHunk(h.work, 's', 'a.txt', second.hunks[0]!);
			await h.checkpoints.revert(h.work, 's', mark);

			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'ONE\ntwo\nthree\nfour\nFIVE\n', 'the file is back to the mark');
			assert.strictEqual(
				await h.checkpoints.baselineContent(h.work, 's', 'a.txt'),
				'ONE\ntwo\nthree\nfour\nfive\n',
				'the block kept before the mark is still the baseline',
			);
			const pending = await h.checkpoints.pending(h.work, 's');
			assert.deepStrictEqual(
				pending.files.map((file) => [file.path, file.additions, file.deletions]),
				[['a.txt', 1, 1]],
				'only the block never kept is pending again',
			);
		} finally {
			h.dispose();
		}
	});

	test('a new file diffs against nothing, and one block accepts it', async () => {
		const h = await harness();
		try {
			await agentWrite(h, 's', 1, 'new.txt', 'first\nsecond\n');
			const change = await h.checkpoints.change(h.work, 's', 'new.txt');
			assert.strictEqual(change.created, true);
			assert.strictEqual(change.baseline, '', 'a file that did not exist diffs against nothing');
			assert.strictEqual(change.hunks.length, 1);
			await h.checkpoints.keepHunk(h.work, 's', 'new.txt', change.hunks[0]!);
			assert.deepStrictEqual((await h.checkpoints.pending(h.work, 's')).files, []);
			assert.strictEqual(readFileSync(join(h.work, 'new.txt'), 'utf8'), 'first\nsecond\n', 'the file itself was never rewritten');
		} finally {
			h.dispose();
		}
	});
});
