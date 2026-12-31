// SPDX-License-Identifier: AGPL-3.0-only
import type { ProviderEntry, Transport } from '@comonad/model';
import { ModelHost } from '@comonad/model-host';
import type { LocalKeys, LocalKeyPrompt } from './keys';
import type { LocalModelSettings } from './settings';

/** Only VS Code's settings and SecretStorage UI are specific to the local extension. */
export class LocalModelHost extends ModelHost {
	constructor(
		private readonly settings: LocalModelSettings,
		private readonly keys: LocalKeys,
		transport?: Transport,
	) {
		super({
			entries: () => settings.entries(),
			keys,
			transport,
			log: (line) => console.log(`[comonad-local model] ${line}`),
		});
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
		const value = entry?.keyEnv;
		if (Array.isArray(value)) {
			return value;
		}
		return typeof value === 'string' ? [value] : [];
	}
}
