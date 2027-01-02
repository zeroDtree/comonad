// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Harness } from '@comonad/harness';
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	asList,
	COMONAD_BLOCKS,
	CONFIG_KEYS,
	DANGER_LABELS,
	DEFAULT_BLOCK_PREFIX,
	defaultPromptLayout,
	describe,
	ensureSettingsFile,
	estimateTokens,
	MODE_LABELS,
	normalizeAgentPatch,
	parsePromptLayout,
	parseRule,
	parseToolLayout,
	pluginNodeStatus,
	pluginTree,
	providerLabelFor,
	providersOf,
	readSettings,
	SANDBOX_LABELS,
	sanitizeProviderLayer,
	sanitizeSubagentGrants,
	subagentGrant,
	writeSettings,
	type Config,
	type ContextForm,
	type McpServerSettings,
	type SettingsTarget,
	type ToolCardMode,
} from '@comonad/harness/host';
import { providerSecretKey } from '@comonad/model';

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
import type { NodeHost } from '@comonad/host-node';
import type { SettingsGuestMessage } from '@comonad/ui-chat/shared/settings-protocol';
import { configureModelWizard, modelFacts } from './web-model-facts';
import type { WebUiPrompt } from './web-ui-prompt';

const SESSION_KEYS = new Set<string>([
	'model',
	'mode',
	'approval',
	'approvalResponse',
	'dangerousCommands',
	'sandboxMode',
	'network',
	'reasoningEffort',
	'contextWindow',
	'budget',
	'permissions',
	'displayForm',
	'toolCard',
	'autoCollapseProcess',
	'promptFoldLines',
	'contextForm',
	'compactionHeadroom',
	'compactionRetainPercent',
	'workingDirectory',
	'commandTimeout',
	'commandTimeoutOverride',
	'planDirectory',
	'denyReadPaths',
	'budgetUsd',
	'allowFullAccess',
]);

function definitionIdOf(entry: Record<string, any>): string {
	return typeof entry.provider === 'string' && entry.provider ? entry.provider : String(entry.id ?? 'custom');
}

function panelConfig(config: Record<string, any>): Record<string, unknown> {
	return {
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
	};
}

function sanitizeMcpServers(raw: unknown): Record<string, McpServerSettings> {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error('MCP servers must be a JSON object.');
	}
	const next: Record<string, McpServerSettings> = {};
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!id || id === '__proto__' || id === 'prototype' || id === 'constructor') {
			throw new Error(`Invalid server name "${id}".`);
		}
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			throw new Error(`Server "${id}" must be an object.`);
		}
		const obj = value as Record<string, unknown>;
		const command = typeof obj.command === 'string' ? obj.command.trim() : '';
		const url = typeof obj.url === 'string' ? obj.url.trim() : '';
		if (!command && !url) {
			throw new Error(`Server "${id}" requires either "command" or "url".`);
		}
		next[id] = value as McpServerSettings;
	}
	return next;
}

export class WebSettingsHost {
	private selectedScope: SettingsTarget;
	private sessionRevision = 0;
	private lastSessionId = '';
	private lastSessionSig = '';
	private lastModels: unknown[] = [];
	private statusRows = new Map<string, Record<string, unknown>>();
	private pushTimer: NodeJS.Timeout | undefined;
	private activeClients = new Set<string>();
	private queue: Promise<void> = Promise.resolve();
	private pendingNavigate: Record<string, unknown> | null = null;

	constructor(
		private readonly host: NodeHost,
		private readonly harness: Harness,
		private readonly ui: WebUiPrompt,
		private readonly postToClient: (clientId: string | null, message: Record<string, unknown>) => void,
		private readonly onOpenConfigFile: (path: string) => void,
		private readonly onClose: () => void,
		private readonly mask: (text: string) => string,
	) {
		this.selectedScope = host.trusted() ? 'workspace' : 'user';
	}

	private get ctx(): Record<string, any> {
		return this.harness.ctx as unknown as Record<string, any>;
	}

	private observeSession(session: Record<string, any> | undefined, sessionConfig: Record<string, any> | undefined): void {
		const id = session?.id ?? '';
		const sig = session ? JSON.stringify({
			overlay: this.ctx.settings.sessionOverlay?.(session) ?? {},
			values: sessionConfig ? panelConfig(sessionConfig) : {},
		}) : '';
		if (id !== this.lastSessionId) {
			this.lastSessionId = id;
			this.lastSessionSig = sig;
			this.sessionRevision++;
		} else if (sig !== this.lastSessionSig) {
			this.lastSessionSig = sig;
			this.sessionRevision++;
		}
	}

	private scopeFiles(): { user: string; workspace: string } {
		return {
			user: this.host.settingsPath('user'),
			workspace: this.host.settingsPath('workspace'),
		};
	}

	schedulePush(): void {
		if (this.activeClients.size === 0) {
			return;
		}
		if (this.pushTimer) {
			clearTimeout(this.pushTimer);
		}
		this.pushTimer = setTimeout(() => {
			this.pushTimer = undefined;
			this.pushState();
		}, 50);
	}

	navigate(opts: { tab?: string; field?: string; providerId?: string; scope?: SettingsTarget; sessionId?: string }): void {
		if (opts.scope) {
			this.selectedScope = opts.scope;
		}
		const msg = {
			type: 'navigate',
			tab: opts.tab,
			field: opts.field,
			providerId: opts.providerId,
			sessionId: opts.sessionId,
			scope: this.selectedScope,
		};
		if (this.activeClients.size === 0) {
			this.pendingNavigate = msg;
			return;
		}
		this.postToClient(null, msg);
	}

	private pluginDependencies(): { id: string; status: string; needs?: string[]; usedBy: string[]; tree: string }[] {
		try {
			const pluginService = this.ctx.get?.('plugins');
			const raw = (pluginService?.rows?.() ?? []) as any[];
			const nodes = raw.map((row) => ({
				id: String(row.id ?? ''),
				status: typeof pluginNodeStatus === 'function' ? pluginNodeStatus(row) : (row.status ?? 'off'),
				needs: Array.isArray(row.needs) ? row.needs : Array.isArray(row.requires) ? row.requires : [],
				usedBy: Array.isArray(row.usedBy) ? row.usedBy : [],
			}));
			return nodes.map((node) => ({
				...node,
				tree: typeof pluginTree === 'function' ? pluginTree(nodes as never, node.id) : '',
			}));
		} catch {
			return [];
		}
	}

	private async refreshModels(): Promise<void> {
		try {
			const choices = await this.ctx.model.availableModels({ reuseLocal: true, usableOnly: false });
			this.lastModels = Array.isArray(choices) ? choices : [];
			this.postToClient(null, { type: 'models', models: this.lastModels });
		} catch {
			// Leave last catalog in place.
		}
	}

	private async probeProviders(): Promise<void> {
		const config = this.ctx.settings.get() as Config;
		const entries = providersOf(config);
		const phase1 = entries.map(entry => {
			const envs = asList(entry.keyEnv);
			const envHit = envs.find(name => Boolean(process.env[name]?.trim()));
			const hasKeychain = Boolean(entry.base && this.host.files.secret(providerSecretKey(entry.base)));
			const key = envHit ? `env ${envHit}` : hasKeychain ? 'keychain' : 'missing';
			const row = {
				id: entry.id,
				definitionId: definitionIdOf(entry as never),
				base: entry.base,
				model: entry.model ?? '',
				key,
				listed: 0,
				probing: true,
				error: '',
			};
			this.statusRows.set(entry.id, row);
			return row;
		});
		this.postToClient(null, { type: 'providerStatus', rows: phase1 });

		const workers = 4;
		let index = 0;
		const runOne = async (): Promise<void> => {
			while (index < entries.length) {
				const i = index++;
				const entry = entries[i];
				const prev = this.statusRows.get(entry.id) ?? phase1[i];
				try {
					const probed = await this.ctx.model.probeProvider?.(entry) as { models?: unknown[]; error?: string } | undefined;
					this.statusRows.set(entry.id, {
						...prev,
						probing: false,
						listed: Array.isArray(probed?.models) ? probed.models.length : 0,
						error: probed?.error ? this.mask(probed.error) : '',
					});
				} catch (error) {
					this.statusRows.set(entry.id, {
						...prev,
						probing: false,
						error: this.mask(describe(error)),
					});
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(workers, entries.length) }, () => runOne()));
		this.postToClient(null, { type: 'providerStatus', rows: entries.flatMap(e => {
			const r = this.statusRows.get(e.id);
			return r ? [r] : [];
		}) });
	}

	pushState(requestId?: SettingsGuestMessage['requestId'], initial = false, clientId: string | null = null): void {
		const config = this.ctx.settings.get() as Record<string, any>;
		const user = this.ctx.settings.getForScope?.('user') ?? readSettings(this.host.settingsPath('user')).data;
		const layers = this.host.layers();
		const session = this.ctx.sessions.displayActive?.() ?? this.ctx.sessions.active();
		const sessionConfig = session ? this.ctx.settings.get(session) : undefined;
		this.observeSession(session, sessionConfig);
		const entries = providersOf(config as Config);
		const workspaceConfig = panelConfig(config);
		const files = this.scopeFiles();
		const dependencies = this.pluginDependencies();
		const pluginHost = this.ctx.get?.('plugins');
		const facts = modelFacts(this.harness, sessionConfig ?? config);

		const message: Record<string, unknown> = {
			type: 'state',
			requestId,
			selectedScope: this.selectedScope,
			providerLayers: this.ctx.settings.providerLayers?.() ?? { user: layers.user.providers ?? {}, workspace: layers.workspace.providers ?? {} },
			providerIssues: this.ctx.settings.providerIssues?.() ?? [],
			sessionConfig: sessionConfig ? { ...panelConfig(sessionConfig), thinking: facts.thinking, modelWindow: facts.modelWindow, reasoningEffortResolved: facts.reasoningEffortResolved } : null,
			sessionAvailable: Boolean(session),
			sessionTitle: session?.title ?? '',
			session: session ? {
				id: session.id,
				title: session.title,
				overrides: Object.keys(this.ctx.settings.sessionOverlay?.(session) ?? {}),
				revision: this.sessionRevision,
			} : null,
			sessionKeys: [...SESSION_KEYS],
			config: { ...workspaceConfig, thinking: facts.thinking, modelWindow: facts.modelWindow, reasoningEffortResolved: facts.reasoningEffortResolved },
			layerConfigs: {
				user: { ...panelConfig(user), providers: (user as Record<string, any>).providers },
				workspace: { ...workspaceConfig, providers: config.providers },
			},
			layerKeys: { user: Object.keys(layers.user ?? {}), workspace: Object.keys(layers.workspace ?? {}) },
			mcpLayers: { user: layers.user?.mcpServers ?? {}, workspace: layers.workspace?.mcpServers ?? {} },
			subagents: {
				grants: config.subagents,
				agents: (this.ctx.catalog?.agents ?? []).map((agent: any) => {
					const grant = subagentGrant(config as Config, agent);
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
						canFiles: listed.some((name: string) => {
							const tool = this.ctx.tools.get(name);
							return tool?.capability === 'rw' && tool.trackedWrite === true;
						}),
						canTest: listed.some((name: string) => this.ctx.tools.get(name)?.capability === 'shell_test'),
						defaultGrant: subagentGrant({ subagents: {} } as Config, agent),
						files: grant.files,
						test: grant.test,
					};
				}),
			},
			plugins: {
				rows: dependencies,
				dependencies,
				project: String(pluginHost?.projectFile ?? join(this.host.directory, '.comonad', 'cordis.yml')),
				user: String(pluginHost?.userFile ?? join(this.host.home(), '.comonad', 'cordis.yml')),
				writable: String(pluginHost?.patchFile ?? join(this.host.home(), '.comonad', 'cordis.yml')),
				trusted: this.host.trusted(),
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
			...(initial || !this.lastModels.length ? { models: this.lastModels } : {}),
			endpoints: entries.map(entry => ({
				id: entry.id,
				definitionId: definitionIdOf(entry as never),
				providerLabel: providerLabelFor(definitionIdOf(entry as never)),
				base: entry.base,
				model: entry.model ?? '',
				origin: entry.origin ?? 'user',
			})),
			definitions: (this.ctx.model.definitions?.() ?? []).map((def: any) => ({
				id: def.id,
				label: providerLabelFor(def.id),
				baseURL: def.baseURL ?? '',
				wires: Object.keys(def.wires ?? {}),
			})),
			providerStatus: entries.flatMap(entry => {
				const row = this.statusRows.get(entry.id);
				return row ? [row] : [];
			}),
			mcpServers: config.mcpServers ?? {},
			mcp: this.ctx.mcp.status(),
			tools: (this.ctx.tools.all?.() ?? []).map((tool: any) => ({
				name: tool.name,
				capability: tool.capability,
				network: tool.needsNetwork,
				workspace: tool.needsWorkspace,
				description: tool.description,
			})),
			workspace: config.workingDirectory || this.host.directory,
			home: this.host.home(),
			settingsFiles: files,
			folderOpen: Boolean(this.host.directory),
			trusted: this.host.trusted(),
			environment: { remote: '', sandbox: this.host.sandboxKind() },
			localProviders: this.ctx.model.localProviders?.() ?? [],
			localModelHost: this.ctx.model.localStatus?.() ?? { state: 'connected' },
		};
		this.postToClient(clientId, message);
		void this.refreshModels();
	}

	private async promptsSlice(scope: SettingsTarget): Promise<Record<string, unknown>> {
		const targetScope: 'user' | 'workspace' = scope === 'workspace' && this.host.trusted() ? 'workspace' : 'user';
		const data = readSettings(this.host.settingsPath(targetScope)).data;
		const session = this.ctx.sessions.displayActive?.() ?? this.ctx.sessions.active();
		const layout = data.prompts ? parsePromptLayout(data.prompts) : defaultPromptLayout();
		const toolsLayout = this.ctx.tools.layout?.() ?? [];
		const toolsBlock = layout.find(b => b.id === 'comonad-tools');
		return {
			scope: targetScope,
			prompts: {
				sessionId: session?.id ?? null,
				chat: layout,
				toolsBlockEnabled: toolsBlock ? toolsBlock.enabled !== false : true,
				comonad: COMONAD_BLOCKS.map((block) => {
					const row = layout.find(b => b.id === block.id);
					return {
						id: block.id,
						title: block.name,
						enabled: row ? row.enabled !== false : true,
						prefix: row?.prefix ?? DEFAULT_BLOCK_PREFIX[block.id] ?? '',
						defaultPrefix: DEFAULT_BLOCK_PREFIX[block.id] ?? '',
						body: '',
						tokens: 0,
					};
				}),
				tools: toolsLayout.map((entry: any) => ({
					name: entry.tool.name,
					enabled: Boolean(entry.enabled),
					description: this.mask(String(entry.tool.description ?? '')),
					parameters: entry.tool.parameters ?? {},
					capability: entry.tool.capability,
					network: entry.tool.needsNetwork,
					workspace: entry.tool.needsWorkspace,
					tokens: estimateTokens(JSON.stringify(entry.tool.parameters ?? {}) + (entry.tool.description ?? '')),
					offered: entry.offered !== false,
					reason: entry.reason ?? '',
				})),
				defaults: defaultPromptLayout(),
			},
		};
	}

	handle(clientId: string, raw: unknown): void {
		const message = raw as SettingsGuestMessage | null;
		if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
			return;
		}
		this.activeClients.add(clientId);
		this.queue = this.queue.then(() => this.dispatch(clientId, message)).catch((error) => {
			this.postToClient(clientId, {
				type: 'error',
				requestId: message.requestId,
				message: this.mask(describe(error)),
			});
		});
	}

	private ok(clientId: string, requestId: SettingsGuestMessage['requestId'], message: string, extra: Record<string, unknown> = {}): void {
		this.postToClient(clientId, { type: 'ok', requestId, message, ...extra });
		this.pushState(undefined, false, null);
	}

	private checkSessionTarget(message: { sessionId?: string; revision?: number }): Record<string, any> {
		const session = this.ctx.sessions.displayActive?.() ?? this.ctx.sessions.active();
		if (!session) {
			throw new Error('No active chat to edit.');
		}
		if (message.sessionId && message.sessionId !== session.id) {
			throw new Error('The active chat changed while settings were open. Please try again.');
		}
		if (typeof message.revision === 'number' && message.revision !== this.sessionRevision) {
			throw new Error('This chat’s settings changed elsewhere. Refreshed — please retry.');
		}
		return session;
	}

	private writeLayer(scope: 'user' | 'workspace', mutator: (current: Record<string, unknown>) => Record<string, unknown>): void {
		if (scope === 'workspace' && !this.host.trusted()) {
			throw new Error('Trust this workspace before saving workspace settings.');
		}
		const file = this.host.settingsPath(scope);
		const current = { ...readSettings(file).data };
		const next = mutator(current);
		mkdirSync(resolve(file, '..'), { recursive: true });
		writeSettings(file, next);
		this.host.reloadSettings();
		this.ctx.emit?.('settings/changed');
	}

	private async dispatch(clientId: string, message: SettingsGuestMessage): Promise<void> {
		const reqId = message.requestId;
		switch (message.type) {
			case 'ready':
				this.pushState(reqId, true, clientId);
				if (this.pendingNavigate) {
					const nav = this.pendingNavigate;
					this.pendingNavigate = null;
					this.postToClient(clientId, nav);
				}
				void this.probeProviders();
				return;
			case 'refresh':
				await this.refreshModels();
				void this.probeProviders();
				this.pushState(reqId, false, clientId);
				return;
			case 'listDirs': {
				const target = resolve(typeof message.path === 'string' && message.path ? message.path : this.host.directory);
				if (!existsSync(target)) {
					this.postToClient(clientId, { type: 'dirs', requestId: reqId, path: target, parent: resolve(target, '..'), entries: [], error: 'Directory not found.' });
					return;
				}
				const entries = readdirSync(target, { withFileTypes: true })
					.filter(e => e.isDirectory() && !e.name.startsWith('.'))
					.map(e => ({ name: e.name, path: join(target, e.name) }))
					.sort((a, b) => a.name.localeCompare(b.name))
					.slice(0, 300);
				this.postToClient(clientId, { type: 'dirs', requestId: reqId, path: target, parent: resolve(target, '..'), entries });
				return;
			}
			case 'selectScope':
				if (message.scope === 'user' || message.scope === 'workspace' || message.scope === 'session') {
					this.selectedScope = message.scope;
				}
				this.pushState(reqId, false, clientId);
				return;
			case 'close':
				this.activeClients.delete(clientId);
				this.onClose();
				return;
			case 'openConfig': {
				const target = message.scope === 'workspace' ? 'workspace' : 'user';
				const file = this.host.settingsPath(target);
				if (typeof ensureSettingsFile === 'function') {
					ensureSettingsFile(file);
				} else if (!existsSync(file)) {
					mkdirSync(resolve(file, '..'), { recursive: true });
					writeFileSync(file, '{}\n', 'utf8');
				}
				this.onOpenConfigFile(file);
				return;
			}
			case 'resetSession': {
				const session = this.checkSessionTarget(message);
				this.ctx.sessions.resetSettings(session);
				this.ctx.emit?.('settings/changed');
				this.ok(clientId, reqId, 'Cleared chat settings overrides.');
				return;
			}
			case 'resetSetting': {
				const key = String(message.key ?? '');
				const scope = message.scope ?? this.selectedScope;
				if (scope === 'session') {
					const session = this.checkSessionTarget(message);
					const overlay = { ...(this.ctx.settings.sessionOverlay?.(session) ?? {}) };
					delete overlay[key];
					this.ctx.sessions.updateSettings(session, { [key]: undefined });
					this.ctx.emit?.('settings/changed');
				} else {
					this.writeLayer(scope === 'workspace' ? 'workspace' : 'user', (current) => {
						delete current[key];
						return current;
					});
				}
				this.ok(clientId, reqId, `Reset ${key} to inherit.`);
				return;
			}
			case 'saveAgent': {
				const scope = message.scope ?? this.selectedScope;
				const currentConfig = scope === 'session'
					? this.ctx.settings.get(this.checkSessionTarget(message))
					: this.ctx.settings.get();
				const patch = typeof normalizeAgentPatch === 'function'
					? normalizeAgentPatch(message.config ?? {}, currentConfig)
					: (message.config ?? {});
				if (patch.permissions && typeof patch.permissions === 'object') {
					const perms = patch.permissions as Record<string, string[]>;
					for (const bucket of ['deny', 'ask', 'allow'] as const) {
						if (Array.isArray(perms[bucket])) {
							for (const line of perms[bucket]) {
								if (line.trim() && typeof parseRule === 'function') {
									parseRule(line.trim());
								}
							}
						}
					}
				}
				if (scope === 'session') {
					const session = this.checkSessionTarget(message);
					this.ctx.sessions.updateSettings(session, patch);
					this.ctx.emit?.('settings/changed');
				} else {
					this.writeLayer(scope === 'workspace' ? 'workspace' : 'user', (current) => ({ ...current, ...patch }));
				}
				this.ok(clientId, reqId, 'Saved.');
				return;
			}
			case 'cleanScratch': {
				const res = await this.ctx.scratch?.clean?.({});
				this.ok(clientId, reqId, `Removed ${res?.removed ?? 0} scratch tree(s) (skipped ${res?.skipped ?? 0}).`);
				return;
			}
			case 'saveSubagents': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const sanitized = typeof sanitizeSubagentGrants === 'function'
					? sanitizeSubagentGrants(message.subagents ?? {})
					: message.subagents;
				this.writeLayer(scope, (current) => ({ ...current, subagents: sanitized }));
				this.ok(clientId, reqId, 'Saved subagent grants.');
				return;
			}
			case 'openLocalModels':
				this.ui.notify('info', 'Desktop runs models directly on this computer — manage them under Providers above.');
				return;
			case 'reconnectLocal':
				this.ctx.model?.invalidateLocalCatalog?.();
				this.ok(clientId, reqId, 'Local catalog refreshed.');
				return;
			case 'configureModel': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const res = await configureModelWizard(this.host, this.harness, this.ui, { scope });
				if (res.saved && res.providerId) {
					this.pushState(reqId, false, null);
					this.postToClient(clientId, { type: 'editProvider', id: res.providerId, scope });
				}
				return;
			}
			case 'saveProvider': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const entry = (message.entry ?? {}) as Record<string, unknown>;
				const id = String(entry.id ?? '').trim();
				if (!id) {
					throw new Error('Provider ID is required.');
				}
				const file = this.host.settingsPath(scope);
				const current = readSettings(file).data;
				const prevProviders = (current.providers ?? {}) as Record<string, unknown>;
				if (typeof message.baseJson === 'string' && message.baseJson && JSON.stringify(prevProviders) !== message.baseJson) {
					throw new Error('Providers changed on disk. Refresh and try again.');
				}
				const { id: _ignored, ...rest } = entry;
				this.writeLayer(scope, (data) => ({
					...data,
					providers: { ...((data.providers as Record<string, unknown>) ?? {}), [id]: rest },
				}));
				this.ctx.emit?.('llm/keys-changed');
				this.ok(clientId, reqId, `Saved provider ${id}.`);
				return;
			}
			case 'saveProviders': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const parsed = JSON.parse(String(message.json ?? '{}')) as Record<string, unknown>;
				const validated = sanitizeProviderLayer(parsed);
				if (validated.errors.length > 0) {
					throw new Error(validated.errors.join('; '));
				}
				this.writeLayer(scope, (data) => ({ ...data, providers: validated.providers }));
				this.ctx.emit?.('llm/keys-changed');
				this.ok(clientId, reqId, 'Saved providers JSON.');
				return;
			}
			case 'deleteProvider': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const id = String(message.id ?? '');
				this.writeLayer(scope, (data) => {
					const providers = { ...((data.providers as Record<string, unknown>) ?? {}) };
					delete providers[id];
					return { ...data, providers };
				});
				this.ok(clientId, reqId, `Deleted provider ${id}.`);
				return;
			}
			case 'disableProvider': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const id = String(message.id ?? '');
				const base = typeof message.base === 'string' ? message.base : '';
				if (base && this.host.files.secret(providerSecretKey(base))) {
					const choice = await this.ui.confirm({
						title: `Disable ${id}`,
						message: 'Forget the stored API key for this endpoint too?',
						buttons: [
							{ id: 'keep', label: 'Disable and keep key', kind: 'primary' },
							{ id: 'forget', label: 'Disable and forget key', kind: 'danger' },
							{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
						],
					});
					if (!choice || choice === 'cancel') {
						return;
					}
					if (choice === 'forget') {
						this.host.files.setSecret(providerSecretKey(base));
					}
				}
				this.writeLayer(scope, (data) => ({
					...data,
					providers: { ...((data.providers as Record<string, unknown>) ?? {}), [id]: null },
				}));
				this.ok(clientId, reqId, `Disabled provider ${id}.`);
				return;
			}
			case 'resetProvider': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const id = String(message.id ?? '');
				this.writeLayer(scope, (data) => {
					const providers = { ...((data.providers as Record<string, unknown>) ?? {}) };
					delete providers[id];
					return { ...data, providers };
				});
				this.ok(clientId, reqId, `Reset provider ${id}.`);
				return;
			}
			case 'setProviderKey': {
				const base = String(message.base ?? '');
				const id = String(message.id ?? base);
				if (!base) {
					throw new Error('Base URL is required before setting a key.');
				}
				const key = await this.ui.input({
					title: `Set API key for ${id}`,
					prompt: `Stored privately for ${base}`,
					password: true,
				});
				if (!key?.trim()) {
					return;
				}
				this.host.redactor.add(key.trim());
				this.host.files.setSecret(providerSecretKey(base), key.trim());
				this.ctx.emit?.('llm/keys-changed');
				void this.probeProviders();
				this.ok(clientId, reqId, `Saved API key for ${id}.`);
				return;
			}
			case 'forgetKey': {
				const base = String(message.base ?? '');
				const id = String(message.id ?? base);
				if (!base) {
					return;
				}
				const confirm = await this.ui.confirm({
					title: `Forget key for ${id}?`,
					message: `Delete the stored API key for ${base}?`,
					buttons: [
						{ id: 'forget', label: 'Forget key', kind: 'danger' },
						{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
					],
				});
				if (confirm !== 'forget') {
					return;
				}
				this.host.files.setSecret(providerSecretKey(base));
				this.ctx.emit?.('llm/keys-changed');
				void this.probeProviders();
				this.ok(clientId, reqId, `Forgot API key for ${id}.`);
				return;
			}
			case 'setKeySource': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const id = String(message.id ?? '');
				const source = message.source === 'env' ? 'env' : 'keychain';
				this.writeLayer(scope, (data) => {
					const providers = { ...((data.providers as Record<string, Record<string, unknown>>) ?? {}) };
					if (providers[id] && typeof providers[id] === 'object') {
						providers[id] = { ...providers[id], keySource: source };
					}
					return { ...data, providers };
				});
				this.ok(clientId, reqId, `Updated key source for ${id}.`);
				return;
			}
			case 'editKeyEnv': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const id = String(message.id ?? '');
				const typed = await this.ui.input({
					title: `Environment variable(s) for ${id}`,
					prompt: 'Comma-separated env var names (empty to clear)',
					placeholder: 'OPENAI_API_KEY',
				});
				if (typed === undefined) {
					return;
				}
				const list = typed.split(',').map(s => s.trim()).filter(Boolean);
				this.writeLayer(scope, (data) => {
					const providers = { ...((data.providers as Record<string, Record<string, unknown>>) ?? {}) };
					if (providers[id] && typeof providers[id] === 'object') {
						providers[id] = { ...providers[id], keyEnv: list.length === 0 ? undefined : list.length === 1 ? list[0] : list };
					}
					return { ...data, providers };
				});
				this.ok(clientId, reqId, `Updated keyEnv for ${id}.`);
				return;
			}
			case 'probeProviders':
				await this.probeProviders();
				this.postToClient(clientId, { type: 'ok', requestId: reqId, message: 'Provider catalog refreshed.' });
				return;
			case 'saveRoutes': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				this.writeLayer(scope, (data) => ({ ...data, modelRoutes: message.routes ?? {} }));
				this.ok(clientId, reqId, 'Saved model routing.');
				return;
			}
			case 'saveMcp': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const parsed = sanitizeMcpServers(JSON.parse(String(message.json ?? '{}')));
				this.writeLayer(scope, (data) => ({ ...data, mcpServers: parsed }));
				await this.ctx.mcp.reload?.();
				this.ok(clientId, reqId, 'Saved and reloaded MCP servers.');
				return;
			}
			case 'reloadMcp':
				await this.ctx.mcp.reload?.();
				this.ok(clientId, reqId, 'Reloaded MCP servers.');
				return;
			case 'plugins': {
				const pluginHost = this.ctx.get?.('plugins');
				const action = message.action ?? 'reload';
				if (action === 'reload') {
					await pluginHost?.reload?.();
					this.ok(clientId, reqId, 'Reloaded plugins.');
				} else if (action === 'toggle' && message.id) {
					await pluginHost?.set?.(String(message.id), { disabled: Boolean(message.disabled) });
					this.ok(clientId, reqId, `${message.disabled ? 'Disabled' : 'Enabled'} ${message.id}.`);
				} else if (action === 'uninstall' && message.id) {
					const choice = await this.ui.confirm({
						title: `Uninstall plugin "${message.id}"?`,
						message: 'Remove this plugin from your configuration?',
						buttons: [
							{ id: 'yes', label: 'Uninstall', kind: 'danger' },
							{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
						],
					});
					if (choice === 'yes') {
						await pluginHost?.uninstall?.(message.id);
						this.ok(clientId, reqId, `Uninstalled ${message.id}.`);
					}
				} else if (action === 'install') {
					const dir = await this.ui.input({
						title: 'Install plugin',
						prompt: 'Enter the absolute path to a plugin directory',
					});
					if (dir?.trim()) {
						await pluginHost?.install?.(dir.trim());
						this.ok(clientId, reqId, 'Plugin installed.');
					}
				}
				return;
			}
			case 'pluginTree': {
				const id = String(message.id ?? '');
				const nodes = this.pluginDependencies();
				const row = nodes.find(r => r.id === id);
				this.postToClient(clientId, {
					type: 'pluginTree',
					requestId: reqId,
					id,
					text: row?.tree || JSON.stringify(row ?? {}, null, 2),
				});
				return;
			}
			case 'prompts': {
				const scope: SettingsTarget = message.scope === 'workspace' ? 'workspace' : 'user';
				this.postToClient(clientId, {
					type: 'prompts',
					requestId: reqId,
					...(await this.promptsSlice(scope)),
				});
				return;
			}
			case 'inspectPrompts': {
				const session = this.ctx.sessions.displayActive?.() ?? this.ctx.sessions.active();
				const preview = session && this.ctx.agent.promptPreview
					? await this.ctx.agent.promptPreview(session.id)
					: { sessionId: session?.id ?? '', messages: [], tools: [], tokens: 0 };
				this.postToClient(clientId, {
					type: 'inspectPrompts',
					requestId: reqId,
					preview,
					refreshedAt: Date.now(),
				});
				return;
			}
			case 'savePrompts': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const prompts = parsePromptLayout(message.prompts);
				this.writeLayer(scope, (data) => ({ ...data, prompts }));
				this.postToClient(clientId, {
					type: 'prompts',
					requestId: reqId,
					saved: 'prompts',
					...(await this.promptsSlice(scope)),
				});
				return;
			}
			case 'saveTools': {
				const scope: 'user' | 'workspace' = message.scope === 'workspace' ? 'workspace' : 'user';
				const toolPrompts = parseToolLayout(message.toolPrompts);
				this.writeLayer(scope, (data) => ({ ...data, toolPrompts }));
				this.postToClient(clientId, {
					type: 'prompts',
					requestId: reqId,
					saved: 'tools',
					...(await this.promptsSlice(scope)),
				});
				return;
			}
			default:
				// Verify exhaustive reference to CONFIG_KEYS / keep linter clean.
				void CONFIG_KEYS;
				return;
		}
	}

	dispose(): void {
		if (this.pushTimer) {
			clearTimeout(this.pushTimer);
		}
	}
}
