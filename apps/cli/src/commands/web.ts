// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '@comonad/harness';
import { startAppServer, type AppServer, type EventHub } from '@comonad/app-server';
import { version } from '../../package.json';
import { NodeHost, startHarness, type NodeOptions } from '@comonad/host-node';
import { writeOutput } from '../output/stdio';
import { plain, Terminal } from '../output/terminal';
import { EXIT } from '../output/turn';
import {
	exportSessionMarkdown,
	pushLog,
	pushTrace,
	registerWebRpcRoutes,
	type PendingApprovalEntry,
	type PendingQuestionEntry,
	type WebApiState,
} from './web-api';
import { WebChatHost } from './web-chat-host';
import { WebFileReviewHost } from './web-file-review-host';
import { WebGitService } from './web-git';
import { WebMentionsService, type ActiveSelection } from './web-mentions';
import { WebReactions } from './web-reactions';
import { WebReviewHost } from './web-review-host';
import { createDesktopRawHandler, registerDesktopGuestRoutes } from './web-routes';
import { WebSettingsHost } from './web-settings-host';
import { registerDesktopSlashCommands } from './web-slash';
import { WebUiPrompt } from './web-ui-prompt';

export interface WebCommandOptions {
	readonly noOpen: boolean;
	readonly port: number;
	readonly host?: string;
	readonly trustedHosts?: readonly string[];
	readonly readOnly?: boolean;
	readonly tlsCert?: string;
	readonly tlsKey?: string;
}

const DESKTOP_HEADER = 'x-comonad-desktop-token';

function openBrowser(url: string): void {
	const [command, args] = process.platform === 'darwin'
		? ['open', [url]]
		: process.platform === 'win32'
			? ['cmd', ['/c', 'start', '', url]]
			: ['xdg-open', [url]];
	try {
		const child = spawn(command, args, { stdio: 'ignore', detached: true });
		child.on('error', () => {});
		child.unref();
	} catch {
		// Opening the browser is a convenience.
	}
}

export async function webCommand(node: NodeOptions, options: WebCommandOptions, controller: AbortController): Promise<number> {
	const { signal } = controller;
	const interactive = !!process.stdin.isTTY && !!process.stderr.isTTY;
	const readOnly = !!options.readOnly;
	const host = new NodeHost(node);
	const terminal = new Terminal(interactive, host.redactor, () => controller.abort());
	const active = new Map<string, { turnId: string; abort: AbortController }>();
	const pendingApprovals = new Map<string, PendingApprovalEntry>();
	const pendingQuestions = new Map<string, PendingQuestionEntry>();
	const disposers: (() => void)[] = [];
	let events: EventHub | undefined;
	let app: Harness | undefined;
	let server: AppServer | undefined;
	let git: WebGitService | undefined;
	let mentions: WebMentionsService | undefined;
	let reactions: WebReactions | undefined;
	let chatHost: WebChatHost | undefined;
	let settingsHost: WebSettingsHost | undefined;
	let reviewHost: WebReviewHost | undefined;
	let fileReviewHost: WebFileReviewHost | undefined;
	let queue: Promise<unknown> = Promise.resolve();
	let activeSelection: ActiveSelection | null = null;

	const serialize = <T>(task: () => Promise<T>): Promise<T> => {
		const next = queue.then(task, task);
		queue = next.then(() => undefined, () => undefined);
		return next;
	};
	const publish = (type: string, payload: Record<string, unknown> = {}): void => {
		events?.publish(type, payload);
	};
	const mask = (value: string): string => host.redactor.text(value);

	const hasModel = (): boolean => {
		try {
			return host.entries().length > 0;
		} catch {
			return false;
		}
	};

	const desktopToken = process.env.COMONAD_DESKTOP_AUTH_TOKEN?.trim() || undefined;

	try {
		signal.throwIfAborted();
		host.protectHistory(host.trusted());
		app = await startHarness(host);
		const harness = app;

		const ui = new WebUiPrompt(publish, () => interactive);
		mentions = new WebMentionsService();

		const apiState: WebApiState = {
			host,
			harness,
			interactive,
			readOnly,
			active,
			pendingApprovals,
			pendingQuestions,
			logs: [],
			traces: [],
			publish,
			mask,
			async runTurn(sessionId, input, turnId, abort) {
				const stop = (): void => abort.abort();
				if (signal.aborted) {
					abort.abort();
				} else {
					signal.addEventListener('abort', stop, { once: true });
				}
				try {
					if ('resume' in input) {
						await harness.openSession(sessionId, { recover: host.trusted() });
					}
					const result = await ('resume' in input
						? harness.resume(sessionId, { signal: abort.signal, surface: turnId })
						: harness.runTurn({
							sessionId,
							text: input.text,
							references: input.references as never,
							referenceSpans: input.referenceSpans as never,
							attachments: input.attachments as never,
							trigger: input.trigger as never,
							signal: abort.signal,
							surface: turnId,
							policy: host.options.model ? { model: host.options.model } : undefined,
						}));
					const status = abort.signal.aborted || (result.stopped && !result.budget) ? 'cancelled'
						: result.paused ? 'paused'
							: result.failed || result.budget || result.promptKept === false ? 'error'
								: result.denied ? 'denied' : 'ok';
					publish('turn.end', { sessionId, turnId, status, text: mask(result.text) });
					pushTrace(apiState, sessionId, 'turn.end', `Turn ended (${status})`, { turnId, status });
				} catch (error) {
					const message = mask(error instanceof Error ? error.message : String(error));
					publish('turn.end', {
						sessionId,
						turnId,
						status: abort.signal.aborted ? 'cancelled' : 'error',
						text: message,
					});
					pushLog(apiState, 'error', `Turn error (${sessionId}): ${message}`);
				} finally {
					signal.removeEventListener('abort', stop);
				}
			},
		};

		const exportSession = async (sessionId: string): Promise<void> => {
			const session = harness.ctx.sessions.get(sessionId);
			if (!session) {
				return;
			}
			const filename = `${(session.title || session.id).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60) || 'session'}.md`;
			ui.command('exportDownload', { filename, markdown: mask(exportSessionMarkdown(session)) });
		};

		fileReviewHost = new WebFileReviewHost(
			harness,
			host.directory,
			ui,
			(path, clientId, message) => publish('guest.fileReview', { path, clientId, message }),
			() => {
				reviewHost?.scheduleDirty();
				publish('dirty.updated', { paths: fileReviewHost?.dirtyPaths() ?? [] });
				void chatHost?.postChanges();
			},
			(path) => ui.command('openFileViewer', { path }),
			(path) => ui.command('openReview', { path }),
		);

		reviewHost = new WebReviewHost(
			harness,
			host.directory,
			ui,
			(clientId, message) => publish('guest.review', { clientId, message }),
			fileReviewHost.isDirty,
			fileReviewHost.dirtyPaths,
			fileReviewHost.writeDiskText,
			(path, line) => ui.command('openFileViewer', { path, line }),
			(path) => ui.command('openFileReview', { path }),
		);

		settingsHost = new WebSettingsHost(
			host,
			harness,
			ui,
			(clientId, message) => publish('guest.settings', { clientId, message }),
			(path) => ui.command('openConfigFile', { path }),
			() => ui.command('closeSettings'),
			mask,
		);

		chatHost = new WebChatHost(
			host,
			harness,
			ui,
			mentions,
			(clientId, message) => publish('guest.chat', { clientId, message }),
			{
				openReview: () => ui.command('openReview'),
				openFileReview: (path) => ui.command('openFileReview', { path }),
				openFileViewer: (path, line, endLine) => ui.command('openFileViewer', { path, line, endLine }),
				openPlanPreview: (title, path, content) => ui.command('openPlanPreview', { title, path, content }),
				openPasteViewer: (title, content) => ui.command('openPaste', { title, content }),
				openExternal: (url) => ui.command('openExternal', { url }),
				openSettings: (opts) => {
					ui.command('openSettings', opts);
					settingsHost?.navigate(opts as never);
				},
				copyText: (text) => ui.command('copyText', { text }),
				getActiveSelection: () => activeSelection,
				isDirty: fileReviewHost.isDirty,
				exportSession,
				pushTrace: (sid, kind, summary, detail) => pushTrace(apiState, sid, kind, summary, detail),
				pushLog: (level, msg) => pushLog(apiState, level, msg),
				onDecisionCountsChanged: () => publish('decision.counts', { waiting: chatHost?.pendingCounts() ?? {} }),
				onActiveTasksChanged: (isActive) => publish('activeTasks', { active: isActive }),
			},
			readOnly,
			readOnly && interactive ? (req) => serialize(() => terminal.approve(req)) : null,
			readOnly && interactive ? (req) => serialize(() => terminal.ask(req)) : null,
			mask,
		);

		registerDesktopSlashCommands(host, harness, ui, {
			exportSession,
			resumeSession: (sid) => chatHost!.runTurn(sid, { resume: true }),
		});

		git = new WebGitService(host.directory, () => publish('git.updated', {}));
		reactions = new WebReactions(host, harness, () => publish('skills.updated', {}));

		pushLog(apiState, 'info', `Comonad Web started for ${host.directory} (${readOnly ? 'read-only' : 'interactive'})`);

		disposers.push(
			harness.ctx.on('agent/token', (ref, text) => {
				publish('turn.delta', { sessionId: ref.sessionId, turnId: ref.surface, text: mask(text) });
			}),
			harness.ctx.on('agent/reasoning', (ref, text) => {
				publish('reasoning.delta', { sessionId: ref.sessionId, turnId: ref.surface, text: mask(text) });
			}),
			harness.ctx.on('agent/notice', (ref, text, detail) => {
				publish('turn.notice', { sessionId: ref.sessionId, turnId: ref.surface, text: mask(text), kind: detail?.kind });
			}),
			harness.ctx.on('agent/tool-start', (ref, call) => {
				publish('tool.started', {
					sessionId: ref.sessionId,
					turnId: ref.surface,
					callId: mask(call.id),
					name: mask(call.name),
					args: mask(call.arguments.slice(0, 8192)),
				});
			}),
			harness.ctx.on('agent/tool-result', (ref, call, output) => {
				publish('tool.completed', {
					sessionId: ref.sessionId,
					turnId: ref.surface,
					callId: mask(call.id),
					name: mask(call.name),
					output: mask(output.slice(0, 30_000)),
				});
			}),
			harness.ctx.on('agent/tool-denied', (ref, call, reason) => {
				publish('tool.denied', {
					sessionId: ref.sessionId,
					turnId: ref.surface,
					callId: mask(call.id),
					name: mask(call.name),
					reason: mask(reason),
				});
				pushTrace(apiState, ref.sessionId, 'tool.denied', `Denied ${call.name}: ${reason}`);
			}),
			harness.ctx.on('agent/usage', (ref, measured) => {
				publish('usage.updated', {
					sessionId: ref.sessionId,
					lastInputTokens: measured.lastInputTokens,
					window: measured.window,
					windowSource: measured.windowSource,
				});
			}),
			harness.ctx.on('sessions/changed', () => {
				publish('session.updated', {});
			}),
			harness.ctx.on('sessions/deleted', (sessionId) => {
				publish('session.deleted', { sessionId });
			}),
			harness.ctx.on('settings/changed', () => {
				publish('settings.updated', {});
				settingsHost?.schedulePush();
			}),
			harness.ctx.on('checkpoints/changed', () => {
				reviewHost?.scheduleRefresh();
				void fileReviewHost?.refreshAll();
			}),
			harness.ctx.on('tasks/changed', () => {
				publish('tasks.updated', {});
			}),
			harness.ctx.on('catalog/changed', () => {
				publish('skills.updated', {});
			}),
		);

		const guestDeps = {
			host,
			harness,
			ui,
			git,
			chatHost,
			settingsHost,
			reviewHost,
			fileReviewHost,
			apiState,
			exportSession,
			setSelection: (sel: ActiveSelection | null) => { activeSelection = sel; },
			openFileViewer: (path: string, line?: number, endLine?: number) => ui.command('openFileViewer', { path, line, endLine }),
			openFileReview: (path: string) => ui.command('openFileReview', { path }),
			openReview: () => ui.command('openReview'),
			openSettings: (opts: { tab?: string; field?: string; providerId?: string; scope?: 'user' | 'workspace' | 'session'; sessionId?: string }) => {
				ui.command('openSettings', opts);
				settingsHost?.navigate(opts as never);
			},
			openGitDiff: async (path: string, group: 'merge' | 'staged' | 'changes' | 'untracked', repoRoot?: string) => {
				const diff = await git!.diff(path, group, repoRoot);
				ui.command('openGitDiff', diff);
			},
		};

		const tls = options.tlsCert && options.tlsKey
			? { cert: readFileSync(options.tlsCert), key: readFileSync(options.tlsKey) }
			: undefined;
		const webRoot = join(__dirname, 'web');
		server = await startAppServer({
			host: options.host,
			port: options.port,
			cookieSecret: host.files.webCookieSecret(),
			trustedHosts: options.trustedHosts,
			tls,
			maxRequestBytes: 32 * 1024 * 1024,
			defaultPeerInteractions: readOnly ? 'none' : 'answer',
			directAuth: desktopToken
				? { headerName: DESKTOP_HEADER, token: desktopToken, interactions: 'answer' }
				: undefined,
			staticRoot: existsSync(join(webRoot, 'index.html')) ? webRoot : undefined,
			rawHandler: createDesktopRawHandler(guestDeps),
			identity: () => ({
				version,
				workspace: host.directory,
				trusted: host.trusted(),
				sandbox: host.sandboxKind(),
				capabilities: [...host.access.capabilities],
				model: hasModel(),
			}),
			register: (rpc) => {
				registerWebRpcRoutes(rpc, apiState);
				registerDesktopGuestRoutes(rpc, guestDeps);
			},
			audit: (entry) => {
				if (entry.event === 'exchange' || entry.event === 'ws-open') {
					return;
				}
				const msg = '[web] ' + entry.event + (entry.reason ? ' (' + entry.reason + ')' : '')
					+ (entry.path ? ' ' + entry.path : '');
				pushLog(apiState, 'warn', msg);
				process.stderr.write(plain(msg + '\n'));
			},
		});
		events = server.events;

		const loginUrl = server.url + '?token=' + server.token;
		writeOutput(loginUrl + '\n');
		process.stderr.write(plain(
			'Comonad Web — ' + (host.trusted() ? 'trusted' : 'untrusted (read-only)') + ' workspace, sandbox: ' + host.sandboxKind()
			+ (readOnly ? ', approvals: terminal only' : ', approvals: interactive') + '\n'
			+ (tls ? 'Serving HTTPS with the supplied certificate; cookies are Secure.\n' : '')
			+ 'Open the URL above in a browser. Ctrl+C stops the server.',
		) + '\n');
		if (!hasModel()) {
			process.stderr.write(plain('No model provider is configured. Configure one in Settings or run `comonad config provider`.') + '\n');
		}
		if (!options.noOpen) {
			openBrowser(loginUrl);
		}
		await new Promise<void>((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			signal.addEventListener('abort', () => resolve(), { once: true });
		});
		return signal.aborted ? EXIT.cancelled : EXIT.ok;
	} finally {
		ui_safe_cancel(chatHost, settingsHost, reviewHost, git, mentions, reactions);
		for (const entry of pendingApprovals.values()) { entry.resolve('deny'); }
		for (const entry of pendingQuestions.values()) { entry.resolve([]); }
		terminal.close();
		for (const dispose of disposers) { dispose(); }
		if (server) { await server.close().catch(() => {}); }
		if (app) { await app.dispose().catch(() => {}); }
	}
}

function ui_safe_cancel(
	chatHost?: WebChatHost,
	settingsHost?: WebSettingsHost,
	reviewHost?: WebReviewHost,
	git?: WebGitService,
	mentions?: WebMentionsService,
	reactions?: WebReactions,
): void {
	chatHost?.dispose();
	settingsHost?.dispose();
	reviewHost?.dispose();
	git?.dispose();
	mentions?.dispose();
	reactions?.dispose();
}
