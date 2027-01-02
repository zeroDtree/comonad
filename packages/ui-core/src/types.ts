// SPDX-License-Identifier: AGPL-3.0-only

export interface WaitingCounts {
	approvals: number;
	questions: number;
}

export interface BootstrapInfo {
	version: string;
	workspace: string;
	trusted: boolean;
	sandbox: string;
	capabilities: string[];
	model: boolean;
	modelLabel: string;
	interactive: boolean;
	readOnly: boolean;
	interactions: 'answer' | 'none';
	waiting: Record<string, WaitingCounts>;
}

export interface SessionSummary {
	id: string;
	title: string;
	updatedAt: number;
	suspended: boolean;
	running: boolean;
	waitingApprovals: number;
	waitingQuestions: number;
	workspace?: string;
}

export interface ChoiceOption {
	id: string;
	label: string;
	description: string;
}

export interface ThinkingView {
	supported?: boolean;
	mode?: string;
	level?: string;
	efforts?: string[];
	canDisable?: boolean;
}

export interface SessionSettings {
	model: string;
	modelLabel: string;
	modelReady: boolean;
	mode: string;
	approval: string;
	approvalResponse: string;
	sandboxMode: string;
	network: boolean;
	reasoningEffort: string;
	reasoningEffortResolved?: string;
	thinking?: ThinkingView;
	contextWindow: number;
	windowTokens: number;
	modelWindow: number;
	displayForm: string;
	toolCard: string;
	autoCollapseProcess: boolean;
	promptFoldLines: number;
}

export interface ContextCard {
	used?: number;
	window?: number;
	share?: number;
	windowSource?: string;
	sessionDetail?: string;
	breakdown?: { label: string; tokens: number; share: number }[];
}

export interface TodoItem {
	status: 'pending' | 'in_progress' | 'done' | string;
	text: string;
}

export interface ActiveSessionDetail {
	id: string;
	title: string;
	updatedAt: number;
	running: boolean;
	suspended: boolean;
	pause?: Record<string, unknown>;
	card?: ContextCard | null;
	settings: SessionSettings;
	todos: TodoItem[];
	taskBoard?: Record<string, unknown>;
}

export interface TurnStep {
	kind: 'text' | 'thought' | 'tool' | 'note' | string;
	text?: string;
	id?: string;
	name?: string;
	args?: string;
	command?: string;
	description?: string;
	result?: string;
	images?: { mime?: string; data?: string; url?: string }[];
	tokens?: number;
	subagentId?: string;
	note?: {
		anchor?: number;
		at?: number;
		version?: number;
		folded?: boolean;
		covers?: number;
		before?: number;
		after?: number;
		window?: number;
		summary?: string;
	};
	status?: string;
	ms?: number;
	at?: number;
}

export interface TurnItem {
	index: number;
	live: boolean;
	sessionId: string;
	prompt: string;
	synthetic?: boolean;
	origin?: string;
	notice?: unknown;
	promptAttachments?: unknown[];
	references?: unknown[];
	referenceSpans?: unknown[];
	swipes?: string[];
	swipeId?: number;
	continued?: boolean;
	files: boolean;
	at?: number;
	startedAt?: number;
	endedAt?: number;
	steps: TurnStep[];
}

export interface SummaryMeta {
	text: string;
	covers: number;
	version: number;
	at: number;
	model?: string;
	coveredTurns: number;
}

export interface QuietReply {
	id: string;
	anchor: number;
	text: string;
	steps: TurnStep[];
}

export interface TurnsPage {
	sessionId: string;
	turns: TurnItem[];
	summary?: SummaryMeta;
	quietReplies: QuietReply[];
	firstTurnIndex?: number;
	totalTurns: number;
	hasMore: boolean;
	running: boolean;
}

export interface ApprovalCall {
	id: string;
	name: string;
	args: string;
	details: string;
}

export interface PendingApproval {
	id: string;
	sessionId: string;
	turnId: string;
	reason: string;
	rule?: string;
	createdAt: number;
	calls: ApprovalCall[];
}

export interface PendingQuestion {
	id: string;
	sessionId: string;
	turnId: string;
	question: string;
	options?: string[];
	multi: boolean;
	createdAt: number;
}

export interface DiffHunkLine {
	kind: 'context' | 'add' | 'remove';
	text: string;
	oldLine?: number;
	newLine?: number;
}

export interface DiffHunk {
	index: number;
	key: string;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: DiffHunkLine[];
}

export interface FileChangeItem {
	path: string;
	kind: 'added' | 'deleted' | 'modified';
	baseline: string;
	current: string;
	binary: boolean;
	truncated: boolean;
	changedOutside: boolean;
	hunks: DiffHunk[];
}

export interface GitChangeItem {
	path: string;
	group: 'staged' | 'changes' | 'untracked' | 'merge';
	code: string;
}

export interface GitStatusInfo {
	isRepo: boolean;
	branch: string;
	changes: GitChangeItem[];
}

export interface TaskItem {
	id: string;
	title: string;
	status: string;
	startedAt?: number;
	endedAt?: number;
	exitCode?: number;
}

export interface SkillItem {
	id: string;
	name: string;
	description?: string;
	source?: string;
	scope?: string;
	path?: string;
}

export interface SkillIssue {
	path?: string;
	message: string;
}

export interface MentionItem {
	kind: 'file' | 'skill' | 'session';
	id: string;
	label: string;
	detail: string;
}

export interface ModelChoice {
	id: string;
	label: string;
	modelId?: string;
	provider?: string;
}

export interface ProviderRow {
	id: string;
	provider?: string;
	base?: string;
	model?: string;
	wire?: string;
	keyEnv?: string;
	hasKey: boolean;
}

export interface McpServerStatus {
	name: string;
	status: string;
	tools?: number;
	error?: string;
}

export interface CommandSuggestion {
	name: string;
	description: string;
}

export interface TraceEntry {
	at: number;
	sessionId: string;
	kind: string;
	summary: string;
	detail?: Record<string, unknown>;
}

export interface LogEntry {
	at: number;
	level: 'info' | 'warn' | 'error';
	message: string;
}

export interface SettingsPayload {
	workspace: string;
	trusted: boolean;
	sandbox: string;
	model: string;
	modelLabel: string;
	modelReady: boolean;
	mode: string;
	approval: string;
	approvalResponse: string;
	sandboxMode: string;
	network: boolean;
	reasoningEffort: string;
	reasoningEffortResolved?: string;
	thinking?: ThinkingView;
	contextWindow: number;
	modelWindow: number;
	displayForm: string;
	toolCard: string;
	autoCollapseProcess: boolean;
	promptFoldLines: number;
	choices: {
		modes: ChoiceOption[];
		approvals: ChoiceOption[];
		approvalResponses: ChoiceOption[];
		sandboxes: ChoiceOption[];
		generations: { value: string; label: string }[];
	};
	localHost?: Record<string, unknown>;
}

export interface StreamEvent {
	type: string;
	seq?: number;
	sessionId?: string;
	turnId?: string;
	text?: string;
	status?: string;
	id?: string;
	callId?: string;
	name?: string;
	args?: string;
	output?: string;
	reason?: string;
	decision?: string;
	rule?: string;
	calls?: ApprovalCall[];
	question?: string;
	options?: string[];
	multi?: boolean;
	answers?: string[];
	waiting?: Record<string, WaitingCounts>;
	kind?: string;
	title?: string;
	session?: SessionSummary;
	todos?: TodoItem[];
}

export type SidebarView = 'sessions' | 'git' | 'tasks' | 'skills';
export type RightTab = 'changes' | 'viewer' | 'settings' | 'trace' | 'logs' | 'git-diff';
export type ThemePreference = 'light' | 'dark' | 'system';

export type SettingsTab = 'models' | 'policies' | 'agent' | 'ui' | 'prompts' | 'mcp' | 'plugins' | 'subagents' | 'tools';
export type SettingsScope = 'user' | 'workspace' | 'session';

export interface SubagentSessionView {
	id: string;
	title: string;
	status: string;
	role?: string;
	parentId?: string;
	running: boolean;
	suspended: boolean;
	turns: TurnItem[];
}

export interface PastedTextDraft {
	id: string;
	text: string;
	label: string;
}

export interface ImageAttachmentDraft {
	id: string;
	name: string;
	mime: string;
	dataUrl: string;
}

export interface SettingsLayersPayload {
	userPath: string;
	workspacePath: string;
	trusted: boolean;
	sessionId: string | null;
	sessionTitle: string | null;
	user: Record<string, unknown>;
	workspace: Record<string, unknown>;
	session: Record<string, unknown>;
}

export interface ProviderProbeResult {
	id: string;
	ok: boolean;
	models: number;
	error?: string;
}

export interface ToolLayoutEntry {
	name: string;
	description: string;
	enabled: boolean;
}

export interface ToastMessage {
	id: string;
	kind: 'info' | 'success' | 'error';
	text: string;
}
