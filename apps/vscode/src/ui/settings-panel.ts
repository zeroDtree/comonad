import { settingsDocument as renderSettingsDocument, type SettingsDocumentScope } from '@comonad/ui-chat/host/settings-document';
// SPDX-License-Identifier: AGPL-3.0-only
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	asList,
	capabilityAllowed,
	COMONAD_BLOCK,
	COMONAD_BLOCKS,
	type ComonadBlockId,
	type Config,
	CONFIG_KEYS,
	type ContextForm,
	DANGER_LABELS,
	DEFAULT_BLOCK_PREFIX,
	defaultPromptLayout,
	describe,
	ensureSettingsFile,
	estimateTokens,
	groupModelChoices,
	type McpServerSettings,
	mergeToolLayout,
	MODE_LABELS,
	normalizeAgentPatch,
	parsePromptLayout,
	parseRule,
	parseToolLayout,
	readSettings,
	type PluginNode,
	pluginNodeStatus,
	pluginTree,
	providerLabelFor,
	providersOf,
	SANDBOX_LABELS,
	sanitizeProviderLayer,
	sanitizeSubagentGrants,
	SESSION_KEYS,
	settingsDisplayPath,
	type SettingsScope,
	type SettingsTarget,
	subagentGrant,
	type ToolCardMode,
	unavailableInSandbox,
	workspaceFirstScope,
} from '@comonad/harness/host';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { isSettingsGuestMessage, type SettingsGuestMessage, type SettingsHostMessage, type SettingsSessionTarget } from '@comonad/ui-chat/shared/settings-protocol';
import { definitionIdOf, parseModelRef } from '@comonad/model';
import type { ProviderEntry } from '@comonad/model';
import { modelFacts } from './model-facts';
import { registerCommand } from './register';
import {
	assertModelTarget, configureModel, defaultModelScope, parseSetupRef, type ProviderPreset, type ProviderSave,
	repairModelKey, scopeTitle, withoutOrigin,
} from './model-setup';

export { configureModel, parseSetupRef } from './model-setup';

/** Webview settings panel: the core tabs. */

/** A message's scope, defaulting to the user's own file when an older client sends none. */
const panelScope = (value: unknown): SettingsTarget => {
	if (value === undefined) {
		return 'user';
	}
	if (value !== 'user' && value !== 'workspace' && value !== 'session') {
		throw new Error('Unknown settings scope.');
	}
	return value;
};

/** The same message for a control that can only live in one of the two settings files. */
const fileScope = (value: unknown): SettingsScope => {
	const scope = panelScope(value);
	if (scope === 'session') {
		throw new Error('This page is shared across chats — switch to User or Workspace.');
	}
	return scope;
};

const DISPLAY_LABELS: Record<ContextForm, string> = {
	rendered: 'Rendered — folded thoughts, tool cards',
	token: 'Token — assistant text only',
	raw: 'Raw — the full record',
};

const TOOL_CARD_LABELS: Record<ToolCardMode, string> = {
	collapsed: 'Collapsed — header only (default)',
	preview: 'Preview — folded, with the first lines',
	open: 'Open — command and output',
};

const CONTEXT_LABELS: Record<ContextForm, string> = {
	rendered: 'Rendered — text, thoughts, and tool results',
	token: 'Token — assistant text only',
	raw: 'Raw — the full record',
};

/** One row of the Models tab's provider table: the credential, and the last probe of the endpoint. */
export interface ProviderStatusRow {
	id: string;
	definitionId: string;
	base: string;
	model: string;
	origin: string;
	key: string;
	keyStored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	keyEnvName: string;
	keyPreferred: 'keychain' | 'env';
	listed: number;
	rules: string;
	fallback: string;
	error: string;
	/** Only the credential half has landed; the endpoint has not answered yet. */
	probing: boolean;
}

/** What `keyInfo` answers: the effective source, both available ones, and why it could not resolve. */
export interface ProviderKeyInfo {
	source: 'stored' | 'env' | 'none';
	envName?: string;
	stored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	env: boolean;
	preferred: 'keychain' | 'env';
	error?: string;
}

/**
 * One status row, pure: the credential half always, the probe half once it has answered. The two
 * phases are what make a newly added provider light up immediately — reading the keychain takes no
 * network, so that half is posted before any endpoint is asked for its models.
 */
export function providerStatusRow(
	entry: ProviderEntry,
	info: ProviderKeyInfo,
	probe?: { ids: readonly string[]; error?: string },
	previous?: ProviderStatusRow,
): ProviderStatusRow {
	// A resolve failure is not "no key": `missing` tells the user to add one, which would be wrong
	// for an entry whose model or definition is what needs fixing.
	const key = info.error
		? 'unknown'
		: info.source === 'stored'
			? `keychain (${info.storedScope})`
			: info.source === 'env'
				? `env ${info.envName ?? ''}`.trim()
				: 'missing';
	return {
		id: entry.id,
		definitionId: definitionIdOf(entry),
		base: entry.base,
		model: entry.model ?? '',
		origin: entry.origin ?? 'user',
		key,
		keyStored: info.stored,
		storedScope: info.storedScope,
		keyEnvName: info.envName ?? '',
		keyPreferred: info.preferred,
		// A credential-only pass keeps the framed listing instead of zeroing the table.
		listed: probe ? probe.ids.length : (previous?.listed ?? 0),
		rules: entry.modelRules ? `${entry.modelRules.prefix ?? ''} ${entry.modelRules.skip ?? ''}`.trim() : '',
		fallback: (entry.fallback ?? []).join(' → '),
		error: probe ? (probe.error ?? info.error ?? '') : (info.error ?? ''),
		probing: probe === undefined,
	};
}

interface SettingsLocation {
	tab?: string;
	field?: string;
	sessionId?: string | null;
	providerId?: string;
}

export function settingsPanel(ctx: Context): void {
	let initialLocation: SettingsLocation | undefined;
	let panel: vscode.WebviewPanel | null = null;
	let panelReady = false;
	/** The last acknowledged scope. A chat edit must belong to that selection. */
	let panelScopeName: SettingsTarget = 'workspace';
	let sessionRevision = 0;
	let lastSessionId: string | undefined;
	let lastSessionTitle: string | undefined;
	let lastSessionOverlay = '';
	let lastSessionValues = '';
	let writingSession = false;

	// Watch identity immediately, before debounced paints. Even A -> B -> A must invalidate a
	// delayed edit of A. A turn, rename or model-list refresh need not interrupt a run of edits.
	const observeSession = (session = ctx.sessions.displayActive(), config?: Config): boolean => {
		const idChanged = session?.id !== lastSessionId;
		const titleChanged = session?.title !== lastSessionTitle;
		const overlay = JSON.stringify(ctx.settings.sessionOverlay(session));
		const values = config ? JSON.stringify(SESSION_KEYS.map(key => config[key])) : lastSessionValues;
		const changed = overlay !== lastSessionOverlay || values !== lastSessionValues;
		if (idChanged || (changed && !writingSession)) {
			sessionRevision++;
		}
		lastSessionId = session?.id;
		lastSessionTitle = session?.title;
		lastSessionOverlay = overlay;
		lastSessionValues = values;
		return idChanged || titleChanged || changed;
	};
	const sessionTarget = (target: SettingsSessionTarget) => {
		const session = ctx.sessions.active();
		observeSession(session, session ? ctx.settings.get(session) : undefined);
		if (!session || panelScopeName !== 'session' || target.sessionId !== session.id || target.revision !== sessionRevision) {
			throw new Error('The active chat or its settings changed. Review the current chat before saving.');
		}
		return session;
	};
	const writeSession = (session: ReturnType<typeof sessionTarget>, patch?: Record<string, unknown>): void => {
		// updateSettings emits synchronous events. Acknowledge our own new values without
		// invalidating the next control's already queued edit from this same selection.
		writingSession = true;
		try {
			if (patch) {
				ctx.sessions.updateSettings(session, patch);
			} else {
				ctx.sessions.resetSettings(session);
				sessionRevision++;
			}
			observeSession(session, ctx.settings.get(session));
		} finally {
			writingSession = false;
		}
	};
	// One message at a time: two live saves must not interleave their writes.
	let queue: Promise<void> = Promise.resolve();
	// The plugin list is the host's own service, and the host is what mounts this row: it is read when
	// the tab is drawn rather than captured here, because at this moment it does not exist yet.
	const pluginHost = () => ctx.get('plugins');
	/** Remount MCP servers from settings and connect them, matching Comonad: Reload MCP Servers. */
	const reconnectMcp = async (): Promise<void> => {
		await ctx.mcp.reload();
		await ctx.mcp.ensure();
	};
	// A successful write stays successful if a process subsequently fails to start. The MCP
	// service reports per-server failures through status(), not by rejecting ensure().
	const mcpResult = async (scope?: SettingsScope) => {
		const saved = scope ? `MCP settings saved in ${settingsDisplayPath(ctx.host.settingsPath(scope), homedir())}. ` : '';
		if (scope === 'user' && Object.hasOwn(ctx.host.layers().workspace, 'mcpServers')) {
			return { type: 'ok', message: saved + 'Workspace MCP settings are still active.' };
		}
		let failure = '';
		try {
			await reconnectMcp();
			const failed = ctx.mcp.status().filter(row => row.error);
			if (failed.length) {
				failure = `Could not start ${failed.map(row => row.name).join(', ')}. Review the server status and retry Reload.`;
			}
		} catch {
			failure = 'MCP reload failed. Review the server status and retry Reload.';
		}
		return {
			type: failure && !scope ? 'error' : 'ok',
			message: saved + (failure || 'MCP servers reloaded.'),
			reloadFailed: Boolean(failure),
		};
	};
	/** One row per plugin, with what it provides, what it needs and who needs it. */
	const pluginDependencies = () => (pluginHost()?.dependencies() ?? []).map((row) => ({ ...row, requires: row.requires.map((require) => ({ ...require })) }));
	const pluginNodes = (): PluginNode[] =>
		pluginDependencies().map((row) => ({
			id: row.id,
			group: row.group,
			status: pluginNodeStatus(row),
			provides: row.provides,
			requires: row.requires,
			usedBy: row.usedBy,
		}));
	/** What the document and the first state push both say about the scope selector. */
	const scopeState = (initialScope?: SettingsTarget, session = ctx.sessions.displayActive()): SettingsDocumentScope => {
		const workspace = ctx.settings.workspace();
		const trusted = ctx.settings.trusted();
		const fallback = workspaceFirstScope(workspace, trusted);
		const defaultScope = initialScope === 'session' && session ? 'session' : initialScope === 'user' ? 'user' : fallback;
		return {
			defaultScope,
			folderOpen: Boolean(workspace),
			trusted,
			userFile: settingsDisplayPath(ctx.host.settingsPath('user'), homedir()),
			workspaceFile: settingsDisplayPath(ctx.host.settingsPath('workspace'), homedir()),
			sessionAvailable: Boolean(session),
			sessionTitle: session?.title ?? '',
		};
	};
	const selectScope = (scope: SettingsTarget): void => {
		const next = scopeState(scope).defaultScope;
		if (next === 'session' && panelScopeName !== 'session') {
			// Only the snapshot acknowledging this selection may authorize writes. An older User
			// view may still have the same chat id from a previous visit.
			sessionRevision++;
		}
		panelScopeName = next;
	};

	/** One level of directories for the working-directory picker. */
	const listDirs = (raw: string): { path: string; parent: string; entries: { name: string; path: string }[]; error: string } => {
		const home = ctx.settings.home();
		const wanted = raw.trim() || ctx.settings.workspace() || home;
		const expanded = wanted === '~' ? home : wanted.startsWith('~/') ? join(home, wanted.slice(2)) : wanted;
		const path = resolve(expanded);
		const parent = dirname(path) === path ? '' : dirname(path);
		try {
			const entries = readdirSync(path, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => ({ name: entry.name, path: join(path, entry.name) }))
				.sort((left, right) => left.name.localeCompare(right.name))
				.slice(0, 300);
			return { path, parent, entries, error: '' };
		} catch (error) {
			return { path, parent, entries: [], error: describe(error) };
		}
	};

	/** The rule lists from the Agent tab, rejecting anything `parseRule` cannot read. */
	const ruleList = (value: unknown, key: string): string[] => {
		const rules = asList(value);
		for (const rule of rules) {
			if (!parseRule(rule)) {
				throw new Error(`${key}: "${rule}" is not a rule — write tool or tool(pattern), e.g. run_shell(npm run test:*)`);
			}
		}
		return rules;
	};

	const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

	/**
	 * Installs a plugin: the ones that ship with Comonad are offered by name, and anything else by its
	 * folder. The host copies it into the library and writes the row, so this is a shortcut for a step
	 * a user can take by hand — and `uninstallPlugin` is the same two steps taken back.
	 */
	const installPlugin = async (): Promise<void> => {
		const sources = pluginHost()?.bundled() ?? [];
		const picked = await vscode.window.showQuickPick(
			[
				...sources.map((source) => ({ label: source.label, description: `ships with Comonad — ${source.id}`, id: source.id, dir: source.dir })),
				{ label: '$(folder) A folder on disk…', description: 'a plugin you built or downloaded', id: '', dir: '' },
			],
			{ title: 'Comonad plugin to install', ignoreFocusOut: true },
		);
		if (!picked) {
			return;
		}
		let dir = picked.dir;
		let id = picked.id;
		if (!dir) {
			const chosen = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				openLabel: 'Install this plugin',
				title: 'The plugin folder — the one with its package.json',
			});
			const folder = chosen?.[0]?.fsPath;
			if (!folder) {
				return;
			}
			dir = folder;
			id = basename(folder);
		}
		const states = await pluginHost()?.install(dir, id);
		const row = states?.find((entry) => entry.id === id);
		void vscode.window.showInformationMessage(
			row?.loaded
				? `Comonad: ${id} is installed and loaded.`
				: `Comonad: ${id} is installed and written into your cordis.yml — the Plugins tab says what it is waiting for.`,
		);
	};

	/**
	 * Uninstalls a plugin: the host takes its row out of every list (which disposes it) and deletes the
	 * folder an install copied into the library. A row that was never installed is still removed — its
	 * files are a user's own and stay — so the confirmation says which of the two this one is.
	 */
	const uninstallPlugin = async (id: string): Promise<void> => {
		const host = pluginHost();
		if (!host) {
			return;
		}
		const dir = host.installedDirOf(id);
		const sure = await vscode.window.showWarningMessage(
			dir
				? `Uninstall "${id}"? Its entry is removed from your cordis.yml, and ${dir} is deleted.`
				: `Uninstall "${id}"? Its entry is removed from your cordis.yml; the files it loads stay where they are.`,
			{ modal: true },
			'Uninstall',
		);
		if (sure !== 'Uninstall') {
			return;
		}
		await host.uninstall(id);
		void vscode.window.showInformationMessage(`Comonad: ${id} is uninstalled.`);
	};

	/**
	 * Writes what the panel sent. Only keys the patch actually carries are touched: the live controls
	 * send one key at a time, and none may write a stale value for something it does not own.
	 */
	const apply = async (patch: Record<string, unknown>, scope: SettingsTarget, target: SettingsSessionTarget): Promise<void> => {
		if (scope !== 'session' && (target.sessionId !== undefined || target.revision !== undefined)) {
			throw new Error('A chat edit cannot be saved to a settings file.');
		}
		const session = scope === 'session' ? sessionTarget(target) : undefined;
		const current = scope === 'session' ? ctx.settings.get(session) : ctx.settings.getForScope(scope);
		const next: Record<string, unknown> = { ...normalizeAgentPatch(patch, current) };
		if (Object.hasOwn(patch, 'allow') || Object.hasOwn(patch, 'ask') || Object.hasOwn(patch, 'deny')) {
			next.permissions = {
				allow: Object.hasOwn(patch, 'allow') ? ruleList(patch.allow, 'allow') : current.permissions.allow,
				ask: Object.hasOwn(patch, 'ask') ? ruleList(patch.ask, 'ask') : current.permissions.ask,
				deny: Object.hasOwn(patch, 'deny') ? ruleList(patch.deny, 'deny') : current.permissions.deny,
			};
		}
		if (Object.hasOwn(patch, 'mcpServers')) {
			throw new Error('Edit MCP servers from the MCP page.');
		}
		if (scope === 'session') {
			if (Object.keys(next).some(key => !(SESSION_KEYS as readonly string[]).includes(key))) {
				throw new Error('This setting is shared across chats. Switch to User or Workspace.');
			}
			writeSession(session!, next);
			return;
		}
		// An explicit choice equal to an inherited value still pins it to this file.
		const raw = ctx.host.layers()[scope];
		const entries = Object.fromEntries(Object.entries(next).filter(([key, value]) => !same(raw[key], value)));
		if (Object.keys(entries).length) {
			await ctx.settings.updateMany(entries, scope);
		}
	};

	/**
	 * The model list the panel shows. It is fetched off the push path — an endpoint that is slow or
	 * down must never stall a state message — and posted on its own when it lands.
	 */
	let lastModels: Awaited<ReturnType<typeof ctx.model.availableModels>> = [];
	let modelsAt = 0;
	let modelsInFlight: AbortController | undefined;
	const stopListing = (): void => {
		modelsInFlight?.abort();
		modelsInFlight = undefined;
	};
	const refreshModels = async (force = false, scope: 'all' | 'local' | 'remote' = 'all'): Promise<void> => {
		if (!panelReady) {
			modelsAt = 0;
			lastModels = [];
			return;
		}
		if (modelsInFlight && (!force || scope === 'local')) {
			return;
		}
		if (!force && Date.now() - modelsAt < 60_000) {
			return;
		}
		stopListing();
		const run = new AbortController();
		modelsInFlight = run;
		try {
			// An edit already invalidated its own catalog. Only an explicit Refresh
			// should force every endpoint past its cache.
			const rows = await ctx.model.availableModels({ refresh: force && scope === 'all', reuseLocal: scope !== 'all', signal: run.signal });
			if (!run.signal.aborted && panelReady && panel) {
				lastModels = rows;
				modelsAt = Date.now();
				void panel.webview.postMessage({ type: 'models', models: lastModels });
			}
		} catch (error) {
			if (!run.signal.aborted) {
				void panel?.webview.postMessage({ type: 'error', message: describe(error) });
			}
		} finally {
			if (modelsInFlight === run) {
				modelsInFlight = undefined;
			}
		}
	};

	/**
	 * The last status snapshot, kept so every state push can carry it: a row whose key was already
	 * read must not fall back to "unknown" just because a settings write rebuilt the list.
	 */
	let statusRows = new Map<string, ProviderStatusRow>();
	/** The newest status run; an older one may not post once a newer one started. */
	let statusRun: AbortController | undefined;
	const stopProbe = (): void => {
		statusRun?.abort();
		statusRun = undefined;
	};
	let statusTimer: NodeJS.Timeout | undefined;
	/** The endpoint set the last probe saw: a settings write that changes none of it costs no probe. */
	let lastProviderSignature = '';

	/** Include wire, paths and headers without retaining a second copy of private settings. */
	const providerSignature = (entries = ctx.settings.providers()): string =>
		createHash('sha256').update(JSON.stringify([ctx.host.workspace(), entries])).digest('hex');

	const panelConfig = (config: Config) => ({
		...modelFacts(ctx, config),
		mode: config.mode,
		approval: config.approval,
		dangerousCommands: config.dangerousCommands,
		approvalResponse: config.approvalResponse,
		network: config.network,
		sandboxMode: config.sandboxMode,
		scratchCleanup: config.scratchCleanup,
		scratchRetainDays: config.scratchRetainDays,
		workingDirectory: config.workingDirectory,
		commandTimeout: config.commandTimeout,
		commandTimeoutOverride: config.commandTimeoutOverride,
		planDirectory: config.planDirectory,
		denyReadPaths: config.denyReadPaths,
		budget: config.budget,
		subagentBudget: config.subagentBudget,
		subagentBudgetMode: config.subagentBudgetMode,
		subagentConcurrency: config.subagentConcurrency,
		orchestrationMode: config.orchestrationMode,
		backgroundNotifications: config.backgroundNotifications,
		displayForm: config.displayForm,
		toolCard: config.toolCard,
		autoCollapseProcess: config.autoCollapseProcess,
		promptFoldLines: config.promptFoldLines,
		contextForm: config.contextForm,
		reasoningEffort: config.reasoningEffort,
		contextWindow: config.contextWindow,
		compactionHeadroom: config.compactionHeadroom,
		compactionRetainPercent: config.compactionRetainPercent,
		questionNotification: config.questionNotification,
		excludeComonadFromReview: config.excludeComonadFromReview,
		excludeGitignoredFromReferences: config.excludeGitignoredFromReferences,
		excludeComonadFromReferences: config.excludeComonadFromReferences,
		grepMaxHits: config.grepMaxHits,
		chatWindow: config.chatWindow,
		allowFullAccess: config.allowFullAccess,
		budgetUsd: config.budgetUsd,
		skills: config.skills,
		instructions: config.instructions,
		memory: config.memory,
		checkpoints: config.checkpoints,
		model: config.model,
		modelRoutes: config.modelRoutes,
		permissions: config.permissions,
		subagents: config.subagents,
	});

	const pushState = (requestId?: SettingsGuestMessage['requestId'], initial = false): void => {
		if (!panel || !panelReady) {
			return;
		}
		const config = ctx.settings.get();
		const user = ctx.settings.getForScope('user');
		const layers = ctx.host.layers();
		const session = ctx.sessions.displayActive();
		const sessionConfig = session ? ctx.settings.get(session) : undefined;
		observeSession(session, sessionConfig);
		const scope = scopeState(undefined, session);
		const entries = providersOf(config);
		const workspaceConfig = panelConfig(config);
		// One walk of the plugin tree answers every question the panel asks about it.
		const dependencies = pluginDependencies();
		void panel.webview.postMessage({
			type: 'state',
			requestId,
			selectedScope: panelScopeName,
			providerLayers: ctx.settings.providerLayers(),
			providerIssues: ctx.settings.providerIssues(),
			sessionConfig: sessionConfig ? panelConfig(sessionConfig) : null,
			sessionAvailable: Boolean(session),
			sessionTitle: session?.title ?? '',
			session: session ? {
				id: session.id,
				title: session.title,
				overrides: Object.keys(ctx.settings.sessionOverlay(session)),
				revision: sessionRevision,
			} : null,
			sessionKeys: [...SESSION_KEYS],
			config: workspaceConfig,
			// The provider editor reads these two scopes. Keep catalogs and custom
			// headers out of the duplicate chat and generic configuration snapshots.
			layerConfigs: {
				user: { ...panelConfig(user), providers: user.providers },
				workspace: { ...workspaceConfig, providers: config.providers },
			},
			layerKeys: { user: Object.keys(layers.user), workspace: Object.keys(layers.workspace) },
			// MCP is a whole-key override. Only a deliberate copy should cross this boundary.
			mcpLayers: { user: layers.user.mcpServers ?? {}, workspace: layers.workspace.mcpServers ?? {} },
			subagents: {
				grants: config.subagents,
				agents: ctx.catalog.agents.map((agent) => {
					const grant = subagentGrant(config, agent);
					const listed = agent.tools ?? [];
					return {
						name: agent.id,
						title: agent.title,
						description: agent.description,
						builtin: agent.builtin === true,
						capabilities: agent.capabilities,
						network: agent.network,
						risk: agent.risk,
						budget: agent.budget ?? {},
						tools: listed,
						canFiles: listed.some((name) => {
							const tool = ctx.tools.get(name);
							return tool?.capability === 'rw' && tool.trackedWrite === true;
						}),
						canTest: listed.some((name) => ctx.tools.get(name)?.capability === 'shell_test'),
						defaultGrant: subagentGrant({ subagents: {} }, agent),
						files: grant.files,
						test: grant.test,
					};
				}),
			},
			plugins: {
				rows: dependencies,
				dependencies,
				project: String(pluginHost()?.projectFile ?? ''),
				user: String(pluginHost()?.userFile ?? ''),
				// Not shown as a row any more, but the toggle/uninstall buttons need to know a write
				// has a file to land in.
				writable: String(pluginHost()?.patchFile ?? ''),
				trusted: Boolean(ctx.host.trusted()),
			},
			labels: {
				modes: MODE_LABELS,
				approvals: APPROVAL_LABELS,
				dangerous: DANGER_LABELS,
				approvalResponses: APPROVAL_RESPONSE_LABELS,
				sandboxes: SANDBOX_LABELS,
				scratchCleanups: { manual: 'Manual', 'on-open': 'On open' },
				displays: DISPLAY_LABELS,
				toolCards: TOOL_CARD_LABELS,
				contexts: CONTEXT_LABELS,
			},
			// The guest retains the listing between pushes. Send it once per document,
			// then only send updates through 'models' or an explicit clear on invalidation.
			...(initial || !lastModels.length ? { models: lastModels } : {}),
			endpoints: entries.map((entry) => ({
				id: entry.id,
				definitionId: definitionIdOf(entry),
				providerLabel: providerLabelFor(definitionIdOf(entry)),
				base: entry.base,
				model: entry.model ?? '',
				origin: entry.origin ?? 'user',
			})),
			definitions: ctx.model.definitions().map((def) => ({
				id: def.id,
				label: providerLabelFor(def.id),
				baseURL: def.baseURL ?? '',
				wires: Object.keys(def.wires),
			})),
			// The status snapshot travels with the rows it describes, so the two can never disagree
			// and a fresh row is rendered as "checking…" rather than as a healthy unknown.
			providerStatus: entries.flatMap((entry) => {
				const row = statusRows.get(entry.id);
				return row ? [row] : [];
			}),
			mcpServers: config.mcpServers,
			mcp: ctx.mcp.status(),
			tools: ctx.tools.all().map((tool) => ({
				name: tool.name,
				capability: tool.capability,
				network: tool.needsNetwork,
				workspace: tool.needsWorkspace,
				description: tool.description,
			})),
			workspace: config.workingDirectory,
			home: ctx.settings.home(),
			settingsFiles: { user: scope.userFile, workspace: scope.workspaceFile },
			folderOpen: scope.folderOpen,
			trusted: scope.trusted,
			environment: { remote: ctx.host.remoteName() ?? '', sandbox: ctx.host.sandboxKind() },
			localProviders: ctx.model.localProviders(),
			localModelHost: ctx.model.localStatus(),
		});
		void refreshModels();
	};

	/**
	 * The one way a state is pushed. A single action lands as two or three events — the answer to the
	 * message, `settings/changed`, `tools/changed` — and each of them used to rebuild and resend the
	 * whole state; they collapse into one push here. Never cancelled, only pushed later.
	 */
	let pushTimer: NodeJS.Timeout | undefined;
	const schedulePush = (): void => {
		if (!panelReady) {
			return;
		}
		clearTimeout(pushTimer);
		pushTimer = setTimeout(() => {
			pushTimer = undefined;
			pushState();
		}, 50);
	};

	/**
	 * The layout editor's data: Comonad's blocks (their order, switch, editable prefix and generated
	 * body) and every tool definition with its order/switch. Read on demand — it reads instruction
	 * files and memory from disk — so the tab asks for it rather than waiting for a state push.
	 */
	const promptsSlice = async (scope: SettingsTarget): Promise<Record<string, unknown>> => {
		const session = ctx.sessions.active();
		const live = ctx.settings.get();
		const editing = scope === 'user' ? ctx.settings.getForScope(scope) : live;
		// The pane answers "what would the next turn carry": the active chat's effective policy,
		// including its Session scope.
		const policy = session ? ctx.agent.policyFor(session) : undefined;
		const effective = session && policy ? { ...session, policy } : undefined;
		const visible = new Set(effective && policy ? ctx.tools.visible(policy).map((tool) => tool.name) : []);
		const blocks = effective ? await ctx.agent.promptBlocks(effective) : [];
		const byId = new Map(blocks.map((block) => [block.id, block]));
		const layout = editing.prompts;
		const toolsBlockEnabled = live.prompts.find((entry) => entry.id === COMONAD_BLOCK.tools)?.enabled !== false;

		const comonadRow = (id: ComonadBlockId, enabled: boolean, order: number): Record<string, unknown> => {
			const block = byId.get(id);
			const setting = layout.find((entry) => entry.id === id);
			return {
				id,
				name: block?.name ?? COMONAD_BLOCKS.find((entry) => entry.id === id)?.name ?? id,
				prefix: setting?.prefix ?? DEFAULT_BLOCK_PREFIX[id],
				defaultPrefix: DEFAULT_BLOCK_PREFIX[id],
				body: block?.body ?? '',
				text: block?.text ?? '',
				tokens: block ? estimateTokens(block.text) : 0,
				placement: block?.placement ?? 'system',
				enabled,
				order,
			};
		};
		const comonad = layout.map((entry, index) => comonadRow(entry.id, entry.enabled, index));

		const mode = policy ? (MODE_LABELS[policy.workMode] ?? policy.workMode).split(' — ')[0] : '';
		// The checkbox and order are editable settings. Availability describes the current chat,
		// including the runtime's host restrictions, which must never be written into either file.
		const liveTools = new Map(ctx.tools.layout().map(({ tool, enabled }) => [tool.name, enabled]));
		const tools = mergeToolLayout(ctx.tools.all(), editing.toolPrompts).map(({ tool, enabled }, order) => {
			const policyOffered = visible.has(tool.name);
			const offered = policyOffered && toolsBlockEnabled;
			const reason = !liveTools.get(tool.name)
				? 'disabled for the current chat'
				: !toolsBlockEnabled
					? 'the Tools block is off'
					: policyOffered
						? undefined
						: !policy
							? 'no active chat'
							: !capabilityAllowed(tool.capability, policy)
								? `not in ${mode} mode`
								: tool.needsNetwork && !policy.network
									? 'network is off'
									: tool.needsWorkspace && !policy.workingDirectory.trim()
										? 'no workspace'
										: unavailableInSandbox(tool, policy)
											? `not available under ${policy.sandboxMode}`
											: 'not offered';
			return {
				name: tool.name,
				capability: tool.capability,
				network: tool.needsNetwork,
				workspace: tool.needsWorkspace,
				description: tool.description,
				parameters: tool.parameters,
				visible: offered,
				reason,
				enabled,
				order,
				// What travels with every request is the whole definition, parameter schema included — the
				// panel counts the same thing the context budget does, not just the prose.
				tokens: estimateTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })),
			};
		});
		return {
			sessionId: session?.id ?? null,
			chat:
				session && policy
					? {
							title: session.title,
							mode: MODE_LABELS[policy.workMode] ?? policy.workMode,
							approval: APPROVAL_LABELS[policy.approval] ?? policy.approval,
							dangerous: DANGER_LABELS[policy.dangerousCommands] ?? policy.dangerousCommands,
							approvalResponse: APPROVAL_RESPONSE_LABELS[policy.approvalResponse] ?? policy.approvalResponse,
							sandbox: SANDBOX_LABELS[policy.sandboxMode] ?? policy.sandboxMode,
						}
					: null,
			toolsBlockEnabled,
			comonad,
			tools,
			defaults: {
				comonad: defaultPromptLayout(),
				tools: ctx.tools.all().map((tool) => ({ name: tool.name })),
			},
		};
	};

	/**
	 * Read every provider's credential, then ask every endpoint for its models, and hand the rows to
	 * the panel. Touches no settings, so no state push — a completion here must never re-arm the push
	 * that clears the table.
	 *
	 * Two phases, because the two halves cost wildly different things: the keychain is local and
	 * instant, the model listing is a network round trip per endpoint. Posting the credential first is
	 * what makes a provider that was just added light up in the same frame as its row, instead of
	 * waiting out every other endpoint's probe.
	 */
	const probeProviders = async (run: AbortController): Promise<void> => {
		const entries = ctx.settings.providers();
		lastProviderSignature = providerSignature(entries);
		const postRows = (rows: ProviderStatusRow[]): void => {
			void panel?.webview.postMessage({ type: 'providerStatus', rows });
		};

		const keyed = await Promise.all(
			entries.map(async (entry) => ({ entry, info: await ctx.model.keyInfo(entry.id) })),
		);
		if (!panel || run !== statusRun) {
			return;
		}
		const credentials = keyed.map(({ entry, info }) => providerStatusRow(entry, info, undefined, statusRows.get(entry.id)));
		// Keep the snapshot current even mid-probe: a state push landing now carries the credential
		// that was just read, and only the listing half is still unknown.
		statusRows = new Map(credentials.map((row) => [row.id, row]));
		postRows(credentials);

		// Share listings with the menu. Deliver each completed group without waiting for
		// the slowest provider, and stop queuing work for an obsolete panel.
		let next = 0;
		let scheduled = false;
		await Promise.all(Array.from({ length: Math.min(4, keyed.length) }, async () => {
			while (run === statusRun && next < keyed.length) {
				const { entry, info } = keyed[next++]!;
				const probe = await ctx.model.probeModels(entry.id, run.signal);
				if (!panel || run !== statusRun) {
					return;
				}
				statusRows.set(entry.id, providerStatusRow(entry, info, probe));
				if (!scheduled) {
					scheduled = true;
					queueMicrotask(() => {
						scheduled = false;
						if (run === statusRun) {
							postRows([...statusRows.values()]);
						}
					});
				}
			}
		}));
	};

	// Never put network I/O in the serialized settings edit queue. A newer probe or
	// panel disposal supersedes both late results and late errors.
	const postProviderStatus = (): void => {
		if (!panel || !panelReady) {
			return;
		}
		stopProbe();
		const run = new AbortController();
		statusRun = run;
		void probeProviders(run).catch(error => {
			if (run === statusRun) {
				void panel?.webview.postMessage({ type: 'error', message: describe(error) });
			}
		});
	};

	/** Coalesce the writes one action makes into a single probe. */
	const scheduleProviderStatus = (force = false): void => {
		if (!panelReady) {
			return;
		}
		const run = statusRun;
		clearTimeout(statusTimer);
		statusTimer = setTimeout(() => {
			statusTimer = undefined;
			// A panel action may already have probed what this wake-up was queued for: the run sets
			// the signature, so a match means nothing is left to read.
			if (run !== statusRun || (!force && providerSignature() === lastProviderSignature)) {
				return;
			}
			postProviderStatus();
		}, 150);
	};

	// File watchers can run after a modal closes. Read the target file at the
	// gesture, and again before a delayed operation commits. A sanitized map
	// can omit invalid siblings, which must never be lost by a row action.
	const providerFile = (scope: SettingsScope) => {
		if (scope === 'workspace' && (!ctx.settings.workspace() || !ctx.settings.trusted())) {
			throw new Error('A trusted workspace is required for this setting.');
		}
		const file = ctx.host.settingsPath(scope);
		const latest = readSettings(file);
		const { providers, errors } = sanitizeProviderLayer(latest.data.providers, `${scope}.providers`);
		const raw = (latest.data.providers ?? {}) as Record<string, unknown>;
		if (!file || latest.error || errors.length || Object.keys(raw).length !== Object.keys(providers).length) {
			throw new Error(`Open ${settingsDisplayPath(file, homedir()) || 'the settings file'} and repair invalid or duplicate provider entries before continuing.`);
		}
		return { scope, file, providers, raw };
	};

	// Order affects the Auto model choice, but object equality ignores it.
	const sameProviders = (expected: unknown, stored: Record<string, unknown>): boolean =>
		expected !== null && typeof expected === 'object' &&
		isDeepStrictEqual(Object.keys(expected), Object.keys(stored)) && isDeepStrictEqual(expected, stored);

	const checkProviderBaseline = (scope: SettingsScope, baseJson: string | undefined) => {
		const target = providerFile(scope);
		let expected: unknown;
		try {
			expected = baseJson && JSON.parse(baseJson);
		} catch {
			// A parse error can contain an excerpt of private configuration.
		}
		if (!sameProviders(expected, JSON.parse(JSON.stringify(target.providers)))) {
			throw new Error('Provider settings changed on disk. Review the current file before saving again.');
		}
		return target;
	};

	// Check inherited providers against their source file too. The same URL
	// in a different workspace or in a new override is a different target.
	const checkedProvider = (
		id: string, scope: SettingsScope, base: string | undefined, previous?: { file: string; entry: ProviderEntry },
	) => {
		const target = providerFile(scope);
		const owner = scope === 'workspace' && !Object.hasOwn(target.providers, id) ? providerFile('user') : target;
		const entry = ctx.settings.getForScope(scope).providers[id];
		if (!base || !entry || entry.base !== base || entry.origin !== owner.scope ||
			!isDeepStrictEqual(withoutOrigin(entry), owner.providers[id]) ||
			(previous && (previous.file !== target.file || !isDeepStrictEqual(previous.entry, entry)))) {
			throw new Error('This provider changed. Review it in Models before retrying.');
		}
		return { ...target, entry };
	};

	// Keep the original keys, order and untouched rows (including optional
	// fields the normalizer does not re-emit). Only change the selected ID.
	const writeProvider = async (target: ReturnType<typeof providerFile>, id: string, value: ProviderEntry | null | undefined) => {
		if (target.scope === 'workspace' && !Object.hasOwn(target.providers, id) && value?.headers) {
			// Creating an override from a User row also copies its custom HTTP
			// headers. Even a change to just keyEnv can otherwise disclose them.
			const owner = panel;
			const inherited = providerFile('user').providers[id];
			const answer = await vscode.window.showWarningMessage(
				`Write custom headers for "${id}" to Workspace settings?`,
				{ modal: true, detail: `Headers can contain private values. Others may have access to ${target.file}.` },
				'Create override',
			);
			if (answer !== 'Create override' || panel !== owner) {
				throw new Error('Workspace override cancelled. No headers were copied.');
			}
			const current = providerFile(target.scope);
			if (target.file !== current.file || !sameProviders(target.raw, current.raw) ||
				!isDeepStrictEqual(inherited, providerFile('user').providers[id])) {
				throw new Error('Provider settings changed while confirming. Review the current file before saving again.');
			}
		}
		const providers = { ...target.raw };
		const key = Object.keys(providers).find(name => name.trim().toLowerCase() === id) ?? id;
		if (value === undefined) {
			delete providers[key];
		} else {
			providers[key] = value;
		}
		const checked = sanitizeProviderLayer(providers, `${target.scope}.providers`);
		if (checked.errors.length) {
			throw new Error(checked.errors.join('\n'));
		}
		await ctx.settings.updateMany({ providers }, target.scope);
	};
	const endpointLabel = (entry: ProviderEntry, scope: SettingsScope): string => {
		const url = new URL(entry.base);
		// Query values can contain credentials. Identify the host and path only.
		return `${scope} · ${entry.id} · ${url.origin}${url.pathname}`;
	};

	const handle = async (message: SettingsGuestMessage): Promise<void> => {
		if (!panel) {
			return;
		}
		const source = panel;
		const reply = (payload: SettingsHostMessage): void => {
			if (panel === source) {
				void source.webview.postMessage({ ...payload, requestId: message.requestId });
			}
		};
		try {
			switch (message.type) {
				case 'refresh':
					// A refresh is the user asking the endpoints again, so skip the cached model lists.
					void refreshModels(true);
					pushState();
					return;
				case 'ready':
					panelReady = true;
					pushState(undefined, true);
					if (initialLocation) {
						reply({ ...initialLocation, type: 'navigate', scope: panelScopeName });
						initialLocation = undefined;
					}
					// The first paint has no status yet; read the credentials now rather than making the
					// user press List models to see where each key comes from.
					postProviderStatus();
					return;
				case 'listDirs':
					reply({ type: 'dirs', ...listDirs(String(message.path ?? '')) });
					return;
				case 'selectScope':
					selectScope(panelScope(message.scope));
					pushState(message.requestId);
					return;
				case 'resetSession':
					writeSession(sessionTarget(message));
					reply({ type: 'ok', message: 'Cleared the settings overrides for this chat.' });
					break;
				case 'resetSetting': {
					const { scope, key } = message;
					if (scope === 'session') {
						if (!(SESSION_KEYS as readonly string[]).includes(key)) {
							throw new Error('This setting cannot be changed for one chat.');
						}
						writeSession(sessionTarget(message), { [key]: undefined });
					} else {
						if ((scope !== 'user' && scope !== 'workspace') || key === 'providers' || !(CONFIG_KEYS as readonly string[]).includes(key)) {
							throw new Error('Unknown setting or scope.');
						}
						await ctx.settings.updateMany({ [key]: undefined }, scope);
						if (key === 'mcpServers') {
							reply(await mcpResult(scope));
							break;
						}
					}
					reply({ type: 'ok', message: `${key} now inherits its value.` });
					break;
				}
				case 'close':
					panel.dispose();
					return;
				case 'saveAgent':
					await apply(message.config ?? {}, panelScope(message.scope), message);
					reply({ type: 'ok', message: 'Settings saved.' });
					break;
				case 'cleanScratch': {
					const result = ctx.scratch.clean();
					const trees = `${result.removed} scratch tree${result.removed === 1 ? '' : 's'}`;
					reply({
						type: 'ok',
						message: `Removed ${trees}${result.skipped ? ` (skipped ${result.skipped})` : ''}.`,
					});
					break;
				}
				case 'saveSubagents': {
					const scope = fileScope(message.scope);
					const current = ctx.settings.getForScope(scope).subagents;
					const grants = sanitizeSubagentGrants({ ...current, ...sanitizeSubagentGrants(message.subagents) });
					await ctx.settings.update('subagents', grants, scope);
					reply({ type: 'ok', message: 'Subagent permissions saved.' });
					break;
				}
				case 'openLocalModels':
					await vscode.commands.executeCommand('comonad.openLocalModelSettings', message.id);
					break;
				case 'reconnectLocal': {
					const ok = await ctx.model.reconnectLocalHost();
					reply({
						type: ok ? 'ok' : 'error',
						message: ok
							? 'Comonad Local reconnected.'
							: 'Comonad Local is still unreachable — check that the extension is installed on this machine.',
					});
					break;
				}
				case 'configureModel': {
					const scope = fileScope(message.scope);
					const saved = await vscode.commands.executeCommand<ProviderSave>('comonad.configureModel', { scope });
					if (!saved || panel !== source) {
						return;
					}
					// The selected default may still point to another endpoint. Open only what was saved.
					pushState();
					if (scope === panelScopeName) {
						reply({ type: 'editProvider', id: saved.providerId, scope });
					}
					postProviderStatus();
					break;
				}
				case 'saveProvider': {
					const raw = message.entry;
					if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
						reply({ type: 'error', message: 'A provider entry is required.' });
						return;
					}
					const id = String((raw as { id?: unknown }).id ?? '').trim().toLowerCase();
					const scope = fileScope(message.scope);
					const target = checkProviderBaseline(scope, message.baseJson);
					const result = sanitizeProviderLayer({ [id]: raw }, `${scope}.providers`);
					if (result.errors.length || !result.providers[id] || result.providers[id] === null) {
						const prefix = `${scope}.providers.${id}.`;
						const problem = result.errors.find(error => error.startsWith(prefix));
						reply({
							type: 'error',
							field: problem?.slice(prefix.length).split(/[.:]/, 1)[0],
							message: result.errors.join('\n') || 'The provider entry could not be saved.',
						});
						return;
					}
					await writeProvider(target, id, result.providers[id]);
					pushState();
					reply({ type: 'ok', message: `${id}: provider saved.` });
					postProviderStatus();
					break;
				}
				case 'setProviderKey': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const original = checkedProvider(id, scope, message.base);
					const { entry } = original;
					const answer = await vscode.window.showInputBox({
						prompt: `Set API key · ${endpointLabel(entry, scope)} · Stored in VS Code`,
						password: true,
						ignoreFocusOut: true,
					});
					if (answer === undefined) {
						return;
					}
					if (!answer.trim()) {
						reply({ type: 'error', message: 'The API key was empty; nothing was stored.' });
						return;
					}
					if (panel !== source) {
						return;
					}
					checkedProvider(id, scope, entry.base, original);
					await ctx.model.setSecret(id, answer.trim(), entry.base, scope);
					reply({ type: 'ok', message: `${id}: key saved.` });
					postProviderStatus();
					break;
				}
				case 'deleteProvider': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const original = checkedProvider(id, scope, message.base);
					const { entry } = original;
					const owned = Object.hasOwn(original.providers, id);
					const answer = await vscode.window.showWarningMessage(
						owned
							? `Delete provider "${id}" from ${scope} settings?`
							: `Disable inherited provider "${id}" in ${scope} settings?`,
						{ modal: true },
						owned ? 'Delete' : 'Disable',
					);
					if (!answer || panel !== source) {
						return;
					}
					const target = checkedProvider(id, scope, entry.base, original);
					await writeProvider(target, id, owned ? undefined : null);
					reply({ type: 'ok', message: `${id}: provider removed from this scope.` });
					postProviderStatus();
					break;
				}
				case 'saveProviders': {
					let parsed: unknown;
					try {
						parsed = JSON.parse(String(message.json ?? '')) as unknown;
					} catch {
						reply({ type: 'error', message: 'Providers must be a JSON object.' });
						return;
					}
					const scope = fileScope(message.scope);
					checkProviderBaseline(scope, message.baseJson);
					const result = sanitizeProviderLayer(parsed, `${scope}.providers`);
					if (result.errors.length) {
						reply({ type: 'error', message: result.errors.join('\n') });
						return;
					}
					if (Object.keys(parsed as object).length !== Object.keys(result.providers).length) {
						throw new Error('Provider IDs must be unique, including case and whitespace differences.');
					}
					await ctx.settings.update('providers', result.providers, scope);
					pushState();
					reply({
						type: 'ok',
						message: `Provider overrides updated in ${settingsDisplayPath(ctx.host.settingsPath(scope), homedir())}.`,
					});
					postProviderStatus();
					break;
				}
				case 'saveRoutes': {
					const scope = fileScope(message.scope);
					const config = ctx.settings.getForScope(scope);
					const routes = (message.routes ?? {}) as Record<string, unknown>;
					const remote = new Set(providersOf(config).map(entry => entry.id));
					const local = new Set(ctx.model.localProviders().map(entry => entry.id));
					const clean = { ...config.modelRoutes };
					for (const key of ['compaction', 'softRoute', 'hook', 'dangerReview'] as const) {
						if (!Object.hasOwn(routes, key)) {
							continue;
						}
						const value = routes[key];
						if (typeof value !== 'string' || !value.trim()) {
							delete clean[key];
							continue;
						}
						const ref = value.trim();
						// Editing a different route must not erase (or reject) an unchanged offline endpoint.
						if (ref === clean[key]) {
							continue;
						}
						const { providerId, scope: modelScope } = parseModelRef(ref);
						const known = modelScope === 'local' ? local : remote;
						if (providerId !== undefined && !known.has(providerId)) {
							throw new Error(`${key}: unknown ${modelScope ?? 'remote'} provider "${providerId}".`);
						}
						clean[key] = ref;
					}
					await ctx.settings.update('modelRoutes', clean, scope);
					reply({ type: 'ok', message: 'Model routing saved.' });
					break;
				}
				case 'probeProviders':
					// No settings changed: answer with rows only, and skip the fall-through schedulePush.
					postProviderStatus();
					return;
				case 'forgetKey': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const original = checkedProvider(id, scope, message.base);
					const { entry } = original;
					const answer = await vscode.window.showWarningMessage(
						`Forget API key · ${endpointLabel(entry, scope)}? All providers sharing this endpoint in this scope will lose the saved key.`,
						{ modal: true },
						'Forget',
					);
					if (answer !== 'Forget' || panel !== source) {
						return;
					}
					checkedProvider(id, scope, entry.base, original);
					await ctx.model.forgetSecret(id, scope, entry.base);
					reply({ type: 'ok', message: `${id}: ${scope} key forgotten.` });
					postProviderStatus();
					break;
				}
				case 'disableProvider': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const original = checkedProvider(id, scope, message.base);
					const { entry } = original;
					const info = await ctx.model.keyInfo(id);
					if (panel !== source) {
						return;
					}
					let forget = false;
					if (info.stored && info.storedScope === scope) {
						const answer = await vscode.window.showWarningMessage(
							`Disable ${endpointLabel(entry, scope)} and forget the key shared by this endpoint?`,
							{ modal: true },
							'Disable and forget',
							'Disable and keep key',
						);
						if (!answer || panel !== source) {
							return;
						}
						forget = answer === 'Disable and forget';
					}
					const target = checkedProvider(id, scope, entry.base, original);
					await writeProvider(target, id, null);
					if (forget && panel === source) {
						const saved = providerFile(scope);
						if (saved.file !== target.file || saved.providers[id] !== null) {
							throw new Error('Provider changed after disabling. The API key was kept.');
						}
						await ctx.model.forgetSecret(id, scope, entry.base);
					}
					reply({ type: 'ok', message: `${id}: disabled in ${scope} settings.` });
					postProviderStatus();
					break;
				}
				case 'resetProvider': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const target = providerFile(scope);
					if (!Object.hasOwn(target.providers, id) || !isDeepStrictEqual(message.expected, target.providers[id])) {
						throw new Error('This provider changed. Review its current override in Models before removing it.');
					}
					await writeProvider(target, id, undefined);
					reply({ type: 'ok', message: `${id}: override removed from ${scope} settings.` });
					postProviderStatus();
					break;
				}
				case 'setKeySource': {
					// Both a keychain key and an env var exist: the endpoint records which wins.
					const id = String(message.id ?? '');
					const source = message.source === 'env' ? 'env' : 'keychain';
					const scope = fileScope(message.scope);
					const target = checkedProvider(id, scope, message.base);
					await writeProvider(target, id, { ...withoutOrigin(target.entry), keySource: source });
					reply({ type: 'ok', message: `${id}: key now comes from ${source === 'env' ? 'the environment' : 'the keychain'}.` });
					postProviderStatus();
					break;
				}
				case 'editKeyEnv': {
					// The key chip opens a prompt: the env var name(s) this provider reads.
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const original = checkedProvider(id, scope, message.base);
					const { entry } = original;
					const definition = ctx.model.definitions().find((row) => row.id === definitionIdOf(entry));
					const effective = entry.keyEnv ?? definition?.keyEnv ?? '';
					const current = Array.isArray(effective) ? effective.join(', ') : effective;
					const answer = await vscode.window.showInputBox({
						prompt: `${id}: environment variable(s) holding the key, comma separated — empty uses the definition's default`,
						value: current,
						ignoreFocusOut: true,
					});
					if (answer === undefined || panel !== source) {
						return;
					}
					const names = answer.split(',').map((name) => name.trim()).filter(Boolean);
					const target = checkedProvider(id, scope, entry.base, original);
					const keyEnv = names.length ? (names.length === 1 ? names[0] : names) : null;
					await writeProvider(target, id, { ...withoutOrigin(entry), keyEnv });
					reply({
						type: 'ok',
						message: names.length ? `${id}: keyEnv = ${names.join(', ')}.` : `${id}: keyEnv cleared — using the definition's default.`,
					});
					postProviderStatus();
					break;
				}
				case 'saveMcp': {
					const scope = fileScope(message.scope);
					let parsed: unknown;
					let base: unknown;
					try {
						parsed = JSON.parse(String(message.json ?? ''));
						base = message.baseJson === undefined ? undefined : JSON.parse(message.baseJson);
					} catch {
						throw new Error('MCP servers must be a JSON object.');
					}
					const servers = sanitizeMcpServers(parsed);
					if (scope === 'workspace' && (!ctx.settings.workspace() || !ctx.settings.trusted())) {
						throw new Error('Open a trusted workspace to edit its MCP servers.');
					}
					if (base !== undefined) {
						// The filesystem watcher can lag behind an external edit. Check the actual file
						// immediately before writing, and never echo header or environment values.
						const latest = readSettings(ctx.host.settingsPath(scope));
						if (latest.error || !isDeepStrictEqual(base, latest.data.mcpServers ?? {})) {
							throw new Error('MCP settings changed on disk. Review the saved version before retrying.');
						}
					}
					await ctx.settings.update('mcpServers', servers, scope);
					reply(await mcpResult(scope));
					break;
				}
				case 'reloadMcp':
					reply(await mcpResult());
					break;
				case 'plugins': {
					if (message.action === 'reload') {
						await pluginHost()?.reconcile();
					} else if (message.action === 'toggle') {
						await pluginHost()?.set(String(message.id ?? ''), { disabled: Boolean(message.disabled) });
					} else if (message.action === 'install') {
						await installPlugin();
					} else if (message.action === 'uninstall') {
						await uninstallPlugin(String(message.id ?? ''));
					}
					break;
				}
				case 'pluginTree': {
					// The chain is text the client prints as it is: the panel has the whole list already.
					reply({ type: 'pluginTree', id: String(message.id ?? ''), text: pluginTree(pluginNodes(), String(message.id ?? '')) });
					return;
				}
				case 'prompts': {
					const scope = panelScope(message.scope ?? panelScopeName);
					reply({ type: 'prompts', scope, prompts: await promptsSlice(scope) });
					break;
				}
				case 'inspectPrompts': {
					const session = ctx.sessions.active();
					const preview = session ? await ctx.agent.promptPreview(session.id) : { sessionId: '', messages: [], tools: [], tokens: 0 };
					reply({ type: 'inspectPrompts', preview, refreshedAt: Date.now() });
					break;
				}
				case 'savePrompts': {
					const scope = fileScope(message.scope);
					const prompts = parsePromptLayout(message.prompts);
					await ctx.settings.update('prompts', prompts, scope);
					reply({ type: 'prompts', scope, prompts: await promptsSlice(scope), saved: 'prompts' });
					break;
				}
				case 'saveTools': {
					const scope = fileScope(message.scope);
					const nextTools = parseToolLayout(message.toolPrompts);
					// A tool that is temporarily unregistered keeps its saved place and switch: the editor
					// only knows the tools loaded right now, so anything it did not mention is carried over.
					const seen = new Set(nextTools.map((entry) => entry.name));
					for (const [index, entry] of ctx.settings.getForScope(scope).toolPrompts.entries()) {
						if (!seen.has(entry.name)) {
							nextTools.splice(index, 0, entry);
							seen.add(entry.name);
						}
					}
					await ctx.settings.update('toolPrompts', nextTools, scope);
					reply({ type: 'prompts', scope, prompts: await promptsSlice(scope), saved: 'tools' });
					break;
				}
				case 'openConfig': {
					const scope = fileScope(message.scope);
					const file = ctx.host.settingsPath(scope);
					if (!file) {
						throw new Error('Open a workspace folder before using workspace settings.');
					}
					if (scope === 'workspace' && !ctx.host.trusted()) {
						throw new Error('Trust this workspace before using workspace settings.');
					}
					ensureSettingsFile(file);
					const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
					await vscode.window.showTextDocument(document, { preview: false });
					return;
				}
			}
		} catch (error) {
			reply({ type: 'error', message: describe(error) });
		}
		schedulePush();
	};

	/** Reveal the panel. */
	const open = (initialScope?: SettingsTarget, location?: SettingsLocation): void => {
		if (location?.sessionId && location.sessionId !== ctx.sessions.active()?.id) {
			void vscode.window.showWarningMessage('The active chat changed. Reopen settings from the intended chat.');
			return;
		}
		if (panel) {
			panel.reveal();
			if (!panelReady) {
				if (initialScope || location) {
					initialLocation = location;
					panelScopeName = scopeState(initialScope).defaultScope;
				}
				return;
			}
			pushState();
			if (initialScope || location) {
				// Only change the host scope after the guest has resolved unsaved edits.
				void panel.webview.postMessage({ ...location, type: 'navigate', scope: initialScope || panelScopeName });
			}
			postProviderStatus();
			return;
		}
		const extensionUri = vscode.Uri.file(ctx.host.resourceRoot!);
		const first = scopeState(initialScope);
		initialLocation = location;
		panelScopeName = first.defaultScope;
		panel = vscode.window.createWebviewPanel('comonad.settings', 'Comonad Settings', vscode.ViewColumn.Active, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.file(join(extensionUri.fsPath, 'resources'))],
		});
		const owner = panel;
		panel.onDidDispose(() => {
			if (panel !== owner) {
				return;
			}
			clearTimeout(pushTimer);
			clearTimeout(statusTimer);
			stopProbe();
			stopListing();
			sessionRevision++;
			panelReady = false;
			panel = null;
		});
		panel.webview.onDidReceiveMessage((message: unknown) => {
			if (isSettingsGuestMessage(message)) {
				queue = queue.then(() => panel === owner ? handle(message) : undefined);
			}
		});
		// Register first. The guest's ready message requests the one initial snapshot and
		// credential probe. A pre-ready push is otherwise lost by a newly created Webview.
		panel.webview.html = settingsDocument(panel.webview, extensionUri, first);
	};

	ctx.effect(() => () => {
		clearTimeout(pushTimer);
		clearTimeout(statusTimer);
		panel?.dispose();
	});
	ctx.on('settings/changed', () => {
		if (!panelReady) {
			modelsAt = 0;
			lastModels = [];
			statusRows.clear();
			return;
		}
		schedulePush();
		// A provider added through the chat menu, the command palette, the slash command or a hand
		// edit lands here, not in a handler of this panel. Only a change to the endpoint set costs a
		// probe — a mode, budget or UI switch must not send every endpoint to the network.
		if (providerSignature() === lastProviderSignature) {
			return;
		}
		modelsAt = 0;
		lastModels = [];
		stopProbe();
		statusRows.clear();
		scheduleProviderStatus();
	});
	ctx.on('tools/changed', schedulePush);
	ctx.on('plugins/changed', schedulePush);
	ctx.on('catalog/changed', schedulePush);
	// All three scopes show the active chat's effective values. Observe switches in every scope,
	// without repainting for each token of the same chat.
	const sessionChanged = (): void => {
		if (panelReady && observeSession()) {
			schedulePush();
		}
	};
	ctx.on('sessions/changed', sessionChanged);
	ctx.on('sessions/deleted', sessionChanged);
	// A saved key changes both the no-key markers and the lists each endpoint can now report. The
	// key is not part of the endpoint signature, so this wake-up may not be skipped.
	ctx.on('llm/keys-changed', () => {
		stopProbe();
		statusRows.clear();
		schedulePush();
		void refreshModels(true, 'remote');
		scheduleProviderStatus(true);
	});
	ctx.on('model/catalog-changed', () => {
		schedulePush();
		void refreshModels(true, 'remote');
	});
	// Merge the catalog the bridge has just published without requesting a second refresh.
	ctx.on('model/local-catalog-changed', () => {
		schedulePush();
		void refreshModels(true, 'local');
	});
	// A lease that expired and re-helloed changes the status card without changing the catalog;
	// repaint the state (not the model list) so "Connected" is never a stale claim.
	ctx.on('model/local-status-changed', schedulePush);

	registerCommand(ctx, 'comonad.openSettings', async (scope?: SettingsTarget, location?: SettingsLocation) => {
		const preparing = ctx.sessions.prepareActive();
		if (preparing) {
			await preparing;
		}
		open(scope, location);
	});
	registerCommand(ctx, 'comonad.reconnectLocalModelHost', async () => {
		const ok = await ctx.model.reconnectLocalHost();
		void vscode.window.showInformationMessage(
			ok ? 'Comonad: local model host reconnected.' : 'Comonad: local model host is still unreachable.',
		);
	});
	registerCommand(ctx, 'comonad.openLocalModelSettings', async (id?: string) => {
		try {
			await vscode.commands.executeCommand('comonad.local.openModelSettings', typeof id === 'string' ? id : undefined);
		} catch {
			void vscode.window.showWarningMessage('Comonad Local is not installed. Install the local model host extension first.');
		}
	});
	registerCommand(ctx, 'comonad.reloadMcp', async () => {
		await reconnectMcp();
		void vscode.window.showInformationMessage('Comonad: MCP servers reloaded.');
	});
	registerCommand(ctx, 'comonad.pickModel', (scope?: SettingsTarget, sessionId?: string | null) => pickModel(ctx, scope, sessionId));
	registerCommand(ctx, 'comonad.configureModel', (preset?: ProviderPreset) =>
		configureModel(ctx, preset, preset?.scope),
	);
}
settingsPanel.inject = ['host', 'settings', 'model', 'tools', 'mcp', 'sessions', 'agent', 'catalog', 'scratch'];

export async function pickModel(
	ctx: Context,
	scope: SettingsTarget = defaultModelScope(ctx),
	expectedSessionId?: string | null,
): Promise<boolean> {
	const session = ctx.sessions.active();
	const chatId = expectedSessionId === undefined ? session?.id ?? null : expectedSessionId;
	const fromChat = scope === 'session';
	const workspace = ctx.settings.workspace();
	const target = fromChat ? defaultModelScope(ctx) : fileScope(scope);
	const initial = fromChat ? ctx.settings.get(session).model : ctx.settings.getForScope(target).model;
	const checkTarget = () => {
		if (fromChat || expectedSessionId !== undefined) {
			assertModelTarget(ctx, chatId);
		}
		if (target === 'workspace' && (defaultModelScope(ctx) !== 'workspace' || workspace !== ctx.settings.workspace())) {
			throw new Error('Choose User or open a trusted workspace to change the model.');
		}
	};
	checkTarget();
	const choices = await ctx.model.availableModels({ refresh: true });
	checkTarget();
	const setup = ctx.model.setupChoices();
	const groups = groupModelChoices(choices);
	const auto = choices.find((choice) => choice.id === 'auto');
	const items: (vscode.QuickPickItem & { id: string })[] = [];
	const setupByDefinition = new Map<string, typeof setup>();
	for (const row of setup) {
		const list = setupByDefinition.get(row.providerId) ?? [];
		list.push(row);
		setupByDefinition.set(row.providerId, list);
	}
	const emit = (choice: (typeof choices)[number]): void => {
		items.push({
			label: `${choice.id === initial ? '$(check) ' : ''}${choice.needsKey ? '$(warning) ' : ''}${choice.label}`,
			description: choice.description,
			id: choice.id,
		});
	};
	for (const group of groups) {
		const host = group.scope === 'local' ? 'Local' : 'Workspace host';
		items.push({ kind: vscode.QuickPickItemKind.Separator, label: `${host} · ${group.providerLabel}`, id: '' });
		for (const choice of group.choices) {
			emit(choice);
		}
		// Setup rows supplied by the workspace host must not appear under a Local provider.
		if (group.scope === 'local') {
			continue;
		}
		for (const row of setupByDefinition.get(group.definitionId) ?? []) {
			items.push({ label: row.label, description: row.description, id: row.id });
			setupByDefinition.delete(group.definitionId);
		}
	}
	// Definitions that only offer setup (not configured yet) get their own group at the end.
	for (const [providerId, rows] of setupByDefinition) {
		items.push({ kind: vscode.QuickPickItemKind.Separator, label: `Workspace host · ${rows[0]?.providerLabel ?? providerId}`, id: '' });
		for (const row of rows) {
			items.push({ label: row.label, description: row.description, id: row.id });
		}
	}
	if (items.length) {
		items.push({ kind: vscode.QuickPickItemKind.Separator, label: 'Other choices', id: '' });
	}
	if (auto) {
		emit(auto);
	}
	items.push({ label: '$(gear) Configure a provider…', description: 'Choose a local or workspace provider', id: '' });
	const picked = await vscode.window.showQuickPick(items, {
		title: fromChat ? `This chat · ${session?.title || 'New chat'}` : `${scopeTitle(target)} default model`,
		placeHolder: fromChat ? 'Applies to the next turn. Other chats keep their own models.'
			: 'Applies to chats that inherit this default. Existing chat overrides stay in place.',
		ignoreFocusOut: true,
		matchOnDescription: true,
	});
	if (!picked) {
		return false;
	}
	checkTarget();
	const setupRef = parseSetupRef(picked.id);
	if (setupRef || !picked.id) {
		const setup = await configureModel(ctx, { ...setupRef, ...(fromChat ? { sessionId: chatId } : {}) }, target);
		return Boolean(setup && setup.use !== 'provider');
	}
	const choice = choices.find((item) => item.id === picked.id);
	if (!choice || !ctx.model.known(picked.id)) {
		throw new Error('This model is no longer in the catalog. Reopen the model picker.');
	}
	const ready = await ctx.model.keyReady(picked.id);
	checkTarget();
	const current = fromChat ? ctx.settings.get(ctx.sessions.active()).model : ctx.settings.getForScope(target).model;
	if (current !== initial) {
		throw new Error('The model changed while the picker was open. Review the current choice before retrying.');
	}
	if (!ready || !ctx.model.known(picked.id)) {
		await repairModelKey(ctx, picked.id, fromChat ? chatId : expectedSessionId);
		return false;
	}
	if (fromChat) {
		const active = ctx.sessions.active() ?? ctx.sessions.ensureActive(ctx.agent.policyFor());
		ctx.sessions.updateSettings(active, { model: picked.id });
	} else {
		await ctx.settings.update('model', picked.id, target);
	}
	return true;
}

function sanitizeMcpServers(value: unknown): Record<string, McpServerSettings> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('MCP servers must be a JSON object.');
	}
	const next: Record<string, McpServerSettings> = {};
	for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
		if (!id.trim()) {
			throw new Error('An MCP server name cannot be empty.');
		}
		if (id === '__proto__' || id === 'prototype' || id === 'constructor') {
			throw new Error('Choose a different MCP server name.');
		}
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			throw new Error(`${id}: each MCP server must be an object.`);
		}
		const row = raw as Record<string, unknown>;
		const command = typeof row.command === 'string' ? row.command.trim() : '';
		const url = typeof row.url === 'string' ? row.url.trim() : '';
		if (!command && !url) {
			throw new Error(`${id}: set a command or a URL.`);
		}
		next[id] = raw as McpServerSettings;
	}
	return next;
}

export type { SettingsDocumentScope };

export function settingsDocument(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	scope: SettingsDocumentScope,
): string {
	const nonce = randomBytes(16).toString('base64');
	const script = String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'settings.js')));
	const style = String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'settings.css')));
	return renderSettingsDocument({
		nonce,
		cspSource: webview.cspSource,
		script,
		style,
		scope,
	});
}
