// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import type { PromptNotice } from './types';
import { PERSISTENT_REFRESH_INTERVAL_SECONDS, PERSISTENT_TURN_BUDGET_SECONDS } from './effort';

/**
 * Pure domain module for Persistent mode and Thread Goals (inspired by Codex's
 * `persistent_mode` and `ext/goal`). Nothing here touches a session store, filesystem, or model.
 */

export const GOAL_TOOL_NAMES = {
	create: 'create_goal',
	get: 'get_goal',
	update: 'update_goal',
} as const;

export const MAX_GOAL_OBJECTIVE_CHARS = 16_000;
export const MAX_GOAL_NOTE_CHARS = 4_000;
export const MAX_GOAL_CONTEXT_CHARS = 4_000;
export const MAX_GOAL_TOKEN_BUDGET = 1_000_000_000_000;
/** Number of consecutive turns reporting the same blocker before `blocked` is allowed. */
export const GOAL_BLOCKED_AUDIT_THRESHOLD = 3;
/** Consecutive empty responses before an active goal stops auto-continuing. */
export const GOAL_EMPTY_RESPONSE_THRESHOLD = 3;
/** Consecutive failed turns before an active goal stops auto-continuing. */
export const GOAL_FAILURE_THRESHOLD = 3;
/** Consecutive automatic goal continuations without mutating progress before stopping. */
export const GOAL_NO_PROGRESS_THRESHOLD = 6;
/** Safety cap on total automatic continuations before requiring explicit user resume. */
export const DEFAULT_MAX_GOAL_CONTINUATIONS = 100;

export const GOAL_STATUSES = [
	'active',
	'paused',
	'blocked',
	'complete',
	'budget_limited',
	'usage_limited',
	'error',
] as const;

export type GoalStatus = (typeof GOAL_STATUSES)[number];

export type GoalTurnOutcome =
	| 'progress'
	| 'no_progress'
	| 'verified_wait'
	| 'empty_response'
	| 'error'
	| 'stopped';

export interface ThreadGoal {
	goalId: string;
	objective: string;
	status: GoalStatus;
	createdAt: number;
	updatedAt: number;
	/** Optional total token budget across all turns pursuing this goal. Absent or 0 means unlimited. */
	tokenBudget?: number;
	/** Cumulative tokens consumed while this goal has been active (including delegated children). */
	tokensUsed: number;
	/** Number of automatic goal continuation turns started for this goal. */
	continuationCount: number;
	/** Total turns completed while pursuing this goal. */
	turnsCompleted: number;
	lastTurnResult?: GoalTurnOutcome;
	lastStopReason?: string;
	/** Normalized summary of the most recent blocker reported via `update_goal`. */
	lastBlocker?: string;
	/** Consecutive goal turns reporting the same blocking condition. */
	blockedStreak: number;
	/** Consecutive empty responses seen under this active goal. */
	emptyResponseStreak: number;
	/** Consecutive execution failures seen under this active goal. */
	executionFailureStreak: number;
	/** Consecutive goal continuation turns with no mutating progress. */
	noProgressStreak?: number;
	/** Whether the budget-limit steering notice has already been emitted for this goal. */
	budgetLimitReported?: boolean;
	/** True when paused explicitly by the user (button, `/goal pause`, or Stop). */
	pausedByUser?: boolean;
	completedAt?: number;
	note?: string;
}

export const PERSISTENT_MODE_INSTRUCTIONS = `## Persistent Mode

You are now in persistent mode for this session until explicitly disabled.

In persistent mode, keep working thoroughly until the user's objective is completely achieved and verified. Anticipate, identify, and perform useful follow-up steps that directly support the requested end state, without broadening scope or inventing unrelated work.

Before ending your turn, ask yourself what you would do next if the user simply replied "keep going." If that would meaningfully improve, complete, or verify the requested result and is within scope, do it now and reassess.

Follow-through rules:
- Use the current workspace and external tool output as authoritative evidence. Do not rely on memory, intent, or partial progress as proof of completion.
- If a long-running operation is active, follow it through to completion, investigate failures, and fix them where authorized.
- Treat new user messages as steering the ongoing task unless the user explicitly pauses, cancels, or replaces it.
- Keep responses concise and avoid repeating status updates, questions, or blockers already communicated unless new evidence materially changes them.
- Persistence never broadens authorization: ask or wait when an action genuinely requires user approval or external input.`;

export const PERSISTENT_TURN_BUDGET_INSTRUCTIONS = `# Persistent Time Budget

Work thoroughly within the rolling time budget below to complete and verify the task. Do not rush or stop prematurely; focus on achieving the real requested end state.`;

/** Formats the rolling persistent deadline notice (24h window, refreshed every 12h). */
export function formatPersistentBudgetContext(
	startedAt: number,
	now = Date.now(),
	budgetSeconds = PERSISTENT_TURN_BUDGET_SECONDS,
	refreshIntervalSeconds = PERSISTENT_REFRESH_INTERVAL_SECONDS,
): { anchorAt: number; text: string } {
	const safeStart = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : now;
	const refreshMs = Math.max(1, refreshIntervalSeconds) * 1000;
	const elapsed = Math.max(0, now - safeStart);
	const windows = Math.floor(elapsed / refreshMs);
	const anchorAt = safeStart + windows * refreshMs;
	const deadline = new Date(anchorAt + Math.max(1, budgetSeconds) * 1000).toISOString();
	const text = [
		PERSISTENT_TURN_BUDGET_INSTRUCTIONS,
		`The task deadline is ${deadline} (rolling ${Math.round(budgetSeconds / 3600)}h budget, refreshes every ${Math.round(refreshIntervalSeconds / 3600)}h).`,
	].join('\n\n');
	return { anchorAt, text };
}

export function isGoalStatus(value: unknown): value is GoalStatus {
	return typeof value === 'string' && (GOAL_STATUSES as readonly string[]).includes(value);
}

/** Active goals still eligible to accrue usage; only `active` triggers automatic continuation. */
export function isGoalTrackingStatus(status: GoalStatus): boolean {
	return status === 'active' || status === 'budget_limited';
}

export function isTerminalGoalStatus(status: GoalStatus): boolean {
	return status === 'complete';
}

export function isResumableGoalStatus(status: GoalStatus): boolean {
	return status === 'paused' || status === 'blocked' || status === 'usage_limited' || status === 'error' || status === 'budget_limited';
}

export function validateGoalObjective(objective: unknown): { ok: true; value: string } | { ok: false; error: string } {
	if (typeof objective !== 'string') {
		return { ok: false, error: 'Goal objective must be a non-empty string.' };
	}
	const trimmed = objective.trim();
	if (!trimmed) {
		return { ok: false, error: 'Goal objective cannot be empty.' };
	}
	if (trimmed.length > MAX_GOAL_OBJECTIVE_CHARS) {
		return { ok: false, error: `Goal objective exceeds maximum length of ${MAX_GOAL_OBJECTIVE_CHARS} characters.` };
	}
	return { ok: true, value: trimmed };
}

export function validateGoalTokenBudget(value: unknown): { ok: true; value: number | undefined } | { ok: false; error: string } {
	if (value === undefined || value === null) {
		return { ok: true, value: undefined };
	}
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		return { ok: false, error: 'Token budget must be a non-negative finite number.' };
	}
	const floored = Math.floor(value);
	if (floored === 0) {
		return { ok: true, value: undefined };
	}
	if (floored > MAX_GOAL_TOKEN_BUDGET) {
		return { ok: false, error: `Token budget exceeds maximum allowed value (${MAX_GOAL_TOKEN_BUDGET}).` };
	}
	return { ok: true, value: floored };
}

export function newGoalId(): string {
	return `goal-${randomUUID()}`;
}

export function createThreadGoal(
	objective: string,
	options: { tokenBudget?: number; now?: number; goalId?: string } = {},
): ThreadGoal {
	const validated = validateGoalObjective(objective);
	if (!validated.ok) {
		throw new Error(validated.error);
	}
	const budget = validateGoalTokenBudget(options.tokenBudget);
	if (!budget.ok) {
		throw new Error(budget.error);
	}
	const now = options.now ?? Date.now();
	return {
		goalId: options.goalId ?? newGoalId(),
		objective: validated.value,
		status: 'active',
		createdAt: now,
		updatedAt: now,
		...(budget.value !== undefined ? { tokenBudget: budget.value } : {}),
		tokensUsed: 0,
		continuationCount: 0,
		turnsCompleted: 0,
		blockedStreak: 0,
		emptyResponseStreak: 0,
		executionFailureStreak: 0,
	};
}

function nonNegInt(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function optString(value: unknown, limit: number): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim().slice(0, limit);
	return trimmed || undefined;
}

const GOAL_TURN_OUTCOMES: ReadonlySet<string> = new Set([
	'progress',
	'no_progress',
	'verified_wait',
	'empty_response',
	'error',
	'stopped',
]);

/** Validates a goal read back from an untrusted session JSON file. */
export function sanitizeThreadGoal(value: unknown): ThreadGoal | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	const objective = validateGoalObjective(raw.objective);
	if (!objective.ok) {
		return undefined;
	}
	const status = isGoalStatus(raw.status) ? raw.status : undefined;
	if (!status) {
		return undefined;
	}
	const goalId = optString(raw.goalId, 200);
	if (!goalId) {
		return undefined;
	}
	const createdAt = nonNegInt(raw.createdAt) || Date.now();
	const updatedAt = nonNegInt(raw.updatedAt) || createdAt;
	const rawBudget = nonNegInt(raw.tokenBudget);
	const tokenBudget = rawBudget > 0 && rawBudget <= MAX_GOAL_TOKEN_BUDGET ? rawBudget : undefined;
	const lastTurnResult =
		typeof raw.lastTurnResult === 'string' && GOAL_TURN_OUTCOMES.has(raw.lastTurnResult)
			? (raw.lastTurnResult as GoalTurnOutcome)
			: undefined;
	const lastStopReason = optString(raw.lastStopReason, 500);
	const lastBlocker = optString(raw.lastBlocker, MAX_GOAL_NOTE_CHARS);
	const note = optString(raw.note, MAX_GOAL_NOTE_CHARS);
	const completedAt = nonNegInt(raw.completedAt) || undefined;

	return {
		goalId,
		objective: objective.value,
		status,
		createdAt,
		updatedAt,
		...(tokenBudget !== undefined ? { tokenBudget } : {}),
		tokensUsed: nonNegInt(raw.tokensUsed),
		continuationCount: nonNegInt(raw.continuationCount),
		turnsCompleted: nonNegInt(raw.turnsCompleted),
		...(lastTurnResult ? { lastTurnResult } : {}),
		...(lastStopReason ? { lastStopReason } : {}),
		...(lastBlocker ? { lastBlocker } : {}),
		blockedStreak: nonNegInt(raw.blockedStreak),
		emptyResponseStreak: nonNegInt(raw.emptyResponseStreak),
		executionFailureStreak: nonNegInt(raw.executionFailureStreak),
		...(nonNegInt(raw.noProgressStreak) > 0 ? { noProgressStreak: nonNegInt(raw.noProgressStreak) } : {}),
		...(raw.budgetLimitReported === true ? { budgetLimitReported: true } : {}),
		...(raw.pausedByUser === true ? { pausedByUser: true } : {}),
		...(completedAt ? { completedAt } : {}),
		...(note ? { note } : {}),
	};
}

export function remainingGoalTokens(goal: Pick<ThreadGoal, 'tokenBudget' | 'tokensUsed'>): number | undefined {
	if (!goal.tokenBudget || goal.tokenBudget <= 0) {
		return undefined;
	}
	return Math.max(0, goal.tokenBudget - goal.tokensUsed);
}

export function isGoalBudgetExceeded(goal: Pick<ThreadGoal, 'tokenBudget' | 'tokensUsed'>): boolean {
	return Boolean(goal.tokenBudget && goal.tokenBudget > 0 && goal.tokensUsed >= goal.tokenBudget);
}

/** Normalizes a blocker description so equivalent rewordings count toward the same streak. */
export function normalizeBlockerKey(blocker: string | undefined): string {
	return (blocker ?? '')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.replace(/[^\p{L}\p{N}\s:/._-]/gu, '')
		.trim()
		.slice(0, 300);
}

function formatBudgetLines(goal: ThreadGoal): string {
	const remaining = remainingGoalTokens(goal);
	if (goal.tokenBudget && goal.tokenBudget > 0) {
		return [
			`- Tokens used: ${goal.tokensUsed}`,
			`- Token budget: ${goal.tokenBudget}`,
			`- Tokens remaining: ${remaining ?? 0}`,
		].join('\n');
	}
	return `- Tokens used: ${goal.tokensUsed}\n- Token budget: unlimited`;
}

export function formatGoalUsageReport(goal: ThreadGoal): string | undefined {
	if (!goal.tokenBudget || goal.tokenBudget <= 0) {
		return undefined;
	}
	const remaining = remainingGoalTokens(goal) ?? 0;
	return `Goal token usage: ${goal.tokensUsed} / ${goal.tokenBudget} tokens (${remaining} remaining).`;
}

export function formatGoalStatusLabel(status: GoalStatus): string {
	switch (status) {
		case 'active':
			return 'Active';
		case 'paused':
			return 'Paused';
		case 'blocked':
			return 'Blocked';
		case 'complete':
			return 'Complete';
		case 'budget_limited':
			return 'Budget limit reached';
		case 'usage_limited':
			return 'Usage limit reached';
		case 'error':
			return 'Error';
	}
}

export function formatGoalSummary(goal: ThreadGoal): string {
	const lines = [
		`### Goal (${formatGoalStatusLabel(goal.status)})`,
		goal.objective,
		'',
		`- **ID**: \`${goal.goalId}\``,
		`- **Turns**: ${goal.turnsCompleted} (continuations: ${goal.continuationCount})`,
		goal.tokenBudget && goal.tokenBudget > 0
			? `- **Tokens**: ${goal.tokensUsed} / ${goal.tokenBudget} (${remainingGoalTokens(goal) ?? 0} remaining)`
			: `- **Tokens**: ${goal.tokensUsed} (unlimited)`,
	];
	if (goal.lastBlocker) {
		lines.push(`- **Last blocker**: ${goal.lastBlocker} (streak: ${goal.blockedStreak}/${GOAL_BLOCKED_AUDIT_THRESHOLD})`);
	}
	if (goal.lastStopReason) {
		lines.push(`- **Stop reason**: ${goal.lastStopReason}`);
	}
	if (goal.note) {
		lines.push(`- **Note**: ${goal.note}`);
	}
	return lines.join('\n');
}

/** Compact runtime XML block injected into the turn's runtime snapshot. */
export function buildGoalContext(goal: ThreadGoal): string {
	const truncated = goal.objective.length > MAX_GOAL_CONTEXT_CHARS;
	const objective = truncated
		? `${goal.objective.slice(0, MAX_GOAL_CONTEXT_CHARS)}\n...[truncated; call get_goal for the full objective]`
		: goal.objective;
	const budget =
		goal.tokenBudget && goal.tokenBudget > 0
			? ` tokens_used="${goal.tokensUsed}" token_budget="${goal.tokenBudget}" remaining_tokens="${remainingGoalTokens(goal) ?? 0}"`
			: ` tokens_used="${goal.tokensUsed}"`;
	return `<goal_objective id="${goal.goalId}" status="${goal.status}"${budget}>\n${objective}\n</goal_objective>`;
}

/** Compact runtime XML marker when the full `<goal_objective>` is already visible in history. */
export function buildCompactGoalContext(goal: ThreadGoal): string {
	const budget =
		goal.tokenBudget && goal.tokenBudget > 0
			? ` tokens_used="${goal.tokensUsed}" token_budget="${goal.tokenBudget}" remaining_tokens="${remainingGoalTokens(goal) ?? 0}"`
			: ` tokens_used="${goal.tokensUsed}"`;
	return `<goal_status id="${goal.goalId}" status="${goal.status}"${budget} />`;
}

/** Continuation prompt sent when the harness automatically resumes an active goal. */
export function buildGoalContinuationPrompt(goal: ThreadGoal): string {
	return `[automated runtime event] Continue working toward the active thread goal.

Use the current goal_objective context as the task to pursue. If the objective is missing or truncated, retrieve the full objective with get_goal.

Continuation behavior:
- This goal persists across turns. Ending this turn does not require shrinking the objective to what fits now.
- Keep the full objective intact. If it cannot be finished now, make concrete progress toward the real requested end state, leave the goal active, and do not redefine success around a smaller or easier task.
- Temporary rough edges are acceptable while the work is moving in the right direction. Completion still requires the requested end state to be true and verified.

Budget:
${formatBudgetLines(goal)}

Work from evidence:
Use the current workspace and external state as authoritative. Previous conversation context can help locate relevant work, but inspect the current state before relying on it. Improve, replace, or remove existing work as needed to satisfy the actual objective.

No-progress check:
- Classify the previous goal turn as progress, a verified wait, or no progress. Progress changes authoritative state, completes work, or yields evidence that changes the next action; status restatements and unexecuted plans are no progress.
- A verified wait polls a specific process, session, job, or tool handle confirmed live now. Conversation, intent, or a lock file alone is insufficient.
- Revalidate a no-progress turn and take the next available safe action. If none exists because the same genuine blocker remains, report it and leave the goal active until the blocked audit threshold is met.

Progress visibility:
If todo_write is available and the next work is meaningfully multi-step, keep the checklist current as steps complete or the next best action changes. Do not treat a checklist update as a substitute for doing the work.

Fidelity:
- Optimize each turn for movement toward the requested end state, not for the smallest stable-looking subset or easiest passing change.
- Do not substitute a narrower, safer, smaller, or easier-to-test solution because it is more likely to pass current tests.

Completion audit:
Before deciding that the goal is achieved, treat completion as unproven and verify it against the actual current state:
- Derive concrete requirements from the objective and any referenced files, plans, specifications, or user instructions.
- Preserve the original scope; do not redefine success around the work that already exists.
- For every explicit requirement, named artifact, command, test, gate, and deliverable, inspect authoritative current-state evidence (files, command output, test results, runtime behavior).
- Treat uncertain, indirect, or partial evidence as not achieved; keep working instead of marking the goal complete.
- Only when current evidence proves every requirement is satisfied, call update_goal with status "complete" so usage accounting is preserved. If the goal has a token budget, report the final consumed token budget after update_goal succeeds.

Blocked audit:
- Do not call update_goal with status "blocked" the first time a blocker appears.
- Only use status "blocked" when the same blocking condition has repeated for at least ${GOAL_BLOCKED_AUDIT_THRESHOLD} consecutive goal turns (current blocker streak: ${goal.blockedStreak}).
- Use status "blocked" only when you are truly at an impasse and cannot make meaningful progress without user input or an external-state change.
- Never use status "blocked" merely because the work is hard, slow, uncertain, incomplete, or would benefit from clarification.

Call update_goal only after the completion or blocked audit passes, or when the user explicitly requests pausing this goal. Never pause on your own initiative. Do not mark a goal complete merely because the budget is nearly exhausted or because you are stopping work.`;
}

/** Steering notice injected when the goal exhausts its configured token budget. */
export function buildGoalBudgetLimitNotice(goal: ThreadGoal): string {
	return [
		'<goal_budget_limit>',
		'The active thread goal has reached its configured token budget.',
		formatBudgetLines(goal),
		'Wrap up immediately: summarize what has been completed, verified evidence, and any remaining work.',
		'Do NOT mark the goal complete unless every requirement is already verified against current evidence.',
		'Automatic goal continuation is paused until the user raises the budget or resumes the goal.',
		'</goal_budget_limit>',
	].join('\n');
}

/** Steering notice emitted when the user edits an active goal objective. */
export function buildGoalObjectiveUpdatedNotice(goal: ThreadGoal): string {
	return [
		'<goal_objective_updated>',
		'The thread goal objective was updated by the user. Call get_goal if needed and align ongoing work with the updated objective:',
		buildGoalContext(goal),
		'</goal_objective_updated>',
	].join('\n');
}

/** Notice card rendered in the chat UI for an automatic goal continuation turn. */
export function formatGoalNoticeCard(goal: ThreadGoal, title = 'Goal continuation'): PromptNotice {
	const kind =
		goal.status === 'complete'
			? 'accepted'
			: goal.status === 'paused'
				? 'paused'
				: goal.status === 'blocked'
					? 'blocked'
					: goal.status === 'budget_limited' || goal.status === 'usage_limited' || goal.status === 'error'
						? 'interrupted'
						: 'running';
	const budget =
		goal.tokenBudget && goal.tokenBudget > 0
			? ` · ${goal.tokensUsed}/${goal.tokenBudget} tokens`
			: goal.tokensUsed > 0
				? ` · ${goal.tokensUsed} tokens`
				: '';
	return {
		title,
		counts: { [kind]: 1 },
		items: [
			{
				id: goal.goalId,
				role: 'goal',
				title: goal.objective.length > 160 ? `${goal.objective.slice(0, 159)}…` : goal.objective,
				kind,
				detail: `Turn ${goal.turnsCompleted + 1}${budget}`,
			},
		],
	};
}
