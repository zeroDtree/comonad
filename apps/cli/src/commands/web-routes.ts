// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
	optionalArray,
	optionalBoolean,
	optionalInteger,
	optionalObject,
	optionalString,
	rejectUnknownKeys,
	requiredString,
	RpcError,
	type RpcRouter,
} from '@comonad/app-server';
import { inWorkspace, type Harness } from '@comonad/harness';
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	describe,
	MODE_LABELS,
	PRESET_LABELS,
	presetPolicy,
	readSettings,
	resolveInside,
	SANDBOX_LABELS,
	userSkills,
	writeSettings,
} from '@comonad/harness/host';
import type { NodeHost } from '@comonad/host-node';
import { chatDocument } from '@comonad/ui-chat/host/chat-document';
import { fileReviewDocument } from '@comonad/ui-chat/host/file-review-document';
import { reviewDocument } from '@comonad/ui-chat/host/review-document';
import { settingsDocument } from '@comonad/ui-chat/host/settings-document';
import { createRawFileHandler, type WebApiState } from './web-api';
import type { WebChatHost } from './web-chat-host';
import type { WebFileReviewHost } from './web-file-review-host';
import type { GitGroup, WebGitService } from './web-git';
import { configureModelWizard, pickModelDialog } from './web-model-facts';
import type { WebReviewHost } from './web-review-host';
import type { WebSettingsHost } from './web-settings-host';
import { confirmResumeIfUnknown, formatAuditTrace } from './web-slash';
import type { WebUiPrompt, UiPromptResponse } from './web-ui-prompt';

export interface GuestServerDeps {
	readonly host: NodeHost;
	readonly harness: Harness;
	readonly ui: WebUiPrompt;
	readonly git: WebGitService;
	readonly chatHost: WebChatHost;
	readonly settingsHost: WebSettingsHost;
	readonly reviewHost: WebReviewHost;
	readonly fileReviewHost: WebFileReviewHost;
	readonly apiState: WebApiState;
	readonly exportSession: (sessionId: string) => Promise<void>;
	readonly setSelection: (sel: { path: string; startLine: number; endLine: number } | null) => void;
	readonly openFileViewer: (path: string, line?: number, endLine?: number) => void;
	readonly openFileReview: (path: string) => void;
	readonly openReview: () => void;
	readonly openSettings: (opts: { tab?: string; field?: string; providerId?: string; scope?: 'user' | 'workspace' | 'session'; sessionId?: string }) => void;
	readonly openGitDiff: (path: string, group: GitGroup, repoRoot?: string) => Promise<void>;
}

function writeGuestHtml(response: ServerResponse, nonce: string, html: string, head: boolean): void {
	const csp = [
		"default-src 'none'",
		"script-src 'nonce-" + nonce + "'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"connect-src 'self'",
		"frame-ancestors 'self'",
		"base-uri 'none'",
		"form-action 'none'",
	].join('; ');
	const body = Buffer.from(html, 'utf8');
	response.writeHead(200, {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Security-Policy': csp,
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'no-referrer',
		'Content-Length': body.length,
	});
	response.end(head ? undefined : body);
}

export function createDesktopRawHandler(deps: GuestServerDeps) {
	const fileHandler = createRawFileHandler(deps.host);
	return (request: IncomingMessage, response: ServerResponse, pathname: string): boolean => {
		if (pathname.startsWith('/files/')) {
			return fileHandler(request, response, pathname);
		}
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return false;
		}
		const head = request.method === 'HEAD';
		const nonce = randomBytes(16).toString('base64');

		if (pathname === '/guests/chat') {
			const html = chatDocument({
				nonce,
				cspSource: "'self'",
				cspExtra: "connect-src 'self';",
				style: '/guests/chat.css',
				assetStyles: ['/guests/vscode-theme.css', '/guests/katex.min.css', '/guests/math.css'],
				assetScripts: ['/guests/guest-bridge.js', '/guests/math.js'],
				composer: '/guests/composer.js',
				markdown: '/guests/markdown.js',
				script: '/guests/chat.js',
			}).replace('</head>', '<link rel="stylesheet" href="/guests/desktop-polish.css" />\n</head>');
			writeGuestHtml(response, nonce, html, head);
			return true;
		}

		if (pathname === '/guests/settings') {
			const active = deps.harness.ctx.sessions.active();
			const html = settingsDocument({
				nonce,
				cspSource: "'self'",
				cspExtra: "connect-src 'self';",
				style: '/guests/settings.css',
				assetStyles: ['/guests/vscode-theme.css'],
				assetScripts: ['/guests/guest-bridge.js'],
				script: '/guests/settings.js',
				scope: {
					defaultScope: deps.host.trusted() ? 'workspace' : 'user',
					folderOpen: Boolean(deps.host.directory),
					trusted: deps.host.trusted(),
					userFile: deps.host.settingsPath('user'),
					workspaceFile: deps.host.settingsPath('workspace'),
					sessionAvailable: Boolean(active),
					sessionTitle: active?.title ?? '',
				},
			}).replace('</head>', '<link rel="stylesheet" href="/guests/desktop-polish.css" />\n</head>');
			writeGuestHtml(response, nonce, html, head);
			return true;
		}

		if (pathname === '/guests/review') {
			const html = reviewDocument({
				nonce,
				cspSource: "'self'",
				cspExtra: "connect-src 'self';",
				style: '/guests/review.css',
				assetStyles: ['/guests/vscode-theme.css'],
				assetScripts: ['/guests/guest-bridge.js'],
				script: '/guests/review.js',
			}).replace('</head>', '<link rel="stylesheet" href="/guests/desktop-polish.css" />\n</head>');
			writeGuestHtml(response, nonce, html, head);
			return true;
		}

		if (pathname === '/guests/file-review') {
			const html = fileReviewDocument({
				nonce,
				cspSource: "'self'",
				cspExtra: "connect-src 'self';",
				style: '/guests/file-review.css',
				assetStyles: ['/guests/vscode-theme.css'],
				assetScripts: ['/guests/guest-bridge.js'],
				script: '/guests/file-review.js',
			}).replace('</head>', '<link rel="stylesheet" href="/guests/desktop-polish.css" />\n</head>');
			writeGuestHtml(response, nonce, html, head);
			return true;
		}

		return false;
	};
}

export function registerDesktopGuestRoutes(rpc: RpcRouter, deps: GuestServerDeps): void {
	const { host, harness, ui, git, chatHost, settingsHost, reviewHost, fileReviewHost } = deps;
	const ctx = harness.ctx as unknown as Record<string, any>;

	// ---------------------------------------------------------------- guest message bridges
	rpc.register('guest', 'chat', {}, (args) => {
		const clientId = requiredString(args, 'clientId', 128);
		chatHost.handle(clientId, args.message);
		return { ok: true };
	});

	rpc.register('guest', 'settings', {}, (args) => {
		const clientId = requiredString(args, 'clientId', 128);
		settingsHost.handle(clientId, args.message);
		return { ok: true };
	});

	rpc.register('guest', 'review', {}, (args) => {
		const clientId = requiredString(args, 'clientId', 128);
		reviewHost.handle(clientId, args.message);
		return { ok: true };
	});

	rpc.register('guest', 'fileReview', {}, (args) => {
		const clientId = requiredString(args, 'clientId', 128);
		const path = optionalString(args, 'path', 2048);
		fileReviewHost.handle(path, clientId, args.message);
		return { ok: true };
	});

	// ---------------------------------------------------------------- interactive UI prompt bridge
	rpc.register('ui', 'clientReady', {}, () => {
		ui.setClientCount(1);
		return {
			pending: ui.listPending(),
			dirtyFiles: fileReviewHost.dirtyPaths(),
		};
	});

	rpc.register('ui', 'respond', {}, (args) => {
		const id = requiredString(args, 'id', 256);
		const cancelled = optionalBoolean(args, 'cancelled') ?? false;
		const response: UiPromptResponse = cancelled
			? { cancelled: true }
			: {
				cancelled: false,
				value: optionalString(args, 'value', 64_000),
				button: optionalString(args, 'button', 128),
				selected: optionalArray(args, 'selected', 500)?.map(String),
			};
		return { ok: ui.respond(id, response) };
	});

	rpc.register('ui', 'setSelection', {}, (args) => {
		const path = optionalString(args, 'path', 2048);
		const startLine = optionalInteger(args, 'startLine', 1, 10_000_000);
		const endLine = optionalInteger(args, 'endLine', 1, 10_000_000);
		if (!path || !startLine || !endLine) {
			deps.setSelection(null);
		} else {
			deps.setSelection({ path, startLine, endLine });
		}
		return { ok: true };
	});

	rpc.register('ui', 'closeFileReview', {}, (args) => {
		const path = requiredString(args, 'path', 2048);
		fileReviewHost.closePath(path);
		return { ok: true };
	});

	rpc.register('ui', 'dirtyFiles', {}, () => ({
		paths: fileReviewHost.dirtyPaths(),
	}));

	rpc.register('ui', 'action', {}, async (args) => {
		const action = requiredString(args, 'action', 64);
		const session = ctx.sessions.active();
		const targetScope: 'user' | 'workspace' = host.trusted() ? 'workspace' : 'user';
		const saveDefaultPatch = (patch: Record<string, unknown>) => {
			const file = host.settingsPath(targetScope);
			mkdirSync(resolve(file, '..'), { recursive: true });
			const current = readSettings(file).data;
			writeSettings(file, { ...current, ...patch });
			host.reloadSettings();
			ctx.emit?.('settings/changed');
		};

		switch (action) {
			case 'toggleHistory':
				chatHost.toggleHistory();
				return { ok: true };
			case 'selectMessages':
				chatHost.startDeleteMode();
				return { ok: true };
			case 'stopSubagents':
				if (session) {
					await ctx.runs.stop(session.id);
				} else {
					await ctx.agent.stopAll?.();
				}
				return { ok: true };
			case 'resumeTurn':
				if (session?.cursor && await confirmResumeIfUnknown(harness, ui, session.id)) {
					void chatHost.runTurn(session.id, { resume: true });
				}
				return { ok: true };
			case 'pickPreset': {
				const config = ctx.settings.get(session) as Record<string, any>;
				const entries = Object.entries(PRESET_LABELS ?? {})
					.filter(([id]) => id !== 'full' || config.allowFullAccess);
				const picked = await ui.quickPickOne({
					title: 'Select Preset',
					items: entries.map(([id, label]) => ({ id, label: String(label) })),
				});
				if (picked && typeof presetPolicy === 'function') {
					saveDefaultPatch(presetPolicy(picked as never) as unknown as Record<string, unknown>);
					ui.notify('info', `Applied preset: ${picked}`);
				}
				return { ok: true };
			}
			case 'pickMode': {
				const picked = await ui.quickPickOne({
					title: 'Select Work Mode',
					items: Object.entries(MODE_LABELS).map(([id, label]) => ({ id, label })),
				});
				if (picked) {
					saveDefaultPatch({ mode: picked });
					ui.notify('info', `Work mode set to ${picked}`);
				}
				return { ok: true };
			}
			case 'pickApproval': {
				const picked = await ui.quickPickOne({
					title: 'Select Tool Approval Policy',
					items: Object.entries(APPROVAL_LABELS).map(([id, label]) => ({ id, label })),
				});
				if (picked) {
					saveDefaultPatch({ approval: picked });
					ui.notify('info', `Approval policy set to ${picked}`);
				}
				return { ok: true };
			}
			case 'pickApprovalResponse': {
				const picked = await ui.quickPickOne({
					title: 'Select Approval Response Policy',
					items: Object.entries(APPROVAL_RESPONSE_LABELS).map(([id, label]) => ({ id, label })),
				});
				if (picked) {
					saveDefaultPatch({ approvalResponse: picked });
					ui.notify('info', `Approval response set to ${picked}`);
				}
				return { ok: true };
			}
			case 'pickSandboxMode': {
				const noSandboxOnly = host.sandboxKind() === 'none';
				const picked = await ui.quickPickOne({
					title: 'Select Sandbox Mode',
					items: Object.entries(SANDBOX_LABELS).map(([id, label]) => ({
						id,
						label: noSandboxOnly && id !== 'no-sandbox' ? `${label} (unavailable)` : label,
					})),
				});
				if (picked) {
					if (noSandboxOnly && picked !== 'no-sandbox') {
						ui.notify('warn', 'OS sandbox is unavailable on this host.');
					} else {
						saveDefaultPatch({ sandboxMode: picked });
						ui.notify('info', `Sandbox mode set to ${picked}`);
					}
				}
				return { ok: true };
			}
			case 'toggleNetwork': {
				const config = ctx.settings.get(session) as Record<string, any>;
				const next = !config.network;
				const choice = await ui.confirm({
					title: 'Toggle network access',
					message: `Turn network access ${next ? 'ON' : 'OFF'} for ${targetScope} defaults?`,
					buttons: [
						{ id: 'yes', label: next ? 'Enable network' : 'Disable network', kind: 'primary' },
						{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
					],
				});
				if (choice === 'yes') {
					saveDefaultPatch({ network: next });
					ui.notify('info', `Network access ${next ? 'enabled' : 'disabled'}.`);
				}
				return { ok: true };
			}
			case 'pickModel':
				await pickModelDialog(host, harness, ui, session ? 'session' : targetScope);
				return { ok: true };
			case 'configureModel':
				await configureModelWizard(host, harness, ui, { scope: targetScope, sessionId: session?.id });
				return { ok: true };
			case 'showDecisionTrace': {
				const recent = (ctx.decisions?.recent?.(20) ?? []) as any[];
				if (!recent.length) {
					ui.notify('info', 'No decision traces recorded yet.');
					return { ok: true };
				}
				const picked = await ui.quickPickOne({
					title: 'Show Decision Trace',
					items: recent.map(r => ({
						id: String(r.callId ?? r.id ?? ''),
						label: `${r.tool ?? r.name ?? 'call'} · ${r.decision ?? r.terminal ?? ''}`,
						description: String(r.reason ?? ''),
						detail: String(r.callId ?? r.id ?? ''),
					})),
				});
				if (picked) {
					const trace = ctx.decisions?.reconstruct?.(picked);
					if (trace) {
						ui.command('openPaste', { title: `Audit ${picked}`, content: formatAuditTrace(trace), markdown: true });
					}
				}
				return { ok: true };
			}
			case 'addReference': {
				const path = optionalString(args, 'path', 2048);
				if (!path) {
					return { ok: false };
				}
				const startLine = optionalInteger(args, 'startLine', 1, 10_000_000);
				const endLine = optionalInteger(args, 'endLine', 1, 10_000_000);
				const ref = startLine && endLine
					? { kind: 'file', path, range: { start: startLine, end: endLine } }
					: { kind: 'file', path };
				const notation = startLine && endLine ? `@${path}:${startLine}-${endLine}` : `@${path}`;
				chatHost.addReference(ref, notation);
				return { ok: true };
			}
			case 'exportSession':
				if (session) {
					await deps.exportSession(session.id);
				}
				return { ok: true };
			case 'review':
				deps.openReview();
				return { ok: true };
			case 'reviewFile': {
				const path = optionalString(args, 'path', 2048);
				if (path) {
					deps.openFileReview(path);
				} else {
					const scope = host.directory;
					if (session) {
						const pending = await ctx.checkpoints.pending(scope, session.id, fileReviewHost.isDirty);
						const picked = await ui.quickPickOne({
							title: 'Review Changed File',
							items: pending.files.map((f: any) => ({
								id: f.path,
								label: f.path,
								description: `+${f.additions ?? 0} −${f.deletions ?? 0}`,
							})),
						});
						if (picked) {
							deps.openFileReview(picked);
						}
					}
				}
				return { ok: true };
			}
			case 'openGitDiff': {
				const path = requiredString(args, 'path', 2048);
				const group = (optionalString(args, 'group', 16) ?? 'changes') as GitGroup;
				const repoRoot = optionalString(args, 'repoRoot', 2048);
				await deps.openGitDiff(path, group, repoRoot);
				return { ok: true };
			}
			case 'sendPrompt': {
				const text = requiredString(args, 'text', 100_000);
				const active = session ?? ctx.sessions.ensureActive(ctx.agent.policyFor());
				void chatHost.runTurn(active.id, { text });
				return { ok: true };
			}
			default:
				throw new RpcError('invalid_request', 400, `Unknown UI action: ${action}`);
		}
	});

	// ---------------------------------------------------------------- enhanced Git (multi-repo + merge + confirm)
	rpc.register('git2', 'status', {}, async () => git.status());

	rpc.register('git2', 'diff', {}, async (args) => {
		const path = requiredString(args, 'path', 2048);
		const group = (optionalString(args, 'group', 16) ?? 'changes') as GitGroup;
		const repoRoot = optionalString(args, 'repoRoot', 2048);
		return git.diff(path, group, repoRoot);
	});

	rpc.register('git2', 'stage', { interactions: 'answer' }, async (args) => {
		const path = requiredString(args, 'path', 2048);
		const repoRoot = optionalString(args, 'repoRoot', 2048);
		return git.stage(path, repoRoot);
	});

	rpc.register('git2', 'unstage', { interactions: 'answer' }, async (args) => {
		const path = requiredString(args, 'path', 2048);
		const repoRoot = optionalString(args, 'repoRoot', 2048);
		return git.unstage(path, repoRoot);
	});

	rpc.register('git2', 'stageAll', { interactions: 'answer' }, async (args) => {
		return git.stageAll(optionalString(args, 'repoRoot', 2048));
	});

	rpc.register('git2', 'unstageAll', { interactions: 'answer' }, async (args) => {
		return git.unstageAll(optionalString(args, 'repoRoot', 2048));
	});

	rpc.register('git2', 'discard', { interactions: 'answer' }, async (args) => {
		const path = requiredString(args, 'path', 2048);
		const untracked = optionalBoolean(args, 'untracked') ?? false;
		const repoRoot = optionalString(args, 'repoRoot', 2048);
		const choice = await ui.confirm({
			title: `Discard changes to ${path}?`,
			message: untracked
				? `Delete untracked file "${path}" from disk?`
				: `Discard all working-tree changes to "${path}"?`,
			detail: untracked ? 'The untracked file will be removed.' : 'This cannot be undone.',
			buttons: [
				{ id: 'discard', label: 'Discard', kind: 'danger' },
				{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
			],
		});
		if (choice !== 'discard') {
			return git.status();
		}
		return git.discard(path, untracked, repoRoot);
	});

	// ---------------------------------------------------------------- rich Skills / Tasks / Sessions / File Write
	rpc.register('skill2', 'list', {}, () => {
		const catalog = ctx.catalog;
		const rawSkills = userSkills(catalog?.skills ?? []) as any[];
		return {
			skills: rawSkills.map(s => ({
				id: s.id,
				name: s.name,
				description: s.description ?? '',
				source: s.source ?? 'comonad',
				scope: s.scope ?? 'workspace',
				path: s.path,
				root: s.root,
				disableModelInvocation: Boolean(s.disableModelInvocation),
				userInvocable: s.userInvocable !== false,
			})),
			issues: (catalog?.skillIssues ?? []).map((issue: any) => ({
				path: issue.path,
				source: issue.source ?? 'comonad',
				scope: issue.scope ?? 'workspace',
				message: deps.apiState.mask(String(issue.message ?? issue.error ?? 'Invalid skill')),
			})),
		};
	});

	rpc.register('task2', 'list', {}, () => {
		return (ctx.tasks.list?.() ?? []).map((task: any) => ({
			id: task.id,
			title: deps.apiState.mask(String(task.command ?? task.title ?? task.id)),
			cwd: task.cwd ?? host.directory,
			status: task.exitCode === null || task.exitCode === undefined ? 'running' : task.exitCode === 0 ? 'done' : 'error',
			startedAt: task.startedAt,
			endedAt: task.endedAt,
			exitCode: task.exitCode ?? null,
		}));
	});

	rpc.register('session2', 'list', {}, (args) => {
		rejectUnknownKeys(args, ['scope']);
		const scope = optionalString(args, 'scope', 16) ?? 'workspace';
		const history = (ctx.sessions.history?.() ?? []) as any[];
		const filtered = scope === 'all' ? history : history.filter(item => inWorkspace(item, host.directory));
		const activeId = ctx.sessions.active()?.id;
		const waiting = chatHost.pendingCounts();
		return filtered
			.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
			.map(item => ({
				id: item.id,
				title: deps.apiState.mask(item.title || 'Untitled session'),
				updatedAt: item.updatedAt ?? 0,
				mode: item.policy?.mode ?? item.mode ?? 'edit',
				messageCount: item.messageCount ?? item.turnIndex ?? 0,
				active: item.id === activeId,
				suspended: Boolean(item.cursor),
				running: Boolean(ctx.agent.isRunning?.(item.id)),
				waitingApprovals: waiting[item.id]?.approvals ?? 0,
				waitingQuestions: waiting[item.id]?.questions ?? 0,
				workspace: item.workspace,
			}));
	});

	const registeredSkillPath = (rawPath: string): string | undefined => {
		if (!existsSync(rawPath)) {
			return undefined;
		}
		let canonical: string;
		try {
			canonical = realpathSync(rawPath);
		} catch {
			return undefined;
		}
		const catalog = ctx.catalog;
		const known = [
			...(catalog?.skills ?? []).map((s: any) => s?.path),
			...(catalog?.skillIssues ?? []).map((s: any) => s?.path),
		].filter((p): p is string => typeof p === 'string' && p.length > 0);
		for (const entry of known) {
			try {
				if (realpathSync(entry) === canonical) {
					return canonical;
				}
			} catch {
				// Ignore disappeared skill files.
			}
		}
		return undefined;
	};

	rpc.register('workspace', 'writeFile', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['path', 'content']);
		const rawPath = requiredString(args, 'path', 2048);
		const content = optionalString(args, 'content', 4 * 1024 * 1024) ?? '';
		const userSettings = host.settingsPath('user');
		const workspaceSettings = host.settingsPath('workspace');
		const isUserSettings = rawPath === userSettings;
		const isWorkspaceSettings = rawPath === workspaceSettings;
		const isAbsoluteConfig = isUserSettings || isWorkspaceSettings;
		if (isWorkspaceSettings && !host.trusted()) {
			throw new RpcError('forbidden', 403, 'Workspace must be trusted to edit workspace settings.');
		}
		const skillTarget = !isAbsoluteConfig ? registeredSkillPath(rawPath) : undefined;
		let full: string;
		if (isAbsoluteConfig) {
			full = rawPath;
		} else if (skillTarget) {
			full = skillTarget;
		} else {
			try {
				full = resolveInside(host.directory, rawPath);
			} catch {
				throw new RpcError('forbidden', 403, 'Path escapes workspace.');
			}
		}
		mkdirSync(resolve(full, '..'), { recursive: true });
		writeFileSync(full, content, 'utf8');
		if (isAbsoluteConfig) {
			host.reloadSettings();
			ctx.emit?.('settings/changed');
		}
		if (skillTarget || rawPath.endsWith('SKILL.md')) {
			ctx.catalog?.reload?.();
		}
		return { path: rawPath, saved: true };
	});

	rpc.register('workspace', 'readAbsolute', {}, (args) => {
		const target = requiredString(args, 'path', 2048);
		const isUserSettings = target === host.settingsPath('user');
		const isWorkspaceSettings = target === host.settingsPath('workspace');
		const skillTarget = registeredSkillPath(target);
		if (!isUserSettings && !isWorkspaceSettings && !skillTarget) {
			throw new RpcError('forbidden', 403, 'Path not allowed.');
		}
		if (isWorkspaceSettings && !host.trusted()) {
			throw new RpcError('forbidden', 403, 'Workspace must be trusted to read workspace settings.');
		}
		const actual = skillTarget ?? target;
		if (!existsSync(actual) || !statSync(actual).isFile()) {
			throw new RpcError('not_found', 404, 'File not found.');
		}
		return { path: target, content: readFileSync(actual, 'utf8') };
	});

	rpc.register('decision', 'recent', {}, () => ({
		items: ctx.decisions?.recent?.(40) ?? [],
	}));

	rpc.register('decision', 'reconstruct', {}, (args) => {
		const id = requiredString(args, 'id', 256);
		const trace = ctx.decisions?.reconstruct?.(id);
		if (!trace) {
			throw new RpcError('not_found', 404, 'Decision trace not found.');
		}
		return { id, trace, markdown: formatAuditTrace(trace) };
	});
}
