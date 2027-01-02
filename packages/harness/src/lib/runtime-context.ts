// SPDX-License-Identifier: AGPL-3.0-only
import { MAX_GOAL_CONTEXT_CHARS, type ThreadGoal } from './goals';
import type { Message, ModelContext, RuntimeSnapshot } from './types';

/**
 * Pure helpers that inspect the uncompacted visible runtime snapshots so heavy or static runtime
 * blocks (persistent mode instructions, rolling time budget, Plan guidance, goal objectives,
 * unchanged todo lists and task boards) are only injected on first switch/enable, on change, or
 * after compaction drops the earlier snapshot from visible history.
 */

export const PERSISTENT_OFF_MARKER = 'Persistent mode: off.';
export const TODO_UNCHANGED_MARKER = 'Todo list unchanged.';
export const TASK_GRAPH_UNCHANGED_MARKER = 'Task graph unchanged.';

const PLAN_MODE_MARKER = 'This is Plan mode';
const GOAL_OBJECTIVE_PATTERN = /<goal_objective id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/goal_objective>/;

/** Returns the runtime snapshot texts visible after `covers` in transcript order. */
export function visibleRuntimeTexts(
	transcript: readonly Message[],
	runtime: readonly RuntimeSnapshot[] | undefined,
	covers = 0,
	excludeAt?: number,
): string[] {
	if (!runtime?.length) {
		return [];
	}
	const byAt = new Map(runtime.map((entry) => [entry.at, entry.text]));
	const from = Math.max(0, Math.min(covers, transcript.length));
	const texts: string[] = [];
	for (let index = from; index < transcript.length; index += 1) {
		const message = transcript[index]!;
		if (message.role !== 'user' || typeof message.at !== 'number' || message.at === excludeAt) {
			continue;
		}
		const text = byAt.get(message.at);
		if (text) {
			texts.push(text);
		}
	}
	return texts;
}

/** True when the full `<persistent_mode>` instructions should be injected on this turn. */
export function shouldInjectPersistentMode(previous: readonly string[]): boolean {
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		if (text.includes(PERSISTENT_OFF_MARKER)) {
			return true;
		}
		if (text.includes('<persistent_mode>')) {
			return false;
		}
	}
	return true;
}

/** True when the persistent mode was active in the most recent visible runtime snapshot. */
export function wasPersistentModeActive(previous: readonly string[]): boolean {
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		if (text.includes(PERSISTENT_OFF_MARKER)) {
			return false;
		}
		if (text.includes('<persistent_mode>')) {
			return true;
		}
	}
	return false;
}

/** True when the rolling `# Persistent Time Budget` block should be injected (first enable or refreshed deadline). */
export function shouldInjectPersistentBudget(previous: readonly string[], budgetText: string): boolean {
	const deadline = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\b/.exec(budgetText)?.[0];
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		if (text.includes(PERSISTENT_OFF_MARKER)) {
			return true;
		}
		if (text.includes('# Persistent Time Budget')) {
			return deadline ? !text.includes(deadline) : false;
		}
	}
	return true;
}

/** True when the exact full Plan-mode guidance is already active and visible without interruption. */
export function shouldCompactPlanGuidance(previous: readonly string[], fullPlanGuidance: string): boolean {
	if (!previous.length || !fullPlanGuidance) {
		return false;
	}
	// Strip the trailing "This runtime state applies..." line for comparison so only the Plan rules matter.
	const rulesCore = fullPlanGuidance.split('\n\n').slice(0, -1).join('\n\n').trim();
	if (!rulesCore) {
		return false;
	}
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		if (!text.includes(PLAN_MODE_MARKER)) {
			return false;
		}
		if (text.includes(rulesCore)) {
			return true;
		}
	}
	return false;
}

/** True when the full `<goal_objective>` for this exact goal id and objective text is already visible. */
export function hasVisibleGoalObjective(previous: readonly string[], goal: Pick<ThreadGoal, 'goalId' | 'objective'>): boolean {
	const expectedBody =
		goal.objective.length > MAX_GOAL_CONTEXT_CHARS
			? `${goal.objective.slice(0, MAX_GOAL_CONTEXT_CHARS)}\n...[truncated; call get_goal for the full objective]`
			: goal.objective;
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		if (text.includes('<goal_objective_updated>')) {
			return false;
		}
		const match = GOAL_OBJECTIVE_PATTERN.exec(text);
		if (match) {
			return match[1] === goal.goalId && match[2] === expectedBody;
		}
	}
	return false;
}

const ORCHESTRATOR_HEADERS = [
	'Current task graph:\n',
	'Scheduler: ',
	'Unread task updates:\n',
	'Recent coordination messages:\n',
] as const;

const NEXT_RUNTIME_SECTION_PATTERN =
	/^(?:<persistent_mode>|# Persistent Time Budget|Persistent mode: off\.|<goal_objective |<goal_status |<goal_budget_limit>|Context:\n)/;

function extractOrchestratorState(text: string): string | undefined {
	const sections = text.split('\n\n');
	const start = sections.findIndex((section) =>
		ORCHESTRATOR_HEADERS.some((header) => section.startsWith(header)),
	);
	if (start === -1) {
		return undefined;
	}
	const collected: string[] = [];
	for (let index = start; index < sections.length; index += 1) {
		const section = sections[index]!;
		if (index > start && NEXT_RUNTIME_SECTION_PATTERN.test(section)) {
			break;
		}
		collected.push(section);
	}
	return collected.join('\n\n');
}

/** True when the exact formatted todo block matches the latest visible todo snapshot. */
export function isTodoBlockUnchanged(previous: readonly string[], formattedTodos: string): boolean {
	if (!formattedTodos) {
		return false;
	}
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		const sections = text.split('\n\n');
		if (sections.includes(TODO_UNCHANGED_MARKER)) {
			continue;
		}
		const todoSection = sections.find((section) => /^(?:\[[ x>]\] |\(todo list cleared\))/.test(section));
		if (todoSection !== undefined) {
			return todoSection === formattedTodos;
		}
	}
	return false;
}

/** True when the exact orchestrator state matches the latest visible task-graph snapshot. */
export function isOrchestratorStateUnchanged(previous: readonly string[], state: string): boolean {
	if (!state) {
		return false;
	}
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const text = previous[index]!;
		const sections = text.split('\n\n');
		if (sections.includes(TASK_GRAPH_UNCHANGED_MARKER)) {
			continue;
		}
		const extracted = extractOrchestratorState(text);
		if (extracted !== undefined) {
			return extracted === state;
		}
	}
	return false;
}

/** True when a frozen runtime snapshot at `anchor.at` differs from the current turn's mode/trigger. */
export function runtimeSnapshotNeedsRefresh(
	existingText: string,
	nextText: string,
	trigger: string | undefined,
): boolean {
	if (trigger === 'impersonate' && !existingText.includes('This is an impersonation:')) {
		return true;
	}
	if (trigger === 'quiet' && !existingText.includes('This is a quiet turn:')) {
		return true;
	}
	const modeLine = (text: string): string =>
		text
			.split('\n')
			.find((line) => line.startsWith('Mode: ')) ?? '';
	const beforeMode = modeLine(existingText);
	const afterMode = modeLine(nextText);
	return Boolean(afterMode && beforeMode !== afterMode);
}

/** Convenience wrapper extracting visible runtime texts directly from session-like fields. */
export function sessionVisibleRuntimeTexts(
	session: { transcript: readonly Message[]; runtime?: readonly RuntimeSnapshot[]; modelContext?: ModelContext },
	excludeAt?: number,
): string[] {
	return visibleRuntimeTexts(session.transcript, session.runtime, session.modelContext?.covers ?? 0, excludeAt);
}
