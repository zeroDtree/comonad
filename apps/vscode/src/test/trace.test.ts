// SPDX-License-Identifier: AGPL-3.0-only
import { type Message, objectSchema, type ToolCall, type ToolSpec } from '@comonad/harness';
import { createTestKernel, useFakeModel } from '@comonad/harness/testing';
import * as assert from 'node:assert';
import { auditText } from '../ui/slash';

const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: name, name, arguments: JSON.stringify(args) });

suite('Decision trace in a turn', () => {
	const answer =
		(calls: ToolCall[] | null) =>
		async (request: { messages: Message[] }): Promise<{ message: Message; toolCalls: ToolCall[] }> => {
			const hasTool = request.messages.some((message) => message.role === 'tool');
			if (!hasTool && calls) {
				return { message: { role: 'assistant', content: 'working', toolCalls: calls }, toolCalls: calls };
			}
			return { message: { role: 'assistant', content: 'done' }, toolCalls: [] };
		};

	const probe = (name = 'probe_read', capability: 'ro' | 'rw' = 'ro'): ToolSpec => ({
		name,
		description: '',
		parameters: objectSchema({}),
		capability,
		needsNetwork: false,
		needsWorkspace: false,
		execute: async () => 'ran',
	});

	test('an allowed call has capability, network, rules, approval and sandbox before dispatch', async () => {
		const kernel = await createTestKernel({ config: { approval: 'universal_accept', mode: 'aw' } });
		try {
			kernel.ctx.tools.register(probe());
			useFakeModel(kernel, { name: 'test', chat: answer([call('probe_read')]) });
			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'go', surface: 'test' });
			const event = kernel.ctx.decisions.recent(10).find((entry) => entry.tool_name === 'probe_read');
			assert.ok(event);
			assert.strictEqual(event.event, 'dispatch_started');
			const view = kernel.ctx.decisions.reconstruct(event.call_id);
			assert.ok(view);
			assert.deepStrictEqual(view.nodes.map((node) => node.layer), ['capability', 'network', 'rules', 'approval', 'sandbox']);
			assert.deepStrictEqual(view.nodes.map((node) => node.decision), ['allow', 'no_match', 'no_match', 'allow', 'allow']);
			const markdown = auditText(kernel.ctx, event.call_id);
			assert.match(markdown, /\| 1 \| capability \| allow \| ro \|/);
			assert.match(markdown, /dispatch_started/);
			assert.match(markdown, /Policy revision/);
		} finally {
			await kernel.dispose();
		}
	});
});
