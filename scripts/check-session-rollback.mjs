// SPDX-License-Identifier: AGPL-3.0-only
// Usage: node scripts/check-session-rollback.mjs /path/to/prepared-m0-worktree
// Runs entirely in a throwaway store. The old and new clients must never write concurrently.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = '75e03f6d8e8bf7dec44045a4b006f3c730326141';
const script = fileURLToPath(import.meta.url);
const require = createRequire(resolve(import.meta.dirname, '../apps/cli/package.json'));
const { createHarness, hostStorage, listSessions } = require('@comonad/harness');
const { fakeHost } = require('@comonad/harness/testing');
const { build } = require('esbuild');

async function openCurrent(store, workspace) {
	const app = await createHarness({
		host: fakeHost(store, {}, workspace), pluginFiles: false,
		rows: ['broker', 'sessions', 'checkpoints'].map(id => ({ id })),
	});
	assert.ok(app.ctx.sessions && app.ctx.checkpoints);
	return app;
}

// Load the actual historical codecs. Only the old checkpoint UI imports need stubs outside VS Code.
async function baseline(directory, temp) {
	const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
	assert.equal(git('rev-parse', 'HEAD').trim(), base, 'Use the M0 worktree');
	git('diff', '--exit-code', 'HEAD', '--', 'packages');
	const old = join(temp, 'm0.cjs');
	await build({
		stdin: {
			resolveDir: join(directory, 'packages/comonad'),
			contents: [
				"export { Context } from 'cordis'",
				"export { SessionStore } from './src/services/sessions'",
				"export { Checkpoints } from './src/services/checkpoints'",
			].join('\n'),
		},
		platform: 'node', format: 'cjs', bundle: true, outfile: old,
		plugins: [{
			name: 'omit-editor',
			setup(builder) {
				builder.onResolve({ filter: /^(vscode$|\.\.\/ui\/)/ }, args => ({ path: args.path, namespace: 'editor', sideEffects: false }));
				builder.onLoad({ filter: /.*/, namespace: 'editor' }, () => ({ contents: 'module.exports = {}' }));
			},
		}],
	});
	return require(old);
}

const bytes = Buffer.from('%PDF-1.4\n%%EOF\n');
const attachment = { id: createHash('sha256').update(bytes).digest('hex') + '.pdf', kind: 'document', origin: 'user' };
const log = '{"sessionId":"root","kind":"task-start"}\n';

async function openOld(old, store) {
	const storage = hostStorage(store);
	const ctx = new old.Context();
	ctx.provide('host', { storage });
	ctx.provide('settings', { get: () => ({}) });
	ctx.provide('log', { message: message => assert.fail(message) });
	const plugin = ctx.plugin(old.Checkpoints);
	await plugin;
	assert.ok(ctx.checkpoints);
	return { sessions: new old.SessionStore(storage.sessions), journal: ctx.checkpoints, storage, close: () => plugin.dispose() };
}

async function seed(old, store, workspace) {
	const { sessions, storage, journal, close } = await openOld(old, store);
	try {
		const root = sessions.build({ workingDirectory: workspace }, 'root', { workspace });
		root.title = 'Original';
		root.transcript.push({ role: 'user', content: 'inspect', at: 1, attachments: [attachment] });
		root.taskGraph = {
			schema: 2, objective: 'inspect', nodes: [{
				id: 'step', title: 'Inspect', role: 'general-purpose', objective: 'inspect',
				risk: 'read', status: 'queued', attempts: 1, runId: 'work',
				acceptance: [{ id: 'a1', description: 'inspected', check: 'evidence' }],
			}],
		};
		root.runs = { work: {
			id: 'work', rootSessionId: 'root', nodeId: 'step', kind: 'worker', status: 'queued',
			attempt: 1, resume: 0, seq: 1, createdAt: 1, queuedAt: 1,
		} };
		root.inbox = [{
			id: 'previous:accepted', runId: 'previous', at: 2, nodeId: 'step', title: 'Inspect',
			role: 'general-purpose', kind: 'accepted', summary: 'unread',
		}];
		sessions.save(root);
		const child = sessions.build(root.policy, 'child', { workspace });
		child.parentId = root.id;
		child.subagent = 'general';
		child.transcript.push({ role: 'user', content: 'review', at: 2 });
		sessions.save(child);
		for (const dir of [storage.attachments, storage.audit]) {
			fs.mkdirSync(dir, { recursive: true });
		}
		fs.writeFileSync(join(storage.attachments, attachment.id), bytes);
		fs.writeFileSync(join(storage.audit, '2000-01-01.jsonl'), log);
		const repo = await journal.open(workspace, root.id);
		const before = await journal.storeText(repo, 'before\n');
		const after = await journal.storeText(repo, 'after\n');
		fs.writeFileSync(join(workspace, 'note'), 'after\n');
		await journal.record(workspace, root.id, 1, 'note', before, after);
	} finally {
		await close();
	}
}

function verify(session, child, storage, title) {
	assert.equal(session.title, title);
	assert.equal(session.taskGraph.nodes[0].status, 'queued');
	assert.equal(session.runs.work.status, 'queued');
	assert.equal(session.inbox[0].summary, 'unread');
	assert.equal(session.inbox[0].readAt, undefined);
	assert.equal(session.transcript[0].attachments[0].id, attachment.id);
	assert.equal(child.parentId, session.id);
	assert.equal(child.transcript[0].content, 'review');
	assert.deepEqual(fs.readFileSync(join(storage.attachments, attachment.id)), bytes);
	assert.equal(fs.readFileSync(join(storage.audit, '2000-01-01.jsonl'), 'utf8'), log);
}

async function readOld(old, store, workspace, title) {
	const { sessions, storage, journal, close } = await openOld(old, store);
	try {
		verify(sessions.get('root'), sessions.get('child'), storage, title);
		assert.equal(sessions.list().length, 2);
		assert.equal((await journal.entries(workspace, 'root')).length, title === 'Original' ? 1 : 2);
		assert.equal(await journal.baselineContent(workspace, 'root', 'note'), 'before\n');
	} finally {
		await close();
	}
}

// Terminate a separate process after writing the temporary file, during the ownership transaction.
async function interrupt(store, workspace) {
	const app = await openCurrent(store, workspace);
	const session = await app.openSession('root');
	const original = fs.renameSync;
	fs.renameSync = (from, to) => {
		if (to === join(store, 'sessions/root.json')) {
			process.exit(86);
		}
		return original(from, to);
	};
	session.title = 'Interrupted';
	app.ctx.sessions.save(session);
	assert.fail('The expected rename was not attempted');
}

async function drill(directory, temp) {
	const old = await baseline(directory, temp);
	const workspace = join(temp, 'workspace');
	const live = join(temp, 'live');
	const backup = join(temp, 'backup');
	const store = hostStorage(live);
	fs.mkdirSync(workspace);
	await seed(old, live, workspace);
	fs.cpSync(live, backup, { recursive: true });
	const original = fs.readFileSync(join(store.sessions, 'root.json'));
	assert.deepEqual(listSessions(store.sessions, workspace).map(item => item.id), ['root']);
	assert.ok(!fs.existsSync(join(store.sessions, '.ownership.sqlite')));
	const crash = spawnSync(process.execPath, [script], {
		cwd: temp, timeout: 15_000, encoding: 'utf8',
		env: { HOME: temp, COMONAD_HOME: temp, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, COMONAD_ROLLBACK_TEST: temp },
	});
	assert.equal(crash.status, 86, crash.stderr);
	assert.deepEqual(fs.readFileSync(join(store.sessions, 'root.json')), original);
	assert.ok(fs.readdirSync(store.sessions).some(name => name.endsWith('.tmp')));
	const app = await openCurrent(live, workspace);
	try {
		const session = await app.openSession('root');
		verify(session, app.ctx.sessions.require('child'), store, 'Original');
		session.title = 'Retried';
		app.ctx.sessions.save(session);
		const journal = app.ctx.checkpoints;
		const [entry] = await journal.entries(workspace, 'root');
		assert.equal(await journal.baselineContent(workspace, 'root', 'note'), 'before\n');
		await journal.record(workspace, 'root', 2, 'note', entry.after, entry.after);
	} finally {
		await app.dispose();
	}
	const restored = join(temp, 'restored');
	fs.cpSync(backup, restored, { recursive: true });
	await readOld(old, restored, workspace, 'Original');
	await readOld(old, live, workspace, 'Retried');
	assert.deepEqual(fs.readFileSync(join(backup, 'sessions/root.json')), original);
	console.log(JSON.stringify({ baseline: base, crash: crash.status, originalIntact: true, retry: true, oldReadsBackup: true, oldReadsNew: true }));
}

if (process.env.COMONAD_ROLLBACK_TEST === process.cwd()) {
	await interrupt(join(process.cwd(), 'live'), join(process.cwd(), 'workspace'));
} else {
	if (process.argv.length !== 3) {
		throw new Error('Supply the path to a prepared M0 worktree.');
	}
	const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'comonad-rollback-')));
	try {
		await drill(resolve(process.argv[2]), temp);
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}
}
