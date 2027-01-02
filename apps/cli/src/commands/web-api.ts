// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
	inWorkspace,
	listSessions,
	markForRestore,
	type ApprovalDecision,
	type ApprovalRequest,
	type Harness,
	type QuestionRequest,
	type Session,
} from '@comonad/harness';
import { diffLines, hunkKey, revertHunk } from '@comonad/harness/browser';
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	asReasoningEffort,
	asReferenceRequests,
	asReferenceSpans,
	clip,
	COMONAD_BLOCKS,
	contextCardOf,
	countRaw,
	defaultPromptLayout,
	describe,
	formatTokens,
	GENERATION_LABELS,
	GENERATION_TRIGGERS,
	generationTrigger,
	MODE_LABELS,
	parsePromptLayout,
	parseToolLayout,
	pathEntry,
	preview,
	providersOf,
	publicImages,
	rankEntries,
	readSettings,
	resolveInside,
	SANDBOX_LABELS,
	sanitizeProviderLayer,
	taskGraphViewOf,
	trimWithSpans,
	turnsOf,
	userSkills,
	writeSettings,
	type FileChange,
	type Step,
	type Turn,
} from '@comonad/harness/host';
import { isPriced, providerSecretKey } from '@comonad/model';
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
import type { NodeHost } from '@comonad/host-node';
import { version } from '../../package.json';

const execFileAsync = promisify(execFile);

const MAX_PROMPT_CHARS = 100_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_RAW_BYTES = 32 * 1024 * 1024;
const SHELL_TOOL = /^(?:run_shell|start_shell)/;

const FILE_MIME: Record<string, string> = {
	'.pdf': 'application/pdf',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.svg': 'image/svg+xml',
	'.txt': 'text/plain; charset=utf-8',
	'.md': 'text/markdown; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.ts': 'text/plain; charset=utf-8',
	'.tsx': 'text/plain; charset=utf-8',
	'.js': 'text/plain; charset=utf-8',
	'.jsx': 'text/plain; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.html': 'text/plain; charset=utf-8',
};

export interface PendingApprovalEntry {
	readonly id: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly request: ApprovalRequest;
	readonly createdAt: number;
	readonly resolve: (decision: ApprovalDecision) => void;
}

export interface PendingQuestionEntry {
	readonly id: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly request: QuestionRequest;
	readonly createdAt: number;
	readonly resolve: (answers: string[]) => void;
}

export interface LogEntry {
	readonly at: number;
	readonly level: 'info' | 'warn' | 'error';
	readonly message: string;
}

export interface TraceEntry {
	readonly at: number;
	readonly sessionId: string;
	readonly kind: string;
	readonly summary: string;
	readonly detail?: Record<string, unknown>;
}

export interface WebApiState {
	readonly host: NodeHost;
	readonly harness: Harness;
	readonly interactive: boolean;
	readonly readOnly: boolean;
	readonly active: Map<string, { turnId: string; abort: AbortController }>;
	readonly pendingApprovals: Map<string, PendingApprovalEntry>;
	readonly pendingQuestions: Map<string, PendingQuestionEntry>;
	readonly logs: LogEntry[];
	readonly traces: TraceEntry[];
	readonly publish: (type: string, payload?: Record<string, unknown>) => void;
	readonly runTurn: (
		sessionId: string,
		input: { text: string; references?: unknown[]; referenceSpans?: unknown[]; attachments?: unknown[]; trigger?: string } | { resume: true },
		turnId: string,
		abort: AbortController,
	) => Promise<void>;
	readonly mask: (value: string) => string;
}

export function pushLog(state: WebApiState, level: LogEntry['level'], message: string): void {
	state.logs.push({ at: Date.now(), level, message: state.mask(message) });
	if (state.logs.length > 500) {
		state.logs.splice(0, state.logs.length - 500);
	}
}

export function pushTrace(state: WebApiState, sessionId: string, kind: string, summary: string, detail?: Record<string, unknown>): void {
	state.traces.push({ at: Date.now(), sessionId, kind, summary: state.mask(summary), detail });
	if (state.traces.length > 500) {
		state.traces.splice(0, state.traces.length - 500);
	}
}

function splitChoices(labels: Record<string, string>): { id: string; label: string; description: string }[] {
	return Object.entries(labels).map(([id, label]) => ({ id, label, description: '' }));
}

function shellArgument(name: string | undefined, args: string | undefined, key: 'command' | 'description'): string | undefined {
	if (!name || !SHELL_TOOL.test(name)) {
		return undefined;
	}
	try {
		const value = (JSON.parse(args ?? '{}') as Record<string, unknown>)[key];
		return typeof value === 'string' ? value : undefined;
	} catch {
		return undefined;
	}
}

function cacheDetail(usage: Session['usage']): string {
	if (!usage?.requests || usage.cachedTokens === undefined || usage.inputTokens <= 0) {
		return '';
	}
	const share = Math.min(100, Math.round((usage.cachedTokens / usage.inputTokens) * 100));
	const last = usage.last && usage.last.input > 0 && usage.last.cached !== undefined
		? ` · last ${Math.min(100, Math.round((usage.last.cached / usage.last.input) * 100))}%`
		: '';
	const written = usage.cacheWriteTokens ? ` · write ${formatTokens(usage.cacheWriteTokens)}` : '';
	return `cache ${formatTokens(usage.cachedTokens)} (${share}%)${last}${written}`;
}

function pricedFor(state: WebApiState, model: string | undefined): boolean {
	const service = state.harness.ctx.get('model') as unknown as { modelInfo?: (id: string) => { pricing?: unknown } | undefined } | undefined;
	return isPriced(service?.modelInfo?.(model ?? '')?.pricing as never);
}

function sessionDetail(session: Pick<Session, 'usage' | 'turnIndex'> | undefined, priced = true): string {
	const usage = session?.usage;
	const total = usage ? usage.inputTokens + usage.outputTokens : 0;
	const cost = usage && usage.cost > 0 ? '$' + usage.cost.toFixed(3) : priced ? '$0.000' : '—';
	return [
		usage && usage.requests ? `${formatTokens(total)} tokens · ${cost}` : '',
		usage && usage.requests ? cacheDetail(usage) : '',
		session ? `turn ${session.turnIndex}` : '',
	].filter(Boolean).join('  ·  ');
}

function stepPayload(state: WebApiState, step: Step, session?: Session): Record<string, unknown> {
	return {
		kind: step.kind,
		text: step.kind === 'text' || step.text === undefined ? step.text : clip(step.text, 60_000),
		id: step.id,
		name: step.name,
		args: step.args === undefined ? undefined : clip(step.args, 4_000),
		command: shellArgument(step.name, step.args, 'command'),
		description: shellArgument(step.name, step.args, 'description')?.replace(/\s+/g, ' ').trim(),
		result: step.result === undefined ? undefined : clip(step.result, 40_000),
		images: publicImages(step.images),
		tokens: step.kind === 'thought' ? countRaw(step.text ?? '') : undefined,
		subagentId:
			step.kind === 'tool' && step.id && session?.subagents && Object.hasOwn(session.subagents, step.id)
				? session.subagents[step.id]
				: undefined,
		note: step.kind === 'note' && step.note
			? {
				anchor: step.note.anchor, at: step.note.at, version: step.note.version,
				folded: step.note.folded, covers: step.note.covers, before: step.note.before,
				after: step.note.after, window: step.note.window, summary: clip(step.note.summary, 20_000),
			}
			: undefined,
		status: step.status,
		ms: step.ms,
		at: step.at,
	};
}

function restorePossible(state: WebApiState, session: Session | undefined, turn: Turn | undefined): boolean {
	const checkpoints = (state.harness.ctx as unknown as { get?: (name: string) => unknown }).get?.('checkpoints');
	return Boolean(
		session && turn && turn.promptAt !== undefined && session.policy.workingDirectory
		&& checkpoints && markForRestore(session.marks, turn.promptAt),
	);
}

function buildTurnsPayload(state: WebApiState, session: Session, before?: number, limit = 80): Record<string, unknown> {
	const all = turnsOf(session.transcript, 0, session.notes ?? []);
	const found = before === undefined ? all.length : all.findIndex(turn => turn.index >= before);
	const end = found < 0 ? all.length : found;
	const page = Math.max(1, Math.min(limit, 200));
	const start = Math.max(0, end - page);
	const running = state.active.has(session.id) || state.harness.ctx.agent.isRunning(session.id);
	const liveIndex = running ? all[all.length - 1]?.index : undefined;
	const attachments = (state.harness.ctx as unknown as { attachments?: { publicAttachments?: (items: readonly unknown[]) => unknown[] | undefined } }).attachments;
	return {
		sessionId: session.id,
		turns: all.slice(start, end).map(turn => ({
			index: turn.index,
			live: turn.index === liveIndex,
			sessionId: session.id,
			prompt: state.mask(turn.prompt),
			...(turn.synthetic ? { synthetic: true } : {}),
			...(turn.origin ? { origin: turn.origin } : {}),
			...(turn.notice ? { notice: turn.notice } : {}),
			promptAttachments: attachments?.publicAttachments?.(turn.promptAttachments ?? []) ?? [],
			references: turn.references,
			referenceSpans: turn.promptSpans,
			swipes: turn.swipes,
			swipeId: turn.swipeId,
			continued: turn.continued,
			files: restorePossible(state, session, turn),
			at: turn.at,
			startedAt: turn.startedAt,
			endedAt: turn.endedAt,
			steps: turn.steps.map(step => stepPayload(state, step, session)),
		})),
		summary: session.modelContext
			? {
				text: state.mask(session.modelContext.summary),
				covers: session.modelContext.covers,
				version: session.modelContext.version,
				at: session.modelContext.at,
				model: session.modelContext.model,
				coveredTurns: all.filter(turn => turn.at <= session.modelContext!.covers).length,
			}
			: undefined,
		quietReplies: (session.quietReplies ?? []).map(reply => ({
			id: reply.id,
			anchor: reply.anchor,
			text: state.mask(reply.text),
			steps: (reply.steps ?? []).map(step => stepPayload(state, step, session)),
		})),
		firstTurnIndex: all[start]?.index,
		totalTurns: all.length,
		hasMore: start > 0,
		running,
	};
}

function decisionCounts(state: WebApiState): Record<string, { approvals: number; questions: number }> {
	const counts = new Map<string, { approvals: number; questions: number }>();
	const bump = (sessionId: string, key: 'approvals' | 'questions'): void => {
		const row = counts.get(sessionId) ?? { approvals: 0, questions: 0 };
		row[key]++;
		counts.set(sessionId, row);
	};
	for (const entry of state.pendingApprovals.values()) {
		bump(entry.sessionId, 'approvals');
	}
	for (const entry of state.pendingQuestions.values()) {
		bump(entry.sessionId, 'questions');
	}
	return Object.fromEntries(counts);
}

function serializeApproval(state: WebApiState, entry: PendingApprovalEntry): Record<string, unknown> {
	return {
		id: entry.id,
		sessionId: entry.sessionId,
		turnId: entry.turnId,
		reason: state.mask(entry.request.reason),
		rule: entry.request.remember?.rule ? state.mask(entry.request.remember.rule) : undefined,
		createdAt: entry.createdAt,
		calls: entry.request.calls.map(call => ({
			id: state.mask(call.id),
			name: state.mask(call.name),
			args: preview(call.arguments, 8_000),
			details: state.mask(call.arguments),
		})),
	};
}

function serializeQuestion(state: WebApiState, entry: PendingQuestionEntry): Record<string, unknown> {
	return {
		id: entry.id,
		sessionId: entry.sessionId,
		turnId: entry.turnId,
		question: state.mask(String(entry.request.question ?? '')),
		options: Array.isArray(entry.request.options) ? entry.request.options.map(option => state.mask(String(option))) : undefined,
		multi: entry.request.multi === true,
		createdAt: entry.createdAt,
	};
}

function modelFacts(state: WebApiState, config: Record<string, any>): {
	modelWindow: number;
	thinking: Record<string, unknown> | undefined;
	reasoningEffortResolved: string | undefined;
} {
	const service = state.harness.ctx.get('model') as unknown as Record<string, any>;
	const model = config.model as string;
	const route = service.resolveRoute(model) as { model: string };
	const provider = route.model.startsWith('local/') ? undefined : service.providerFor(model);
	const selected = provider && config.providers?.[provider.id];
	if (!service.known(model) || (provider && (selected?.base !== provider.base || selected?.wire !== provider.wire))) {
		return { modelWindow: 0, thinking: undefined, reasoningEffortResolved: undefined };
	}
	const info = service.modelInfo(model) as { contextWindow?: number; thinking?: { supported?: boolean } } | undefined;
	const view = service.thinkingFor(model, config.reasoningEffort) as Record<string, any>;
	const supported = info?.thinking?.supported;
	return {
		modelWindow: info?.contextWindow ?? 0,
		thinking: {
			...view,
			supported,
			efforts: supported === false ? [] : view.efforts,
			canDisable: supported !== false && view.canDisable,
		},
		reasoningEffortResolved: view.mode === 'level' ? view.level : view.mode === 'off' ? 'none' : 'auto',
	};
}

export function exportSessionMarkdown(session: Session): string {
	const lines: string[] = [`# ${session.title || session.id}`, ''];
	const turns = turnsOf(session.transcript, 0, session.notes ?? []);
	for (const turn of turns) {
		lines.push(`## Turn ${turn.index + 1}`, '', '**User:**', '', turn.prompt, '');
		for (const step of turn.steps) {
			if (step.kind === 'thought' && step.text) {
				lines.push('<details><summary>Thinking</summary>', '', step.text, '', '</details>', '');
			} else if (step.kind === 'tool') {
				lines.push(`**Tool:** \`${step.name ?? 'tool'}\``, '');
				if (step.args) {
					lines.push('```json', step.args, '```', '');
				}
				if (step.result) {
					lines.push('```', step.result.slice(0, 8_000), '```', '');
				}
			} else if (step.kind === 'text' && step.text) {
				lines.push(step.text, '');
			}
		}
	}
	return lines.join('\n');
}

function hasModel(host: NodeHost): boolean {
	try {
		return host.entries().length > 0;
	} catch {
		return false;
	}
}

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync('git', args, { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
}

interface GitChangeItem {
	path: string;
	group: 'staged' | 'changes' | 'untracked' | 'merge';
	code: string;
}

async function getGitStatus(cwd: string): Promise<{ isRepo: boolean; branch: string; changes: GitChangeItem[] }> {
	try {
		await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
	} catch {
		return { isRepo: false, branch: '', changes: [] };
	}
	let branch = '';
	try {
		const { stdout } = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
		branch = stdout.trim();
	} catch {
		branch = '';
	}
	const { stdout } = await runGit(cwd, ['status', '--porcelain=v1', '-uall']);
	const changes: GitChangeItem[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (line.length < 4) {
			continue;
		}
		const x = line[0];
		const y = line[1];
		const rawPath = line.slice(3).trim();
		const path = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()! : rawPath;
		if (x === '?' && y === '?') {
			changes.push({ path, group: 'untracked', code: '??' });
		} else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
			changes.push({ path, group: 'merge', code: x + y });
		} else {
			if (x !== ' ') {
				changes.push({ path, group: 'staged', code: x });
			}
			if (y !== ' ') {
				changes.push({ path, group: 'changes', code: y });
			}
		}
	}
	return { isRepo: true, branch, changes };
}

function walkWorkspaceFiles(root: string, limit: number): string[] {
	const results: string[] = [];
	const skip = new Set(['.git', 'node_modules', 'dist', 'out', '.next', '.vite', '.comonad']);
	const walk = (dir: string, rel: string): void => {
		if (results.length >= limit) {
			return;
		}
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (results.length >= limit) {
				return;
			}
			if (skip.has(entry.name)) {
				continue;
			}
			const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
			const nextFull = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(nextFull, nextRel);
			} else if (entry.isFile()) {
				results.push(nextRel);
			}
		}
	};
	walk(root, '');
	return results;
}

function serializeChange(change: FileChange): Record<string, unknown> {
	const hunks = change.hunks ?? (!change.binary && !change.truncated ? diffLines(change.baseline, change.current).hunks : []);
	return {
		path: change.path,
		kind: change.created ? 'added' : change.deleted ? 'deleted' : 'modified',
		baseline: change.baseline,
		current: change.current,
		binary: change.binary,
		truncated: change.truncated,
		changedOutside: change.changedOutside,
		hunks: hunks.map((hunk, index) => ({
			index,
			key: hunkKey(hunk),
			oldStart: hunk.oldStart,
			oldLines: hunk.oldLines,
			newStart: hunk.newStart,
			newLines: hunk.newLines,
			lines: hunk.lines,
		})),
	};
}

function ensureSession(state: WebApiState, sessionId: string): Session {
	const session = state.harness.ctx.sessions.get(sessionId);
	if (!session) {
		throw new RpcError('not_found', 404, 'Session not found.');
	}
	return session;
}

function serializeSessionRow(state: WebApiState, item: { id: string; title: string; updatedAt: number; cursor?: unknown; workspace?: string }): Record<string, unknown> {
	const waiting = decisionCounts(state)[item.id];
	return {
		id: item.id,
		title: state.mask(item.title),
		updatedAt: item.updatedAt,
		suspended: !!item.cursor,
		running: state.active.has(item.id) || state.harness.ctx.agent.isRunning(item.id),
		waitingApprovals: waiting?.approvals ?? 0,
		waitingQuestions: waiting?.questions ?? 0,
		workspace: item.workspace,
	};
}

export function createRawFileHandler(host: NodeHost) {
	return (request: IncomingMessage, response: ServerResponse, pathname: string): boolean => {
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return false;
		}
		const prefix = '/files/';
		if (!pathname.startsWith(prefix)) {
			return false;
		}
		let rel: string;
		try {
			rel = decodeURIComponent(pathname.slice(prefix.length));
		} catch {
			response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('Bad path.');
			return true;
		}
		let full: string;
		try {
			full = resolveInside(host.directory, rel);
		} catch {
			response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('Forbidden.');
			return true;
		}
		if (!existsSync(full) || !statSync(full).isFile()) {
			response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('Not found.');
			return true;
		}
		const info = statSync(full);
		if (info.size > MAX_RAW_BYTES) {
			response.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('File too large.');
			return true;
		}
		const body = readFileSync(full);
		const ext = extname(full).toLowerCase();
		const mime = FILE_MIME[ext] ?? 'application/octet-stream';
		const headers: Record<string, string | number> = {
			'Content-Type': mime,
			'Content-Length': body.length,
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "sandbox; default-src 'none'",
		};
		if (ext === '.svg') {
			headers['Content-Disposition'] = 'attachment';
		}
		response.writeHead(200, headers);
		response.end(request.method === 'HEAD' ? undefined : body);
		return true;
	};
}

export function registerWebRpcRoutes(rpc: RpcRouter, state: WebApiState): void {
	const { host, harness } = state;
	const ctx = harness.ctx;
	const services = ctx as unknown as Record<string, any>;

	// ---------------------------------------------------------------- bootstrap
	rpc.register('bootstrap', 'get', {}, (_args, context) => {
		const config = ctx.settings.get(ctx.sessions.active() as never) as unknown as Record<string, any>;
		return {
			version,
			workspace: host.directory,
			trusted: host.trusted(),
			sandbox: host.sandboxKind(),
			capabilities: [...host.access.capabilities],
			model: hasModel(host),
			modelLabel: services.model.describe(config.model),
			interactive: state.interactive,
			readOnly: state.readOnly,
			interactions: context.peer.interactions,
			waiting: decisionCounts(state),
		};
	});

	// ---------------------------------------------------------------- sessions
	rpc.register('session', 'list', {}, (args) => {
		rejectUnknownKeys(args, ['scope']);
		const scope = optionalString(args, 'scope', 16) ?? 'workspace';
		const history = ctx.sessions.history() as unknown as { id: string; title: string; updatedAt: number; cursor?: unknown; workspace?: string }[];
		if (history.length) {
			host.protectHistory(host.trusted());
		}
		const filtered = scope === 'all' ? history : history.filter(item => inWorkspace(item as never, host.directory));
		return filtered
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.map(item => serializeSessionRow(state, item));
	});

	rpc.register('session', 'create', {}, () => {
		const session = harness.createSession();
		ctx.sessions.setActive(session.id);
		state.publish('session.created', { sessionId: session.id, session: serializeSessionRow(state, session) });
		return { id: session.id };
	});

	rpc.register('session', 'setActive', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		ctx.sessions.setActive(sessionId);
		return { sessionId };
	});

	rpc.register('session', 'get', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const session = ensureSession(state, sessionId);
		const config = ctx.settings.get(session as never) as unknown as Record<string, any>;
		const facts = modelFacts(state, config);
		const priced = pricedFor(state, config.model);
		const windowTokens = ctx.agent.windowFor(session);
		return {
			id: session.id,
			title: state.mask(session.title),
			updatedAt: session.updatedAt,
			running: state.active.has(session.id) || ctx.agent.isRunning(session.id),
			suspended: Boolean(session.cursor),
			pause: session.cursor ? services.agent.pausedTurn?.(session) : undefined,
			card: contextCardOf({
				measured: session.lastInputTokens,
				snapshot: session.lastContext,
				window: windowTokens,
				windowSource: ctx.agent.windowSourceFor(session),
				sessionDetail: sessionDetail(session, priced),
			}),
			settings: {
				model: config.model,
				modelLabel: services.model.describe(config.model),
				modelReady: services.model.known(config.model),
				mode: config.mode,
				approval: config.approval,
				approvalResponse: config.approvalResponse,
				sandboxMode: config.sandboxMode,
				network: config.network,
				reasoningEffort: config.reasoningEffort,
				reasoningEffortResolved: facts.reasoningEffortResolved,
				thinking: facts.thinking,
				contextWindow: config.contextWindow,
				windowTokens,
				modelWindow: facts.modelWindow,
				displayForm: config.displayForm,
				toolCard: config.toolCard,
				autoCollapseProcess: config.autoCollapseProcess,
				promptFoldLines: config.promptFoldLines,
			},
			todos: services.agent.todos(session.id).map((todo: any) => ({ status: todo.status, text: state.mask(todo.text) })),
			taskBoard: services.orchestrator.board(session),
			goal: session.goal ?? null,
		};
	});

	rpc.register('session', 'turns', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'before', 'limit']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const before = optionalInteger(args, 'before', 0, 1_000_000);
		const limit = optionalInteger(args, 'limit', 1, 200) ?? 80;
		const session = ensureSession(state, sessionId);
		return buildTurnsPayload(state, session, before, limit);
	});

	rpc.register('session', 'fork', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'length']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const length = optionalInteger(args, 'length', 0, 1_000_000);
		const forked = length !== undefined ? ctx.sessions.forkAt(sessionId, length) : ctx.sessions.fork(sessionId);
		ctx.sessions.setActive(forked.id);
		state.publish('session.created', { sessionId: forked.id, session: serializeSessionRow(state, forked) });
		return { id: forked.id };
	});

	rpc.register('session', 'rename', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'title']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const title = requiredString(args, 'title', 200).trim();
		const session = ensureSession(state, sessionId);
		session.title = title;
		session.updatedAt = Date.now();
		ctx.sessions.save(session);
		state.publish('session.updated', { sessionId, title });
		return { id: sessionId, title };
	});

	rpc.register('session', 'delete', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const active = state.active.get(sessionId);
		if (active) {
			active.abort.abort();
		}
		ctx.sessions.remove(sessionId);
		state.publish('session.deleted', { sessionId });
		return { deleted: true };
	});

	rpc.register('session', 'search', {}, async (args) => {
		rejectUnknownKeys(args, ['query', 'scope']);
		const query = requiredString(args, 'query', 512);
		const scope = optionalString(args, 'scope', 16) ?? 'workspace';
		const controller = new AbortController();
		const hits = await ctx.sessions.searchHistory(
			query,
			scope === 'all' ? undefined : host.directory,
			controller.signal,
			40,
		);
		return hits.map((hit: any) => ({
			sessionId: hit.sessionId ?? hit.id,
			title: state.mask(String(hit.title ?? '')),
			snippet: state.mask(String(hit.snippet ?? hit.text ?? '')),
			turnIndex: hit.turnIndex,
		}));
	});

	rpc.register('session', 'export', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const session = ensureSession(state, sessionId);
		return {
			filename: `${(session.title || session.id).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60) || 'session'}.md`,
			markdown: state.mask(exportSessionMarkdown(session)),
		};
	});

	// ---------------------------------------------------------------- turns
	rpc.register('turn', 'start', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'text', 'references', 'referenceSpans', 'attachments']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const text = optionalString(args, 'text', MAX_PROMPT_CHARS) ?? '';
		const references = asReferenceRequests(optionalArray(args, 'references', 100)) ?? [];
		const rawSpans = optionalArray(args, 'referenceSpans', 100);
		const trimmed = trimWithSpans(text, rawSpans as never);
		const spans = asReferenceSpans(trimmed.spans, trimmed.text, references, 'ingest') ?? [];
		const attachments = optionalArray(args, 'attachments', 20) ?? [];
		if (!trimmed.text.trim() && !references.length && !attachments.length) {
			throw new RpcError('invalid_request', 400, 'Expected a non-empty prompt.');
		}
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'A turn is already running in this session.');
		}
		const turnId = randomUUID();
		const abort = new AbortController();
		state.active.set(sessionId, { turnId, abort });
		state.publish('turn.start', { sessionId, turnId, text: state.mask(trimmed.text.trim()) });
		void state.runTurn(sessionId, { text: trimmed.text.trim(), references, referenceSpans: spans, attachments }, turnId, abort).finally(() => {
			if (state.active.get(sessionId)?.turnId === turnId) {
				state.active.delete(sessionId);
			}
		});
		return { sessionId, turnId };
	});

	rpc.register('turn', 'resume', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'A turn is already running in this session.');
		}
		const turnId = randomUUID();
		const abort = new AbortController();
		state.active.set(sessionId, { turnId, abort });
		void state.runTurn(sessionId, { resume: true }, turnId, abort).finally(() => {
			if (state.active.get(sessionId)?.turnId === turnId) {
				state.active.delete(sessionId);
			}
		});
		return { sessionId, turnId };
	});

	rpc.register('turn', 'cancel', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const current = state.active.get(sessionId);
		let cancelled = false;
		if (current) {
			current.abort.abort();
			cancelled = true;
		}
		if (ctx.agent.stop(sessionId)) {
			cancelled = true;
		}
		return { cancelled };
	});

	rpc.register('turn', 'regenerate', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'Stop the active turn first.');
		}
		const session = ensureSession(state, sessionId);
		const turns = turnsOf(session.transcript, 0, session.notes ?? []);
		const tail = turns[turns.length - 1];
		if (!tail) {
			throw new RpcError('invalid_request', 400, 'There is nothing to regenerate yet.');
		}
		const turnId = randomUUID();
		const abort = new AbortController();
		state.active.set(sessionId, { turnId, abort });
		state.publish('turn.start', { sessionId, turnId, text: '[regenerate]', replaces: tail.index });
		void state.runTurn(sessionId, { text: '', trigger: 'regenerate' }, turnId, abort).finally(() => {
			if (state.active.get(sessionId)?.turnId === turnId) {
				state.active.delete(sessionId);
			}
		});
		return { sessionId, turnId };
	});

	rpc.register('turn', 'editPrompt', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'turnIndex', 'text']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const turnIndex = optionalInteger(args, 'turnIndex', 0, 1_000_000);
		const text = requiredString(args, 'text', MAX_PROMPT_CHARS);
		if (turnIndex === undefined) {
			throw new RpcError('invalid_request', 400, 'Expected turnIndex.');
		}
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'Stop the active turn first.');
		}
		const session = ensureSession(state, sessionId);
		const turns = turnsOf(session.transcript, 0, session.notes ?? []);
		const target = turns.find(turn => turn.index === turnIndex);
		if (!target || target.promptAt === undefined) {
			throw new RpcError('not_found', 404, 'Turn not found.');
		}
		const err = ctx.sessions.rewriteAt(session, target.promptAt);
		if (err) {
			throw new RpcError('invalid_request', 400, err);
		}
		ctx.sessions.save(session);
		const turnId = randomUUID();
		const abort = new AbortController();
		state.active.set(sessionId, { turnId, abort });
		state.publish('turn.start', { sessionId, turnId, text: state.mask(text) });
		void state.runTurn(sessionId, { text }, turnId, abort).finally(() => {
			if (state.active.get(sessionId)?.turnId === turnId) {
				state.active.delete(sessionId);
			}
		});
		return { sessionId, turnId };
	});

	rpc.register('turn', 'setSwipe', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'swipeIndex', 'turnIndex']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const swipeIndex = optionalInteger(args, 'swipeIndex', 0, 1000) ?? 0;
		const turnIndex = optionalInteger(args, 'turnIndex', 0, 1_000_000);
		const ok = ctx.sessions.setSwipe(sessionId, swipeIndex, turnIndex);
		state.publish('session.updated', { sessionId });
		return { ok };
	});

	rpc.register('turn', 'deleteMessages', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'fromTurnIndex']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const fromTurnIndex = optionalInteger(args, 'fromTurnIndex', 0, 1_000_000);
		if (fromTurnIndex === undefined) {
			throw new RpcError('invalid_request', 400, 'Expected fromTurnIndex.');
		}
		const session = ensureSession(state, sessionId);
		const result = ctx.sessions.deleteFrom(session, fromTurnIndex);
		if (typeof result === 'string') {
			throw new RpcError('invalid_request', 400, result);
		}
		state.publish('session.updated', { sessionId });
		return result;
	});

	rpc.register('turn', 'resetTodos', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const ok = ctx.agent.clearTodos(sessionId);
		state.publish('todos.updated', { sessionId, todos: services.agent.todos(sessionId) });
		return { ok };
	});

	rpc.register('turn', 'stopSubagents', {}, async (args) => {
		rejectUnknownKeys(args, []);
		await ctx.agent.stopAll();
		return { stopped: true };
	});

	// ---------------------------------------------------------------- interactions (owner answer)
	rpc.register('interaction', 'listPending', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = optionalString(args, 'sessionId', 128);
		return {
			approvals: [...state.pendingApprovals.values()]
				.filter(entry => !sessionId || entry.sessionId === sessionId)
				.map(entry => serializeApproval(state, entry)),
			questions: [...state.pendingQuestions.values()]
				.filter(entry => !sessionId || entry.sessionId === sessionId)
				.map(entry => serializeQuestion(state, entry)),
			counts: decisionCounts(state),
		};
	});

	const decideApproval = (args: Record<string, unknown>) => {
		rejectUnknownKeys(args, ['id', 'decision']);
		const id = requiredString(args, 'id', 256);
		const decisionRaw = requiredString(args, 'decision', 32);
		if (decisionRaw !== 'allow' && decisionRaw !== 'always' && decisionRaw !== 'deny') {
			throw new RpcError('invalid_request', 400, 'Decision must be allow, always or deny.');
		}
		const entry = state.pendingApprovals.get(id);
		if (!entry) {
			throw new RpcError('not_found', 404, 'Approval request is no longer pending.');
		}
		state.pendingApprovals.delete(id);
		entry.resolve(decisionRaw);
		pushTrace(state, entry.sessionId, 'approval', `Decision: ${decisionRaw}`, { id, reason: entry.request.reason });
		state.publish('approval.decided', { id, sessionId: entry.sessionId, turnId: entry.turnId, decision: decisionRaw });
		state.publish('decision.counts', { waiting: decisionCounts(state) });
		return { id, decision: decisionRaw };
	};

	rpc.register('approval', 'decide', { interactions: 'answer' }, decideApproval);
	rpc.register('interaction', 'approve', { interactions: 'answer' }, decideApproval);

	rpc.register('interaction', 'answer', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['id', 'answers']);
		const id = requiredString(args, 'id', 256);
		const rawAnswers = optionalArray(args, 'answers', 100) ?? [];
		const answers = rawAnswers.map(item => String(item).slice(0, 8_000));
		const entry = state.pendingQuestions.get(id);
		if (!entry) {
			throw new RpcError('not_found', 404, 'Question is no longer pending.');
		}
		state.pendingQuestions.delete(id);
		entry.resolve(answers);
		state.publish('question.answered', { id, sessionId: entry.sessionId, turnId: entry.turnId, answers });
		state.publish('decision.counts', { waiting: decisionCounts(state) });
		return { id, answers };
	});

	// ---------------------------------------------------------------- workspace / files / diff review
	rpc.register('workspace', 'listFiles', {}, (args) => {
		rejectUnknownKeys(args, ['query', 'limit']);
		const query = optionalString(args, 'query', 256) ?? '';
		const limit = optionalInteger(args, 'limit', 1, 5000) ?? 500;
		const files = walkWorkspaceFiles(host.directory, Math.max(limit, 2000));
		const filtered = query
			? files.filter(file => file.toLowerCase().includes(query.toLowerCase()))
			: files;
		return { workspace: host.directory, files: filtered.slice(0, limit) };
	});

	rpc.register('workspace', 'readFile', {}, (args) => {
		rejectUnknownKeys(args, ['path']);
		const rel = requiredString(args, 'path', 1024);
		let full: string;
		try {
			full = resolveInside(host.directory, rel);
		} catch {
			throw new RpcError('forbidden', 403, 'Path escapes workspace.');
		}
		if (!existsSync(full) || !statSync(full).isFile()) {
			throw new RpcError('not_found', 404, 'File not found.');
		}
		const info = statSync(full);
		const ext = extname(full).toLowerCase();
		if (ext === '.pdf' || ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)) {
			return { path: rel, binary: true, size: info.size, url: '/files/' + rel.split('/').map(encodeURIComponent).join('/') };
		}
		if (info.size > MAX_READ_BYTES) {
			return { path: rel, truncated: true, size: info.size, content: readFileSync(full, 'utf8').slice(0, MAX_READ_BYTES) };
		}
		return { path: rel, binary: false, truncated: false, size: info.size, content: readFileSync(full, 'utf8') };
	});

	rpc.register('workspace', 'mention', {}, (args) => {
		rejectUnknownKeys(args, ['query', 'sessionId']);
		const query = optionalString(args, 'query', 256) ?? '';
		const files = walkWorkspaceFiles(host.directory, 1000);
		const rankedFiles = rankEntries(query, files.map(p => pathEntry(p)), 20)
			.map((entry) => ({ kind: 'file', id: entry.path, label: entry.path, detail: '' }));
		const skills = userSkills(services.catalog.skills).map((skill: any) => ({
			kind: 'skill', id: skill.id, label: skill.name, detail: skill.description ?? '',
		}));
		const matchedSkills = skills.filter((item: any) =>
			!query || item.label.toLowerCase().includes(query.toLowerCase()) || item.detail.toLowerCase().includes(query.toLowerCase()),
		).slice(0, 10);
		const sessions = (ctx.sessions.history() as any[])
			.filter(item => inWorkspace(item, host.directory) && (!query || String(item.title ?? '').toLowerCase().includes(query.toLowerCase())))
			.slice(0, 8)
			.map(item => ({ kind: 'session', id: item.id, label: state.mask(item.title || item.id), detail: 'Session' }));
		return { items: [...matchedSkills, ...rankedFiles, ...sessions] };
	});

	rpc.register('workspace', 'changes', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const pending = await ctx.checkpoints.pending(host.directory, sessionId);
		const changes: Record<string, unknown>[] = [];
		for (const item of pending.files) {
			try {
				const detail = await ctx.checkpoints.change(host.directory, sessionId, item.path);
				changes.push(serializeChange(detail));
			} catch {
				// Skip files that disappeared mid-scan.
			}
		}
		return { sessionId, files: changes };
	});

	rpc.register('workspace', 'keepFile', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId', 'path']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const path = requiredString(args, 'path', 1024);
		await ctx.checkpoints.keep(host.directory, sessionId, [path]);
		state.publish('changes.updated', { sessionId });
		return { ok: true };
	});

	rpc.register('workspace', 'undoFile', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId', 'path']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const path = requiredString(args, 'path', 1024);
		await ctx.checkpoints.undo(host.directory, sessionId, [path], { overwrite: 'all' });
		state.publish('changes.updated', { sessionId });
		return { ok: true };
	});

	rpc.register('workspace', 'keepHunk', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId', 'path', 'hunkKey']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const path = requiredString(args, 'path', 1024);
		const targetKey = requiredString(args, 'hunkKey', 256);
		const change = await ctx.checkpoints.change(host.directory, sessionId, path);
		const hunks = change.hunks ?? diffLines(change.baseline, change.current).hunks;
		const hunk = hunks.find(h => hunkKey(h) === targetKey);
		if (!hunk) {
			throw new RpcError('conflict', 409, 'Hunk is stale.');
		}
		await ctx.checkpoints.keepHunk(host.directory, sessionId, path, hunk, { overwrite: 'all' });
		state.publish('changes.updated', { sessionId });
		return { ok: true };
	});

	rpc.register('workspace', 'undoHunk', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId', 'path', 'hunkKey']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const path = requiredString(args, 'path', 1024);
		const targetKey = requiredString(args, 'hunkKey', 256);
		const change = await ctx.checkpoints.change(host.directory, sessionId, path);
		const hunks = change.hunks ?? diffLines(change.baseline, change.current).hunks;
		const hunk = hunks.find(h => hunkKey(h) === targetKey);
		if (!hunk) {
			throw new RpcError('conflict', 409, 'Hunk is stale.');
		}
		const full = resolveInside(host.directory, path);
		const diskText = readFileSync(full, 'utf8');
		const nextText = revertHunk(diskText, hunk);
		writeFileSync(full, nextText, 'utf8');
		state.publish('changes.updated', { sessionId });
		return { ok: true };
	});

	rpc.register('workspace', 'keepAll', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const pending = await ctx.checkpoints.pending(host.directory, sessionId);
		await ctx.checkpoints.keep(host.directory, sessionId, pending.files.map(item => item.path));
		state.publish('changes.updated', { sessionId });
		return { ok: true };
	});

	rpc.register('workspace', 'undoAll', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const pending = await ctx.checkpoints.pending(host.directory, sessionId);
		await ctx.checkpoints.undo(host.directory, sessionId, pending.files.map(item => item.path), { overwrite: 'all' });
		state.publish('changes.updated', { sessionId });
		return { ok: true };
	});

	rpc.register('workspace', 'listDirs', {}, (args) => {
		rejectUnknownKeys(args, ['path']);
		const target = resolve(optionalString(args, 'path', 2048) ?? host.directory);
		if (!existsSync(target) || !statSync(target).isDirectory()) {
			throw new RpcError('not_found', 404, 'Directory not found.');
		}
		const entries = readdirSync(target, { withFileTypes: true })
			.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
			.map(entry => ({ name: entry.name, path: join(target, entry.name) }))
			.sort((a, b) => a.name.localeCompare(b.name));
		return { current: target, parent: resolve(target, '..'), entries };
	});

	// ---------------------------------------------------------------- git
	rpc.register('git', 'status', {}, async () => getGitStatus(host.directory));

	rpc.register('git', 'diff', {}, async (args) => {
		rejectUnknownKeys(args, ['path', 'staged']);
		const rel = requiredString(args, 'path', 1024);
		const staged = optionalBoolean(args, 'staged') ?? false;
		resolveInside(host.directory, rel);
		const cmdArgs = staged ? ['diff', '--cached', '--', rel] : ['diff', '--', rel];
		try {
			const { stdout } = await runGit(host.directory, cmdArgs);
			return { path: rel, staged, diff: stdout };
		} catch (error) {
			throw new RpcError('git_error', 500, describe(error));
		}
	});

	rpc.register('git', 'stage', {}, async (args) => {
		rejectUnknownKeys(args, ['path']);
		const rel = requiredString(args, 'path', 1024);
		resolveInside(host.directory, rel);
		await runGit(host.directory, ['add', '--', rel]);
		return getGitStatus(host.directory);
	});

	rpc.register('git', 'unstage', {}, async (args) => {
		rejectUnknownKeys(args, ['path']);
		const rel = requiredString(args, 'path', 1024);
		resolveInside(host.directory, rel);
		await runGit(host.directory, ['restore', '--staged', '--', rel]);
		return getGitStatus(host.directory);
	});

	rpc.register('git', 'discard', {}, async (args) => {
		rejectUnknownKeys(args, ['path', 'untracked']);
		const rel = requiredString(args, 'path', 1024);
		const untracked = optionalBoolean(args, 'untracked') ?? false;
		resolveInside(host.directory, rel);
		if (untracked) {
			await runGit(host.directory, ['clean', '-fd', '--', rel]);
		} else {
			await runGit(host.directory, ['restore', '--', rel]);
		}
		return getGitStatus(host.directory);
	});

	rpc.register('git', 'stageAll', {}, async () => {
		await runGit(host.directory, ['add', '-A']);
		return getGitStatus(host.directory);
	});

	rpc.register('git', 'unstageAll', {}, async () => {
		await runGit(host.directory, ['restore', '--staged', '.']);
		return getGitStatus(host.directory);
	});

	// ---------------------------------------------------------------- tasks / subagents
	rpc.register('task', 'list', {}, () => {
		return ctx.tasks.list().map((task: any) => ({
			id: task.id,
			title: state.mask(String(task.command ?? task.title ?? task.id)),
			status: task.exitCode === null || task.exitCode === undefined ? 'running' : task.exitCode === 0 ? 'done' : 'error',
			startedAt: task.startedAt,
			exitCode: task.exitCode,
		}));
	});

	rpc.register('task', 'output', {}, (args) => {
		rejectUnknownKeys(args, ['id', 'tail']);
		const id = requiredString(args, 'id', 256);
		const tail = optionalInteger(args, 'tail', 1, 2000) ?? 200;
		return { id, output: state.mask(ctx.tasks.read(id, tail)) };
	});

	rpc.register('task', 'stop', {}, (args) => {
		rejectUnknownKeys(args, ['id']);
		const id = requiredString(args, 'id', 256);
		return { stopped: ctx.tasks.stop(id) };
	});

	rpc.register('task', 'board', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const session = ensureSession(state, sessionId);
		return {
			sessionId,
			board: services.orchestrator.board(session),
			todos: services.agent.todos(sessionId),
		};
	});

	// ---------------------------------------------------------------- skills
	rpc.register('skill', 'list', {}, () => {
		const catalog = services.catalog;
		return {
			skills: userSkills(catalog.skills).map((skill: any) => ({
				id: skill.id,
				name: skill.name,
				description: skill.description,
				source: skill.source,
				scope: skill.scope,
				path: skill.path,
			})),
			issues: (catalog.skillIssues ?? []).map((issue: any) => ({
				path: issue.path,
				message: state.mask(String(issue.message ?? issue.error ?? 'Invalid skill')),
			})),
		};
	});

	const resolveKnownSkillPath = (rawPath: string): string => {
		if (!existsSync(rawPath)) {
			throw new RpcError('not_found', 404, 'SKILL.md not found.');
		}
		let canonical: string;
		try {
			canonical = realpathSync(rawPath);
		} catch {
			throw new RpcError('forbidden', 403, 'Path not allowed.');
		}
		const known = [
			...(services.catalog.skills ?? []).map((s: any) => s?.path),
			...(services.catalog.skillIssues ?? []).map((s: any) => s?.path),
		].filter((p): p is string => typeof p === 'string' && p.length > 0);
		for (const entry of known) {
			try {
				if (realpathSync(entry) === canonical) {
					return canonical;
				}
			} catch {
				// Skip missing entries.
			}
		}
		throw new RpcError('forbidden', 403, 'Only registered SKILL.md files can be accessed.');
	};

	rpc.register('skill', 'read', {}, (args) => {
		rejectUnknownKeys(args, ['path']);
		const path = requiredString(args, 'path', 2048);
		const actual = resolveKnownSkillPath(path);
		if (!statSync(actual).isFile()) {
			throw new RpcError('not_found', 404, 'SKILL.md not found.');
		}
		return { path, content: readFileSync(actual, 'utf8') };
	});

	rpc.register('skill', 'refresh', {}, async () => {
		await services.catalog.reload?.();
		return { ok: true };
	});

	// ---------------------------------------------------------------- settings / providers / keys / mcp
	rpc.register('settings', 'get', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = optionalString(args, 'sessionId', 128);
		const session = sessionId ? ctx.sessions.get(sessionId) : ctx.sessions.active();
		const config = ctx.settings.get(session as never) as unknown as Record<string, any>;
		const facts = modelFacts(state, config);
		return {
			workspace: host.directory,
			trusted: host.trusted(),
			sandbox: host.sandboxKind(),
			model: config.model,
			modelLabel: services.model.describe(config.model),
			modelReady: services.model.known(config.model),
			mode: config.mode,
			approval: config.approval,
			approvalResponse: config.approvalResponse,
			sandboxMode: config.sandboxMode,
			network: config.network,
			reasoningEffort: config.reasoningEffort,
			reasoningEffortResolved: facts.reasoningEffortResolved,
			thinking: facts.thinking,
			contextWindow: config.contextWindow,
			modelWindow: facts.modelWindow,
			displayForm: config.displayForm,
			toolCard: config.toolCard,
			autoCollapseProcess: config.autoCollapseProcess,
			promptFoldLines: config.promptFoldLines,
			choices: {
				modes: splitChoices(MODE_LABELS),
				approvals: splitChoices(APPROVAL_LABELS),
				approvalResponses: splitChoices(APPROVAL_RESPONSE_LABELS),
				sandboxes: splitChoices(SANDBOX_LABELS),
				generations: GENERATION_TRIGGERS.map(value => ({ value, label: GENERATION_LABELS[value] })),
			},
			localHost: services.model.localStatus(),
		};
	});

	rpc.register('settings', 'update', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'patch', 'scope']);
		const sessionId = optionalString(args, 'sessionId', 128);
		const patch = optionalObject(args, 'patch') ?? {};
		const scope = optionalString(args, 'scope', 16) ?? 'session';
		if (scope === 'session') {
			const session = sessionId ? ensureSession(state, sessionId) : ctx.sessions.ensureActive(ctx.agent.policyFor());
			const sanitized: Record<string, unknown> = { ...patch };
			if ('reasoningEffort' in sanitized) {
				sanitized.reasoningEffort = asReasoningEffort(sanitized.reasoningEffort);
			}
			ctx.sessions.updateSettings(session, sanitized);
		} else {
			const targetScope = scope === 'workspace' ? 'workspace' : 'user';
			if (targetScope === 'workspace' && !host.trusted()) {
				throw new RpcError('forbidden', 403, 'Workspace must be trusted to edit workspace settings.');
			}
			const file = host.settingsPath(targetScope);
			const current = readSettings(file).data;
			const next = { ...current, ...patch };
			mkdirSync(resolve(file, '..'), { recursive: true });
			writeSettings(file, next);
			host.reloadSettings();
		}
		state.publish('settings.updated', { sessionId, scope });
		return { ok: true };
	});

	rpc.register('settings', 'listModels', {}, async () => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 10_000);
		try {
			const choices = await services.model.availableModels({ reuseLocal: false, usableOnly: false, signal: controller.signal });
			return { models: choices };
		} finally {
			clearTimeout(timer);
		}
	});

	rpc.register('settings', 'listProviders', {}, () => {
		const userFile = host.settingsPath('user');
		const userLayer = readSettings(userFile).data;
		const parsed = sanitizeProviderLayer(userLayer.providers);
		const providers = providersOf({ providers: parsed.providers } as never);
		return {
			providers: Object.entries(parsed.providers).map(([id, entry]) => {
				const envNames = Array.isArray(entry?.keyEnv) ? entry.keyEnv : entry?.keyEnv ? [entry.keyEnv] : [];
				const hasEnvKey = envNames.some(name => Boolean(process.env[name]?.trim()));
				const hasStoredKey = entry?.base ? Boolean(host.files.secret(providerSecretKey(entry.base))) : false;
				return {
					id,
					...entry,
					hasKey: hasStoredKey || hasEnvKey,
				};
			}),
			errors: parsed.errors,
			count: Object.keys(providers).length,
		};
	});

	rpc.register('settings', 'saveProvider', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['id', 'entry']);
		const id = requiredString(args, 'id', 128);
		const entry = optionalObject(args, 'entry');
		if (!entry) {
			throw new RpcError('invalid_request', 400, 'Expected provider entry.');
		}
		const userFile = host.settingsPath('user');
		const current = readSettings(userFile).data;
		const existing = (current.providers as Record<string, unknown> | undefined) ?? {};
		const next = { ...current, providers: { ...existing, [id]: entry } };
		mkdirSync(resolve(userFile, '..'), { recursive: true });
		writeSettings(userFile, next);
		host.reloadSettings();
		state.publish('settings.updated', { scope: 'user' });
		return { id, saved: true };
	});

	rpc.register('settings', 'deleteProvider', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['id']);
		const id = requiredString(args, 'id', 128);
		const userFile = host.settingsPath('user');
		const current = readSettings(userFile).data;
		const existing = { ...((current.providers as Record<string, unknown> | undefined) ?? {}) };
		delete existing[id];
		writeSettings(userFile, { ...current, providers: existing });
		host.reloadSettings();
		state.publish('settings.updated', { scope: 'user' });
		return { id, deleted: true };
	});

	rpc.register('settings', 'setKey', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['base', 'key']);
		const base = requiredString(args, 'base', 1024);
		const key = requiredString(args, 'key', 4096);
		host.redactor.add(key);
		host.files.setSecret(providerSecretKey(base), key);
		return { saved: true };
	});

	rpc.register('settings', 'deleteKey', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['base']);
		const base = requiredString(args, 'base', 1024);
		host.files.setSecret(providerSecretKey(base));
		return { deleted: true };
	});

	rpc.register('settings', 'setTrust', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['trusted']);
		const trusted = optionalBoolean(args, 'trusted') ?? false;
		host.files.trust(host.directory, trusted);
		return { workspace: host.directory, trusted };
	});

	// ---------------------------------------------------------------- catalog / commands / mcp / plugins
	rpc.register('catalog', 'commands', {}, () => ({
		commands: services.commands.suggestions(),
	}));

	rpc.register('catalog', 'mcp', {}, () => ({
		servers: ctx.mcp.status(),
	}));

	rpc.register('catalog', 'reloadMcp', {}, async () => {
		await services.mcp.reload?.();
		return { servers: ctx.mcp.status() };
	});

	rpc.register('catalog', 'plugins', {}, () => ({
		plugins: services.plugins?.list?.() ?? [],
	}));

	rpc.register('command', 'run', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId', 'name', 'input']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const name = requiredString(args, 'name', 64).replace(/^\//, '');
		const input = optionalString(args, 'input', 4096)?.trim() ?? '';
		const session = ensureSession(state, sessionId);
		switch (name) {
			case 'new':
			case 'clear': {
				const created = harness.createSession();
				ctx.sessions.setActive(created.id);
				state.publish('session.created', { sessionId: created.id, session: serializeSessionRow(state, created) });
				return { kind: 'session-created', sessionId: created.id, message: 'Started a fresh session.' };
			}
			case 'fork': {
				const forked = ctx.sessions.fork(sessionId);
				ctx.sessions.setActive(forked.id);
				state.publish('session.created', { sessionId: forked.id, session: serializeSessionRow(state, forked) });
				return { kind: 'session-created', sessionId: forked.id, message: 'Forked session.' };
			}
			case 'compact': {
				const summary = await ctx.agent.compact(sessionId, input || undefined);
				state.publish('session.updated', { sessionId });
				return { kind: 'text', message: state.mask(summary || 'Conversation compacted.') };
			}
			case 'context': {
				const card = contextCardOf({
					measured: session.lastInputTokens,
					snapshot: session.lastContext,
					window: ctx.agent.windowFor(session),
					windowSource: ctx.agent.windowSourceFor(session),
					sessionDetail: sessionDetail(session, pricedFor(state, session.policy.model)),
				});
				return { kind: 'context', card, message: 'Context budget snapshot.' };
			}
			case 'cost':
			case 'status': {
				const config = ctx.settings.get(session as never) as unknown as Record<string, any>;
				return {
					kind: 'status',
					message: [
						`Model: ${services.model.describe(config.model)}`,
						`Mode: ${config.mode} · Approval: ${config.approval} · Sandbox: ${host.sandboxKind()}`,
						`Usage: ${sessionDetail(session, pricedFor(state, config.model)) || 'no requests yet'}`,
					].join('\n'),
				};
			}
			case 'permissions':
				return {
					kind: 'permissions',
					message: `Trusted: ${host.trusted() ? 'yes' : 'no'}\nCapabilities: ${[...host.access.capabilities].join(', ')}\nSandbox: ${host.sandboxKind()}`,
				};
			case 'model': {
				if (!input) {
					return { kind: 'open-models', message: 'Select a model from the picker.' };
				}
				ctx.sessions.updateSettings(session, { model: input });
				state.publish('settings.updated', { sessionId });
				return { kind: 'text', message: `Switched model to ${input}.` };
			}
			case 'export':
				return { kind: 'export', ...{ filename: `${session.id}.md`, markdown: state.mask(exportSessionMarkdown(session)) } };
			case 'init': {
				const target = join(host.directory, 'COMONAD.md');
				if (existsSync(target)) {
					return { kind: 'text', message: 'COMONAD.md already exists in this workspace.' };
				}
				writeFileSync(target, '# COMONAD.md\n\nProject instructions, architecture notes, and verification commands for Comonad.\n', 'utf8');
				return { kind: 'text', message: 'Created COMONAD.md in the workspace root.' };
			}
			case 'resume':
				return { kind: 'resume', message: session.cursor ? 'Resuming suspended turn…' : 'No suspended turn in this session.' };
			case 'review':
				return { kind: 'open-review', message: 'Opening pending changes review…' };
			case 'help':
			default:
				return {
					kind: 'help',
					message: 'Commands: /review, /compact, /clear, /new, /fork, /context, /status, /cost, /permissions, /model, /help, /init, /export, /resume',
				};
		}
	});

	// ---------------------------------------------------------------- subagent & task graph
	rpc.register('subagent', 'get', {}, (args) => {
		rejectUnknownKeys(args, ['id']);
		const id = requiredString(args, 'id', 128);
		const child = ctx.sessions.get(id);
		if (!child) {
			throw new RpcError('not_found', 404, 'Subagent session not found.');
		}
		const running = state.active.has(child.id) || ctx.agent.isRunning(child.id);
		const turns = buildTurnsPayload(state, child, undefined, 120);
		return {
			id: child.id,
			title: state.mask(child.title || child.subagent || child.id),
			status: running ? 'running' : child.cursor ? 'paused' : 'idle',
			role: child.subagent,
			parentId: child.parentId,
			running,
			suspended: Boolean(child.cursor),
			turns: turns.turns,
		};
	});

	rpc.register('subagent', 'stop', {}, (args) => {
		rejectUnknownKeys(args, ['id']);
		const id = requiredString(args, 'id', 128);
		const cancelled = ctx.agent.stop(id);
		state.publish('session.updated', { sessionId: id });
		return { stopped: cancelled };
	});

	rpc.register('subagent', 'resume', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId', 'id']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const id = requiredString(args, 'id', 128);
		await ctx.runs.resumeTask(sessionId, id);
		state.publish('session.updated', { sessionId });
		return { resumed: true };
	});

	rpc.register('task', 'graph', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const session = ensureSession(state, sessionId);
		const board = services.orchestrator.board(session);
		if (!board) {
			return { sessionId, view: null, board: null };
		}
		const view = taskGraphViewOf(board, (childId) => {
			const child = ctx.sessions.get(childId);
			if (!child) {
				return undefined;
			}
			return {
				subagent: child.subagent,
				subagentDone: child.subagentDone,
				createdAt: child.createdAt,
				updatedAt: child.updatedAt,
				usage: child.usage,
			};
		});
		return { sessionId, view, board };
	});

	rpc.register('task', 'stopAll', { interactions: 'answer' }, async (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		await ctx.runs.stop(sessionId);
		state.publish('session.updated', { sessionId });
		return { stopped: true };
	});

	// ---------------------------------------------------------------- generation / plan / quiet / summary
	rpc.register('turn', 'generate', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'trigger', 'text']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const trigger = generationTrigger(optionalString(args, 'trigger', 32) ?? 'continue');
		const text = optionalString(args, 'text', MAX_PROMPT_CHARS) ?? '';
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'A turn is already running in this session.');
		}
		const turnId = randomUUID();
		const abort = new AbortController();
		state.active.set(sessionId, { turnId, abort });
		state.publish('turn.start', { sessionId, turnId, text: trigger === 'normal' ? state.mask(text) : `[${trigger}]` });
		void (async () => {
			try {
				const result = await ctx.agent.runTurn({
					sessionId,
					text,
					trigger,
					signal: abort.signal,
					surface: turnId,
				} as never);
				const status = abort.signal.aborted ? 'cancelled' : result.failed ? 'error' : 'ok';
				state.publish('turn.end', { sessionId, turnId, status, text: state.mask(result.text) });
			} catch (error) {
				state.publish('turn.end', { sessionId, turnId, status: 'error', text: state.mask(describe(error)) });
			} finally {
				if (state.active.get(sessionId)?.turnId === turnId) {
					state.active.delete(sessionId);
				}
			}
		})();
		return { sessionId, turnId, trigger };
	});

	rpc.register('turn', 'dismissQuiet', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'replyId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const replyId = requiredString(args, 'replyId', 128);
		const ok = ctx.sessions.dismissQuietReply(sessionId, replyId);
		state.publish('session.updated', { sessionId });
		return { ok };
	});

	rpc.register('turn', 'rebuildSummary', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'Wait for the running turn to finish.');
		}
		const text = await ctx.agent.compact(sessionId, undefined, true);
		state.publish('session.updated', { sessionId });
		return { message: state.mask(text) };
	});

	rpc.register('turn', 'buildPlan', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId', 'path', 'text']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const path = optionalString(args, 'path', 1024);
		const extra = optionalString(args, 'text', MAX_PROMPT_CHARS) ?? '';
		if (state.active.has(sessionId)) {
			throw new RpcError('busy', 409, 'A turn is already running in this session.');
		}
		const session = ensureSession(state, sessionId);
		services.orchestrator.archiveTaskGraph?.(session);
		ctx.sessions.updateSettings(session, { mode: 'edit' });
		const prompt = path ? `Build the plan at \`${path}\`.${extra ? '\n' + extra : ''}` : extra || 'Build the approved plan.';
		const turnId = randomUUID();
		const abort = new AbortController();
		state.active.set(sessionId, { turnId, abort });
		state.publish('turn.start', { sessionId, turnId, text: state.mask(prompt) });
		void state.runTurn(sessionId, { text: prompt }, turnId, abort).finally(() => {
			if (state.active.get(sessionId)?.turnId === turnId) {
				state.active.delete(sessionId);
			}
		});
		return { sessionId, turnId };
	});

	// ---------------------------------------------------------------- skill write
	rpc.register('skill', 'write', { interactions: 'answer' }, async (args) => {
		rejectUnknownKeys(args, ['path', 'content']);
		const path = requiredString(args, 'path', 2048);
		const content = optionalString(args, 'content', 512_000) ?? '';
		const actual = resolveKnownSkillPath(path);
		if (!actual.endsWith('SKILL.md')) {
			throw new RpcError('forbidden', 403, 'Only SKILL.md files can be saved through this endpoint.');
		}
		writeFileSync(actual, content, 'utf8');
		await services.catalog.reload?.();
		return { path, saved: true };
	});

	// ---------------------------------------------------------------- extended 9-tab settings
	rpc.register('settings', 'getLayers', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = optionalString(args, 'sessionId', 128);
		const session = sessionId ? ctx.sessions.get(sessionId) : ctx.sessions.active();
		const userPath = host.settingsPath('user');
		const workspacePath = host.settingsPath('workspace');
		const userData = readSettings(userPath).data;
		const workspaceData = host.trusted() ? readSettings(workspacePath).data : {};
		const sessionData = session ? { ...session.policy } : {};
		const redactProviders = (data: Record<string, unknown>) => {
			const copy = { ...data };
			if (copy.providers && typeof copy.providers === 'object') {
				copy.providers = Object.fromEntries(
					Object.entries(copy.providers as Record<string, Record<string, unknown>>).map(([k, v]) => [k, { ...v }]),
				);
			}
			return copy;
		};
		return {
			userPath,
			workspacePath,
			trusted: host.trusted(),
			sessionId: session?.id ?? null,
			sessionTitle: session?.title ?? null,
			user: redactProviders(userData),
			workspace: redactProviders(workspaceData),
			session: sessionData,
		};
	});

	rpc.register('settings', 'resetSetting', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['scope', 'key', 'sessionId']);
		const scope = optionalString(args, 'scope', 16) ?? 'user';
		const key = requiredString(args, 'key', 128);
		const sessionId = optionalString(args, 'sessionId', 128);
		if (scope === 'session') {
			const session = sessionId ? ensureSession(state, sessionId) : ctx.sessions.active();
			if (session) {
				ctx.sessions.updateSettings(session, { [key]: undefined });
			}
		} else {
			if (scope === 'workspace' && !host.trusted()) {
				throw new RpcError('forbidden', 403, 'Workspace must be trusted to edit workspace settings.');
			}
			const file = host.settingsPath(scope === 'workspace' ? 'workspace' : 'user');
			const current = { ...readSettings(file).data };
			delete current[key];
			mkdirSync(resolve(file, '..'), { recursive: true });
			writeSettings(file, current);
			host.reloadSettings();
		}
		state.publish('settings.updated', { scope });
		return { ok: true };
	});

	rpc.register('settings', 'resetSession', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = requiredString(args, 'sessionId', 128);
		const session = ensureSession(state, sessionId);
		ctx.sessions.resetSettings(session);
		state.publish('settings.updated', { sessionId, scope: 'session' });
		return { ok: true };
	});

	rpc.register('settings', 'probeProviders', {}, async () => {
		const entries = providersOf(ctx.settings.get());
		const results: { id: string; ok: boolean; models: number; error?: string }[] = [];
		for (const entry of entries) {
			try {
				const probed = await ctx.model.probeProvider(entry);
				results.push({
					id: entry.id,
					ok: !probed.error,
					models: probed.models.length,
					...(probed.error ? { error: state.mask(probed.error) } : {}),
				});
			} catch (error) {
				results.push({ id: entry.id, ok: false, models: 0, error: state.mask(describe(error)) });
			}
		}
		return { results };
	});

	rpc.register('settings', 'saveMcp', { interactions: 'answer' }, async (args) => {
		rejectUnknownKeys(args, ['scope', 'servers']);
		const scope = optionalString(args, 'scope', 16) === 'workspace' ? 'workspace' : 'user';
		if (scope === 'workspace' && !host.trusted()) {
			throw new RpcError('forbidden', 403, 'Workspace must be trusted to edit workspace MCP settings.');
		}
		const servers = optionalObject(args, 'servers') ?? {};
		const file = host.settingsPath(scope);
		const current = readSettings(file).data;
		mkdirSync(resolve(file, '..'), { recursive: true });
		writeSettings(file, { ...current, mcpServers: servers });
		host.reloadSettings();
		await services.mcp.reload?.();
		state.publish('settings.updated', { scope });
		return { servers: ctx.mcp.status(), saved: true };
	});

	rpc.register('settings', 'pluginTree', {}, () => {
		const pluginService = services.plugins;
		const rows = pluginService?.rows?.() ?? [];
		const states = pluginService?.state?.() ?? [];
		const bundled = pluginService?.bundled?.() ?? [];
		return { rows, states, bundled };
	});

	rpc.register('settings', 'prompts', {}, (args) => {
		rejectUnknownKeys(args, ['scope']);
		const scope = optionalString(args, 'scope', 16) === 'workspace' ? 'workspace' : 'user';
		const current = readSettings(host.settingsPath(scope)).data;
		const layout = current.prompts ? parsePromptLayout(current.prompts) : defaultPromptLayout();
		return {
			scope,
			blocks: COMONAD_BLOCKS,
			prompts: layout,
		};
	});

	rpc.register('settings', 'inspectPrompts', {}, async (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = optionalString(args, 'sessionId', 128);
		const session = sessionId ? ctx.sessions.get(sessionId) : ctx.sessions.active();
		const previewData = session && services.agent.promptPreview
			? await services.agent.promptPreview(session.id)
			: { sessionId: session?.id ?? '', messages: [], tools: [], tokens: 0 };
		return { preview: previewData, refreshedAt: Date.now() };
	});

	rpc.register('settings', 'savePrompts', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['scope', 'prompts']);
		const scope = optionalString(args, 'scope', 16) === 'workspace' ? 'workspace' : 'user';
		if (scope === 'workspace' && !host.trusted()) {
			throw new RpcError('forbidden', 403, 'Workspace must be trusted to edit workspace settings.');
		}
		const prompts = parsePromptLayout(args.prompts);
		const file = host.settingsPath(scope);
		const current = readSettings(file).data;
		mkdirSync(resolve(file, '..'), { recursive: true });
		writeSettings(file, { ...current, prompts });
		host.reloadSettings();
		state.publish('settings.updated', { scope });
		return { saved: true, prompts };
	});

	rpc.register('settings', 'tools', {}, () => {
		const toolsService = services.tools;
		const layout = toolsService?.layout?.() ?? [];
		return {
			tools: layout.map((entry: any) => ({
				name: entry.tool.name,
				description: state.mask(String(entry.tool.description ?? '')),
				enabled: Boolean(entry.enabled),
			})),
		};
	});

	rpc.register('settings', 'saveTools', { interactions: 'answer' }, (args) => {
		rejectUnknownKeys(args, ['scope', 'toolPrompts']);
		const scope = optionalString(args, 'scope', 16) === 'workspace' ? 'workspace' : 'user';
		if (scope === 'workspace' && !host.trusted()) {
			throw new RpcError('forbidden', 403, 'Workspace must be trusted to edit workspace settings.');
		}
		const toolPrompts = parseToolLayout(args.toolPrompts);
		const file = host.settingsPath(scope);
		const current = readSettings(file).data;
		mkdirSync(resolve(file, '..'), { recursive: true });
		writeSettings(file, { ...current, toolPrompts });
		host.reloadSettings();
		state.publish('settings.updated', { scope });
		return { saved: true, toolPrompts };
	});

	// ---------------------------------------------------------------- debug / trace / logs
	rpc.register('debug', 'trace', {}, (args) => {
		rejectUnknownKeys(args, ['sessionId']);
		const sessionId = optionalString(args, 'sessionId', 128);
		return {
			traces: state.traces.filter(item => !sessionId || item.sessionId === sessionId).slice(-200),
		};
	});

	rpc.register('debug', 'logs', {}, () => ({
		logs: state.logs.slice(-300),
	}));
}
