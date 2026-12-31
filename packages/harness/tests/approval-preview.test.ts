// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { approvalRulePreview } from '../src/lib/policy';
import { objectSchema, type ApprovalRequest, type ToolSpec } from '../src/lib/types';
import { createTestKernel, useFakeModel, waitFor } from '../src/testing';

const probe: ToolSpec = {
	name: 'inspect_probe',
	description: 'A test-only reader',
	parameters: objectSchema({}),
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: false,
	execute: async () => 'read',
};
const config = { approval: 'manual', mode: 'aw', permissions: { allow: ['other'], ask: ['ask'], deny: ['deny'] } };
const calls = [
	{ id: 'one', name: probe.name, arguments: '{}' },
	{ id: 'two', name: 'other_probe', arguments: '{}' },
];

async function fixture() {
	const kernel = await createTestKernel({ config });
	kernel.ctx.tools.register(probe);
	kernel.ctx.tools.register({ ...probe, name: 'other_probe' });
	useFakeModel(kernel, {
		async chat(request) {
			if (request.messages.some(message => message.role === 'tool')) {
				return { message: { role: 'assistant', content: 'done' } };
			}
			return { message: { role: 'assistant', content: 'working', toolCalls: calls }, toolCalls: calls };
		},
	});
	return kernel;
}

test('wildcards preview matching call numbers using the policy matcher', () => {
	const shell: ToolSpec = { ...probe, name: 'run_shell', capability: 'shell_rw' };
	const batch = ['npm test', 'npm install', 'npm test --workspace first'].map((command, i) => ({
		id: String(i), name: shell.name, arguments: JSON.stringify({ command }),
	}));
	assert.deepEqual(approvalRulePreview(batch, shell), { rule: 'run_shell(npm test:*)', callNumbers: [1, 3] });
	assert.equal(approvalRulePreview([], shell), undefined);
	assert.equal(approvalRulePreview([{ id: 'bad', name: probe.name, arguments: 'null' }], probe), undefined);
	assert.equal(approvalRulePreview([{ id: 'bad', name: probe.name, arguments: '{' }], probe), undefined);
});

for (const decision of ['allow', 'deny', 'always'] as const) {
	test(`a batch decision of ${decision} saves only the promised chat rule`, async t => {
		const kernel = await fixture();
		t.after(() => kernel.dispose());
		const { ctx, sessionId } = kernel;
		const seen: ApprovalRequest[] = [];
		ctx.on('approval/request', request => {
			seen.push(request);
			return decision;
		});
		await ctx.agent.runTurn({ sessionId, text: 'check', surface: 'test' });
		assert.equal(seen.length, 1);
		assert.deepEqual(seen[0]?.remember, { rule: probe.name, callNumbers: [1] });
		const session = ctx.sessions.require(sessionId);
		const expected = decision === 'always' ? ['other', probe.name] : ['other'];
		assert.deepEqual(ctx.settings.get(session).permissions, { ...config.permissions, allow: expected });
		assert.deepEqual(ctx.settings.get().permissions, config.permissions);
		assert.equal(ctx.agent.pausedTurn(session), undefined);
	});
}

test('a cancelled decision grants nothing and an interrupted approval offers no promise to save', async t => {
	const first = await fixture();
	t.after(() => first.dispose());
	const { ctx, sessionId } = first;
	let asked = false;
	ctx.on('approval/request', () => {
		asked = true;
		return new Promise(() => undefined);
	});
	const turn = ctx.agent.runTurn({ sessionId, text: 'check', surface: 'test' });
	await waitFor('the batch approval', () => asked);
	const session = ctx.sessions.require(sessionId);
	assert.deepEqual(ctx.agent.pausedTurn(session), { kind: 'approval' });
	const other = await fixture();
	t.after(() => other.dispose());
	mkdirSync(other.host.storage.sessions, { recursive: true });
	copyFileSync(join(first.host.storage.sessions, sessionId + '.json'), join(other.host.storage.sessions, sessionId + '.json'));
	assert.equal(ctx.agent.stop(sessionId), true);
	assert.equal((await turn).stopped, true);
	assert.deepEqual(ctx.settings.get(session).permissions, config.permissions);
	const resumed: ApprovalRequest[] = [];
	other.ctx.on('approval/request', request => {
		resumed.push(request);
		return 'deny';
	});
	await other.ctx.agent.resume(sessionId, { surface: 'test' });
	assert.equal(resumed.length, 1);
	assert.equal(resumed[0]?.remember, undefined);
	assert.deepEqual(other.ctx.settings.get(other.ctx.sessions.require(sessionId)).permissions, config.permissions);
});
