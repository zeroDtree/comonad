// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTestKernel, useFakeModel, waitFor } from '../src/testing';

test('bad IDs never start, mutate, preview or stop a different conversation', async (t) => {
	const kernel = await createTestKernel();
	t.after(() => kernel.dispose());
	const { sessions, agent } = kernel.ctx;
	const a = sessions.create(agent.policyFor());
	const b = sessions.create(agent.policyFor());
	let calls = 0;
	useFakeModel(kernel, {
		async chat({ signal }) {
			calls++;
			await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
			return { finish: 'aborted' };
		},
	});
	const running = agent.runTurn({ sessionId: a.id, text: 'this belongs to A' });
	await waitFor('first turn', () => calls === 1);
	try {
		for (const sessionId of ['absent', '', '../other']) {
			const invalid = /unknown session|invalid session id/;
			await assert.rejects(agent.runTurn({ sessionId, text: 'x' }), invalid);
			await assert.rejects(agent.runTurn({ sessionId, text: '', trigger: 'regenerate' }), invalid);
			await assert.rejects(agent.resume(sessionId), invalid);
			await assert.rejects(agent.compact(sessionId), invalid);
			await assert.rejects(agent.promptPreview(sessionId), invalid);
			assert.throws(() => agent.contextReport(sessionId), invalid);
			assert.throws(() => agent.stop(sessionId), invalid);
			assert.throws(() => sessions.fork(sessionId), invalid);
		}
		assert.equal(agent.stop(b.id), false);
		assert.ok(agent.isRunning(a.id));
		assert.equal(calls, 1);
		assert.equal(sessions.active()?.id, b.id);
		assert.deepEqual(b.transcript, []);
	} finally {
		agent.stop(a.id);
		assert.ok((await running).stopped);
	}
});

test('inspecting an invalid summary uses canonical messages without repairing the file', async (t) => {
	const kernel = await createTestKernel();
	t.after(() => kernel.dispose());
	const { sessions, agent } = kernel.ctx;
	const session = sessions.create(agent.policyFor());
	session.transcript = [{ role: 'user', content: 'canonical text' }];
	session.modelContext = { summary: 'discarded', hash: 'outdated', at: 1, covers: 1, version: 1 };
	sessions.save(session);
	const path = join(kernel.host.storage.sessions, session.id + '.json');
	const before = readFileSync(path);
	const stamp = statSync(path).ino;
	const { messages } = await agent.promptPreview(session.id);
	assert.ok(messages.some(message => message.content === 'canonical text'));
	assert.doesNotMatch(agent.contextReport(session.id), /discarded/);
	assert.equal(session.modelContext?.summary, 'discarded');
	assert.equal(statSync(path).ino, stamp);
	assert.deepEqual(readFileSync(path), before);
	assert.equal(sessions.verifyModelContext(session), false);
	assert.equal(session.modelContext, undefined);
});
