// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from 'cordis';
import { Checkpoints } from '../src/services/checkpoints';

async function withJournal(run: (ctx: Context, work: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'comonad-checkpoints-'));
	const work = join(root, 'workspace');
	mkdirSync(work);
	const ctx = new Context();
	ctx.provide('host', { storage: { checkpoints: join(root, 'journal') } } as Context['host']);
	ctx.provide('settings', { get: () => ({ excludeComonadFromReview: true }) } as Context['settings']);
	const row = ctx.plugin(Checkpoints);
	try {
		await row;
		await run(ctx, work);
	} finally {
		await row.dispose();
		rmSync(root, { recursive: true, force: true });
	}
	assert.strictEqual(ctx.get('checkpoints'), undefined);
}

function provideOwner(ctx: Context, methods: Partial<Pick<Context['sessions'], 'assertWritable' | 'withWriter' | 'maintain'>>): void {
	ctx.provide('sessions', methods as Context['sessions']);
}

async function record(ctx: Context, work: string, file: string): Promise<void> {
	const path = join(work, file);
	writeFileSync(path, 'before\n');
	const before = await ctx.checkpoints.store(work, 'session', file);
	writeFileSync(path, 'after\n');
	const after = await ctx.checkpoints.store(work, 'session', file);
	await ctx.checkpoints.record(work, 'session', 1, file, before, after);
}

suite('Node journal', () => {
	test('the journal mounts independently and restores file contents without an editor', () => withJournal(async (ctx, work) => {
		await record(ctx, work, 'hello.txt');
		const change = await ctx.checkpoints.change(work, 'session', 'hello.txt');
		assert.strictEqual(change.baseline, 'before\n');
		assert.strictEqual(change.current, 'after\n');
		assert.strictEqual(change.hunks.length, 1);
		assert.deepStrictEqual(await ctx.checkpoints.undo(work, 'session', ['hello.txt']), ['hello.txt']);
		assert.strictEqual(readFileSync(join(work, 'hello.txt'), 'utf8'), 'before\n');
		assert.strictEqual((await ctx.checkpoints.entries(work, 'session'))[0]?.accepted, true);
	}));

	test('an absent journal stays absent during previews and denied writes', () => withJournal(async (ctx, work) => {
		provideOwner(ctx, {
			assertWritable(id: string) {
				assert.strictEqual(id, 'session');
				throw new Error('busy elsewhere');
			},
		});
		const journal = ctx.checkpoints;
		assert.deepStrictEqual(await journal.entries(work, 'session'), []);
		assert.strictEqual(await journal.baselineContent(work, 'session', 'a.txt'), null);
		await assert.rejects(journal.change(work, 'session', 'a.txt'), /not pending/);
		await assert.rejects(journal.record(work, 'session', 1, 'a.txt', null, null), /busy elsewhere/);
		await assert.rejects(journal.store(work, 'session', 'a.txt'), /busy elsewhere/);
		assert.strictEqual(existsSync(ctx.host.storage.checkpoints), false);
	}));

	test('a lost lease at commit leaves the files and journal unchanged, even after an async read', () => withJournal(async (ctx, work) => {
		const file = 'a.txt';
		await record(ctx, work, file);
		const journal = ctx.checkpoints;
		const original = await journal.entries(work, 'session');
		const change = await journal.change(work, 'session', file);
		let claims = 0;
		let commits = 0;
		let notifications = 0;
		ctx.on('checkpoints/changed', () => { notifications += 1; });
		provideOwner(ctx, {
			assertWritable(id: string) {
				assert.strictEqual(id, 'session');
				claims += 1;
			},
			withWriter(id: string) {
				assert.strictEqual(id, 'session');
				commits += 1;
				throw new Error('lost lease');
			},
		});
		await assert.rejects(journal.record(work, 'session', 2, file, null, null), /lost lease/);
		await assert.rejects(journal.keep(work, 'session', [file]), /lost lease/);
		await assert.rejects(journal.keepHunk(work, 'session', file, change.hunks[0]!), /lost lease/);
		await assert.rejects(journal.amend(work, 'session', file), /lost lease/);
		await assert.rejects(journal.undo(work, 'session', [file]), /lost lease/);
		await assert.rejects(journal.revert(work, 'session', { entryCount: 0 }), /lost lease/);
		assert.strictEqual(claims, 6);
		assert.strictEqual(commits, 6);
		assert.strictEqual(notifications, 0);
		assert.deepStrictEqual(await journal.entries(work, 'session'), original);
		assert.strictEqual(readFileSync(join(work, file), 'utf8'), 'after\n');
		assert.ok(!readdirSync(ctx.host.storage.checkpoints, { recursive: true, encoding: 'utf8' }).some((path) => path.endsWith('.tmp')));
	}));

	test('one final owner check covers restoring and removing files together with their history', () => withJournal(async (ctx, work) => {
		await record(ctx, work, 'a.txt');
		const created = join(work, 'new.txt');
		writeFileSync(created, 'new\n');
		const journal = ctx.checkpoints;
		const after = await journal.store(work, 'session', 'new.txt');
		await journal.record(work, 'session', 2, 'new.txt', null, after);
		let commits = 0;
		provideOwner(ctx, {
			assertWritable(id: string) {
				assert.strictEqual(id, 'session');
			},
			withWriter<T>(id: string, action: () => T): T {
				assert.strictEqual(id, 'session');
				assert.strictEqual(readFileSync(join(work, 'a.txt'), 'utf8'), 'after\n');
				assert.ok(existsSync(created));
				const result = action();
				assert.strictEqual(readFileSync(join(work, 'a.txt'), 'utf8'), 'before\n');
				assert.ok(!existsSync(created));
				commits += 1;
				return result;
			},
		});
		assert.deepStrictEqual(await journal.revert(work, 'session', { entryCount: 0 }), {
			restored: ['a.txt', 'new.txt'], skipped: [],
		});
		assert.strictEqual(commits, 1);
		assert.deepStrictEqual(await journal.entries(work, 'session'), []);
	}));

	test('legacy documents stay readable, while corrupt or newer documents cannot be overwritten', () => withJournal(async (ctx, work) => {
		const journal = ctx.checkpoints;
		await record(ctx, work, 'file.txt');
		const dir = ctx.host.storage.checkpoints;
		const relative = readdirSync(dir, { recursive: true, encoding: 'utf8' }).find((path) => path.endsWith('journal.json'));
		assert.ok(relative);
		const path = join(dir, relative);
		const entries = await journal.entries(work, 'session');
		writeFileSync(path, JSON.stringify({ entries }));
		assert.deepStrictEqual(await journal.entries(work, 'session'), entries);
		for (const raw of ['{', JSON.stringify({ version: 999, entries }), JSON.stringify({ entries: [null] })]) {
			writeFileSync(path, raw);
			await assert.rejects(journal.record(work, 'session', 2, 'a.txt', null, null));
			assert.strictEqual(readFileSync(path, 'utf8'), raw);
		}
	}));

	test('legacy cleanup waits for store-wide maintenance and preserves journal repositories', () => withJournal(async (ctx) => {
		const legacy = join(ctx.host.storage.checkpoints, 's', 'old');
		const current = join(ctx.host.storage.checkpoints, 's', 'new');
		mkdirSync(join(legacy, 'marks'), { recursive: true });
		mkdirSync(join(current, 'marks'), { recursive: true });
		writeFileSync(join(current, 'journal.json'), '{"entries":[]}');
		let ready = false;
		provideOwner(ctx, {
			maintain<T>(action: () => T) {
				return ready ? action() : undefined;
			},
		});
		assert.strictEqual(await ctx.checkpoints.purgeLegacy(), 0);
		assert.ok(existsSync(legacy));
		ready = true;
		assert.strictEqual(await ctx.checkpoints.purgeLegacy(), 1);
		assert.ok(!existsSync(legacy));
		assert.ok(existsSync(join(current, 'journal.json')));
	}));

	test('restore refuses a path redirected outside the workspace', () => withJournal(async (ctx, work) => {
		if (process.platform === 'win32') {
			return;
		}
		await record(ctx, work, 'a.txt');
		const outside = join(work, '..', 'outside.txt');
		writeFileSync(outside, 'outside\n');
		rmSync(join(work, 'a.txt'));
		symlinkSync(outside, join(work, 'a.txt'));
		await assert.rejects(ctx.checkpoints.undo(work, 'session', ['a.txt'], { overwrite: 'all' }), /outside the workspace/);
		assert.strictEqual(readFileSync(outside, 'utf8'), 'outside\n');
	}));
});
