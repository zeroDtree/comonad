// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inWorkspace, markForRestore, type ApprovalDecision, type ApprovalRequest, type Harness, type QuestionRequest, type Session } from '@comonad/harness';
import {
	APPROVAL_LABELS,
	asReasoningEffort,
	asReferenceRequests,
	asReferenceSpans,
	clip,
	contextCardOf,
	countRaw,
	describe,
	formatTokens,
	GENERATION_LABELS,
	GENERATION_TRIGGERS,
	generationTrigger,
	isInside,
	MODE_LABELS,
	preview,
	publicImages,
	SANDBOX_LABELS,
	taskGraphViewOf,
	trimWithSpans,
	turnsOf,
	userSkills,
	type Step,
	type Turn,
} from '@comonad/harness/host';
import { isPriced } from '@comonad/model';
import type { NodeHost } from '@comonad/host-node';
import { isChatGuestMessage, type ChatGuestMessage, type ModelSetup } from '@comonad/ui-chat/shared/chat-protocol';
import {
	journalPending,
	journalScope,
	restoreTo,
	undoPaths,
} from './web-journal-actions';
import {
	configureModelWizard,
	modelDestination,
	modelFacts,
	parseSetupRef,
	rememberHint,
	repairModelKey,
} from './web-model-facts';
import type { ActiveSelection, MentionKind, WebMentionsService } from './web-mentions';
import { confirmResumeIfUnknown } from './web-slash';
import type { WebUiPrompt } from './web-ui-prompt';

const SHELL_TOOL = /^(?:run_shell|start_shell)/;
const MAX_PROMPT_CHARS = 100_000;
const MAX_HISTORY_ROWS = 60;

interface PendingApproval {
	readonly id: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly request: ApprovalRequest;
	readonly payload: Record<string, unknown>;
	readonly resolve: (decision: ApprovalDecision) => void;
}

interface PendingQuestion {
	readonly id: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly request: QuestionRequest;
	readonly payload: Record<string, unknown>;
	readonly resolve: (answers: string[]) => void;
}

interface StreamBucket {
	text: string;
	reasoning: string;
	timer?: NodeJS.Timeout;
	seenText: boolean;
	seenReasoning: boolean;
}

function splitChoices(labels: Record<string, string>): { id: string; label: string; description: string }[] {
	return Object.entries(labels).map(([id, label]) => {
		const cut = label.indexOf(' — ');
		return cut > 0
			? { id, label: label.slice(0, cut), description: label.slice(cut + 3) }
			: { id, label, description: '' };
	});
}

function shellArg(name: string | undefined, args: string | undefined, key: 'command' | 'description'): string | undefined {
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

export interface WebChatHostCallbacks {
	readonly openReview: () => void;
	readonly openFileReview: (path: string) => void;
	readonly openFileViewer: (path: string, line?: number, endLine?: number) => void;
	readonly openPlanPreview: (title: string, path: string, content: string) => void;
	readonly openPasteViewer: (title: string, content: string) => void;
	readonly openExternal: (url: string) => void;
	readonly openSettings: (opts: { tab?: string; field?: string; providerId?: string; scope?: 'user' | 'workspace' | 'session'; sessionId?: string }) => void;
	readonly copyText: (text: string) => void;
	readonly getActiveSelection: () => ActiveSelection | null;
	readonly isDirty: (path: string) => boolean;
	readonly exportSession: (sessionId: string) => Promise<void>;
	readonly pushTrace: (sessionId: string, kind: string, summary: string, detail?: Record<string, unknown>) => void;
	readonly pushLog: (level: 'info' | 'warn' | 'error', message: string) => void;
	readonly onDecisionCountsChanged: () => void;
	readonly onActiveTasksChanged: (active: boolean) => void;
}

export class WebChatHost {
	private readonly readyClients = new Set<string>();
	private readonly historyClients = new Set<string>();
	private readonly subagentViews = new Map<string, string>();
	private readonly taskGraphViews = new Set<string>();
	private readonly runs = new Map<string, { turnId: string; abort: AbortController; stopped: boolean }>();
	private readonly approvals = new Map<string, PendingApproval>();
	private readonly questions = new Map<string, PendingQuestion>();
	private readonly streams = new Map<string, StreamBucket>();
	private readonly disposers: (() => void)[] = [];
	private readonly searchAborts = new Map<string, AbortController>();
	private historyScope: 'workspace' | 'all' = 'workspace';
	private checkedChat = '';
	private checkedDestination = '';
	private cachedSetup: ModelSetup | undefined;
	private seq = 0;
	private refreshTimer: NodeJS.Timeout | undefined;
	private changesTimer: NodeJS.Timeout | undefined;
	private taskGraphTimer: NodeJS.Timeout | undefined;
	private disposed = false;

	constructor(
		private readonly host: NodeHost,
		private readonly harness: Harness,
		private readonly ui: WebUiPrompt,
		private readonly mentions: WebMentionsService,
		private readonly postToClient: (clientId: string | null, message: Record<string, unknown>) => void,
		private readonly callbacks: WebChatHostCallbacks,
		private readonly readOnly: boolean,
		private readonly readOnlyApprove: ((request: ApprovalRequest) => Promise<ApprovalDecision>) | null,
		private readonly readOnlyAsk: ((request: QuestionRequest) => Promise<string[]>) | null,
		private readonly mask: (value: string) => string,
	) {
		this.subscribe();
	}

	private get ctx(): Record<string, any> {
		return this.harness.ctx as unknown as Record<string, any>;
	}

	private broadcast(message: Record<string, unknown>): void {
		this.postToClient(null, message);
	}

	hasActiveWork(): boolean {
		return this.runs.size > 0 || this.approvals.size > 0 || this.questions.size > 0;
	}

	pendingCounts(): Record<string, { approvals: number; questions: number }> {
		const counts = new Map<string, { approvals: number; questions: number }>();
		const bump = (sid: string, key: 'approvals' | 'questions') => {
			const row = counts.get(sid) ?? { approvals: 0, questions: 0 };
			row[key]++;
			counts.set(sid, row);
		};
		for (const item of this.approvals.values()) {
			bump(item.sessionId, 'approvals');
		}
		for (const item of this.questions.values()) {
			bump(item.sessionId, 'questions');
		}
		return Object.fromEntries(counts);
	}

	private sessionRunning(sessionId: string | undefined): boolean {
		if (!sessionId) {
			return false;
		}
		return this.runs.has(sessionId) || Boolean(this.ctx.agent.isRunning?.(sessionId));
	}

	private pricedFor(model: string | undefined): boolean {
		return isPriced(this.ctx.model?.modelInfo?.(model ?? '')?.pricing);
	}

	private sessionDetail(session: Session | undefined, priced: boolean): string {
		const usage = session?.usage;
		const total = usage ? usage.inputTokens + usage.outputTokens : 0;
		const cost = usage && usage.cost > 0 ? '$' + usage.cost.toFixed(3) : priced ? '$0.000' : '—';
		const cache = usage?.requests && usage.cachedTokens !== undefined && usage.inputTokens > 0
			? `cache ${formatTokens(usage.cachedTokens)} (${Math.min(100, Math.round((usage.cachedTokens / usage.inputTokens) * 100))}%)`
			: '';
		return [
			usage?.requests ? `${formatTokens(total)} tokens · ${cost}` : '',
			cache,
			session ? `turn ${session.turnIndex}` : '',
		].filter(Boolean).join('  ·  ');
	}

	private cardOf(session: Session | undefined, priced: boolean, windowTokens: number): Record<string, unknown> | null {
		if (!session) {
			return null;
		}
		return contextCardOf({
			measured: session.lastInputTokens,
			snapshot: session.lastContext,
			window: windowTokens,
			windowSource: this.ctx.agent.windowSourceFor?.(session),
			sessionDetail: this.sessionDetail(session, priced),
		}) as unknown as Record<string, unknown>;
	}

	private stepPayload(step: Step, session?: Session): Record<string, unknown> {
		const subagentId = step.kind === 'tool' && step.id && session?.subagents && Object.hasOwn(session.subagents, step.id)
			? session.subagents[step.id]
			: undefined;
		return {
			kind: step.kind,
			text: step.kind === 'text' || step.text === undefined ? step.text : clip(step.text, 60_000),
			id: step.id,
			name: step.name,
			args: step.args === undefined ? undefined : clip(step.args, 4_000),
			command: shellArg(step.name, step.args, 'command'),
			description: shellArg(step.name, step.args, 'description')?.replace(/\s+/g, ' ').trim(),
			result: step.result === undefined ? undefined : clip(step.result, 40_000),
			images: publicImages(step.images),
			tokens: step.kind === 'thought' ? countRaw(step.text ?? '') : undefined,
			subagentId,
			note: step.kind === 'note' && step.note
				? {
					anchor: step.note.anchor,
					at: step.note.at,
					version: step.note.version,
					folded: step.note.folded,
					covers: step.note.covers,
					before: step.note.before,
					after: step.note.after,
					window: step.note.window,
					summary: clip(step.note.summary, 20_000),
				}
				: undefined,
			status: step.status,
			ms: step.ms,
			at: step.at,
		};
	}

	private restorePossible(session: Session | undefined, turn: Turn | undefined): boolean {
		const checkpoints = this.ctx.get?.('checkpoints');
		return Boolean(
			session && turn && turn.promptAt !== undefined && (session.policy.workingDirectory || this.host.directory)
			&& checkpoints && markForRestore(session.marks, turn.promptAt),
		);
	}

	private turnsPayload(session: Session, before?: number, limit = 60): Record<string, unknown> {
		const all = turnsOf(session.transcript, 0, session.notes ?? []);
		const found = before === undefined ? all.length : all.findIndex(turn => turn.index >= before);
		const end = found < 0 ? all.length : found;
		const page = Math.max(1, Math.min(limit, 200));
		const start = Math.max(0, end - page);
		const running = this.sessionRunning(session.id);
		const liveIndex = running ? all[all.length - 1]?.index : undefined;
		const attachments = this.ctx.attachments;
		return {
			type: 'turns',
			sessionId: session.id,
			turns: all.slice(start, end).map(turn => ({
				index: turn.index,
				live: turn.index === liveIndex,
				sessionId: session.id,
				prompt: this.mask(turn.prompt),
				...(turn.synthetic ? { synthetic: true } : {}),
				...(turn.origin ? { origin: turn.origin } : {}),
				...(turn.notice ? { notice: turn.notice } : {}),
				promptAttachments: attachments?.publicAttachments?.(turn.promptAttachments ?? []) ?? [],
				references: turn.references,
				referenceSpans: turn.promptSpans,
				swipes: turn.swipes,
				swipeId: turn.swipeId,
				continued: turn.continued,
				files: this.restorePossible(session, turn),
				at: turn.at,
				startedAt: turn.startedAt,
				endedAt: turn.endedAt,
				steps: turn.steps.map(step => this.stepPayload(step, session)),
			})),
			summary: session.modelContext
				? {
					text: this.mask(session.modelContext.summary),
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
				text: this.mask(reply.text),
				steps: (reply.steps ?? []).map(step => this.stepPayload(step, session)),
			})),
			firstTurnIndex: all[start]?.index,
			totalTurns: all.length,
			hasMore: start > 0,
			running,
		};
	}

	private recentChats(activeId?: string): { sessions: Record<string, unknown>[]; sessionTotal: number } {
		const history = (this.ctx.sessions.history?.() ?? []) as any[];
		const filtered = this.historyScope === 'all'
			? history
			: history.filter(item => inWorkspace(item, this.host.directory));
		const sorted = filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
		const counts = this.pendingCounts();
		return {
			sessionTotal: sorted.length,
			sessions: sorted.slice(0, MAX_HISTORY_ROWS).map(item => ({
				id: item.id,
				title: this.mask(item.title || 'Untitled session'),
				updatedAt: item.updatedAt ?? 0,
				active: item.id === activeId,
				suspended: Boolean(item.cursor),
				running: this.sessionRunning(item.id),
				waiting: counts[item.id] ?? { approvals: 0, questions: 0 },
				workspace: item.workspace,
			})),
		};
	}

	stateSnapshot(session: Session | undefined = this.ctx.sessions.active()): Record<string, unknown> {
		const config = this.ctx.settings.get(session) as Record<string, any>;
		const activeRunning = this.sessionRunning(session?.id);
		const checked = this.checkedChat === (session?.id ?? '') && this.checkedDestination === modelDestination(this.harness, config.model);
		const facts = modelFacts(this.harness, config);
		const priced = this.pricedFor(config.model);
		const windowTokens = session ? this.ctx.agent.windowFor(session) : 0;
		const todos = session ? (this.ctx.agent.todos(session.id) ?? []).map((t: any) => ({ status: t.status, text: this.mask(String(t.text ?? '')) })) : [];
		return {
			type: 'state',
			card: this.cardOf(session, priced, windowTokens),
			suspended: Boolean(session?.cursor),
			pause: session?.cursor ? this.ctx.agent.pausedTurn?.(session) : undefined,
			waiting: this.pendingCounts(),
			pendingDecisionIds: [...this.approvals.values(), ...this.questions.values()]
				.filter(item => item.sessionId === session?.id)
				.map(item => item.id),
			running: activeRunning,
			runningSessionId: activeRunning ? session?.id ?? null : null,
			sessionId: session?.id ?? null,
			workspace: config.workingDirectory || this.host.directory,
			mode: config.mode,
			approval: config.approval,
			network: config.network,
			sandbox: this.host.sandboxKind(),
			sandboxMode: config.sandboxMode,
			remote: null,
			display: config.displayForm,
			toolCard: config.toolCard,
			autoCollapseProcess: config.autoCollapseProcess,
			promptFoldLines: config.promptFoldLines,
			reasoningEffort: config.reasoningEffort,
			reasoningEffortResolved: facts.reasoningEffortResolved,
			thinking: facts.thinking,
			contextWindow: config.contextWindow,
			windowTokens,
			modelWindow: facts.modelWindow,
			modes: splitChoices(MODE_LABELS),
			approvals: splitChoices(APPROVAL_LABELS),
			sandboxes: splitChoices(SANDBOX_LABELS),
			generations: GENERATION_TRIGGERS.map(value => ({ value, label: GENERATION_LABELS[value] })),
			commands: this.ctx.commands.suggestions?.() ?? [],
			skills: userSkills(this.ctx.catalog?.skills ?? []).map((skill: any) => ({
				id: skill.id,
				name: skill.name,
				source: skill.source,
				scope: skill.scope,
				description: skill.description,
			})),
			model: config.model,
			modelLabel: this.ctx.model.describe(config.model),
			modelReady: checked ? !this.cachedSetup : this.ctx.model.known(config.model),
			setup: checked ? this.cachedSetup : undefined,
			setupHint: checked ? (this.cachedSetup?.hint ?? '') : '',
			sessionModel: config.model,
			localHost: this.ctx.model.localStatus?.() ?? { state: 'connected' },
			historyScope: this.historyScope,
			todos,
			taskBoard: session ? this.ctx.orchestrator.board?.(session) : undefined,
			goal: session?.goal ?? null,
			...(this.historyClients.size ? this.recentChats(session?.id) : {}),
		};
	}

	async postModels(clientId: string | null = null): Promise<void> {
		try {
			const models = await this.ctx.model.availableModels({ reuseLocal: true, usableOnly: false });
			const session = this.ctx.sessions.active();
			const config = this.ctx.settings.get(session) as Record<string, any>;
			const known = this.ctx.model.known(config.model);
			let setup: ModelSetup | undefined;
			if (!known) {
				setup = {
					action: config.model === 'auto' ? 'configure' : 'switch',
					hint: config.model === 'auto'
						? 'Configure a model provider to start coding.'
						: `Model "${config.model}" is unavailable.`,
					label: config.model === 'auto' ? 'Configure model' : 'Switch model',
				};
			} else {
				const ready = await this.ctx.model.keyReady?.(config.model);
				if (ready === false) {
					const provider = this.ctx.model.providerFor?.(config.model);
					setup = {
						action: 'remote-key',
						providerId: provider?.id,
						hint: `Missing API key for ${provider?.id ?? config.model}.`,
						label: 'Set key',
					};
				}
			}
			this.checkedChat = session?.id ?? '';
			this.checkedDestination = modelDestination(this.harness, config.model);
			this.cachedSetup = setup;
			this.postToClient(clientId, { type: 'models', models, setup });
		} catch {
			// Keep existing models in place.
		}
	}

	async postChanges(clientId: string | null = null): Promise<void> {
		const scope = journalScope(this.harness, this.host.directory);
		if (!scope) {
			return;
		}
		try {
			const pending = await journalPending(this.harness, scope, this.callbacks.isDirty);
			this.postToClient(clientId, {
				type: 'changes',
				sessionId: scope.sessionId,
				files: pending.files,
				reviewed: [],
			});
		} catch {
			// Ignore if checkpoints disabled.
		}
	}

	private postPendingDecisions(clientId: string | null = null): void {
		for (const item of this.approvals.values()) {
			this.postToClient(clientId, { type: 'approval', ...item.payload });
		}
		for (const item of this.questions.values()) {
			this.postToClient(clientId, { type: 'question', ...item.payload });
		}
	}

	private queueStream(sessionId: string, kind: 'text' | 'reasoning', chunk: string): void {
		let bucket = this.streams.get(sessionId);
		if (!bucket) {
			bucket = { text: '', reasoning: '', seenText: false, seenReasoning: false };
			this.streams.set(sessionId, bucket);
		}
		if (kind === 'text') {
			bucket.text += chunk;
		} else {
			bucket.reasoning += chunk;
		}
		if (!bucket.timer) {
			const isFirst = kind === 'text' ? !bucket.seenText : !bucket.seenReasoning;
			bucket.timer = setTimeout(() => this.flushStream(sessionId), isFirst ? 0 : 24);
		}
	}

	private flushStream(sessionId: string): void {
		const bucket = this.streams.get(sessionId);
		if (!bucket) {
			return;
		}
		if (bucket.timer) {
			clearTimeout(bucket.timer);
			bucket.timer = undefined;
		}
		if (bucket.reasoning) {
			bucket.seenReasoning = true;
			const reasoning = bucket.reasoning;
			bucket.reasoning = '';
			this.broadcast({ type: 'reasoning', sessionId, text: this.mask(reasoning) });
		}
		if (bucket.text) {
			bucket.seenText = true;
			const text = bucket.text;
			bucket.text = '';
			this.broadcast({ type: 'text', sessionId, text: this.mask(text) });
		}
	}

	private scheduleRefresh(delayMs = 50): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			if (!this.disposed) {
				this.broadcast(this.stateSnapshot());
			}
		}, delayMs);
	}

	private scheduleChanges(): void {
		if (this.changesTimer) {
			clearTimeout(this.changesTimer);
		}
		this.changesTimer = setTimeout(() => {
			this.changesTimer = undefined;
			if (!this.disposed) {
				void this.postChanges();
			}
		}, 60);
	}

	private scheduleTaskGraph(): void {
		if (this.taskGraphViews.size === 0 || this.taskGraphTimer) {
			return;
		}
		this.taskGraphTimer = setTimeout(() => {
			this.taskGraphTimer = undefined;
			const session = this.ctx.sessions.active();
			if (session) {
				this.postTaskGraph(session);
			}
		}, 250);
	}

	private postTaskGraph(session: Session, clientId: string | null = null): void {
		const board = this.ctx.orchestrator.board?.(session);
		if (!board) {
			this.postToClient(clientId, { type: 'task-graph', sessionId: session.id, view: null });
			return;
		}
		const view = taskGraphViewOf(board, (childId: string) => {
			const child = this.ctx.sessions.get(childId);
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
		this.postToClient(clientId, { type: 'task-graph', sessionId: session.id, view });
	}

	private subagentSnapshot(id: string): Record<string, unknown> | undefined {
		const child = this.ctx.sessions.get(id);
		if (!child) {
			return undefined;
		}
		const running = this.sessionRunning(child.id);
		const turns = this.turnsPayload(child, undefined, 120);
		return {
			type: 'subagent',
			id: child.id,
			title: this.mask(child.title || child.subagent || child.id),
			role: child.subagent,
			parentId: child.parentId,
			running,
			status: running ? 'running' : child.cursor ? 'paused' : 'idle',
			turns: turns.turns,
		};
	}

	private subscribe(): void {
		const ctx = this.ctx;
		const on = (event: string, fn: (...args: any[]) => any) => {
			const dispose = ctx.on?.(event, fn);
			if (typeof dispose === 'function') {
				this.disposers.push(dispose);
			}
		};

		on('agent/token', (ref: any, text: string) => {
			this.queueStream(ref.sessionId, 'text', text);
		});
		on('agent/reasoning', (ref: any, text: string) => {
			this.queueStream(ref.sessionId, 'reasoning', text);
		});
		on('agent/turn-start', () => {
			this.callbacks.onActiveTasksChanged(this.hasActiveWork());
		});
		on('agent/tool-start', (ref: any, call: any) => {
			this.flushStream(ref.sessionId);
			this.broadcast({
				type: 'tool-start',
				sessionId: ref.sessionId,
				callId: this.mask(call.id),
				name: this.mask(call.name),
				arguments: this.mask(clip(String(call.arguments ?? ''), 8_000)),
				command: shellArg(call.name, call.arguments, 'command'),
				description: shellArg(call.name, call.arguments, 'description'),
			});
		});
		on('agent/tool-result', (ref: any, call: any, output: string) => {
			this.flushStream(ref.sessionId);
			this.broadcast({
				type: 'tool-result',
				sessionId: ref.sessionId,
				callId: this.mask(call.id),
				name: this.mask(call.name),
				output: this.mask(clip(String(output ?? ''), 40_000)),
			});
		});
		on('agent/attachments', (ref: any, items: unknown[]) => {
			this.broadcast({
				type: 'attachments',
				sessionId: ref.sessionId,
				attachments: ctx.attachments?.publicAttachments?.(items) ?? [],
			});
		});
		on('agent/notice', (ref: any, text: string, detail?: any) => {
			if (detail?.kind === 'compaction') {
				this.broadcast({ type: 'compaction', sessionId: ref.sessionId, text: this.mask(text), ...detail });
			} else {
				this.broadcast({ type: 'notice', sessionId: ref.sessionId, text: this.mask(text) });
			}
		});
		on('agent/usage', (ref: any) => {
			const session = ctx.sessions.get(ref.sessionId);
			if (!session) {
				return;
			}
			const windowTokens = ctx.agent.windowFor(session);
			this.broadcast({
				type: 'status',
				sessionId: session.id,
				card: this.cardOf(session, this.pricedFor(session.policy.model), windowTokens),
			});
		});
		on('agent/subagent-start', (ref: any, info: any) => {
			this.broadcast({ type: 'subagent-start', sessionId: ref.sessionId, ...info });
		});
		on('agent/turn-end', (ref: any) => {
			this.flushStream(ref.sessionId);
			this.streams.delete(ref.sessionId);
			const session = ctx.sessions.get(ref.sessionId);
			const active = ctx.sessions.active();
			if (session && active?.id === session.id) {
				const all = turnsOf(session.transcript, 0, session.notes ?? []);
				const tail = all[all.length - 1];
				this.broadcast({
					type: 'turn-end',
					sessionId: session.id,
					stopped: Boolean(this.runs.get(session.id)?.stopped),
					steps: tail ? tail.steps.map(s => this.stepPayload(s, session)) : [],
					at: tail?.at,
					startedAt: tail?.startedAt,
					endedAt: tail?.endedAt,
					files: tail ? this.restorePossible(session, tail) : false,
				});
				this.broadcast(this.stateSnapshot(session));
			}
			this.callbacks.onActiveTasksChanged(this.hasActiveWork());
		});
		on('orchestrator/changed', () => {
			const session = ctx.sessions.active();
			if (session) {
				this.broadcast({ type: 'task-board', sessionId: session.id, board: ctx.orchestrator.board?.(session) });
				this.scheduleTaskGraph();
			}
		});
		on('goal/updated', (id: string, goal: unknown) => {
			const session = ctx.sessions.active();
			if (session?.id === id) {
				this.broadcast({ type: 'goal', sessionId: id, goal });
			}
		});
		on('goal/cleared', (id: string) => {
			const session = ctx.sessions.active();
			if (session?.id === id) {
				this.broadcast({ type: 'goal', sessionId: id, goal: null });
			}
		});
		on('runs/wake-failed', (info: any) => {
			this.ui.notify('warn', `Background task wake failed: ${info?.message ?? 'unknown error'}`, true);
		});
		on('subagent/changed', (id: string) => {
			for (const [clientId, openId] of this.subagentViews.entries()) {
				if (openId === id) {
					const snap = this.subagentSnapshot(id);
					if (snap) {
						this.postToClient(clientId, snap);
					}
				}
			}
		});
		on('sessions/changed', () => this.scheduleRefresh(30));
		on('sessions/deleted', (sessionId: string) => {
			this.broadcast({ type: 'session-deleted', sessionId });
			this.scheduleRefresh(25);
		});
		on('settings/changed', () => {
			this.scheduleRefresh(25);
			void this.postModels();
		});
		on('llm/keys-changed', () => void this.postModels());
		on('model/catalog-changed', () => void this.postModels());
		on('model/local-catalog-changed', () => void this.postModels());
		on('model/local-status-changed', () => this.scheduleRefresh(50));
		on('checkpoints/changed', () => this.scheduleChanges());
		on('commands/changed', () => this.scheduleRefresh(50));
		on('catalog/changed', () => this.scheduleRefresh(50));

		on('approval/request', async (request: ApprovalRequest) => {
			const id = `ap-${++this.seq}`;
			const calls = request.calls.map(call => ({
				id: this.mask(call.id),
				name: this.mask(call.name),
				arguments: this.mask(preview(call.arguments, 8_000)),
			}));
			const payload: Record<string, unknown> = {
				id,
				sessionId: request.sessionId,
				reason: this.mask(request.reason),
				calls,
				...(request.remember
					? {
						remember: {
							rule: this.mask(request.remember.rule ?? ''),
							hint: rememberHint(request),
						},
					}
					: {}),
			};
			this.callbacks.pushTrace(request.sessionId, 'approval.request', request.reason, { id, tools: calls.map(c => c.name) });
			this.broadcast({ type: 'approval', ...payload });
			this.callbacks.onDecisionCountsChanged();
			this.callbacks.onActiveTasksChanged(true);
			this.broadcast({ type: 'decision-counts', waiting: this.pendingCounts() });

			if (this.readOnly) {
				const decision = this.readOnlyApprove ? await this.readOnlyApprove(request) : 'deny';
				this.broadcast({ type: 'approval-withdraw', ids: [id], decision });
				this.callbacks.onDecisionCountsChanged();
				this.broadcast({ type: 'decision-counts', waiting: this.pendingCounts() });
				return decision;
			}

			return new Promise<ApprovalDecision>((resolveDecision) => {
				const finish = (decision: ApprovalDecision) => {
					this.approvals.delete(id);
					this.broadcast({ type: 'approval-withdraw', ids: [id], decision });
					this.broadcast({ type: 'decision-counts', waiting: this.pendingCounts() });
					this.callbacks.onDecisionCountsChanged();
					this.callbacks.onActiveTasksChanged(this.hasActiveWork());
					resolveDecision(decision);
				};
				this.approvals.set(id, { id, sessionId: request.sessionId, turnId: request.surface ?? '', request, payload, resolve: finish });
				this.ui.notify('warn', `Approval required: ${request.reason}`, true);
			});
		});

		on('question/request', async (request: QuestionRequest) => {
			const id = `q-${++this.seq}`;
			const payload: Record<string, unknown> = {
				id,
				sessionId: request.sessionId,
				question: this.mask(String(request.question ?? '')),
				options: Array.isArray(request.options) ? request.options.map(o => this.mask(String(o))) : undefined,
				multi: request.multi === true,
			};
			this.broadcast({ type: 'question', ...payload });
			this.broadcast({ type: 'decision-counts', waiting: this.pendingCounts() });
			this.callbacks.onDecisionCountsChanged();
			this.callbacks.onActiveTasksChanged(true);

			if (this.readOnly) {
				const answers = this.readOnlyAsk ? await this.readOnlyAsk(request) : [];
				this.broadcast({ type: 'question-withdraw', ids: [id], answered: Boolean(this.readOnlyAsk) });
				this.broadcast({ type: 'decision-counts', waiting: this.pendingCounts() });
				this.callbacks.onDecisionCountsChanged();
				return answers;
			}

			return new Promise<string[]>((resolveAnswers) => {
				const finish = (answers: string[], answered: boolean) => {
					this.questions.delete(id);
					this.broadcast({ type: 'question-withdraw', ids: [id], answered });
					this.broadcast({ type: 'decision-counts', waiting: this.pendingCounts() });
					this.callbacks.onDecisionCountsChanged();
					this.callbacks.onActiveTasksChanged(this.hasActiveWork());
					resolveAnswers(answers);
				};
				this.questions.set(id, { id, sessionId: request.sessionId, turnId: request.surface ?? '', request, payload, resolve: (ans) => finish(ans, true) });
				this.ui.notify('info', `Question from Comonad: ${String(request.question ?? '').slice(0, 120)}`, true);
			});
		});
	}

	addReference(reference: Record<string, unknown>, notation?: string): void {
		this.broadcast({ type: 'addReference', reference, notation });
	}

	toggleHistory(): void {
		this.broadcast({ type: 'toggleHistory', ...this.recentChats(this.ctx.sessions.active()?.id) });
	}

	startDeleteMode(): void {
		this.broadcast({ type: 'delete-mode' });
	}

	async runTurn(sessionId: string, input: {
		text: string;
		references?: unknown[];
		referenceSpans?: unknown[];
		attachments?: unknown[];
		trigger?: string;
		replaces?: number;
		continues?: number;
		replacesFrom?: number;
		policy?: Record<string, unknown>;
		requestId?: string;
	} | { resume: true }): Promise<void> {
		if (this.runs.has(sessionId)) {
			if (!('resume' in input) && input.requestId) {
				this.broadcast({ type: 'send-refused', requestId: input.requestId, refused: true });
			}
			this.broadcast({ type: 'notice', sessionId, text: 'A turn is already running in this session.' });
			return;
		}
		const turnId = randomUUID();
		const abort = new AbortController();
		this.runs.set(sessionId, { turnId, abort, stopped: false });
		this.callbacks.onActiveTasksChanged(true);
		if (!('resume' in input) && input.requestId) {
			this.broadcast({ type: 'send-accepted', requestId: input.requestId });
		}
		if (!('resume' in input)) {
			const session = this.ctx.sessions.get?.(sessionId);
			const existingTurns = session ? turnsOf(session.transcript, 0, session.notes ?? []) : [];
			const tail = existingTurns[existingTurns.length - 1];
			const isReplay = input.trigger === 'swipe' || input.trigger === 'regenerate';
			const replaces = input.replaces ?? (isReplay ? tail?.index : undefined);
			const continues = input.continues ?? (input.trigger === 'continue' ? tail?.index : undefined);
			const replacingTurn = replaces !== undefined ? existingTurns.find(t => t.index === replaces) : undefined;
			this.broadcast({
				type: 'turn-start',
				sessionId,
				requestId: input.requestId,
				text: this.mask(input.text),
				replaces,
				continues,
				replacesFrom: input.replacesFrom,
				attachments: input.attachments?.length
					? (this.ctx.attachments?.publicAttachments?.(input.attachments) ?? [])
					: (replacingTurn?.promptAttachments ?? []),
				references: input.references !== undefined ? input.references : (replaces !== undefined ? undefined : []),
				referenceSpans: input.referenceSpans !== undefined ? input.referenceSpans : (replaces !== undefined ? undefined : []),
				draft: input.trigger === 'impersonate',
			});
		}
		try {
			if ('resume' in input) {
				await this.harness.openSession(sessionId, { recover: this.host.trusted() });
				await this.harness.resume(sessionId, { signal: abort.signal, surface: turnId });
			} else {
				await this.harness.runTurn({
					sessionId,
					text: input.text,
					references: input.references as never,
					referenceSpans: input.referenceSpans as never,
					attachments: input.attachments as never,
					trigger: input.trigger as never,
					policy: input.policy as never,
					signal: abort.signal,
					surface: turnId,
				} as never);
			}
		} catch (error) {
			const msg = this.mask(describe(error));
			this.callbacks.pushLog('error', `Turn error (${sessionId}): ${msg}`);
			this.broadcast({ type: 'notice', sessionId, text: msg });
		} finally {
			this.flushStream(sessionId);
			this.streams.delete(sessionId);
			if (this.runs.get(sessionId)?.turnId === turnId) {
				this.runs.delete(sessionId);
			}
			if (!('resume' in input) && input.requestId) {
				this.broadcast({ type: 'send-finished', requestId: input.requestId });
			}
			this.callbacks.onActiveTasksChanged(this.hasActiveWork());
		}
	}

	stopSession(sessionId: string | undefined): void {
		const target = sessionId || this.ctx.sessions.active()?.id;
		if (!target) {
			return;
		}
		const run = this.runs.get(target);
		let ok = false;
		if (run) {
			run.stopped = true;
			run.abort.abort();
			ok = true;
		}
		if (this.ctx.agent.stop?.(target)) {
			ok = true;
		}
		this.broadcast({ type: 'stop-ack', ok, running: this.sessionRunning(this.ctx.sessions.active()?.id) });
	}

	handle(clientId: string, raw: unknown): void {
		if (!isChatGuestMessage(raw)) {
			return;
		}
		void this.dispatch(clientId, raw as ChatGuestMessage & Record<string, any>).catch((error) => {
			this.postToClient(clientId, { type: 'notice', text: this.mask(describe(error)) });
		});
	}

	private async dispatch(clientId: string, message: ChatGuestMessage & Record<string, any>): Promise<void> {
		const ctx = this.ctx;
		const active = ctx.sessions.active() as Session | undefined;
		const ensureActive = (): Session => active ?? ctx.sessions.ensureActive(ctx.agent.policyFor());

		switch (message.type) {
			case 'ready': {
				this.readyClients.add(clientId);
				await ctx.sessions.prepareActive?.();
				const current = ctx.sessions.active() as Session | undefined;
				this.postToClient(clientId, this.stateSnapshot(current));
				if (current) {
					this.postToClient(clientId, this.turnsPayload(current));
				} else {
					this.postToClient(clientId, {
						type: 'turns',
						sessionId: null,
						turns: [],
						quietReplies: [],
						totalTurns: 0,
						hasMore: false,
						running: false,
					});
				}
				void this.postModels(clientId);
				void this.postChanges(clientId);
				this.postPendingDecisions(clientId);
				const openSub = this.subagentViews.get(clientId);
				if (openSub) {
					const snap = this.subagentSnapshot(openSub);
					if (snap) {
						this.postToClient(clientId, { ...snap, type: 'subagent-open' });
					}
				}
				return;
			}
			case 'resync': {
				const current = ctx.sessions.active() as Session | undefined;
				this.postToClient(clientId, this.stateSnapshot(current));
				void this.postModels(clientId);
				if (current) {
					this.postToClient(clientId, this.turnsPayload(current));
				}
				this.postPendingDecisions(clientId);
				return;
			}
			case 'focusState':
				return;
			case 'historyVisibility':
				if (message.visible) {
					this.historyClients.add(clientId);
					this.postToClient(clientId, { type: 'toggleHistory', ...this.recentChats(active?.id) });
				} else {
					this.historyClients.delete(clientId);
					this.searchAborts.get(clientId)?.abort();
				}
				return;
			case 'setHistoryScope':
				this.historyScope = message.scope === 'all' ? 'all' : 'workspace';
				this.postToClient(clientId, this.stateSnapshot());
				return;
			case 'search': {
				this.searchAborts.get(clientId)?.abort();
				const abort = new AbortController();
				this.searchAborts.set(clientId, abort);
				const query = String(message.query ?? '');
				const hits = await ctx.sessions.searchHistory(
					query,
					this.historyScope === 'all' ? undefined : this.host.directory,
					abort.signal,
					60,
				);
				if (!abort.signal.aborted) {
					this.postToClient(clientId, { type: 'search', query, items: hits });
				}
				return;
			}
			case 'switchSession': {
				if (typeof message.id === 'string' && message.id) {
					ctx.sessions.setActive(message.id);
					const next = ctx.sessions.get(message.id) as Session | undefined;
					this.broadcast(this.stateSnapshot(next));
					if (next) {
						this.broadcast(this.turnsPayload(next));
					}
					void this.postChanges();
					this.postPendingDecisions();
				}
				return;
			}
			case 'newSession': {
				const created = this.harness.createSession();
				ctx.sessions.setActive(created.id);
				this.broadcast({ type: 'session-created', sessionId: created.id });
				this.broadcast(this.stateSnapshot(created));
				this.broadcast(this.turnsPayload(created));
				void this.postChanges();
				return;
			}
			case 'renameSession': {
				const id = typeof message.id === 'string' ? message.id : active?.id;
				if (!id) { return; }
				const session = ctx.sessions.get(id) as Session | undefined;
				if (!session) { return; }
				const title = await this.ui.input({ title: 'Rename session', value: session.title || '' });
				if (title?.trim()) {
					session.title = title.trim();
					session.updatedAt = Date.now();
					ctx.sessions.save(session);
					this.broadcast(this.stateSnapshot());
				}
				return;
			}
			case 'deleteSession': {
				const id = typeof message.id === 'string' ? message.id : active?.id;
				if (!id) { return; }
				const session = ctx.sessions.get(id) as Session | undefined;
				const choice = await this.ui.confirm({
					title: 'Delete session?',
					message: `Delete session "${session?.title || id}"? This cannot be undone.`,
					buttons: [
						{ id: 'delete', label: 'Delete', kind: 'danger' },
						{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
					],
				});
				if (choice === 'delete') {
					this.runs.get(id)?.abort.abort();
					ctx.sessions.remove(id);
					this.broadcast({ type: 'session-deleted', sessionId: id });
					this.broadcast(this.stateSnapshot());
				}
				return;
			}
			case 'forkSession': {
				const id = typeof message.id === 'string' ? message.id : active?.id;
				if (!id) { return; }
				const forked = ctx.sessions.fork(id);
				ctx.sessions.setActive(forked.id);
				this.broadcast({ type: 'session-created', sessionId: forked.id });
				this.broadcast(this.stateSnapshot(forked));
				this.broadcast(this.turnsPayload(forked));
				return;
			}
			case 'fork': {
				const session = ensureActive();
				const turnIndex = Number(message.turn);
				const turns = turnsOf(session.transcript, 0, session.notes ?? []);
				const target = turns.find(t => t.index === turnIndex);
				if (!target || target.promptAt === undefined) {
					this.postToClient(clientId, { type: 'notice', text: 'Cannot fork from that turn.' });
					return;
				}
				const forked = ctx.sessions.forkAt(session.id, target.promptAt);
				ctx.sessions.setActive(forked.id);
				this.broadcast({ type: 'session-created', sessionId: forked.id });
				this.broadcast(this.stateSnapshot(forked));
				this.broadcast(this.turnsPayload(forked));
				return;
			}
			case 'send': {
				const hadActive = Boolean(active);
				const session = ensureActive();
				if (!hadActive) {
					this.broadcast({ type: 'session-created', sessionId: session.id });
				}
				const references = asReferenceRequests(message.references) ?? [];
				const trimmed = trimWithSpans(String(message.text ?? ''), message.referenceSpans as readonly unknown[] | undefined);
				const spans = asReferenceSpans(trimmed.spans, trimmed.text, references, 'ingest') ?? [];
				const attachments = Array.isArray(message.attachments) ? message.attachments : [];
				if (!trimmed.text.trim() && !references.length && !attachments.length) {
					if (message.requestId) {
						this.broadcast({ type: 'send-refused', requestId: message.requestId, refused: true });
					}
					return;
				}
				if (trimmed.text.trim().startsWith('/')) {
					const [cmd, ...rest] = trimmed.text.trim().split(/\s+/);
					if (message.requestId) {
						this.broadcast({ type: 'send-accepted', requestId: message.requestId });
					}
					const outputs: string[] = [];
					const surface = {
						markdown: (text: string) => { outputs.push(text); },
						progress: (text: string) => { this.broadcast({ type: 'notice', sessionId: session.id, text: this.mask(text) }); },
					};
					const res = await ctx.commands.handle(cmd.slice(1), rest.join(' '), surface);
					if (res?.done) {
						if (res.result) {
							outputs.push(res.result);
						}
						if (res.createdSessionId) {
							const created = ctx.sessions.get(res.createdSessionId);
							this.broadcast({ type: 'session-created', sessionId: res.createdSessionId });
							this.broadcast(this.stateSnapshot(created));
							if (created) {
								this.broadcast(this.turnsPayload(created));
							}
						}
						const targetSessionId = res.createdSessionId || session.id;
						for (const text of outputs) {
							if (text) {
								this.broadcast({ type: 'command', sessionId: targetSessionId, text: this.mask(text) });
							}
						}
						if (message.requestId) {
							this.broadcast({ type: 'send-finished', requestId: message.requestId });
						}
						return;
					}
					await this.runTurn(session.id, {
						text: res?.text ?? trimmed.text.trim(),
						trigger: res?.trigger,
						policy: res?.policy,
						requestId: message.requestId,
					});
					return;
				}
				await this.runTurn(session.id, {
					text: trimmed.text.trim().slice(0, MAX_PROMPT_CHARS),
					references,
					referenceSpans: spans,
					attachments,
					requestId: message.requestId,
				});
				return;
			}
			case 'attachment': {
				const dataUrl = typeof message.id === 'string' ? (ctx.attachments?.dataUrlById?.(message.id) ?? null) : null;
				this.postToClient(clientId, { type: 'attachment', id: message.id, url: dataUrl });
				return;
			}
			case 'stop':
				this.stopSession(typeof message.sessionId === 'string' ? message.sessionId : undefined);
				return;
			case 'stopTasks': {
				if (!active) { return; }
				if (message.all === true) {
					await ctx.runs.stop(active.id);
				} else if (Array.isArray(message.tasks)) {
					await ctx.runs.stop(active.id, message.tasks);
				}
				this.scheduleTaskGraph();
				return;
			}
			case 'resumeTask': {
				if (!active || typeof message.id !== 'string') { return; }
				await ctx.runs.resumeTask(active.id, message.id);
				this.scheduleTaskGraph();
				return;
			}
			case 'approve': {
				if (this.readOnly) {
					this.postToClient(clientId, { type: 'notice', text: 'Approvals must be answered in the terminal.' });
					return;
				}
				const entry = typeof message.id === 'string' ? this.approvals.get(message.id) : undefined;
				if (!entry) { return; }
				const decision: ApprovalDecision = message.decision === 'always' && entry.request.remember
					? 'always'
					: message.decision === 'allow'
						? 'allow'
						: 'deny';
				entry.resolve(decision);
				return;
			}
			case 'answer': {
				if (this.readOnly) {
					this.postToClient(clientId, { type: 'notice', text: 'Questions must be answered in the terminal.' });
					return;
				}
				const entry = typeof message.id === 'string' ? this.questions.get(message.id) : undefined;
				if (!entry || !Array.isArray(message.answers)) { return; }
				entry.resolve(message.answers.map(a => String(a).slice(0, 8_000)));
				return;
			}
			case 'resetTodos':
				if (active && !this.sessionRunning(active.id)) {
					ctx.agent.clearTodos(active.id);
					this.broadcast(this.stateSnapshot(active));
				}
				return;
			case 'quiet-dismiss':
				if (active && typeof message.id === 'string') {
					ctx.sessions.dismissQuietReply(active.id, message.id);
					this.broadcast({ type: 'quiet-dismissed', sessionId: active.id, id: message.id });
				}
				return;
			case 'openSubagent': {
				if (typeof message.id !== 'string') { return; }
				const snap = this.subagentSnapshot(message.id);
				if (!snap) {
					this.postToClient(clientId, { type: 'notice', text: 'Subagent session not found.' });
					return;
				}
				this.subagentViews.set(clientId, message.id);
				this.postToClient(clientId, snap);
				return;
			}
			case 'closeSubagent':
				this.subagentViews.delete(clientId);
				return;
			case 'openTaskGraph':
				this.taskGraphViews.add(clientId);
				if (active) {
					this.postTaskGraph(active, clientId);
				}
				return;
			case 'closeTaskGraph':
				this.taskGraphViews.delete(clientId);
				return;
			case 'goalAction': {
				if (this.readOnly) {
					this.postToClient(clientId, { type: 'notice', text: 'Goal changes are disabled in read-only mode.' });
					return;
				}
				const target = (typeof message.sessionId === 'string' && ctx.sessions.get(message.sessionId)) || active;
				if (!target) {
					return;
				}
				try {
					if (message.action === 'pause') {
						ctx.goals.pause(target.id);
					} else if (message.action === 'resume') {
						ctx.goals.resume(target.id);
					} else if (message.action === 'clear') {
						ctx.goals.clear(target.id);
					} else if (message.action === 'set' && typeof message.objective === 'string') {
						ctx.goals.set(target.id, {
							objective: message.objective,
							...(message.tokenBudget !== undefined ? { tokenBudget: message.tokenBudget } : {}),
						});
					} else if (message.action === 'edit') {
						if (!this.ui.hasClient()) {
							this.postToClient(clientId, { type: 'notice', sessionId: target.id, text: 'No interactive client available to edit the goal.' });
							return;
						}
						const existing = ctx.goals.get(target.id);
						const updated = await this.ui.input({
							title: existing ? 'Edit Goal Objective' : 'Create Goal Objective',
							prompt: 'Enter the objective for this session goal',
							value: existing?.objective ?? '',
						});
						if (updated && updated.trim()) {
							ctx.goals.set(target.id, { objective: updated });
						}
					}
				} catch (error) {
					this.postToClient(clientId, {
						type: 'notice',
						sessionId: target.id,
						text: this.mask(error instanceof Error ? error.message : String(error)),
					});
				}
				return;
			}
			case 'loadOlder': {
				if (!active || typeof message.before !== 'number') { return; }
				this.postToClient(clientId, {
					...this.turnsPayload(active, message.before),
					prepend: true,
				});
				return;
			}
			case 'rebuildSummary': {
				if (!active || this.sessionRunning(active.id)) { return; }
				const res = await ctx.agent.compact(active.id, undefined, true);
				this.broadcast(this.turnsPayload(active));
				this.postToClient(clientId, { type: 'notice', sessionId: active.id, text: this.mask(res || 'Summary rebuilt.') });
				return;
			}
			case 'mentionQuery': {
				const kind = (typeof message.kind === 'string' && ['file', 'folder', 'symbol', 'selection'].includes(message.kind) ? message.kind : 'file') as MentionKind;
				const config = ctx.settings.get(active) as Record<string, any>;
				const res = await this.mentions.query({
					workspace: config.workingDirectory || this.host.directory,
					kind,
					query: String(message.query ?? '').slice(0, 256),
					excludeGitignored: config.excludeGitignoredFromReferences !== false,
					excludeComonad: config.excludeComonadFromReferences !== false,
					pdfSupported: Boolean(ctx.references?.supports?.('pdf')),
					activeSelection: this.callbacks.getActiveSelection(),
				});
				this.postToClient(clientId, {
					type: 'mentionResults',
					id: message.id,
					kind,
					items: res.items,
					hint: res.hint,
				});
				return;
			}
			case 'openSettings':
				this.callbacks.openSettings({
					tab: message.tab,
					field: message.field,
					providerId: message.providerId,
					scope: message.scope,
					sessionId: message.sessionId ?? undefined,
				});
				return;
			case 'openLocalModels':
				this.callbacks.openSettings({ tab: 'models', scope: 'user' });
				return;
			case 'showLocalExtension':
				this.ui.notify('info', 'Desktop runs local models natively — manage providers in Settings → Models.');
				return;
			case 'reconnectLocal':
				ctx.model?.invalidateLocalCatalog?.();
				void this.postModels();
				return;
			case 'configureModel': {
				const res = await configureModelWizard(this.host, this.harness, this.ui, {
					scope: this.host.trusted() ? 'workspace' : 'user',
					sessionId: active?.id,
				});
				if (res.createdSessionId) {
					this.broadcast({ type: 'session-created', sessionId: res.createdSessionId });
				}
				this.postToClient(clientId, { type: 'focus' });
				return;
			}
			case 'resume': {
				if (!active?.cursor) { return; }
				const ok = await confirmResumeIfUnknown(this.harness, this.ui, active.id);
				if (ok) {
					await this.runTurn(active.id, { resume: true });
				}
				return;
			}
			case 'openUrl': {
				const rawUrl = String(message.url ?? '');
				if (/^https?:\/\//i.test(rawUrl)) {
					this.callbacks.openExternal(rawUrl);
					return;
				}
				const match = /^(.*?)(?::(\d+))?$/.exec(rawUrl);
				if (match && match[1]) {
					this.callbacks.openFileViewer(match[1], match[2] ? Number(match[2]) : undefined);
				}
				return;
			}
			case 'openReference': {
				const refObj = message.reference as Record<string, unknown> | undefined;
				const path = String(message.path ?? refObj?.path ?? '');
				if (!path) { return; }
				if (message.kind === 'skill' || refObj?.kind === 'skill') {
					const found = ctx.catalog?.find?.(path);
					if (found?.skill?.path) {
						this.callbacks.openFileViewer(found.skill.path);
					}
					return;
				}
				this.callbacks.openFileViewer(path, message.start, message.end);
				return;
			}
			case 'openPastedText': {
				if (!active) { return; }
				const turns = turnsOf(active.transcript, 0, active.notes ?? []);
				const turn = turns.find(t => t.index === message.turn);
				const attach = (turn?.promptAttachments ?? [])[Number(message.index) || 0] as { text?: string; name?: string } | undefined;
				if (attach?.text) {
					this.callbacks.openPasteViewer(attach.name || 'Pasted text', this.mask(attach.text));
				}
				return;
			}
			case 'copy':
				if (typeof message.text === 'string') {
					this.callbacks.copyText(message.text);
				}
				return;
			case 'regenerate': {
				const session = ensureActive();
				if (this.sessionRunning(session.id)) { return; }
				const turns = turnsOf(session.transcript, 0, session.notes ?? []);
				const tail = turns[turns.length - 1];
				const requestedTurn = Number.isFinite(Number(message.turn)) && message.turn !== undefined ? Number(message.turn) : undefined;
				if (!tail || (requestedTurn !== undefined && requestedTurn !== tail.index)) {
					this.postToClient(clientId, { type: 'notice', text: 'Only the last turn can be regenerated.' });
					return;
				}
				if (this.restorePossible(session, tail) && tail.promptAt !== undefined) {
					const choice = await this.ui.confirm({
						title: 'Regenerate last turn',
						message: 'Restore tracked files to before this turn as well?',
						buttons: [
							{ id: 'restore', label: 'Regenerate and restore files', kind: 'danger' },
							{ id: 'keep', label: 'Regenerate only', kind: 'primary' },
							{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
						],
					});
					if (!choice || choice === 'cancel') { return; }
					if (choice === 'restore') {
						const mark = markForRestore(session.marks, tail.promptAt);
						if (mark) {
							const ok = await restoreTo(this.harness, this.ui, session.policy.workingDirectory || this.host.directory, session.id, mark, this.callbacks.isDirty);
							if (!ok) { return; }
						}
					}
				}
				await this.runTurn(session.id, { text: '', trigger: 'regenerate', replaces: tail.index });
				return;
			}
			case 'editPrompt': {
				const session = ensureActive();
				if (this.sessionRunning(session.id)) { return; }
				const turnIndex = Number(message.turn);
				const turns = turnsOf(session.transcript, 0, session.notes ?? []);
				const target = turns.find(t => t.index === turnIndex);
				if (!target || target.promptAt === undefined) { return; }
				if (message.restoreFiles && this.restorePossible(session, target)) {
					const mark = markForRestore(session.marks, target.promptAt);
					if (mark) {
						const ok = await restoreTo(this.harness, this.ui, session.policy.workingDirectory || this.host.directory, session.id, mark, this.callbacks.isDirty);
						if (!ok) { return; }
					}
				}
				const err = ctx.sessions.rewriteAt(session, target.promptAt);
				if (err) {
					this.postToClient(clientId, { type: 'notice', text: err });
					return;
				}
				ctx.sessions.save(session);
				const references = message.references === undefined ? target.references : asReferenceRequests(message.references) ?? [];
				const trimmed = trimWithSpans(String(message.text ?? ''), message.referenceSpans as readonly unknown[] | undefined);
				await this.runTurn(session.id, {
					text: trimmed.text.trim(),
					references,
					referenceSpans: message.referenceSpans === undefined ? target.promptSpans : asReferenceSpans(trimmed.spans, trimmed.text, references as never, 'ingest') ?? [],
					replacesFrom: turnIndex,
				});
				return;
			}
			case 'deleteMessages': {
				const session = ensureActive();
				const fromTurn = Number(message.turn);
				if (!Number.isInteger(fromTurn) || fromTurn < 0) {
					this.broadcast({ type: 'delete-cancelled' });
					return;
				}
				const total = turnsOf(session.transcript, 0, session.notes ?? []).length;
				const removeCount = Math.max(0, total - fromTurn);
				const choice = await this.ui.confirm({
					title: 'Delete messages?',
					message: `Delete ${removeCount} turn(s) starting from turn #${fromTurn + 1}?`,
					detail: 'This cannot be undone.',
					buttons: [
						{ id: 'delete', label: 'Delete', kind: 'danger' },
						{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
					],
				});
				if (choice !== 'delete') {
					this.broadcast({ type: 'delete-cancelled' });
					return;
				}
				const result = ctx.sessions.deleteFrom(session, fromTurn);
				if (typeof result === 'string') {
					this.postToClient(clientId, { type: 'notice', text: result });
					this.broadcast({ type: 'delete-cancelled' });
					return;
				}
				this.broadcast({ type: 'delete-done', sessionId: session.id });
				this.broadcast(this.turnsPayload(session));
				return;
			}
			case 'generate': {
				const session = ensureActive();
				const trigger = generationTrigger(String(message.trigger ?? 'continue'));
				if (trigger === 'regenerate') {
					await this.dispatch(clientId, { ...message, type: 'regenerate' });
					return;
				}
				await this.runTurn(session.id, {
					text: String(message.text ?? ''),
					trigger,
					requestId: message.requestId,
				});
				return;
			}
			case 'setSwipe':
				if (active) {
					ctx.sessions.setSwipe(active.id, Number(message.index) || 0, Number(message.turn));
					this.broadcast(this.turnsPayload(active));
				}
				return;
			case 'setMode':
				if (typeof message.mode === 'string' && message.mode in MODE_LABELS) {
					ctx.sessions.updateSettings(ensureActive(), { mode: message.mode });
					this.broadcast(this.stateSnapshot());
				}
				return;
			case 'setApproval':
				if (typeof message.approval === 'string' && message.approval in APPROVAL_LABELS) {
					ctx.sessions.updateSettings(ensureActive(), { approval: message.approval });
					this.broadcast(this.stateSnapshot());
				}
				return;
			case 'setSandboxMode':
				if (typeof message.sandboxMode === 'string' && message.sandboxMode in SANDBOX_LABELS) {
					if (this.host.sandboxKind() === 'none' && message.sandboxMode !== 'no-sandbox') {
						this.postToClient(clientId, { type: 'notice', text: 'OS sandbox is unavailable on this host.' });
						return;
					}
					ctx.sessions.updateSettings(ensureActive(), { sandboxMode: message.sandboxMode });
					this.broadcast(this.stateSnapshot());
				}
				return;
			case 'setReasoningEffort':
				ctx.sessions.updateSettings(ensureActive(), { reasoningEffort: asReasoningEffort(message.effort) });
				this.broadcast(this.stateSnapshot());
				return;
			case 'setContextWindow':
				ctx.sessions.updateSettings(ensureActive(), { contextWindow: Math.max(0, Number(message.window) || 0) });
				this.broadcast(this.stateSnapshot());
				return;
			case 'setModel': {
				const model = String(message.model ?? '');
				const setupRef = parseSetupRef(model);
				if (setupRef) {
					await configureModelWizard(this.host, this.harness, this.ui, {
						preset: setupRef,
						scope: this.host.trusted() ? 'workspace' : 'user',
						sessionId: active?.id,
					});
					return;
				}
				const ready = await ctx.model.keyReady?.(model);
				if (ready === false) {
					await repairModelKey(this.host, this.harness, this.ui, model, (opts) => this.callbacks.openSettings(opts));
					return;
				}
				ctx.sessions.updateSettings(ensureActive(), { model });
				this.broadcast(this.stateSnapshot());
				void this.postModels();
				return;
			}
			case 'previewPlan': {
				const rel = String(message.relative ?? message.name ?? '');
				if (!rel) { return; }
				const abs = resolve(this.host.directory, rel);
				if (isInside(this.host.directory, abs) && existsSync(abs)) {
					this.callbacks.openPlanPreview(String(message.name ?? rel), rel, readFileSync(abs, 'utf8'));
				}
				return;
			}
			case 'buildPlan': {
				const session = ensureActive();
				const model = typeof message.model === 'string' && message.model ? message.model : undefined;
				const mode = typeof message.mode === 'string' && message.mode ? message.mode : 'edit';
				ctx.orchestrator.archiveTaskGraph?.(session);
				ctx.sessions.updateSettings(session, { mode, ...(model ? { model } : {}) });
				const rel = String(message.relative ?? message.name ?? '');
				const prompt = rel ? `Build the plan at \`${rel}\`.` : 'Build the approved plan.';
				await this.runTurn(session.id, { text: prompt });
				return;
			}
			case 'review':
				this.callbacks.openReview();
				return;
			case 'keepAll': {
				const scope = journalScope(this.harness, this.host.directory);
				if (!scope) { return; }
				const pending = await journalPending(this.harness, scope, this.callbacks.isDirty, { diff: false });
				if (!pending.files.length) { return; }
				await ctx.checkpoints.keep(scope.workspace, scope.sessionId, pending.files.map(f => f.path));
				void this.postChanges();
				return;
			}
			case 'undoAll': {
				const scope = journalScope(this.harness, this.host.directory);
				if (!scope) { return; }
				const pending = await journalPending(this.harness, scope, this.callbacks.isDirty, { diff: false });
				if (!pending.files.length) { return; }
				await undoPaths(this.harness, this.ui, scope.workspace, scope.sessionId, pending.files.map(f => f.path), this.callbacks.isDirty);
				void this.postChanges();
				return;
			}
			case 'openFile': {
				const rel = String(message.path ?? '');
				if (!rel) { return; }
				const target = resolve(this.host.directory, rel);
				if (!isInside(this.host.directory, target)) { return; }
				this.callbacks.openFileReview(rel);
				return;
			}
			default:
				return;
		}
	}

	dispose(): void {
		this.disposed = true;
		for (const entry of this.approvals.values()) {
			entry.resolve('deny');
		}
		for (const entry of this.questions.values()) {
			entry.resolve([]);
		}
		for (const bucket of this.streams.values()) {
			if (bucket.timer) {
				clearTimeout(bucket.timer);
			}
		}
		for (const abort of this.searchAborts.values()) {
			abort.abort();
		}
		if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
		if (this.changesTimer) { clearTimeout(this.changesTimer); }
		if (this.taskGraphTimer) { clearTimeout(this.taskGraphTimer); }
		for (const d of this.disposers) {
			d();
		}
		this.disposers.length = 0;
	}
}
