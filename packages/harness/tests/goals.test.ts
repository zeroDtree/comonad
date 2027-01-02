// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import {
	DEFAULT_MAX_GOAL_CONTINUATIONS,
	GOAL_BLOCKED_AUDIT_THRESHOLD,
	GOAL_EMPTY_RESPONSE_THRESHOLD,
	GOAL_FAILURE_THRESHOLD,
	GOAL_NO_PROGRESS_THRESHOLD,
	buildGoalBudgetLimitNotice,
	buildGoalContext,
	buildGoalContinuationPrompt,
	createThreadGoal,
	formatGoalNoticeCard,
	formatGoalSummary,
	formatPersistentBudgetContext,
	isGoalBudgetExceeded,
	normalizeBlockerKey,
	remainingGoalTokens,
	sanitizeThreadGoal,
	validateGoalObjective,
	validateGoalTokenBudget,
} from '../src/lib/goals';
import { PERSISTENT_EFFORT, asReasoningEffort, isPersistentEffort } from '../src/lib/effort';
import { SUBAGENT_EXCLUDED_TOOLS } from '../src/lib/agents';
import { needsRecovery } from '../src/services/session-history';
import { unusedChat } from '../src/services/sessions';
import { ModelError } from '@comonad/model';
import { createTestKernel, useFakeModel } from '../src/testing';
import { goalTools } from '../src/tools/goal';
import type { Message } from '../src/lib/types';

function waitUntil(predicate: () => boolean, timeoutMs = 4_000, stepMs = 15): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			if (predicate()) {
				resolve();
				return;
			}
			if (Date.now() - started >= timeoutMs) {
				reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
				return;
			}
			setTimeout(tick, stepMs);
		};
		tick();
	});
}

suite('Goals and persistent mode domain helpers', () => {
	test('validates objectives and token budgets cleanly', () => {
		assert.strictEqual(validateGoalObjective('').ok, false);
		assert.strictEqual(validateGoalObjective('   ').ok, false);
		assert.strictEqual(validateGoalObjective(42).ok, false);
		assert.deepStrictEqual(validateGoalObjective('  ship goals  '), { ok: true, value: 'ship goals' });

		assert.deepStrictEqual(validateGoalTokenBudget(undefined), { ok: true, value: undefined });
		assert.deepStrictEqual(validateGoalTokenBudget(0), { ok: true, value: undefined });
		assert.deepStrictEqual(validateGoalTokenBudget(1234.9), { ok: true, value: 1234 });
		assert.strictEqual(validateGoalTokenBudget(-10).ok, false);
		assert.strictEqual(validateGoalTokenBudget(Number.NaN).ok, false);
	});

	test('sanitizes untrusted goal JSON and drops invalid entries', () => {
		assert.strictEqual(sanitizeThreadGoal(null), undefined);
		assert.strictEqual(sanitizeThreadGoal({ goalId: 'g1', objective: '', status: 'active' }), undefined);
		assert.strictEqual(sanitizeThreadGoal({ goalId: 'g1', objective: 'ok', status: 'bogus' }), undefined);
		const clean = sanitizeThreadGoal({
			goalId: 'goal-1',
			objective: '  finish migration  ',
			status: 'active',
			createdAt: 1000,
			updatedAt: 2000,
			tokenBudget: 5000,
			tokensUsed: 1200,
			blockedStreak: 2,
			emptyResponseStreak: 0,
			executionFailureStreak: -5,
		});
		assert.ok(clean);
		assert.strictEqual(clean.objective, 'finish migration');
		assert.strictEqual(clean.tokenBudget, 5000);
		assert.strictEqual(clean.tokensUsed, 1200);
		assert.strictEqual(clean.blockedStreak, 2);
		assert.strictEqual(clean.executionFailureStreak, 0);
		assert.strictEqual(remainingGoalTokens(clean), 3800);
		assert.strictEqual(isGoalBudgetExceeded(clean), false);
	});

	test('computes rolling 24h persistent deadline refreshing every 12h', () => {
		const start = Date.UTC(2027, 0, 1, 0, 0, 0);
		const first = formatPersistentBudgetContext(start, start + 60_000);
		assert.strictEqual(first.anchorAt, start);
		assert.match(first.text, /2027-01-02T00:00:00\.000Z/);
		const refreshed = formatPersistentBudgetContext(start, start + 12 * 3600 * 1000 + 1000);
		assert.strictEqual(refreshed.anchorAt, start + 12 * 3600 * 1000);
		assert.match(refreshed.text, /2027-01-02T12:00:00\.000Z/);
	});

	test('formats prompts, notice cards, and blocker normalization', () => {
		const goal = createThreadGoal('Verify all packages build', { tokenBudget: 10_000, now: 1234 });
		goal.tokensUsed = 2500;
		assert.match(buildGoalContext(goal), /<goal_objective id=/);
		assert.match(buildGoalContinuationPrompt(goal), /Tokens remaining: 7500/);
		assert.match(buildGoalContinuationPrompt(goal), /at least 3 consecutive goal turns/);
		assert.match(buildGoalBudgetLimitNotice(goal), /<goal_budget_limit>/);
		assert.match(formatGoalSummary(goal), /Verify all packages build/);
		const card = formatGoalNoticeCard(goal);
		assert.strictEqual(card.title, 'Goal continuation');
		assert.strictEqual(card.items[0]?.kind, 'running');
		assert.strictEqual(normalizeBlockerKey('Waiting  for CI!'), normalizeBlockerKey('waiting for ci'));
	});

	test('persistent effort helpers and subagent tool exclusions', () => {
		assert.strictEqual(asReasoningEffort('persistent'), PERSISTENT_EFFORT);
		assert.strictEqual(isPersistentEffort('persistent'), true);
		assert.strictEqual(isPersistentEffort('high'), false);
		assert.ok(SUBAGENT_EXCLUDED_TOOLS.includes('create_goal'));
		assert.ok(SUBAGENT_EXCLUDED_TOOLS.includes('get_goal'));
		assert.ok(SUBAGENT_EXCLUDED_TOOLS.includes('update_goal'));
	});
});

suite('Goals service and persistent mode integration', () => {
	test('togglePersistentMode injects persistent context and restores prior effort', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.settings.updateForSession(session, { reasoningEffort: 'high' });

			const seen: Message[][] = [];
			useFakeModel(kernel, {
				name: 'fake',
				async chat(request) {
					seen.push(request.messages);
					return { message: { role: 'assistant', content: 'done', at: Date.now() }, toolCalls: [], finish: 'stop' };
				},
			});

			const enabled = kernel.ctx.agent.togglePersistentMode(session.id, true);
			assert.strictEqual(enabled.enabled, true);
			assert.strictEqual(enabled.reasoningEffort, 'persistent');
			assert.strictEqual(session.effortBeforePersistent, 'high');
			assert.ok(session.persistentStartedAt);

			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'work persistently' });
			const runtimeText = seen[0]?.filter((m) => m.role !== 'system').map((m) => m.content).join('\n') ?? '';
			assert.match(runtimeText, /<persistent_mode>/);
			assert.match(runtimeText, /# Persistent Time Budget/);
			const systemText = seen[0]?.find((m) => m.role === 'system')?.content ?? '';
			assert.doesNotMatch(systemText, /<persistent_mode>/);

			const disabled = kernel.ctx.agent.togglePersistentMode(session.id, false);
			assert.strictEqual(disabled.enabled, false);
			assert.strictEqual(disabled.reasoningEffort, 'high');
			assert.strictEqual(session.reasoningEffort, 'high');
			assert.strictEqual(session.persistentStartedAt, undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('auto-continues active goal across turns until update_goal marks it complete', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(goalTools);
			kernel.ctx.goals.continuationDelayMs = 20;
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			let calls = 0;
			useFakeModel(kernel, {
				name: 'fake',
				async chat() {
					calls += 1;
					if (calls === 1) {
						return {
							message: { role: 'assistant', content: '', at: Date.now() },
							toolCalls: [{ id: 'tc-1', name: 'create_goal', arguments: JSON.stringify({ objective: 'Complete multi-turn task', token_budget: 50000 }) }],
							finish: 'tool_calls',
							usage: { input: 100, output: 50 },
						};
					}
					if (calls === 2) {
						return {
							message: { role: 'assistant', content: 'First step complete, continuing next.', at: Date.now() },
							toolCalls: [],
							finish: 'stop',
							usage: { input: 120, output: 40 },
						};
					}
					if (calls === 3) {
						return {
							message: { role: 'assistant', content: '', at: Date.now() },
							toolCalls: [{ id: 'tc-2', name: 'update_goal', arguments: JSON.stringify({ status: 'complete' }) }],
							finish: 'tool_calls',
							usage: { input: 140, output: 30 },
						};
					}
					return {
						message: { role: 'assistant', content: 'Goal verified complete.', at: Date.now() },
						toolCalls: [],
						finish: 'stop',
						usage: { input: 100, output: 20 },
					};
				},
			});

			const first = await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'start working on the goal' });
			assert.strictEqual(first.failed, undefined);

			await waitUntil(() => kernel.ctx.goals.get(session.id)?.status === 'complete' && !kernel.ctx.agent.isRunning(session.id));
			const goal = kernel.ctx.goals.get(session.id);
			assert.ok(goal);
			assert.strictEqual(goal.status, 'complete');
			assert.ok(goal.continuationCount >= 1);
			assert.ok(goal.tokensUsed > 0);
			assert.strictEqual(unusedChat(kernel.ctx.sessions.require(session.id)), false);
		} finally {
			await kernel.dispose();
		}
	});

	test('settings.updateForSession tracks persistent mode lifecycle and rejects goal mutations on subagents', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(goalTools);
			const root = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.settings.updateForSession(root, { reasoningEffort: 'medium' });
			kernel.ctx.settings.updateForSession(root, { reasoningEffort: 'persistent' });
			assert.strictEqual(root.effortBeforePersistent, 'medium');
			assert.ok(root.persistentStartedAt);

			kernel.ctx.settings.updateForSession(root, { reasoningEffort: 'high' });
			assert.strictEqual(root.effortBeforePersistent, undefined);
			assert.strictEqual(root.persistentStartedAt, undefined);

			const child = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			child.parentId = root.id;
			child.subagent = 'worker';
			assert.throws(() => kernel.ctx.goals.create(child.id, { objective: 'illegal child goal' }), /root session/i);
			assert.strictEqual(kernel.ctx.goals.runtimeContext(child), undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('enforces 3-turn blocked audit threshold before transitioning to blocked', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			const goal = kernel.ctx.goals.create(session.id, { objective: 'Deploy release' });
			assert.strictEqual(goal.status, 'active');

			const first = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'Missing credentials' });
			assert.strictEqual(first.goal.status, 'active');
			assert.strictEqual(first.goal.blockedStreak, 1);
			assert.ok(first.auditWarning);

			const second = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'missing credentials!' });
			assert.strictEqual(second.goal.status, 'active');
			assert.strictEqual(second.goal.blockedStreak, 2);
			assert.ok(second.auditWarning);

			// Different blocker resets the streak.
			const other = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'Network unreachable' });
			assert.strictEqual(other.goal.status, 'active');
			assert.strictEqual(other.goal.blockedStreak, 1);

			kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'Network unreachable' });
			const third = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'network unreachable' });
			assert.strictEqual(third.goal.status, 'blocked');
			assert.strictEqual(third.goal.blockedStreak, GOAL_BLOCKED_AUDIT_THRESHOLD);
			assert.strictEqual(third.auditWarning, undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('tracks descendant token usage and pauses on budget_limited', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 20;
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(session.id, { objective: 'Bounded work', tokenBudget: 500 });
			assert.strictEqual(needsRecovery(kernel.ctx.sessions.require(session.id), true), true);

			// Simulate child subagent usage rolling up to root goal.
			kernel.ctx.emit('agent/tokens', { sessionId: 'child-1' }, { rootSessionId: session.id, tokens: 300, isChild: true });
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.status, 'active');
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.tokensUsed, 300);

			kernel.ctx.emit('agent/tokens', { sessionId: 'child-1' }, { rootSessionId: session.id, tokens: 250, isChild: true });
			const limited = kernel.ctx.goals.get(session.id);
			assert.strictEqual(limited?.status, 'budget_limited');
			assert.strictEqual(limited?.tokensUsed, 550);
			assert.strictEqual(needsRecovery(kernel.ctx.sessions.require(session.id), true), false);

			// Raising budget resumes active status.
			const raised = kernel.ctx.goals.set(session.id, { tokenBudget: 1000 });
			assert.strictEqual(raised.goal.status, 'active');
			assert.strictEqual(raised.remainingTokens, 450);
		} finally {
			await kernel.dispose();
		}
	});

	test('user stop pauses goal and cancels continuation', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 20;
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(session.id, { objective: 'Long running task' });
			kernel.ctx.emit('agent/turn-end', { sessionId: session.id }, { trigger: 'normal', stopped: true });
			await delay(60);
			const goal = kernel.ctx.goals.get(session.id);
			assert.strictEqual(goal?.status, 'paused');
			assert.strictEqual(goal?.pausedByUser, true);
			assert.strictEqual(goal?.continuationCount, 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('stops auto-continuation after repeated empty responses or failures', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 5_000;
			const s1 = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(s1.id, { objective: 'Empty test' });
			for (let i = 0; i < GOAL_EMPTY_RESPONSE_THRESHOLD; i++) {
				kernel.ctx.emit('agent/turn-end', { sessionId: s1.id }, { trigger: 'goal', failed: true, emptyResponse: true });
			}
			await delay(30);
			assert.strictEqual(kernel.ctx.goals.get(s1.id)?.status, 'error');
			assert.strictEqual(kernel.ctx.goals.get(s1.id)?.lastStopReason, 'empty_response_limit');

			const s2 = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(s2.id, { objective: 'Failure test' });
			for (let i = 0; i < GOAL_FAILURE_THRESHOLD; i++) {
				kernel.ctx.emit('agent/turn-end', { sessionId: s2.id }, { trigger: 'goal', failed: true, error: 'boom' });
			}
			await delay(30);
			assert.strictEqual(kernel.ctx.goals.get(s2.id)?.status, 'error');

			const s3 = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(s3.id, { objective: 'Quota test' });
			useFakeModel(kernel, {
				name: 'fake',
				async chat() {
					throw new ModelError('quota', 'quota exhausted');
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: s3.id, text: 'try' });
			await delay(30);
			assert.strictEqual(kernel.ctx.goals.get(s3.id)?.status, 'usage_limited');
		} finally {
			await kernel.dispose();
		}
	});

	test('suppresses automatic goal continuation in plan mode', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 20;
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			session.policy.workMode = 'plan';
			kernel.ctx.sessions.save(session);
			kernel.ctx.goals.create(session.id, { objective: 'Plan first' });
			let calls = 0;
			useFakeModel(kernel, {
				name: 'fake',
				async chat() {
					calls += 1;
					return { message: { role: 'assistant', content: 'drafted plan', at: Date.now() }, toolCalls: [], finish: 'stop' };
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'draft plan' });
			await delay(80);
			assert.strictEqual(calls, 1);
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.continuationCount, 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('user steering prompt preempting goal continuation does not pause the goal', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 5_000;
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(session.id, { objective: 'Keep working through steering' });

			let startedGoalTurn!: () => void;
			const goalStarted = new Promise<void>((resolve) => { startedGoalTurn = resolve; });
			let calls = 0;
			useFakeModel(kernel, {
				name: 'fake',
				async chat(request) {
					calls += 1;
					if (calls === 1) {
						startedGoalTurn();
						await new Promise<void>((resolve, reject) => {
							if (request.signal.aborted) {
								reject(request.signal.reason ?? new Error('aborted'));
								return;
							}
							request.signal.addEventListener('abort', () => reject(request.signal.reason ?? new Error('aborted')), { once: true });
						});
					}
					return { message: { role: 'assistant', content: 'steered reply', at: Date.now() }, toolCalls: [], finish: 'stop' };
				},
			});

			const bg = kernel.ctx.goals.continueIfIdle(session.id);
			await goalStarted;
			const userResult = await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'actually check X first' });
			await bg;
			assert.strictEqual(userResult.failed, undefined);
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.status, 'active');
			assert.notStrictEqual(kernel.ctx.goals.get(session.id)?.lastStopReason, 'stopped_by_user');
		} finally {
			await kernel.dispose();
		}
	});

	test('disabling persistent mode sticks even when global default is persistent', async () => {
		const kernel = await createTestKernel({ config: { reasoningEffort: 'persistent' } });
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			assert.strictEqual(kernel.ctx.settings.get(session).reasoningEffort, 'persistent');

			const off = kernel.ctx.agent.togglePersistentMode(session.id, false);
			assert.strictEqual(off.enabled, false);
			assert.strictEqual(session.reasoningEffort, 'auto');
			assert.strictEqual(kernel.ctx.settings.get(session).reasoningEffort, 'auto');

			kernel.ctx.sessions.resetSettings(session);
			assert.strictEqual(session.effortBeforePersistent, undefined);
			assert.strictEqual(session.persistentStartedAt, undefined);
		} finally {
			await kernel.dispose();
		}
	});

	test('fork does not clone active goal or persistent timestamps', async () => {
		const kernel = await createTestKernel();
		try {
			const parent = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.agent.togglePersistentMode(parent.id, true);
			kernel.ctx.goals.create(parent.id, { objective: 'Parent only goal' });

			const forked = kernel.ctx.sessions.fork(parent.id);
			assert.strictEqual(forked.goal, undefined);
			assert.strictEqual(forked.effortBeforePersistent, undefined);
			assert.strictEqual(forked.persistentStartedAt, undefined);
			assert.strictEqual(kernel.ctx.goals.get(parent.id)?.objective, 'Parent only goal');
		} finally {
			await kernel.dispose();
		}
	});

	test('same-turn repeated blocked updates and read-only calls cannot bypass blocked audit', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(session.id, { objective: 'Audit check' });

			kernel.ctx.emit('agent/turn-start', { sessionId: session.id }, '');
			const r1 = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'Missing secret' });
			const r2 = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'missing secret' });
			const r3 = kernel.ctx.goals.updateStatus(session.id, 'blocked', { blocker: 'Missing secret!' });
			assert.strictEqual(r1.goal.blockedStreak, 1);
			assert.strictEqual(r2.goal.blockedStreak, 1);
			assert.strictEqual(r3.goal.blockedStreak, 1);
			assert.strictEqual(r3.goal.status, 'active');

			// Read-only tool calls must not reset blockedStreak.
			kernel.ctx.emit('agent/tool-result', { sessionId: session.id }, { id: 'c1', name: 'read_file', arguments: '{}' }, 'file content');
			kernel.ctx.emit('agent/turn-end', { sessionId: session.id }, { trigger: 'goal' });
			await delay(20);
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.blockedStreak, 1);
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.lastTurnResult, 'no_progress');
		} finally {
			await kernel.dispose();
		}
	});

	test('silent turns (quiet/impersonate) ignore persistent mode and active goals', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 20;
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.agent.togglePersistentMode(session.id, true);
			kernel.ctx.goals.create(session.id, { objective: 'Main goal' });
			const seen: Message[][] = [];
			useFakeModel(kernel, {
				name: 'fake',
				async chat(request) {
					seen.push(request.messages);
					return { message: { role: 'assistant', content: 'quiet answer', at: Date.now() }, toolCalls: [], finish: 'stop' };
				},
			});
			await kernel.ctx.agent.runTurn({ sessionId: session.id, text: 'side question', trigger: 'quiet' });
			await delay(60);
			const text = seen[0]?.map((m) => m.content).join('\n') ?? '';
			assert.doesNotMatch(text, /<persistent_mode>/);
			assert.doesNotMatch(text, /<goal_objective/);
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.turnsCompleted, 0);
			assert.strictEqual(kernel.ctx.goals.get(session.id)?.continuationCount, 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('stops runaway goals on no_progress_limit, continuation_limit, and stale pending cleanup', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.goals.continuationDelayMs = 5_000;
			const s1 = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			kernel.ctx.goals.create(s1.id, { objective: 'No progress loop' });
			for (let i = 0; i < GOAL_NO_PROGRESS_THRESHOLD; i++) {
				kernel.ctx.emit('agent/turn-end', { sessionId: s1.id }, { trigger: 'goal' });
			}
			await delay(30);
			assert.strictEqual(kernel.ctx.goals.get(s1.id)?.status, 'error');
			assert.strictEqual(kernel.ctx.goals.get(s1.id)?.lastStopReason, 'no_progress_limit');

			const s2 = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor());
			const g2 = kernel.ctx.goals.create(s2.id, { objective: 'Continuation cap' });
			s2.goal = { ...g2, continuationCount: DEFAULT_MAX_GOAL_CONTINUATIONS };
			kernel.ctx.sessions.save(s2);
			const continued = await kernel.ctx.goals.continueIfIdle(s2.id);
			assert.strictEqual(continued, false);
			assert.strictEqual(kernel.ctx.goals.get(s2.id)?.status, 'error');
			assert.strictEqual(kernel.ctx.goals.get(s2.id)?.lastStopReason, 'continuation_limit');

			// Non-string objective must be rejected by create_goal tool.
			await kernel.ctx.plugin(goalTools);
			const tool = kernel.ctx.tools.get('create_goal');
			assert.ok(tool);
			const bad = await tool.execute({ objective: { nested: true } }, {
				sessionId: s2.id,
				rootSessionId: s2.id,
				batch: 1,
				workspace: kernel.host.workspace(),
				policy: s2.policy,
				signal: new AbortController().signal,
				log: () => undefined,
				ask: async () => [],
				todos: () => [],
				tasks: { start: async () => { throw new Error('unused'); }, read: () => '', stop: () => false, list: () => [] },
			});
			assert.match(String(bad), /^Error:/);
		} finally {
			await kernel.dispose();
		}
	});
});
