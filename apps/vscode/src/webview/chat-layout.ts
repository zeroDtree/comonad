// SPDX-License-Identifier: AGPL-3.0-only
/** Pure layout decisions shared by the toolbar and the transcript. */
interface Box {
	width: number;
	height: number;
}

/** The element is already constrained by CSS to the viewport width. Clamp its position again
 * after measuring the actual width, including the menu's border and any scrollbar. */
export function popupBounds(view: Box, trigger: { left: number; top: number; bottom: number }, menu: Box, preferAbove = true) {
	const margin = 8;
	const gap = 6;
	const above = trigger.top - gap - margin;
	const below = view.height - trigger.bottom - gap - margin;
	const up = preferAbove ? above >= menu.height || above >= below : below < menu.height && above > below;
	const height = Math.max(0, Math.min(menu.height, up ? above : below));
	const left = Math.max(margin, Math.min(trigger.left, view.width - menu.width - margin));
	const top = Math.max(margin, Math.min(up ? trigger.top - gap - height : trigger.bottom + gap, view.height - margin - height));
	return { left, top, height };
}

interface Step {
	kind?: string;
	name?: string;
	result?: string;
	status?: string;
	plan?: unknown;
	subagentId?: string;
}

/** Rejection and interruption arrive as explicit harness messages, even with a wire status
 * of 'ok'. Keep that evidence, pending work and links to child sessions outside the fold. */
export function toolOutcome(step: Step) {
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

export function foldableStep(step: Step) {
	return step.kind === 'thought' || (
		step.kind === 'tool' && !step.plan && !step.subagentId &&
		!['agent', 'delegate', 'resume'].includes(step.name || '') && toolOutcome(step) === 'ok'
	);
}
