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
import { isSettingsGuestMessage, type SettingsGuestMessage, type SettingsHostMessage, type SettingsSessionTarget } from '../shared/settings-protocol';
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

/** A pane names its own tab and titles it, and that text lands in the host's markup: it is escaped. */
function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A 16px stroke icon: the sidebar draws these alone when it is collapsed to the icon rail. */
const tabIcon = (body: string): string => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;

const TAB_ICONS = {
	agent: tabIcon(
		'<rect x="3" y="5" width="10" height="7" rx="2"/><path d="M8 2.3v2.7M5.7 8.1h.01M10.3 8.1h.01M6.2 11.9v1.6M9.8 11.9v1.6"/>',
	),
	models: tabIcon(
		'<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v4c0 1.1 2.2 2 5 2s5-.9 5-2V4"/><path d="M3 8v4c0 1.1 2.2 2 5 2s5-.9 5-2V8"/>',
	),
	policies: tabIcon('<path d="M8 2.2 12.5 4v3.2c0 2.8-1.8 5-4.5 5.6-2.7-.6-4.5-2.8-4.5-5.6V4z"/><path d="M5.8 7.6 7.3 9l3-3"/>'),
	ui: tabIcon(
		'<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11M6 6v7"/>',
	),
	subagents: tabIcon(
		'<rect x="2.5" y="4" width="4.2" height="4.2" rx="1"/><rect x="9.3" y="4" width="4.2" height="4.2" rx="1"/><rect x="2.5" y="9.8" width="4.2" height="4.2" rx="1"/><path d="M9.4 10.1h4M11.4 8.1v4"/>',
	),
	mcp: tabIcon(
		'<path d="M6 2.4v3M10 2.4v3"/><path d="M4.4 5.4h7.2v2.2a3.6 3.6 0 0 1-7.2 0z"/><path d="M8 11.2v2.4"/>',
	),
	tools: tabIcon(
		'<path d="M10.7 2.7a3.1 3.1 0 0 0-3.9 3.9l-4 4a1.4 1.4 0 0 0 2 2l4-4a3.1 3.1 0 0 0 3.9-3.9L10.7 6 9.3 4.6z"/>',
	),
	prompts: tabIcon('<path d="M3 4h10M3 8h7M3 12h5"/><path d="M12.2 9.8l.5 1.2 1.3.5-1.3.5-.5 1.2-.5-1.2-1.3-.5 1.3-.5z"/>'),
	plugins: tabIcon(
		'<path d="M6.1 3.2a1.2 1.2 0 0 1 2.4 0V4h2.1v2.1h.8a1.2 1.2 0 0 1 0 2.4h-.8V12H8.5v-.8a1.2 1.2 0 0 0-2.4 0v.8H3V9.5h.8a1.2 1.2 0 0 0 0-2.4H3V4h3.1z"/>',
	),
} as const;

/** Scope controls use the same 16px stroke language as the tab rail; no platform emoji. */
const SCOPE_ICONS = {
	scope: tabIcon('<path d="M2.6 8a5.4 5.4 0 1 0 10.8 0A5.4 5.4 0 0 0 2.6 8z"/><path d="M8 5.2v3.2l2.1 1.2"/>'),
	user: tabIcon('<circle cx="8" cy="5" r="2.4"/><path d="M3.6 13c.5-2.2 2.1-3.4 4.4-3.4s3.9 1.2 4.4 3.4"/>'),
	workspace: tabIcon('<path d="M2.5 4.2h4l1.2 1.4h5.8v6.2h-11z"/><path d="M2.5 6.2h11"/>'),
	session: tabIcon('<path d="M3 3.5h10v7H7l-2.6 2.2v-2.2H3z"/><path d="M5.4 6.2h5.2M5.4 8.4h3.4"/>'),
	file: tabIcon('<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>'),
} as const;

const tabButton = (id: string, label: string, title: string, icon: string): string =>
	`        <button class="tab" type="button" role="tab" id="tab-${escapeHtml(id)}" aria-controls="pane-${escapeHtml(id)}" data-tab="${escapeHtml(id)}" title="${escapeHtml(title)}"><span class="tab-icon">${icon}</span><span class="tab-label">${escapeHtml(label)}</span></button>`;

/** What the scope selector needs before the first state push arrives. */
export interface SettingsDocumentScope {
	/** The scope a fresh document (no remembered pick) starts on. */
	defaultScope: SettingsTarget;
	folderOpen: boolean;
	trusted: boolean;
	/** Display paths, so the first paint names the right file. */
	userFile: string;
	workspaceFile: string;
	/** Whether the Session scope has an active chat to edit. */
	sessionAvailable?: boolean;
	sessionTitle?: string;
}

export function settingsDocument(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	scope: SettingsDocumentScope,
): string {
	const nonce = randomBytes(16).toString('base64');
	const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'settings.js'));
	const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'settings.css'));
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${style}" />
</head>
<body>
  <aside id="side">
    <button id="open-search" type="button" title="Search settings" aria-label="Search settings" aria-controls="compact-search" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="6.6" cy="6.6" r="4.7"/><path d="M10 10l4.2 4.2"/></svg></button>
    <input id="search" class="control" type="search" size="16" placeholder="Search settings" aria-label="Search settings" aria-controls="search-results" spellcheck="false" autocomplete="off" />
    <nav id="tabs" role="tablist" aria-orientation="vertical" aria-label="Comonad settings">
      <div class="tab-group">Setup</div>
${tabButton('models', 'Models', 'Models — providers, default model, reasoning and context window', TAB_ICONS.models)}
${tabButton('policies', 'Policies', 'Policies — the runtime policy pipeline', TAB_ICONS.policies)}
      <div class="tab-group">Chat</div>
${tabButton('agent', 'Agent', 'Agent — workspace and conversation', TAB_ICONS.agent)}
${tabButton('ui', 'UI', 'UI — how the conversation is displayed', TAB_ICONS.ui)}
${tabButton('prompts', 'Prompts', 'Prompts — Comonad blocks and the assembled messages', TAB_ICONS.prompts)}
      <div class="tab-group">Extend</div>
${tabButton('mcp', 'MCP', 'MCP — servers and their status', TAB_ICONS.mcp)}
${tabButton('plugins', 'Plugins', 'Plugins — every plugin in the tree, and what became of it', TAB_ICONS.plugins)}
${tabButton('subagents', 'Subagents', 'Subagents — step budget and per-agent capability grants', TAB_ICONS.subagents)}
${tabButton('tools', 'Tools', 'Tools — registered tools, switches and definitions', TAB_ICONS.tools)}
    </nav>
    <div id="side-foot">
      <div class="row">
        <button class="secondary" id="close" type="button" title="Close" aria-label="Close settings"><span class="btn-icon" aria-hidden="true">✕</span><span class="btn-label">Close</span></button>
      </div>
    </div>
  </aside>
  <div id="side-resizer" role="separator" aria-orientation="vertical" aria-label="Resize the settings sidebar" tabindex="0"></div>

  <main id="content">
  <div id="scope-bar" class="scope-bar">
    <div id="compact-search" hidden>
      <button class="secondary" type="button" id="close-search" aria-label="Close search" title="Close search">✕</button>
    </div>
    <div class="scope-row">
      <span class="scope-title"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.scope}</span> Scope</span>
      <div id="scope-tabs" class="scope-tabs" role="radiogroup" aria-label="Where settings are saved">
        <button class="scope-tab" type="button" role="radio" data-scope="user" aria-checked="${scope.defaultScope === 'user'}" title="User — global defaults for every workspace"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.user}</span><span>User</span></button>
        <button class="scope-tab" type="button" role="radio" data-scope="workspace" aria-checked="${scope.defaultScope === 'workspace'}" title="Workspace — this workspace only"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.workspace}</span><span>Workspace</span></button>
        <button class="scope-tab" type="button" role="radio" data-scope="session" aria-checked="${scope.defaultScope === 'session'}" title="Session — this chat only"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.session}</span><span>Session</span></button>
      </div>
      <span id="save-status" class="scope-status" role="status" aria-live="polite" aria-atomic="true" hidden></span>
      <button id="scope-path" class="link scope-icon-button" type="button" aria-label="Open the settings file" title="Open the settings file"><span aria-hidden="true">${SCOPE_ICONS.file}</span></button>
    </div>
  </div>
  <details id="scope-info" hidden>
    <summary><span id="scope-target"></span><span id="session-overrides" hidden></span><span id="scope-compare-label">Compare values</span></summary>
    <p id="scope-legend" class="hint"></p>
    <div id="layer-values"></div>
    <button id="session-reset" class="secondary scope-reset" type="button" hidden>Clear this chat’s settings overrides…</button>
  </details>
  <div id="search-results" class="search-results" hidden>
    <h1 class="page-title">Search results <span id="search-count" role="status" aria-live="polite"></span></h1>
    <div id="search-results-list"></div>
  </div>
  <section data-pane="agent">
    <h1 class="page-title">Agent</h1>
    <p class="group-note">Set where the agent works and how much context it sends. <button type="button" class="link" data-jump="policies" data-field="mode" data-session-readable>Work mode and policies</button></p>
    <h2 class="group-title">Workspace</h2>
    <div class="group">
      <div class="field">
        <label for="wd">Working directory</label>
        <p class="hint">Where the agent works. Empty uses the first workspace folder.</p>
        <div class="combo">
          <input id="wd" class="control" type="text" data-key="workingDirectory" spellcheck="false" autocomplete="off" placeholder="Empty uses the first workspace folder" />
          <div id="dirs" hidden></div>
        </div>
      </div>
      <div class="field">
        <label for="timeout">Command timeout</label>
        <p class="hint">Seconds before a foreground command stops. Used when the model omits a timeout.</p>
        <input id="timeout" class="control" type="number" min="1" data-key="commandTimeout" />
      </div>
      <div class="field">
        <label for="timeout-override">Always use the command timeout</label>
        <p class="hint">Override the model’s timeout for foreground commands. Otherwise it can request 1–300 seconds. <code>start_shell</code> background tasks have no timeout.</p>
        <label class="check"><input type="checkbox" id="timeout-override" data-key="commandTimeoutOverride" /></label>
      </div>
      <div class="field">
        <label for="plans">Plan directory</label>
        <p class="hint">Workspace-relative folder for plan files.</p>
        <input id="plans" class="control" type="text" data-key="planDirectory" spellcheck="false" placeholder=".comonad/plans" />
      </div>
    </div>
    <h2 class="group-title">Conversation</h2>
    <div class="group">
      <div class="field">
        <label for="context">Context · What the model receives</label>
        <p class="hint">Rendered includes tool results. Token keeps assistant text only. <button type="button" class="link" data-jump="ui" data-field="display" data-session-readable>Change what you see</button></p>
        <select id="context" class="control" data-key="contextForm"></select>
      </div>
      <div class="field">
        <label for="compaction-headroom">Summarize headroom</label>
        <p class="hint">Reserve this many tokens before summarizing, up to half the window. <code>0</code> leaves only hard-limit trimming.</p>
        <input id="compaction-headroom" class="control" type="number" min="0" max="2000000" step="1000" data-key="compactionHeadroom" />
      </div>
      <div class="field">
        <label for="compaction-retain">Keep after summarizing</label>
        <p class="hint">Keep 5–80% of the window verbatim, including the newest turn. <code>/summarize</code> folds all earlier turns.</p>
        <input id="compaction-retain" class="control" type="number" min="5" max="80" step="1" data-key="compactionRetainPercent" />
      </div>
    </div>
    <h2 class="group-title">Run budgets</h2>
    <div class="group">
      <p class="hint">The first limit reached stops the run and keeps the partial transcript. Each <code>0</code> is unlimited. Tokens include input and output. Time is elapsed milliseconds.</p>
      <div class="grid budget-grid" data-session-key="budget">
        <div class="field">
          <label for="budget-turns">Turns</label>
          <input id="budget-turns" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-tools">Tool calls</label>
          <input id="budget-tools" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-tokens">Tokens</label>
          <input id="budget-tokens" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-milliseconds">Time (ms)</label>
          <input id="budget-milliseconds" class="control" type="number" min="0" step="1" />
        </div>
      </div>
    </div>
  </section>

  <section data-pane="models" hidden>
    <h1 class="page-title">Models</h1>
    <div class="settings-overview" id="model-summary">
      <div class="overview-copy">
        <strong id="model-summary-name"></strong>
        <span id="model-summary-route"></span>
        <span id="model-summary-status" role="status"></span>
      </div>
      <button id="model-summary-action" class="secondary" type="button" data-session-readable hidden></button>
    </div>
    <h2 class="group-title">Model selection</h2>
    <div class="group">
      <div class="field">
        <label for="model">Default model</label>
        <p class="hint">Choose a provider, then a model. The selected scope determines where this pick is saved.</p>
        <div class="row">
          <select id="model-provider" class="control" title="Provider"></select>
          <select id="model" class="control" data-key="model" title="Model"></select>
          <button class="secondary" id="model-refresh" type="button">Refresh</button>
        </div>
      </div>
      <div class="field">
        <label for="reasoning-effort">Reasoning</label>
        <p class="hint" id="effort-hint">Auto follows the provider default.</p>
        <select id="reasoning-effort" class="control" data-key="reasoningEffort" aria-describedby="effort-hint">
          <option value="auto">Auto</option>
        </select>
      </div>
      <div class="field">
        <label for="context-window">Context window</label>
        <p class="hint" id="window-hint">0 uses the model window. Values are tokens.</p>
        <input id="context-window" class="control" type="number" min="0" step="1" data-key="contextWindow" />
      </div>
    </div>
    <h2 class="group-title">Providers</h2>
    <div class="group">
      <div class="field">
        <label>Added providers</label>
        <p class="hint">Click a row to edit it or manage its key. Use Advanced for JSON and catalog results.</p>
        <div id="provider-list" class="provider-list"></div>
        <div class="row">
          <button class="secondary" id="providers-add" type="button">Add provider…</button>
        </div>
        <div id="provider-editor" class="provider-editor" hidden>
          <div class="provider-editor-head">
            <h3 id="provider-editor-title">Edit provider</h3>
            <span id="provider-editor-dirty" class="hint" hidden>Unsaved changes</span>
          </div>
          <div id="provider-editor-errors" class="provider-issues" hidden></div>
          <div class="row">
            <div class="field">
              <label for="pe-id">Provider ID</label>
              <input id="pe-id" class="control" type="text" spellcheck="false" />
            </div>
            <div class="field">
              <label for="pe-definition">Definition</label>
              <select id="pe-definition" class="control"></select>
            </div>
          </div>
          <div class="field">
            <label for="pe-base">Base URL</label>
            <input id="pe-base" class="control" type="text" spellcheck="false" />
          </div>
          <div class="row">
            <div class="field">
              <label for="pe-wire">Wire</label>
              <select id="pe-wire" class="control"></select>
            </div>
            <div class="field">
              <label for="pe-model">Default model</label>
              <input id="pe-model" class="control" type="text" spellcheck="false" />
            </div>
          </div>
          <div class="row">
            <div class="field">
              <label for="pe-key-source">Key source</label>
              <select id="pe-key-source" class="control">
                <option value="keychain">Keychain</option>
                <option value="env">Environment variable</option>
              </select>
            </div>
            <div class="field">
              <label for="pe-key-env">Environment variable names</label>
              <input id="pe-key-env" class="control" type="text" spellcheck="false" placeholder="OPENAI_API_KEY" />
            </div>
          </div>
          <div class="row">
            <button class="secondary" id="pe-set-key" type="button">Set key</button>
            <button class="secondary" id="pe-forget-key" type="button">Forget key</button>
          </div>
          <details class="help-fold">
            <summary>Advanced fields</summary>
            <div class="row">
              <div class="field">
                <label for="pe-chat-path">Chat path</label>
                <input id="pe-chat-path" class="control" type="text" spellcheck="false" />
              </div>
              <div class="field">
                <label for="pe-models-path">Models path</label>
                <input id="pe-models-path" class="control" type="text" spellcheck="false" />
              </div>
            </div>
            <div class="field"><label for="pe-headers">Headers</label><textarea id="pe-headers" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-options">Options</label><textarea id="pe-options" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-retry">Retry</label><textarea id="pe-retry" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-timeouts">Timeouts</label><textarea id="pe-timeouts" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-fallback">Fallback provider IDs</label><textarea id="pe-fallback" class="control" spellcheck="false" rows="2"></textarea></div>
            <div class="field"><label for="pe-models">Model overrides</label><textarea id="pe-models" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-model-rules">Model rules</label><textarea id="pe-model-rules" class="control" spellcheck="false" rows="2"></textarea></div>
            <div class="field"><label for="pe-auth">Auth scheme</label><textarea id="pe-auth" class="control" spellcheck="false" rows="2"></textarea></div>
          </details>
          <div class="row">
            <button class="primary" id="pe-save" type="button">Save provider</button>
            <button class="secondary" id="pe-cancel" type="button">Close</button>
            <button class="secondary" id="pe-delete" type="button">Delete</button>
          </div>
        </div>
      </div>
    </div>
    <h2 class="group-title">Local providers</h2>
    <div class="group">
      <div class="field">
        <label>Local providers (this computer)</label>
        <p class="hint">Requests for these models run on this computer. Open a row to manage its endpoint and key in Comonad Local.</p>
        <p class="hint" id="local-provider-status"></p>
        <div id="local-provider-list" class="provider-list"></div>
        <p class="hint" id="local-provider-empty" hidden>No local providers configured. Open Local Model Settings to add one on this computer.</p>
        <div class="row">
          <button class="secondary" id="local-reconnect" type="button">Reconnect</button>
          <button class="secondary" id="open-local-models" type="button">Open Local Model Settings</button>
        </div>
      </div>
    </div>
    <details class="settings-fold">
      <summary class="group-title">Routing</summary>
      <div class="group">
        <div class="field">
          <label>Per-purpose models</label>
          <p class="hint">Background tasks may run on their own model. Pick the provider first, then one of its models; empty uses the chat's own model.</p>
          <div class="row">
            <label class="route-label" for="route-compaction-provider">Compaction (summaries)</label>
            <select id="route-compaction-provider" class="control"></select>
            <select id="route-compaction" class="control"></select>
          </div>
          <div class="row">
            <label class="route-label" for="route-softRoute-provider">Soft routes (graph choices)</label>
            <select id="route-softRoute-provider" class="control"></select>
            <select id="route-softRoute" class="control"></select>
          </div>
          <div class="row">
            <label class="route-label" for="route-hook-provider">Prompt hooks</label>
            <select id="route-hook-provider" class="control"></select>
            <select id="route-hook" class="control"></select>
          </div>
          <div class="row">
            <label class="route-label" for="route-dangerReview-provider">Danger review (LLM)</label>
            <select id="route-dangerReview-provider" class="control"></select>
            <select id="route-dangerReview" class="control"></select>
          </div>
          <div class="row">
            <button class="primary" id="routes-save" type="button" disabled>Save routing</button>
            <button class="secondary" id="routes-reset" type="button">Discard</button>
          </div>
        </div>
      </div>
    </details>
    <details class="settings-fold">
      <summary class="group-title">Advanced · Provider JSON and status</summary>
      <div class="group">
        <div class="field">
          <label for="providers">Providers JSON</label>
          <p class="hint">Edits the <strong>selected scope's raw provider layer</strong>, not the effective list. <code>{}</code> means no overrides; <code>null</code> disables a provider here.</p>
          <details class="help-fold"><summary>Details</summary><p class="group-note">One provider per entry: <code>{ "deepseek": { "base": "https://api.deepseek.com", "model": "deepseek-flash" } }</code>. The key names the provider unless <code>"provider"</code> says otherwise. Keys are stored in VS Code's keychain, never in this file. Per-model facts (<code>models</code>), paths, headers, options, retry and the <code>fallback</code> chain ride on the same entries.</p></details>
          <textarea id="providers" class="control" spellcheck="false" style="min-height:200px"></textarea>
          <div class="row">
            <button class="primary" id="providers-save" type="button" disabled>Save providers</button>
            <button class="secondary" id="providers-reset" type="button">Discard</button>
            <button class="secondary" id="providers-probe" type="button">List models</button>
          </div>
        </div>
        <div class="field">
          <label>Status</label>
          <p class="hint">What each effective provider resolves to, and what its endpoint lists. Key: <code>keychain</code> = saved for this endpoint, <code>env NAME</code> = read from <code>keyEnv</code>, <code>missing</code> = none set. Hover a row for its definition, base URL, model rules and fallback chain.</p>
          <div class="table-scroll"><table id="provider-status"></table></div>
        </div>
      </div>
    </details>
  </section>

  <section data-pane="policies" hidden>
    <h1 class="page-title">Policies</h1>
    <p class="group-note" id="policy-target"></p>
    <nav class="policy-summary" aria-label="Policy checks in execution order" id="policy-summary">
      <button type="button" data-field="mode" data-session-readable>1 · Capability<strong></strong></button>
      <button type="button" data-field="network" data-session-readable>2 · Network<strong></strong></button>
      <button type="button" data-field="rules-deny" data-session-readable>3 · Rules<strong></strong></button>
      <button type="button" data-field="approval" data-session-readable>4 · Approval<strong></strong></button>
      <button type="button" data-field="approval-response" data-session-readable>5 · Response<strong></strong></button>
      <button type="button" data-field="sandbox-mode" data-session-readable>6 · Sandbox<strong></strong></button>
    </nav>
    <p id="policy-warning" class="settings-warning" role="status" hidden></p>
    <h2 class="group-title">1 · Capability</h2>
    <div class="group">
      <div class="field">
        <label for="mode">Work mode</label>
        <p class="hint">Sets which tools a turn may use. A blocked capability cannot be approved later.</p>
        <select id="mode" class="control" data-key="mode"></select>
      </div>
    </div>
    <h2 class="group-title">2 · Network</h2>
    <div class="group">
      <div class="field">
        <label for="network">Network access policy</label>
        <p class="hint">Controls network tools and shell traffic. Local test servers can use loopback inside the sandbox even when network access is off.</p>
        <label class="check"><input type="checkbox" id="network" data-key="network" /></label>
      </div>
    </div>
    <h2 class="group-title">3 · User rules</h2>
    <div class="group" data-session-key="permissions">
      <div class="field">
        <label for="rules-deny">Deny</label>
        <p class="hint">Deny matches first. Each line blocks a tool or a matching call.</p>
        <textarea id="rules-deny" class="control" data-key="deny" spellcheck="false" rows="3" placeholder="run_shell(rm:*)"></textarea>
      </div>
      <div class="field">
        <label for="rules-ask">Ask</label>
        <p class="hint">Ask matches second. It requires confirmation even under an accept policy.</p>
        <textarea id="rules-ask" class="control" data-key="ask" spellcheck="false" rows="3" placeholder="run_shell(git push:*)"></textarea>
      </div>
      <div class="field">
        <label for="rules-allow">Allow</label>
        <p class="hint">Checked after Deny and Ask. Enter one <code>tool</code> or <code>tool(pattern)</code> per line, such as <code>run_shell(npm run test:*)</code> or <code>fetch_url(domain:example.com)</code>. To remove a rule remembered during approval, select Session and delete its line here.</p>
        <textarea id="rules-allow" class="control" data-key="allow" spellcheck="false" rows="3" placeholder="run_shell(npm run test:*)"></textarea>
      </div>
    </div>
    <h2 class="group-title">4 · Tool approval</h2>
    <div class="group">
      <div class="field">
        <label for="approval">Tool approval policy</label>
        <p class="hint">Decides which unmatched calls run, ask for approval or stop.</p>
        <select id="approval" class="control" data-key="approval"></select>
      </div>
      <div class="field">
        <label for="dangerous-commands">Dangerous commands</label>
        <p class="hint">When approval flags a command as dangerous, choose whether to ask you, allow it or request model review.</p>
        <details class="help-fold"><summary>What model review sends</summary><p class="group-note">The review model sees the command and selected policy details. It defaults to the chat model. User rules, denials and sandbox limits still apply. <button type="button" class="link" data-jump="models" data-field="route-dangerReview" data-session-readable>Review model routing</button></p></details>
        <select id="dangerous-commands" class="control" data-key="dangerousCommands"></select>
      </div>
    </div>
    <h2 class="group-title">5 · Approval response</h2>
    <div class="group">
      <div class="field">
        <label for="approval-response">Approval response policy</label>
        <p class="hint"><strong>Ask</strong> sends requests to chat and denies an unanswered request. <strong>Never</strong> denies every request without prompting.</p>
        <select id="approval-response" class="control" data-key="approvalResponse"></select>
      </div>
    </div>
    <h2 class="group-title">6 · Sandbox</h2>
    <div class="group">
      <div class="field">
        <label for="sandbox-mode">Sandbox mode</label>
        <p class="hint">Limits reads and writes even after approval. With network on, No sandbox runs writable shells unconfined.</p>
        <details class="help-fold"><summary>How the limits work</summary><p class="group-note">File tools enforce the range directly. Confined modes, narrowed writes and network isolation use <code>sandbox-exec</code> or <code>bwrap</code>. A call can only narrow its range. Hosts without an OS sandbox offer only No sandbox.</p></details>
        <select id="sandbox-mode" class="control" data-key="sandboxMode"></select>
      </div>
      <div class="field">
        <label for="scratch-cleanup">Scratch cleanup</label>
        <p class="hint">When old session scratch trees are swept. <code>on-open</code> sweeps once when the extension starts; <code>manual</code> leaves it to <code>/clean</code> or the button below.</p>
        <select id="scratch-cleanup" class="control" data-key="scratchCleanup"></select>
      </div>
      <div class="field">
        <label for="scratch-retain-days">Retain days</label>
        <p class="hint">A scratch tree unused for this many days is swept; <code>0</code> removes every stale tree.</p>
        <input id="scratch-retain-days" class="control" type="number" min="0" max="365" step="1" data-key="scratchRetainDays" />
      </div>
      <div class="field">
        <label>Clean now</label>
        <p class="hint">Removes every scratch tree past the retain window.</p>
        <button id="scratch-clean" class="secondary" type="button">Clean now</button>
      </div>
      <div class="field">
        <label for="allow-full-access">Offer unrestricted preset</label>
        <p class="hint">When off, the No sandbox preset is hidden from the composer.</p>
        <label class="check"><input type="checkbox" id="allow-full-access" data-key="allowFullAccess" /></label>
      </div>
      <div class="field">
        <label for="budget-usd">Session cost alert</label>
        <p class="hint">US dollars. <code>0</code> means no alert.</p>
        <input id="budget-usd" class="control" type="number" min="0" step="0.01" data-key="budgetUsd" />
      </div>
      <div class="field">
        <label for="deny">Deny read paths</label>
        <p class="hint">One workspace-relative path or basename per line — file and shell tools refuse to read or write them.</p>
        <textarea id="deny" class="control" data-key="denyReadPaths" spellcheck="false" rows="3"></textarea>
      </div>
      <details class="help-fold">
        <summary>Scratch and hidden files</summary>
        <p class="group-note">Workspace-write and test shells share the session scratch folder. <code>TMPDIR</code> points to <code>&lt;scratch&gt;/tmp</code> and <code>$COMONAD_SCRATCH</code> exposes the private tree. Use <code>/clean</code> for manual cleanup. Workspace read also hides user files such as <code>~/.gitconfig</code> and <code>~/.npmrc</code>.</p>
      </details>
      <p class="group-note" id="environment-note"></p>
    </div>
  </section>

  <section data-pane="ui" hidden>
    <h1 class="page-title">UI</h1>
    <h2 class="group-title">Conversation</h2>
    <div class="group">
      <div class="field">
        <label for="display">Display · What you see</label>
        <p class="hint">Changes the transcript without sending a request or changing the model’s input. <button type="button" class="link" data-jump="agent" data-field="context" data-session-readable>Model context</button></p>
        <p class="hint" id="display-example"></p>
        <select id="display" class="control" data-key="displayForm"></select>
      </div>
      <div class="field">
        <label for="toolCard">Tool cards</label>
        <p class="hint">Show the header alone, a short preview or the full command and output.</p>
        <select id="toolCard" class="control" data-key="toolCard"></select>
      </div>
      <div class="field">
        <label for="auto-collapse-process">Auto-collapse thinking &amp; tool calls</label>
        <p class="hint">When a reply finishes, hide its thought blocks and tool cards behind a <strong>Show process</strong> action in the turn footer.</p>
        <label class="check"><input type="checkbox" id="auto-collapse-process" data-key="autoCollapseProcess" /></label>
      </div>
      <div class="field">
        <label for="prompt-fold-lines">Long prompt height</label>
        <p class="hint">Show 3–40 lines of long prompts, including Build plan. <strong>Show more</strong> expands the rest.</p>
        <input id="prompt-fold-lines" class="control" type="number" min="3" max="40" step="1" data-key="promptFoldLines" />
      </div>
    </div>
    <h2 class="group-title">Context search</h2>
    <div class="group">
      <div class="field">
        <label for="exclude-gitignored">Skip files ignored by <code>.gitignore</code> in <code>@</code> search</label>
        <p class="hint">Leave files and folders matched by the workspace's <code>.gitignore</code> out of the <code>@</code> picker and folder overview. An explicit <code>@path</code> still resolves.</p>
        <label class="check"><input type="checkbox" id="exclude-gitignored" data-key="excludeGitignoredFromReferences" /></label>
      </div>
      <div class="field">
        <label for="exclude-comonad-refs">Skip <code>.comonad</code> in <code>@</code> search</label>
        <p class="hint">Leave the workspace's <code>.comonad</code> folder — plans, scratch and Comonad's own bookkeeping — out of the <code>@</code> picker and folder overview. This wins over <code>.gitignore</code>.</p>
        <label class="check"><input type="checkbox" id="exclude-comonad-refs" data-key="excludeComonadFromReferences" /></label>
      </div>
      <div class="field">
        <label for="grep-max-hits">Search hit limit</label>
        <p class="hint">Default maximum matches returned by <code>grep_files</code>. A call may pass <code>max</code> to override this for one search. 50–5000.</p>
        <input id="grep-max-hits" class="control" type="number" min="50" max="5000" step="1" data-key="grepMaxHits" />
      </div>
    </div>
    <h2 class="group-title">Notifications</h2>
    <div class="group">
      <div class="field">
        <label for="question-notification">Question notification</label>
        <p class="hint">Show a VS Code notification when a question waits for an answer and the chat panel is closed.</p>
        <label class="check"><input type="checkbox" id="question-notification" data-key="questionNotification" /></label>
      </div>
      <div class="field">
        <label for="chat-window">Open chat in its own window</label>
        <p class="hint">When on, Open Chat uses a floating window instead of the side bar.</p>
        <label class="check"><input type="checkbox" id="chat-window" data-key="chatWindow" /></label>
      </div>
    </div>
    <h2 class="group-title">Review</h2>
    <div class="group">
      <div class="field">
        <label for="exclude-comonad">Hide <code>.comonad</code> files from review</label>
        <p class="hint">Leave files under the workspace's <code>.comonad</code> folder — plans, scratch and Comonad's own bookkeeping — out of the pending list and the Review tab, and out of Keep All / Undo All. They stay pending and come back when this is off; <strong>Review Changed File</strong> still opens one explicitly.</p>
        <label class="check"><input type="checkbox" id="exclude-comonad" data-key="excludeComonadFromReview" /></label>
      </div>
    </div>
  </section>

  <section data-pane="subagents" hidden>
    <h1 class="page-title">Subagents</h1>
    <p class="group-note" id="subagent-summary"></p>
    <h2 class="group-title">Default budget</h2>
    <div class="group">
      <div class="field">
        <label for="subagent-budget-mode">Budget source</label>
        <p class="hint">Choose inherited or custom limits for each child. Role and task budgets can lower them.</p>
        <select id="subagent-budget-mode" class="control" data-key="subagentBudgetMode">
          <option value="inherit">Inherit from parent</option>
          <option value="custom">Custom — the budget below</option>
        </select>
      </div>
      <p class="hint" id="subagent-budget-note"></p>
      <p class="hint">Each custom limit is independent. <code>0</code> means unlimited.</p>
      <div class="grid budget-grid">
        <div class="field">
          <label for="subagent-budget-turns">Turns</label>
          <input id="subagent-budget-turns" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-tools">Tool calls</label>
          <input id="subagent-budget-tools" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-tokens">Tokens</label>
          <input id="subagent-budget-tokens" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-milliseconds">Time (ms)</label>
          <input id="subagent-budget-milliseconds" class="control" type="number" min="0" step="1" />
        </div>
      </div>
    </div>
    <h2 class="group-title">Execution</h2>
    <div class="group">
      <div class="field">
        <label for="subagent-concurrency">Max concurrent subagents</label>
        <p class="hint">Workers and verifiers share 1–32 slots across chats. Extra work queues. Default 4.</p>
        <input id="subagent-concurrency" class="control" type="number" min="1" max="32" step="1" data-key="subagentConcurrency" />
      </div>
      <div class="field">
        <label for="orchestration-mode">Scheduling</label>
        <p class="hint">Auto mode follows the task graph's dependencies and starts nodes as soon as their dependencies are accepted. Model mode keeps delegation explicit.</p>
        <select id="orchestration-mode" class="control" data-key="orchestrationMode">
          <option value="model">Model delegates each batch</option>
          <option value="auto">Runtime auto-starts ready nodes</option>
        </select>
      </div>
      <div class="field">
        <label for="background-notifications">Wake for background task updates</label>
        <p class="hint">When a task finishes or pauses, let an idle agent respond. Turn this off to keep the update in the inbox until your next turn.</p>
        <label class="check"><input type="checkbox" id="background-notifications" data-key="backgroundNotifications" /></label>
      </div>
    </div>
    <h2 class="group-title">Agents</h2>
    <p class="group-note">Grants set the maximum for the next spawn. The role’s tools and parent policy can narrow it. A child cannot ask for approval, so calls requiring confirmation are denied.</p>
    <div class="filter-row">
      <label for="subagent-filter">Find a role</label>
      <input class="control" type="search" id="subagent-filter" placeholder="Name or description" data-session-readable />
      <span class="hint" id="subagent-count" role="status"></span>
    </div>
    <div id="subagent-rows"></div>
    <details class="help-fold">
      <summary>How permissions work</summary>
      <p class="group-note">Read-only access is the baseline. Plan readers need <code>ro_plan</code> from the parent. <b>Write files</b> grants tracked edits through <code>write_file</code>, <code>edit_text</code> and <code>edit_ranges</code>. <b>Run tests</b> grants <code>run_shell_test</code>, which can write only in scratch. Subagents cannot use full shell or write plans.</p>
    </details>
  </section>


  <section data-pane="prompts" hidden>
    <h1 class="page-title">Prompts</h1>
    <h2 class="group-title">Edit templates</h2>
    <div class="group">
      <p class="hint" id="prompts-note"></p>
      <div id="pr-wrap">
        <div class="field">
          <label>Comonad blocks</label>
          <p class="hint">Edit each block’s static prefix. Comonad rebuilds its body every turn. The Tools block controls whether any tool definitions are sent. Drag or use the arrows to reorder.</p>
          <div id="pr-list"></div>
        </div>
      </div>
      <div class="row">
        <button class="primary" id="pr-save" type="button" title="Write this layout to settings">Save</button>
        <button class="secondary" id="pr-reset" type="button" title="Reset prefixes; block order returns to the shipped order">Reset to defaults</button>
        <button class="secondary" id="pr-refresh" type="button" title="Read the prompts again">Refresh</button>
      </div>
    </div>
    <h2 class="group-title">Preview this chat</h2>
    <div class="group">
      <div class="field">
        <label>Messages</label>
        <div class="inspect-prompts-pane">
          <p class="hint">Read-only preview of saved settings in send order. Saving a template refreshes this preview. Use Refresh after the chat changes. Compaction and tool-output trimming may shorten the final request. Attachments show metadata only.</p>
          <div id="inspect-prompts-meta" class="inspect-prompts-meta"></div>
          <div id="inspect-prompts-list" class="inspect-message-list" role="list" aria-label="Assembled messages"></div>
          <div class="row">
            <button class="secondary" id="inspect-prompts-refresh" type="button" aria-label="Refresh chat preview" title="Rebuild the message sequence from the current chat">Refresh</button>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section data-pane="mcp" hidden>
    <h1 class="page-title">MCP</h1>
    <div class="group">
      <div class="field">
        <label>Servers</label>
        <p class="hint">Open a server to edit it. Advanced JSON includes extra tool permissions. Saving reloads the active list.</p>
        <div id="mcp-list" class="provider-list"></div>
        <div class="row">
          <button class="secondary" id="mcp-add" type="button">Add server…</button>
        </div>
        <div id="mcp-editor" class="provider-editor" hidden>
          <div class="field">
            <label for="mcp-id">Server name</label>
            <input id="mcp-id" class="control" type="text" spellcheck="false" />
          </div>
          <div class="field">
            <label for="mcp-kind">Transport</label>
            <select id="mcp-kind" class="control">
              <option value="stdio">stdio</option>
              <option value="http">HTTP</option>
            </select>
          </div>
          <div class="field" id="mcp-stdio-fields">
            <label for="mcp-command">Command</label>
            <input id="mcp-command" class="control" type="text" spellcheck="false" />
            <label for="mcp-args">Arguments (one per line)</label>
            <textarea id="mcp-args" class="control" spellcheck="false" rows="3"></textarea>
            <label for="mcp-env">Environment (KEY=value, one per line)</label>
            <textarea id="mcp-env" class="control" spellcheck="false" rows="3"></textarea>
          </div>
          <div class="field" id="mcp-http-fields" hidden>
            <label for="mcp-url">URL</label>
            <input id="mcp-url" class="control" type="text" spellcheck="false" />
            <label for="mcp-headers">Headers (JSON)</label>
            <textarea id="mcp-headers" class="control" spellcheck="false" rows="3"></textarea>
          </div>
          <div class="row">
            <div class="field">
              <label for="mcp-capability">Capability</label>
              <input id="mcp-capability" class="control" type="text" spellcheck="false" placeholder="ro" />
            </div>
            <div class="field">
              <label for="mcp-timeout">Timeout (ms)</label>
              <input id="mcp-timeout" class="control" type="number" min="0" step="1" />
            </div>
          </div>
          <label class="check"><input type="checkbox" id="mcp-enabled" checked /> Enabled</label>
          <div class="row">
            <button class="primary" id="mcp-editor-save" type="button">Save server</button>
            <button class="secondary" id="mcp-editor-cancel" type="button">Close</button>
            <button class="secondary" id="mcp-editor-delete" type="button">Delete</button>
          </div>
        </div>
      </div>
      <details class="help-fold">
        <summary>Advanced JSON</summary>
        <div class="field">
          <label for="mcp">Servers JSON</label>
          <p class="hint">JSON object keyed by server name: { "name": { "command": "npx", "args": ["-y", "server"], "capability": "ro" } }</p>
          <textarea id="mcp" class="control" spellcheck="false" style="min-height:160px"></textarea>
          <div class="row">
            <button class="primary" id="mcp-save" type="button" disabled>Save and reload</button>
            <button class="secondary" id="mcp-reset" type="button">Discard</button>
          </div>
        </div>
      </details>
      <div class="field">
        <label>Running servers</label>
        <p class="hint">Reload retries the saved active servers. Unsaved form changes stay here.</p>
        <div class="table-scroll"><table id="mcp-status"></table></div>
        <div class="row">
          <button class="secondary" id="mcp-reload" type="button">Reload</button>
        </div>
      </div>
    </div>
  </section>

  <section data-pane="plugins" hidden>
    <h1 class="page-title">Plugins</h1>
    <div class="group">
      <div class="field">
        <label>Plugin list</label>
        <p class="hint">Plugin actions use <code>cordis.yml</code> independently of the scope selector. Enable and Disable update the file that declares the plugin. Install updates the User file.</p>
        <div class="plugin-config">
          <div class="plugin-config-head">
            <span class="plugin-config-title">Config files</span>
            <button class="secondary" id="plugins-reload" type="button" title="Re-read the config files and apply only the rows that changed; plugins that did not change keep running">Refresh from config</button>
          </div>
          <dl class="plugin-config-rows">
            <dt>default for built-ins</dt>
            <dd class="mono" id="plugins-target"></dd>
            <dt>user</dt>
            <dd class="mono" id="plugins-user"></dd>
            <dt>workspace</dt>
            <dd class="mono" id="plugins-project"></dd>
          </dl>
        </div>
        <div class="row">
          <button class="secondary" id="plugins-install" type="button" title="Install — copy a plugin into your library and add its entry">Install…</button>
          <span class="hint" id="plugins-note"></span>
        </div>
        <div class="field">
          <label for="skills-index">Skill index in the system prompt</label>
          <p class="hint">Gates the skill metadata index only. <code>$name</code> mentions and the skill tool keep working with it off.</p>
          <label class="check"><input type="checkbox" id="skills-index" data-key="skills" /></label>
        </div>
        <div class="field">
          <label for="load-instructions">Project instructions</label>
          <p class="hint">Load <code>COMONAD.md</code>, <code>AGENTS.md</code> and <code>.comonad/instructions.md</code>.</p>
          <label class="check"><input type="checkbox" id="load-instructions" data-key="instructions" /></label>
        </div>
        <div class="field">
          <label for="load-memory">Agent memory</label>
          <p class="hint">Load agent-owned <code>MEMORY.md</code> into the prompt.</p>
          <label class="check"><input type="checkbox" id="load-memory" data-key="memory" /></label>
        </div>
        <div class="field">
          <label for="checkpoints-on">Checkpoints</label>
          <p class="hint">Journal every file the agent writes. Turning the checkpoints plugin off removes the journal and review commands.</p>
          <label class="check"><input type="checkbox" id="checkpoints-on" data-key="checkpoints" /></label>
        </div>
        <p id="plugin-impact" class="hint"></p>
        <div class="table-scroll"><table id="plugins"></table></div>
        <div class="field" id="pg-detail-wrap" hidden>
          <label id="pg-detail-title">Dependency tree</label>
          <pre id="pg-detail" class="pr-view"></pre>
        </div>
      </div>
    </div>
  </section>

  <section data-pane="tools" hidden>
    <h1 class="page-title">Tools</h1>
    <div class="group">
      <p class="hint" id="tools-note"></p>
      <div id="tl-wrap">
        <div class="field">
          <label>Registered tools</label>
          <p class="hint">Switches edit the selected scope. Availability reflects the current chat’s saved policy. Choose All to reorder the full list.</p>
          <div class="filter-row">
            <label for="tl-filter">Availability</label>
            <select class="control" id="tl-filter" data-session-readable>
              <option value="all">All</option>
              <option value="offered">Offered</option>
              <option value="unavailable">Not offered</option>
            </select>
            <span class="hint" id="tl-count" role="status"></span>
          </div>
          <p class="hint" id="tl-chat"></p>
          <div id="tl-list"></div>
        </div>
      </div>
      <div class="row">
        <button class="primary" id="tl-save" type="button" title="Write this tool layout to settings">Save</button>
        <button class="secondary" id="tl-reset" type="button" title="Turn every tool on and restore alphabetical order">Reset to defaults</button>
        <button class="secondary" id="tl-refresh" type="button" title="Read the tools again">Refresh</button>
      </div>
    </div>
  </section>
  </main>
<script nonce="${nonce}" src="${script}" data-scope="${scope.defaultScope}" data-folder-open="${scope.folderOpen}" data-trusted="${scope.trusted}" data-user-file="${escapeHtml(scope.userFile)}" data-workspace-file="${escapeHtml(scope.workspaceFile)}" data-session-available="${scope.sessionAvailable ? 'true' : 'false'}" data-session-title="${escapeHtml(scope.sessionTitle ?? '')}"></script>
</body>
</html>`;
}
