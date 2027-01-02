// SPDX-License-Identifier: AGPL-3.0-only
import type { TurnStep } from './types';

export type ToolOutcome = 'running' | 'ok' | 'denied' | 'stopped' | 'error';

/** Rejection and interruption arrive as explicit harness messages, even with a wire status of 'ok'. */
export function toolOutcome(step: Pick<TurnStep, 'result' | 'status'>): ToolOutcome {
	if (step.result === undefined) {
		return 'running';
	}
	if (step.result.startsWith('Rejected:')) {
		return 'denied';
	}
	if (step.result.startsWith('Stopped by the user.')) {
		return 'stopped';
	}
	return step.status === 'error' || step.result.startsWith('Error:') ? 'error' : 'ok';
}

export function foldableStep(step: Pick<TurnStep, 'kind' | 'name' | 'result' | 'status' | 'subagentId'> & { plan?: unknown }): boolean {
	return step.kind === 'thought' || (
		step.kind === 'tool'
		&& !step.plan
		&& !step.subagentId
		&& !['agent', 'delegate', 'resume'].includes(step.name || '')
		&& toolOutcome(step) === 'ok'
	);
}
