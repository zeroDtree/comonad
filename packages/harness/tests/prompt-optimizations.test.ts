// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMONAD_BLOCK, DEFAULT_BLOCK_PREFIX, NO_TOOLS_PREFIX } from '../src/lib/blocks';
import { clearInstructionCache, loadInstructions } from '../src/lib/instructions';
import { buildSummaryInstructions, clipHeadTail, formatMessagesForSummary } from '../src/lib/prompt';
import {
	PERSISTENT_OFF_MARKER,
	TASK_GRAPH_UNCHANGED_MARKER,
	TODO_UNCHANGED_MARKER,
	hasVisibleGoalObjective,
	isOrchestratorStateUnchanged,
	isTodoBlockUnchanged,
	runtimeSnapshotNeedsRefresh,
	shouldCompactPlanGuidance,
	shouldInjectPersistentBudget,
	shouldInjectPersistentMode,
	wasPersistentModeActive,
} from '../src/lib/runtime-context';
import { expandSkillMentions } from '../src/lib/skill-mentions';
import { parseSkill } from '../src/lib/skills';
import { defaultPromptLayout } from '../src/lib/prompt-layout';
import { type Message } from '../src/lib/types';
import { fsTools } from '../src/tools/fs';
import { askTools, memoryTools, skillTools } from '../src/tools/misc';
import { orchestrateTools } from '../src/tools/orchestrate';
import { planTools } from '../src/tools/plan';
import { shellTools } from '../src/tools/shell';
import { todoTools } from '../src/tools/todo';
import { webTools } from '../src/tools/web';
import { createTestKernel, useFakeModel } from '../src/testing';

suite('Prompt system optimizations', () => {
	test('blocks stay host-agnostic and align skill trigger wording', () => {
		assert.doesNotMatch(DEFAULT_BLOCK_PREFIX[COMONAD_BLOCK.identity], /VS Code/);
		assert.match(DEFAULT_BLOCK_PREFIX[COMONAD_BLOCK.skills], /plain-text \$name never loads/);
		assert.doesNotMatch(DEFAULT_BLOCK_PREFIX[COMONAD_BLOCK.skills], /mentions one inline as \$name/);
	});

	test('tools block recommends edit_text when edit_ranges is absent and omits toolBody when empty', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(fsTools);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const withFs = await kernel.ctx.agent.promptBlocks(session);
			const toolsBlock = withFs.find((block) => block.id === COMONAD_BLOCK.tools)!;
			assert.match(toolsBlock.text, /Prefer edit_text for precise changes and write_file/);
			assert.doesNotMatch(toolsBlock.text, /edit_ranges/);
		} finally {
			await kernel.dispose();
		}

		const noToolsLayout = defaultPromptLayout();
		const emptyKernel = await createTestKernel({ config: { prompts: noToolsLayout } });
		try {
			const session = emptyKernel.ctx.sessions.ensureActive(emptyKernel.ctx.agent.policyFor());
			const blocks = await emptyKernel.ctx.agent.promptBlocks(session);
			const toolsBlock = blocks.find((block) => block.id === COMONAD_BLOCK.tools)!;
			assert.strictEqual(toolsBlock.text, NO_TOOLS_PREFIX);
			assert.strictEqual(blocks.find((block) => block.id === COMONAD_BLOCK.modes), undefined);
		} finally {
			await emptyKernel.dispose();
		}
	});

	test('todo_write reminder is gated by tool availability and non-silent/non-chat modes', async () => {
		const kernel = await createTestKernel({ config: { mode: 'chat' } });
		try {
			await kernel.ctx.plugin(todoTools);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			session.transcript = [
				{
					role: 'assistant',
					content: '',
					toolCalls: [
						{ id: 'c1', name: 'todo_write', arguments: JSON.stringify({ items: [{ text: 'task one', status: 'in_progress' }] }) },
					],
					at: 10,
				},
				{ role: 'tool', toolCallId: 'c1', content: '[>] task one', at: 11 },
			];
			const chatBlocks = await kernel.ctx.agent.promptBlocks(session);
			const chatRuntime = chatBlocks.find((block) => block.id === COMONAD_BLOCK.runtime)!.text;
			assert.match(chatRuntime, /\[>\] task one/);
			assert.doesNotMatch(chatRuntime, /call todo_write/);

			const quietBlocks = await kernel.ctx.agent.promptBlocks({ ...session, policy: { ...session.policy, workMode: 'sw' } }, [], 'quiet');
			const quietRuntime = quietBlocks.find((block) => block.id === COMONAD_BLOCK.runtime)!.text;
			assert.doesNotMatch(quietRuntime, /call todo_write/);

			const editBlocks = await kernel.ctx.agent.promptBlocks({ ...session, policy: { ...session.policy, workMode: 'sw' } });
			const editRuntime = editBlocks.find((block) => block.id === COMONAD_BLOCK.runtime)!.text;
			assert.match(editRuntime, /call todo_write/);
		} finally {
			await kernel.dispose();
		}
	});

	test('persistent mode, time budget, Plan guidance, goal objective, todos, and board inject only on first enable or change', async () => {
		const first = '<persistent_mode>\nrules\n</persistent_mode>\n\n# Persistent Time Budget\n\nThe task deadline is 2027-01-02T00:00:00.000Z.';
		assert.strictEqual(shouldInjectPersistentMode([]), true);
		assert.strictEqual(shouldInjectPersistentMode([first]), false);
		assert.strictEqual(wasPersistentModeActive([first]), true);
		assert.strictEqual(shouldInjectPersistentBudget([first], 'The task deadline is 2027-01-02T00:00:00.000Z.'), false);
		assert.strictEqual(shouldInjectPersistentBudget([first], 'The task deadline is 2027-01-02T12:00:00.000Z.'), true);

		const turnedOff = [first, PERSISTENT_OFF_MARKER];
		assert.strictEqual(shouldInjectPersistentMode(turnedOff), true);
		assert.strictEqual(wasPersistentModeActive(turnedOff), false);
		assert.strictEqual(shouldInjectPersistentBudget(turnedOff, 'The task deadline is 2027-01-02T00:00:00.000Z.'), true);

		const fullPlan = 'This is Plan mode: the session is read-only.\n\nRecord the plan.\n\nThis runtime state applies to the current turn only; it supersedes any earlier runtime state.';
		assert.strictEqual(shouldCompactPlanGuidance([], fullPlan), false);
		assert.strictEqual(shouldCompactPlanGuidance([fullPlan], fullPlan), true);
		assert.strictEqual(shouldCompactPlanGuidance([fullPlan, 'Mode: Edit — change files'], fullPlan), false);

		assert.strictEqual(
			hasVisibleGoalObjective(['<goal_objective id="g1" status="active" tokens_used="0">\nShip v2\n</goal_objective>'], {
				goalId: 'g1',
				objective: 'Ship v2',
			}),
			true,
		);
		assert.strictEqual(
			hasVisibleGoalObjective(['<goal_objective id="g1" status="active" tokens_used="0">\nShip v2\n</goal_objective>'], {
				goalId: 'g1',
				objective: 'Ship v3',
			}),
			false,
		);

		assert.strictEqual(isTodoBlockUnchanged(['[>] one', TODO_UNCHANGED_MARKER], '[>] one'), true);
		assert.strictEqual(isTodoBlockUnchanged(['[>] one', '[x] one'], '[>] one'), false);
		assert.strictEqual(isTodoBlockUnchanged(['[>] one\n[ ] two'], '[>] one'), false, 'prefix match must not look unchanged');
		assert.strictEqual(isOrchestratorStateUnchanged(['Current task graph:\nGoal: x', TASK_GRAPH_UNCHANGED_MARKER], 'Current task graph:\nGoal: x'), true);
		assert.strictEqual(isOrchestratorStateUnchanged(['Current task graph:\nGoal: x', 'Current task graph:\nGoal: y'], 'Current task graph:\nGoal: x'), false);
		assert.strictEqual(
			isOrchestratorStateUnchanged(['Current task graph:\nGoal: x\n\nRecent coordination messages:\n- a -> b: hi'], 'Current task graph:\nGoal: x'),
			false,
			'dropped orchestrator section must not look unchanged',
		);

		// End-to-end across turns in persistent mode + goal.
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.agent.togglePersistentMode(session.id, true);
			kernel.ctx.goals.create(session.id, { objective: 'Finish optimization' });

			const seen: Message[][] = [];
			useFakeModel(kernel, {
				name: 'fake',
				async chat(request) {
					seen.push(request.messages);
					return { message: { role: 'assistant', content: 'ok', at: Date.now() }, toolCalls: [], finish: 'stop' };
				},
			});

			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'turn 1' });
			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'turn 2' });
			const latestRuntime = (messages: Message[]) =>
				messages.filter((m) => m.role === 'user' && m.content.startsWith('Runtime state for this turn')).at(-1)?.content ?? '';

			const r1 = latestRuntime(seen[0]!);
			const r2 = latestRuntime(seen[1]!);
			assert.match(r1, /<persistent_mode>/);
			assert.match(r1, /# Persistent Time Budget/);
			assert.match(r1, /<goal_objective id=/);
			assert.doesNotMatch(r2, /<persistent_mode>/, 'turn 2 does not repeat persistent mode instructions');
			assert.doesNotMatch(r2, /# Persistent Time Budget/, 'turn 2 does not repeat the same rolling budget');
			assert.doesNotMatch(r2, /<goal_objective id=/, 'turn 2 uses compact goal_status instead of repeating objective');
			assert.match(r2, /<goal_status id=/);

			// Turning off emits a concise off marker; turning back on re-injects full instructions.
			kernel.ctx.agent.togglePersistentMode(session.id, false);
			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'turn 3' });
			assert.match(latestRuntime(seen[2]!), /Persistent mode: off\./);

			kernel.ctx.agent.togglePersistentMode(session.id, true);
			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'turn 4' });
			assert.match(latestRuntime(seen[3]!), /<persistent_mode>/, 're-enabling re-injects persistent mode instructions');

			// Mode change before Continue emits updated runtime state without mutating frozen snapshot.
			kernel.ctx.settings.updateForSession(session, { mode: 'ro' });
			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: '', trigger: 'continue' });
			const lastUser = seen[4]!.at(-1)!.content;
			assert.match(lastUser, /Mode: Read —/);
			assert.match(lastUser, /Continue the last message/);
			assert.doesNotMatch(session.runtime![3]!.text, /Mode: Read —/, 'frozen snapshot stays immutable for cache');
		} finally {
			await kernel.dispose();
		}
	});

	test('runtimeSnapshotNeedsRefresh detects mode and trigger drift', () => {
		assert.strictEqual(runtimeSnapshotNeedsRefresh('Mode: Plan — research\nToday: 2027-01-02.', 'Mode: Edit — change files\nToday: 2027-01-02.', 'continue'), true);
		assert.strictEqual(runtimeSnapshotNeedsRefresh('Mode: Edit — change files\nToday: 2027-01-02.', 'Mode: Edit — change files\nToday: 2027-01-02.', 'impersonate'), true);
		assert.strictEqual(runtimeSnapshotNeedsRefresh('Mode: Edit — change files\nToday: 2027-01-02.', 'Mode: Edit — change files\nToday: 2027-01-02.', 'continue'), false);
	});

	test('instructions cache tracks nested rule edits, empty COMONAD.md fallback, and total budget', async () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-instr-'));
		const ws = join(root, 'ws');
		const home = join(root, 'home');
		try {
			mkdirSync(join(ws, '.comonad', 'rules', 'nested'), { recursive: true });
			mkdirSync(join(home, '.comonad'), { recursive: true });
			const ruleFile = join(ws, '.comonad', 'rules', 'nested', 'style.md');
			writeFileSync(ruleFile, 'rule v1');
			writeFileSync(join(ws, 'COMONAD.md'), '   \n  ');
			writeFileSync(join(ws, 'AGENTS.md'), 'agents fallback');
			clearInstructionCache();

			const first = await loadInstructions(ws, home, true);
			assert.ok(first.some((layer) => layer.content === 'agents fallback'), 'empty COMONAD.md must not hide AGENTS.md');
			assert.ok(first.some((layer) => layer.content === 'rule v1'));

			// Modify the nested rule file directly (same directory entries, different size/mtime).
			writeFileSync(ruleFile, 'rule v2 updated content');
			const second = await loadInstructions(ws, home, true);
			assert.ok(second.some((layer) => layer.content === 'rule v2 updated content'), 'nested rule edit invalidates cache');

			// Ensure total budget covers COMONAD.md / AGENTS.md / instructions.md too.
			const parent1 = join(ws, 'a');
			const parent2 = join(parent1, 'b');
			mkdirSync(join(parent2, '.comonad'), { recursive: true });
			writeFileSync(join(ws, 'COMONAD.md'), 'A'.repeat(60_000));
			writeFileSync(join(ws, '.comonad', 'instructions.md'), 'B'.repeat(60_000));
			writeFileSync(join(parent1, 'COMONAD.md'), 'C'.repeat(60_000));
			writeFileSync(join(parent2, 'COMONAD.md'), 'D'.repeat(60_000));
			clearInstructionCache();
			const capped = await loadInstructions(parent2, home, true);
			const totalChars = capped.reduce((sum, layer) => sum + layer.content.length, 0);
			assert.ok(totalChars <= 200 * 1024, `expected total <= 200KB, got ${totalChars}`);
		} finally {
			clearInstructionCache();
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('compaction summary keeps tool call context, tool result attribution, and tails', () => {
		const longOutput = `HEADER LINE\n${'x'.repeat(2_500)}\nFAIL src/foo.test.ts\nexit_code: 1`;
		const clipped = clipHeadTail(longOutput, 2_000);
		assert.ok(clipped.includes('HEADER LINE'));
		assert.ok(clipped.includes('exit_code: 1'));
		assert.ok(clipped.includes('chars omitted'));

		const lines = formatMessagesForSummary([
			{ role: 'user', content: 'fix tests' },
			{
				role: 'assistant',
				content: '',
				toolCalls: [
					{ id: 'c1', name: 'edit_text', arguments: JSON.stringify({ path: 'src/a.ts', old: 'x', new: 'y' }) },
					{ id: 'c2', name: 'run_shell_test', arguments: JSON.stringify({ command: 'npm test' }) },
				],
			},
			{ role: 'tool', toolCallId: 'c1', content: 'patched src/a.ts' },
			{ role: 'tool', toolCallId: 'c2', content: longOutput },
		]);
		assert.match(lines[1]!, /\[tool calls: edit_text\(path="src\/a\.ts"\); run_shell_test\(command="npm test"\)\]/);
		assert.match(lines[2]!, /^tool \(edit_text\(path="src\/a\.ts"\)\): patched src\/a\.ts$/);
		assert.match(lines[3]!, /^tool \(run_shell_test\(command="npm test"\)\): .*exit_code: 1$/s);

		const instruct = buildSummaryInstructions('Keep error codes.');
		assert.match(instruct, /^You summarize agent conversations/);
		assert.match(instruct, /## Goal & Scope/);
		assert.match(instruct, /## Modified Files/);
		assert.match(instruct, /## Verification/);
		assert.match(instruct, /Extra instructions: Keep error codes\./);
	});

	test('skill expansion idempotence works even when SKILL_FOOTER prose changes', () => {
		const parsed = parseSkill({
			text: '---\nname: demo\ndescription: Demo skill\n---\nFollow steps.',
			file: '/ws/.comonad/skills/demo/SKILL.md',
			root: '/ws/.comonad/skills/demo',
			source: 'comonad',
			scope: 'workspace',
		});
		assert.ok(parsed.ok);
		const alreadyExpandedWithCustomFooter =
			'<skill name="comonad:demo" path="/ws/.comonad/skills/demo/SKILL.md">\nFollow steps.\n</skill>\n\nLegacy footer text\n\n## Task\n\nDo it';
		const expanded = expandSkillMentions([parsed.skill], alreadyExpandedWithCustomFooter, [
			{ request: { kind: 'skill', path: 'demo' } },
		]);
		assert.strictEqual(expanded.loads.length, 0);
		assert.strictEqual(expanded.text, alreadyExpandedWithCustomFooter);
	});

	test('tool descriptions document pitfalls, defaults, and untrusted external data', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(askTools);
			await kernel.ctx.plugin(skillTools);
			await kernel.ctx.plugin(memoryTools);
			await kernel.ctx.plugin(webTools);
			await kernel.ctx.plugin(shellTools);
			await kernel.ctx.plugin(orchestrateTools);

			const tool = (name: string) => kernel.ctx.tools.get(name)!;
			const prop = (name: string, key: string) =>
				(tool(name).parameters.properties as Record<string, { description?: string }>)[key]!;
			const nodeProp = (key: string) =>
				((tool('task_graph').parameters.properties as Record<string, { items: { properties: Record<string, { description?: string }> } }>).nodes!.items.properties)[key]!;
			assert.match(tool('edit_text').description, /only the first match is replaced/);
			assert.match(tool('grep_files').description, /case-insensitive JavaScript regular expression/);
			assert.match(prop('read_file', 'lines').description ?? '', /defaults to 200/);
			assert.match(tool('ask_user').description, /Do not use this to ask for tool approval/);
			assert.match(tool('skill').description, /plain-text \$name never loads/);
			assert.match(tool('memory').description, /200 lines \/ 25 KB/);
			assert.match(tool('fetch_url').description, /untrusted external data/);
			assert.match(tool('web_search').description, /untrusted external data/);
			assert.match(prop('web_search', 'count').description ?? '', /defaults to 8; maximum 10/);
			assert.match(prop('shell_output', 'tail').description ?? '', /trailing output lines/);
			assert.ok(nodeProp('capabilities').description);
			assert.match(nodeProp('maxAttempts').description ?? '', /defaults to 2/);
		} finally {
			await kernel.dispose();
		}
	});
});
