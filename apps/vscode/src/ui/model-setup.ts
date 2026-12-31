// SPDX-License-Identifier: AGPL-3.0-only
import {
	formatModelId,
	isLoopbackBase,
	providerLabelFor,
	sanitizeProviderLayer,
	settingsDisplayPath,
	type SettingsScope,
	workspaceFirstScope,
} from '@comonad/harness/host';
import { definitionIdOf, normalizeEndpoint, parseModelRef, type ProviderEntry } from '@comonad/model';
import type { Context } from 'cordis';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';

export interface ProviderPreset {
	providerId?: string;
	model?: string;
	scope?: SettingsScope;
	/** A click inside chat names that chat, including a blank workspace prior to the first send. */
	sessionId?: string | null;
}

type ModelUse = 'provider' | 'default' | 'session';

export interface ProviderSave {
	providerId: string;
	model: string;
	use: ModelUse;
	createdSessionId?: string;
}

/** A setup id is not a model ref. Keep colons and slashes in the model itself. */
export function parseSetupRef(ref: string): ProviderPreset | undefined {
	if (!ref.startsWith('__setup:')) {
		return undefined;
	}
	const rest = ref.slice('__setup:'.length);
	const colon = rest.indexOf(':');
	return colon < 0
		? { providerId: rest }
		: { providerId: rest.slice(0, colon), model: rest.slice(colon + 1) || undefined };
}

export function withoutOrigin(entry: ProviderEntry): ProviderEntry {
	const { origin: _origin, ...rest } = entry;
	return rest;
}

export function defaultModelScope(ctx: Context): SettingsScope {
	return workspaceFirstScope(ctx.settings.workspace(), ctx.settings.trusted());
}

export function scopeTitle(scope: SettingsScope): string {
	return scope === 'workspace' ? 'Workspace' : 'User';
}

export function assertModelTarget(ctx: Context, target: string | null): void {
	if ((ctx.sessions.active()?.id ?? null) !== target) {
		throw new Error('The active chat changed. Reopen the model picker from the intended chat.');
	}
}

/** Route the user to the endpoint that actually needs a key. Never re-run Add provider. */
export async function repairModelKey(ctx: Context, model: string, sessionId?: string | null): Promise<void> {
	if (sessionId !== undefined) {
		assertModelTarget(ctx, sessionId);
	}
	const ref = parseModelRef(ctx.model.resolveRoute(model).model);
	if (ref.scope === 'local') {
		await vscode.commands.executeCommand('comonad.openLocalModelSettings', ref.providerId || ctx.model.providerIdFor(model));
		return;
	}
	const provider = ctx.model.known(model) ? ctx.model.providerFor(model) : undefined;
	await vscode.commands.executeCommand('comonad.openSettings', provider?.origin || defaultModelScope(ctx), {
		tab: 'models',
		field: provider ? 'pe-set-key' : 'model',
		providerId: provider?.id,
		sessionId,
	});
}

/** Keep the user's model preference separate from provider registration and its bare-id default. */
async function chooseUse(
	ctx: Context, scope: SettingsScope, model: string, options: {
		save: boolean;
		first: boolean;
		fromChat: boolean;
		shadowed: boolean;
		catalogFailed: boolean;
	},
): Promise<ModelUse | undefined> {
	const items: Array<vscode.QuickPickItem & { use: ModelUse }> = [];
	const session = ctx.sessions.active();
	const target = scopeTitle(scope);
	const defaultChoice = {
		use: 'default' as const, label: `Set as the ${target} default`,
		detail: options.shadowed
			? 'This workspace overrides the provider. The User choice applies where this provider is inherited.'
			: 'Applies to chats that inherit this default. Existing chat overrides stay in place.',
	};
	if (options.save) {
		items.push({
			use: 'provider', label: 'Save provider only',
			detail: 'Keep the selected model and all chat overrides. Auto may use the new provider.',
		});
	}
	if (!options.shadowed && (session || options.fromChat)) {
		const chatChoice = {
			use: 'session' as const, label: 'Use only in this chat',
			detail: `${session?.title || 'New chat'} · Applies next turn. Keeps the ${target} default.`,
		};
		if (options.fromChat) {
			items.unshift(chatChoice);
		} else {
			items.push(chatChoice);
		}
	}
	if (options.first && !options.fromChat) {
		items.unshift(defaultChoice);
	} else {
		items.push(defaultChoice);
	}
	const picked = await vscode.window.showQuickPick(items, {
		title: `${options.save ? 'Save provider in ' + target : 'Select model'} · ${model}`,
		placeHolder: options.catalogFailed ? 'Model listing failed. Save and retry later, or press Escape to cancel.' : 'Choose where to use this model.',
		ignoreFocusOut: true,
	});
	return picked?.use;
}

async function pickProviderId(definition: string, current: Record<string, ProviderEntry>): Promise<string | undefined> {
	let id = definition;
	for (let index = 2; Object.hasOwn(current, id); index++) {
		id = `${definition}-${index}`;
	}
	const input = await vscode.window.showInputBox({
		prompt: 'Provider ID',
		value: id,
		validateInput: value => {
			const name = value.trim().toLowerCase();
			if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || name === 'prototype' || name === 'constructor') {
				return 'Use 1–64 letters, digits, dots, underscores or dashes, starting with a letter or digit.';
			}
			if (current[name] && definitionIdOf(current[name]) !== definition) {
				return 'A different provider already uses this ID. Choose a new ID.';
			}
			return undefined;
		},
		ignoreFocusOut: true,
	});
	return input?.trim().toLowerCase() || undefined;
}

async function pickProviderDetails(
	ctx: Context,
	scope: SettingsScope,
	def: ReturnType<Context['model']['definitions']>[number],
	id: string,
	current: ProviderEntry | undefined,
	validate: () => void,
	preset?: string,
): Promise<{ entry: ProviderEntry; key?: string; catalogFailed: boolean } | undefined> {
	const target = scopeTitle(scope);
	const remote = ctx.host.remoteName();
	const label = providerLabelFor(def.id);
	const base = (await vscode.window.showInputBox({
		title: `${target} · ${id}`,
		prompt: `API base URL for ${label}`,
		value: current?.base || def.baseURL?.trim(),
		ignoreFocusOut: true,
	}))?.trim();
	if (!base) {
		return;
	}
	let url: URL;
	try {
		url = new URL(base);
	} catch {
		throw new Error('Enter a valid HTTP or HTTPS base URL.');
	}
	if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
		throw new Error('Enter an HTTP or HTTPS base URL without embedded credentials.');
	}
	// Do not echo a query (which could contain a token) to a status message or prompt.
	const endpoint = url.origin + url.pathname;
	if (remote && isLoopbackBase(base)) {
		const go = await vscode.window.showWarningMessage(
			`${endpoint} points to the remote host (${remote}). To run on this computer, choose Comonad Local.`,
			'Use remote host', 'Open Comonad Local',
		);
		if (go === 'Open Comonad Local') {
			await vscode.commands.executeCommand('comonad.openLocalModelSettings');
		}
		if (go !== 'Use remote host') {
			return;
		}
	}
	if (current && normalizeEndpoint(current.base) !== normalizeEndpoint(base) && (current.headers || current.auth || current.keyEnv)) {
		const go = await vscode.window.showWarningMessage(
			`Changing ${id} to ${endpoint} will reuse its authentication settings and custom headers. Review them before listing models.`,
			{ modal: true }, 'Reuse settings',
		);
		if (go !== 'Reuse settings') {
			return;
		}
	}

	const entry: ProviderEntry = {
		...(current ? withoutOrigin(current) : {}),
		id,
		base,
		model: preset || current?.model || 'placeholder',
	};
	if (id !== def.id) {
		entry.provider = def.id;
	}
	if (!def.keyEnv || current?.keyEnv) {
		const env = current?.keyEnv || '';
		const answer = await vscode.window.showInputBox({
			title: `${target} · ${id} · ${endpoint}`,
			prompt: 'Environment variable names for the key, comma separated (optional)',
			value: Array.isArray(env) ? env.join(', ') : env,
			ignoreFocusOut: true,
		});
		if (answer === undefined) {
			return;
		}
		const names = answer.split(',').map(name => name.trim()).filter(Boolean);
		entry.keyEnv = names.length > 1 ? names : names[0] || null;
	}
	validate();
	const stored = Boolean(await ctx.model.storedKeyFor(base, scope));
	const preferEnv = (entry.keySource ?? ctx.host.defaultKeySource) === 'env';
	const names = entry.keyEnv || def.keyEnv;
	const fallback = stored && preferEnv && names ? 'Leave blank to keep the host environment first, then the stored key.'
		: stored ? 'Leave blank to reuse the existing key.'
		: names ? `Leave blank to read ${Array.isArray(names) ? names.join(' or ') : names} from the host environment.`
			: 'Leave blank to add a key later.';
	const answer = await vscode.window.showInputBox({
		title: `API key · ${target} · ${id} · ${endpoint}`,
		prompt: `Used to list models. A new key becomes the preferred key in VS Code after you confirm. ${fallback}`,
		password: true,
		ignoreFocusOut: true,
	});
	if (answer === undefined) {
		return;
	}
	const key = answer.trim() || undefined;
	if (key && preferEnv) {
		entry.keySource = 'keychain';
	}
	// A blank answer defers to the usual scope and environment precedence. An inherited
	// credential never becomes an explicit key override or a Workspace secret.
	validate();
	const probe = await ctx.model.probeProvider({ ...entry, origin: scope }, key);
	validate();
	let model = preset || '';
	if (!model && probe.models.length) {
		const picked = await vscode.window.showQuickPick([
			...probe.models.map(row => ({ label: row.label?.trim() || row.id, description: row.id, id: row.id })),
			{ label: 'Enter a model ID…', description: current?.model || 'Use a model outside this list', id: '' },
		], {
			title: `${label} · Provider default model`,
			placeHolder: probe.error ? 'Listing failed. Pick a catalog entry or type a model ID.' : 'Pick a model or type its ID.',
			ignoreFocusOut: true,
			matchOnDescription: true,
		});
		if (!picked) {
			return;
		}
		model = picked.id;
	}
	if (!model) {
		const typed = await vscode.window.showInputBox({
			title: `${label} · Provider default model`,
			prompt: probe.error ? 'Could not list models. Enter a model ID to save and retry later.' : 'Model ID',
			value: current?.model || '',
			ignoreFocusOut: true,
		});
		if (!typed?.trim()) {
			return;
		}
		model = typed.trim();
	} else if (preset && !probe.error && probe.ids.length && !probe.ids.includes(model)) {
		const go = await vscode.window.showWarningMessage(`${model} is missing from the list at ${endpoint}.`, 'Use this ID');
		if (go !== 'Use this ID') {
			return;
		}
	}
	entry.model = model;
	return { entry, key, catalogFailed: Boolean(probe.error) };
}

/** Provider registration always goes to a file. Changing the active/default model is optional. */
export async function configureModel(
	ctx: Context,
	preset?: ProviderPreset,
	scope: SettingsScope = defaultModelScope(ctx),
): Promise<ProviderSave | undefined> {
	const workspace = ctx.settings.workspace();
	const session = ctx.sessions.active();
	const chatId = session?.id ?? null;
	const expectedChat = preset?.sessionId;
	const previousChatModel = ctx.settings.get(session).model;
	const fromChat = expectedChat !== undefined;
	const checkScope = () => {
		if (scope !== 'user' && (scope !== 'workspace' || !workspace || !ctx.settings.trusted() || ctx.settings.workspace() !== workspace)) {
			throw new Error('Choose User or open a trusted workspace before configuring this provider.');
		}
	};
	const checkTarget = () => {
		checkScope();
		if (fromChat) {
			assertModelTarget(ctx, expectedChat);
		}
	};
	checkTarget();
	const target = scopeTitle(scope);
	const definitions = ctx.model.definitions();
	let definition = definitions.find(def => def.id === preset?.providerId);
	if (!definition) {
		const remote = ctx.host.remoteName();
		const host = await vscode.window.showQuickPick([
			{
				label: remote ? `Workspace host · ${remote}` : 'Workspace extension',
				description: `Save in ${target}`, detail: 'Run requests wherever this workspace is open.', id: 'workspace',
			},
			{
				label: 'Comonad Local', description: 'Save on this computer',
				detail: 'Run requests on the computer displaying VS Code. Manage keys locally.', id: 'local',
			},
		], { title: 'Where should model requests run?', ignoreFocusOut: true });
		if (!host) {
			return;
		}
		checkTarget();
		if (host.id === 'local') {
			await vscode.commands.executeCommand('comonad.openLocalModelSettings');
			return;
		}
		const ordered = [...definitions].sort((a, b) => Number(a.id === 'custom') - Number(b.id === 'custom'));
		const picked = await vscode.window.showQuickPick(
			ordered.map(def => ({ label: providerLabelFor(def.id), description: def.baseURL || 'Enter a base URL', id: def.id })),
			{ title: `Add provider · ${target}`, ignoreFocusOut: true },
		);
		definition = definitions.find(def => def.id === picked?.id);
		if (!definition) {
			return;
		}
	}
	checkTarget();

	const initial = ctx.settings.getForScope(scope);
	const pickedPreset = definition.id === preset?.providerId;
	const presetProvider = pickedPreset
		? Object.values(initial.providers).find(row => definitionIdOf(row) === definition.id)
		: undefined;
	const id = pickedPreset ? presetProvider?.id || definition.id : await pickProviderId(definition.id, initial.providers);
	if (!id) {
		return;
	}
	const current = initial.providers[id];
	if (current && definitionIdOf(current) !== definition.id) {
		throw new Error('Another provider already uses this ID. Choose a new ID.');
	}
	if (current && !pickedPreset) {
		const copyHeaders = scope === 'workspace' && current.origin === 'user' && current.headers;
		const replace = await vscode.window.showWarningMessage(
			`Update “${id}” in ${target}? This affects chats using that provider.`,
			{ modal: true, detail: copyHeaders ? 'This override copies custom headers from User into the workspace settings file.' : undefined },
			'Update provider',
		);
		if (replace !== 'Update provider') {
			return;
		}
	}
	const initialRow = ctx.settings.providerLayers()[scope][id];
	const validate = () => {
		checkTarget();
		const latest = ctx.settings.getForScope(scope);
		if (!isDeepStrictEqual(current, latest.providers[id]) ||
			!isDeepStrictEqual(initialRow, ctx.settings.providerLayers()[scope][id])) {
			throw new Error('The provider changed during setup. Review its settings before retrying.');
		}
	};
	validate();
	// A setup row can race an existing provider. Reuse it after an explicit choice, without
	// replacing configuration or silently writing the default model.
	const existing = pickedPreset && current ? current : undefined;
	const details = existing ? undefined
		: await pickProviderDetails(ctx, scope, definition, id, current, validate, pickedPreset ? preset?.model : undefined);
	if (!existing && !details) {
		return;
	}
	validate();
	const model = formatModelId(id, details?.entry.model || preset?.model || existing?.model);
	if (existing && !(await ctx.model.keyReady(model))) {
		await repairModelKey(ctx, model, expectedChat);
		return;
	}
	const shadowed = () => scope === 'user' && Object.hasOwn(ctx.settings.providerLayers().workspace, id);
	const wasShadowed = shadowed();
	const activeDefaults = ctx.settings.get();
	if (chatId !== (ctx.sessions.active()?.id ?? null)) {
		throw new Error('The active chat changed during setup. Reopen setup to select a model.');
	}
	const use = await chooseUse(ctx, scope, model, {
		save: Boolean(details),
		first: !wasShadowed && initial.model === 'auto' && activeDefaults.model === 'auto'
			&& !Object.keys(initial.providers).length && !Object.keys(activeDefaults.providers).length && !ctx.model.localProviders().length,
		fromChat,
		shadowed: wasShadowed,
		catalogFailed: Boolean(details?.catalogFailed),
	});
	if (!use) {
		return;
	}
	validate();
	if (wasShadowed !== shadowed() || (use === 'default' && initial.model !== ctx.settings.getForScope(scope).model)) {
		throw new Error('The model or its provider changed during setup. Review the settings and try again.');
	}
	if (use === 'session') {
		assertModelTarget(ctx, chatId);
		if (shadowed() || previousChatModel !== ctx.settings.get(ctx.sessions.active()).model) {
			throw new Error('The chat model changed. Review the current selection before retrying.');
		}
	}
	if (details) {
		// A sanitized layer omits damaged rows. Never save over those rows while adding a different one.
		const layer = sanitizeProviderLayer(ctx.host.layers()[scope].providers, `${scope}.providers`);
		if (layer.errors.length) {
			throw new Error(`Repair the provider settings in ${target} before adding a provider. ${layer.errors.join('\n')}`);
		}
		const providers = { ...layer.providers, [id]: details.entry };
		const checked = sanitizeProviderLayer(providers, `${scope}.providers`);
		if (checked.errors.length) {
			throw new Error(checked.errors.join('\n'));
		}
		await ctx.settings.updateMany({ providers: checked.providers, ...(use === 'default' ? { model } : {}) }, scope);
		if (details.key) {
			checkScope();
			if (ctx.settings.getForScope(scope).providers[id]?.base !== details.entry.base) {
				throw new Error('The endpoint changed after saving. The API key was not stored.');
			}
			try {
				await ctx.model.setSecret(id, details.key, details.entry.base, scope);
			} catch {
				throw new Error(`Provider “${id}” saved in ${target}. The API key could not be stored. Retry in Settings → Models.`);
			}
		}
		ctx.model.invalidateCatalog(id);
	} else if (use === 'default') {
		await ctx.settings.update('model', model, scope);
	}
	let createdSessionId: string | undefined;
	if (use === 'session') {
		// A file or secret write can take long enough to switch chats. The provider was saved,
		// but a different chat must never receive this selection.
		if ((ctx.sessions.active()?.id ?? null) !== chatId || shadowed() ||
			previousChatModel !== ctx.settings.get(ctx.sessions.active()).model) {
			void vscode.window.showWarningMessage(details
				? `Provider saved in ${target}. The active chat or model changed, so its selection was kept.`
				: 'The active chat or model changed. Its selection was kept.');
			return;
		}
		const active = ctx.sessions.active() ?? ctx.sessions.ensureActive(ctx.agent.policyFor());
		if (!chatId) {
			createdSessionId = active.id;
		}
		ctx.sessions.updateSettings(active, { model });
	}
	const file = settingsDisplayPath(ctx.host.settingsPath(scope), homedir());
	const saved = details ? `Provider “${id}” saved in ${file || target}. ` : '';
	const changed = use === 'default' ? `${target} default set to ${model}.`
		: use === 'session' ? `This chat will use ${model} next turn.` : 'Model selection unchanged.';
	const catalog = details?.catalogFailed ? ' Model listing failed. Retry in Settings → Models.' : '';
	void vscode.window.showInformationMessage(`Comonad · ${saved}${changed}${catalog}`);
	return { providerId: id, model, use, createdSessionId };
}
