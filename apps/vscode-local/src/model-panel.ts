// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import { MODEL_DEFINITIONS, providerLabel } from '@comonad/model-host';
import { keyEnvNames, type ProviderEntry } from '@comonad/model';
import type { LocalModelHost } from './model/local-host';
import { LocalSettingsConflict, type LocalModelSettings } from './model/settings';
import { changeModelKey } from './key-prompt';
import { notifyRemoteCatalogChanged } from './notify';
import {
	endpointLabel, isModelSettingsGuestMessage, type ModelSettingsGuestMessage, type ModelSettingsHostMessage,
	type ProviderPreset, type ProviderRow,
} from './model-settings-protocol';

const DEFINITIONS: ProviderPreset[] = MODEL_DEFINITIONS.map(definition => ({
	id: definition.id,
	label: providerLabel(definition.id),
	base: definition.baseURL ?? '',
	wire: definition.defaultWire,
	wires: Object.keys(definition.wires),
	models: definition.modelCatalog?.map(model => model.id) ?? [],
	keyEnv: keyEnvNames(definition.keyEnv),
}));

let active: { reveal(id?: string): void; refresh(): void } | undefined;

export function refreshModelSettings(): void {
	active?.refresh();
}

/** Only stable provider ids can reach this panel from the other extension host. */
export function showModelSettings(
	context: vscode.ExtensionContext,
	settings: LocalModelSettings,
	host: LocalModelHost,
	providerId?: string,
): void {
	const target = providerId?.trim().toLowerCase().replace(/^local\//, '');
	if (active) {
		active.reveal(target);
		return;
	}
	const panel = vscode.window.createWebviewPanel(
		'comonad.local.models',
		'Comonad Local: Model Settings',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'resources')],
		},
	);
	context.subscriptions.push(panel);
	let disposed = false;
	let ready = false;
	let initial = target;
	let session = 0;
	// The host owns the saved baseline. Never take a key endpoint or a deletion
	// target from an uncommitted form, even if the webview message is malformed.
	let selected: ProviderEntry | undefined;
	const post = (message: ModelSettingsHostMessage): void => {
		if (!disposed) {
			void panel.webview.postMessage(message);
		}
	};
	const fail = (requestId: number, ...errors: string[]) => post({ type: 'error', requestId, errors });
	const missing = (requestId: number, id: string) => {
		const name = /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) ? ` “${id}”` : '';
		fail(requestId, `Local provider${name} is unavailable. Choose a provider or add one.`);
	};
	const keyFor = (entry: ProviderEntry) => host.keyStatusFor(entry.base, entry.id).catch(() => undefined);
	const notifyChanged = (): void => {
		host.runtime.invalidateCatalog();
		notifyRemoteCatalogChanged(settings.revision());
	};

	const postState = async (): Promise<void> => {
		const providers = await Promise.all(settings.entries().map(async (entry): Promise<ProviderRow> => ({
			id: entry.id,
			providerLabel: providerLabel(entry.provider ?? entry.id),
			base: endpointLabel(entry.base),
			model: entry.model ?? '',
			key: await keyFor(entry),
		})));
		const stale = !!selected && !isDeepStrictEqual(selected, settings.provider(selected.id));
		post({ type: 'state', providers, stale, loadFailed: settings.loadFailed });
	};

	const openDraft = async (
		requestId: number, entry?: ProviderEntry, isNew = false, authentication = false,
	): Promise<void> => {
		const key = entry && !isNew ? await keyFor(entry) : undefined;
		selected = isNew ? undefined : entry;
		post({ type: 'draft', requestId, session: ++session, entry: entry ?? null, isNew, definitions: DEFINITIONS, key, authentication });
	};

	async function load(requestId: number, id?: string, authentication = false): Promise<void> {
		if (await settings.load()) {
			notifyChanged();
		}
		const entry = id === undefined ? settings.entries()[0] : settings.provider(id);
		if (settings.loadFailed) {
			fail(requestId, 'Could not read local settings. Check the settings file and reload.');
		} else if (id !== undefined && !entry) {
			missing(requestId, id);
		} else {
			await openDraft(requestId, entry, false, authentication);
		}
		await postState();
	}

	async function handle(message: ModelSettingsGuestMessage): Promise<void> {
		const requestId = message.type === 'ready' ? 0 : message.requestId;
		if ('session' in message && (message.session !== session || session === 0)) {
			fail(requestId, 'The editor has changed. Reload the provider and try again.');
			return;
		}
		switch (message.type) {
			case 'ready':
				if (!ready) {
					ready = true;
					await load(0, initial, initial !== undefined);
				}
				break;
			case 'reload':
				await load(requestId, selected?.id);
				break;
			case 'select':
				await load(requestId, message.id, message.authentication);
				break;
			case 'add': {
				const preset = DEFINITIONS.find(row => row.id === 'custom')!;
				let id = preset.id;
				for (let i = 2; settings.provider(id); i++) {
					id = `${preset.id}-${i}`;
				}
				await openDraft(requestId, { id, provider: preset.id, wire: preset.wire, base: preset.base }, true);
				break;
			}
			case 'save':
			case 'probe': {
				const { entry, errors } = settings.validate(message.draft);
				if (!entry) {
					fail(requestId, ...errors);
					return;
				}
				if (selected && selected.id !== entry.id) {
					fail(requestId, 'id must match the opened provider. Add a new provider for a different ID.');
					return;
				}
				if (message.type === 'probe') {
					// A slow endpoint must not block navigation, edits or another list request.
					void host.listForSettings(entry)
						.then(result => post({ type: 'probe', requestId, ...result }))
						.catch(() => post({ type: 'probe', requestId, models: [], failed: true }));
					return;
				}
				if (!selected && settings.provider(entry.id)) {
					fail(requestId, 'id already exists. Choose another provider ID.');
					return;
				}
				await settings.saveOne(entry, selected ?? null);
				selected = entry;
				notifyChanged();
				post({ type: 'saved', requestId, entry, key: await keyFor(entry) });
				await postState();
				break;
			}
			case 'delete':
			case 'setKey':
			case 'forgetKey': {
				if (!selected || selected.id !== message.id) {
					fail(requestId, 'Select a saved local provider first.');
					return;
				}
				if (message.type === 'delete') {
					const answer = await vscode.window.showWarningMessage(
						`Delete local provider “${selected.id}”?`,
						{
							modal: true,
							detail: `${endpointLabel(selected.base)}\nThis removes its settings and discards any edits. The stored key stays on this machine.`,
						}, 'Delete provider',
					);
					if (answer !== 'Delete provider') {
						post({ type: 'canceled', requestId });
						return;
					}
					await settings.delete(selected.id, selected);
					notifyChanged();
					await openDraft(requestId, settings.entries()[0]);
				} else {
					const changed = await changeModelKey(settings, host, selected, message.type);
					if (changed) {
						notifyChanged();
					}
					post({ type: 'key', requestId, key: await keyFor(selected), changed });
				}
				await postState();
				break;
			}
		}
	}

	// Serialize only host transitions. Probe results and command intents are
	// correlated by the guest and cannot clear its current draft.
	let pending = Promise.resolve();
	function enqueue(work: () => Promise<void>, requestId: number): Promise<void> {
		pending = pending.then(() => disposed ? undefined : work()).catch(error => {
			fail(requestId, error instanceof LocalSettingsConflict
				? error.message
				: 'Could not complete this action. Check local settings and SecretStorage, then retry.');
		});
		return pending;
	}
	const receiver = panel.webview.onDidReceiveMessage((raw: unknown) => {
		if (isModelSettingsGuestMessage(raw)) {
			return enqueue(() => handle(raw), raw.type === 'ready' ? 0 : raw.requestId);
		}
	});
	active = {
		reveal(id) {
			panel.reveal(panel.viewColumn);
			if (!ready) {
				initial = id ?? initial;
				return;
			}
			void enqueue(async () => {
				if (await settings.load()) {
					notifyChanged();
				}
				await postState();
				if (id !== undefined && !settings.loadFailed) {
					if (settings.provider(id)) {
						post({ type: 'open', id });
					} else {
						missing(0, id);
					}
				}
			}, 0);
		},
		refresh() {
			if (ready) {
				void enqueue(postState, 0);
			}
		},
	};
	panel.onDidDispose(() => {
		disposed = true;
		receiver.dispose();
		active = undefined;
	});

	const nonce = randomBytes(16).toString('base64');
	const resource = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'resources', name));
	panel.webview.html = readFileSync(join(context.extensionUri.fsPath, 'resources', 'model-settings.html'), 'utf8')
		.replaceAll('{{nonce}}', nonce)
		.replaceAll('{{styleCsp}}', panel.webview.cspSource)
		.replaceAll('{{scriptCsp}}', panel.webview.cspSource)
		.replaceAll('{{script}}', String(resource('model-settings.js')))
		.replaceAll('{{style}}', String(resource('model-settings.css')));
}
