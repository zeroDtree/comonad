// SPDX-License-Identifier: AGPL-3.0-only
import type { ReasoningEffort } from './types';

/** Harness-owned long-running mode stored in `reasoningEffort`. Never sent as a wire rung. */
export const PERSISTENT_EFFORT = 'persistent';
/** Default rolling time budget shown to the model in persistent mode (24 hours). */
export const PERSISTENT_TURN_BUDGET_SECONDS = 86_400;
/** Interval after which the rolling persistent deadline refreshes (12 hours). */
export const PERSISTENT_REFRESH_INTERVAL_SECONDS = 43_200;

export function isPersistentEffort(value: unknown): boolean {
	return value === PERSISTENT_EFFORT;
}

/**
 * A persisted or hand-edited value read back as a mode or a rung; anything that is not a slug
 * is `auto`. The rung's spelling is the endpoint's, so this validates the *shape* of a word,
 * not a fixed list — `minimal` and `xhigh` are as real as `medium`.
 */
export function asReasoningEffort(value: unknown): ReasoningEffort {
	if (value === 'auto' || value === 'none' || value === PERSISTENT_EFFORT) {
		return value;
	}
	return typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value) ? value : 'auto';
}
