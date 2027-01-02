// SPDX-License-Identifier: AGPL-3.0-only
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	History,
	PanelLeft,
	PanelRight,
	Plus,
	Trash2,
	WifiOff,
	X,
} from 'lucide-react';
import { ComonadEventStream, ComonadRpcClient, type ConnectionState } from '@comonad/ui-core';
import { GuestFrame, type GuestKind } from './guests/GuestFrame';
import { UiPromptHost, type UiPromptRequest } from './features/dialogs/UiPromptHost';
import { Resizer } from './components/Resizer';
import { ActivityBar } from './features/workbench/ActivityBar';
import { SessionsPane } from './features/workbench/SessionsPane';
import { GitPane } from './features/workbench/GitPane';
import { TasksPane } from './features/workbench/TasksPane';
import { SkillsPane } from './features/workbench/SkillsPane';
import { RightDock } from './features/workbench/RightDock';
import { CommandPalette } from './features/workbench/CommandPalette';
import { downloadMarkdown } from './workbench/format';
import type {
	BootstrapPayload,
	GitState,
	LogRow,
	PaletteAction,
	RightTabItem,
	SearchHit,
	SessionRow,
	SidebarView,
	SkillIssueRow,
	SkillRow,
	TaskRow,
	ThemePref,
	Toast,
	TraceRow,
} from './workbench/types';

type LocalPromptResult = { cancelled: boolean; value?: string; button?: string; selected?: string[] };

const CHAT_CLIENT_ID = 'chat-main';
const SETTINGS_CLIENT_ID = 'settings-main';
const REVIEW_CLIENT_ID = 'review-main';
const EMPTY_GIT: GitState = { isRepo: false, branch: '', repos: [], changes: [] };

export function WorkbenchApp() {
	const rpc = useMemo(() => new ComonadRpcClient({
		headers: () => window.comonadDesktop?.getAuthHeaders?.() ?? {},
	}), []);

	const [connection, setConnection] = useState<ConnectionState>('connecting');
	const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
	const [themePref, setThemePref] = useState<ThemePref>(() => {
		const saved = localStorage.getItem('comonad.theme');
		return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
	});
	const [systemDark, setSystemDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true);
	const resolvedTheme: 'light' | 'dark' = themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref;

	const [sidebarOpen, setSidebarOpen] = useState(true);
	const [sidebarView, setSidebarView] = useState<SidebarView>('sessions');
	const [sidebarWidth, setSidebarWidth] = useState(276);
	const [rightOpen, setRightOpen] = useState(false);
	const [rightWidth, setRightWidth] = useState(560);
	const [rightTabs, setRightTabs] = useState<RightTabItem[]>([]);
	const [activeRightTabId, setActiveRightTabId] = useState<string | null>(null);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [paletteOpen, setPaletteOpen] = useState(false);

	const [sessions, setSessions] = useState<SessionRow[]>([]);
	const [sessionScope, setSessionScope] = useState<'workspace' | 'all'>('workspace');
	const [sessionQuery, setSessionQuery] = useState('');
	const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);

	const [git, setGit] = useState<GitState>(EMPTY_GIT);
	const [tasks, setTasks] = useState<TaskRow[]>([]);
	const [skills, setSkills] = useState<SkillRow[]>([]);
	const [skillIssues, setSkillIssues] = useState<SkillIssueRow[]>([]);
	const [traces, setTraces] = useState<TraceRow[]>([]);
	const [logs, setLogs] = useState<LogRow[]>([]);
	const [dirtyPaths, setDirtyPaths] = useState<string[]>([]);
	const [pendingChangesCount, setPendingChangesCount] = useState(0);
	const [promptQueue, setPromptQueue] = useState<UiPromptRequest[]>([]);
	const [toasts, setToasts] = useState<Toast[]>([]);
	const [viewerDrafts, setViewerDrafts] = useState<Record<string, string>>({});

	const toastSeq = useRef(0);
	const localPromptSeq = useRef(0);
	const localResolvers = useRef(new Map<string, (result: LocalPromptResult) => void>());
	const guestSinks = useRef(new Map<string, Map<string, (msg: unknown) => void>>());

	const pushToast = useCallback((level: Toast['level'], text: string) => {
		const id = ++toastSeq.current;
		setToasts(prev => [...prev.slice(-4), { id, level, text }]);
		setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 4_500);
	}, []);

	const reportError = useCallback((err: unknown) => {
		pushToast('error', err instanceof Error ? err.message : String(err));
	}, [pushToast]);

	const confirmLocally = useCallback((title: string, message: string, confirmLabel = 'Close Anyway'): Promise<boolean> => {
		const id = `local-${++localPromptSeq.current}`;
		return new Promise(resolve => {
			localResolvers.current.set(id, (result) => {
				resolve(!result.cancelled && result.button === 'confirm');
			});
			setPromptQueue(prev => [
				...prev,
				{
					id,
					kind: 'confirm',
					title,
					message,
					buttons: [
						{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
						{ id: 'confirm', label: confirmLabel, kind: 'danger' },
					],
				},
			]);
		});
	}, []);

	const sendToGuest = useCallback((kind: GuestKind, clientId: string | null | undefined, message: unknown) => {
		const bucket = guestSinks.current.get(kind);
		if (!bucket) { return; }
		if (clientId && bucket.has(clientId)) {
			bucket.get(clientId)!(message);
			return;
		}
		for (const fn of bucket.values()) {
			fn(message);
		}
	}, []);

	const registerGuest = useCallback((kind: GuestKind) => (clientId: string, post: (msg: unknown) => void) => {
		let bucket = guestSinks.current.get(kind);
		if (!bucket) {
			bucket = new Map();
			guestSinks.current.set(kind, bucket);
		}
		bucket.set(clientId, post);
		return () => {
			const current = guestSinks.current.get(kind);
			if (current?.get(clientId) === post) {
				current.delete(clientId);
			}
		};
	}, []);

	const postToGuest = useCallback((kind: GuestKind, clientId: string, message: unknown, path?: string) => {
		void rpc.call('guest', kind, { clientId, path, message }).catch(reportError);
	}, [rpc, reportError]);

	const onGuestPost = useCallback((kind: GuestKind, clientId: string, path: string | undefined, message: unknown) => {
		postToGuest(kind, clientId, message, path);
	}, [postToGuest]);

	const runUiAction = useCallback((action: string, extra: Record<string, unknown> = {}) => {
		void rpc.call('ui', 'action', { action, ...extra }).catch(reportError);
	}, [rpc, reportError]);

	const openTab = useCallback((tab: RightTabItem) => {
		setRightTabs(prev => {
			const idx = prev.findIndex(t => t.id === tab.id);
			if (idx >= 0) {
				const copy = [...prev];
				copy[idx] = tab;
				return copy;
			}
			return [...prev, tab];
		});
		setActiveRightTabId(tab.id);
		setRightOpen(true);
	}, []);

	const closeTab = useCallback(async (tab: RightTabItem) => {
		const isDirtyReview = tab.kind === 'fileReview' && dirtyPaths.includes(tab.path);
		const isDirtyViewer = tab.kind === 'viewer'
			&& Boolean(tab.editable)
			&& viewerDrafts[tab.id] !== undefined
			&& viewerDrafts[tab.id] !== tab.content;
		if (isDirtyReview || isDirtyViewer) {
			const label = tab.kind === 'fileReview' ? tab.path : (tab.path || tab.title);
			const ok = await confirmLocally('Unsaved changes', `"${label}" has unsaved changes. Close anyway?`);
			if (!ok) { return; }
		}
		if (tab.kind === 'fileReview') {
			void rpc.call('ui', 'closeFileReview', { path: tab.path }).catch(reportError);
			guestSinks.current.get('fileReview')?.delete(`fr-${tab.path}`);
		}
		if (tab.kind === 'viewer') {
			setViewerDrafts(prev => {
				if (!(tab.id in prev)) { return prev; }
				const next = { ...prev };
				delete next[tab.id];
				return next;
			});
		}
		setRightTabs(prev => {
			const next = prev.filter(t => t.id !== tab.id);
			setActiveRightTabId(curr => curr === tab.id ? (next[next.length - 1]?.id ?? null) : curr);
			if (next.length === 0) { setRightOpen(false); }
			return next;
		});
	}, [dirtyPaths, viewerDrafts, confirmLocally, rpc, reportError]);

	const loadSessions = useCallback(async (scope: 'workspace' | 'all' = sessionScope) => {
		const list = await rpc.call<SessionRow[]>('session2', 'list', { scope });
		setSessions(list);
	}, [rpc, sessionScope]);

	const loadGit = useCallback(async () => {
		try {
			setGit(await rpc.call<GitState>('git2', 'status'));
		} catch {
			setGit(EMPTY_GIT);
		}
	}, [rpc]);

	const loadTasks = useCallback(async () => {
		setTasks(await rpc.call<TaskRow[]>('task2', 'list'));
	}, [rpc]);

	const loadSkills = useCallback(async () => {
		const res = await rpc.call<{ skills: SkillRow[]; issues: SkillIssueRow[] }>('skill2', 'list');
		setSkills(res.skills);
		setSkillIssues(res.issues);
	}, [rpc]);

	const loadTraces = useCallback(async () => {
		const res = await rpc.call<{ items: TraceRow[] }>('decision', 'recent');
		setTraces(res.items);
	}, [rpc]);

	const loadLogs = useCallback(async () => {
		const res = await rpc.call<{ logs: LogRow[] }>('debug', 'logs');
		setLogs(res.logs);
	}, [rpc]);

	const openFileViewer = useCallback(async (path: string, line?: number, isAbsolute = false) => {
		try {
			const res: { path: string; content?: string; binary?: boolean; url?: string } = isAbsolute
				? await rpc.call<{ path: string; content: string }>('workspace', 'readAbsolute', { path })
				: await rpc.call<{ path: string; content?: string; binary?: boolean; url?: string }>('workspace', 'readFile', { path });
			const tabId = `viewer:${path}`;
			const isEditable = !res.binary && (isAbsolute || path.endsWith('SKILL.md') || path.endsWith('.json') || path.endsWith('.md'));
			setViewerDrafts(prev => {
				if (!(tabId in prev)) { return prev; }
				const next = { ...prev };
				delete next[tabId];
				return next;
			});
			openTab({
				id: tabId,
				kind: 'viewer',
				title: path.split(/[\\/]/).pop() || path,
				path,
				content: res.content ?? '',
				binary: res.binary,
				url: res.url,
				editable: isEditable,
				line,
			});
		} catch (err) {
			reportError(err);
		}
	}, [rpc, openTab, reportError]);

	const refreshAll = useCallback(async () => {
		try {
			const boot = await rpc.call<BootstrapPayload>('bootstrap', 'get');
			setBootstrap(boot);
			const readyInfo = await rpc.call<{ pending: UiPromptRequest[]; dirtyFiles: string[] }>('ui', 'clientReady');
			setPromptQueue(prev => {
				const locals = prev.filter(p => p.id.startsWith('local-'));
				return [...readyInfo.pending, ...locals];
			});
			setDirtyPaths(readyInfo.dirtyFiles);
			await Promise.all([loadSessions(), loadGit(), loadTasks(), loadSkills()]);
		} catch (err) {
			reportError(err);
		}
	}, [rpc, loadSessions, loadGit, loadTasks, loadSkills, reportError]);

	// Theme syncing
	useEffect(() => {
		document.documentElement.dataset.theme = resolvedTheme;
		const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
		const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
		mq?.addEventListener('change', onChange);
		return () => mq?.removeEventListener('change', onChange);
	}, [resolvedTheme]);

	const cycleTheme = useCallback(() => {
		const next: ThemePref = resolvedTheme === 'dark' ? 'light' : 'dark';
		setThemePref(next);
		localStorage.setItem('comonad.theme', next);
	}, [resolvedTheme]);

	// Event stream subscription
	useEffect(() => {
		const stream = new ComonadEventStream({
			onStateChange: setConnection,
			onResync: () => void refreshAll(),
			onEvent: (event) => {
				const raw = event as unknown as Record<string, unknown>;
				switch (event.type) {
					case 'ready':
						void refreshAll();
						return;
					case 'guest.chat': {
						sendToGuest('chat', raw.clientId as string | null, raw.message);
						const msg = raw.message as { type?: string; files?: unknown[] } | undefined;
						if (msg?.type === 'changes') {
							setPendingChangesCount(Array.isArray(msg.files) ? msg.files.length : 0);
						} else if (msg?.type === 'session-created') {
							void loadSessions().catch(reportError);
						}
						return;
					}
					case 'guest.settings':
						sendToGuest('settings', raw.clientId as string | null, raw.message);
						return;
					case 'guest.review':
						sendToGuest('review', raw.clientId as string | null, raw.message);
						return;
					case 'guest.fileReview': {
						const path = String(raw.path ?? '');
						sendToGuest('fileReview', (raw.clientId as string | null) ?? `fr-${path}`, raw.message);
						return;
					}
					case 'ui.prompt':
						if (raw.prompt) {
							setPromptQueue(prev => [...prev, raw.prompt as UiPromptRequest]);
						}
						return;
					case 'ui.prompt.closed':
						setPromptQueue(prev => prev.filter(p => p.id !== raw.id));
						return;
					case 'ui.notice': {
						const level = (raw.level === 'warn' || raw.level === 'error' ? raw.level : 'info') as Toast['level'];
						const text = String(raw.text ?? '');
						pushToast(level, text);
						if (raw.native && document.hidden) {
							window.comonadDesktop?.notify?.('Comonad', text);
						}
						return;
					}
					case 'ui.command': {
						const action = String(raw.action ?? '');
						if (action === 'openReview') {
							openTab({ id: 'review', kind: 'review', title: 'Review Changes' });
						} else if (action === 'openFileReview' && raw.path) {
							const p = String(raw.path);
							openTab({ id: `fr:${p}`, kind: 'fileReview', title: p.split(/[\\/]/).pop() || p, path: p });
						} else if (action === 'openFileViewer' && raw.path) {
							void openFileViewer(String(raw.path), typeof raw.line === 'number' ? raw.line : undefined);
						} else if (action === 'openConfigFile' && raw.path) {
							void openFileViewer(String(raw.path), undefined, true);
						} else if (action === 'openPlanPreview') {
							openTab({ id: `plan:${raw.path}`, kind: 'viewer', title: `Plan: ${raw.title}`, path: String(raw.path), content: String(raw.content ?? '') });
						} else if (action === 'openPaste') {
							openTab({ id: `paste:${raw.title}`, kind: 'viewer', title: String(raw.title ?? 'Pasted text'), content: String(raw.content ?? '') });
						} else if (action === 'openGitDiff') {
							openTab({
								id: `gitdiff:${raw.path}`,
								kind: 'gitDiff',
								title: `Diff: ${String(raw.path).split(/[\\/]/).pop()}`,
								path: String(raw.path),
								leftLabel: String(raw.leftLabel ?? 'Base'),
								rightLabel: String(raw.rightLabel ?? 'Working'),
								diff: String(raw.diff ?? ''),
							});
						} else if (action === 'openSettings') {
							setSettingsOpen(true);
						} else if (action === 'closeSettings') {
							setSettingsOpen(false);
						} else if (action === 'openExternal' && raw.url) {
							const url = String(raw.url);
							if (window.comonadDesktop?.openExternal) {
								window.comonadDesktop.openExternal(url);
							} else {
								window.open(url, '_blank', 'noopener,noreferrer');
							}
						} else if (action === 'copyText' && typeof raw.text === 'string') {
							void navigator.clipboard.writeText(raw.text).catch(reportError);
						} else if (action === 'exportDownload') {
							downloadMarkdown(String(raw.filename ?? 'session.md'), String(raw.markdown ?? ''));
						}
						return;
					}
					case 'git.updated':
						void loadGit();
						return;
					case 'tasks.updated':
						void loadTasks().catch(reportError);
						return;
					case 'skills.updated':
						void loadSkills().catch(reportError);
						return;
					case 'dirty.updated':
						setDirtyPaths(Array.isArray(raw.paths) ? raw.paths.map(String) : []);
						return;
					case 'decision.counts': {
						const waiting = (raw.waiting ?? {}) as Record<string, { approvals?: number; questions?: number }>;
						const total = Object.values(waiting).reduce((sum, w) => sum + (w.approvals ?? 0) + (w.questions ?? 0), 0);
						window.comonadDesktop?.setBadge?.(total);
						void loadSessions().catch(reportError);
						return;
					}
					case 'activeTasks':
						window.comonadDesktop?.notifyActiveTasks?.(Boolean(raw.active));
						return;
					case 'settings.updated':
					case 'session.deleted':
					case 'session.created':
					case 'session.updated':
						void loadSessions().catch(reportError);
						return;
					default:
						return;
				}
			},
		});
		stream.start();
		void refreshAll();
		return () => stream.stop();
	}, [refreshAll, sendToGuest, pushToast, reportError, openTab, openFileViewer, loadSessions, loadGit, loadTasks, loadSkills]);

	// Full-text session search (debounced)
	useEffect(() => {
		if (!sessionQuery.trim()) {
			setSearchHits(null);
			return;
		}
		const timer = setTimeout(() => {
			void rpc.call<SearchHit[]>('session', 'search', { query: sessionQuery.trim(), scope: sessionScope })
				.then(setSearchHits)
				.catch(() => setSearchHits(null));
		}, 180);
		return () => clearTimeout(timer);
	}, [sessionQuery, sessionScope, rpc]);

	const toggleRightDock = useCallback(() => {
		if (rightOpen) {
			setRightOpen(false);
		} else if (rightTabs.length > 0) {
			setRightOpen(true);
		} else {
			openTab({ id: 'review', kind: 'review', title: 'Review Changes' });
		}
	}, [rightOpen, rightTabs.length, openTab]);

	const handleShortcut = useCallback((e: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }) => {
		const mod = e.metaKey || e.ctrlKey;
		const lower = e.key.toLowerCase();
		const code = e.code;
		if (e.key === 'Escape') {
			if (promptQueue.length > 0) { return; }
			if (paletteOpen) { setPaletteOpen(false); }
			else if (settingsOpen) { setSettingsOpen(false); }
		} else if (mod && !e.altKey && lower === 'k') {
			setPaletteOpen(v => !v);
		} else if (mod && !e.altKey && lower === 'b') {
			setSidebarOpen(v => !v);
		} else if (mod && !e.altKey && e.key === ',') {
			setSettingsOpen(v => !v);
		} else if (mod && e.altKey && (code === 'KeyB' || lower === 'b')) {
			toggleRightDock();
		} else if (mod && e.altKey && e.key === '.') {
			postToGuest('chat', CHAT_CLIENT_ID, { type: 'stop' });
		} else if (mod && e.altKey && (code === 'KeyD' || lower === 'd')) {
			openTab({ id: 'review', kind: 'review', title: 'Review Changes' });
		} else if (mod && e.altKey && (code === 'KeyN' || lower === 'n')) {
			postToGuest('chat', CHAT_CLIENT_ID, { type: 'newSession' });
		}
	}, [promptQueue.length, paletteOpen, settingsOpen, postToGuest, openTab, toggleRightDock]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const lower = e.key.toLowerCase();
			const code = e.code;
			const isGlobal = e.key === 'Escape'
				|| ((e.metaKey || e.ctrlKey) && (
					(!e.altKey && ['k', 'b', ','].includes(lower))
					|| (e.altKey && (e.key === '.' || ['KeyB', 'KeyD', 'KeyN'].includes(code) || ['b', 'd', 'n'].includes(lower)))
				));
			if (isGlobal) {
				if (e.key !== 'Escape') { e.preventDefault(); }
				handleShortcut(e);
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [handleShortcut]);

	const openWorkspaceDialog = useCallback(async () => {
		try {
			const dir = await window.comonadDesktop?.pickDirectory?.();
			if (dir) { window.comonadDesktop?.openWorkspace?.(dir); }
		} catch (err) {
			reportError(err);
		}
	}, [reportError]);

	const selectSidebarView = useCallback((view: SidebarView) => {
		if (sidebarOpen && sidebarView === view) {
			setSidebarOpen(false);
			return;
		}
		setSidebarOpen(true);
		setSidebarView(view);
		if (view === 'sessions') { void loadSessions().catch(reportError); }
		if (view === 'git') { void loadGit(); }
		if (view === 'tasks') { void loadTasks().catch(reportError); }
		if (view === 'skills') { void loadSkills().catch(reportError); }
	}, [sidebarOpen, sidebarView, loadSessions, loadGit, loadTasks, loadSkills, reportError]);

	const paletteActions = useMemo<PaletteAction[]>(() => [
		{ id: 'new', label: 'Comonad: New Session', run: () => postToGuest('chat', CHAT_CLIENT_ID, { type: 'newSession' }) },
		{ id: 'stop', label: 'Comonad: Stop Active Turn', run: () => postToGuest('chat', CHAT_CLIENT_ID, { type: 'stop' }) },
		{ id: 'stop-sub', label: 'Comonad: Stop All Subagents', run: () => runUiAction('stopSubagents') },
		{ id: 'resume', label: 'Comonad: Resume Suspended Turn', run: () => runUiAction('resumeTurn') },
		{ id: 'trace-pick', label: 'Comonad: Show Decision Trace', run: () => runUiAction('showDecisionTrace') },
		{ id: 'preset', label: 'Comonad: Select Preset', run: () => runUiAction('pickPreset') },
		{ id: 'mode', label: 'Comonad: Select Mode', run: () => runUiAction('pickMode') },
		{ id: 'approval', label: 'Comonad: Select Tool Approval Policy', run: () => runUiAction('pickApproval') },
		{ id: 'approval-resp', label: 'Comonad: Select Approval Response Policy', run: () => runUiAction('pickApprovalResponse') },
		{ id: 'sandbox', label: 'Comonad: Select Sandbox Mode', run: () => runUiAction('pickSandboxMode') },
		{ id: 'network', label: 'Comonad: Toggle Network', run: () => runUiAction('toggleNetwork') },
		{ id: 'model', label: 'Comonad: Select Model', run: () => runUiAction('pickModel') },
		{ id: 'config-model', label: 'Comonad: Configure Model Provider', run: () => runUiAction('configureModel') },
		{ id: 'review', label: 'Comonad: Review Changes', run: () => openTab({ id: 'review', kind: 'review', title: 'Review Changes' }) },
		{ id: 'review-file', label: 'Comonad: Review Changed File…', run: () => runUiAction('reviewFile') },
		{ id: 'keep-all', label: 'Comonad: Keep All Changes', run: () => postToGuest('chat', CHAT_CLIENT_ID, { type: 'keepAll' }) },
		{ id: 'undo-all', label: 'Comonad: Undo All Changes', run: () => postToGuest('chat', CHAT_CLIENT_ID, { type: 'undoAll' }) },
		{ id: 'history', label: 'Comonad: Recent Chats', run: () => runUiAction('toggleHistory') },
		{ id: 'select-del', label: 'Comonad: Select Messages to Delete', run: () => runUiAction('selectMessages') },
		{ id: 'export', label: 'Comonad: Export Session as Markdown', run: () => runUiAction('exportSession') },
		{ id: 'settings', label: 'Comonad: Open Settings (9-tab)', run: () => setSettingsOpen(true) },
		{ id: 'reload-mcp', label: 'Comonad: Reload MCP Servers', run: () => void rpc.call('catalog', 'reloadMcp').then(() => pushToast('info', 'MCP servers reloaded')).catch(reportError) },
		{ id: 'logs', label: 'Comonad: Show System Logs', run: () => { void loadLogs().catch(reportError); openTab({ id: 'logs', kind: 'logs', title: 'Logs' }); } },
		{ id: 'git', label: 'Comonad: Open Git Changes', run: () => selectSidebarView('git') },
		{ id: 'tasks', label: 'Comonad: Open Tasks', run: () => selectSidebarView('tasks') },
		{ id: 'skills', label: 'Comonad: Open Skills', run: () => selectSidebarView('skills') },
		{ id: 'theme', label: `Theme: Switch (${themePref})`, run: cycleTheme },
		...(window.comonadDesktop?.pickDirectory ? [{ id: 'open-ws', label: 'File: Open Workspace Folder…', run: () => void openWorkspaceDialog() }] : []),
		...(window.comonadDesktop?.openNewWindow ? [{ id: 'new-win', label: 'Comonad: Open Chat in a New Window', run: () => window.comonadDesktop?.openNewWindow?.() }] : []),
	], [postToGuest, runUiAction, openTab, rpc, pushToast, reportError, loadLogs, selectSidebarView, themePref, cycleTheme, openWorkspaceDialog]);

	const activeTab = rightTabs.find(t => t.id === activeRightTabId) ?? null;
	const platform = window.comonadDesktop?.platform ?? 'web';

	return (
		<div className="app-frame" data-platform={platform} data-sidebar={sidebarOpen ? 'open' : 'closed'}>
			<ActivityBar
				sidebarOpen={sidebarOpen}
				sidebarView={sidebarView}
				gitChangesCount={git.changes.length}
				runningTasksCount={tasks.filter(t => t.status === 'running').length}
				pendingChangesCount={pendingChangesCount}
				resolvedTheme={resolvedTheme}
				settingsOpen={settingsOpen}
				onSelectSidebar={selectSidebarView}
				onOpenReview={() => openTab({ id: 'review', kind: 'review', title: 'Review Changes' })}
				onOpenTrace={() => { void loadTraces().catch(reportError); openTab({ id: 'trace', kind: 'trace', title: 'Trace' }); }}
				onOpenLogs={() => { void loadLogs().catch(reportError); openTab({ id: 'logs', kind: 'logs', title: 'Logs' }); }}
				onCycleTheme={cycleTheme}
				onOpenPalette={() => setPaletteOpen(true)}
				onOpenSettings={() => setSettingsOpen(true)}
			/>

			{sidebarOpen && (
				<>
					<aside className="sidebar" style={{ width: sidebarWidth }}>
						{sidebarView === 'sessions' && (
							<SessionsPane
								sessions={sessions}
								searchHits={searchHits}
								sessionScope={sessionScope}
								sessionQuery={sessionQuery}
								bootstrap={bootstrap}
								onQueryChange={setSessionQuery}
								onScopeChange={(scope) => { setSessionScope(scope); void loadSessions(scope).catch(reportError); }}
								onNewSession={() => postToGuest('chat', CHAT_CLIENT_ID, { type: 'newSession' })}
								onOpenWorkspace={window.comonadDesktop?.pickDirectory ? () => void openWorkspaceDialog() : undefined}
								onSwitchSession={(id) => postToGuest('chat', CHAT_CLIENT_ID, { type: 'switchSession', id })}
								onRenameSession={(id, title) => {
									void rpc.call('session', 'rename', { sessionId: id, title })
										.then(() => loadSessions())
										.catch(reportError);
								}}
								onForkSession={(id) => postToGuest('chat', CHAT_CLIENT_ID, { type: 'forkSession', id })}
								onDeleteSession={(id) => postToGuest('chat', CHAT_CLIENT_ID, { type: 'deleteSession', id })}
							/>
						)}
						{sidebarView === 'git' && (
							<GitPane
								git={git}
								onRefresh={() => void loadGit()}
								onStageAll={() => void rpc.call<GitState>('git2', 'stageAll').then(setGit).catch(reportError)}
								onUnstageAll={() => void rpc.call<GitState>('git2', 'unstageAll').then(setGit).catch(reportError)}
								onStage={(entry) => void rpc.call<GitState>('git2', 'stage', { path: entry.path, repoRoot: entry.repoRoot }).then(setGit).catch(reportError)}
								onUnstage={(entry) => void rpc.call<GitState>('git2', 'unstage', { path: entry.path, repoRoot: entry.repoRoot }).then(setGit).catch(reportError)}
								onDiscard={(entry) => void rpc.call<GitState>('git2', 'discard', { path: entry.path, untracked: entry.group === 'untracked', repoRoot: entry.repoRoot }).then(setGit).catch(reportError)}
								onOpenDiff={(entry) => runUiAction('openGitDiff', { path: entry.path, group: entry.group, repoRoot: entry.repoRoot })}
								onOpenFile={(path) => void openFileViewer(path)}
							/>
						)}
						{sidebarView === 'tasks' && (
							<TasksPane
								tasks={tasks}
								onRefresh={() => void loadTasks().catch(reportError)}
								onStopAllSubagents={() => runUiAction('stopSubagents')}
								onOpenOutput={(task) => {
									void rpc.call<{ output: string }>('task', 'output', { id: task.id, tail: 400 })
										.then(res => openTab({ id: `task:${task.id}`, kind: 'viewer', title: `Task: ${task.id.slice(0, 8)}`, content: res.output }))
										.catch(reportError);
								}}
								onStopTask={(id) => {
									void rpc.call('task', 'stop', { id }).then(() => loadTasks()).catch(reportError);
								}}
							/>
						)}
						{sidebarView === 'skills' && (
							<SkillsPane
								skills={skills}
								issues={skillIssues}
								onRefresh={() => void rpc.call('skill', 'refresh').then(() => loadSkills()).catch(reportError)}
								onOpenSkill={(path) => void openFileViewer(path, undefined, true)}
								onCopyMention={(id) => {
									void navigator.clipboard.writeText(`$${id} `)
										.then(() => pushToast('info', `Copied $${id}`))
										.catch(reportError);
								}}
							/>
						)}
					</aside>
					<Resizer direction="left" onResize={(d) => setSidebarWidth(w => Math.max(220, Math.min(480, w + d)))} />
				</>
			)}

			<main className="main-col">
				<header className="main-header">
					<div className="header-left">
						<button type="button" className={`icon-btn ${sidebarOpen ? 'active' : ''}`} title="Toggle sidebar (Cmd/Ctrl+B)" aria-label="Toggle sidebar" onClick={() => setSidebarOpen(v => !v)}><PanelLeft size={16} /></button>
						<span className="header-title">{sessions.find(s => s.active)?.title || 'Comonad'}</span>
						{bootstrap?.readOnly && <span className="badge badge-warn">Terminal approval</span>}
					</div>
					<div className="header-right">
						{!sidebarOpen && (
							<>
								<button type="button" className="icon-btn" title="Recent chats" aria-label="Recent chats" onClick={() => runUiAction('toggleHistory')}><History size={15} /></button>
								<button type="button" className="icon-btn" title="New session" aria-label="New session" onClick={() => postToGuest('chat', CHAT_CLIENT_ID, { type: 'newSession' })}><Plus size={15} /></button>
							</>
						)}
						{connection !== 'connected' && (
							<span className="badge" title={`Connection: ${connection}`} style={{ color: 'var(--cm-warning)' }}>
								<WifiOff size={12} />
							</span>
						)}
						<button type="button" className="icon-btn" title="Select messages to delete" aria-label="Select messages to delete" onClick={() => runUiAction('selectMessages')}><Trash2 size={14} /></button>
						<button type="button" className={`icon-btn ${rightOpen ? 'active' : ''}`} title="Toggle workbench (Cmd/Ctrl+Alt+B)" aria-label="Toggle workbench" onClick={toggleRightDock}><PanelRight size={16} /></button>
					</div>
				</header>
				<div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
					<GuestFrame
						kind="chat"
						clientId={CHAT_CLIENT_ID}
						theme={resolvedTheme}
						title="Comonad Chat"
						onPostMessage={onGuestPost}
						onReady={registerGuest('chat')}
						onShortcut={handleShortcut}
					/>
				</div>
			</main>

			{rightOpen && activeTab && (
				<>
					<Resizer direction="right" onResize={(d) => setRightWidth(w => Math.max(320, Math.min(Math.round(window.innerWidth * 0.72), w + d)))} />
					<RightDock
						width={rightWidth}
						tabs={rightTabs}
						activeTab={activeTab}
						dirtyPaths={dirtyPaths}
						resolvedTheme={resolvedTheme}
						traces={traces}
						logs={logs}
						viewerDrafts={viewerDrafts}
						reviewClientId={REVIEW_CLIENT_ID}
						onSelectTab={setActiveRightTabId}
						onCloseTab={(tab) => void closeTab(tab)}
						onDraftChange={(tabId, text) => setViewerDrafts(prev => ({ ...prev, [tabId]: text }))}
						onSaveViewer={(tab, content) => {
							if (!tab.path) { return; }
							void rpc.call('workspace', 'writeFile', { path: tab.path, content })
								.then(() => {
									setRightTabs(prev => prev.map(t => t.id === tab.id && t.kind === 'viewer' ? { ...t, content } : t));
									setViewerDrafts(prev => {
										const next = { ...prev };
										delete next[tab.id];
										return next;
									});
									pushToast('info', `Saved ${tab.title}`);
								})
								.catch(reportError);
						}}
						onViewerPrompt={(text) => runUiAction('sendPrompt', { text })}
						onAddReference={(path, startLine, endLine) => {
							runUiAction('addReference', { path, startLine, endLine });
							pushToast('info', `Added @${path}${startLine ? `:${startLine}${endLine && endLine !== startLine ? `-${endLine}` : ''}` : ''} to chat`);
						}}
						onRefreshTraces={() => void loadTraces().catch(reportError)}
						onOpenAudit={(id) => {
							void rpc.call<{ markdown: string }>('decision', 'reconstruct', { id })
								.then(res => openTab({ id: `audit:${id}`, kind: 'viewer', title: `Audit ${id.slice(0, 8)}`, content: res.markdown }))
								.catch(reportError);
						}}
						onRefreshLogs={() => void loadLogs().catch(reportError)}
						onGuestPost={onGuestPost}
						registerGuest={registerGuest}
						onShortcut={handleShortcut}
					/>
				</>
			)}

			{settingsOpen && (
				<div className="modal-backdrop settings-backdrop" role="dialog" aria-modal="true" aria-label="Comonad Settings" onClick={() => setSettingsOpen(false)}>
					<div className="settings-modal-card" onClick={(e) => e.stopPropagation()}>
						<div className="settings-modal-head">
							<span style={{ fontWeight: 600, fontSize: 14.5 }}>Settings</span>
							<button type="button" className="icon-btn" aria-label="Close Settings" onClick={() => setSettingsOpen(false)}><X size={16} /></button>
						</div>
						<div className="settings-modal-body" style={{ padding: 0, overflow: 'hidden' }}>
							<GuestFrame
								kind="settings"
								clientId={SETTINGS_CLIENT_ID}
								theme={resolvedTheme}
								title="Comonad Settings"
								onPostMessage={onGuestPost}
								onReady={registerGuest('settings')}
								onShortcut={handleShortcut}
							/>
						</div>
					</div>
				</div>
			)}

			<CommandPalette
				open={paletteOpen}
				actions={paletteActions}
				onClose={() => setPaletteOpen(false)}
			/>

			<UiPromptHost
				prompt={promptQueue[0] ?? null}
				onRespond={(id, payload) => {
					setPromptQueue(prev => prev.filter(p => p.id !== id));
					const local = localResolvers.current.get(id);
					if (local) {
						localResolvers.current.delete(id);
						local(payload);
						return;
					}
					void rpc.call('ui', 'respond', { id, ...payload }).catch(reportError);
				}}
			/>

			<div className="toast-stack">
				{toasts.map(toast => (
					<div key={toast.id} className={`toast ${toast.level === 'warn' ? 'error' : toast.level}`} onClick={() => setToasts(prev => prev.filter(t => t.id !== toast.id))}>
						{toast.text}
					</div>
				))}
			</div>
		</div>
	);
}
