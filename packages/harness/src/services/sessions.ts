// SPDX-License-Identifier: AGPL-3.0-only
import { constrainPolicy } from '../contracts/access';
import { hash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { Service, type Context } from 'cordis';
import { asAttachments, attachmentIdOf, mimeFromAttachmentId } from '../lib/attachments';
import { RunBudget } from '../lib/budget';
import { sanitizeContextSnapshot, type ContextSnapshot } from '../lib/context-card';
import { asReasoningEffort } from '../lib/effort';
import { sanitizeThreadGoal, type ThreadGoal } from '../lib/goals';
import { hasActiveWork } from '../lib/runs';
import { asApproval, asApprovalResponse, asCapabilities, asDangerPolicy, asRuleSet, asStoredWorkMode } from '../lib/policy';
import { asReferenceSpans } from '../lib/reference-spans';
import { asSandboxMode, DEFAULT_SANDBOX_MODE, isInside } from '../lib/sandbox';
import { modelContextDigest, type ContextForm } from '../lib/prompt';
import { policyFromConfig, sanitizeSessionSettings } from './settings';
import { SessionOwnership, SessionOwnershipError } from './session-ownership';
import { SessionHistory, historyRow, type HistoryRow } from './session-history';
import { sanitizeTaskGraph, type RunNotification, type TaskGraph, type TaskRun } from '../lib/task-graph';
import { turnsOf, type Step } from '../lib/turns';
import type { AttachmentPart, ImageMime, ImagePart, Message, ModelContext, PromptNotice, PromptNoticeItem, ReasoningEffort, ReferenceRequest, ReferenceSpan, RuntimeSnapshot, SessionPolicy, SwipeInfo, TurnNote } from '../lib/types';

/** Session persistence and the active-session pointer. One JSON document per chat. */

/** The variants of the reply a regenerate or a swipe is about, handed to the turn that replaces it. */
export interface SwipeCarry {
	swipes: string[];
	swipeId: number;
	swipeInfo: SwipeInfo[];
}

/** What a "delete from this message to the newest" cut removed. */
export interface Deletion {
	/** The prompt index the transcript was cut at. */
	from: number;
	/** Transcript messages removed. */
	messages: number;
	/** Turns removed, the selected one included. */
	turns: number;
}

export interface SessionUsage {
	inputTokens: number;
	outputTokens: number;
	requests: number;
	cost: number;
	/**
	 * Input tokens the provider served from its prompt cache, summed over requests that reported
	 * cache statistics. Absent means no request ever reported them; 0 is a report of zero hits.
	 */
	cachedTokens?: number;
	/** Tokens written into the prompt cache, summed over requests that reported cache creation. */
	cacheWriteTokens?: number;
	/** The most recent main-conversation request, for the status line's last-request share. */
	last?: { input: number; cached?: number; cacheWrite?: number; at: number; model?: string };
	/** Compaction/summary requests, kept out of the main conversation's cache ratio. */
	summary?: { input: number; output: number; requests: number; cached?: number; cacheWrite?: number; cost: number };
}

/** A restore point: the journal position and the transcript prompt index at one turn. */
export interface Mark {
	turn: number;
	/** Journal entries that existed at this point; restoring keeps these and undoes the rest. */
	entryCount: number;
	length: number;
	at: number;
}

/**
 * The restore point for an edited prompt: the first turn at or after it that wrote. Every turn that
 * writes records a mark at its own prompt index, so when the edited turn wrote nothing the first
 * later mark's `entryCount` is exactly the journal position at the edited prompt.
 */
export function markForRestore(marks: readonly Mark[], promptAt: number): Mark | undefined {
	return marks.find((mark) => mark.length >= promptAt);
}

/** Fold markers are presentation history; a long chat's file stays small. */
export const MAX_TURN_NOTES = 100;
export const MAX_NOTE_SUMMARY = 20_000;

/** Runtime snapshots are an overlay on the history, not a growing transcript. */
export const MAX_RUNTIME_SNAPSHOTS = 256;
export const MAX_RUNTIME_TEXT = 24_000;
export const MAX_RUNTIME_TOTAL = 256_000;

/** Keeps the newest snapshots within the count and total-text bounds. */
function trimRuntime(entries: RuntimeSnapshot[]): RuntimeSnapshot[] {
	const kept: RuntimeSnapshot[] = [];
	let total = 0;
	for (let index = entries.length - 1; index >= 0 && kept.length < MAX_RUNTIME_SNAPSHOTS; index -= 1) {
		const entry = entries[index]!;
		if (kept.length && total + entry.text.length > MAX_RUNTIME_TOTAL) {
			break;
		}
		kept.push(entry);
		total += entry.text.length;
	}
	return kept.reverse();
}

/** Records one turn's model-only runtime text. The first write for a prompt wins: a continue or a
 *  swipe must not rewrite the prefix the previous requests were built from. */
export function setRuntimeSnapshot(session: Session, at: number, text: string): void {
	if (session.runtime?.some((entry) => entry.at === at)) {
		return;
	}
	const entries = [...(session.runtime ?? [])];
	const trimmed = text.trim();
	if (trimmed) {
		entries.push({ at, text: trimmed.slice(0, MAX_RUNTIME_TEXT) });
	}
	session.runtime = trimRuntime(entries);
}

/** Appends one automatic fold marker, keeping the newest; the caller saves the session. */
export function addTurnNote(session: Session, note: TurnNote): void {
	const bounded = { ...note, summary: note.summary.slice(0, MAX_NOTE_SUMMARY) };
	session.notes = [...(session.notes ?? []), bounded].slice(-MAX_TURN_NOTES);
}

/** Whether the message at `index` is a prompt an edit can replace. */
export function canRewrite(session: Session, index: number): boolean {
	if (session.cursor || !Number.isInteger(index) || index < 0) {
		return false;
	}
	return session.transcript[index]?.role === 'user';
}

export interface Cursor {
	node: string;
	payload: unknown;
	step: number;
	state: unknown;
}

/**
 * Whether a chat belongs to `workspace`: the folder recorded when it was created; for a chat
 * written before that field existed, the directory it ran in, which may be a folder inside the
 * workspace when `comonad.workingDirectory` was narrowed.
 */
export function inWorkspace(session: Pick<HistoryRow, 'workspace' | 'policy'>, workspace: string): boolean {
	if (session.workspace !== undefined) {
		return session.workspace === workspace;
	}
	const home = session.policy.workingDirectory ?? '';
	return workspace ? typeof home === 'string' && !!home && isInside(workspace, home) : home === '';
}

/**
 * One quiet reply card: a card the panel draws at its own place in the chat. Presentation only —
 * never part of `transcript`, the model context, the turn index, export or search. `steps` is the
 * bounded thought/tool trace the card showed; `text` is the answer.
 */
export interface QuietReply {
	/** Stable within the chat, so one card can be dismissed without touching the others. */
	id: string;
	/**
	 * Canonical transcript length when the quiet turn ended: the card's place in the chat, the same
	 * coordinate a `TurnNote` uses. Never a turn of its own — `turnIndex` does not move for it.
	 */
	anchor: number;
	text: string;
	at?: number;
	steps?: Step[];
}

export interface Session {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	policy: SessionPolicy;
	/**
	 * The workspace folder the chat was started in. The recent-chats list shows only this workspace
	 * by default, so chats from another folder stay in their own history.
	 */
	workspace?: string;
	/** How much of the transcript this chat sends back (new chats start from the Context setting). */
	contextForm?: ContextForm;
	/** Thinking effort for this chat (new chats start from the Reasoning effort setting). */
	reasoningEffort?: ReasoningEffort;
	/** Prior reasoning effort remembered when toggling persistent mode on, restored when toggled off. */
	effortBeforePersistent?: ReasoningEffort;
	/** Timestamp when the current persistent-mode rolling budget started. */
	persistentStartedAt?: number;
	/**
	 * Window override in tokens for this chat; `0` (the default) resolves from the model profile, so
	 * switching models re-resolves it. It overrides the model's window, it does not cap history.
	 */
	contextWindow?: number;
	/** Session-scope overrides: sparse settings that belong to this chat only. */
	settings?: Record<string, unknown>;
	/** The model-facing summary and coverage; the canonical transcript below is never rewritten by it. */
	modelContext?: ModelContext;
	/**
	 * Model-only runtime context, one entry per user turn, keyed by the user message `at`.
	 * `buildModelHistory` inserts an entry before its user message; the transcript never holds it.
	 */
	runtime?: RuntimeSnapshot[];
	transcript: Message[];
	/**
	 * Canonical transcript length where the user explicitly started a new todo list.
	 * Undefined recovers from the whole transcript; a number recovers only later todo_write calls.
	 */
	todoResetAt?: number;
	turnIndex: number;
	cursor: Cursor | null;
	marks: Mark[];
	/**
	 * Automatic fold markers, anchored by canonical transcript length. Presentation history, not
	 * model context: compaction never edits the transcript. Absent in chats that never folded.
	 */
	notes?: TurnNote[];
	/**
	 * Every quiet reply of this chat, oldest first. Presentation only, never model context:
	 * `transcript` and `buildModelHistory` do not read it.
	 */
	quietReplies?: QuietReply[];
	/**
	 * Workspace-relative forward-slash paths this chat created: file-tool writes and conservatively
	 * parsed shell creations. Bound to `createdRoot`; a different workspace discards them.
	 */
	created?: string[];
	/**
	 * Workspace-relative directories this chat created. Their whole subtree is the chat's own, so
	 * build output written there by a later command may be removed without asking.
	 */
	createdDirs?: string[];
	/** The resolved workspace `created` and `createdDirs` paths are relative to. */
	createdRoot?: string;
	/** The chat that spawned this one; a subagent session is hidden from the ordinary history. */
	parentId?: string;
	/** The subagent definition that owns this session. */
	subagent?: string;
	/** The effective policy fingerprint this session was created or last tightened under. */
	policyRevision?: string;
	/** The subagent run has finished. */
	subagentDone?: boolean;
	/** Tool call id → subagent session id: what lets a `delegate` card open the child conversation. */
	subagents?: Record<string, string>;
	/** The Orchestrator's persistent task DAG; root chats only. */
	taskGraph?: TaskGraph;
	/** Persisted thread goal with cross-turn continuation; root chats only. */
	goal?: ThreadGoal;
	/** Task graphs archived by Build; root chats only, newest last. */
	archivedTaskGraphs?: TaskGraph[];
	/** Durable execution attempts, keyed by run id; root chats only. */
	runs?: Record<string, TaskRun>;
	/** Completion notices waiting for a turn; root chats only. */
	inbox?: RunNotification[];
	/** Background notification bookkeeping. */
	orchestration?: {
		notificationsPaused?: boolean;
		notificationTurns?: number;
		lastNotificationAt?: number;
	};
	usage: SessionUsage;
	/**
	 * The prompt size the provider reported for the last request, in tokens. It is the only exact
	 * measure of how full the window is — everything else about the context is an estimate — so the
	 * panels read it rather than counting the transcript themselves.
	 */
	lastInputTokens?: number;
	/**
	 * The local whole-request estimate for the request that produced `lastInputTokens`. The two
	 * together calibrate the estimator against the provider, whose count is the only exact measure.
	 */
	lastEstimateTokens?: number;
	/** The model that produced those measurements; a different tokenizer makes the ratio stale. */
	lastInputModel?: string;
	/**
	 * The rows of the request that produced `lastInputTokens`: the context card splits the measured total
	 * across them. Kept with the measurement, so a reload still shows the breakdown.
	 */
	lastContext?: ContextSnapshot;
	/** Instruction files loaded into the last system prompt. */
	instructions?: string[];
}

export function threadTitle(text: string): string {
	const line = text.split('\n').map((part) => part.trim()).find(Boolean) ?? 'New session';
	return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export function newSessionId(): string {
	return randomUUID();
}

export function safeId(id: string): string {
	if (typeof id !== 'string' || !id || id === '.' || id.length > 200 || /[<>:"/\\|?*\0]/.test(id) || id.includes('..')) {
		throw new Error(`invalid session id: ${id}`);
	}
	return id;
}

/** A delegated tool allowlist read from a session: names only, bounded and de-duplicated. */
function toolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item === 'string' && item.trim() && item.length <= 200) {
			seen.add(item.trim());
		}
	}
	return [...seen].slice(0, 256);
}

/** Provenance is an approval shortcut, not a record: bound it so a long session stays a JSON file. */
export const MAX_CREATED_PATHS = 4096;
export const MAX_CREATED_PATH_LENGTH = 4096;

/** Normalise one untrusted created path; `undefined` when it must not be trusted. */
export function createdPath(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const path = value.replaceAll('\\', '/').replace(/^\.\//, '');
	if (!path || path.length > MAX_CREATED_PATH_LENGTH || path.startsWith('/') || path.includes('\0')) {
		return undefined;
	}
	const parts = path.split('/');
	if (parts.some((part) => part === '' || part === '.' || part === '..')) {
		return undefined;
	}
	return path;
}

/** The provenance the gate may use for this workspace: empty when the root does not match. */
export function createdInWorkspace(session: Session, workspace: string): ReadonlySet<string> {
	if (!workspace.trim() || session.createdRoot !== resolve(workspace)) {
		return new Set();
	}
	return new Set(session.created ?? []);
}

/** The directories this session created, bound to the same workspace as `createdInWorkspace`. */
export function createdDirsInWorkspace(session: Session, workspace: string): ReadonlySet<string> {
	if (!workspace.trim() || session.createdRoot !== resolve(workspace)) {
		return new Set();
	}
	return new Set(session.createdDirs ?? []);
}

/** A quiet card read back from disk: bound every field so the session stays a JSON file. */
const MAX_QUIET_TEXT = 200_000;
const MAX_QUIET_STEPS = 200;
const MAX_QUIET_STEP_TEXT = 40_000;
const MAX_QUIET_STEP_ARGS = 2_000;
const MAX_QUIET_STEP_RESULT = 30_000;
const MAX_QUIET_STEP_IMAGES = 8;

/** A parent's tool-call → child-session map, sanitised: it is read back from an untrusted JSON file. */
const MAX_SUBAGENT_LINKS = 256;
function sanitizeSubagentLinks(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [rawCall, rawSession] of Object.entries(value as Record<string, unknown>).slice(-MAX_SUBAGENT_LINKS)) {
		const call = rawCall.trim();
		if (!call || call.length > 200 || call === '__proto__' || call === 'prototype' || call === 'constructor') {
			continue;
		}
		if (typeof rawSession !== 'string' || rawSession.length > 200) {
			continue;
		}
		try {
			out[call] = safeId(rawSession);
		} catch {
			// A hand-edited link must not become a path.
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function uniqueCreated(paths: string[]): string[] {
	return [...new Set(paths)];
}

const UNTITLED = 'New session';

/**
 * The conversation's base title: fork markers (`(fork)`, `(fork 2)`, `(2)`, ` 2`) are stripped so
 * every fork of a conversation continues one numbering series.
 */
export function forkBase(title: string): string {
	return title.replace(/(?:\s*\(fork(?:\s*\d+)?\)|\s*\(\d+\)|\s+\d+)+$/iu, '').trim() || 'Chat';
}

/**
 * A chat that was created but never used: nothing worth keeping in the history. A character's
 * opening line counts as content, so a chat that shows one comes back after a reload — with the
 * character, its book and the greeting still in place.
 */
export function unusedChat(session: Session): boolean {
	return (
		!session.transcript.length &&
		!session.modelContext?.summary &&
		!session.usage.requests &&
		!session.cursor &&
		!session.parentId &&
		!session.taskGraph &&
		!session.goal &&
		!session.runs &&
		!session.inbox?.length &&
		session.title === UNTITLED &&
		!session.quietReplies?.length
	);
}

/** The newest message that mentions `needle`, as a one-line excerpt. */
function matchSnippet(session: Session, needle: string): string | undefined {
	for (let index = session.transcript.length - 1; index >= 0; index -= 1) {
		const content = session.transcript[index].content ?? '';
		const at = content.toLowerCase().indexOf(needle);
		if (at < 0) {
			continue;
		}
		const start = Math.max(0, at - 40);
		const end = Math.min(content.length, at + needle.length + 80);
		const body = content.slice(start, end).replace(/\s+/g, ' ').trim();
		return `${start > 0 ? '…' : ''}${body}${end < content.length ? '…' : ''}`;
	}
	return undefined;
}

interface SearchHit {
	id: string;
	title: string;
	updatedAt: number;
	snippet?: string;
}

function searchHit(session: Session, needle: string): SearchHit | undefined {
	const snippet = matchSnippet(session, needle);
	if (snippet || session.title.toLowerCase().includes(needle)) {
		return { id: session.id, title: session.title, updatedAt: session.updatedAt, snippet };
	}
	return undefined;
}

function emptyUsage(): SessionUsage {
	// `cachedTokens` is deliberately absent: its presence is the "provider reports cache" signal.
	return { inputTokens: 0, outputTokens: 0, requests: 0, cost: 0 };
}

/** A stored token count that is positive and finite, or nothing. */
function storedCount(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Repairs usage loaded from disk; never invents `cachedTokens`, which absence marks as unreported. */
function normalizeUsage(value: unknown): SessionUsage {
	const stored = value && typeof value === 'object' ? (value as Partial<SessionUsage>) : {};
	const count = (number: unknown): number =>
		typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : 0;
	const usage: SessionUsage = {
		inputTokens: count(stored.inputTokens),
		outputTokens: count(stored.outputTokens),
		requests: count(stored.requests),
		cost: count(stored.cost),
	};
	if (typeof stored.cachedTokens === 'number' && Number.isFinite(stored.cachedTokens) && stored.cachedTokens >= 0) {
		usage.cachedTokens = stored.cachedTokens;
	}
	if (typeof stored.cacheWriteTokens === 'number' && Number.isFinite(stored.cacheWriteTokens) && stored.cacheWriteTokens >= 0) {
		usage.cacheWriteTokens = stored.cacheWriteTokens;
	}
	const optional = (number: unknown): number | undefined =>
		typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : undefined;
	const last = stored.last && typeof stored.last === 'object' ? (stored.last as Record<string, unknown>) : undefined;
	if (last && typeof last.at === 'number' && Number.isFinite(last.at) && last.at >= 0) {
		usage.last = {
			input: count(last.input),
			...(optional(last.cached) !== undefined ? { cached: optional(last.cached) } : {}),
			...(optional(last.cacheWrite) !== undefined ? { cacheWrite: optional(last.cacheWrite) } : {}),
			at: last.at,
			...(typeof last.model === 'string' && last.model ? { model: last.model } : {}),
		};
	}
	const summary = stored.summary && typeof stored.summary === 'object' ? (stored.summary as Record<string, unknown>) : undefined;
	if (summary) {
		usage.summary = {
			input: count(summary.input),
			output: count(summary.output),
			requests: count(summary.requests),
			...(optional(summary.cached) !== undefined ? { cached: optional(summary.cached) } : {}),
			...(optional(summary.cacheWrite) !== undefined ? { cacheWrite: optional(summary.cacheWrite) } : {}),
			cost: count(summary.cost),
		};
	}
	return usage;
}

/** Repairs runtime snapshots from disk: one per existing user prompt, bounded in count and length. */
function sanitizeRuntime(value: unknown, transcript: Message[], covers = 0): RuntimeSnapshot[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const indexByAt = new Map<number, number>();
	transcript.forEach((message, index) => {
		if (message.role === 'user' && typeof message.at === 'number') {
			indexByAt.set(message.at, index);
		}
	});
	const snapshots: RuntimeSnapshot[] = [];
	const seen = new Set<number>();
	for (const item of value) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		const { at, text } = item as { at?: unknown; text?: unknown };
		if (typeof at !== 'number' || !Number.isFinite(at) || seen.has(at) || typeof text !== 'string') {
			continue;
		}
		const index = indexByAt.get(at);
		if (index === undefined || index < covers) {
			continue;
		}
		seen.add(at);
		const trimmed = text.trim();
		if (trimmed) {
			snapshots.push({ at, text: trimmed.slice(0, MAX_RUNTIME_TEXT) });
		}
	}
	const kept = trimRuntime(snapshots);
	return kept.length ? kept : undefined;
}

/** Read-only history for clients that do not start a kernel, run upgrades or recover work. */
export function listSessions(dir: string, workspace?: string): Session[] {
	return new SessionStore(dir).list().filter((session) =>
		!session.parentId && !session.subagent && !unusedChat(session) &&
		(workspace === undefined || inWorkspace(session, workspace)));
}

function fileStamp(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
}

interface SessionRevision {
	id: string;
	parentId?: string;
	stamp?: string;
	digest?: string;
	unsupported?: boolean;
}

// A filesystem can report identical nanosecond fields for two edits in one clock tick.
// Verify those bytes once more after the tick, then return to metadata-only cache checks.
function recent(stat: BigIntStats): boolean {
	return BigInt(Date.now()) - stat.ctimeMs < 1000n;
}

function revisionOf(session: Session, stat: BigIntStats, bytes: string): SessionRevision {
	return {
		id: session.id, parentId: session.parentId, stamp: fileStamp(stat),
		digest: recent(stat) ? hash('sha256', bytes, 'base64') : undefined,
	};
}

/** Session JSON is unversioned. Its nested task graphs already carry a schema number. */
function unsupportedFormat(session: Session): boolean {
	return 'schemaVersion' in session || 'schema' in session || 'version' in session ||
		Number(session.taskGraph?.schema) > 2 ||
		(Array.isArray(session.archivedTaskGraphs) && session.archivedTaskGraphs.some((graph) => graph?.schema > 2));
}

export class SessionStore {
	private readonly revisions = new WeakMap<Session, SessionRevision>();

	constructor(
		private readonly dir: string,
		private readonly owner?: SessionOwnership,
		private readonly parent: (id: string) => Session | undefined = (id) => this.get(id),
	) {}

	private checkVersion(session: Session): void {
		if (this.revisions.get(session)?.unsupported || unsupportedFormat(session)) {
			throw new Error(`unsupported session format for ${session.id}`);
		}
	}

	ids(): string[] {
		try {
			return readdirSync(this.dir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw error;
			}
			return [];
		}
	}

	/** A maintenance pass must see every file, even ones a normal listing would skip. */
	list(cache?: ReadonlyMap<string, Session>, strict = false): Session[] {
		const sessions: Session[] = [];
		for (const id of this.ids()) {
			try {
				const session = this.read(id, cache?.get(id));
				if (strict) {
					this.checkVersion(session);
				}
				sessions.push(session);
			} catch (error) {
				if (strict) {
					throw error;
				}
			}
		}
		return sessions.sort((left, right) => right.updatedAt - left.updatedAt);
	}

	private current(revision: SessionRevision): boolean {
		const stat = lstatSync(this.file(revision.id), { bigint: true, throwIfNoEntry: false });
		if (!stat) {
			return revision.stamp === undefined;
		}
		if (!stat.isFile() || revision.stamp !== fileStamp(stat)) {
			return false;
		}
		if (!revision.digest) {
			return true;
		}
		const fd = openSync(this.file(revision.id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (fileStamp(fstatSync(fd, { bigint: true })) !== revision.stamp ||
				hash('sha256', readFileSync(fd), 'base64') !== revision.digest) {
				return false;
			}
			if (!recent(stat)) {
				revision.digest = undefined;
			}
			return true;
		} finally {
			closeSync(fd);
		}
	}

	private read(id: string, cached?: Session): Session {
		const revision = cached && this.revisions.get(cached);
		if (cached && revision?.id === id && revision.stamp && this.current(revision)) {
			return cached;
		}
		// Associate the revision with the open file, even if another process replaces its name
		// between read and stat. A pre-claim snapshot may never overwrite that replacement.
		const fd = openSync(this.file(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd, { bigint: true });
			if (!stat.isFile()) {
				throw new Error(`session ${id} is not a regular file`);
			}
			const bytes = readFileSync(fd, 'utf8');
			const stored = JSON.parse(bytes) as Session;
			if (stored.id !== id) {
				throw new Error(`session id does not match ${id}`);
			}
			const session = this.normalize(stored);
			// Normalization may discard fields it does not know. Keep the format verdict from
			// the original bytes so a read can never turn a newer document into a writable one.
			this.revisions.set(session, { ...revisionOf(session, stat, bytes), unsupported: unsupportedFormat(stored) });
			return session;
		} finally {
			closeSync(fd);
		}
	}

	get(id: string, cached?: Session): Session | undefined {
		try {
			return this.read(id, cached);
		} catch {
			return undefined;
		}
	}

	/** Standalone stores hold a lease for just the operation. A mounted kernel retains it. */
	private owned<T>(action: (owner: SessionOwnership) => T): T {
		if (this.owner) {
			return action(this.owner);
		}
		const owner = new SessionOwnership(this.dir, () => {});
		try {
			return action(owner);
		} finally {
			owner.close();
		}
	}

	private root(session: Session): string {
		const seen = new Set<string>();
		for (;;) {
			const id = safeId(session.id);
			if (seen.has(id)) {
				throw new Error(`cyclic session ancestry at ${id}`);
			}
			seen.add(id);
			this.checkVersion(session);
			const revision = this.revisions.get(session);
			// Creation must go through build/copy. In particular, a detached object from a
			// previous client cannot recreate a document deleted during handover.
			if (!revision || revision.id !== id || (revision.stamp && revision.parentId !== session.parentId) ||
				!this.current(revision)) {
				throw new SessionOwnershipError(`stale session ${id}. Reload it before writing.`);
			}
			if (!session.parentId) {
				if (session.subagent) {
					throw new Error(`missing parent for subagent session ${id}`);
				}
				return id;
			}
			const parent = this.parent(safeId(session.parentId));
			if (!parent) {
				throw new Error(`missing parent ${session.parentId} for session ${id}`);
			}
			session = parent;
		}
	}

	withWriter<T>(session: Session, commit: () => T): T {
		// A future format must fail before even creating synchronization metadata.
		this.checkVersion(session);
		return this.owned((owner) => owner.write(session.id, () => this.root(session), commit));
	}

	claim(session: Session): Session {
		return this.withWriter(session, () => session);
	}

	/** Builds the document for a new chat without writing it — unused chats are never persisted. */
	build(
		policy: SessionPolicy,
		id: string = newSessionId(),
		defaults: { contextForm?: ContextForm; reasoningEffort?: ReasoningEffort; contextWindow?: number; workspace?: string } = {},
	): Session {
		const now = Date.now();
		const session: Session = {
			id: safeId(id),
			title: UNTITLED,
			createdAt: now,
			updatedAt: now,
			policy: { ...policy },
			workspace: defaults.workspace,
			contextForm: defaults.contextForm ?? 'rendered',
			reasoningEffort: defaults.reasoningEffort ?? 'auto',
			contextWindow: defaults.contextWindow ?? 0,
			transcript: [],
			turnIndex: 0,
			cursor: null,
			marks: [],
			created: [],
			createdDirs: [],
			usage: emptyUsage(),
		};
		this.revisions.set(session, { id: session.id });
		return session;
	}

	/** Drops chats that were created but never used, so they never show up in the history. */
	prune(): number {
		return this.owned((owner) => owner.maintain(() => {
			const all = this.list(undefined, true);
			const parents = new Set(all.map((session) => session.parentId));
			const unused = all.filter((session) => unusedChat(session) && !parents.has(session.id));
			for (const session of unused) {
				unlinkSync(this.file(session.id));
			}
			return unused.length;
		})) ?? 0;
	}

	/**
	 * Rewrites the legacy `(fork)` titles into the numbered scheme (`Title (fork 1)`, `(fork 2)`, …)
	 * in creation order, so forks made by earlier versions stop stacking “(fork)” onto “(fork)”.
	 */
	tidyForkTitles(): number {
		return this.owned((owner) => owner.maintain(() => this.renumberForks(this.list(undefined, true)))) ?? 0;
	}

	private renumberForks(sessions: Session[]): number {
		const used = new Set(sessions.map((session) => session.title));
		let renamed = 0;
		for (const session of [...sessions].sort((left, right) => left.createdAt - right.createdAt)) {
			if (!/\(fork\)/i.test(session.title)) {
				continue;
			}
			const base = forkBase(session.title);
			let number = 1;
			while (used.has(`${base} (fork ${number})`)) {
				number += 1;
			}
			used.delete(session.title);
			session.title = `${base} (fork ${number})`;
			used.add(session.title);
			this.writeFile(session);
			renamed += 1;
		}
		return renamed;
	}

	/** Fork a session: same conversation, fresh identity, no restore points. */
	copy(source: Session, id: string = newSessionId(), title?: string, prepare?: (copy: Session) => void): Session {
		this.checkVersion(source);
		const clean = safeId(id);
		if (this.get(clean)) {
			throw new Error(`session ${clean} already exists`);
		}
		const now = Date.now();
		const session: Session = {
			...structuredClone(source),
			id: clean,
			title: title ?? `${source.title} (fork)`,
			createdAt: now,
			updatedAt: now,
			cursor: null,
			marks: [],
			// A fork is a new chat: the files its parent created are not its own to delete unreviewed.
			created: [],
			createdDirs: [],
			createdRoot: undefined,
			// A fork is a new chat: accepted tasks and goals belong to the conversation it copied, not to it.
			taskGraph: undefined,
			goal: undefined,
			effortBeforePersistent: undefined,
			persistentStartedAt: undefined,
			archivedTaskGraphs: undefined,
			runs: undefined,
			inbox: undefined,
			orchestration: undefined,
			// A fork is a new chat: the source chat's quiet history is not its own.
			quietReplies: undefined,
			usage: emptyUsage(),
		};
		this.revisions.set(session, { id: session.id });
		prepare?.(session);
		this.save(session);
		return session;
	}

	save(session: Session): void {
		this.withWriter(session, () => this.writeFile(session));
	}

	private writeFile(session: Session): void {
		session.updatedAt = Date.now();
		const file = this.file(session.id);
		const temp = `${file}.${randomUUID()}.tmp`;
		// Only suspended runs carry sets (writes and tool names). Avoid a JS callback for
		// every property of every message on the ordinary, cursor-free save path.
		const bytes = session.cursor
			? JSON.stringify(session, (_key, value) => value instanceof Set ? [...value] : value)
			: JSON.stringify(session);
		try {
			writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
			// Never unlink the last good document on a transient rename failure.
			renameSync(temp, file);
		} catch (error) {
			try {
				unlinkSync(temp);
			} catch {
				// Report the original failure.
			}
			throw error;
		}
		this.revisions.set(session, revisionOf(session, lstatSync(file, { bigint: true }), bytes));
	}

	/** Resolve descendants from the durable store under the same fence as the removal. */
	removeTree(session: Session): string[] {
		return this.withWriter(session, () => {
			const children = new Map<string, Session[]>();
			for (const child of this.list()) {
				if (child.parentId) {
					const siblings = children.get(child.parentId) ?? [];
					siblings.push(child);
					children.set(child.parentId, siblings);
				}
			}
			const ids = new Set([session.id]);
			for (const id of ids) {
				for (const child of children.get(id) ?? []) {
					this.checkVersion(child);
					ids.add(child.id);
				}
			}
			const removed = [...ids].reverse();
			for (const id of removed) {
				if (this.stamp(id) !== undefined) {
					unlinkSync(this.file(id));
				}
			}
			return removed;
		});
	}

	private file(id: string): string {
		return join(this.dir, `${safeId(id)}.json`);
	}

	/** A cheap identity for a stored document; a changed file must bypass a warm cache. */
	stamp(id: string): string | undefined {
		const stat = lstatSync(this.file(id), { bigint: true, throwIfNoEntry: false });
		return stat && fileStamp(stat);
	}

	/** Use the identity of the document we actually read, even if another window replaces it. */
	loadedStamp(session: Session): string | undefined {
		return this.revisions.get(session)?.stamp;
	}

	directoryStamp(forDisplay = false): string | undefined {
		const stat = statSync(this.dir, { bigint: true, throwIfNoEntry: false });
		if (!stat || !recent(stat)) {
			return stat && fileStamp(stat);
		}
		// Reuse a menu during a burst of paints, then reconcile again after the clock
		// tick. Full document lists and writer checks keep the stricter behavior.
		return forDisplay ? `recent:${fileStamp(stat)}` : undefined;
	}

	private normalize(session: Session): Session {
		// A summary message at the head belongs to the old destructive model; the canonical transcript
		// never holds one. Keep the text as model context, then remove the message.
		const stored = Array.isArray(session.transcript) ? session.transcript.filter((message) => message && typeof message === 'object') : [];
		const legacyHead = stored.find((message) => message?.summarized === true);
		const transcript = sanitizeMessages(stored).filter((message) => message?.summarized !== true);
		const legacy = (session as Session & { summary?: { text?: unknown; at?: unknown } }).summary;
		const modelContext = normalizeModelContext(session.modelContext, transcript) ?? legacyModelContext(legacy, legacyHead);
		const runtime = sanitizeRuntime(session.runtime, transcript, modelContext?.covers ?? 0);
		// Fields stored by a feature that no longer exists; drop them on load instead of carrying them
		// into the next save.
		const {
			summary: _legacy,
			workflow: _workflow,
			character: _character,
			persona: _persona,
			lorebooks: _lorebooks,
			preset: _preset,
			authorNote: _authorNote,
			greetingIndex: _greetingIndex,
			tavernEffects: _tavernEffects,
			tavernActivated: _tavernActivated,
			tavernOverflow: _tavernOverflow,
			// The single-card build's field: migrated into `quietReplies` below.
			quietReply: _legacyQuiet,
			...rest
		} = session as Session & {
			summary?: unknown;
			workflow?: unknown;
			character?: unknown;
			persona?: unknown;
			lorebooks?: unknown;
			preset?: unknown;
			authorNote?: unknown;
			greetingIndex?: unknown;
			tavernEffects?: unknown;
			tavernActivated?: unknown;
			tavernOverflow?: unknown;
			quietReply?: unknown;
		};
		// A delegated session fails closed on a missing or damaged capability/tool snapshot: falling
		// back to the mode's full set would silently widen a child.
		const delegated = Boolean(session.subagent || session.parentId);
		const capabilities =
			session.policy?.capabilities === undefined
				? delegated
					? []
					: undefined
				: (asCapabilities(session.policy.capabilities) ?? []);
		return {
			...rest,
			title: session.title || UNTITLED,
			// A session on disk is untrusted input like any other: a stale or hand-edited policy that
			// names a mode, approval or sandbox the gates do not know falls back to the safe value.
			policy: {
				...session.policy,
				workMode: asStoredWorkMode(session.policy?.workMode),
				capabilities,
				// A delegated session cannot fall back to the live settings for rules: that could grant
				// an allow it never held. Empty rules are the fail-closed snapshot.
				rules: delegated ? (asRuleSet(session.policy?.rules) ?? { allow: [], ask: [], deny: [] }) : asRuleSet(session.policy?.rules),
				tools: delegated ? (toolNames(session.policy?.tools) ?? []) : toolNames(session.policy?.tools),
				network: session.policy?.network === true,
				approval: asApproval(session.policy?.approval),
				// A delegated session can never ask a surface, whatever the file says; its dangerous
				// commands stay `ask` and are therefore denied by the fixed `never` response below.
				dangerousCommands: delegated ? 'ask' : asDangerPolicy(session.policy?.dangerousCommands),
				approvalResponse: delegated ? 'never' : asApprovalResponse(session.policy?.approvalResponse),
				sandboxMode: asSandboxMode(session.policy?.sandboxMode, delegated ? 'workspace-read' : DEFAULT_SANDBOX_MODE),
			},
			policyRevision: typeof session.policyRevision === 'string' ? session.policyRevision : undefined,
			// Only a string is a workspace; a hand-edited value falls back to the directory the chat ran
			// in, which is what the history uses for sessions written before the field existed.
			workspace: typeof session.workspace === 'string' ? session.workspace : undefined,
			// A session file is untrusted input: only the chat-scoped keys survive, and the Settings
			// service validates their values again when it builds the effective Config.
			settings: sanitizeSessionSettings(session.settings),
			// Levels come from a menu in one build and from a JSON file the next: an unknown value must
			// not travel to an endpoint. A session without one keeps inheriting the setting.
			reasoningEffort: session.reasoningEffort === undefined ? undefined : asReasoningEffort(session.reasoningEffort),
			effortBeforePersistent:
				session.effortBeforePersistent === undefined ? undefined : asReasoningEffort(session.effortBeforePersistent),
			persistentStartedAt: storedCount(session.persistentStartedAt),
			// Attachment references are checked too: a hand-edited id must never become a path, and a
			// media type is derived from the id rather than trusted.
			transcript,
			todoResetAt:
				typeof session.todoResetAt === 'number' &&
				Number.isInteger(session.todoResetAt) &&
				session.todoResetAt >= 0 &&
				session.todoResetAt <= transcript.length
					? session.todoResetAt
					: undefined,
			modelContext,
			...(runtime ? { runtime } : {}),
			notes: sanitizeNotes(session.notes, transcript.length),
			turnIndex: session.turnIndex ?? 0,
			cursor: sanitizeCursor(session.cursor ?? null),
			// Marks from the shadow-snapshot era have no journal to restore to, so they are dropped.
			marks: (session.marks ?? []).filter((mark) => typeof mark.entryCount === 'number'),
			created: uniqueCreated(
				(Array.isArray(session.created) ? session.created : [])
					.map(createdPath)
					.filter((path): path is string => path !== undefined),
			).slice(-MAX_CREATED_PATHS),
			createdDirs: uniqueCreated(
				(Array.isArray(session.createdDirs) ? session.createdDirs : [])
					.map(createdPath)
					.filter((path): path is string => path !== undefined),
			).slice(-MAX_CREATED_PATHS),
			createdRoot: typeof session.createdRoot === 'string' ? session.createdRoot : undefined,
			parentId: typeof session.parentId === 'string' ? session.parentId : undefined,
			subagent: typeof session.subagent === 'string' ? session.subagent : undefined,
			subagentDone: session.subagentDone === true,
			subagents: sanitizeSubagentLinks(session.subagents),
			taskGraph: delegated ? undefined : sanitizeTaskGraph(session.taskGraph),
			goal: delegated ? undefined : sanitizeThreadGoal(session.goal),
			archivedTaskGraphs: delegated ? undefined : sanitizeArchivedTaskGraphs(session.archivedTaskGraphs),
			usage: normalizeUsage(session.usage),
			// A session file is untrusted input, and these feed the compaction trigger: a bad value
			// must read as "no sample" rather than as an enormous prompt.
			lastInputTokens: storedCount(session.lastInputTokens),
			lastEstimateTokens: storedCount(session.lastEstimateTokens),
			lastInputModel: typeof session.lastInputModel === 'string' && session.lastInputModel ? session.lastInputModel : undefined,
			// The breakdown travels with the measurement it explains; a hand-edited row is dropped, not repaired.
			lastContext: sanitizeContextSnapshot(session.lastContext),
			instructions: session.instructions ?? [],
			// The `...rest` above carried any raw value; this is the only quiet field the panel may draw.
			quietReplies: sanitizeQuietReplies(session.quietReplies, transcript.length, _legacyQuiet),
		};
	}
}

/** Archived graphs are untrusted like the active one; malformed entries are dropped, newest kept. */
function sanitizeArchivedTaskGraphs(value: unknown): TaskGraph[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const graphs = value
		.map((entry) => sanitizeTaskGraph(entry))
		.filter((graph): graph is TaskGraph => graph !== undefined)
		.slice(-5);
	return graphs.length ? graphs : undefined;
}

/** A stored message list with its attachments validated; a hand-edited file is untrusted input. */
function sanitizeMessages(messages: unknown): Message[] {
	if (!Array.isArray(messages)) {
		return [];
	}
	return messages.map((value) => {
		if (!value || typeof value !== 'object') {
			return value as Message;
		}
		const message = value as Message & { greeting?: unknown; referenceSpans?: unknown };
		const attachments = asAttachments((value as { attachments?: unknown }).attachments);
		// Pills are checked against the text they point into and the picks the message carries. This is
		// a load, not an ingest: a formatter change must not invalidate a prompt written by an older
		// build, so only the shape is read here.
		const requests: ReferenceRequest[] = [];
		for (const part of attachments ?? []) {
			if (part.source?.request) {
				requests.push(part.source.request);
			}
		}
		const referenceSpans = asReferenceSpans(
			message.referenceSpans,
			typeof message.content === 'string' ? message.content : '',
			requests,
			'load',
		);
		const { greeting: _greeting, referenceSpans: _spans, notice: _notice, ...clean } = message;
		const notice = sanitizePromptNotice(_notice);
		return {
			...clean,
			attachments,
			...(referenceSpans.length ? { referenceSpans } : {}),
			...(notice ? { notice } : {}),
		};
	});
}

/** The status words a notice card colours; anything else is not a status this build knows. */
const NOTICE_KINDS: ReadonlySet<string> = new Set(['accepted', 'rejected', 'paused', 'blocked', 'cancelled', 'interrupted', 'running']);
const MAX_NOTICE_ITEMS = 50;
const MAX_NOTICE_COUNTS = 12;

/** One bounded string out of a stored notice, or `undefined` when it is not a usable one. */
function noticeText(value: unknown, limit: number): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const text = value.trim().slice(0, limit);
	return text ? text : undefined;
}

/**
 * A notice card read back from disk. A session file is untrusted input: the card reaches the guest
 * as DOM, so every field is bounded, every status word is one the chat can colour, and a card with
 * nothing usable left is dropped rather than drawn empty.
 */
function sanitizePromptNotice(value: unknown): PromptNotice | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const raw = value as { title?: unknown; counts?: unknown; items?: unknown; more?: unknown };
	const items: PromptNoticeItem[] = [];
	for (const entry of Array.isArray(raw.items) ? raw.items.slice(0, MAX_NOTICE_ITEMS) : []) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const item = entry as Record<string, unknown>;
		const id = noticeText(item.id, 200);
		const kind = noticeText(item.kind, 40);
		if (!id || !kind || !NOTICE_KINDS.has(kind)) {
			continue;
		}
		const detail = noticeText(item.detail, 2_000);
		items.push({
			id,
			role: noticeText(item.role, 100) ?? 'agent',
			title: noticeText(item.title, 500) ?? id,
			kind,
			...(detail ? { detail } : {}),
			...(item.resumable === true ? { resumable: true } : {}),
		});
	}
	if (!items.length) {
		return undefined;
	}
	const counts: Record<string, number> = {};
	const stored = raw.counts && typeof raw.counts === 'object' ? Object.entries(raw.counts as Record<string, unknown>) : [];
	for (const [kind, total] of stored.slice(0, MAX_NOTICE_COUNTS)) {
		const count = typeof total === 'number' && Number.isFinite(total) ? Math.floor(total) : 0;
		if (NOTICE_KINDS.has(kind) && count > 0) {
			counts[kind] = Math.min(count, 10_000);
		}
	}
	const more = typeof raw.more === 'number' && Number.isFinite(raw.more) ? Math.max(0, Math.floor(raw.more)) : 0;
	return {
		title: noticeText(raw.title, 200) ?? 'Task update',
		counts,
		items,
		...(more > 0 ? { more } : {}),
	};
}

/** A quiet card read back from disk: only the two step kinds the card draws, every string bounded. */
function sanitizeQuietReply(value: unknown, transcriptLength: number, fallbackId?: string): QuietReply | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const raw = value as { id?: unknown; text?: unknown; at?: unknown; anchor?: unknown; steps?: unknown };
	const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_QUIET_TEXT) : '';
	const steps = sanitizeQuietSteps(raw.steps);
	if (!text && !steps) {
		return undefined;
	}
	const id = typeof raw.id === 'string' && raw.id && raw.id.length <= 200 ? raw.id : fallbackId;
	if (!id) {
		return undefined;
	}
	// A card with no stored anchor (the single-card build, or a file written before anchors) sits at
	// the end — where that build drew it. One naming a position past the transcript is clamped to the
	// end, so a transcript cut by an edit never leaves a card with nowhere to go.
	const anchor =
		typeof raw.anchor === 'number' && Number.isInteger(raw.anchor) && raw.anchor >= 0
			? Math.min(raw.anchor, transcriptLength)
			: transcriptLength;
	return {
		id,
		anchor,
		text,
		at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : undefined,
		steps,
	};
}

/** The cards of one chat, oldest first; a legacy single card becomes a history of one. */
function sanitizeQuietReplies(value: unknown, transcriptLength: number, legacy?: unknown): QuietReply[] | undefined {
	const replies: QuietReply[] = [];
	for (const entry of Array.isArray(value) ? value : []) {
		const reply = sanitizeQuietReply(entry, transcriptLength);
		if (reply) {
			replies.push(reply);
		}
	}
	// Sessions written by the single-card build: migrate the one card into the history with a
	// deterministic id, so dismissing it stays stable across reloads.
	if (!replies.length && legacy) {
		const at = (legacy as { at?: unknown }).at;
		const reply = sanitizeQuietReply(legacy, transcriptLength, `legacy-${typeof at === 'number' && Number.isFinite(at) ? at : 0}`);
		if (reply) {
			replies.push(reply);
		}
	}
	return replies.length ? replies : undefined;
}

/** Image metadata only; the bytes stay in the content-addressed attachment store. */
function sanitizeQuietImages(value: unknown): ImagePart[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const images: ImagePart[] = [];
	for (const entry of value.slice(0, MAX_QUIET_STEP_IMAGES)) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const raw = entry as Partial<ImagePart>;
		const id = typeof raw.id === 'string' ? raw.id : '';
		const mime = mimeFromAttachmentId(id);
		if (!mime || !mime.startsWith('image/')) {
			continue;
		}
		const image: ImagePart = { id, mime: mime as ImageMime };
		if (typeof raw.name === 'string' && raw.name.trim()) {
			image.name = raw.name.trim().slice(0, 120);
		}
		if (typeof raw.width === 'number' && Number.isInteger(raw.width) && raw.width > 0) {
			image.width = raw.width;
		}
		if (typeof raw.height === 'number' && Number.isInteger(raw.height) && raw.height > 0) {
			image.height = raw.height;
		}
		images.push(image);
	}
	return images.length ? images : undefined;
}

function sanitizeQuietSteps(value: unknown): Step[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const steps: Step[] = [];
	for (const entry of value.slice(0, MAX_QUIET_STEPS)) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const raw = entry as Partial<Step> & { kind?: unknown };
		const kind = raw.kind === 'thought' || raw.kind === 'tool' ? raw.kind : undefined;
		// `text` steps duplicate the card body; `note` is not a process step.
		if (!kind) {
			continue;
		}
		if (kind === 'thought' && (typeof raw.text !== 'string' || !raw.text.trim())) {
			continue;
		}
		if (kind === 'tool' && (typeof raw.name !== 'string' || !raw.name)) {
			continue;
		}
		const step: Step = { kind };
		if (typeof raw.text === 'string') {
			step.text = raw.text.slice(0, MAX_QUIET_STEP_TEXT);
		}
		if (typeof raw.id === 'string') {
			step.id = raw.id.slice(0, 200);
		}
		if (typeof raw.name === 'string') {
			step.name = raw.name.slice(0, 200);
		}
		if (typeof raw.args === 'string') {
			step.args = raw.args.slice(0, MAX_QUIET_STEP_ARGS);
		}
		if (typeof raw.result === 'string') {
			step.result = raw.result.slice(0, MAX_QUIET_STEP_RESULT);
		}
		// Only metadata: `dataUrl` is never written, and the bytes stay content-addressed.
		const images = sanitizeQuietImages(raw.images);
		if (images) {
			step.images = images;
		}
		if (raw.status === 'running' || raw.status === 'ok' || raw.status === 'error') {
			step.status = raw.status;
		}
		if (typeof raw.ms === 'number' && Number.isFinite(raw.ms) && raw.ms >= 0) {
			step.ms = raw.ms;
		}
		if (typeof raw.at === 'number' && Number.isFinite(raw.at)) {
			step.at = raw.at;
		}
		steps.push(step);
	}
	return steps.length ? steps : undefined;
}

/** Stored fold markers are untrusted like every other field; anchors must be real positions. */
function sanitizeNotes(value: unknown, transcriptLength: number): TurnNote[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const count = (input: unknown): input is number => typeof input === 'number' && Number.isFinite(input) && input >= 0;
	const notes: TurnNote[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const record = entry as Record<string, unknown>;
		const { anchor, at, version, folded, covers, before, after, window, summary } = record;
		if (typeof anchor !== 'number' || !Number.isInteger(anchor) || anchor < 1 || anchor > transcriptLength) {
			continue;
		}
		if (typeof at !== 'number' || !Number.isFinite(at)) {
			continue;
		}
		if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
			continue;
		}
		if (typeof folded !== 'number' || !Number.isInteger(folded) || folded < 0) {
			continue;
		}
		if (typeof covers !== 'number' || !Number.isInteger(covers) || covers < 0 || covers > anchor) {
			continue;
		}
		if (!count(before) || !count(after) || !count(window)) {
			continue;
		}
		if (typeof summary !== 'string' || !summary.trim()) {
			continue;
		}
		notes.push({
			anchor,
			at,
			version,
			folded,
			covers,
			before,
			after,
			window,
			summary: summary.trim().slice(0, MAX_NOTE_SUMMARY),
		});
	}
	return notes.length ? notes.slice(-MAX_TURN_NOTES) : undefined;
}

/** Drops markers whose position a transcript cut removed; a marker at the new end stays. */
function trimNotes(session: Session, length: number): void {
	const kept = (session.notes ?? []).filter((note) => note.anchor <= length);
	session.notes = kept.length ? kept : undefined;
}

/** A stored model context is untrusted too: coverage must be a real turn boundary. */
function normalizeModelContext(value: unknown, transcript: readonly Message[]): ModelContext | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
	const covers = record.covers;
	const version = record.version;
	const at = record.at;
	if (!summary || !Number.isInteger(covers) || (covers as number) < 0 || (covers as number) > transcript.length) {
		return undefined;
	}
	if (!Number.isInteger(version) || (version as number) < 1 || typeof at !== 'number') {
		return undefined;
	}
	const count = covers as number;
	if (count > 0 && count < transcript.length && transcript[count]?.role !== 'user') {
		return undefined;
	}
	const context: ModelContext = { summary, covers: count, version: version as number, at };
	if (typeof record.model === 'string' && record.model.trim()) {
		context.model = record.model.trim().slice(0, 200);
	}
	if (typeof record.hash === 'string' && /^[a-f0-9]{16,64}$/.test(record.hash)) {
		context.hash = record.hash;
	}
	return context;
}

/** The old `summary` field and its head message, kept as context with no recoverable originals. */
function legacyModelContext(
	legacy: { text?: unknown; at?: unknown } | undefined,
	head: Message | undefined,
): ModelContext | undefined {
	const fromField = typeof legacy?.text === 'string' ? legacy.text.trim() : '';
	const fromHead = head?.summarized
		? head.content.replace(/^Conversation summary \(compacted\):\s*/i, '').trim()
		: '';
	const summary = fromField || fromHead;
	if (!summary) {
		return undefined;
	}
	const at = typeof legacy?.at === 'number' ? legacy.at : typeof head?.at === 'number' ? head.at : Date.now();
	return { summary, covers: 0, version: 1, at };
}

/** A suspended turn's graph state may carry messages; those attachments are session input too. */
function sanitizeCursor(cursor: Cursor | null): Cursor | null {
	if (!cursor || !cursor.state || typeof cursor.state !== 'object') {
		return cursor;
	}
	const state = cursor.state as Record<string, unknown>;
	const next = { ...state };
	if (Array.isArray(state.messages)) {
		next.messages = sanitizeMessages(state.messages);
	}
	if (Array.isArray(state.transcript)) {
		next.transcript = sanitizeMessages(state.transcript);
	}
	if (Array.isArray(state.trailer)) {
		next.trailer = sanitizeMessages(state.trailer);
	}
	if (Array.isArray(state.runtime)) {
		next.runtime = sanitizeRuntime(
			state.runtime,
			Array.isArray(state.transcript) ? sanitizeMessages(state.transcript) : [],
		);
	}
	// `Set` is not JSON: a cursor written by the turn pipeline carries `{}` here, and a resumed
	// turn would crash on `writes.add`. Revive it from its array.
	if (state.writes !== undefined) {
		next.writes = new Set(Array.isArray(state.writes) ? state.writes.filter((path): path is string => typeof path === 'string') : []);
	}
	if (state.allowedTools !== undefined) {
		next.allowedTools = new Set(Array.isArray(state.allowedTools) ? state.allowedTools.filter((name): name is string => typeof name === 'string') : []);
	}
	// A suspended swipe/regenerate keeps the markers it must restore with the transcript it replaced.
	if (Array.isArray(state.restoreNotes)) {
		next.restoreNotes = sanitizeNotes(state.restoreNotes, Array.isArray(state.restore) ? state.restore.length : 0);
	}
	// A budget is a class with methods; the cursor stores its plain JSON, so revive it.
	if (state.budget !== undefined) {
		next.budget = RunBudget.from(state.budget) ?? state.budget;
	}
	// A cursor written while workflows existed may carry their state; it is dead weight now.
	delete next.workflow;
	delete next.basePolicy;
	// A tool authorization is a live capability, not durable state: its in-process registry cannot
	// survive a cursor round-trip, and the resumed gate must issue a fresh one.
	delete next.authorization;
	return { ...cursor, state: next };
}

declare module 'cordis' {
	interface Context {
		sessions: Sessions;
	}
}

/**
 * The session service owns the store and the active pointer, and announces changes as
 * `sessions/changed` events so every surface refreshes without being wired together.
 */
export class Sessions extends Service {
	static inject = ['host', 'settings', 'log', 'broker'];

	private readonly store: SessionStore;
	private readonly owner: SessionOwnership;
	private readonly index?: SessionHistory;
	private _activeId: string | null = null;
	/** A draft belongs to the client that created it, and stays private until first use. */
	private readonly drafts = new Map<string, Session>();
	private readonly removed = new Set<string>();
	private readonly loaded = new Map<string, Session>();
	private historyCache?: Session[];
	private historyStamp?: string;
	/** Sessions whose model context hash this process already checked against the covered prefix. */
	private readonly verified = new WeakSet<Session>();
	/** Mid-turn writes waiting for the coalesce window; a later `save` or `flush` lands them. */
	private readonly pending = new Map<string, Session>();
	private saveTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(ctx: Context) {
		super(ctx, 'sessions');
		const dir = ctx.host.storage.sessions;
		this.owner = new SessionOwnership(dir, (error) => this.report(error));
		this.store = new SessionStore(dir, this.owner, (id) => this.get(id));
		if (ctx.host.sessionHistoryFile) {
			this.index = new SessionHistory(ctx.host.sessionHistoryFile, this.store, unusedChat);
		}
		ctx.effect(() => () => {
			try {
				this.flush();
			} catch (error) {
				this.report(error);
			} finally {
				this.index?.close();
				this.owner.close();
			}
		});
	}

	private report(error: unknown): void {
		this.ctx.get('log')?.message(`session storage: ${error instanceof Error ? error.message : String(error)}`);
	}

	changed(id?: string): void {
		this.ctx.emit('sessions/changed', id);
	}

	/** A root chat on a host with no OS sandbox runs as No sandbox, whatever the file still says. */
	private honorHostSandbox(session: Session, sandboxAvailable?: boolean): void {
		if (this.ctx.host.access) {
			session.policy = constrainPolicy(this.ctx.host, session.policy);
			return;
		}
		if (session.parentId || session.subagent) {
			return;
		}
		if (!(sandboxAvailable ?? (this.ctx.host.sandboxKind() !== 'none'))) {
			session.policy.sandboxMode = 'no-sandbox';
		}
	}

	private remember(session: Session): void {
		this.honorHostSandbox(session);
		this.loaded.set(session.id, session);
		this.index?.remember(session);
		this.historyCache = undefined;
	}

	/** Share a single, cooperative first scan between activation, the chat and the sidebar. */
	prepareHistory(): Promise<void> | undefined {
		return this.index?.prepare();
	}

	/** Settings needs history only to choose an initial chat, never after the user selected one. */
	prepareActive(): Promise<void> | undefined {
		return this._activeId ? undefined : this.prepareHistory();
	}

	/** Listing a title never needs to keep the rest of the conversation in memory. */
	history(): readonly HistoryRow[] {
		return this.index?.list() ?? this.list().map(historyRow);
	}

	/** Atomic replacements by another process invalidate the directory stamp. */
	list(): Session[] {
		const stamp = this.store.directoryStamp();
		if (!this.historyCache || !stamp || this.historyStamp !== stamp) {
			const all = this.store.list(this.loaded);
			this.loaded.clear();
			const sandboxAvailable = all.length > 0 && !this.ctx.host.access && this.ctx.host.sandboxKind() !== 'none';
			for (const session of all) {
				this.honorHostSandbox(session, sandboxAvailable);
				this.loaded.set(session.id, session);
			}
			this.historyStamp = stamp;
			this.historyCache = all.filter((session) => !session.parentId && !session.subagent && !unusedChat(session));
		}
		return this.historyCache.slice();
	}

	get(id: string): Session | undefined {
		const draft = this.drafts.get(id);
		if (draft) {
			this.honorHostSandbox(draft);
			return draft;
		}
		const cached = this.loaded.get(id);
		const session = this.store.get(id, cached);
		if (cached !== session) {
			this.historyCache = undefined;
			if (session) {
				this.index?.remember(session);
				this.loaded.set(id, session);
			} else {
				this.loaded.delete(id);
			}
		}
		if (session) {
			this.honorHostSandbox(session);
		}
		return session;
	}

	require(id: string): Session {
		const session = this.get(id);
		if (!session) {
			throw new Error(`unknown session ${id}`);
		}
		return session;
	}

	/** Acquire before a turn or any other effect. Read-only callers use require() instead. */
	claim(id: string): Session {
		return this.store.claim(this.require(id));
	}

	/** Checkpoint journals can be created before a first session document exists. */
	withWriter<T>(id: string, commit: () => T): T {
		const session = this.get(id);
		if (session) {
			return this.store.withWriter(session, commit);
		}
		return this.owner.write(safeId(id), () => {
			if (this.removed.has(id) || this.store.stamp(id) !== undefined) {
				throw new Error(`unknown session ${id}`);
			}
			return id;
		}, commit);
	}

	assertWritable(id: string): void {
		this.withWriter(id, () => {});
	}

	/** Run a synchronous store-wide cleanup only when no other client holds a lease. */
	maintain<T>(action: () => T): T | undefined {
		return this.owner.maintain(action);
	}

	private writeIfUsed(session: Session, write: () => void): boolean {
		if (this.removed.has(session.id)) {
			throw new SessionOwnershipError(`session ${session.id} was deleted`);
		}
		if (this.drafts.get(session.id) === session && unusedChat(session)) {
			return false;
		}
		try {
			write();
			return true;
		} catch (error) {
			// A temporary I/O failure can be retried by a later flush. A fenced snapshot cannot.
			if (error instanceof SessionOwnershipError && this.pending.get(session.id) === session) {
				this.pending.delete(session.id);
			}
			// A rejected edit must not remain visible as the current persisted document.
			if (this.loaded.get(session.id) === session) {
				this.loaded.delete(session.id);
				this.historyCache = undefined;
			}
			throw error;
		}
	}

	/** Persists a chat once it has been used. */
	save(session: Session): void {
		if (this.writeIfUsed(session, () => this.store.save(session))) {
			this.verified.delete(session);
			this.remember(session);
			this.drafts.delete(session.id);
		}
		this.pending.delete(session.id);
		if (!this.pending.size) {
			clearTimeout(this.saveTimer);
			this.saveTimer = undefined;
		}
	}

	/**
	 * Coalesces mid-turn transcript writes. Approval, turn end and dispose still call `save`/`flush`,
	 * so a crash loses at most one short window of in-flight steps.
	 */
	saveSoon(session: Session): void {
		if (!this.writeIfUsed(session, () => this.store.claim(session))) {
			return;
		}
		this.pending.set(session.id, session);
		if (this.saveTimer) {
			return;
		}
		this.saveTimer = setTimeout(() => {
			this.saveTimer = undefined;
			try {
				this.flush();
			} catch (error) {
				this.report(error);
			}
		}, 250);
		this.saveTimer.unref?.();
	}

	/** Writes every coalesced session immediately. */
	flush(): void {
		clearTimeout(this.saveTimer);
		this.saveTimer = undefined;
		const pending = [...this.pending.values()];
		let failure: unknown;
		for (const session of pending) {
			try {
				this.save(session);
			} catch (error) {
				failure ??= error;
			}
		}
		if (failure) {
			throw failure;
		}
	}

	/**
	 * Writes one chat's Session scope. The policy mirror keeps every surface that reads
	 * `session.policy` (history, plan paths, mentions) in step before the next turn; the next turn
	 * rebuilds it from the same effective Config anyway.
	 */
	updateSettings(session: Session, patch: Record<string, unknown>): void {
		this.store.claim(session);
		this.ctx.settings.updateForSession(session, patch);
		if (!session.parentId && !session.subagent) {
			session.policy = policyFromConfig(this.ctx.settings.get(session));
		}
		this.save(session);
		this.changed(session.id);
	}

	/** Clears every Session override so the chat inherits User/Workspace again. */
	resetSettings(session: Session): void {
		this.store.claim(session);
		delete session.settings;
		delete session.contextForm;
		delete session.reasoningEffort;
		delete session.effortBeforePersistent;
		delete session.persistentStartedAt;
		delete session.contextWindow;
		if (!session.parentId && !session.subagent) {
			session.policy = policyFromConfig(this.ctx.settings.get(session));
		}
		this.save(session);
		this.changed(session.id);
		this.ctx.emit('settings/changed');
	}

	/**
	 * Appends a quiet card at the chat's current end. The service owns both its id and its anchor:
	 * the transcript length quiet never moved, which is the card's place in the chat. Sanitised here,
	 * so an oversized trace from a caller cannot grow the session file; `transcript` is never touched.
	 */
	addQuietReply(id: string, reply: Omit<QuietReply, 'id' | 'anchor'> & { id?: string }): QuietReply | undefined {
		const session = this.get(id);
		if (!session) {
			return undefined;
		}
		const clean = sanitizeQuietReply(reply, session.transcript.length, randomUUID());
		if (!clean) {
			return undefined;
		}
		this.store.claim(session);
		session.quietReplies = [...(session.quietReplies ?? []), clean];
		this.save(session);
		this.changed(id);
		return clean;
	}

	/** Deletes one card by its stable id; returns whether the chat had it. */
	dismissQuietReply(id: string, replyId: string): boolean {
		const session = this.get(id);
		const replies = session?.quietReplies;
		if (!session || !replies?.length || !replyId) {
			return false;
		}
		const next = replies.filter((reply) => reply.id !== replyId);
		if (next.length === replies.length) {
			return false;
		}
		this.store.claim(session);
		if (next.length) {
			session.quietReplies = next;
		} else {
			delete session.quietReplies;
		}
		this.save(session);
		this.changed(id);
		return true;
	}

	/**
	 * Chats whose title or transcript mentions `query`, most recently updated first. `where` filters
	 * before the limit, so a scoped search still fills its page from the scope it names.
	 */
	search(
		query: string,
		limit = 40,
		where?: (session: Session) => boolean,
	): SearchHit[] {
		const needle = query.trim().toLowerCase();
		if (!needle) {
			return [];
		}
		const hits: SearchHit[] = [];
		for (const session of this.list()) {
			if (where && !where(session)) {
				continue;
			}
			const hit = searchHit(session, needle);
			if (!hit) {
				continue;
			}
			hits.push(hit);
			if (hits.length >= limit) {
				break;
			}
		}
		return hits;
	}

	/** A webview search is cancellable between documents. Never load children, other
	 * workspaces or an entire library into the active-document cache to search a page. */
	async searchHistory(query: string, workspace: string | undefined, signal: AbortSignal, limit = 40): Promise<SearchHit[]> {
		const needle = query.trim().toLowerCase();
		if (!needle || signal.aborted) {
			return [];
		}
		await this.prepareHistory();
		if (signal.aborted) {
			return [];
		}
		const hits: SearchHit[] = [];
		let start = performance.now();
		for (const row of this.history()) {
			if (performance.now() - start >= 6) {
				await yieldToHost();
				start = performance.now();
			}
			if (signal.aborted) {
				return [];
			}
			if (workspace !== undefined && !inWorkspace(row, workspace)) {
				continue;
			}
			const session = this.store.get(row.id, this.loaded.get(row.id));
			if (!session || session.parentId || session.subagent || unusedChat(session) ||
				(workspace !== undefined && !inWorkspace(session, workspace))) {
				continue;
			}
			const hit = searchHit(session, needle);
			if (hit) {
				hits.push(hit);
				if (hits.length >= limit) {
					break;
				}
			}
		}
		return hits;
	}

	/** For routing live UI events only. Never open, validate or select a document for a token. */
	isActive(id: string): boolean {
		return this._activeId === id;
	}

	/** A passive repaint can reuse a recently saved document after checking its file identity.
	 * Leave the full digest check pending for active(), claim() and all writes. */
	forDisplay(id: string): Session | undefined {
		const cached = this.loaded.get(id);
		if (cached) {
			try {
				const stamp = this.store.loadedStamp(cached);
				if (stamp && stamp === this.store.stamp(id)) {
					return cached;
				}
			} catch {
				// Use the normal read path for unreadable or vanished documents.
			}
		}
		return this.get(id);
	}

	displayActive(): Session | undefined {
		return this._activeId ? this.forDisplay(this._activeId) : this.active();
	}

	active(): Session | undefined {
		if (!this._activeId) {
			// Start on this workspace's newest chat. Reaching into another folder's history here would
			// put a foreign conversation in the composer before the reader asked for it.
			const workspace = this.ctx.host.workspace();
			for (const row of this.history()) {
				if (!inWorkspace(row, workspace)) {
					continue;
				}
				// A cached row is a hint. Never select a foreign or delegated document on its word.
				const session = this.get(row.id);
				if (session && !session.parentId && !session.subagent && !unusedChat(session) && inWorkspace(session, workspace)) {
					this._activeId = session.id;
					return session;
				}
			}
			return undefined;
		}
		return this.get(this._activeId);
	}

	/** Returns the active session, creating one if the workspace has none yet. */
	ensureActive(policy: SessionPolicy): Session {
		const current = this.active();
		if (current) {
			return current;
		}
		return this.create(policy);
	}

	setActive(id: string): void {
		this.require(id);
		this._activeId = id;
		this.changed(id);
	}

	create(policy: SessionPolicy, id?: string): Session {
		const config = this.ctx.settings.get();
		const session = this.store.build(policy, id, {
			contextForm: config.contextForm,
			reasoningEffort: config.reasoningEffort,
			contextWindow: config.contextWindow,
			workspace: this.ctx.host.workspace(),
		});
		this.honorHostSandbox(session);
		this.assertNew(session.id);
		this.drafts.set(session.id, session);
		this._activeId = session.id;
		this.changed(session.id);
		return session;
	}

	private assertNew(id: string): void {
		if (this.drafts.has(id) || this.removed.has(id) || this.store.stamp(id) !== undefined) {
			throw new Error(`session ${id} already exists`);
		}
	}

	/**
	 * A subagent's own conversation: persisted immediately, hidden from the history, and never the
	 * active chat. Its parent records the tool-call link that opens it.
	 */
	createChild(
		policy: SessionPolicy,
		id: string,
		init: { title: string; parentId: string; subagent: string; transcript: Message[]; policyRevision?: string },
	): Session {
		this.assertNew(id);
		const parent = this.claim(init.parentId);
		if (this.drafts.has(parent.id)) {
			// Once a child exists the parent is durable too, even before the first user message.
			this.store.save(parent);
			this.remember(parent);
			this.drafts.delete(parent.id);
		}
		const config = this.ctx.settings.get();
		const session = this.store.build(policy, id, {
			contextForm: config.contextForm,
			reasoningEffort: config.reasoningEffort,
			contextWindow: config.contextWindow,
			workspace: this.ctx.host.workspace(),
		});
		session.title = init.title;
		session.parentId = init.parentId;
		session.subagent = init.subagent;
		session.subagentDone = false;
		session.policyRevision = init.policyRevision;
		session.transcript = [...init.transcript];
		session.turnIndex = init.transcript.some((message) => message.role === 'user') ? 1 : 0;
		this.store.save(session);
		this.remember(session);
		return session;
	}

	fork(sourceId: string): Session {
		return this.forkAt(sourceId, Infinity);
	}

	/** The next free `(fork N)` for this conversation, counting forks of forks in the same series. */
	private forkTitle(source: string): string {
		const base = forkBase(source);
		let highest = 0;
		for (const session of this.history()) {
			const match = /^(.+?) \(fork (\d+)\)$/iu.exec(session.title);
			if (match && match[1] === base) {
				highest = Math.max(highest, Number(match[2]));
			}
		}
		return `${base} (fork ${highest + 1})`;
	}

	/** The agent owns the recovered todo list, so a transcript cut must drop that cache. */
	private forgetTodos(sessionId: string): void {
		(this.ctx.get('agent') as { invalidateTodos?(id: string): void } | undefined)?.invalidateTodos?.(sessionId);
	}

	/** A reset marker past the new transcript end belongs to a removed turn. */
	private trimTodoReset(session: Session): void {
		if (session.todoResetAt !== undefined && session.todoResetAt > session.transcript.length) {
			delete session.todoResetAt;
		}
	}

	private transcriptCut(session: Session): void {
		this.forgetTodos(session.id);
		this.trimTodoReset(session);
	}

	remove(id: string): void {
		const removed = this.store.removeTree(this.require(id));
		this.index?.remove(removed);
		this.historyCache = undefined;
		for (const removedId of removed) {
			this.removed.add(removedId);
			this.pending.delete(removedId);
			this.drafts.delete(removedId);
			this.loaded.delete(removedId);
			if (this._activeId === removedId) {
				this._activeId = null;
			}
			// Call listeners outside the transaction. A delayed settlement must not recreate the file.
			this.ctx.emit('sessions/deleted', removedId);
			this.ctx.broker?.closeSession(removedId);
			this.forgetTodos(removedId);
		}
		this.sweepAttachments();
		this.changed(id);
	}

	/** Every attachment id a stored chat mentions, including the state of a suspended turn. */
	attachmentIds(): Set<string> {
		const ids = new Set<string>();
		const collect = (messages: readonly Message[] | undefined): void => {
			for (const message of messages ?? []) {
				for (const part of message.attachments ?? []) {
					const id = attachmentIdOf(part);
					if (id) {
						ids.add(id);
					}
				}
			}
		};
		// Every stored chat, hidden subagent sessions included: their images are still in use.
		for (const session of [...this.store.list(undefined, true), ...this.drafts.values(), ...this.pending.values()]) {
			collect(session.transcript);
			const state = session.cursor?.state as { messages?: Message[]; transcript?: Message[] } | undefined;
			collect(state?.messages);
			collect(state?.transcript);
			// Quiet cards are presentation, but their tool images are real attachment ids: the sweep
			// must keep them until the card (or the chat) is dismissed.
			for (const reply of session.quietReplies ?? []) {
				for (const step of reply.steps ?? []) {
					for (const image of step.images ?? []) {
						if (image.id) {
							ids.add(image.id);
						}
					}
				}
			}
		}
		return ids;
	}

	/** Drops attachment files no stored chat mentions any more; the store keeps a grace period. */
	private sweepAttachments(): void {
		const attachments = this.ctx.get('attachments');
		if (attachments) {
			try {
				this.maintain(() => attachments.sweep(this.attachmentIds()));
			} catch (error) {
				// An unreadable or newer document can still own an attachment. Leave it alone.
				this.report(error);
			}
		}
	}

	/** Cuts the transcript and its derived state; the caller saves and announces it. */
	private cut(session: Session, length: number): void {
		session.transcript = session.transcript.slice(0, length);
		session.marks = session.marks.filter((mark) => mark.length <= session.transcript.length);
		trimNotes(session, session.transcript.length);
		session.cursor = null;
		this.invalidateModelContext(session, session.transcript.length);
		this.transcriptCut(session);
	}

	/** Truncates a fork at a turn boundary: the copy has no marks of its own. */
	truncate(id: string, length: number): void {
		const session = this.claim(id);
		this.cut(session, length);
		this.save(session);
		this.changed(id);
	}

	/**
	 * Cuts the transcript back to `index` for an edited prompt that is about to be re-run. Takes the
	 * live session object a running turn holds: reading the chat back from disk would return a second
	 * copy, and whichever saved last would win. Marks at or after the cut belong to the turns being
	 * discarded (the edited turn's own mark included) and go with them.
	 *
	 * Returns a reason when the message cannot be edited.
	 */
	rewriteAt(session: Session, index: number): string | undefined {
		if (!canRewrite(session, index)) {
			return 'that message is not a prompt that can be edited';
		}
		this.store.claim(session);
		session.transcript = session.transcript.slice(0, index);
		session.marks = session.marks.filter((mark) => mark.length < index);
		trimNotes(session, index);
		this.invalidateModelContext(session, session.transcript.length);
		this.transcriptCut(session);
		this.save(session);
		this.changed(session.id);
	}

	/**
	 * Deletes the turn at `turnIndex` and every later one — the "delete from here" action. The cut is
	 * the selected prompt's index, never a step boundary, so a tool call and its result travel
	 * together. Refused while a turn runs on any surface, while a tool call is suspended, or while
	 * task work is in flight.
	 *
	 * `turnIndex` deliberately stays monotonic: journal entries and restore points key on it, so a
	 * rewind could make a new turn reuse an old mark's number. Gaps after a deletion are safe.
	 */
	deleteFrom(session: Session, turnIndex: number): Deletion | string {
		const turns = turnsOf(session.transcript);
		const turn = turns.find((item) => item.index === turnIndex);
		if (!turn || turn.promptAt === undefined) {
			return 'That message is not a prompt that can be deleted.';
		}
		if (session.cursor) {
			return 'This chat has a suspended tool call. Resume or stop it before deleting messages.';
		}
		const agent = this.ctx.get('agent') as { isRunning(sessionId: string): boolean } | undefined;
		if (agent?.isRunning(session.id)) {
			return 'A turn is running in this chat. Wait for it to finish or stop it before deleting messages.';
		}
		if (hasActiveWork(session)) {
			return 'This chat has tasks in flight. Stop them in the Task Graph before deleting messages.';
		}

		this.store.claim(session);
		const cut = turn.promptAt;
		const messages = session.transcript.length - cut;
		const removedTurns = turns.length - turn.index;
		session.transcript = session.transcript.slice(0, cut);
		session.marks = session.marks.filter((mark) => mark.length < cut);
		trimNotes(session, cut);

		if (session.quietReplies) {
			const kept = session.quietReplies.filter((reply) => reply.anchor <= cut);
			if (kept.length) {
				session.quietReplies = kept;
			} else {
				delete session.quietReplies;
			}
		}

		this.invalidateModelContext(session, cut);
		this.transcriptCut(session);
		if (!session.transcript.length) {
			// A legacy summary can cover no messages at all; an empty chat has nothing to summarize.
			session.modelContext = undefined;
			this.verified.delete(session);
		}
		if (session.runtime) {
			const promptIndex = new Map<number, number>();
			session.transcript.forEach((message, index) => {
				if (message.role === 'user' && typeof message.at === 'number') {
					promptIndex.set(message.at, index);
				}
			});
			const covers = session.modelContext?.covers ?? 0;
			const kept = session.runtime.filter((entry) => (promptIndex.get(entry.at) ?? -1) >= covers);
			if (kept.length) {
				session.runtime = kept;
			} else {
				delete session.runtime;
			}
		}

		if (session.subagents) {
			const calls = new Set<string>();
			for (const message of session.transcript) {
				for (const call of message.toolCalls ?? []) {
					calls.add(call.id);
				}
			}
			const kept = Object.fromEntries(Object.entries(session.subagents).filter(([callId]) => calls.has(callId)));
			if (Object.keys(kept).length) {
				session.subagents = kept;
			} else {
				delete session.subagents;
			}
		}

		// The measurement described the request that carried the removed messages, not this transcript.
		session.lastInputTokens = undefined;
		session.lastEstimateTokens = undefined;
		session.lastInputModel = undefined;
		session.lastContext = undefined;

		this.save(session);
		this.sweepAttachments();
		this.ctx.get('audit')?.write(session.id, { kind: 'chat-delete', from: cut, messages, turns: removedTurns });
		this.changed(session.id);
		return { from: cut, messages, turns: removedTurns };
	}

	/**
	 * Fork the conversation as it stood after `length` transcript messages — the "fork from this
	 * message" action: same policy and generation settings, fresh id, empty checkpoints.
	 */
	forkAt(sourceId: string, length: number): Session {
		const source = this.claim(sourceId);
		if (source.parentId || source.subagent) {
			throw new Error('only a root session can be forked');
		}
		const copy = this.store.copy(source, undefined, this.forkTitle(source.title), (session) => {
			// Write only the selected prefix. A crash must not publish the uncut transcript.
			if (Number.isFinite(length) && length < session.transcript.length) {
				this.cut(session, Math.max(0, Math.trunc(length)));
			}
		});
		this.remember(copy);
		// Activate and announce only after the copy already holds the chosen prefix.
		this._activeId = copy.id;
		this.changed(copy.id);
		return copy;
	}

	/**
	 * Drops the last user turn (its message and everything the model answered with) and returns the
	 * prompt, images and pills included, so the surface can run it again. An empty text is not an empty
	 * prompt: an image-only message is still something to replay. The transcript it replaced travels
	 * with the prompt, so a stopped generation can put the turn back instead of losing it.
	 */
	replayLast(id: string): { text: string; attachments?: AttachmentPart[]; referenceSpans?: ReferenceSpan[]; replaced: Message[]; notes: TurnNote[] } {
		const session = this.claim(id);
		if (session.cursor) {
			return { text: '', replaced: [], notes: [] };
		}
		let at = session.transcript.length - 1;
		while (at >= 0 && session.transcript[at]!.role !== 'user') {
			at -= 1;
		}
		if (at < 0) {
			return { text: '', replaced: [], notes: [] };
		}
		const message = session.transcript[at]!;
		const replay = {
			text: message.content,
			attachments: message.attachments,
			referenceSpans: message.referenceSpans,
			replaced: [...session.transcript],
			notes: [...(session.notes ?? [])],
		};
		session.transcript = session.transcript.slice(0, at);
		session.marks = session.marks.filter((mark) => mark.length <= session.transcript.length);
		trimNotes(session, session.transcript.length);
		this.invalidateModelContext(session, session.transcript.length);
		this.transcriptCut(session);
		this.save(session);
		return replay;
	}

	/**
	 * The index of the reply a swipe talks about: the last thing the assistant said in full. A turn
	 * that ended in a tool call has no reply of its own, so the answer is the last message with text
	 * and no calls hanging off it. `turn` narrows the search to one turn, which is what the `‹ n/m ›`
	 * nav on a reply that is no longer the last one needs.
	 */
	private replyIndex(session: Session, turn?: number): number {
		const end =
			turn === undefined
				? session.transcript.length
				: (turnsOf(session.transcript).find((item) => item.index === turn)?.at ?? session.transcript.length);
		for (let at = end - 1; at >= 0; at -= 1) {
			const message = session.transcript[at]!;
			if (message.role === 'assistant' && !message.toolCalls?.length && message.content.trim()) {
				return at;
			}
		}
		return -1;
	}

	/**
	 * The variants of the last reply, so a regenerate or a swipe can grow that list instead of losing
	 * what the user already read. A reply that was never swiped has one variant: itself.
	 */
	swipeCarry(id: string): SwipeCarry | undefined {
		const session = this.require(id);
		const at = this.replyIndex(session);
		if (at < 0) {
			return undefined;
		}
		const message = session.transcript[at]!;
		return {
			swipes: [...(message.swipes ?? [message.content])],
			swipeId: message.swipeId ?? 0,
			swipeInfo: [...(message.swipeInfo ?? [])],
		};
	}

	/** Shows another variant of a reply. This only moves the pointer: nothing is generated. */
	setSwipe(id: string, index: number, turn?: number): boolean {
		const session = this.claim(id);
		const at = this.replyIndex(session, turn);
		if (at < 0) {
			return false;
		}
		const message = session.transcript[at]!;
		const swipes = message.swipes?.length ? message.swipes : [message.content];
		if (!Number.isInteger(index) || index < 0 || index >= swipes.length) {
			return false;
		}
		message.swipes = swipes;
		message.swipeId = index;
		message.content = swipes[index]!;
		this.invalidateModelContext(session, at);
		this.save(session);
		this.changed(id);
		return true;
	}

	/**
	 * Records a summary of the canonical transcript's prefix. The transcript, marks and cursor are
	 * left alone: compaction is a model-context operation, not a chat edit.
	 */
	recordModelContext(session: Session, text: string, covers: number, model?: string): ModelContext | undefined {
		const summary = text.trim();
		if (!summary || !Number.isInteger(covers) || covers < 0 || covers > session.transcript.length) {
			return undefined;
		}
		if (session.modelContext && covers < session.modelContext.covers) {
			return undefined;
		}
		if (covers > 0 && covers < session.transcript.length && session.transcript[covers]?.role !== 'user') {
			return undefined;
		}
		this.store.claim(session);
		const context: ModelContext = {
			summary,
			covers,
			version: (session.modelContext?.version ?? 0) + 1,
			at: Date.now(),
			...(model ? { model } : {}),
			hash: modelContextDigest(session.transcript.slice(0, covers)),
		};
		session.modelContext = context;
		this.verified.add(session);
		this.save(session);
		this.changed(session.id);
		return context;
	}

	/** A cut below the summarized prefix makes the summary stale; the caller saves the session. */
	invalidateModelContext(session: Session, cutLength: number): void {
		if (session.modelContext && cutLength < session.modelContext.covers) {
			session.modelContext = undefined;
			this.verified.delete(session);
		}
	}

	/**
	 * Checks a stored summary against the canonical prefix once per live session object. A hand-edited
	 * covered message makes it stale; the summary is dropped and the next turn can compact again.
	 */
	private validContext(session: Session): boolean {
		const context = session.modelContext;
		if (!context || !context.hash || this.verified.has(session)) {
			return true;
		}
		if (modelContextDigest(session.transcript.slice(0, context.covers)) === context.hash) {
			this.verified.add(session);
			return true;
		}
		return false;
	}

	/** A stale summary is invisible to readers. Only the next writer repairs it. */
	preview(id: string): Session {
		const session = this.require(id);
		return this.validContext(session) ? session : { ...session, modelContext: undefined };
	}

	verifyModelContext(session: Session): boolean {
		if (this.validContext(session)) {
			return true;
		}
		this.store.claim(session);
		session.modelContext = undefined;
		this.verified.delete(session);
		this.save(session);
		this.changed(session.id);
		return false;
	}
}

export const sessionsPlugin = Sessions;
