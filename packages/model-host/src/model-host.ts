// SPDX-License-Identifier: AGPL-3.0-only
import {
	HttpTransport,
	ModelError,
	ModelRuntime,
	costFor,
	definitionIdOf,
	parseModelRef,
	type ChatRequest,
	type ChatResult,
	type CompleteRequest,
	type Disposable,
	type InvocationContext,
	type KeyProvider,
	type ModelInfo,
	type ProviderDefinition,
	type ProviderEntry,
	type ProtocolDefinition,
	type Transport,
	type UsageRecord,
} from '@comonad/model';
import type {
	ModelCatalogResult,
	ModelChoiceWire,
	ModelProfileWire,
	ModelSetupChoiceWire,
} from '@comonad/protocol';
import { SecretRedactor } from './redaction';
import { protectReply, safeFailure, trackedKeys } from './response';
import { MODEL_DEFINITIONS, MODEL_PROTOCOLS, providerLabel } from './definitions';

/** Catalog rows can cross a host boundary. URL credentials, queries and fragments stay here. */
function displayEndpoint(base: string): string {
	try {
		const url = new URL(base);
		return url.protocol === 'https:' || url.protocol === 'http:'
			? url.origin + url.pathname.replace(/\/+$/, '')
			: '';
	} catch {
		return '';
	}
}

/** The ladder a menu may offer for one model, with the endpoint's own default when it names one. */
function thinkingWire(view: {
	efforts: readonly string[];
	canDisable: boolean;
	canDisplay: boolean;
	defaultEffort?: string;
}): { efforts: string[]; canDisable: boolean; canDisplay: boolean; defaultEffort?: string } {
	return {
		efforts: [...view.efforts],
		canDisable: view.canDisable,
		canDisplay: view.canDisplay,
		...(view.defaultEffort ? { defaultEffort: view.defaultEffort } : {}),
	};
}

export interface ModelHostOptions {
	definitions?: ProviderDefinition[];
	protocols?: ProtocolDefinition[];
	entries(): ProviderEntry[];
	keys: KeyProvider;
	transport?: Transport;
	log?(line: string): void;
}

export type CompleteCall = CompleteRequest;

export interface QuietCall extends CompleteCall {
	maxTokens: number;
	thinkingMaxTokens: number;
}

/** Shared provider registry, catalog and inference policy for each physical model host. */
export class ModelHost {
	/** The same runtime serves host-specific operations such as key probes and wire previews. */
	readonly runtime: ModelRuntime;
	private readonly definitionMap = new Map<string, ProviderDefinition>();
	private readonly labels = new Map<string, string>();
	private menuRevision = 0;
	private readonly secrets = new SecretRedactor();
	private readonly quietThinking = new Set<string>();

	constructor(private readonly options: ModelHostOptions) {
		this.runtime = new ModelRuntime({
			transport: options.transport ?? new HttpTransport(),
			keys: trackedKeys(options.keys, this.secrets),
			entries: options.entries,
			log: (line) => this.options.log?.(this.secrets.text(line)),
		});
		for (const protocol of options.protocols ?? MODEL_PROTOCOLS) {
			this.runtime.registerProtocol(protocol);
		}
		for (const definition of options.definitions ?? MODEL_DEFINITIONS) {
			this.registerDefinition(definition);
		}
	}

	registerDefinition(definition: ProviderDefinition): Disposable {
		const registered = this.runtime.registerDefinition(definition);
		this.definitionMap.set(definition.id, definition);
		return {
			dispose: () => {
				if (this.definitionMap.get(definition.id) === definition) {
					this.definitionMap.delete(definition.id);
					registered.dispose();
				}
			},
		};
	}

	definitions(): ProviderDefinition[] {
		return [...this.definitionMap.values()];
	}

	private ensureProvider(): void {
		if (!this.options.entries().length) {
			throw new ModelError('invalid_request', 'No provider is configured. Add a provider in model settings.');
		}
	}

	async catalog(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<ModelCatalogResult> {
		this.ensureProvider();
		const choices = await this.availableModels(options);
		const profiles = this.profiles();
		for (const choice of choices) {
			try {
				profiles[choice.id] = this.profile(choice.id, choice.needsKey);
			} catch {
				// A row whose provider cannot preview still remains visible with its basic fields.
			}
		}
		return {
			choices,
			setup: this.setupChoices(),
			profiles,
		};
	}

	async availableModels(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<ModelChoiceWire[]> {
		options.signal?.throwIfAborted();
		const revision = ++this.menuRevision;
		const entries = this.options.entries();
		const counts = new Map<string, number>();
		for (const entry of entries) {
			const key = definitionIdOf(entry);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const choicesFor = async (entry: ProviderEntry, position: number): Promise<ModelChoiceWire[]> => {
			options.signal?.throwIfAborted();
			const ctx = this.ctxOf(`menu-${position}`, options.signal);
			if (options.refresh) {
				this.runtime.invalidateCatalog(entry.id);
			}
			let resolved;
			try {
				resolved = await this.runtime.menuCatalog(entry.id, ctx);
			} catch {
				options.signal?.throwIfAborted();
				this.options.log?.(`model resolution of ${entry.id} failed`);
				return [];
			}
			options.signal?.throwIfAborted();
			const hasKey = resolved.keySource !== 'none';
			const where = hasKey ? ''
				: resolved.keyEnvNames.length ? ` · no key — set ${resolved.keyEnvNames.join(' or ')}`
					: ' · no key — configure a provider key';
			const hint = (counts.get(definitionIdOf(entry)) ?? 0) > 1 ? `${entry.id} · ` : '';
			const endpoint = displayEndpoint(entry.base);
			const failed = !resolved.models;
			if (failed) {
				this.options.log?.(`model list of ${entry.id} failed`);
			}
			const listed = resolved.models?.filter(row =>
				row.id === this.secrets.text(row.id) && (!row.label || row.label === this.secrets.text(row.label))) ?? [];
			const models = listed.length ? listed : this.catalogModels(entry);
			const choices: ModelChoiceWire[] = [];
			for (const info of models) {
				// A model whose family this provider does not speak is not offered: sending it
				// would hit a wire that cannot serve it.
				const route = this.runtime.routeOf(entry, info);
				if (!route) {
					continue;
				}
				const label = info.label?.trim() || info.id;
				const ref = `${entry.id}:${info.id}`;
				choices.push({
					id: ref,
					label,
					modelId: info.id,
					description: `${hint}${info.id} · ${endpoint}${failed ? ' · models not listed' : ''}${where}`,
					needsKey: !hasKey,
					definitionId: definitionIdOf(entry),
					providerLabel: providerLabel(definitionIdOf(entry)),
					default: entry.model === info.id,
					family: route.wireKey,
				});
			}
			return choices;
		};
		// Independent endpoints overlap, but never issue a request for every configured
		// provider at once. Preserve declaration order for Auto even if a later host wins.
		let next = 0;
		const groups: ModelChoiceWire[][] = [];
		await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
			while (next < entries.length) {
				const index = next++;
				groups[index] = await choicesFor(entries[index]!, index);
			}
		}));
		const choices = groups.flat();
		if (revision === this.menuRevision) {
			this.labels.clear();
			for (const choice of choices) {
				this.labels.set(choice.id, choice.label);
			}
		}
		return choices;
	}

	setupChoices(): ModelSetupChoiceWire[] {
		const configured = this.options.entries();
		const rows: ModelSetupChoiceWire[] = [];
		for (const definition of this.definitionMap.values()) {
			if (definition.id === 'custom') {
				continue;
			}
			if (configured.some((entry) => definitionIdOf(entry) === definition.id)) {
				continue;
			}
			const base = displayEndpoint(definition.baseURL ?? '');
			if (!base) {
				continue;
			}
			const label = providerLabel(definition.id);
			const models = definition.modelCatalog?.map((model) => model.id) ?? [];
			if (models.length) {
				for (const model of models) {
					rows.push({
						id: `__setup:${definition.id}:${model}`,
						providerId: definition.id,
						providerLabel: label,
						label: model,
						description: `Set up ${label} — ${base}`,
					});
				}
			} else {
				rows.push({
					id: `__setup:${definition.id}`,
					providerId: definition.id,
					providerLabel: label,
					label: `Set up ${label}…`,
					description: base,
				});
			}
		}
		return rows;
	}

	private profile(ref: string, needsKey: boolean): ModelProfileWire {
		const { entry, model, wire, wireKey } = this.preview(ref);
		const info = this.runtime.modelInfo(entry, model);
		return {
			providerId: entry.id,
			providerLabel: providerLabel(definitionIdOf(entry)),
			base: displayEndpoint(entry.base),
			model,
			...(info ? { info } : {}),
			...(typeof wire.options.maxTokens === 'number' ? { maxTokens: wire.options.maxTokens } : {}),
			thinking: thinkingWire(this.runtime.thinkingFor({ providerId: entry.id, model }, 'auto')),
			needsKey,
			family: wireKey,
		};
	}

	profiles(): Record<string, ModelProfileWire> {
		const profiles: Record<string, ModelProfileWire> = {};
		for (const entry of this.options.entries()) {
			try {
				const profile = this.profile(entry.id, false);
				profiles[`${entry.id}:${profile.model}`] = profile;
			} catch {
				continue;
			}
		}
		return profiles;
	}

	private async request<T>(invoke: () => Promise<T>): Promise<T> {
		this.ensureProvider();
		try {
			return await invoke();
		} catch (error) {
			throw safeFailure(error, this.secrets);
		}
	}

	chat(request: ChatRequest): Promise<ChatResult> {
		return this.request(() => protectReply(this.secrets, request, call => this.runtime.chat(call)));
	}

	stream(request: ChatRequest): Promise<ChatResult> {
		return this.request(() => protectReply(this.secrets, request, call => this.runtime.stream(call)));
	}

	complete(call: CompleteCall): Promise<string> {
		return this.request(async () => this.secrets.text(await this.runtime.complete(call)));
	}

	async completeQuiet(call: QuietCall): Promise<string> {
		this.ensureProvider();
		const { wire, model, entry } = this.preview(call.model);
		const ref = `${entry.id}:${model}`;
		const declared = typeof wire.options.thinkingOff === 'string' ? wire.options.thinkingOff : '';
		const key = `${ref}|${declared}|${wire.baseURL}`;
		const ceiling = this.runtime.modelInfo(entry, model)?.maxOutput ?? call.thinkingMaxTokens;
		const escalated = Math.max(call.maxTokens, Math.min(call.thinkingMaxTokens, ceiling));
		const attempt = (effort: string, maxTokens: number): Promise<string> =>
			this.complete({
				model: call.model,
				system: call.system,
				prompt: call.prompt,
				ctx: call.ctx,
				options: { ...call.options, reasoningEffort: effort, maxTokens },
				timeoutMs: call.timeoutMs,
				rejectReasoningOnly: true,
				onUsage: call.onUsage,
			});
		if (this.quietThinking.has(key)) {
			return attempt('low', escalated);
		}
		try {
			return await attempt('none', call.maxTokens);
		} catch (error) {
			if (!(error instanceof ModelError) || error.code !== 'empty_response') {
				throw error;
			}
			call.ctx.signal.throwIfAborted();
			this.quietThinking.add(key);
			this.options.log?.(`quiet completion (${ref}): reasoning only; retrying at low with ${escalated} tokens`);
			return attempt('low', escalated);
		}
	}

	/** Soft routing may use a different model host. The caller supplies that completion path. */
	async choose(
		model: string,
		request: { instruct: string; choices: { id: string; description: string }[] },
		ctx: InvocationContext,
		onUsage?: (usage: UsageRecord) => void,
		complete: (call: CompleteCall) => Promise<string> = (call) => this.complete(call),
	): Promise<string> {
		const ids = request.choices.map((choice) => choice.id);
		const system = [
			request.instruct,
			`Reply with JSON: {"id": "<one of: ${ids.join(', ')}>"}.`,
			...request.choices.map((choice) => `- ${choice.id}: ${choice.description}`),
		].join('\n');
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const text = await complete({ model, system, prompt: 'Choose the next node.', ctx, onUsage });
				const match = text.match(/\{[\s\S]*?\}/);
				if (match) {
					const parsed = JSON.parse(match[0]) as { id?: string };
					if (parsed.id && ids.includes(parsed.id)) {
						return parsed.id;
					}
				}
			} catch (error) {
				ctx.signal.throwIfAborted();
				if (error instanceof ModelError && error.outcome) {
					throw error;
				}
				this.options.log?.('Model choice unavailable. Using the first option.');
				break;
			}
			ctx.signal.throwIfAborted();
		}
		ctx.signal.throwIfAborted();
		return ids[0]!;
	}

	async probe(providerId: string): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		const entry = this.options.entries().find((row) => row.id === providerId);
		if (!entry) {
			return { ids: [], models: [], error: `unknown provider "${providerId}"` };
		}
		return this.probeEntry(entry);
	}

	async probeEntry(entry: ProviderEntry): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		try {
			const models = await this.runtime.listModelsOf(entry, this.ctxOf(`probe-${entry.id}`));
			return { ids: models.map((model) => model.id), models };
		} catch (error) {
			return {
				ids: [],
				models: this.catalogModels(entry),
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	modelInfo(ref: string): ModelInfo | undefined {
		try {
			const preview = this.preview(ref);
			// One merge, in the runtime: entry override > endpoint catalog > curated table.
			return this.runtime.modelInfo(preview.entry, preview.model);
		} catch {
			return undefined;
		}
	}

	effortFor(ref: string, effort: string): string {
		try {
			const view = this.runtime.thinkingFor(parseModelRef(ref), effort);
			return view.mode === 'level' ? view.level ?? effort : effort;
		} catch {
			return effort;
		}
	}

	costFor(ref: string, usage: UsageRecord): number | null {
		return costFor(usage, this.modelInfo(ref)?.pricing);
	}

	describe(ref: string): string {
		try {
			const preview = this.preview(ref);
			return this.labels.get(`${preview.entry.id}:${preview.model}`) ?? this.modelInfo(ref)?.label ?? preview.model;
		} catch {
			return ref;
		}
	}

	invalidateCatalog(providerId?: string): void {
		this.menuRevision++;
		for (const ref of this.labels.keys()) {
			if (providerId === undefined || ref.startsWith(providerId + ':')) {
				this.labels.delete(ref);
			}
		}
		this.runtime.invalidateCatalog(providerId);
	}

	private preview(ref: string) {
		return this.runtime.previewCall(parseModelRef(ref));
	}

	catalogModels(entry: ProviderEntry, includeDeclared = true): ModelInfo[] {
		const definition = this.definitionMap.get(definitionIdOf(entry));
		const models = (definition?.modelCatalog ?? []).map((model) => ({ ...model }));
		if (includeDeclared && entry.model && !models.some((model) => model.id === entry.model)) {
			models.push({ id: entry.model });
		}
		return models;
	}

	private ctxOf(requestId: string, signal?: AbortSignal): InvocationContext {
		const deadline = AbortSignal.timeout(8_000);
		return {
			conversationId: 'model-host',
			turnId: 'model-host:0',
			requestId,
			signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
		};
	}
}


