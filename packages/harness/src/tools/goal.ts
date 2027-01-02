// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'cordis';
import {
	GOAL_TOOL_NAMES,
	formatGoalUsageReport,
	remainingGoalTokens,
} from '../lib/goals';
import { objectSchema } from '../lib/types';

/** Model-facing tools for persisted thread goals (`create_goal`, `get_goal`, `update_goal`). */
export function goalTools(ctx: Context): void {
	ctx.tools.register({
		name: GOAL_TOOL_NAMES.create,
		description:
			'Create a persisted goal for this root session so work automatically continues across turns until the full objective is verified complete (or until paused, blocked after 3 consecutive turns with the same blocker, or budget-limited).',
		capability: 'ro',
		serial: true,
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema(
			{
				objective: {
					type: 'string',
					description: 'Clear, complete objective to pursue across turns.',
				},
				token_budget: {
					type: 'number',
					description: 'Optional total token budget for this goal across all turns. Omit or pass 0 for unlimited.',
				},
			},
			['objective'],
		),
		async execute(args, toolCtx) {
			if (toolCtx.rootSessionId && toolCtx.rootSessionId !== toolCtx.sessionId) {
				return 'Error: create_goal is only available on the root session.';
			}
			const { objective, token_budget } = (args ?? {}) as { objective?: unknown; token_budget?: unknown };
			if (typeof objective !== 'string') {
				return 'Error: objective must be a non-empty string.';
			}
			try {
				const goal = ctx.goals.create(toolCtx.sessionId, {
					objective,
					tokenBudget: typeof token_budget === 'number' ? token_budget : undefined,
				});
				return JSON.stringify({
					goal,
					remainingTokens: remainingGoalTokens(goal) ?? null,
					completionBudgetReport: null,
				});
			} catch (error) {
				return `Error: ${error instanceof Error ? error.message : String(error)}`;
			}
		},
	});

	ctx.tools.register({
		name: GOAL_TOOL_NAMES.get,
		description:
			'Read the current persisted goal for this session, including objective, status, token usage, remaining budget, and blocker streak.',
		capability: 'ro',
		serial: true,
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema({}),
		async execute(_args, toolCtx) {
			if (toolCtx.rootSessionId && toolCtx.rootSessionId !== toolCtx.sessionId) {
				return 'Error: get_goal is only available on the root session.';
			}
			const goal = ctx.goals.get(toolCtx.sessionId);
			return JSON.stringify({
				goal: goal ?? null,
				remainingTokens: goal ? (remainingGoalTokens(goal) ?? null) : null,
				completionBudgetReport: goal?.status === 'complete' ? (formatGoalUsageReport(goal) ?? null) : null,
			});
		},
	});

	ctx.tools.register({
		name: GOAL_TOOL_NAMES.update,
		description:
			'Update the active goal status. Call with "complete" only after current-state evidence proves every requirement is met. Call with "blocked" only when the same blocker has persisted for 3 consecutive goal turns. Call with "paused" only when the user explicitly requests pausing.',
		capability: 'ro',
		serial: true,
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema(
			{
				status: {
					type: 'string',
					enum: ['complete', 'blocked', 'paused'],
					description: 'New goal status.',
				},
				blocker: {
					type: 'string',
					description: 'Concrete blocking condition when requesting status "blocked".',
				},
				note: {
					type: 'string',
					description: 'Optional concise status note.',
				},
			},
			['status'],
		),
		async execute(args, toolCtx) {
			if (toolCtx.rootSessionId && toolCtx.rootSessionId !== toolCtx.sessionId) {
				return 'Error: update_goal is only available on the root session.';
			}
			const { status, blocker, note } = (args ?? {}) as {
				status?: 'complete' | 'blocked' | 'paused';
				blocker?: string;
				note?: string;
			};
			if (status !== 'complete' && status !== 'blocked' && status !== 'paused') {
				return 'Error: status must be one of "complete", "blocked", or "paused".';
			}
			try {
				const outcome = ctx.goals.updateStatus(toolCtx.sessionId, status, {
					blocker: typeof blocker === 'string' ? blocker : undefined,
					note: typeof note === 'string' ? note : undefined,
				});
				return JSON.stringify({
					goal: outcome.goal,
					remainingTokens: outcome.remainingTokens ?? null,
					completionBudgetReport: outcome.completionBudgetReport ?? null,
					...(outcome.auditWarning ? { auditWarning: outcome.auditWarning } : {}),
				});
			} catch (error) {
				return `Error: ${error instanceof Error ? error.message : String(error)}`;
			}
		},
	});
}
goalTools.inject = ['tools', 'goals'];
