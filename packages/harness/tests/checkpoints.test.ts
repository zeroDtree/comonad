// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
});
