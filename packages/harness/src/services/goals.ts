// SPDX-License-Identifier: AGPL-3.0-only
import { Service, type Context } from 'cordis';
import {
	GOAL_BLOCKED_AUDIT_THRESHOLD,
	GOAL_EMPTY_RESPONSE_THRESHOLD,
	GOAL_FAILURE_THRESHOLD,
	GOAL_NO_PROGRESS_THRESHOLD,
	DEFAULT_MAX_GOAL_CONTINUATIONS,
	buildGoalBudgetLimitNotice,
	buildGoalContext,
	buildGoalContinuationPrompt,
	buildGoalObjectiveUpdatedNotice,
	createThreadGoal,
	formatGoalNoticeCard,
	formatGoalUsageReport,
	isGoalBudgetExceeded,
	isGoalTrackingStatus,
	isTerminalGoalStatus,
	normalizeBlockerKey,
	remainingGoalTokens,
	validateGoalObjective,
	validateGoalTokenBudget,
	type GoalStatus,
	type ThreadGoal,
} from '../lib/goals';
import { KeyedMutex } from '../lib/locks';
import { inWorkspace, type Session } from './sessions';
import { SessionOwnershipError } from './session-ownership';

/**
 * Owns persisted thread goals, token accounting (including delegated subagents),
 * blocked/failure/empty-response audit guards, and automatic cross-turn continuation.
 */

declare module 'cordis' {
	interface Context {
		goals: Goals;
	}
}

export interface GoalSetInput {
	objective?: string;
	/** Pass `null` or `0` to clear the budget (unlimited). */
	tokenBudget?: number | null;
	status?: GoalStatus;
	note?: string;
	blocker?: string;
	/** Bypass the 3-turn blocked audit threshold (used by explicit user/host overrides). */
	force?: boolean;
}

export interface GoalUpdateOutcome {
	goal: ThreadGoal;
	remainingTokens?: number;
	completionBudgetReport?: string;
	/** Set when an audit guard prevented the requested status change. */
	auditWarning?: string;
}

interface TurnTracker {
	goalId: string;
	trigger?: string;
	toolExecutions: number;
	hadProgress: boolean;
	blockerReportedThisTurn?: string;
	tokensThisTurn: number;
	inPlanMode: boolean;
}

const DEFAULT_CONTINUATION_DELAY_MS = 500;
const MUTATING_TOOLS = new Set([
	'write_file',
	'edit_text',
	'edit_ranges',
	'run_shell',
	'run_shell_test',
	'start_shell',
	'task_graph',
	'delegate',
	'resume',
	'write_plan',
	'edit_plan',
	'create_goal',
]);

export class Goals extends Service {
	static inject = ['host', 'sessions', 'settings', 'audit', 'log'];

	/** Debounce before auto-continuing an active goal; test seam so tests do not sleep long. */
	continuationDelayMs = DEFAULT_CONTINUATION_DELAY_MS;

	private readonly timers = new Map<string, NodeJS.Timeout>();
	private readonly continuing = new Set<string>();
	private readonly trackers = new Map<string, TurnTracker>();
	private readonly locks = new KeyedMutex();
	private readonly deleted = new Set<string>();
	private disposed = false;

	constructor(ctx: Context) {
		super(ctx, 'goals');
		ctx.effect(() => () => {
			this.disposed = true;
			for (const timer of this.timers.values()) {
				clearTimeout(timer);
			}
			this.timers.clear();
		});

		ctx.on('agent/turn-start', (ref) => {
			this.cancelTimer(ref.sessionId);
			const session = this.session(ref.sessionId);
			if (!session || session.parentId || session.subagent) {
				return;
			}
			const trigger = this.ctx.get('agent')?.runningTrigger(ref.sessionId);
			if (trigger === 'quiet' || trigger === 'impersonate') {
				return;
			}
			const goal = session.goal;
			if (!goal || !isGoalTrackingStatus(goal.status)) {
				return;
			}
			this.trackers.set(ref.sessionId, {
				goalId: goal.goalId,
				trigger,
				toolExecutions: 0,
				hadProgress: false,
				tokensThisTurn: 0,
				inPlanMode: session.policy.workMode === 'plan',
			});
		});

		ctx.on('agent/tokens', (_ref, detail) => {
			if (detail.tokens <= 0) {
				return;
			}
			this.recordTokens(detail.rootSessionId, detail.tokens);
		});

		ctx.on('agent/tool-result', (ref, call, output) => {
			const tracker = this.trackers.get(ref.sessionId);
			if (!tracker) {
				return;
			}
			// Do not count `update_goal` or `get_goal` calls alone as task progress.
			if (call.name === 'get_goal' || call.name === 'update_goal') {
				return;
			}
			tracker.toolExecutions += 1;
			const failed = output.startsWith('Error:') || output.startsWith('Denied:');
			if (!failed && MUTATING_TOOLS.has(call.name)) {
				tracker.hadProgress = true;
			}
		});

		ctx.on('agent/turn-end', (ref, detail) => {
			void this.handleTurnEnd(ref.sessionId, detail).catch((error) => this.reportError('turn-end', error));
		});

		ctx.on('sessions/deleted', (id) => {
			this.deleted.add(id);
			this.cancelTimer(id);
			this.trackers.delete(id);
		});
	}

	private reportError(stage: string, error: unknown): void {
		if (!this.disposed) {
			this.ctx.log.message(`goals ${stage}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private session(sessionId: string): Session | undefined {
		if (this.disposed || this.deleted.has(sessionId)) {
			return undefined;
		}
		return this.ctx.get('agent')?.liveSession(sessionId) ?? this.ctx.sessions.get(sessionId);
	}

	private requireRoot(sessionId: string): Session {
		const session = this.session(sessionId);
		if (!session) {
			throw new Error(`Unknown session ${sessionId}`);
		}
		if (session.parentId || session.subagent) {
			throw new Error('Goals can only be managed on a root session.');
		}
		return session;
	}

	private save(session: Session): void {
		if (this.disposed || this.deleted.has(session.id)) {
			return;
		}
		// When the root session is idle (e.g. a background subagent reported token usage), merge
		// only `goal` onto the latest session object so concurrent Runs/inbox updates are never clobbered.
		let target = session;
		if (!this.ctx.get('agent')?.liveSession(session.id)) {
			const current = this.ctx.sessions.get(session.id);
			if (current) {
				current.goal = session.goal;
				target = current;
			}
		}
		this.ctx.sessions.save(target);
	}

	private cancelTimer(sessionId: string): void {
		const timer = this.timers.get(sessionId);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(sessionId);
		}
	}

	private emitUpdated(sessionId: string, goal: ThreadGoal): void {
		if (!this.disposed && !this.deleted.has(sessionId)) {
			this.ctx.emit('goal/updated', sessionId, { ...goal });
		}
	}

	private emitCleared(sessionId: string): void {
		if (!this.disposed && !this.deleted.has(sessionId)) {
			this.ctx.emit('goal/cleared', sessionId);
		}
	}

	/** Reads the current goal for a session (or undefined if none / child session). */
	get(sessionId: string): ThreadGoal | undefined {
		const session = this.session(sessionId);
		if (!session || session.parentId || session.subagent) {
			return undefined;
		}
		return session.goal ? { ...session.goal } : undefined;
	}

	/** Returns the compact `<goal_objective>` runtime context block for the prompt builder. */
	runtimeContext(session: Session): string | undefined {
		if (session.parentId || session.subagent || !session.goal) {
			return undefined;
		}
		if (session.goal.status === 'complete') {
			return undefined;
		}
		const parts = [buildGoalContext(session.goal)];
		if (session.goal.status === 'budget_limited') {
			parts.push(buildGoalBudgetLimitNotice(session.goal));
		}
		return parts.join('\n\n');
	}

	/** Creates a fresh active goal, replacing any previous goal on the root session. */
	create(sessionId: string, input: { objective: string; tokenBudget?: number }): ThreadGoal {
		const session = this.requireRoot(sessionId);
		const previousGoalId = session.goal?.goalId;
		const goal = createThreadGoal(input.objective, { tokenBudget: input.tokenBudget });
		session.goal = goal;
		this.save(session);
		this.ctx.get('agent')?.clearPendingContext(sessionId, 'goal');
		const tracker = this.trackers.get(sessionId);
		if (tracker) {
			tracker.goalId = goal.goalId;
			tracker.blockerReportedThisTurn = undefined;
		}
		this.ctx.audit.write(sessionId, {
			kind: 'goal-created',
			goalId: goal.goalId,
			...(previousGoalId ? { previousGoalId } : {}),
			objective: goal.objective.slice(0, 500),
			...(goal.tokenBudget ? { tokenBudget: goal.tokenBudget } : {}),
		});
		this.emitUpdated(sessionId, goal);
		return { ...goal };
	}

	/** Creates or updates a goal (used by slash commands, RPCs, and UI actions). */
	set(sessionId: string, input: GoalSetInput): GoalUpdateOutcome {
		const session = this.requireRoot(sessionId);
		const existing = session.goal;
		if (!existing) {
			if (!input.objective) {
				throw new Error('No goal exists; provide an objective to create one.');
			}
			const created = this.create(sessionId, {
				objective: input.objective,
				tokenBudget: input.tokenBudget === null ? undefined : input.tokenBudget,
			});
			return {
				goal: created,
				remainingTokens: remainingGoalTokens(created),
			};
		}

		// Completed goals start fresh when a new objective is supplied.
		if (isTerminalGoalStatus(existing.status) && input.objective !== undefined && input.status === undefined) {
			const created = this.create(sessionId, {
				objective: input.objective,
				tokenBudget: input.tokenBudget === null ? undefined : input.tokenBudget,
			});
			return { goal: created, remainingTokens: remainingGoalTokens(created) };
		}

		let objectiveChanged = false;
		const next: ThreadGoal = { ...existing, updatedAt: Date.now() };
		if (input.objective !== undefined) {
			const checked = validateGoalObjective(input.objective);
			if (!checked.ok) {
				throw new Error(checked.error);
			}
			objectiveChanged = checked.value !== existing.objective;
			next.objective = checked.value;
		}
		if (input.tokenBudget !== undefined) {
			const checked = validateGoalTokenBudget(input.tokenBudget);
			if (!checked.ok) {
				throw new Error(checked.error);
			}
			if (checked.value === undefined) {
				delete next.tokenBudget;
			} else {
				next.tokenBudget = checked.value;
			}
			if (!isGoalBudgetExceeded(next) && next.status === 'budget_limited') {
				next.status = 'active';
				delete next.budgetLimitReported;
				delete next.lastStopReason;
			}
		}
		if (input.note !== undefined) {
			const trimmed = input.note.trim();
			if (trimmed) {
				next.note = trimmed.slice(0, 4_000);
			} else {
				delete next.note;
			}
		}

		let auditWarning: string | undefined;
		if (input.status !== undefined) {
			const applied = this.applyStatusTransition(sessionId, next, input.status, {
				blocker: input.blocker,
				force: input.force,
			});
			auditWarning = applied.auditWarning;
		}

		session.goal = next;
		this.save(session);
		if (next.status === 'complete' || next.status === 'paused') {
			this.ctx.get('agent')?.clearPendingContext(sessionId, 'goal');
		} else if (objectiveChanged && next.status === 'active') {
			this.ctx.get('agent')?.injectContext(sessionId, buildGoalObjectiveUpdatedNotice(next), 'goal');
		}
		this.ctx.audit.write(sessionId, {
			kind: 'goal-updated',
			goalId: next.goalId,
			status: next.status,
			objectiveChanged,
			...(auditWarning ? { auditWarning } : {}),
		});
		this.emitUpdated(sessionId, next);

		if (next.status === 'active' && !this.ctx.get('agent')?.isRunning(sessionId)) {
			this.scheduleContinuation(sessionId);
		} else if (next.status !== 'active') {
			this.cancelTimer(sessionId);
		}

		return {
			goal: { ...next },
			remainingTokens: remainingGoalTokens(next),
			completionBudgetReport: next.status === 'complete' ? formatGoalUsageReport(next) : undefined,
			...(auditWarning ? { auditWarning } : {}),
		};
	}

	/** Convenience status update used by the `update_goal` tool and UI controls. */
	updateStatus(
		sessionId: string,
		status: GoalStatus,
		options: { blocker?: string; note?: string; force?: boolean } = {},
	): GoalUpdateOutcome {
		const session = this.requireRoot(sessionId);
		if (!session.goal) {
			throw new Error('No goal is currently set for this session.');
		}
		return this.set(sessionId, {
			status,
			blocker: options.blocker,
			note: options.note,
			force: options.force,
		});
	}

	pause(sessionId: string, note?: string): GoalUpdateOutcome {
		return this.updateStatus(sessionId, 'paused', { note, force: true });
	}

	resume(sessionId: string): GoalUpdateOutcome {
		return this.updateStatus(sessionId, 'active', { force: true });
	}

	clear(sessionId: string): boolean {
		const session = this.requireRoot(sessionId);
		this.cancelTimer(sessionId);
		this.trackers.delete(sessionId);
		if (!session.goal) {
			return false;
		}
		const previousId = session.goal.goalId;
		session.goal = undefined;
		this.save(session);
		this.ctx.get('agent')?.clearPendingContext(sessionId, 'goal');
		this.ctx.audit.write(sessionId, { kind: 'goal-cleared', goalId: previousId });
		this.emitCleared(sessionId);
		return true;
	}

	/** Resumes scheduling an active goal after session reopen (when host explicitly recovers). */
	recover(sessionId: string): void {
		const session = this.session(sessionId);
		if (!session || session.parentId || session.subagent) {
			return;
		}
		if (session.goal?.status === 'active' && !this.ctx.get('agent')?.isRunning(sessionId)) {
			this.scheduleContinuation(sessionId);
		}
	}

	/** Accumulates token usage into the root session's active/budget-limited goal. */
	private recordTokens(rootSessionId: string, tokens: number): void {
		const session = this.session(rootSessionId);
		if (!session || session.parentId || session.subagent) {
			return;
		}
		const goal = session.goal;
		if (!goal || !isGoalTrackingStatus(goal.status)) {
			return;
		}
		goal.tokensUsed += Math.floor(tokens);
		goal.updatedAt = Date.now();
		const tracker = this.trackers.get(rootSessionId);
		if (tracker && tracker.goalId === goal.goalId) {
			tracker.tokensThisTurn += Math.floor(tokens);
		}

		if (isGoalBudgetExceeded(goal) && goal.status === 'active') {
			goal.status = 'budget_limited';
			goal.lastStopReason = 'token_budget_exhausted';
			if (!goal.budgetLimitReported) {
				goal.budgetLimitReported = true;
				if (this.ctx.get('agent')?.isRunning(rootSessionId)) {
					this.ctx.get('agent')?.injectContext(rootSessionId, buildGoalBudgetLimitNotice(goal), 'goal');
				}
			}
			this.cancelTimer(rootSessionId);
		}
		this.save(session);
		this.emitUpdated(rootSessionId, goal);
	}

	private applyStatusTransition(
		sessionId: string,
		goal: ThreadGoal,
		requested: GoalStatus,
		options: { blocker?: string; force?: boolean },
	): { auditWarning?: string } {
		if (requested === 'complete') {
			goal.status = 'complete';
			goal.completedAt = Date.now();
			goal.lastStopReason = 'completed';
			goal.blockedStreak = 0;
			delete goal.lastBlocker;
			delete goal.pausedByUser;
			goal.emptyResponseStreak = 0;
			goal.executionFailureStreak = 0;
			delete goal.noProgressStreak;
			return {};
		}
		if (requested === 'paused') {
			goal.status = 'paused';
			goal.pausedByUser = true;
			goal.lastStopReason = 'paused';
			return {};
		}
		if (requested === 'active') {
			// Resuming resets blocked/failure/empty/no-progress streaks for a fresh audit.
			goal.status = 'active';
			goal.blockedStreak = 0;
			goal.emptyResponseStreak = 0;
			goal.executionFailureStreak = 0;
			delete goal.noProgressStreak;
			delete goal.lastBlocker;
			delete goal.lastStopReason;
			delete goal.pausedByUser;
			delete goal.completedAt;
			if (!isGoalBudgetExceeded(goal)) {
				delete goal.budgetLimitReported;
			}
			return {};
		}
		if (requested === 'blocked') {
			const rawBlocker = options.blocker?.trim() || goal.note?.trim() || 'unspecified blocker';
			const key = normalizeBlockerKey(rawBlocker);
			const previousKey = normalizeBlockerKey(goal.lastBlocker);
			const tracker = this.trackers.get(sessionId);
			const alreadyReportedThisTurn =
				tracker && tracker.goalId === goal.goalId && tracker.blockerReportedThisTurn !== undefined;
			// Guard against the model calling `update_goal(blocked)` multiple times inside a single
			// turn to prematurely hit the 3-turn blocked audit threshold.
			if (!options.force && alreadyReportedThisTurn) {
				const sameAsTurn = normalizeBlockerKey(tracker.blockerReportedThisTurn) === key;
				if (!sameAsTurn) {
					goal.lastBlocker = rawBlocker.slice(0, 4_000);
					goal.blockedStreak = 1;
					tracker.blockerReportedThisTurn = rawBlocker;
				}
				if (goal.blockedStreak < GOAL_BLOCKED_AUDIT_THRESHOLD) {
					goal.status = 'active';
					return {
						auditWarning: `Blocker already recorded for this turn (${goal.blockedStreak}/${GOAL_BLOCKED_AUDIT_THRESHOLD} consecutive turns). Wait for the next turn before reporting again.`,
					};
				}
				goal.status = 'blocked';
				goal.lastStopReason = 'blocked';
				return {};
			}
			const sameBlocker = Boolean(previousKey) && previousKey === key;
			const nextStreak = sameBlocker ? goal.blockedStreak + 1 : 1;
			goal.lastBlocker = rawBlocker.slice(0, 4_000);
			goal.blockedStreak = nextStreak;
			if (tracker && tracker.goalId === goal.goalId) {
				tracker.blockerReportedThisTurn = rawBlocker;
			}
			if (!options.force && nextStreak < GOAL_BLOCKED_AUDIT_THRESHOLD) {
				// Keep the goal active until the same blocker repeats for 3 consecutive turns.
				goal.status = 'active';
				return {
					auditWarning: `Blocked audit threshold not yet met (${nextStreak}/${GOAL_BLOCKED_AUDIT_THRESHOLD} consecutive turns for this blocker). Leaving the goal active; revalidate and try safe next steps before marking blocked again.`,
				};
			}
			goal.status = 'blocked';
			goal.lastStopReason = 'blocked';
			return {};
		}
		goal.status = requested;
		return {};
	}

	private async handleTurnEnd(
		sessionId: string,
		detail?: {
			trigger?: string;
			stopped?: boolean;
			preempted?: boolean;
			failed?: boolean;
			error?: string;
			usageLimit?: boolean;
			emptyResponse?: boolean;
		},
	): Promise<void> {
		const tracker = this.trackers.get(sessionId);
		this.trackers.delete(sessionId);

		// A quiet side question, impersonation, or a continuation preempted by a real user steering
		// message must not pause, count, or alter the active goal.
		if (detail?.preempted || detail?.trigger === 'quiet' || detail?.trigger === 'impersonate') {
			return;
		}

		// Drop any unconsumed mid-turn budget-limit steering item so it cannot leak into a later turn.
		this.ctx.get('agent')?.clearPendingContext(sessionId, 'goal');

		const session = this.session(sessionId);
		if (!session || session.parentId || session.subagent) {
			return;
		}
		const goal = session.goal;
		if (!goal || !isGoalTrackingStatus(goal.status)) {
			return;
		}
		if (tracker && tracker.goalId !== goal.goalId) {
			return;
		}
		// Never run automatic goal continuation accounting inside Plan mode.
		if (tracker?.inPlanMode || session.policy.workMode === 'plan') {
			return;
		}

		const now = Date.now();
		goal.updatedAt = now;
		goal.turnsCompleted += 1;

		if (detail?.stopped) {
			goal.status = 'paused';
			goal.pausedByUser = true;
			goal.lastTurnResult = 'stopped';
			goal.lastStopReason = 'stopped_by_user';
			this.cancelTimer(sessionId);
			this.save(session);
			this.emitUpdated(sessionId, goal);
			return;
		}

		if (detail?.usageLimit) {
			goal.status = 'usage_limited';
			goal.lastTurnResult = 'error';
			goal.lastStopReason = 'usage_limit';
			this.cancelTimer(sessionId);
			this.save(session);
			this.emitUpdated(sessionId, goal);
			return;
		}

		if (detail?.emptyResponse) {
			goal.emptyResponseStreak += 1;
			goal.lastTurnResult = 'empty_response';
			if (goal.emptyResponseStreak >= GOAL_EMPTY_RESPONSE_THRESHOLD) {
				goal.status = 'error';
				goal.lastStopReason = 'empty_response_limit';
				this.cancelTimer(sessionId);
				this.save(session);
				this.emitUpdated(sessionId, goal);
				return;
			}
		} else {
			goal.emptyResponseStreak = 0;
		}

		if (detail?.failed) {
			goal.executionFailureStreak += 1;
			goal.lastTurnResult = 'error';
			if (goal.executionFailureStreak >= GOAL_FAILURE_THRESHOLD) {
				goal.status = 'error';
				goal.lastStopReason = detail.error ? `turn_error: ${detail.error.slice(0, 200)}` : 'turn_error';
				this.cancelTimer(sessionId);
				this.save(session);
				this.emitUpdated(sessionId, goal);
				return;
			}
		} else {
			goal.executionFailureStreak = 0;
			if (!detail?.emptyResponse) {
				goal.lastTurnResult = tracker?.hadProgress ? 'progress' : 'no_progress';
			}
		}

		// Reset blocked streak only when the model did not report a blocker and made progress.
		if (!tracker?.blockerReportedThisTurn && tracker?.hadProgress && goal.blockedStreak > 0) {
			goal.blockedStreak = 0;
			delete goal.lastBlocker;
		}

		// Stop runaway automatic continuation loops that repeatedly make no mutating progress.
		if (tracker?.hadProgress || detail?.trigger === 'normal') {
			delete goal.noProgressStreak;
		} else if (detail?.trigger === 'goal' && !detail?.failed && !detail?.emptyResponse) {
			goal.noProgressStreak = (goal.noProgressStreak ?? 0) + 1;
			if (goal.noProgressStreak >= GOAL_NO_PROGRESS_THRESHOLD) {
				goal.status = 'error';
				goal.lastStopReason = 'no_progress_limit';
				this.cancelTimer(sessionId);
				this.save(session);
				this.emitUpdated(sessionId, goal);
				return;
			}
		}

		if (isGoalBudgetExceeded(goal)) {
			goal.status = 'budget_limited';
			goal.lastStopReason = 'token_budget_exhausted';
			this.cancelTimer(sessionId);
			this.save(session);
			this.emitUpdated(sessionId, goal);
			return;
		}

		this.save(session);
		this.emitUpdated(sessionId, goal);

		if (goal.status === 'active') {
			this.scheduleContinuation(sessionId);
		}
	}

	private scheduleContinuation(sessionId: string): void {
		if (this.disposed || this.deleted.has(sessionId)) {
			return;
		}
		this.cancelTimer(sessionId);
		const timer = setTimeout(() => {
			this.timers.delete(sessionId);
			void this.continueIfIdle(sessionId).catch((error) => this.reportError('continuation', error));
		}, this.continuationDelayMs);
		timer.unref?.();
		this.timers.set(sessionId, timer);
	}

	async continueIfIdle(sessionId: string): Promise<boolean> {
		if (this.disposed || this.deleted.has(sessionId) || this.continuing.has(sessionId)) {
			return false;
		}
		return this.locks.run(sessionId, async () => {
			const agent = this.ctx.get('agent');
			if (!agent || this.disposed || this.deleted.has(sessionId)) {
				return false;
			}
			const session = this.session(sessionId);
			if (!session || session.parentId || session.subagent) {
				return false;
			}
			const goal = session.goal;
			if (!goal || goal.status !== 'active') {
				return false;
			}
			if (!this.ctx.host.trusted() || !inWorkspace(session, this.ctx.host.workspace())) {
				return false;
			}
			if (agent.isRunning(sessionId) || session.cursor || session.policy.workMode === 'plan') {
				return false;
			}
			if (isGoalBudgetExceeded(goal)) {
				goal.status = 'budget_limited';
				goal.lastStopReason = 'token_budget_exhausted';
				this.save(session);
				this.emitUpdated(sessionId, goal);
				return false;
			}
			if (goal.continuationCount >= DEFAULT_MAX_GOAL_CONTINUATIONS) {
				goal.status = 'error';
				goal.lastStopReason = 'continuation_limit';
				this.save(session);
				this.emitUpdated(sessionId, goal);
				return false;
			}

			this.continuing.add(sessionId);
			try {
				goal.continuationCount += 1;
				goal.updatedAt = Date.now();
				this.save(session);
				this.emitUpdated(sessionId, goal);

				const result = await agent.runTurn({
					sessionId,
					text: buildGoalContinuationPrompt(goal),
					trigger: 'goal',
					surface: 'system',
					notice: formatGoalNoticeCard(goal),
				});

				if (result.promptKept === false) {
					// Another turn took priority or refused it before start; roll back counter.
					const current = this.session(sessionId);
					if (current?.goal?.goalId === goal.goalId && current.goal.continuationCount > 0) {
						current.goal.continuationCount -= 1;
						this.save(current);
						this.emitUpdated(sessionId, current.goal);
					}
					return false;
				}
				return true;
			} catch (error) {
				if (this.disposed || this.deleted.has(sessionId) || error instanceof SessionOwnershipError) {
					return false;
				}
				this.reportError('continueIfIdle', error);
				return false;
			} finally {
				this.continuing.delete(sessionId);
			}
		});
	}
}

export const goalsPlugin = Goals;
