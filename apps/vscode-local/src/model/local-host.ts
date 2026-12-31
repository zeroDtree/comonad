// SPDX-License-Identifier: AGPL-3.0-only
import { keyEnvNames, type ProviderEntry, type Transport } from '@comonad/model';
import { MODEL_DEFINITIONS, ModelHost, SecretRedactor } from '@comonad/model-host';
import type { LocalKeys, LocalKeyPrompt } from './keys';
import type { LocalModelSettings } from './settings';

/** Only VS Code's settings and SecretStorage UI are specific to the local extension. */
export class LocalModelHost extends ModelHost {
	constructor(
		private readonly settings: LocalModelSettings,
		private readonly keys: LocalKeys,
		private readonly transport?: Transport,
	) {
		super({
			entries: () => settings.entries(),
			keys,
			transport,
		});
	}

	/**
	 * A draft can reuse an id with a new URL or headers. Give every explicit list
	 * operation its own catalog so an earlier response cannot repopulate this one.
	 * Discard reflected credentials and raw transport diagnostics at this boundary.
	 */
	async listForSettings(entry: ProviderEntry): Promise<{ models: string[]; failed: boolean }> {
		const secrets = new SecretRedactor();
		const register = (key?: string) => {
			secrets.add(key?.trim());
			return key;
		};
		for (const [name, value] of Object.entries(entry.headers ?? {})) {
			if (/key|token|auth|cookie|secret/i.test(name)) {
				secrets.add(value);
			}
		}
		const probe = new ModelHost({
			entries: () => [entry],
			keys: {
				env: name => register(this.keys.env(name)),
				keyFor: async base => register(await this.keys.keyFor(base)),
			},
			transport: this.transport,
		});
		const { ids, error } = await probe.probeEntry(entry);
		const models = ids.filter(id => typeof id === 'string' && id === secrets.text(id));
		return { models, failed: error !== undefined || models.length !== ids.length };
	}

	async keyStatusFor(base: string, providerId?: string) {
		const entry = providerId ? this.settings.entries().find((row) => row.id === providerId) : undefined;
		return this.keys.status(base, this.keyEnv(entry), entry?.keySource ?? 'keychain');
	}

	async promptKey(base: string, providerId: string, label: string, prompt: LocalKeyPrompt) {
		const entry = this.settings.entries().find((row) => row.id === providerId);
		return this.keys.promptStore({
			base,
			providerId,
			label,
			keyEnv: this.keyEnv(entry),
			preferred: entry?.keySource ?? 'keychain',
		}, prompt);
	}

	async forgetKey(base: string, providerId: string) {
		const entry = this.settings.entries().find((row) => row.id === providerId);
		return this.keys.forget(base, this.keyEnv(entry), entry?.keySource ?? 'keychain');
	}

	private keyEnv(entry: ProviderEntry | undefined): string[] {
		// Match resolveProvider, including a preset's ordered fallback names.
		const definition = MODEL_DEFINITIONS.find(row => row.id === (entry?.provider ?? entry?.id));
		return keyEnvNames(entry?.keyEnv ?? definition?.keyEnv);
	}
}
