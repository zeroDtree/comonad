// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Context } from 'cordis';
import { BUILTIN_ROLES } from '../src/lib/agents';
import { notificationFor } from '../src/lib/runs';
import { reconcileTaskGraph, type TaskRun } from '../src/lib/task-graph';
import { SessionOwnership } from '../src/services/session-ownership';
import { runsPlugin } from '../src/services/runs';
import { SessionStore, type Session } from '../src/services/sessions';
import { createTestKernel, useFakeModel, waitFor, type TestKernel } from '../src/testing';

function seed(kernel: TestKernel, id: string, status: 'running' | 'settling' | 'queued', prepare?: (session: Session, run: TaskRun) => void): void {
	const store = new SessionStore(kernel.host.storage.sessions);
	const session = store.build(kernel.ctx.agent.policyFor(), id, { workspace: kernel.host.workspace() });
	const plan = reconcileTaskGraph(undefined, {
		objective: 'inspect the project',
		nodes: [{
			id: 'inspect', title: 'Inspect', role: 'general-purpose', objective: 'inspect the project',
			acceptance: [{ id: 'a1', description: 'inspected', check: 'evidence' }],
		}],
	}, new Map(BUILTIN_ROLES.map((role) => [role.id, role])), 1, 1);
	assert.ok(plan.ok);
	const run: TaskRun = {
		id: 'work', rootSessionId: id, nodeId: 'inspect', kind: 'worker', attempt: 1, resume: 0,
		status, seq: 1, createdAt: 1, queuedAt: 1,
	};
	if (status === 'settling') {
		run.outcome = { ok: false, report: 'failed', error: 'failed', writes: [] };
	}
	const node = plan.graph.nodes[0]!;
	node.status = status === 'queued' ? 'queued' : 'running';
	node.attempts = 1;
	node.runId = run.id;
	session.taskGraph = plan.graph;
	session.runs = { [run.id]: run };
	session.transcript = [{ role: 'user', content: 'inspect the project', at: 1 }];
	prepare?.(session, run);
	store.save(session);
}

function contents(kernel: TestKernel, id: string): string {
	return readFileSync(join(kernel.host.storage.sessions, `${id}.json`), 'utf8');
}

function workerResult(session: Session) {
	const node = session.taskGraph!.nodes[0]!;
	node.result = {
		status: 'ok', summary: 'inspected', evidence: [{ kind: 'file', path: 'sample.txt' }],
		criteria: [{ id: 'a1', met: true }], writes: [], at: 2,
	};
	return node;
}

suite('Scoped durable task recovery', () => {
	test('only a host that opts into startup recovery scans this workspace', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false } });
		seed(kernel, 'selected', 'running');
		seed(kernel, 'foreign', 'running', (session) => { session.workspace = join(kernel.root, 'other'); });
		const automatic = new Context();
		const startup = automatic.plugin((ctx) => {
			for (const service of runsPlugin.inject) {
				ctx.provide(service, service === 'host' ? { ...kernel.host, recoverSessions: true } : kernel.ctx.get(service));
			}
			ctx.plugin(runsPlugin);
		});
		try {
			await startup;
			await waitFor('startup recovery', () => kernel.ctx.sessions.require('selected').runs!.work!.status === 'interrupted');
			assert.equal(kernel.ctx.sessions.require('foreign').runs!.work!.status, 'running');
		} finally {
			await startup.dispose();
			await kernel.dispose();
		}
	});

	test('trust, workspace, run identity and root ownership are checked before recovery', async () => {
		const kernel = await createTestKernel({ sessionHistory: true, config: { backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		const dir = kernel.host.storage.sessions;
		const owner = new SessionOwnership(dir, (error) => assert.fail(String(error)));
		try {
			seed(kernel, 'selected', 'running');
			seed(kernel, 'foreign', 'running', (session) => { session.workspace = join(kernel.root, 'other'); });
			seed(kernel, 'busy', 'running');
			seed(kernel, 'invalid', 'running', (_, run) => { run.rootSessionId = 'selected'; });
			const rival = new SessionStore(dir, owner);
			rival.claim(rival.get('busy')!);
			const untouched = ['foreign', 'busy', 'invalid'].map((id) => contents(kernel, id));
			kernel.host.trusted = () => false;
			await runs.recoverAll();
			await assert.rejects(runs.recover('selected'), /trusted workspace/);
			assert.equal(sessions.require('selected').runs!.work!.status, 'running');
			kernel.host.trusted = () => true;
			await assert.rejects(runs.recover('missing'), /unknown session/);
			await assert.rejects(runs.recover('foreign'), /workspace/);
			await assert.rejects(runs.recover('busy'), /busy/);
			await assert.rejects(runs.recover('invalid'), /invalid task run/);
			await runs.recoverAll();
			await runs.recoverAll();
			assert.deepEqual(['foreign', 'busy', 'invalid'].map((id) => contents(kernel, id)), untouched);
			assert.equal(sessions.require('selected').runs!.work!.status, 'interrupted');
			assert.equal(sessions.require('selected').inbox!.length, 1);
			owner.close();
			await runs.recover('busy');
			assert.equal(sessions.require('busy').runs!.work!.status, 'interrupted');
		} finally {
			owner.close();
			await kernel.dispose();
		}
	});

	test('a plain kernel never replays work, explicit concurrent resumes dispatch one selected task once', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		try {
			seed(kernel, 'selected', 'queued');
			seed(kernel, 'other', 'queued');
			const other = contents(kernel, 'other');
			let calls = 0;
			useFakeModel(kernel, {
				async chat() {
					calls += 1;
					const content = JSON.stringify({
						status: 'ok', summary: 'inspected', evidence: [{ kind: 'file', path: 'sample.txt' }],
						acceptance: [{ id: 'a1', met: true }],
					});
					return { message: { role: 'assistant', content } };
				},
			});
			await delay(20);
			assert.equal(calls, 0);
			assert.equal(sessions.require('selected').runs!.work!.status, 'queued');
			await Promise.all([runs.recover('selected'), runs.recover('selected')]);
			await waitFor('the selected task to finish', () => sessions.require('selected').runs!.work!.status === 'completed');
			await runs.recover('selected');
			assert.equal(calls, 1);
			assert.equal(contents(kernel, 'other'), other);
			assert.equal(sessions.require('selected').inbox!.length, 1);
		} finally {
			await kernel.dispose();
		}
	});

	test('replay finishes a pending settlement and preserves decisions already committed by the graph', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		try {
			seed(kernel, 'pending', 'settling');
			seed(kernel, 'committed', 'settling', (session, run) => {
				const node = session.taskGraph!.nodes[0]!;
				node.status = 'rejected';
				node.rejection = { code: 'worker_failed', reason: 'already decided', at: 2 };
				session.inbox = [notificationFor(node, run, 'rejected', 'already delivered')];
				session.inbox[0]!.readAt = 3;
			});
			await Promise.all([runs.recover('pending'), runs.recoverAll(), runs.recover('committed')]);
			for (const id of ['pending', 'committed']) {
				await runs.recover(id);
				const session = sessions.require(id);
				assert.equal(session.runs!.work!.status, 'failed');
				assert.equal(session.taskGraph!.nodes[0]!.status, 'rejected');
				assert.equal(session.inbox!.length, 1);
			}
			assert.equal(sessions.require('committed').taskGraph!.nodes[0]!.rejection!.reason, 'already decided');
			assert.equal(sessions.require('committed').inbox![0]!.readAt, 3);
		} finally {
			await kernel.dispose();
		}
	});

	test('a graph committed between recording a result and finishing reuses the existing evidence', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		try {
			seed(kernel, 'worker', 'settling', (session, run) => {
				workerResult(session);
				run.outcome = { ok: true, report: 'the stored report has been truncated', writes: [] };
			});
			seed(kernel, 'review', 'settling', (session, run) => {
				const node = workerResult(session);
				node.status = 'verifying';
				node.acceptance.push({ id: 'a2', description: 'reviewed', check: 'review' });
				node.verification = {
					summary: 'reviewed once', checks: [{ id: 'a2', met: true, by: 'reviewer', sessionId: 'child' }], at: 3,
				};
				run.kind = 'reviewer';
				run.criteria = ['a2'];
				run.outcome = { ok: true, report: 'already recorded', sessionId: 'child', writes: [] };
			});
			await runs.recoverAll();
			for (const id of ['worker', 'review']) {
				const session = sessions.require(id);
				assert.equal(session.taskGraph!.nodes[0]!.status, 'accepted');
				assert.equal(session.runs!.work!.status, 'completed');
				assert.equal(session.inbox!.length, 1);
			}
			assert.equal(sessions.require('review').taskGraph!.nodes[0]!.verification!.summary, 'reviewed once');
		} finally {
			await kernel.dispose();
		}
	});

	test('a crash between worker completion and verifier dispatch resumes only missing checks', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		try {
			seed(kernel, 'verify', 'running', (session, run) => {
				const node = workerResult(session);
				node.status = 'verifying';
				node.acceptance.push({ id: 'a2', description: 'reviewed', check: 'review' });
				run.status = 'completed';
			});
			let calls = 0;
			useFakeModel(kernel, { async chat() {
				calls += 1;
				const content = JSON.stringify({
					verdict: 'pass', summary: 'reviewed', evidence: [{ kind: 'file', path: 'sample.txt' }],
					acceptance: [{ id: 'a2', met: true }],
				});
				return { message: { role: 'assistant', content } };
			} });
			await Promise.all([runs.recover('verify'), runs.recoverAll()]);
			await waitFor('only the missing review to finish', () => sessions.require('verify').taskGraph!.nodes[0]!.status === 'accepted');
			assert.equal(calls, 1);
			assert.deepEqual(Object.values(sessions.require('verify').runs!).map((run) => run.kind).sort(), ['reviewer', 'worker']);
		} finally {
			await kernel.dispose();
		}
	});

	test('only the explicitly resumed inbox wakes, and a repeated resume does not redeliver', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: true }, notificationDelayMs: 10 });
		const { sessions, runs } = kernel.ctx;
		try {
			for (const id of ['selected', 'other']) {
				seed(kernel, id, 'running', (session, run) => {
					const node = session.taskGraph!.nodes[0]!;
					node.status = 'accepted';
					run.status = 'completed';
					session.inbox = [notificationFor(node, run, 'accepted', 'ready')];
				});
			}
			const other = contents(kernel, 'other');
			let calls = 0;
			useFakeModel(kernel, { async chat() {
				calls += 1;
				return { message: { role: 'assistant', content: 'Received.' } };
			} });
			await Promise.all([runs.recover('selected'), runs.recover('selected')]);
			await waitFor('the resumed notice to be consumed', () => Boolean(sessions.require('selected').inbox![0]!.readAt));
			await runs.recover('selected');
			await delay(40);
			assert.equal(calls, 1);
			assert.equal(contents(kernel, 'other'), other);
		} finally {
			await kernel.dispose();
		}
	});

	test('equal run IDs in different roots cancel independently and a waiting task rechecks trust', async () => {
		const kernel = await createTestKernel({ config: { subagentConcurrency: 2, backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		try {
			const signals: AbortSignal[] = [];
			useFakeModel(kernel, { async chat(request) {
				signals.push(request.signal);
				await new Promise<void>((resolve) => request.signal.addEventListener('abort', () => resolve(), { once: true }));
				return { finish: 'aborted' };
			} });
			for (const id of ['first', 'second', 'waiting']) {
				seed(kernel, id, 'queued');
				await runs.recover(id);
				if (id !== 'waiting') {
					await waitFor(`worker for ${id}`, () => signals.length === (id === 'first' ? 1 : 2));
				}
			}
			kernel.host.trusted = () => false;
			await runs.stop('first');
			await waitFor('the first worker to stop', () => signals[0]!.aborted);
			assert.ok(!signals[1]!.aborted);
			assert.equal(signals.length, 2);
			assert.equal(sessions.require('waiting').runs!.work!.status, 'queued');
			kernel.host.trusted = () => true;
			await runs.recover('waiting');
			await waitFor('the deferred worker to start after trust is restored', () => signals.length === 3);
			await runs.stop('second');
			await runs.stop('waiting');
		} finally {
			await kernel.dispose();
		}
	});

	test('deleting a recovered task aborts its worker and cannot recreate its session on late settlement', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false } });
		const { sessions, runs } = kernel.ctx;
		try {
			seed(kernel, 'selected', 'queued');
			let signal: AbortSignal | undefined;
			useFakeModel(kernel, { async chat(request) {
				signal = request.signal;
				await new Promise<void>((resolve) => request.signal.addEventListener('abort', () => resolve(), { once: true }));
				return { finish: 'aborted' };
			} });
			await runs.recover('selected');
			await waitFor('the worker to start', () => Boolean(signal));
			const waiting = runs.wait('selected', ['inspect'], { timeoutMs: 0 });
			sessions.remove('selected');
			await waiting;
			await waitFor('the worker to be cancelled', () => Boolean(signal?.aborted));
			assert.equal(sessions.get('selected'), undefined);
			assert.deepEqual(new SessionStore(kernel.host.storage.sessions).list(), []);
		} finally {
			await kernel.dispose();
		}
	});
});
