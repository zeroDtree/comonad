// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import type { ProviderEntry } from '@comonad/model';
import type { LocalModelHost } from './model/local-host';
import type { LocalModelSettings } from './model/settings';
import { endpointLabel } from './model-settings-protocol';

/** Both the command palette and webview bind credentials to an existing local endpoint. */
export async function changeModelKey(
	settings: LocalModelSettings,
	host: LocalModelHost,
	entry: ProviderEntry,
	action: 'setKey' | 'forgetKey',
): Promise<boolean> {
	const endpoint = endpointLabel(entry.base);
	if (!endpoint) {
		throw new Error('Invalid provider URL');
	}
	const target = `${entry.id} on this machine · ${endpoint}`;
	await settings.assertEndpoint(entry);
	if (action === 'forgetKey') {
		const answer = await vscode.window.showWarningMessage(
			`Forget the stored API key for ${entry.id}?`,
			{
				modal: true,
				detail: `${target}\nAll local providers using this endpoint share this key. Environment variables stay unchanged.`,
			},
			'Forget key',
		);
		if (answer !== 'Forget key') {
			return false;
		}
		await settings.assertEndpoint(entry);
		await host.forgetKey(entry.base, entry.id);
		return true;
	}

	let changed = false;
	await host.promptKey(entry.base, entry.id, entry.id, async () => {
		const value = await vscode.window.showInputBox({
			title: `Comonad Local · API key for ${target}`,
			prompt: 'Stored in local VS Code SecretStorage for all providers using this endpoint. Leave blank to keep the current key.',
			password: true,
			ignoreFocusOut: true,
		});
		if (value?.trim()) {
			await settings.assertEndpoint(entry);
			changed = true;
			return value;
		}
		return undefined;
	});
	return changed;
}
