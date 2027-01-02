// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ApprovalRequest, Harness } from '@comonad/harness';
import {
	asList,
	describe,
	formatModelId,
	providerLabelFor,
	providersOf,
	readSettings,
	sanitizeProviderLayer,
	writeSettings,
	type Config,
} from '@comonad/harness/host';
import { providerSecretKey, type ProviderDefinition } from '@comonad/model';
import type { NodeHost } from '@comonad/host-node';
import type { WebUiPrompt } from './web-ui-prompt';

export type ModelScope = 'user' | 'workspace' | 'session';

export function parseSetupRef(model: string): { providerId: string; model?: string } | undefined {
	if (!model.startsWith('__setup:')) {
		return undefined;
	}
	const rest = model.slice('__setup:'.length);
	const cut = rest.indexOf(':');
	if (cut < 0) {
		return rest ? { providerId: rest } : undefined;
	}
	const providerId = rest.slice(0, cut);
	const modelId = rest.slice(cut + 1);
	return providerId ? { providerId, model: modelId || undefined } : undefined;
}

export function rememberHint(request: ApprovalRequest): string {
	const remember = request.remember;
	if (!remember) {
		return '';
	}
	const indices = request.calls.map((_, i) => `#${i + 1}`).join(', ');
	const rule = remember.rule ?? '';
	const scope = !rule.includes('(')
		? 'the entire tool'
		: rule.includes('(domain:')
			? 'matching domains and subdomains'
			: rule.includes('*') || rule.includes('?')
				? 'matching calls (contains wildcard — review carefully)'
				: 'matching prefix calls';
	return `Applies to ${indices} (${scope}). Stored in this chat only. Remove later under Session → Policies → Allow.`;
}

export function modelFacts(harness: Harness, config: Record<string, any>): {
	modelWindow: number;
	thinking: Record<string, unknown> | undefined;
	reasoningEffortResolved: string | undefined;
} {
	const service = harness.ctx.get('model') as unknown as Record<string, any>;
	const model = config.model as string;
	if (!service || !model) {
		return { modelWindow: 0, thinking: undefined, reasoningEffortResolved: undefined };
	}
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

export function modelDestination(harness: Harness, model: string): string {
	const service = harness.ctx.get('model') as unknown as Record<string, any>;
	if (!service || !model) {
		return '';
	}
	const route = service.resolveRoute(model) as Record<string, any>;
	const provider = route.model?.startsWith('local/') ? undefined : service.providerFor(model);
	return JSON.stringify({
		route: route.model,
		providerId: provider?.id,
		base: provider?.base,
		wire: provider?.wire,
		chatPath: provider?.chatPath,
	});
}

function validProviderId(id: string): boolean {
	return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) && id !== 'prototype' && id !== 'constructor' && id !== '__proto__';
}

export async function configureModelWizard(
	host: NodeHost,
	harness: Harness,
	ui: WebUiPrompt,
	options: {
		preset?: { providerId?: string; model?: string };
		scope?: 'user' | 'workspace';
		sessionId?: string;
		onOpenSettings?: (opts: { tab: string; field?: string; providerId?: string; scope: ModelScope }) => void;
	} = {},
): Promise<{ saved: boolean; providerId?: string; model?: string; createdSessionId?: string }> {
	const ctx = harness.ctx as unknown as Record<string, any>;
	const modelService = ctx.model;
	const definitions = (modelService?.definitions?.() ?? []) as ProviderDefinition[];
	const targetScope: 'user' | 'workspace' = options.scope === 'workspace' && host.trusted() ? 'workspace' : 'user';
	const file = host.settingsPath(targetScope);
	const current = readSettings(file).data;
	const existing = (current.providers && typeof current.providers === 'object' ? { ...(current.providers as Record<string, Record<string, unknown> | null>) } : {});

	let defId = options.preset?.providerId;
	if (!defId) {
		const ordered = [...definitions].sort((a, b) => Number(a.id === 'custom') - Number(b.id === 'custom'));
		const picked = await ui.quickPickOne({
			title: 'Configure model provider',
			placeholder: 'Choose a provider definition',
			items: ordered.map(def => ({
				id: def.id,
				label: providerLabelFor(def.id),
				description: def.baseURL || 'Enter a base URL',
			})),
		});
		if (!picked) {
			return { saved: false };
		}
		defId = picked;
	}
	const def: ProviderDefinition = definitions.find(d => d.id === defId)
		?? definitions.find(d => d.id === 'custom')
		?? { apiVersion: 1, id: defId, wires: {}, defaultWire: 'chat-completions' };

	let providerId = defId;
	if (existing[providerId] && !options.preset?.providerId) {
		let n = 2;
		while (existing[`${defId}-${n}`]) { n++; }
		providerId = `${defId}-${n}`;
	}
	const chosenId = await ui.input({
		title: 'Provider ID',
		prompt: 'Lowercase identifier for this provider (e.g. openai, deepseek, my-gateway)',
		value: providerId,
		validateHint: 'Must match /^[a-z0-9][a-z0-9._-]{0,63}$/',
	});
	if (!chosenId || !validProviderId(chosenId.trim())) {
		if (chosenId) {
			ui.notify('error', 'Invalid provider ID.');
		}
		return { saved: false };
	}
	providerId = chosenId.trim();

	const prevEntry = existing[providerId] && typeof existing[providerId] === 'object' ? existing[providerId]! : undefined;
	const defaultBase = def.baseURL?.trim() || '';
	const base = await ui.input({
		title: `${providerId} · Base URL`,
		prompt: `HTTP(S) API base URL for ${providerLabelFor(def.id)} (no embedded credentials)`,
		value: String(prevEntry?.base || defaultBase),
		placeholder: defaultBase || 'https://api.openai.com/v1',
	});
	if (!base?.trim()) {
		return { saved: false };
	}
	const cleanBase = base.trim();
	try {
		const u = new URL(cleanBase);
		if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
			throw new Error('Must be http(s) without credentials.');
		}
	} catch (error) {
		ui.notify('error', `Invalid base URL: ${describe(error)}`);
		return { saved: false };
	}

	const keyEnvRaw = await ui.input({
		title: `${providerId} · Environment variable (optional)`,
		prompt: 'Comma-separated env var names to check for API keys (leave blank to use keychain)',
		value: asList(prevEntry?.keyEnv ?? def.keyEnv).join(', '),
		placeholder: asList(def.keyEnv)[0] || 'OPENAI_API_KEY',
	});
	if (keyEnvRaw === undefined) {
		return { saved: false };
	}
	const keyEnv = keyEnvRaw.split(',').map(s => s.trim()).filter(Boolean);

	const apiKey = await ui.input({
		title: `${providerId} · API key (optional)`,
		prompt: 'Stored privately in host keychain (never written to settings.json). Leave blank to keep existing or use env var.',
		password: true,
	});
	if (apiKey === undefined) {
		return { saved: false };
	}

	const trimmedKey = apiKey.trim();
	if (trimmedKey) {
		host.redactor.add(trimmedKey);
	}

	const entry: Record<string, unknown> = {
		...(prevEntry ?? {}),
		provider: def.id,
		base: cleanBase,
		...(prevEntry?.wire ? { wire: prevEntry.wire } : {}),
		...(keyEnv.length ? { keyEnv: keyEnv.length === 1 ? keyEnv[0] : keyEnv } : {}),
		...(trimmedKey ? { keySource: 'keychain' } : {}),
	};

	const catalogDefault = def.modelCatalog?.[0]?.id ?? '';
	let modelId = String(options.preset?.model || prevEntry?.model || '').trim();
	let probeModels: { id: string; label?: string }[] = [];
	let probeError: string | undefined;
	try {
		const probed = await modelService?.probeProvider?.(
			{ id: providerId, ...entry, model: String(options.preset?.model || prevEntry?.model || catalogDefault || 'placeholder'), origin: targetScope },
			trimmedKey || undefined,
		) as { ids?: string[]; models?: { id: string; label?: string }[]; error?: string } | undefined;
		probeModels = probed?.models ?? [];
		probeError = probed?.error;
	} catch (error) {
		probeError = describe(error);
	}

	let needCustomInput = false;
	let skippedSelection = false;
	if (!modelId && probeModels.length > 0) {
		const fallbackModel = probeModels[0]!.id;
		const picked = await ui.quickPickOne({
			title: `${providerId} · Default model`,
			placeholder: probeError
				? 'Live listing failed — pick a catalog model, enter one, or save provider only.'
				: `Select from ${probeModels.length} discovered model(s), or skip.`,
			items: [
				...probeModels.map(m => ({ id: m.id, label: m.label?.trim() || m.id, description: m.id })),
				{ id: '__custom__', label: 'Enter a model ID…', description: 'Use a model outside this list' },
				{ id: '__skip__', label: 'Skip (save provider only)', description: `Stores ${fallbackModel} as provider fallback without changing your default` },
			],
		});
		if (!picked) {
			return { saved: false };
		}
		if (picked === '__custom__') {
			needCustomInput = true;
		} else if (picked === '__skip__') {
			modelId = fallbackModel;
			skippedSelection = true;
		} else {
			modelId = picked;
		}
	} else if (!modelId) {
		needCustomInput = true;
	}

	if (needCustomInput) {
		const typed = await ui.input({
			title: `${providerId} · Default model ID`,
			prompt: probeError
				? `Could not list models (${probeError}). Enter a model ID to save and retry later.`
				: 'Required by settings schema as fallback for bare provider references.',
			value: catalogDefault,
			placeholder: catalogDefault || 'Enter a model ID',
		});
		if (!typed?.trim()) {
			return { saved: false };
		}
		modelId = typed.trim();
	}

	entry.model = modelId;

	let useChoice: string = 'save';
	const modelRef = formatModelId(providerId, modelId);
	if (!skippedSelection) {
		const pickedUse = await ui.quickPickOne({
			title: `Use ${modelRef}`,
			placeholder: 'Choose how to apply this provider',
			items: [
				{ id: 'default', label: `Set as ${targetScope} default`, description: `Saves provider and sets default model in ${targetScope} settings` },
				{ id: 'chat', label: 'Use only in this chat', description: 'Saves provider and overrides only the active session' },
				{ id: 'save', label: 'Save provider only', description: 'Keep the current default model unchanged' },
			],
		});
		if (!pickedUse) {
			return { saved: false };
		}
		useChoice = pickedUse;
	}

	const nextProviders = { ...existing, [providerId]: entry };
	const parsed = sanitizeProviderLayer(nextProviders);
	if (!parsed.providers[providerId]) {
		const reason = parsed.errors.join('; ') || 'Invalid provider configuration.';
		ui.notify('error', reason);
		return { saved: false };
	}

	if (trimmedKey) {
		host.files.setSecret(providerSecretKey(cleanBase), trimmedKey);
	}
	const nextData: Record<string, unknown> = {
		...current,
		providers: parsed.providers,
		...(useChoice === 'default' && modelRef ? { model: modelRef } : {}),
	};
	mkdirSync(resolve(file, '..'), { recursive: true });
	writeSettings(file, nextData);
	host.reloadSettings();
	ctx.model?.invalidateLocalCatalog?.();
	ctx.emit?.('settings/changed');
	ctx.emit?.('llm/keys-changed');

	let createdSessionId: string | undefined;
	if (useChoice === 'chat' && modelRef) {
		const session = (options.sessionId ? ctx.sessions.get(options.sessionId) : ctx.sessions.active())
			?? ctx.sessions.ensureActive(ctx.agent.policyFor());
		ctx.sessions.updateSettings(session, { model: modelRef });
		createdSessionId = session.id;
	}
	ui.notify(
		'info',
		modelId
			? `Saved provider ${providerId} (${modelId}).`
			: `Saved provider ${providerId}. Choose a model from the model selector.`,
	);
	return { saved: true, providerId, model: modelRef, createdSessionId };
}

export async function repairModelKey(
	host: NodeHost,
	harness: Harness,
	ui: WebUiPrompt,
	model: string,
	onOpenSettings?: (opts: { tab: string; field?: string; providerId?: string; scope: ModelScope }) => void,
): Promise<boolean> {
	const ctx = harness.ctx as unknown as Record<string, any>;
	const provider = ctx.model?.providerFor?.(model);
	if (!provider?.base) {
		onOpenSettings?.({ tab: 'models', field: 'model', scope: 'user' });
		return false;
	}
	const key = await ui.input({
		title: `API key for ${provider.id}`,
		prompt: `Enter API key for ${provider.base} (stored privately in keychain)`,
		password: true,
	});
	if (!key?.trim()) {
		return false;
	}
	host.redactor.add(key.trim());
	host.files.setSecret(providerSecretKey(provider.base), key.trim());
	ctx.emit?.('llm/keys-changed');
	ctx.emit?.('settings/changed');
	ui.notify('info', `Saved API key for ${provider.id}.`);
	return true;
}

export async function pickModelDialog(
	host: NodeHost,
	harness: Harness,
	ui: WebUiPrompt,
	scope: ModelScope,
): Promise<string | undefined> {
	const ctx = harness.ctx as unknown as Record<string, any>;
	const config = ctx.settings.get(ctx.sessions.active()) as Config;
	const choices = await ctx.model.availableModels({ reuseLocal: true, usableOnly: false }) as { id: string; label: string; provider?: string; description?: string }[];
	const picked = await ui.quickPickOne({
		title: `Select Model (${scope})`,
		placeholder: `Current: ${ctx.model.describe(config.model)}`,
		items: [
			{ id: 'auto', label: 'Auto', description: 'Use the default routing' },
			...choices.map(c => ({ id: c.id, label: c.label || c.id, description: c.description || c.provider || c.id })),
			{ id: '__configure__', label: '⚙ Configure a provider…', description: 'Add or edit a model provider' },
		],
	});
	if (!picked) {
		return undefined;
	}
	if (picked === '__configure__') {
		const res = await configureModelWizard(host, harness, ui, { scope: scope === 'workspace' ? 'workspace' : 'user' });
		return res.model;
	}
	if (scope === 'session') {
		const session = ctx.sessions.ensureActive(ctx.agent.policyFor());
		ctx.sessions.updateSettings(session, { model: picked });
	} else {
		const targetScope = scope === 'workspace' && host.trusted() ? 'workspace' : 'user';
		const file = host.settingsPath(targetScope);
		const current = readSettings(file).data;
		mkdirSync(resolve(file, '..'), { recursive: true });
		writeSettings(file, { ...current, model: picked });
		host.reloadSettings();
	}
	ctx.emit?.('settings/changed');
	ui.notify('info', `Switched model to ${picked}.`);
	return picked;
}

export function effectiveProvidersSummary(host: NodeHost): { id: string; hasKey: boolean; base: string }[] {
	const userData = readSettings(host.settingsPath('user')).data;
	const parsed = sanitizeProviderLayer(userData.providers);
	const map = providersOf({ providers: parsed.providers } as never);
	return Object.entries(map).map(([id, entry]) => {
		const envs = asList(entry.keyEnv);
		const hasEnv = envs.some(name => Boolean(process.env[name]?.trim()));
		const hasKeychain = Boolean(entry.base && host.files.secret(providerSecretKey(entry.base)));
		return { id, base: entry.base ?? '', hasKey: hasEnv || hasKeychain };
	});
}
