// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { Context } from 'cordis';
import { hostStorage } from '../src/contracts/host';
import { SessionOwnership, SessionOwnershipError } from '../src/services/session-ownership';
import { listSessions, sessionsPlugin, SessionStore } from '../src/services/sessions';
import { createTestKernel } from '../src/testing';

const worker = '--session-owner-fixture';

/** Self-execute the built test in a separate Node process, without starting a kernel. */
function client(dir: string): void {
	const ownership = new SessionOwnership(dir, (error) => assert.fail(String(error)));
	const store = new SessionStore(dir, ownership);
	const original = store.get('root')!;
	process.on('message', (command) => {
		try {
			if (command === 'list') {
				process.send!(listSessions(dir, 'one').map((session) => session.id));
			} else if (command === 'claim') {
				store.claim(original);
				process.send!('owned');
			} else if (command === 'save') {
				original.title = 'old snapshot';
				store.save(original);
				process.send!('saved');
			} else {
				process.send!('ready');
			}
		} catch (error) {
			process.send!(error instanceof Error ? error.message : String(error));
		}
	});
}

async function ask(child: ChildProcess, command: string): Promise<unknown> {
	const response = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
	child.send(command);
	return (await response)[0];
}

async function crash(child: ChildProcess): Promise<void> {
	if (child.exitCode === null && child.signalCode === null) {
		const exited = once(child, 'exit');
		child.kill('SIGKILL');
		await exited;
	}
}

/** Simulate a suspended event loop without sleeping through a real lease or changing the clock. */
function expire(dir: string): void {
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const ledger = new DatabaseSync(join(dir, '.ownership.sqlite'));
	try {
		ledger.exec('UPDATE writers SET expires = 0');
	} finally {
		ledger.close();
	}
}

function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'comonad-ownership-'));
	const storage = hostStorage(root);
	const dir = storage.sessions;
	mkdirSync(dir);
	const bytes = Buffer.from('%PDF-1.4\n%%EOF\n');
	const document = { id: `${createHash('sha256').update(bytes).digest('hex')}.pdf`, kind: 'document', origin: 'user' };
	const legacy = {
		id: 'root', title: 'History (fork)', createdAt: 1, updatedAt: 2,
		policy: { workingDirectory: 'one' }, summary: { text: 'legacy summary' },
		transcript: [{ role: 'user', content: 'hello', at: 1, attachments: [document] }],
	};
	const work = {
		taskGraph: {
			schema: 2, objective: 'inspect the project', nodes: [{
				id: 'step', title: 'Inspect', role: 'general-purpose', objective: 'inspect the project',
				risk: 'read', status: 'queued', attempts: 1, runId: 'work',
				acceptance: [{ id: 'a1', description: 'inspected', check: 'evidence' }],
			}],
		},
		runs: { work: {
			id: 'work', rootSessionId: 'root', nodeId: 'step', kind: 'worker', status: 'queued',
			attempt: 1, resume: 0, seq: 1, createdAt: 1, queuedAt: 1,
		} },
		inbox: [{
			id: 'previous:accepted', runId: 'previous', at: 2, nodeId: 'step', title: 'Inspect',
			role: 'general-purpose', kind: 'accepted', summary: 'unread',
		}],
	};
	writeFileSync(join(dir, 'root.json'), JSON.stringify({ ...legacy, ...work }));
	writeFileSync(join(dir, 'child.json'), JSON.stringify({ ...legacy, id: 'child', parentId: 'root', subagent: 'general' }));
	writeFileSync(join(dir, 'other.json'), JSON.stringify({ ...legacy, id: 'other', workspace: 'two' }));
	writeFileSync(join(dir, 'unused.json'), JSON.stringify({ id: 'unused', policy: {}, transcript: [] }));
	for (const target of [storage.attachments, storage.checkpoints, storage.audit]) {
		mkdirSync(target);
	}
	writeFileSync(join(storage.attachments, document.id), bytes);
	writeFileSync(join(storage.checkpoints, 'journal.json'), JSON.stringify({ entries: [] }));
	writeFileSync(join(storage.audit, '2000-01-01.jsonl'), '{"sessionId":"root","kind":"task-start"}\n');
	const snapshot = () => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
		const file = join(root, name);
		const stat = statSync(file);
		return [name, stat.mtimeMs, stat.isFile() ? readFileSync(file) : undefined];
	});
	const spawn = () => fork(__filename, [worker, dir], { execArgv: [] });
	return { dir, snapshot, spawn, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

if (process.argv[2] === worker) {
	client(process.argv[3]!);
} else {
	suite('Session ownership', () => {
		test('read-only listing touches neither the legacy store nor a missing directory', async () => {
			const files = fixture();
			const reader = files.spawn();
			try {
				const missing = join(files.dir, 'missing');
				assert.deepEqual(listSessions(missing), []);
				assert.ok(!existsSync(missing));
				const before = files.snapshot();
				assert.deepEqual(await ask(reader, 'list'), ['root']);
				assert.deepEqual(files.snapshot(), before);
				const [session] = listSessions(files.dir, 'one');
				assert.equal(session!.modelContext?.summary, 'legacy summary');
				assert.equal(session!.transcript[0]?.attachments?.[0]?.kind, 'document');
				assert.equal(session!.taskGraph?.nodes[0]?.status, 'queued');
				assert.equal(session!.runs?.work?.status, 'queued');
				assert.equal(session!.inbox?.[0]?.readAt, undefined);
				assert.deepEqual(files.snapshot(), before);
			} finally {
				await crash(reader);
				files.dispose();
			}
		});

		test('independent clients race for the same root and its descendants, then hand over on crash', async () => {
			const files = fixture();
			const clients = [files.spawn(), files.spawn()];
			try {
				await Promise.all(clients.map((child) => ask(child, 'ready')));
				const results = await Promise.all(clients.map((child) => ask(child, 'claim')));
				assert.equal(results.filter((value) => value === 'owned').length, 1);
				const winner = results.indexOf('owned');
				assert.match(String(results[1 - winner]), /busy/);
				const store = new SessionStore(files.dir);
				assert.throws(() => store.save(store.get('child')!), /busy/);
				const before = files.snapshot();
				assert.deepEqual(await ask(clients[1 - winner]!, 'list'), ['root']);
				assert.deepEqual(files.snapshot(), before);
				const other = store.get('other')!;
				other.title = 'different workspace';
				store.save(other);
				await crash(clients[winner]!);
				assert.equal(await ask(clients[1 - winner]!, 'claim'), 'owned');
				assert.throws(() => store.save(store.get('root')!), /busy/);
			} finally {
				await Promise.all(clients.map(crash));
				files.dispose();
			}
		});

		test('a reader cannot commit its stale pre-claim snapshot after the writer exits', async () => {
			const files = fixture();
			const reader = files.spawn();
			try {
				await ask(reader, 'ready');
				const store = new SessionStore(files.dir);
				const session = store.get('root')!;
				session.title = 'newer';
				store.save(session);
				assert.match(String(await ask(reader, 'save')), /stale/);
				assert.equal(store.get('root')!.title, 'newer');
			} finally {
				await crash(reader);
				files.dispose();
			}
		});

		test('an old live process cannot write after the successor has closed its lease', async () => {
			const files = fixture();
			const old = files.spawn();
			const successor = new SessionOwnership(files.dir, (error) => assert.fail(String(error)));
			try {
				assert.equal(await ask(old, 'claim'), 'owned');
				expire(files.dir);
				const store = new SessionStore(files.dir, successor);
				store.claim(store.get('root')!);
				successor.close();
				assert.match(String(await ask(old, 'save')), /lost ownership/);
				assert.equal(store.get('root')!.title, 'History (fork)');
			} finally {
				successor.close();
				await crash(old);
				files.dispose();
			}
		});

		test('a superseded generation cannot flush or commit a journal even with an unchanged JSON file', async () => {
			const kernel = await createTestKernel();
			const { sessions } = kernel.ctx;
			const dir = kernel.host.storage.sessions;
			const rival = new SessionOwnership(dir, (error) => assert.fail(String(error)));
			try {
				const root = sessions.create(kernel.ctx.agent.policyFor(), 'root');
				root.title = 'persisted';
				sessions.save(root);
				const child = sessions.createChild(root.policy, 'child', {
					parentId: root.id, title: 'child', subagent: 'general', transcript: [],
				});
				const nested = sessions.createChild(root.policy, 'nested', {
					parentId: child.id, title: 'nested', subagent: 'general', transcript: [],
				});
				const competitor = new SessionStore(dir, rival);
				assert.throws(() => competitor.claim(competitor.get(child.id)!), /busy/);
				assert.equal(rival.maintain(() => 'unsafe'), undefined);
				root.title = 'pending';
				sessions.saveSoon(root);
				expire(dir);
				competitor.claim(competitor.get(child.id)!);
				competitor.removeTree(competitor.get(nested.id)!);
				rival.close();
				assert.throws(() => sessions.flush(), /lost ownership/);
				assert.equal(sessions.maintain(() => assert.fail('stale cleanup')), undefined);
				assert.throws(() => sessions.save(child), SessionOwnershipError);
				assert.throws(() => sessions.withWriter(child.id, () => assert.fail('stale journal commit')), /lost ownership/);
				assert.throws(() => sessions.withWriter(nested.id, () => assert.fail('orphaned journal commit')), /no longer belongs/);
				assert.throws(() => sessions.remove(root.id), /lost ownership/);
				assert.equal(new SessionStore(dir).get(root.id)!.title, 'persisted');
			} finally {
				rival.close();
				await kernel.dispose();
			}
		});

		test('deletion revokes deferred writes, and bad IDs never select or overwrite another draft', async () => {
			const kernel = await createTestKernel();
			const { sessions } = kernel.ctx;
			try {
				const root = sessions.create(kernel.ctx.agent.policyFor(), 'root');
				const other = sessions.create(root.policy, 'other');
				assert.equal(sessions.require(root.id), root);
				assert.throws(() => sessions.fork('missing'), /unknown session/);
				assert.throws(() => sessions.forkAt('missing', 0), /unknown session/);
				assert.throws(() => sessions.setActive('missing'), /unknown session/);
				assert.throws(() => sessions.save({ ...root, id: 'missing' }), /stale session/);
				assert.equal(sessions.get('missing'), undefined);
				assert.equal(sessions.active(), other);
				const child = sessions.createChild(root.policy, 'child', {
					parentId: root.id, title: 'child', subagent: 'general', transcript: [],
				});
				const nested = sessions.createChild(root.policy, 'nested', {
					parentId: child.id, title: 'nested', subagent: 'general', transcript: [],
				});
				sessions.saveSoon(child);
				sessions.saveSoon(nested);
				sessions.remove(root.id);
				sessions.flush();
				for (const session of [root, child, nested]) {
					assert.equal(sessions.get(session.id), undefined);
					assert.throws(() => sessions.save(session), /deleted/);
					assert.throws(() => sessions.assertWritable(session.id), /unknown session/);
				}
				assert.equal(sessions.active(), other);
			} finally {
				await kernel.dispose();
			}
		});

		test('two clients in one process isolate drafts, coordinate cleanup and flush before releasing ownership', async () => {
			const kernel = await createTestKernel();
			const second = new Context();
			const client = second.plugin((ctx) => {
				for (const service of sessionsPlugin.inject) {
					ctx.provide(service, kernel.ctx.get(service));
				}
				ctx.plugin(sessionsPlugin);
			});
			try {
				await client;
				const first = kernel.ctx.sessions;
				const policy = kernel.ctx.agent.policyFor();
				const draft = first.create(policy, 'first');
				const other = second.sessions.create(policy, 'second');
				assert.equal(first.active(), draft);
				assert.equal(second.sessions.active(), other);
				assert.equal(first.get(other.id), undefined);
				other.title = 'pending in second';
				second.sessions.saveSoon(other);
				const folder = kernel.host.storage.attachments;
				mkdirSync(folder, { recursive: true });
				const stale = join(folder, `${'a'.repeat(64)}.png`);
				writeFileSync(stale, 'old attachment');
				utimesSync(stale, 1, 1);
				first.remove(draft.id);
				assert.ok(existsSync(stale), 'a foreign writer may still hold an unpublished reference');
				await client.dispose();
				assert.equal(first.claim(other.id).title, 'pending in second');
				first.remove(other.id);
				assert.ok(!existsSync(stale), 'cleanup proceeds once the last foreign writer is gone');
			} finally {
				await client.dispose();
				await kernel.dispose();
			}
		});

		test('a failed flush preserves the last good file, drains other roots and can be retried', async () => {
			const kernel = await createTestKernel();
			const { sessions } = kernel.ctx;
			try {
				const policy = kernel.ctx.agent.policyFor();
				const first = sessions.create(policy, 'first');
				const other = sessions.create(policy, 'other');
				first.title = 'last good';
				sessions.save(first);
				first.title = 'retry';
				other.title = 'independent';
				Object.assign(first, { cycle: first });
				sessions.saveSoon(first);
				sessions.saveSoon(other);
				assert.throws(() => sessions.flush(), /circular/);
				const reader = new SessionStore(kernel.host.storage.sessions);
				assert.equal(reader.get(first.id)?.title, 'last good');
				assert.equal(reader.get(other.id)?.title, 'independent');
				Reflect.deleteProperty(first, 'cycle');
				sessions.flush();
				assert.equal(reader.get(first.id)?.title, 'retry');
			} finally {
				await kernel.dispose();
			}
		});

		test('unsupported documents, ID aliases and cyclic ancestry fail closed', () => {
			const files = fixture();
			try {
				const store = new SessionStore(files.dir);
				const root = store.get('root')!;
				writeFileSync(join(files.dir, 'future.json'), JSON.stringify({ ...root, id: 'future', schemaVersion: 99 }));
				writeFileSync(join(files.dir, 'future-graph.json'), JSON.stringify({ ...root, id: 'future-graph', taskGraph: { schema: 99 } }));
				writeFileSync(join(files.dir, 'orphan.json'), JSON.stringify({ ...root, id: 'orphan', subagent: 'general' }));
				writeFileSync(join(files.dir, 'alias.json'), JSON.stringify(root));
				writeFileSync(join(files.dir, 'cycle.json'), JSON.stringify({ ...root, id: 'cycle', parentId: 'cycle' }));
				if (process.platform !== 'win32') {
					const outside = join(files.dir, '..', 'linked.json');
					writeFileSync(outside, JSON.stringify({ ...root, id: 'linked' }));
					symlinkSync(outside, join(files.dir, 'linked.json'));
					assert.equal(store.get('linked'), undefined);
				}
				assert.equal(store.get('alias'), undefined);
				assert.throws(() => store.save(store.get('future')!), /unsupported/);
				assert.throws(() => store.save(store.get('future-graph')!), /unsupported/);
				assert.ok(!existsSync(join(files.dir, '.ownership.sqlite')));
				assert.throws(() => store.save(store.get('orphan')!), /missing parent/);
				assert.throws(() => store.save(store.get('cycle')!), /cyclic/);
				assert.equal(store.get('root')!.title, 'History (fork)');
			} finally {
				files.dispose();
			}
		});
	});
}
