// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { issueAuthorization } from '../src/lib/authorization';
import { parsePlanResult, planPathForRecorded, planTargetFor } from '../src/lib/plan-files';
import { gateCalls, type GateEnvironment } from '../src/lib/policy';
import type { SandboxKind } from '../src/lib/sandbox';
import { DEFAULT_SANDBOX_MODE } from '../src/lib/sandbox';
import type { Message, SessionPolicy, ToolCall, WorkMode } from '../src/lib/types';
import { turnsOf } from '../src/lib/turns';
import { fsTools } from '../src/tools/fs';
import { planTools } from '../src/tools/plan';
import { markForRestore, type Mark } from '../src/services/sessions';
import { createTestKernel, useFakeModel } from '../src/testing';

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

/** Run a read-capability tool without a whole turn. */
function directToolContext(kernel: Awaited<ReturnType<typeof createTestKernel>>, callIds: readonly string[] = []) {
	const signal = new AbortController().signal;
	const sessionId = 'images';
	const batch = 0;
	return {
		sessionId,
		batch,
		authorization: issueAuthorization({ sessionId, batch, callIds }),
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		resolveReference: (path: string, options?: { range?: { start: number; end: number; unit: 'line' | 'page' } }) =>
			kernel.ctx.references.resolvePath(
				path,
				{
					workingDirectory: kernel.host.workspace(),
					sandboxMode: kernel.ctx.agent.policyFor().sandboxMode,
					denyReadPaths: kernel.ctx.agent.policyFor().denyReadPaths,
				},
				signal,
				options,
			),
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: {
			start: async () => ({ id: 't', command: '', cwd: '', startedAt: 0, output: '', exitCode: null }),
			read: () => '',
			stop: () => false,
			list: () => [],
		},
	};
}

suite('Plan tools', () => {
	test('the plan readers are ro_plan and both writers stay rw_plan', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(planTools);
			assert.strictEqual(kernel.ctx.tools.get('list_plans')?.capability, 'ro_plan');
			assert.strictEqual(kernel.ctx.tools.get('read_plan')?.capability, 'ro_plan');
			assert.strictEqual(kernel.ctx.tools.get('write_plan')?.capability, 'rw_plan');
			assert.strictEqual(kernel.ctx.tools.get('write_plan')?.trackedWrite, true);
			assert.strictEqual(kernel.ctx.tools.get('edit_plan')?.capability, 'rw_plan');
			assert.strictEqual(kernel.ctx.tools.get('edit_plan')?.trackedWrite, true);
		} finally {
			await kernel.dispose();
		}
	});

	test('every plan tool is offered only in plan mode', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(planTools);
			const names = (mode: WorkMode) => kernel.ctx.tools.visible(policy({ workMode: mode })).map((tool) => tool.name);
			const planToolNames = ['list_plans', 'read_plan', 'write_plan', 'edit_plan'];
			for (const name of planToolNames) {
				assert.ok(names('plan').includes(name), `${name} is offered in plan mode`);
			}
			for (const mode of ['ro', 'sw', 'aw', 'chat'] as WorkMode[]) {
				for (const name of planToolNames) {
					assert.ok(!names(mode).includes(name), `${name} is not offered in ${mode}`);
				}
			}
		} finally {
			await kernel.dispose();
		}
	});

	test('plan readers survive a write-refusing sandbox while both writers are refused', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(planTools);
			for (const sandboxMode of ['read-only', 'workspace-read'] as const) {
				const names = kernel.ctx.tools.visible(policy({ workMode: 'plan', sandboxMode })).map((tool) => tool.name);
				assert.ok(names.includes('list_plans'), `list_plans survives ${sandboxMode}`);
				assert.ok(names.includes('read_plan'), `read_plan survives ${sandboxMode}`);
				assert.ok(!names.includes('write_plan'), `write_plan is refused under ${sandboxMode}`);
				assert.ok(!names.includes('edit_plan'), `edit_plan is refused under ${sandboxMode}`);
			}
			const lookupPlan = (name: string) => kernel.ctx.tools.get(name);
			for (const write of [
				call('write_plan', { name: 'plan.md', content: 'x' }),
				call('edit_plan', { name: 'plan.md', edits: [{ old: 'x', new: 'y' }] }),
			]) {
				const rejected = gateCalls(
					[write],
					lookupPlan,
					policy({ workMode: 'plan', sandboxMode: 'read-only' }),
					{ allow: [], ask: [], deny: [] },
					gateEnv(),
				);
				assert.strictEqual(rejected.decision, 'reject');
				assert.match(rejected.reason, /refuses every write/);
			}
		} finally {
			await kernel.dispose();
		}
	});

	test('the blacklist runs plan reads and rejects the plan writes', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(planTools);
			const lookupPlan = (name: string) => kernel.ctx.tools.get(name);
			const empty = { allow: [], ask: [], deny: [] };
			const decide = (name: string, args: Record<string, unknown>, approval: 'blacklist_reject' | 'whitelist_accept') =>
				gateCalls([call(name, args)], lookupPlan, policy({ workMode: 'plan', approval }), empty, gateEnv()).decision;
			const edit = { name: 'plan.md', edits: [{ old: 'x', new: 'y' }] };
			assert.strictEqual(decide('list_plans', {}, 'blacklist_reject'), 'allow');
			assert.strictEqual(decide('read_plan', { name: 'plan.md' }, 'blacklist_reject'), 'allow');
			assert.strictEqual(decide('write_plan', { name: 'plan.md', content: 'x' }, 'blacklist_reject'), 'reject');
			assert.strictEqual(decide('edit_plan', edit, 'blacklist_reject'), 'reject');
			assert.strictEqual(decide('list_plans', {}, 'whitelist_accept'), 'allow');
			assert.strictEqual(decide('read_plan', { name: 'plan.md' }, 'whitelist_accept'), 'allow');
			assert.strictEqual(decide('write_plan', { name: 'plan.md', content: 'x' }, 'whitelist_accept'), 'allow');
			assert.strictEqual(decide('edit_plan', edit, 'whitelist_accept'), 'allow');
		} finally {
			await kernel.dispose();
		}
	});

	test('write_plan writes exactly the file the panel resolves', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan', planDirectory: 'notes/plans' } });
		try {
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plan-parity');
			const base = directToolContext(kernel, ['1']);
			const context = {
				...base,
				sessionId: session.id,
				rootSessionId: session.id,
				policy: { ...kernel.ctx.agent.policyFor(), workMode: 'plan' as const },
				// The grant names the session and call id the direct dispatch checks against.
				authorization: issueAuthorization({ sessionId: session.id, batch: base.batch, callIds: ['1'] }),
			};
			const outcome = await kernel.ctx.tools.invoke(
				call('write_plan', { name: '../draft.md', content: '# Draft' }),
				context,
			);
			assert.strictEqual(outcome.isError, false, outcome.content);
			assert.match(outcome.content, /^wrote plan /);
			assert.match(outcome.content, /plan path: notes\/plans\/plan-parity\/draft\.md/);
			assert.match(outcome.content, /Stop here and summarize it/);
			const target = planTargetFor(kernel.host.workspace(), 'notes/plans', session.id, '../draft.md');
			assert.ok(target);
			assert.strictEqual(target.name, 'draft.md');
			assert.strictEqual(readFileSync(join(kernel.host.workspace(), target.path), 'utf8'), '# Draft');
		} finally {
			await kernel.dispose();
		}
	});

	test('write_plan appends .md to a plan name without one', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan', planDirectory: 'notes/plans' } });
		try {
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plan-name');
			const base = directToolContext(kernel, ['1']);
			const context = {
				...base,
				sessionId: session.id,
				rootSessionId: session.id,
				policy: { ...kernel.ctx.agent.policyFor(), workMode: 'plan' as const },
				authorization: issueAuthorization({ sessionId: session.id, batch: base.batch, callIds: ['1'] }),
			};
			const outcome = await kernel.ctx.tools.invoke(
				call('write_plan', { name: 'nekoai-js-2.0-update', content: '# Plan' }),
				context,
			);
			assert.strictEqual(outcome.isError, false, outcome.content);
			assert.match(outcome.content, /^wrote plan nekoai-js-2\.0-update\.md\n/);
			assert.match(outcome.content, /plan path: notes\/plans\/plan-name\/nekoai-js-2\.0-update\.md\n/);
			const target = planTargetFor(kernel.host.workspace(), 'notes/plans', session.id, 'nekoai-js-2.0-update.md');
			assert.ok(target);
			assert.strictEqual(readFileSync(join(kernel.host.workspace(), target.path), 'utf8'), '# Plan');
			assert.ok(
				!existsSync(join(kernel.host.workspace(), 'notes', 'plans', 'plan-name', 'nekoai-js-2.0-update')),
				'no extensionless file is written',
			);
			const recorded = parsePlanResult(outcome.content);
			assert.deepStrictEqual(recorded, {
				name: 'nekoai-js-2.0-update.md',
				relative: 'notes/plans/plan-name/nekoai-js-2.0-update.md',
				edited: false,
			});
			assert.ok(planPathForRecorded(kernel.host.workspace(), session.id, recorded!), 'the card resolves the recorded file');
		} finally {
			await kernel.dispose();
		}
	});

	test('edit_plan still reaches an older plan that has no extension', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan', planDirectory: 'notes/plans' } });
		try {
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plan-legacy');
			const base = directToolContext(kernel, ['1']);
			const context = {
				...base,
				sessionId: session.id,
				rootSessionId: session.id,
				policy: { ...kernel.ctx.agent.policyFor(), workMode: 'plan' as const },
				authorization: issueAuthorization({ sessionId: session.id, batch: base.batch, callIds: ['1'] }),
			};
			const legacy = join(kernel.host.workspace(), 'notes', 'plans', 'plan-legacy', 'legacy-plan');
			mkdirSync(dirname(legacy), { recursive: true });
			writeFileSync(legacy, '# Old\n');
			const outcome = await kernel.ctx.tools.invoke(
				call('edit_plan', { name: 'legacy-plan', edits: [{ old: '# Old', new: '# New' }] }),
				context,
			);
			assert.strictEqual(outcome.isError, false, outcome.content);
			assert.match(outcome.content, /^edited plan legacy-plan\n/);
			assert.strictEqual(readFileSync(legacy, 'utf8'), '# New\n');
		} finally {
			await kernel.dispose();
		}
	});

	test('edit_plan patches a plan in one atomic batch through ctx.edit', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan', planDirectory: 'notes/plans' } });
		try {
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plan-edit');
			const base = directToolContext(kernel, ['1']);
			const writes: string[] = [];
			const context = {
				...base,
				sessionId: session.id,
				rootSessionId: session.id,
				policy: { ...kernel.ctx.agent.policyFor(), workMode: 'plan' as const },
				authorization: issueAuthorization({ sessionId: session.id, batch: base.batch, callIds: ['1'] }),
				edit: async (path: string, write: () => Promise<void>) => {
					writes.push(path);
					await write();
				},
			};
			const target = planTargetFor(kernel.host.workspace(), 'notes/plans', session.id, 'plan.md');
			assert.ok(target);
			const file = join(kernel.host.workspace(), target.path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, '# Plan\n\n## Steps\n\n1. Old\n\n## Risks\n\nnone\n');
			const outcome = await kernel.ctx.tools.invoke(
				call('edit_plan', {
					name: '../plan.md',
					edits: [
						{ old: '1. Old', new: '1. New' },
						{ old: '1. New', new: '1. New\n2. Added' },
						{ old: 'none', new: "$& $1 $' $$" },
					],
				}),
				context,
			);
			assert.strictEqual(outcome.isError, false, outcome.content);
			assert.match(outcome.content, /^edited plan plan\.md/);
			assert.match(outcome.content, /plan path: notes\/plans\/plan-edit\/plan\.md/);
			assert.match(outcome.content, /3 edits applied/);
			assert.match(outcome.content, /Stop here and summarize it/);
			assert.deepStrictEqual(writes, [file], 'the read-check-write runs inside ctx.edit');
			assert.strictEqual(readFileSync(file, 'utf8'), "# Plan\n\n## Steps\n\n1. New\n2. Added\n\n## Risks\n\n$& $1 $' $$\n");
		} finally {
			await kernel.dispose();
		}
	});

	test('edit_plan fails atomically and refuses a missing plan', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan', planDirectory: 'notes/plans' } });
		try {
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plan-edit-fail');
			const base = directToolContext(kernel, ['1']);
			const context = {
				...base,
				sessionId: session.id,
				rootSessionId: session.id,
				policy: { ...kernel.ctx.agent.policyFor(), workMode: 'plan' as const },
				authorization: issueAuthorization({ sessionId: session.id, batch: base.batch, callIds: ['1'] }),
			};
			const target = planTargetFor(kernel.host.workspace(), 'notes/plans', session.id, 'plan.md');
			assert.ok(target);
			const file = join(kernel.host.workspace(), target.path);
			mkdirSync(dirname(file), { recursive: true });
			const original = '# Plan\n\n## Steps\n\n1. Old\n\n## Risks\n\nnone\n';
			writeFileSync(file, original);
			const edit = (edits: unknown[]) =>
				kernel.ctx.tools.invoke(call('edit_plan', { name: 'plan.md', edits }), context);

			const missing = await edit([
				{ old: '1. Old', new: '1. New' },
				{ old: 'not there', new: 'x' },
			]);
			assert.strictEqual(missing.isError, true);
			assert.match(missing.content, /edit 2: old text was not found/);
			assert.strictEqual(readFileSync(file, 'utf8'), original, 'a failed later edit writes nothing');

			writeFileSync(file, 'same same\n');
			const ambiguous = await edit([{ old: 'same', new: 'x' }]);
			assert.strictEqual(ambiguous.isError, true);
			assert.match(ambiguous.content, /old text occurs 2 times/);
			assert.strictEqual(readFileSync(file, 'utf8'), 'same same\n');

			const empty = await edit([{ old: '', new: 'x' }]);
			assert.strictEqual(empty.isError, true);
			assert.match(empty.content, /old text is empty/);
			assert.strictEqual(readFileSync(file, 'utf8'), 'same same\n');

			const missingPlan = await kernel.ctx.tools.invoke(
				call('edit_plan', { name: 'missing.md', edits: [{ old: 'x', new: 'y' }] }),
				context,
			);
			assert.strictEqual(missingPlan.isError, true);
			assert.match(missingPlan.content, /create it with write_plan first/);
			const missingTarget = planTargetFor(kernel.host.workspace(), 'notes/plans', session.id, 'missing.md');
			assert.ok(missingTarget);
			assert.ok(!existsSync(join(kernel.host.workspace(), missingTarget.path)), 'a failed edit creates nothing');

			const nameless = await kernel.ctx.tools.invoke(call('edit_plan', { name: '  ', edits: [] }), context);
			assert.strictEqual(nameless.isError, true);
			assert.match(nameless.content, /edit_plan needs a plan name/);
			const dot = await kernel.ctx.tools.invoke(
				call('edit_plan', { name: '..', edits: [{ old: 'x', new: 'y' }] }),
				context,
			);
			assert.strictEqual(dot.isError, true);
			assert.match(dot.content, /invalid plan name/);
			const malformed = await kernel.ctx.tools.invoke(
				call('edit_plan', { name: 'plan.md', edits: [{ old: 1, new: 'y' }] }),
				context,
			);
			assert.strictEqual(malformed.isError, true);
			assert.match(malformed.content, /edit 1 must be an object with string old and new|edits\[0\]\.old must be string/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a turn names the user message that opened it', () => {
		const transcript: Message[] = [
			{ role: 'assistant', content: 'traffic before any prompt' },
			{ role: 'user', content: 'one' },
			{ role: 'assistant', content: 'first' },
			{ role: 'user', content: 'two' },
			{ role: 'assistant', content: 'second' },
		];
		const turns = turnsOf(transcript);
		assert.strictEqual(turns.length, 2);
		assert.strictEqual(turns[0]!.promptAt, 1);
		assert.strictEqual(turns[1]!.promptAt, 3);
	});

	test('the restore point for a prompt is the first turn at or after it that wrote', () => {
		const marks: Mark[] = [
			{ turn: 1, entryCount: 2, length: 0, at: 1 },
			{ turn: 3, entryCount: 5, length: 4, at: 3 },
			{ turn: 4, entryCount: 7, length: 6, at: 4 },
		];
		assert.strictEqual(markForRestore(marks, 4)?.entryCount, 5, 'a silent edited turn uses the next writer’s boundary');
		assert.strictEqual(markForRestore(marks, 6)?.entryCount, 7);
		assert.strictEqual(markForRestore(marks, 7), undefined, 'nothing wrote at or after this prompt');
	});

	test('rewriteAt cuts at a prompt, drops later restore points, and refuses everything else', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'edit');
			session.transcript = [
				{ role: 'user', content: 'one' },
				{ role: 'assistant', content: 'a1' },
				{ role: 'user', content: 'two' },
				{ role: 'assistant', content: 'a2' },
				{ role: 'user', content: 'three' },
				{ role: 'assistant', content: 'a3' },
			];
			session.marks = [
				{ turn: 1, entryCount: 0, length: 0, at: 1 },
				{ turn: 2, entryCount: 1, length: 2, at: 2 },
				{ turn: 3, entryCount: 2, length: 4, at: 3 },
			];
			assert.strictEqual(kernel.ctx.sessions.rewriteAt(session, 2), undefined);
			assert.deepStrictEqual(session.transcript.map((message) => message.content), ['one', 'a1']);
			assert.deepStrictEqual(session.marks.map((mark) => mark.length), [0], 'the edited turn’s own mark goes too');
			const stored = kernel.ctx.sessions.get(session.id)!;
			assert.deepStrictEqual(stored.transcript.map((message) => message.content), ['one', 'a1'], 'saved for the next read');
			assert.deepStrictEqual(stored.marks.map((mark) => mark.length), [0]);

			const fresh = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'refuse');
			fresh.transcript = [
				{ role: 'user', content: 'q' },
				{ role: 'assistant', content: 'a' },
			];
			assert.ok(kernel.ctx.sessions.rewriteAt(fresh, 1), 'an assistant message is not a prompt');
			assert.ok(kernel.ctx.sessions.rewriteAt(fresh, 9), 'an out-of-range index is refused');
			fresh.cursor = { node: 'n', payload: {}, step: 0, state: {} };
			assert.ok(kernel.ctx.sessions.rewriteAt(fresh, 0), 'a suspended turn is refused');
			assert.deepStrictEqual(fresh.transcript.map((message) => message.content), ['q', 'a']);
		} finally {
			await kernel.dispose();
		}
	});

	test('an edited prompt replaces its turn and every later one', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'echo',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					return {
						message: { role: 'assistant', content: `reply: ${last?.content ?? ''}` },
						toolCalls: [],
						usage: { input: 1, output: 1 },
					};
				},
			});
			const first = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'one', surface: 'test' });
			await kernel.ctx.agent.runTurn({ text: 'two', sessionId: first.sessionId, surface: 'test' });
			await kernel.ctx.agent.runTurn({ text: 'three', sessionId: first.sessionId, surface: 'test' });
			const session = kernel.ctx.sessions.require(first.sessionId);
			const two = turnsOf(session.transcript).find((turn) => turn.prompt === 'two');
			const result = await kernel.ctx.agent.runTurn({
				text: 'two edited',
				sessionId: first.sessionId,
				surface: 'test',
				rewriteAt: two!.promptAt,
			});
			assert.ok(!result.text.startsWith('Error'), result.text);
			const edited = kernel.ctx.sessions.require(first.sessionId);
			assert.deepStrictEqual(
				edited.transcript.map((message) => message.content),
				['one', 'reply: one', 'two edited', 'reply: two edited'],
				'the later turn and the old reply are gone',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('prepareRewrite can cancel before the transcript is cut, and a blocked prompt never calls it', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'echo',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					return { message: { role: 'assistant', content: `reply: ${last?.content ?? ''}` }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const first = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'one', surface: 'test' });
			const before = kernel.ctx.sessions.require(first.sessionId).transcript.map((message) => message.content);

			let prepared = false;
			const cancelled = await kernel.ctx.agent.runTurn({
				text: 'edited',
				sessionId: first.sessionId,
				surface: 'test',
				rewriteAt: 0,
				prepareRewrite: async () => {
					prepared = true;
					return false;
				},
			});
			assert.strictEqual(prepared, true, 'the surface is asked before the cut');
			assert.strictEqual(cancelled.text, '');
			assert.deepStrictEqual(kernel.ctx.sessions.require(first.sessionId).transcript.map((message) => message.content), before, 'a cancelled edit changes nothing');

			writeFileSync(
				join(kernel.host.storage.root, 'hooks.json'),
				JSON.stringify({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: process.execPath, args: ['-e', 'process.exit(2)'] }] }] }),
			);
			let blockedPrepared = false;
			const blocked = await kernel.ctx.agent.runTurn({
				text: 'edited again',
				sessionId: first.sessionId,
				surface: 'test',
				rewriteAt: 0,
				prepareRewrite: async () => {
					blockedPrepared = true;
					return true;
				},
			});
			assert.match(blocked.text, /Blocked by hook/);
			assert.strictEqual(blocked.promptKept, false, 'the panel can put the refused prompt back in the composer');
			assert.strictEqual(blockedPrepared, false, 'the hook refuses before any restore or cut');
			assert.deepStrictEqual(kernel.ctx.sessions.require(first.sessionId).transcript.map((message) => message.content), before);
		} finally {
			await kernel.dispose();
		}
	});

	test('restoring before an edit puts files back where the edited turn began', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true } });
		try {
			useFakeModel(kernel, {
				name: 'writer',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = {
							id: `w${request.messages.length}`,
							name: 'write_file',
							arguments: JSON.stringify({ path: 'note.txt', content: `${last.content}\n` }),
						};
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(fsTools);
			const first = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'one', surface: 'test' });
			await kernel.ctx.agent.runTurn({ text: 'two', sessionId: first.sessionId, surface: 'test' });
			const workspace = kernel.host.workspace();
			assert.strictEqual(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'two\n');

			const session = kernel.ctx.sessions.require(first.sessionId);
			const two = turnsOf(session.transcript).find((turn) => turn.prompt === 'two')!;
			const mark = markForRestore(session.marks, two.promptAt!)!;
			assert.strictEqual(mark.length, two.promptAt, 'the edited turn’s own restore point');
			await kernel.ctx.checkpoints.revert(workspace, first.sessionId, { entryCount: mark.entryCount, at: mark.at });
			assert.strictEqual(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'one\n', 'files are back to the edited turn’s start');

			await kernel.ctx.agent.runTurn({ text: 'two edited', sessionId: first.sessionId, surface: 'test', rewriteAt: two.promptAt });
			assert.strictEqual(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'two edited\n', 'the replacement turn wrote again');
			assert.deepStrictEqual(turnsOf(kernel.ctx.sessions.require(first.sessionId).transcript).map((turn) => turn.prompt), ['one', 'two edited']);
		} finally {
			await kernel.dispose();
		}
	});
});
