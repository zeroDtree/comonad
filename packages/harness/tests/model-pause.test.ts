// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runGraph, type CompiledGraph } from '../src/lib/graph';
import { objectSchema } from '../src/lib/types';
import { ModelBridgePausedError } from '../src/services/model-bridge-rpc';
import { createTestKernel, useFakeModel } from '../src/testing';

test('a lost model response persists a resumable cursor without replaying earlier tools', async t => {
	const first = await createTestKernel();
	t.after(() => first.dispose());
	const { ctx, sessionId } = first;
	let sends = 0;
	let tools = 0;
	ctx.tools.register({
		name: 'count_once', description: 'count', capability: 'ro', needsWorkspace: false,
		parameters: objectSchema({}),
		async execute() {
			tools++;
			return 'counted once';
		},
	});
	useFakeModel(first, {
		async chat() {
			sends++;
			if (sends === 1) {
				const call = { id: 'one', name: 'count_once', arguments: '{}' };
				return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call] };
			}
			throw new ModelBridgePausedError('unknown', 'No reply', 'timeout');
		},
	});
	const paused = await ctx.agent.runTurn({ text: 'count once', sessionId });
	assert.equal(paused.paused, 'unknown', paused.text);
	assert.match(paused.text, /before resuming/);
	assert.equal(tools, 1);
	assert.equal(sends, 2);
	const next = await ctx.agent.runTurn({ sessionId, text: 'wait' });
	assert.equal(next.promptKept, false);
	assert.equal(sends, 2);
	const other = await createTestKernel();
	t.after(() => other.dispose());
	mkdirSync(other.host.storage.sessions, { recursive: true });
	copyFileSync(join(first.host.storage.sessions, sessionId + '.json'), join(other.host.storage.sessions, sessionId + '.json'));
	const session = other.ctx.sessions.require(sessionId);
	assert.ok(session.cursor);
	assert.deepEqual(other.ctx.agent.pausedTurn(session), { kind: 'model', outcome: 'unknown', message: paused.text });
	assert.equal(session.transcript.filter(m => m.role === 'tool').length, 1);
	useFakeModel(other, {
		async chat(request) {
			sends++;
			assert.ok(request.messages.some(m => m.role === 'tool' && m.content.includes('counted once')));
			return { message: { role: 'assistant', content: 'resumed' } };
		},
	});
	const result = await other.ctx.agent.resume(sessionId);
	assert.equal(result.text, 'resumed');
	assert.equal(sends, 3);
	assert.equal(session.cursor, null);
	assert.equal(other.ctx.agent.pausedTurn(session), undefined);
	assert.equal(session.transcript.filter(m => m.role === 'tool').length, 1);
	assert.match((await other.ctx.agent.resume(sessionId)).text, /no suspended turn/);
	assert.equal(sends, 3);
});

test('a request refused before dispatch has its own retry state, without the run internals', async t => {
	const kernel = await createTestKernel();
	t.after(() => kernel.dispose());
	const { ctx, sessionId } = kernel;
	useFakeModel(kernel, {
		async chat() {
			throw new ModelBridgePausedError('not-sent', 'Disconnected');
		},
	});
	const result = await ctx.agent.runTurn({ sessionId, text: 'wait for connection' });
	assert.deepEqual(ctx.agent.pausedTurn(ctx.sessions.require(sessionId)), {
		kind: 'model', outcome: 'not-sent', message: result.text,
	});
});

test('a paused routing decision skips the already committed node on explicit resume', async () => {
	let effects = 0;
	let routes = 0;
	const graph: CompiledGraph<number> = {
		id: 'soft', start: 'tool', maxSteps: 1,
		nodes: new Map([['tool', {
			async run(n) { effects++; return n + 1; },
			async exit() {
				if (++routes === 1) { throw new ModelBridgePausedError('not-sent', 'Disconnected'); }
				return 'end';
			},
		}]]),
	};
	const blocked = await runGraph(graph, 0, { suspendOnError: (_, phase) => phase });
	assert.equal(blocked.status, 'suspended');
	assert.equal(blocked.payload, 'exit');
	const finished = await runGraph(graph, blocked.state, {
		resume: { ...blocked, value: undefined, phase: 'exit' },
	});
	assert.equal(finished.status, 'done');
	assert.equal(finished.state, 1);
	assert.equal(effects, 1);
	assert.equal(routes, 2);
});
