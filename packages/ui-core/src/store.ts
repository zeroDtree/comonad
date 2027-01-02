// SPDX-License-Identifier: AGPL-3.0-only
import type { ConnectionState } from './event-stream';
import type {
	ActiveSessionDetail,
	BootstrapInfo,
	CommandSuggestion,
	FileChangeItem,
	GitStatusInfo,
	LogEntry,
	McpServerStatus,
	ModelChoice,
	PendingApproval,
	PendingQuestion,
	ProviderRow,
	RightTab,
	SessionSummary,
	SettingsLayersPayload,
	SettingsPayload,
	SettingsScope,
	SettingsTab,
	SidebarView,
	SkillIssue,
	SkillItem,
	StreamEvent,
	SubagentSessionView,
	TaskItem,
	ThemePreference,
	ToastMessage,
	ToolLayoutEntry,
	TraceEntry,
	TurnItem,
	TurnStep,
	TurnsPage,
	WaitingCounts,
} from './types';

export interface LiveTurnBuffer {
	sessionId: string;
	turnId: string;
	prompt: string;
	steps: TurnStep[];
	startedAt: number;
}

export interface ViewerTarget {
	path: string;
	content?: string;
	binary?: boolean;
	url?: string;
	truncated?: boolean;
	line?: number;
}

export interface AppSnapshot {
	connection: ConnectionState;
	bootstrap: BootstrapInfo | null;
	sessions: SessionSummary[];
	historyScope: 'workspace' | 'all';
	activeSessionId: string | null;
	activeSession: ActiveSessionDetail | null;
	turns: TurnItem[];
	turnsHasMore: boolean;
	turnsTotal: number;
	summary?: TurnsPage['summary'];
	quietReplies: TurnsPage['quietReplies'];
	liveTurn: LiveTurnBuffer | null;
	approvals: PendingApproval[];
	questions: PendingQuestion[];
	waiting: Record<string, WaitingCounts>;
	changes: FileChangeItem[];
	files: string[];
	git: GitStatusInfo;
	tasks: TaskItem[];
	skills: SkillItem[];
	skillIssues: SkillIssue[];
	commands: CommandSuggestion[];
	models: ModelChoice[];
	providers: ProviderRow[];
	mcpServers: McpServerStatus[];
	settings: SettingsPayload | null;
	settingsLayers: SettingsLayersPayload | null;
	settingsTab: SettingsTab;
	settingsScope: SettingsScope;
	pluginTree: { rows: unknown[]; states: unknown[]; bundled: unknown[] } | null;
	promptsData: { scope: string; blocks: unknown; prompts: unknown } | null;
	toolsData: ToolLayoutEntry[];
	subagentView: SubagentSessionView | null;
	taskGraphOpen: boolean;
	taskGraphData: Record<string, unknown> | null;
	deleteMode: boolean;
	selectedDeleteTurn: number | null;
	diffMode: 'unified' | 'split';
	dirPickerOpen: boolean;
	traces: TraceEntry[];
	logs: LogEntry[];
	viewer: ViewerTarget | null;
	// UI chrome state
	theme: ThemePreference;
	sidebarView: SidebarView;
	sidebarOpen: boolean;
	sidebarWidth: number;
	rightOpen: boolean;
	rightWidth: number;
	rightTab: RightTab;
	settingsOpen: boolean;
	paletteOpen: boolean;
	toasts: ToastMessage[];
}

export type StoreListener = () => void;

export function createInitialSnapshot(): AppSnapshot {
	return {
		connection: 'connecting',
		bootstrap: null,
		sessions: [],
		historyScope: 'workspace',
		activeSessionId: null,
		activeSession: null,
		turns: [],
		turnsHasMore: false,
		turnsTotal: 0,
		quietReplies: [],
		liveTurn: null,
		approvals: [],
		questions: [],
		waiting: {},
		changes: [],
		files: [],
		git: { isRepo: false, branch: '', changes: [] },
		tasks: [],
		skills: [],
		skillIssues: [],
		commands: [],
		models: [],
		providers: [],
		mcpServers: [],
		settings: null,
		settingsLayers: null,
		settingsTab: 'models',
		settingsScope: 'user',
		pluginTree: null,
		promptsData: null,
		toolsData: [],
		subagentView: null,
		taskGraphOpen: false,
		taskGraphData: null,
		deleteMode: false,
		selectedDeleteTurn: null,
		diffMode: 'unified',
		dirPickerOpen: false,
		traces: [],
		logs: [],
		viewer: null,
		theme: 'system',
		sidebarView: 'sessions',
		sidebarOpen: true,
		sidebarWidth: 276,
		rightOpen: false,
		rightWidth: 560,
		rightTab: 'changes',
		settingsOpen: false,
		paletteOpen: false,
		toasts: [],
	};
}

export class ComonadStore {
	private state: AppSnapshot = createInitialSnapshot();
	private readonly listeners = new Set<StoreListener>();
	private toastSeq = 0;

	readonly subscribe = (listener: StoreListener): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	readonly getSnapshot = (): AppSnapshot => this.state;

	update(patch: Partial<AppSnapshot>): void {
		this.state = { ...this.state, ...patch };
		for (const listener of this.listeners) {
			listener();
		}
	}

	pushToast(kind: ToastMessage['kind'], text: string): void {
		const id = `t-${++this.toastSeq}`;
		this.update({ toasts: [...this.state.toasts.slice(-4), { id, kind, text }] });
		setTimeout(() => this.dismissToast(id), 4_000);
	}

	dismissToast(id: string): void {
		this.update({ toasts: this.state.toasts.filter(item => item.id !== id) });
	}

	applyEvent(event: StreamEvent): void {
		const s = this.state;
		switch (event.type) {
			case 'decision.counts':
				if (event.waiting) {
					this.update({ waiting: event.waiting });
				}
				return;
			case 'turn.start':
				if (event.sessionId === s.activeSessionId) {
					this.update({
						liveTurn: {
							sessionId: event.sessionId!,
							turnId: event.turnId ?? '',
							prompt: event.text ?? '',
							steps: [],
							startedAt: Date.now(),
						},
					});
				}
				this.update({
					sessions: s.sessions.map(item =>
						item.id === event.sessionId ? { ...item, running: true } : item,
					),
				});
				return;
			case 'turn.delta': {
				if (event.sessionId !== s.activeSessionId || !event.text) {
					return;
				}
				const live = s.liveTurn ?? {
					sessionId: event.sessionId!,
					turnId: event.turnId ?? '',
					prompt: '',
					steps: [],
					startedAt: Date.now(),
				};
				const steps = [...live.steps];
				const last = steps[steps.length - 1];
				if (last && last.kind === 'text') {
					steps[steps.length - 1] = { ...last, text: (last.text ?? '') + event.text };
				} else {
					steps.push({ kind: 'text', text: event.text, at: Date.now() });
				}
				this.update({ liveTurn: { ...live, steps } });
				return;
			}
			case 'reasoning.delta': {
				if (event.sessionId !== s.activeSessionId || !event.text) {
					return;
				}
				const live = s.liveTurn ?? {
					sessionId: event.sessionId!,
					turnId: event.turnId ?? '',
					prompt: '',
					steps: [],
					startedAt: Date.now(),
				};
				const steps = [...live.steps];
				const last = steps[steps.length - 1];
				if (last && last.kind === 'thought') {
					steps[steps.length - 1] = { ...last, text: (last.text ?? '') + event.text };
				} else {
					steps.push({ kind: 'thought', text: event.text, at: Date.now() });
				}
				this.update({ liveTurn: { ...live, steps } });
				return;
			}
			case 'tool.started': {
				if (event.sessionId !== s.activeSessionId) {
					return;
				}
				const live = s.liveTurn ?? {
					sessionId: event.sessionId!,
					turnId: event.turnId ?? '',
					prompt: '',
					steps: [],
					startedAt: Date.now(),
				};
				this.update({
					liveTurn: {
						...live,
						steps: [...live.steps, {
							kind: 'tool',
							id: event.callId,
							name: event.name,
							args: event.args,
							status: 'running',
							at: Date.now(),
						}],
					},
				});
				return;
			}
			case 'tool.completed': {
				if (event.sessionId !== s.activeSessionId || !s.liveTurn) {
					return;
				}
				const steps = s.liveTurn.steps.map(step =>
					step.kind === 'tool' && step.id === event.callId
						? { ...step, result: event.output, status: 'done' }
						: step,
				);
				this.update({ liveTurn: { ...s.liveTurn, steps } });
				return;
			}
			case 'tool.denied': {
				if (event.sessionId !== s.activeSessionId || !s.liveTurn) {
					return;
				}
				const steps = s.liveTurn.steps.map(step =>
					step.kind === 'tool' && step.id === event.callId
						? { ...step, result: event.reason ?? 'Denied', status: 'denied' }
						: step,
				);
				this.update({ liveTurn: { ...s.liveTurn, steps } });
				return;
			}
			case 'turn.end':
				if (event.sessionId === s.activeSessionId) {
					this.update({ liveTurn: null });
				}
				this.update({
					sessions: s.sessions.map(item =>
						item.id === event.sessionId ? { ...item, running: false, updatedAt: Date.now() } : item,
					),
				});
				return;
			case 'approval.request':
				if (event.id && event.sessionId) {
					const next: PendingApproval = {
						id: event.id,
						sessionId: event.sessionId,
						turnId: event.turnId ?? '',
						reason: event.reason ?? '',
						rule: event.rule,
						createdAt: Date.now(),
						calls: event.calls ?? [],
					};
					this.update({
						approvals: [...s.approvals.filter(item => item.id !== next.id), next],
					});
				}
				return;
			case 'approval.decided':
				this.update({ approvals: s.approvals.filter(item => item.id !== event.id) });
				return;
			case 'question.request':
				if (event.id && event.sessionId) {
					const next: PendingQuestion = {
						id: event.id,
						sessionId: event.sessionId,
						turnId: event.turnId ?? '',
						question: event.question ?? '',
						options: event.options,
						multi: Boolean(event.multi),
						createdAt: Date.now(),
					};
					this.update({
						questions: [...s.questions.filter(item => item.id !== next.id), next],
					});
				}
				return;
			case 'question.answered':
				this.update({ questions: s.questions.filter(item => item.id !== event.id) });
				return;
			case 'todos.updated':
				if (event.sessionId === s.activeSessionId && s.activeSession && event.todos) {
					this.update({ activeSession: { ...s.activeSession, todos: event.todos } });
				}
				return;
			case 'session.deleted':
				this.update({
					sessions: s.sessions.filter(item => item.id !== event.sessionId),
					activeSessionId: s.activeSessionId === event.sessionId ? null : s.activeSessionId,
				});
				return;
			default:
				return;
		}
	}
}
