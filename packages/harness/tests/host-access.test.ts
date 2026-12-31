// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHarness, type HostAccess } from '../src';
import { constrainPolicy } from '../src/contracts/access';
import { guardPath } from '../src/lib/sandbox';
import { meetSandboxMode } from '../src/lib/subagent';
import { fakeHost, useFakeModel, waitFor } from '../src/testing';

const limits: HostAccess = {
	capabilities: ['ro'], network: false, denyReadPaths: ['.env'],
	hooks: false, mcp: false, projectPlugins: false, allows: () => true,
};

test('a host ceiling bounds settings, turn overrides and a read-only task before dispatch', async t => {
	const root = mkdtempSync(join(tmpdir(), 'comonad-limits-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const ws = join(root, 'work');
	mkdirSync(join(ws, '.comonad'), { recursive: true });
	writeFileSync(join(ws, '.comonad', 'cordis.yml'), '- id: tools-fs\n  disabled: true\n');
	writeFileSync(join(ws, '.comonad', 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [] }] }));
	const host = Object.assign(fakeHost(root, {
		mode: 'aw', approval: 'universal_accept', sandboxMode: 'no-sandbox', network: true,
		model: 'test:fake', permissions: { allow: ['write_file', 'run_shell'] },
		providers: { test: { provider: 'custom', base: 'http://127.0.0.1:1', model: 'fake', protocol: 'openai-chat' } },
		mcpServers: { no: { command: 'never-run' } },
	}, ws), { access: limits, scratchRoot: join(root, 'tmp') });
	const harness = await createHarness({ host });
	t.after(() => harness.dispose());
	const { ctx } = harness;
	assert.deepEqual(ctx.hooks.load(), {});
	assert.deepEqual(ctx.mcp.status(), []);
	assert.ok(ctx.tools.isEnabled('read_file'));
	assert.ok(!ctx.tools.isEnabled('run_shell'));
	assert.ok(!ctx.tools.isEnabled('write_file'));
	const session = harness.createSession();
	assert.equal((await harness.openSession(session.id)).id, session.id);
	let calls = 0;
	useFakeModel(harness, {
		async chat({ tools }) {
			assert.ok(!tools.some(tool => tool.name === 'write_file'));
			if (calls++ === 0) {
				const call = { id: 'write', name: 'write_file', arguments: '{"path":"denied","content":"oops"}' };
				return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call] };
			}
			return { message: { role: 'assistant', content: 'finished' } };
		},
	});
	const result = await harness.runTurn({
		sessionId: session.id, text: 'test',
		policy: { workMode: 'aw', network: true, workingDirectory: root, sandboxMode: 'no-sandbox', capabilities: ['rw', 'ro', 'shell_rw'] },
	});
	assert.equal(result.denied, true, result.text);
	assert.deepEqual(session.policy.capabilities, ['ro']);
	assert.equal(session.policy.sandboxMode, 'workspace-read');
	assert.equal(session.policy.workingDirectory, ws);
	assert.equal(session.policy.network, false);
	assert.ok(!existsSync(join(ws, 'denied')) && !existsSync(join(root, 'denied')));
	const wider = { ...host, access: { ...limits, capabilities: ['ro', 'rw'] as const } };
	const writable = constrainPolicy(wider, { ...session.policy, capabilities: ['ro', 'rw'], sandboxMode: 'no-sandbox' });
	assert.equal(writable.sandboxMode, 'workspace-only');
	assert.equal(meetSandboxMode('workspace-only', 'read-only'), 'workspace-read');
	assert.equal(meetSandboxMode('workspace-only', 'workspace-write'), 'workspace-only');
	for (const access of ['read', 'write'] as const) {
		await assert.rejects(guardPath(ws, '../escape', { ...writable, access }), /workspace/);
	}
	assert.deepEqual(constrainPolicy({ ...wider, trusted: () => false }, writable).capabilities, ['ro']);
});

test('disposing waits for active turns to settle before releasing the store', async t => {
	const root = mkdtempSync(join(tmpdir(), 'comonad-dispose-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const host = fakeHost(root, {
		model: 'test:fake',
		providers: { test: { provider: 'custom', base: 'http://127.0.0.1:1', model: 'fake', protocol: 'openai-chat' } },
	}, root);
	const harness = await createHarness({ host });
	t.after(() => harness.dispose());
	let entered = false;
	useFakeModel(harness, {
		async chat({ signal }) {
			entered = true;
			await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
			return { finish: 'aborted' };
		},
	});
	const session = harness.createSession();
	const turn = harness.runTurn({ sessionId: session.id, text: 'stop on shutdown' });
	await waitFor('calling the model', () => entered);
	await Promise.all([harness.dispose(), harness.dispose()]);
	assert.ok((await turn).stopped);
	const next = await createHarness({ host });
	t.after(() => next.dispose());
	const loaded = await next.openSession(session.id);
	assert.equal(loaded.transcript[0].content, 'stop on shutdown');
});

test('without an OS sandbox a capped host keeps read-only file policy and drops every shell capability', async t => {
	const root = mkdtempSync(join(tmpdir(), 'comonad-file-policy-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const host = Object.assign(fakeHost(root, {
		mode: 'aw', approval: 'universal_accept', sandboxMode: 'read-only', network: true,
		model: 'test:fake',
		providers: { test: { provider: 'custom', base: 'http://127.0.0.1:1', model: 'fake', protocol: 'openai-chat' } },
	}, root), {
		access: { ...limits, capabilities: ['ro', 'rw', 'shell_ro', 'shell_rw', 'shell_test'] as const },
	});
	host.sandboxValue = 'none';
	const app = await createHarness({ host });
	t.after(() => app.dispose());
	assert.equal(app.ctx.settings.get().sandboxMode, 'read-only');
	const session = app.createSession();
	let first = true;
	useFakeModel(app, {
		async chat() {
			if (first) {
				first = false;
				const call = { id: 'file', name: 'write_file', arguments: '{"path":"must-not-exist","content":"test"}' };
				return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call] };
			}
			return { message: { role: 'assistant', content: 'finished' } };
		},
	});
	const result = await app.runTurn({ sessionId: session.id, text: 'test' });
	assert.equal(result.denied, true, result.text);
	assert.equal(session.policy.sandboxMode, 'workspace-read');
	assert.deepEqual(session.policy.capabilities, ['ro', 'rw']);
	assert.ok(!existsSync(join(root, 'must-not-exist')));
});
