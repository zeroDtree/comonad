// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { join } from 'node:path';
import { gateCalls, parseRule, type GateEnvironment } from '../src/lib/policy';
import type { SandboxKind } from '../src/lib/sandbox';
import { DEFAULT_SANDBOX_MODE } from '../src/lib/sandbox';
import type { Message, SessionPolicy, ToolCall, ToolSpec, TurnNote } from '../src/lib/types';
import { turnsOf } from '../src/lib/turns';
import { inWorkspace, SessionStore } from '../src/services/sessions';
import { DEFAULT_AUTO_COLLAPSE_PROCESS, DEFAULT_PROMPT_FOLD_LINES } from '../src/services/settings';
import { createTestKernel } from '../src/testing';

const readTool: ToolSpec = {
	name: 'read_file',
	description: '',
	parameters: { type: 'object', properties: {} },
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: true,
	execute: async () => '',
};

const writeTool: ToolSpec = { ...readTool, name: 'write_file', capability: 'rw' };

const shellTool: ToolSpec = { ...readTool, name: 'run_shell', capability: 'shell_rw' };

const readonlyShellTool: ToolSpec = { ...readTool, name: 'run_shell_readonly', capability: 'shell_ro' };

const testShellTool: ToolSpec = { ...readTool, name: 'run_shell_test', capability: 'shell_test' };

const unsandboxedTool: ToolSpec = { ...readTool, name: 'run_shell_unsandboxed', capability: 'shell_rw' };

const lookup = (name: string): ToolSpec | undefined =>
	[readTool, writeTool, shellTool, readonlyShellTool, testShellTool, unsandboxedTool].find((tool) => tool.name === name);

const gateEnv = (
	sandbox: SandboxKind = 'bwrap',
	created?: ReadonlySet<string>,
	deletionStaysInside?: (target: string) => boolean,
): GateEnvironment => ({ sandbox, created, deletionStaysInside });

const policy = (patch: Partial<SessionPolicy> = {}): SessionPolicy => ({
	workMode: 'sw',
	approval: 'manual',
	dangerousCommands: 'ask',
	approvalResponse: 'ask',
	network: false,
	sandboxMode: DEFAULT_SANDBOX_MODE,
	workingDirectory: '/tmp/workspace',
	commandTimeout: 60,
	commandTimeoutOverride: false,
	denyReadPaths: [],
	model: 'auto',
	...patch,
});

const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: '1', name, arguments: JSON.stringify(args) });

suite('Cordis kernel', () => {

	test('turns group a transcript into prompts with ordered steps', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'one', at: 1_000 },
			{ role: 'assistant', content: '', reasoning: 'hmm', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }], at: 2_000 },
			{ role: 'tool', content: 'file body', toolCallId: 'c1', at: 3_000 },
			{ role: 'assistant', content: 'done', at: 4_000 },
			{ role: 'user', content: 'two', at: 9_000 },
		];
		const turns = turnsOf(transcript);
		assert.strictEqual(turns.length, 2);
		assert.deepStrictEqual(turns.map((turn) => turn.prompt), ['one', 'two']);
		// A turn is one prompt plus every step the agent took for it, in order, whatever the number
		// of model round trips: thinking, the call, its result and the closing text.
		assert.deepStrictEqual(turns[0]!.steps.map((step) => step.kind), ['thought', 'tool', 'text']);
		assert.strictEqual(turns[0]!.steps[1]!.result, 'file body', 'the result is folded into the call it answers');
		assert.strictEqual(turns[0]!.steps[1]!.status, 'ok');
		assert.deepStrictEqual([turns[0]!.startedAt, turns[0]!.endedAt], [1_000, 4_000]);
		// `at` is the fork boundary: the end of the turn, never between a call and its result.
		assert.deepStrictEqual(turns.map((turn) => turn.at), [4, 5]);
		assert.deepStrictEqual(turns.map((turn) => turn.index), [0, 1]);
		// A turn that has not finished (suspended on approval) keeps its call unresolved.
		assert.strictEqual(turnsOf([{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'shell', arguments: '{}' }] }])[0]!.steps[0]!.status, 'running');
		assert.strictEqual(turnsOf([{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'shell', arguments: '{}' }] }, { role: 'tool', content: 'Error: nope', toolCallId: 'c9' }])[0]!.steps[0]!.status, 'error');
		assert.deepStrictEqual(turnsOf([]), []);
	});

	test('fold markers interleave where the fold happened', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'one' },
			{ role: 'assistant', content: 'a1' },
			{ role: 'user', content: 'two' },
			{ role: 'assistant', content: 'a2' },
			{ role: 'assistant', content: 'a3' },
		];
		const note = (anchor: number, at: number, version = 1): TurnNote => ({
			anchor,
			at,
			version,
			folded: 2,
			covers: 1,
			before: 900,
			after: 200,
			window: 1_000,
			summary: `summary ${anchor}`,
		});
		// A turn-start fold: directly under the prompt, before the first step.
		const opening = turnsOf(transcript, 0, [note(1, 10)]);
		assert.deepStrictEqual(opening[0]!.steps.map((step) => step.kind), ['note', 'text']);
		// A marker anchored where the next prompt begins still belongs to the turn it finished in.
		const boundary = turnsOf(transcript, 0, [note(2, 20)]);
		assert.deepStrictEqual(boundary[0]!.steps.map((step) => step.kind), ['text', 'note']);
		assert.deepStrictEqual(boundary[1]!.steps.map((step) => step.kind), ['text', 'text']);
		// A mid-turn fold sits between the messages it followed and the ones after it.
		const middle = turnsOf(transcript, 0, [note(4, 30)]);
		assert.deepStrictEqual(middle[1]!.steps.map((step) => step.kind), ['text', 'note', 'text']);
		// A fold at the end of a stopped turn closes the last turn; same-anchor markers keep fold order.
		const end = turnsOf(transcript, 0, [note(5, 60, 2), note(5, 40, 1), note(0, 1), note(6, 1)]);
		assert.deepStrictEqual(end[1]!.steps.map((step) => step.id), [undefined, undefined, 'compaction:1:5', 'compaction:2:5']);
		assert.strictEqual(end[1]!.steps[2]!.note?.summary, 'summary 5');
		assert.strictEqual(end[1]!.steps[2]!.at, 40);
		// A pending prompt published before it is committed keeps the marker with the previous turn.
		const pending = turnsOf([...transcript, { role: 'user', content: 'next' }], 0, [note(5, 70)]);
		assert.strictEqual(pending[pending.length - 2]!.steps.filter((step) => step.kind === 'note').length, 1);
		assert.strictEqual(pending[pending.length - 1]!.steps.length, 0);
		// The default keeps every existing caller byte-identical.
		assert.deepStrictEqual(turnsOf(transcript).map((turn) => turn.steps.map((step) => step.kind)), [['text'], ['text', 'text']]);
	});

	test('a step reports how long it took, when the transcript can tell', () => {
		const transcript: Message[] = [
			{ role: 'user', content: 'go', at: 500 },
			{ role: 'assistant', content: '', reasoning: 'weighing options', startedAt: 1_000, at: 4_000, toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] },
			{ role: 'tool', content: 'body', toolCallId: 'c1', at: 4_600 },
			{ role: 'assistant', content: 'done', startedAt: 5_000, at: 6_200 },
		];
		const steps = turnsOf(transcript)[0]!.steps;
		assert.deepStrictEqual(steps.map((step) => step.kind), ['thought', 'tool', 'text']);
		assert.strictEqual(steps[0]!.ms, 3_000, 'the round trip that produced the thinking');
		assert.strictEqual(steps[1]!.ms, 600, 'the call itself: result minus request');
		assert.strictEqual(steps[2]!.ms, 1_200, 'a plain answer times its own round trip');
		// One timer per round trip, so an answer that followed thinking does not repeat the number.
		const both = turnsOf([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'answer', reasoning: 'thought', startedAt: 0, at: 900 }])[0]!.steps;
		assert.deepStrictEqual(both.map((step) => [step.kind, step.ms]), [['thought', 900], ['text', undefined]]);
		// Never a fabricated duration: no timestamps, no badge. And none for a call still running.
		assert.deepStrictEqual(
			turnsOf([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'a' }])[0]!.steps.map((step) => step.ms),
			[undefined],
		);
		assert.strictEqual(turnsOf([{ role: 'user', content: 'x' }, { role: 'assistant', content: '', startedAt: 0, at: 10, toolCalls: [{ id: 'c9', name: 'shell', arguments: '{}' }] }])[0]!.steps[0]!.ms, undefined);
	});

	test('explicit title maintenance renumbers legacy forks and continues the series', async () => {
		const kernel = await createTestKernel();
		try {
			// Three chats from an older version, all forks of the same conversation.
			const store = new SessionStore(kernel.host.storage.sessions);
			const legacy = [
				['a', '你好'],
				['b', '你好 (fork)'],
				['c', '你好 (fork) (fork)'],
			] as const;
			for (const [id, title] of legacy) {
				const session = store.build(kernel.ctx.agent.policyFor(), id);
				session.title = title;
				session.createdAt = id.charCodeAt(0);
				session.transcript.push({ role: 'user', content: 'hi' });
				store.save(session);
			}
			const renamed = store.tidyForkTitles();
			assert.strictEqual(renamed, 2, 'only the legacy forks are rewritten');
			assert.deepStrictEqual(
				store.list().map((session) => session.title).sort(),
				['你好', '你好 (fork 1)', '你好 (fork 2)'],
			);
			// Forks made from here on continue the same series.
			assert.strictEqual(kernel.ctx.sessions.fork('a').title, '你好 (fork 3)');
			// A title with no fork marker is left alone.
			const plain = store.build(kernel.ctx.agent.policyFor(), 'd');
			plain.title = 'README';
			plain.transcript.push({ role: 'user', content: 'hi' });
			store.save(plain);
			assert.strictEqual(store.tidyForkTitles(), 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('unused chats stay out of the history and stored junk is pruned', async () => {
		const kernel = await createTestKernel();
		try {
			const store = new SessionStore(kernel.host.storage.sessions);
			store.save(store.build(kernel.ctx.agent.policyFor(), 'junk'));
			assert.strictEqual(kernel.ctx.sessions.list().length, 0, 'an unused chat on disk is pruned');

			const draft = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'draft');
			kernel.ctx.sessions.save(draft);
			assert.strictEqual(kernel.ctx.sessions.list().length, 0, 'creating a chat does not persist it');
			assert.strictEqual(kernel.ctx.sessions.active()?.id, 'draft', 'the unused chat is still the active one');

			draft.transcript.push({ role: 'user', content: 'hi' });
			kernel.ctx.sessions.save(draft);
			assert.deepStrictEqual(
				kernel.ctx.sessions.list().map((session) => session.id),
				['draft'],
				'the first message turns the chat into history',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('chats can be searched by title and message text', async () => {
		const kernel = await createTestKernel();
		try {
			const paper = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'paper');
			paper.title = 'ICML paper';
			paper.transcript.push({ role: 'user', content: 'we settled the NMA scheduler' });
			kernel.ctx.sessions.save(paper);
			await new Promise((resolve) => setTimeout(resolve, 5));
			const notes = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'notes');
			notes.title = 'scheduler notes';
			notes.transcript.push({ role: 'user', content: 'unrelated text' });
			kernel.ctx.sessions.save(notes);

			assert.deepStrictEqual(kernel.ctx.sessions.search('icml').map((hit) => hit.id), ['paper']);
			assert.deepStrictEqual(kernel.ctx.sessions.search('scheduler').map((hit) => hit.id), ['notes', 'paper']);
			assert.match(String(kernel.ctx.sessions.search('nma')[0]?.snippet), /NMA scheduler/);
			assert.deepStrictEqual(kernel.ctx.sessions.search('   '), []);
		} finally {
			await kernel.dispose();
		}
	});

	test('the plan directory setting reaches the session policy', async () => {
		const kernel = await createTestKernel({ config: { planDirectory: 'notes/plans' } });
		try {
			assert.strictEqual(kernel.ctx.settings.get().planDirectory, 'notes/plans');
			assert.strictEqual(kernel.ctx.agent.policyFor().planDirectory, 'notes/plans');
			await kernel.ctx.settings.update('planDirectory', '');
			assert.strictEqual(kernel.ctx.agent.policyFor().planDirectory, '');
		} finally {
			await kernel.dispose();
		}
	});

	test('the question notification defaults on and can be turned off', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.settings.get().questionNotification, true);
			await kernel.ctx.settings.update('questionNotification', false);
			assert.strictEqual(kernel.ctx.settings.get().questionNotification, false);
		} finally {
			await kernel.dispose();
		}
	});

	test('the process auto-collapse defaults off and only believes booleans', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.settings.get().autoCollapseProcess, DEFAULT_AUTO_COLLAPSE_PROCESS);
			await kernel.ctx.settings.update('autoCollapseProcess', true);
			assert.strictEqual(kernel.ctx.settings.get().autoCollapseProcess, true);
			await kernel.ctx.settings.update('autoCollapseProcess', 'nonsense');
			assert.strictEqual(kernel.ctx.settings.get().autoCollapseProcess, false);
		} finally {
			await kernel.dispose();
		}
	});

	test('the folded prompt height defaults to ten lines and reads back clamped', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.settings.get().promptFoldLines, DEFAULT_PROMPT_FOLD_LINES);
			await kernel.ctx.settings.update('promptFoldLines', 6);
			assert.strictEqual(kernel.ctx.settings.get().promptFoldLines, 6);
			// A hand-edited file is untrusted input: the reader clamps what it finds.
			await kernel.ctx.settings.update('promptFoldLines', 999);
			assert.strictEqual(kernel.ctx.settings.get().promptFoldLines, 40);
			await kernel.ctx.settings.update('promptFoldLines', 'nonsense');
			assert.strictEqual(kernel.ctx.settings.get().promptFoldLines, DEFAULT_PROMPT_FOLD_LINES);
		} finally {
			await kernel.dispose();
		}
	});

	test('the .comonad review exclusion defaults on and can be turned off', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.settings.get().excludeComonadFromReview, true);
			await kernel.ctx.settings.update('excludeComonadFromReview', false);
			assert.strictEqual(kernel.ctx.settings.get().excludeComonadFromReview, false);
		} finally {
			await kernel.dispose();
		}
	});

	test('the reference ignore switches default on and round-trip', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.settings.get().excludeGitignoredFromReferences, true);
			assert.strictEqual(kernel.ctx.settings.get().excludeComonadFromReferences, true);
			await kernel.ctx.settings.updateMany(
				{ excludeGitignoredFromReferences: false, excludeComonadFromReferences: false },
				'workspace',
			);
			assert.strictEqual(kernel.ctx.settings.get().excludeGitignoredFromReferences, false);
			assert.strictEqual(kernel.ctx.settings.get().excludeComonadFromReferences, false);
		} finally {
			await kernel.dispose();
		}
	});

	test('the command timeout override reaches the session policy', async () => {
		const kernel = await createTestKernel({ config: { commandTimeout: 90, commandTimeoutOverride: true } });
		try {
			assert.strictEqual(kernel.ctx.settings.get().commandTimeoutOverride, true);
			assert.strictEqual(kernel.ctx.agent.policyFor().commandTimeoutOverride, true);
			assert.strictEqual(kernel.ctx.agent.policyFor().commandTimeout, 90);
			await kernel.ctx.settings.update('commandTimeoutOverride', false);
			assert.strictEqual(kernel.ctx.agent.policyFor().commandTimeoutOverride, false, 'the next turn sees the change');
		} finally {
			await kernel.dispose();
		}
	});

	test('the rule lists the Agent tab edits are the ones the gate uses', async () => {
		const kernel = await createTestKernel();
		try {
			// What the panel writes: three string lists, validated with `parseRule`.
			assert.strictEqual(parseRule('run_shell(npm run test:*)')?.pattern, 'npm run test:*');
			assert.strictEqual(parseRule('run shell'), null, 'the panel rejects a line that is not a rule');
			await kernel.ctx.settings.update('permissions', {
				allow: ['run_shell(npm run test:*)'],
				ask: ['run_shell(git push:*)'],
				deny: ['read_file(./.env)'],
			});
			const rules = kernel.ctx.settings.rules();
			assert.deepStrictEqual(rules.allow.map((rule) => rule.tool), ['run_shell']);
			assert.deepStrictEqual(rules.ask.map((rule) => rule.pattern), ['git push:*']);
			assert.deepStrictEqual(rules.deny.map((rule) => rule.pattern), ['./.env']);
			// And they gate a call: the deny rule wins even under an accept-all policy.
			const accepted = policy({ approval: 'universal_accept', workMode: 'aw', network: true });
			assert.strictEqual(gateCalls([call('read_file', { path: './.env' })], lookup, accepted, rules, gateEnv()).decision, 'reject');
			assert.strictEqual(gateCalls([call('run_shell', { command: 'npm run test:unit' })], lookup, accepted, rules, gateEnv()).decision, 'allow');
		} finally {
			await kernel.dispose();
		}
	});

	test('generation settings are stored per chat and start from the settings', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.settings.update('contextForm', 'raw');
			await kernel.ctx.settings.update('reasoningEffort', 'low');
			await kernel.ctx.settings.update('contextWindow', 65_536);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'ctx');
			assert.strictEqual(session.contextForm, 'raw');
			assert.strictEqual(session.reasoningEffort, 'low');
			assert.strictEqual(session.contextWindow, 65_536);
			session.contextForm = 'token';
			session.reasoningEffort = 'high';
			session.contextWindow = 0;
			session.transcript.push({ role: 'user', content: 'hi' });
			kernel.ctx.sessions.save(session);
			const saved = kernel.ctx.sessions.get('ctx');
			assert.strictEqual(saved?.contextForm, 'token');
			assert.strictEqual(saved?.reasoningEffort, 'high');
			assert.strictEqual(saved?.contextWindow, 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('session scope overrides settings for one chat without touching settings files', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.host.workspaceValues.model = 'workspace-model';
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'session-scope');
			const writes = kernel.host.writes.length;
			kernel.ctx.sessions.updateSettings(session, {
				model: 'session-model',
				mode: 'aw',
				workingDirectory: '/tmp/session-project',
				budget: { turns: 3, tools: 0, tokens: 0, milliseconds: 0 },
				permissions: { allow: ['read_file'], ask: [], deny: [] },
				contextForm: 'raw',
				reasoningEffort: 'high',
				contextWindow: 12_345,
			});
			assert.strictEqual(kernel.ctx.settings.get().model, 'workspace-model', 'the file layers are untouched');
			assert.strictEqual(kernel.ctx.settings.get(session).model, 'session-model', 'the chat sees its own model');
			assert.strictEqual(kernel.ctx.settings.get(session).workingDirectory, '/tmp/session-project');
			assert.strictEqual(kernel.ctx.settings.get(session).contextForm, 'raw');
			assert.strictEqual(kernel.ctx.settings.get(session).reasoningEffort, 'high');
			assert.strictEqual(kernel.ctx.settings.get(session).contextWindow, 12_345);
			assert.strictEqual(kernel.ctx.agent.policyFor(session).workMode, 'aw', 'policyFor reads the chat policy');
			assert.strictEqual(kernel.ctx.agent.policyFor(session).rules?.allow[0]?.tool, 'read_file');
			assert.strictEqual(kernel.host.writes.length, writes, 'a Session write never reaches a settings file');
			session.transcript.push({ role: 'user', content: 'hi' });
			kernel.ctx.sessions.save(session);
			const saved = kernel.ctx.sessions.get('session-scope');
			assert.strictEqual(saved?.settings?.model, 'session-model', 'Session settings persist with the chat');
			assert.strictEqual(saved?.policy?.model, 'session-model', 'the policy mirror is saved too');
			const fork = kernel.ctx.sessions.fork('session-scope');
			assert.strictEqual(kernel.ctx.settings.get(fork).model, 'session-model', 'a fork inherits the Session layer');
			const other = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'other');
			assert.strictEqual(kernel.ctx.settings.get(other).model, 'workspace-model', 'another chat stays on the workspace value');
			kernel.ctx.sessions.resetSettings(session);
			assert.strictEqual(kernel.ctx.settings.get(session).model, 'workspace-model', 'reset returns to inheritance');
		} finally {
			await kernel.dispose();
		}
	});

	test('session documents stay warm across reads and a save normalizes the reload', async () => {
		const kernel = await createTestKernel();
		try {
			const created = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'cached-session');
			created.transcript.push({ role: 'user', content: 'hello' });
			kernel.ctx.sessions.save(created);
			const listed = kernel.ctx.sessions.list();
			const first = kernel.ctx.sessions.get('cached-session');
			const second = kernel.ctx.sessions.get('cached-session');
			assert.ok(first);
			assert.strictEqual(second, first, 'a warm get returns the loaded document');
			assert.strictEqual(listed.find((item) => item.id === 'cached-session'), first, 'the history shares the cached document');
			first.title = 'Renamed cached chat';
			kernel.ctx.sessions.save(first);
			const reloaded = kernel.ctx.sessions.get('cached-session');
			assert.ok(reloaded);
			assert.strictEqual(reloaded, first, 'a save keeps the live document warm');
			assert.strictEqual(reloaded.title, 'Renamed cached chat');
		} finally {
			await kernel.dispose();
		}
	});

	test('a chat remembers the workspace its history is scoped to', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'scoped');
			assert.strictEqual(session.workspace, kernel.host.workspace());
			assert.ok(inWorkspace(session, kernel.host.workspace()));
			assert.ok(!inWorkspace(session, join(kernel.root, 'other')), 'another folder is another history');
			// Chats written before the field fall back to the directory they ran in, subfolders included.
			const legacy = { ...session, workspace: undefined };
			assert.ok(inWorkspace(legacy, kernel.host.workspace()));
			const nested = { ...legacy, policy: { ...legacy.policy, workingDirectory: join(kernel.host.workspace(), 'sub') } };
			assert.ok(inWorkspace(nested, kernel.host.workspace()));
			assert.ok(!inWorkspace(nested, join(kernel.root, 'other')));
		} finally {
			await kernel.dispose();
		}
	});
});
