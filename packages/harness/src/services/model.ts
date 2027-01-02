// SPDX-License-Identifier: AGPL-3.0-only
import { Service, type Context } from 'cordis';
import { hash } from 'node:crypto';
import {
	EFFORT_ORDER,
	costFor,
	normalizeEndpoint,
	parseModelRef,
	providerSecretKey,
	resolveThinking,
	workspaceProviderSecretKey,
	type ChatRequest,
	type ChatResult,
	type Disposable,
	type InvocationContext,
	type KeyProvider,
	type ModelInfo,
	type ModelRuntime,
	type ProtocolDefinition,
	type ProviderDefinition,
	type ProviderEntry,
	type ThinkingView,
	type UsageRecord,
} from '@comonad/model';
import { ModelHost, type CompleteCall, type QuietCall } from '@comonad/model-host';
import type { ModelChoiceWire, ModelProfileWire, ModelSetupChoiceWire } from '@comonad/protocol';
import { credentialRef, resolveCredential } from '../lib/credentials';
import type { SettingsScope } from '../lib/settings-file';
import { ModelBridgePausedError, type LocalModelState, type LocalModelStatus } from './model-bridge-client';
import { cancellation, waitForSignal } from './model-bridge-rpc';

export { providerLabel as providerLabelFor } from '@comonad/model-host';
export type { CompleteCall, QuietCall };
export type ModelChoice = ModelChoiceWire;
export type ModelSetupChoice = ModelSetupChoiceWire;

/** Internal destination. Stored policies and provider references retain their public spellings. */
export interface ModelHostRoute {
	readonly hostId: string;
	readonly model: string;
}

/** Choices of one definition, in menu order, for grouped pickers. Auto is excluded. */
export interface ModelGroup {
	definitionId: string;
	providerLabel: string;
	scope?: 'local' | 'remote';
	choices: ModelChoice[];
}

export interface LocalProviderRow {
	id: string;
	definitionId: string;
	providerLabel: string;
	base: string;
	model: string;
	/** How many models this provider lists; the row shows one (the default) plus the count. */
	models: number;
	needsKey: boolean;
	scope: 'local';
}

/** The bridge's state plus what the last catalog read learned; one object feeds both panels. */
export interface LocalModelStatusView extends LocalModelStatus {
	/** The rows below are the last known set; the host could not be asked. */
	stale: boolean;
	catalogError?: string;
	providers: number;
}

/** Why a model id cannot run, so a notice can say "disconnected" instead of "gone". */
export type ModelUnavailableReason = 'none' | 'local-disconnected' | 'local-missing' | 'local-incompatible' | 'unknown';

/** Group rows by definition, first-appearance order; the Auto row (`id === 'auto'`) is not grouped. */
export function groupModelChoices(choices: readonly ModelChoice[]): ModelGroup[] {
	const groups: ModelGroup[] = [];
	const byDefinition = new Map<string, ModelGroup>();
	for (const choice of choices) {
		if (choice.id === 'auto' || !choice.definitionId) {
			continue;
		}
		const key = `${choice.scope ?? 'remote'}:${choice.definitionId}`;
		let group = byDefinition.get(key);
		if (!group) {
			group = {
				definitionId: choice.definitionId,
				providerLabel: choice.providerLabel,
				...(choice.scope ? { scope: choice.scope } : {}),
				choices: [],
			};
			byDefinition.set(key, group);
			groups.push(group);
		}
		group.choices.push(choice);
	}
	return groups;
}

export interface ProviderKeyInfo {
	source: 'stored' | 'env' | 'none';
	envName?: string;
	stored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	env: boolean;
	preferred: 'keychain' | 'env';
	error?: string;
}

declare module 'cordis' {
	interface Context {
		model: Model;
	}
}

export class Model extends Service {
	static inject = ['settings', 'host', 'log', 'localModelClient'];

	private readonly runtimeHost: ModelHost;
	private readonly initialCatalog: Promise<void>;
	private pendingCatalog?: Promise<void>;
	private readonly shutdown = new AbortController();
	private readonly keyLogged = new Set<string>();
	private localChoices: ModelChoice[] = [];
	private localProfiles: Record<string, ModelProfileWire> = {};
	/** The last local catalog could not be refreshed; `localChoices` is the last known set. */
	private localStale = false;
	private localError: string | undefined;
	private localFailureLogged: string | undefined;
	private localState: LocalModelState | undefined;

	constructor(ctx: Context) {
		super(ctx, 'model');
		const keys: KeyProvider = {
			defaultKeySource: ctx.host.defaultKeySource,
			keyFor: async (baseURL, _providerId, origin) => {
				const user = await resolveCredential(this.ctx.host, credentialRef(providerSecretKey(baseURL)));
				this.ctx.log.redactor.add(user);
				const workspace = this.ctx.host.workspace();
				if (origin === 'workspace' && workspace) {
					const scoped = await resolveCredential(
						this.ctx.host, credentialRef(workspaceProviderSecretKey(workspace, baseURL)),
					);
					if (scoped) {
						this.ctx.log.redactor.add(scoped);
						return scoped;
					}
				}
				return user || undefined;
			},
			env: (name) => {
				const value = this.ctx.host.env(name);
				this.ctx.log.redactor.add(value);
				return value || undefined;
			},
		};
		this.runtimeHost = new ModelHost({
			keys,
			entries: () => this.ctx.settings.providers(),
			log: (line) => this.ctx.log.message(line),
		});
		// A settings file can be edited outside either panel. Invalidate only changed
		// endpoints, but also refresh the menu if their order (and thus Auto) changed.
		const identities = () => new Map(ctx.settings.providers().map(entry => [
			entry.id,
			hash('sha256', JSON.stringify([entry, entry.origin === 'workspace' ? ctx.host.workspace() : undefined])),
		]));
		let previous = identities();
		ctx.on('settings/changed', () => {
			const next = identities();
			let changed = [...previous.keys()].join(',') !== [...next.keys()].join(',');
			for (const [id, identity] of previous) {
				if (identity !== next.get(id)) {
					this.runtimeHost.invalidateCatalog(id);
					changed = true;
				}
			}
			previous = next;
			if (changed) {
				ctx.emit('model/catalog-changed');
			}
		});
		ctx.effect(() => () => this.shutdown.abort());
		this.initialCatalog = this.refreshLocalCatalog(false, true);
	}

	private get runtime(): ModelRuntime {
		return this.runtimeHost.runtime;
	}

	/** The test seam: a protocol definition (often a fake) the runtime will run. */
	registerProtocol(def: ProtocolDefinition): Disposable {
		return this.runtime.registerProtocol(def);
	}

	registerDefinition(def: ProviderDefinition): Disposable {
		return this.runtimeHost.registerDefinition(def);
	}

	definitions(): ProviderDefinition[] {
		return this.runtimeHost.definitions();
	}

	private effectiveModel(model: string): string {
		const wanted = model.trim();
		if (wanted !== 'auto') {
			return wanted;
		}
		return this.localChoices.find((choice) => !choice.needsKey)?.id
			?? this.localChoices[0]?.id
			?? 'auto';
	}

	/** A bare local provider executes its current default. Use its profile for budgets and labels. */
	private metadataRef(policyModel: string): string {
		const model = this.effectiveModel(policyModel);
		const ref = parseModelRef(model);
		if (ref.scope !== 'local' || ref.model) {
			return model;
		}
		const provider = ref.providerId ?? parseModelRef(this.localChoices[0]?.id ?? '').providerId;
		const rows = this.localChoices.filter((choice) => choice.id.startsWith(`local/${provider}:`));
		return rows.find((choice) => choice.default)?.id ?? rows[0]?.id ?? model;
	}

	/** local/ always goes to the selected bridge. remote/ and unscoped refs run here. */
	resolveRoute(policyModel: string): ModelHostRoute {
		const model = this.effectiveModel(policyModel);
		return parseModelRef(model).scope === 'local'
			? { hostId: this.ctx.localModelClient.hostId, model }
			: { hostId: 'runtime', model: model.replace(/^remote\//, '') };
	}

	private async dispatch<T extends { model: string; ctx: InvocationContext; onEvent?: ChatRequest['onEvent'] }, R>(
		call: T,
		runtime: (input: T) => Promise<R>,
		bridge: (input: T) => Promise<R>,
	): Promise<R> {
		const signal = AbortSignal.any([call.ctx.signal, this.shutdown.signal]);
		if (signal.aborted) {
			throw cancellation(signal);
		}
		// A first turn must make the same Auto choice as a later turn with a warm menu.
		if (call.model.trim() === 'auto') {
			await waitForSignal(this.initialCatalog, signal);
		}
		if (signal.aborted) {
			throw cancellation(signal);
		}
		const route = this.resolveRoute(call.model);
		const routed = { ...call, model: route.model, ctx: { ...call.ctx, signal } };
		if (route.hostId === 'runtime') {
			return runtime(routed);
		}
		try {
			const result = await bridge(routed);
			if (this.localStale) {
				void this.refreshLocalCatalog(false, true);
			}
			return result;
		} catch (error) {
			if (signal.aborted || !(error instanceof ModelBridgePausedError)) {
				throw error;
			}
			const status = this.ctx.localModelClient.status();
			if (status.state !== 'ready' && status.state !== 'idle') {
				this.markLocalFailure(status.error ?? 'Local model host is not available');
			}
			const fallback = this.ctx.localModelClient.fallbackModel;
			if (!fallback || error.outcome !== 'not-sent' || error.code === 'timeout') {
				throw error;
			}
			const message = `Model host ${route.hostId} unavailable. Using configured fallback ${fallback}.`;
			this.ctx.log.message(message);
			call.onEvent?.({ type: 'notice', kind: 'fallback', message });
			return runtime({ ...routed, model: fallback });
		}
	}

	stream(request: ChatRequest): Promise<ChatResult> {
		return this.dispatch(request, (call) => this.runtimeHost.stream(call), (call) => this.ctx.localModelClient.chat(call));
	}

	chat(request: ChatRequest): Promise<ChatResult> {
		return this.dispatch(request, (call) => this.runtimeHost.chat(call), (call) => this.ctx.localModelClient.chat(call));
	}

	complete(request: CompleteCall): Promise<string> {
		return this.dispatch(request, (call) => this.runtimeHost.complete(call), (call) => this.ctx.localModelClient.complete(call));
	}

	completeQuiet(request: QuietCall): Promise<string> {
		return this.dispatch(request, (call) => this.runtimeHost.completeQuiet(call), (call) => this.ctx.localModelClient.completeQuiet(call));
	}

	choose(
		policyModel: string,
		request: { instruct: string; choices: { id: string; description: string }[] },
		ctx: InvocationContext,
		onUsage?: (usage: UsageRecord) => void,
	): Promise<string> {
		return this.runtimeHost.choose(policyModel, request, ctx, onUsage, (call) => this.complete(call));
	}

	async availableModels(options: { refresh?: boolean; refreshLocal?: boolean; reuseLocal?: boolean; usableOnly?: boolean; signal?: AbortSignal } = {}): Promise<ModelChoice[]> {
		const bases = new Map(this.ctx.settings.providers().map((entry) => [entry.id, normalizeEndpoint(entry.base)]));
		// The bridge and remote hosts are independent. A local-catalog notification already
		// carries a completed refresh, so reading the new snapshot must not trigger another RPC.
		const [remote] = await Promise.all([
			this.runtimeHost.availableModels({ refresh: options.refresh, signal: options.signal ?? this.shutdown.signal }),
			options.reuseLocal && !options.refresh && !options.refreshLocal
				? undefined
				: this.refreshLocalCatalog(Boolean(options.refresh || options.refreshLocal)),
		]);
		// Keep each endpoint independently pickable. For duplicate models on one base,
		// prefer a usable key, then the declared default. Map preserves first appearance.
		const unique = new Map<string, ModelChoice>();
		for (const choice of remote) {
			const provider = parseModelRef(choice.id).providerId ?? '';
			const key = `${bases.get(provider) ?? provider} ${(choice.modelId ?? choice.id).toLowerCase()}`;
			const current = unique.get(key);
			if (!current || (current.needsKey && !choice.needsKey)
				|| (current.needsKey === choice.needsKey && choice.default && !current.default)) {
				unique.set(key, { ...choice, scope: 'remote' });
			}
		}
		const choices = [...unique.values()];
		// Stale rows stay pickable: the model is known, the bridge is not. The status line and the
		// row description say which half failed instead of pretending the provider was deleted.
		choices.push(...(this.localStale
			? this.localChoices.map((choice) => ({
					...choice,
					description: `${choice.description} · local host disconnected`,
				}))
			: this.localChoices));
		const firstChoice = choices.find((choice) => choice.id !== 'auto');
		const autoChoice = this.localChoices.find((choice) => !choice.needsKey)
			?? this.localChoices[0]
			?? firstChoice;
		if (autoChoice) {
			const description = autoChoice.scope === 'local'
				? `${autoChoice.id} — local model`
				: `${autoChoice.id.split(':')[0]} — the first provider, model ${autoChoice.modelId ?? ''}`;
			choices.push({
				id: 'auto',
				label: 'Auto',
				description,
				needsKey: autoChoice.needsKey,
				definitionId: '',
				providerLabel: '',
				scope: autoChoice.scope,
			});
		}
		// The chat menu asks for this: a row that cannot run (no key source) is a setup task, not a
		// model to pick. Settings keeps the unfiltered list, because that is where the key is fixed.
		return options.usableOnly ? choices.filter((choice) => !choice.needsKey) : choices;
	}

	setupChoices(): ModelSetupChoice[] {
		return this.runtimeHost.setupChoices();
	}

	/** A forced read follows an older read so the old response cannot overwrite the new catalog. */
	private refreshLocalCatalog(refresh = false, notify = false): Promise<void> {
		const pending = this.pendingCatalog;
		if (pending && !refresh) {
			return pending;
		}
		const next = (pending ?? Promise.resolve()).then(() => this.readLocalCatalog(refresh, notify)).finally(() => {
			if (this.pendingCatalog === next) {
				this.pendingCatalog = undefined;
			}
		});
		this.pendingCatalog = next;
		return next;
	}

	private async readLocalCatalog(refresh: boolean, notify: boolean): Promise<void> {
		if (this.shutdown.signal.aborted) {
			return;
		}
		const hadChoices = this.localChoices.length > 0;
		const client = this.ctx.localModelClient;
		if (!client.active && !(await client.ensureReady())) {
			if (this.shutdown.signal.aborted || (!hadChoices && client.status().state === 'idle')) {
				return;
			}
			// A disconnect is not a deletion: keep the last known rows and let the status explain why
			// they cannot run. Only a successful catalog read may shrink the list.
			this.markLocalFailure(client.status().error ?? 'Local model host is not available');
			return;
		}
		try {
			const catalog = await client.catalog({ refresh }, this.shutdown.signal);
			if (this.shutdown.signal.aborted) {
				return;
			}
			const statusChanged = this.noteLocalState() || this.localStale || this.localError !== undefined;
			this.localChoices = catalog.choices.map((choice) => ({
				...choice,
				id: `local/${choice.id}`,
				scope: 'local',
			}));
			this.localProfiles = Object.fromEntries(
				Object.entries(catalog.profiles).map(([ref, profile]) => [`local/${ref}`, profile]),
			);
			this.localStale = false;
			this.localError = undefined;
			this.localFailureLogged = undefined;
			if (statusChanged) {
				this.ctx.emit('model/local-status-changed');
			}
			if (notify || (!hadChoices && this.localChoices.length > 0)) {
				this.ctx.emit('model/local-catalog-changed');
			}
		} catch (error) {
			if (this.shutdown.signal.aborted) {
				return;
			}
			this.markLocalFailure(error instanceof Error ? error.message : String(error));
			if (hadChoices && notify) {
				this.ctx.emit('model/local-catalog-changed');
			}
		}
	}

	private markLocalFailure(message: string): void {
		const stateChanged = this.noteLocalState();
		const stale = this.localChoices.length > 0;
		const changed = stateChanged || this.localError !== message || this.localStale !== stale;
		this.localStale = stale;
		this.localError = message;
		if (!stale) {
			this.localProfiles = {};
		}
		if (this.localFailureLogged !== message) {
			this.localFailureLogged = message;
			this.ctx.log.message(`local model catalog failed: ${message}`);
		}
		if (changed) {
			this.ctx.emit('model/local-status-changed');
		}
	}

	/** Emits only when the bridge state itself moved (connecting → ready, ready → degraded, …). */
	private noteLocalState(): boolean {
		const state = this.ctx.localModelClient.status().state;
		const changed = this.localState !== state;
		this.localState = state;
		return changed;
	}

	/** The state the Models page and the chat banner render: bridge health plus catalog freshness. */
	localStatus(): LocalModelStatusView {
		return {
			...this.ctx.localModelClient.status(),
			stale: this.localStale,
			...(this.localError ? { catalogError: this.localError } : {}),
			providers: this.localProviders().length,
		};
	}

	/** Whether a model id can run now, and if not, which "not" the user should be told about. */
	unavailableReason(policyModel: string): ModelUnavailableReason {
		if (this.known(policyModel)) {
			return 'none';
		}
		const ref = parseModelRef(policyModel);
		if (ref.scope !== 'local') {
			return 'unknown';
		}
		const state = this.ctx.localModelClient.status().state;
		if (state === 'missing') {
			return 'local-missing';
		}
		if (state === 'incompatible') {
			return 'local-incompatible';
		}
		if (state !== 'ready') {
			return 'local-disconnected';
		}
		return 'unknown';
	}

	/** The Reconnect action: re-hello, then read the catalog the recovered host now owns. */
	async reconnectLocalHost(): Promise<boolean> {
		if (!(await this.ctx.localModelClient.reconnect())) {
			this.markLocalFailure(this.ctx.localModelClient.status().error ?? 'Local model host is not available');
			return false;
		}
		await this.refreshLocalCatalog(true, true);
		return true;
	}

	/** Read-only local provider summary for the remote Settings page. */
	localProviders(): LocalProviderRow[] {
		const counts = new Map<string, number>();
		const chosen = new Map<string, ModelChoice>();
		for (const choice of this.localChoices) {
			const ref = parseModelRef(choice.id);
			const providerId = ref.providerId ?? choice.id;
			counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
			// The row names the provider's configured default; the first listed model is only a
			// fallback when the endpoint does not list the default or no default is marked.
			const current = chosen.get(providerId);
			if (!current || (choice.default && !current.default)) {
				chosen.set(providerId, choice);
			}
		}
		const rows: LocalProviderRow[] = [];
		for (const [providerId, choice] of chosen) {
			const profile = this.localProfiles[choice.id];
			rows.push({
				id: providerId,
				definitionId: choice.definitionId,
				providerLabel: choice.providerLabel,
				base: profile?.base ?? '',
				model: profile?.model ?? choice.modelId ?? '',
				models: counts.get(providerId) ?? 1,
				needsKey: choice.needsKey,
				scope: 'local',
			});
		}
		return rows;
	}

	/**
	 * The same read, with the failure kept: the wizard says why a list is missing instead of silently
	 * offering the one model the instance declares.
	 */
	async probeModels(providerId: string, signal?: AbortSignal): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		const entry = this.provider(providerId);
		try {
			const live = await this.runtime.listModels(providerId, this.ctxOf(signal));
			const models = live.length ? live : entry ? this.runtimeHost.catalogModels(entry) : [];
			return { ids: models.map((model) => model.id), models };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const models = entry ? this.runtimeHost.catalogModels(entry) : [];
			return { ids: models.map((model) => model.id), models, error: message };
		}
	}

	/** The wizard's probe of an endpoint before its instance is saved. `key` is used once, never stored. */
	async probeProvider(instance: ProviderEntry, key?: string): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		try {
			const live = await this.runtime.listModelsOf(instance, this.ctxOf(), key || undefined);
			const models = live.length ? live : this.runtimeHost.catalogModels(instance, false);
			return { ids: models.map((model) => model.id), models };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const models = this.runtimeHost.catalogModels(instance, false);
			return { ids: models.map((model) => model.id), models, error: message };
		}
	}

	/** The user-level key for an endpoint, or ''. */
	private async userSecretFor(base: string): Promise<string> {
		return (await resolveCredential(this.ctx.host, credentialRef(providerSecretKey(base)))) ?? '';
	}

	/** The current workspace's key for an endpoint, or ''. */
	private async workspaceSecretFor(base: string): Promise<string> {
		const workspace = this.ctx.host.workspace();
		return workspace
			? ((await resolveCredential(this.ctx.host, credentialRef(workspaceProviderSecretKey(workspace, base)))) ?? '')
			: '';
	}

	/** The effective stored key for an endpoint in a scope; workspace falls back to user. */
	async storedKeyFor(base: string, scope: SettingsScope = 'user'): Promise<string> {
		const user = await this.userSecretFor(base);
		if (scope !== 'workspace') {
			return user;
		}
		return (await this.workspaceSecretFor(base)) || user;
	}

	/**
	 * Store a key for an endpoint in a scope. In bridge mode the local extension owns the
	 * SecretStorage and prompts locally; the `key` argument is deliberately ignored so a
	 * remote extension cannot accidentally persist a secret remotely.
	 */
	async setSecret(providerId: string, key: string, base?: string, scope: SettingsScope = 'user'): Promise<void> {
		const entry = this.provider(providerId);
		const endpoint = base ?? entry?.base;
		const workspaceId = scope === 'workspace' && this.ctx.host.workspace()
			? workspaceProviderSecretKey(this.ctx.host.workspace(), endpoint)
			: '';
		const id = workspaceId || providerSecretKey(endpoint);
		if (key) {
			await this.ctx.host.setSecret(id, key);
		} else {
			await this.ctx.host.deleteSecret(id);
		}
		// A credential belongs to the endpoint and can be shared across instance ids.
		// Other endpoints keep their account listings.
		const changedBase = normalizeEndpoint(endpoint ?? '');
		for (const provider of this.ctx.settings.providers()) {
			if (normalizeEndpoint(provider.base) === changedBase) {
				this.runtimeHost.invalidateCatalog(provider.id);
			}
		}
		this.keyLogged.clear();
		this.ctx.emit('llm/keys-changed');
	}

	/** Forget the key in a scope, then report the source that remains (workspace → user). */
	async forgetSecret(providerId: string, scope: SettingsScope, base?: string): Promise<void> {
		await this.setSecret(providerId, '', base, scope);
	}

	/** The key of an instance and where it came from, for the menu and the once-per-instance log. */
	async resolveKey(policyModel: string): Promise<string> {
		if (policyModel.trim() === 'auto') {
			await this.initialCatalog;
		}
		const effective = this.effectiveModel(policyModel);
		if (parseModelRef(effective).scope === 'local') {
			return '';
		}
		const resolved = await this.resolveCallFor(effective);
		this.noteKey(resolved.provider.providerId, resolved.provider.keySource);
		return resolved.provider.key ?? '';
	}

	/** Whether the model the policy names has a key; the UI asks before switching to a dead row. */
	async keyReady(policyModel: string): Promise<boolean> {
		if (policyModel.trim() === 'auto') {
			await this.initialCatalog;
		}
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localChoices.some((choice) => choice.id === effective && !choice.needsKey);
		}
		try {
			return (await this.runtime.credentialStatus(this.refFor(effective))).keySource !== 'none';
		} catch {
			return false;
		}
	}

	/**
	 * Where an instance's key comes from — and what it could come from. `source` is the effective
	 * one (what a turn will use, honoring the endpoint's `keySource` preference); `stored`/`env`
	 * say which sources are available so the UI can offer the choice when both are.
	 */
	async keyInfo(providerId: string): Promise<ProviderKeyInfo> {
		const entry = this.provider(providerId);
		if (!entry) {
			return { source: 'none', stored: false, storedScope: 'none', env: false, preferred: 'keychain' };
		}
		let error: string | undefined;
		const resolved = await this.runtime.credentialStatus({ providerId }).catch((reason: unknown) => {
			error = reason instanceof Error ? reason.message : String(reason);
			return undefined;
		});
		const workspaceStored = entry.origin === 'workspace'
			? Boolean((await this.workspaceSecretFor(entry.base)).trim())
			: false;
		// For a user provider the runtime just checked this key. The only successful lookup
		// that can skip storage is a preferred environment key.
		const preferred = entry.keySource ?? this.ctx.host.defaultKeySource ?? 'keychain';
		const userStored = workspaceStored ? false
			: !resolved || (resolved.keySource === 'env' && preferred === 'env')
				? Boolean((await this.userSecretFor(entry.base)).trim())
				: resolved.keySource === 'stored';
		const envName = resolved?.keyEnvNames.find((name) => this.ctx.host.env(name)?.trim());
		return {
			source: resolved?.keySource ?? 'none',
			envName,
			stored: workspaceStored || userStored,
			storedScope: workspaceStored ? 'workspace' : userStored ? 'user' : 'none',
			env: Boolean(envName),
			preferred,
			error,
		};
	}

	provider(id: string): ProviderEntry | undefined {
		return this.ctx.settings.providers().find((entry) => entry.id === id);
	}

	/** Whether a model id names a configured instance; `auto` needs at least one provider. */
	known(policyModel: string): boolean {
		const wanted = policyModel.trim();
		if (!wanted || wanted === 'auto') {
			return this.ctx.settings.providers().length > 0 || this.localChoices.length > 0;
		}
		const ref = parseModelRef(wanted);
		if (ref.scope === 'local') {
			return ref.providerId ? this.localChoices.some((choice) => choice.id === wanted || choice.id.startsWith(`local/${ref.providerId}:`))
				: this.localChoices.length > 0;
		}
		return ref.providerId ? Boolean(this.provider(ref.providerId)) : this.ctx.settings.providers().length > 0;
	}

	/** The concrete model a chat's model id resolves to; the tokenizer keys off this. */
	modelName(policyModel: string): string {
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localProfiles[effective]?.model ?? ref.model ?? '';
		}
		try {
			return this.preview(effective).model;
		} catch {
			return '';
		}
	}

	/** The merged facts (window, prices, thinking) behind a chat's model id. */
	modelInfo(policyModel: string): ModelInfo | undefined {
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localProfiles[effective]?.info;
		}
		return this.runtimeHost.modelInfo(effective);
	}

	/**
	 * The instance a chat's model id resolves to, falling back to the first the way a turn does for
	 * an id whose instance is gone. Reads settings only: a panel drawing its state must not need a
	 * key to exist yet.
	 */
	providerFor(policyModel: string): ProviderEntry | undefined {
		const ref = parseModelRef(this.effectiveModel(policyModel));
		if (ref.scope === 'local') {
			return undefined;
		}
		if (ref.providerId) {
			const named = this.provider(ref.providerId);
			if (named) {
				return named;
			}
		}
		return this.ctx.settings.providers()[0];
	}

	providerIdFor(policyModel: string): string {
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return ref.providerId ?? '';
		}
		return this.providerFor(effective)?.id ?? '';
	}

	route(kind: 'compaction' | 'softRoute' | 'hook' | 'dangerReview'): string | undefined {
		return this.ctx.settings.get().modelRoutes[kind];
	}

	/** The reply-share sampler a request runs with, from the merged options. */
	maxTokensFor(policyModel: string): number | undefined {
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localProfiles[effective]?.maxTokens;
		}
		try {
			const value = this.preview(effective).wire.options.maxTokens;
			return typeof value === 'number' ? value : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * What a pick becomes for this model: the level actually sent, whether a summary was asked
	 * for, and the ladder the menu may offer. One resolver, one answer — the menu, the pill and
	 * the request all read from here.
	 */
	thinkingFor(policyModel: string, pick: string): ThinkingView {
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			// An explicitly empty ladder is meaningful: this wire has no effort levels.
			const profile = this.localProfiles[effective];
			const ladder = [...(profile?.thinking?.efforts ?? EFFORT_ORDER)];
			const encoding = {
				efforts: ladder,
				canDisable: profile?.thinking?.canDisable ?? false,
				canDisplay: profile?.thinking?.canDisplay ?? false,
			};
			return {
				...resolveThinking({ pick, model: { supported: true, efforts: ladder, toggle: encoding.canDisable }, encoding }),
				efforts: ladder,
				canDisable: encoding.canDisable,
				canDisplay: encoding.canDisplay,
				...(profile?.thinking?.defaultEffort ? { defaultEffort: profile.thinking.defaultEffort } : {}),
			};
		}
		try {
			return this.runtime.thinkingFor(this.refFor(effective), pick);
		} catch {
			// An unreachable provider has no ladder to offer; the pick still reads back as chosen.
			return { mode: 'provider', display: false, efforts: [], canDisable: false, canDisplay: false };
		}
	}

	/** What one completion cost, or null when the model has no price — the UI shows "—". */
	costFor(policyModel: string, usage: UsageRecord): number | null {
		return costFor(usage, this.modelInfo(policyModel)?.pricing);
	}

	/** What to call a selection: the endpoint's display name when we have seen it, else its id. */
	describe(policyModel: string): string {
		const effective = this.metadataRef(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			const profile = this.localProfiles[effective];
			const choice = this.localChoices.find((row) => row.id === effective);
			return `Local · ${choice?.label ?? profile?.model ?? ref.providerId ?? effective}`;
		}
		try {
			const { model } = this.preview(effective);
			if (!model) {
				return 'no model — add a provider';
			}
			return this.runtimeHost.describe(effective);
		} catch {
			const wanted = policyModel.trim();
			if (!wanted || wanted === 'auto') {
				return 'no model — add a provider';
			}
			return `missing provider: ${parseModelRef(wanted).providerId ?? wanted}`;
		}
	}

	/**
	 * A local provider edit arrived from the other extension host: re-read only the local catalog,
	 * forced past the local host's model-list cache. Remote endpoints keep their caches.
	 */
	invalidateLocalCatalog(): void {
		void this.refreshLocalCatalog(true, true);
	}

	invalidateCatalog(providerId?: string): void {
		this.runtimeHost.invalidateCatalog(providerId);
		this.ctx.emit('model/catalog-changed');
	}

	private preview(policyModel: string) {
		return this.runtime.previewCall(this.refFor(policyModel));
	}

	private async resolveCallFor(policyModel: string) {
		return this.runtime.resolveCall(this.refFor(policyModel));
	}

	private refFor(policyModel: string) {
		const wanted = policyModel.trim();
		if (!wanted || wanted === 'auto') {
			return {};
		}
		// A missing provider is surfaced by the runtime; never substitute another one.
		return parseModelRef(wanted);
	}

	private ctxOf(signal?: AbortSignal): InvocationContext {
		return {
			conversationId: 'model-menu',
			turnId: 'model-menu:0',
			requestId: `menu-${Date.now().toString(36)}`,
			signal: AbortSignal.any([signal ?? this.shutdown.signal, AbortSignal.timeout(8_000)]),
		};
	}

	/** Log the source once per provider without copying any credential material into logs. */
	private noteKey(providerId: string, source: string): void {
		if (!this.keyLogged.has(providerId)) {
			this.keyLogged.add(providerId);
			this.ctx.log.message(`key ${providerId}: ${source}`);
		}
	}
}

/** `instance` or `instance:model`, the form `comonad.model` and the menu use. */
export function formatModelId(providerId: string, model?: string): string {
	return model ? `${providerId}:${model}` : providerId;
}

export const modelPlugin = Model;
