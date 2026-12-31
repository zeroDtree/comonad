// SPDX-License-Identifier: AGPL-3.0-only
import { issueAuthorization } from './lib/authorization';
import * as assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from 'cordis';
import { CORE_ROWS, createHarness } from './create-harness';
import {
	makeFakeProtocol,
	type Disposable,
	type Message,
	type ModelInfo,
	type ToolCall,
	type UsageRecord,
} from '@comonad/model';
import { DEFAULT_COMPACTION_RETAIN_PERCENT } from './lib/prompt';
import type { ToolContext } from './lib/types';
import type { SandboxKind } from './lib/sandbox';
import { defaultWriteScope, type SettingsScope } from './lib/settings-file';
import { hostStorage, type Host } from './contracts/host';
import { DEFAULT_AUTO_COLLAPSE_PROCESS, DEFAULT_PROMPT_FOLD_LINES } from './services/settings';

/**
 * A headless Cordis kernel for tests: the real services on a temporary storage root,
 * with a fake Host. No vscode, no network.
 */

export interface FakeHost extends Host {
	/** The user's own settings layer; tests mutate this directly. */
	values: Record<string, unknown>;
	/** The workspace layer, merged over the user layer. */
	workspaceValues: Record<string, unknown>;
	/** Every scoped write, so a test can assert where the panel put a key. */
	writes: Array<{ key: string; value: unknown; scope: SettingsScope }>;
	/** The environment the kernel sees; tests set a provider key here. */
	envValues: Record<string, string>;
	/** The secrets the kernel sees; tests seed legacy keys here. */
	secretValues: Map<string, string>;
	/** What the gate believes about the host; `'bwrap'` keeps CI (which has no sandbox) deterministic. */
	sandboxValue: SandboxKind;
	/** Set to `'ssh-remote'` and the like to exercise remote-aware surfaces. */
	remoteValue?: string;
}

export interface TestKernel {
	/** Lazily select a chat in test fixtures that do not care about its identity. */
	readonly sessionId: string;
	ctx: Context;
	root: string;
	host: FakeHost;
	dispose(): Promise<void>;
}

/** What a scripted model sees per call, and the stream taps it may push. */
export interface FakeModelCall {
	model: string;
	messages: Message[];
	tools: { name: string }[];
	signal: AbortSignal;
	reasoningEffort?: string;
	temperature?: number;
	maxTokens?: number;
	emit(text: string): void;
	emitReasoning(text: string): void;
	emitTool(call: ToolCall): void;
}

export interface FakeModel {
	name?: string;
	chat(request: FakeModelCall): Promise<{ message?: Message; toolCalls?: ToolCall[]; usage?: UsageRecord; finish?: 'stop' | 'tool_calls' | 'length' | 'aborted' }>;
	/** Answer per endpoint: every instance's listing reaches here with its resolved base URL. */
	listModels?(base: string): Promise<Array<string | ModelInfo>>;
}

/**
 * Registers a scripted model on the kernel through the same protocol seam real vendors use,
 * so a test's fake exercises the whole runtime path (retry guards, notices, usage) around it.
 */
export function useFakeModel(kernel: Pick<TestKernel, 'ctx'>, fake: FakeModel): Disposable {
	// The fake replaces every shipped wire outright — the old adapter seam's semantics —
	// so every configured instance routes to the script, vendors and their facts included.
	const definition = makeFakeProtocol({
			id: 'openai-chat',
			handler: async (call, emit) => {
				const outcome = await fake.chat({
					model: call.model,
					messages: call.messages,
					tools: call.tools,
					signal: call.ctx.signal,
					reasoningEffort: typeof call.options.reasoningEffort === 'string' ? call.options.reasoningEffort : undefined,
					temperature: typeof call.options.temperature === 'number' ? call.options.temperature : undefined,
					maxTokens: typeof call.options.maxTokens === 'number' ? call.options.maxTokens : undefined,
					emit: (text) => emit({ type: 'text', text }),
					emitReasoning: (text) => emit({ type: 'reasoning', text }),
					emitTool: (tool) => emit({ type: 'tool-call', call: tool }),
				});
				return { ...outcome, finish: outcome.finish ?? (outcome.toolCalls?.length ? 'tool_calls' : 'stop') };
			},
			listModels: fake.listModels ? (_ctx, provider) => fake.listModels!(provider.baseURL) : undefined,
		}).definition;
	const disposables = ['openai-chat', 'anthropic-messages', 'gemini'].map((id) =>
		kernel.ctx.model.registerProtocol({ ...definition, id }),
	);
	return {
		dispose: () => {
			for (const disposable of disposables) {
				disposable.dispose();
			}
		},
	};
}

export function fakeHost(root: string, values: Record<string, unknown>, workspace = ''): FakeHost {
	const secrets = new Map<string, string>();
	// Empty on purpose: a machine with DEEPSEEK_API_KEY exported must not change what tests see.
	const envValues: Record<string, string> = {};
	const workspaceValues: Record<string, unknown> = {};
	const writes: FakeHost['writes'] = [];
	const store = (scope: SettingsScope): Record<string, unknown> => {
		if (scope === 'workspace') {
			if (!workspace) {
				throw new Error('Open a workspace folder before using workspace settings.');
			}
			return workspaceValues;
		}
		return values;
	};
	const host: FakeHost = {
		values,
		workspaceValues,
		writes,
		storage: hostStorage(root),
		home: () => join(root, 'home'),
		workspace: () => workspace,
		trusted: () => true,
		config: () => ({ ...values, ...workspaceValues }),
		layers: () => ({ user: { ...values }, workspace: { ...workspaceValues } }),
		update: async (key, value, scope) => {
			const target = scope ?? defaultWriteScope(key, workspaceValues);
			store(target)[key] = value;
			writes.push({ key, value, scope: target });
		},
		updateMany: async (entries, scope) => {
			const target = store(scope);
			for (const [key, value] of Object.entries(entries)) {
				if (value === undefined) {
					delete target[key];
				} else {
					target[key] = value;
				}
				writes.push({ key, value, scope });
			}
		},
		settingsPath: (scope) =>
			scope === 'workspace' ? (workspace ? join(workspace, '.comonad', 'settings.json') : '') : join(root, 'home', '.comonad', 'settings.json'),
		secret: async (id) => secrets.get(id),
		setSecret: async (id, value) => void secrets.set(id, value),
		deleteSecret: async (id) => void secrets.delete(id),
		env: (name) => envValues[name],
		remoteName: () => host.remoteValue,
		sandboxKind: () => host.sandboxValue,
		envValues,
		secretValues: secrets,
		sandboxValue: 'bwrap',
		ask: async () => [],
		notify: () => undefined,
	};
	return host;
}

/**
 * Wait for what a real turn produces. Mocha's timeout is the outer bound; this one fails with the
 * thing that was awaited, which is what a red CI log actually needs to read.
 */
export async function waitFor(
	what: string,
	check: () => boolean,
	options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
	const timeoutMs = options.timeoutMs ?? 5_000;
	const intervalMs = options.intervalMs ?? 10;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	assert.fail(`timed out after ${timeoutMs}ms waiting for ${what}`);
}

/**
 * A headless kernel. `skip` leaves a *feature* plugin out of the tree, which is how a test asks the
 * question a user asks with `cordis.yml`: does everything else still work without it?
 */
export async function createTestKernel(
	options: {
		config?: Record<string, unknown>;
		skip?: Array<'checkpoints'>;
		/** Exercise the editor's disposable session index in this fixture. */
		sessionHistory?: boolean;
		/** Shrink the notification debounce so a timing test asserts periods, not wall clock. */
		notificationDelayMs?: number;
	} = {},
): Promise<TestKernel> {
	const root = mkdtempSync(join(tmpdir(), 'comonad-'));
	const workspace = join(root, 'ws');
	mkdirSync(workspace, { recursive: true });
	const values: Record<string, unknown> = {
		mode: 'sw',
		approval: 'universal_accept',
		network: false,
		workingDirectory: workspace,
		commandTimeout: 30,
		commandTimeoutOverride: false,
		denyReadPaths: [],
		budget: { turns: 12, tools: 0, tokens: 0, milliseconds: 0 },
		subagentBudget: { turns: 24, tools: 100, tokens: 0, milliseconds: 0 },
		subagentBudgetMode: 'custom',
		checkpoints: false,
		instructions: false,
		memory: false,
		skills: true,
		graph: '',
		model: 'auto',
		// The product has no built-in providers; the shared fixture still gives most tests the
		// two endpoints they were written against. A test that wants the empty state passes `{}`.
		providers: {
			deepseek: { id: 'deepseek', base: 'https://api.deepseek.com', model: 'deepseek-flash' },
			google: { id: 'google', base: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.8-flash' },
		},
		mcpServers: {},
		permissions: { allow: [], ask: [], deny: [] },
		scratchCleanup: 'manual',
		scratchRetainDays: 7,
		contextForm: 'rendered',
		displayForm: 'rendered',
		toolCard: 'collapsed',
		autoCollapseProcess: DEFAULT_AUTO_COLLAPSE_PROCESS,
		promptFoldLines: DEFAULT_PROMPT_FOLD_LINES,
		reasoningEffort: 'auto',
		contextWindow: 0,
		// Existing tests assert the hard-limit behavior; a test that wants proactive compaction
		// passes a positive headroom explicitly.
		compactionHeadroom: 0,
		compactionRetainPercent: DEFAULT_COMPACTION_RETAIN_PERCENT,
		budgetUsd: 0,
		allowFullAccess: true,
		chatWindow: false,
		...options.config,
	};
	const host = fakeHost(root, values, workspace);
	if (options.sessionHistory) {
		Object.assign(host, { sessionHistoryFile: join(root, '.session-history-v1') });
	}
	// Fixtures add tool providers explicitly. The kernel services follow production registration.
	const skipped = new Set<string>(['mcp', ...(options.skip ?? [])]);
	const harness = await createHarness({
		host,
		pluginFiles: false,
		rows: CORE_ROWS.filter(({ id, group }) => group === 'kernel' && !skipped.has(id)),
	});
	const { ctx } = harness;
	if (options.notificationDelayMs !== undefined) {
		ctx.runs.notificationDelayMs = options.notificationDelayMs;
	}
	return {
		ctx,
		root,
		host,
		get sessionId() {
			return ctx.sessions.ensureActive(ctx.agent.policyFor()).id;
		},
		async dispose() {
			await harness.dispose();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export { MAX_PASTED_TEXT_CHARS, MAX_PASTED_TEXTS } from './lib/attachments';
export { issueAuthorization };
export {
	type BrokerCapability,
	brokerCapabilityFor,
	type BrokerExecRequest,
	type BrokerVscodeRequest,
	checkBrokerRequest,
	MAX_BROKER_DEPTH,
} from './lib/broker-protocol';
export { type FileChange, isComonadPath, type JournalEntry, type JournalFile } from './lib/journal';
export { asReferenceSpans, proseOf, renderSpanSlices, trimWithSpans } from './lib/reference-spans';
export { sandboxKind, sandboxNested } from './lib/sandbox';
export { isInsideReal, realPathFor, scratchDirectory } from './lib/scratch';
export { clearWorkspaceIgnoreCache } from './lib/workspace-ignore';
export { Checkpoints } from './services/checkpoints';
export { pluginHost } from './services/plugins';
export { DEFAULT_PROMPT_FOLD_LINES, Settings } from './services/settings';
export { fsTools } from './tools/fs';
export { shellTools } from './tools/shell';

/** A tiny, valid PDF with one text line per page; enough for pdf.js without a binary fixture. */
export function pdfOf(pages: readonly string[]): Buffer {
	const objects: string[] = [];
	const pageIds: number[] = [];
	const contentIds: number[] = [];
	let id = 3;
	for (let index = 0; index < pages.length; index += 1) {
		pageIds.push(id++);
		contentIds.push(id++);
	}
	const fontId = id++;
	objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
	objects[2] = `<< /Type /Pages /Kids [${pageIds.map((page) => `${page} 0 R`).join(' ')}] /Count ${pages.length} >>`;
	for (let index = 0; index < pages.length; index += 1) {
		objects[pageIds[index]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentIds[index]!} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
		const stream = `BT /F1 24 Tf 72 720 Td (${pages[index]}) Tj ET`;
		objects[contentIds[index]!] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
	}
	objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
	let out = '%PDF-1.4\n';
	const offsets: number[] = [0];
	for (let index = 1; index < objects.length; index += 1) {
		offsets[index] = Buffer.byteLength(out);
		out += `${index} 0 obj\n${objects[index]}\nendobj\n`;
	}
	const xref = Buffer.byteLength(out);
	out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
	for (let index = 1; index < objects.length; index += 1) {
		out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
	}
	out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, 'latin1');
}

/** Run a read-capability tool without a whole turn. */
export function directToolContext(kernel: Awaited<ReturnType<typeof createTestKernel>>, callIds: readonly string[] = []): ToolContext {
	const signal = new AbortController().signal;
	const sessionId = 'images';
	const batch = 0;
	return {
		sessionId,
		batch,
		authorization: issueAuthorization({ sessionId, batch, callIds }),
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		resolveReference: (path: string, options?: { range?: { start: number; end: number; unit: 'line' | 'page' } }) =>
			kernel.ctx.references.resolvePath(
				path,
				{
					workingDirectory: kernel.host.workspace(),
					sandboxMode: kernel.ctx.agent.policyFor().sandboxMode,
					denyReadPaths: kernel.ctx.agent.policyFor().denyReadPaths,
				},
				signal,
				options,
			),
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: {
			start: async () => ({ id: 't', command: '', cwd: '', startedAt: 0, output: '', exitCode: null }),
			read: () => '',
			stop: () => false,
			list: () => [],
		},
	};
}
