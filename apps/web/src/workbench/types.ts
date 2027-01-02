// SPDX-License-Identifier: AGPL-3.0-only

export interface ComonadDesktopBridge {
	platform: string;
	openExternal?: (url: string) => void;
	revealInFolder?: (path: string) => void;
	pickDirectory?: () => Promise<string | null>;
	openWorkspace?: (dir?: string) => void;
	openNewWindow?: (dir?: string) => void;
	saveFile?: (filename: string, content: string) => Promise<boolean>;
	notify?: (title: string, body: string) => void;
	setBadge?: (count: number) => void;
	notifyActiveTasks?: (active: boolean) => void;
	getAuthHeaders?: () => Record<string, string>;
}

declare global {
	interface Window {
		comonadDesktop?: ComonadDesktopBridge;
	}
}

export type ThemePref = 'light' | 'dark' | 'system';
export type SidebarView = 'sessions' | 'git' | 'tasks' | 'skills';

export interface BootstrapPayload {
	version: string;
	workspace: string;
	trusted: boolean;
	sandbox: string;
	model: boolean;
	readOnly: boolean;
	interactions: 'answer' | 'none';
}

export interface SessionRow {
	id: string;
	title: string;
	updatedAt: number;
	mode: string;
	messageCount: number;
	active: boolean;
	suspended: boolean;
	running: boolean;
	waitingApprovals: number;
	waitingQuestions: number;
	workspace?: string;
}

export interface SearchHit {
	sessionId: string;
	title: string;
	snippet: string;
}

export interface GitEntry {
	repoRoot: string;
	path: string;
	relative: string;
	group: 'merge' | 'staged' | 'changes' | 'untracked';
	code: string;
}

export interface GitRepo {
	root: string;
	name: string;
	branch: string;
	changes: GitEntry[];
}

export interface GitState {
	isRepo: boolean;
	branch: string;
	repos: GitRepo[];
	changes: GitEntry[];
}

export interface TaskRow {
	id: string;
	title: string;
	cwd: string;
	status: string;
	startedAt?: number;
	endedAt?: number;
	exitCode: number | null;
}

export interface SkillRow {
	id: string;
	name: string;
	description: string;
	source: string;
	scope: string;
	path: string;
	root: string;
	disableModelInvocation: boolean;
	userInvocable: boolean;
}

export interface SkillIssueRow {
	path?: string;
	source: string;
	scope: string;
	message: string;
}

export interface TraceRow {
	callId?: string;
	id?: string;
	tool?: string;
	name?: string;
	decision?: string;
	terminal?: string;
	reason?: string;
}

export interface LogRow {
	at: number;
	level: string;
	message: string;
}

export type RightTabItem =
	| { id: string; kind: 'review'; title: string }
	| { id: string; kind: 'fileReview'; title: string; path: string }
	| { id: string; kind: 'gitDiff'; title: string; path: string; leftLabel: string; rightLabel: string; diff: string }
	| { id: string; kind: 'viewer'; title: string; path?: string; content: string; editable?: boolean; binary?: boolean; url?: string; line?: number }
	| { id: string; kind: 'trace'; title: string }
	| { id: string; kind: 'logs'; title: string };

export interface Toast {
	id: number;
	level: 'info' | 'warn' | 'error';
	text: string;
}

export interface PaletteAction {
	id: string;
	label: string;
	run: () => void;
}
