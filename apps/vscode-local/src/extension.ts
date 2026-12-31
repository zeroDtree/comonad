// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import { basename, dirname } from 'node:path';
import type { ProviderEntry } from '@comonad/model';
import { LocalKeys } from './model/keys';
import { LocalModelHost } from './model/local-host';
import { LocalModelSettings, LocalSettingsConflict } from './model/settings';
import { refreshModelSettings, showModelSettings } from './model-panel';
import { changeModelKey } from './key-prompt';
import { endpointLabel } from './model-settings-protocol';
import { notifyRemoteCatalogChanged, setCatalogNotifyLog } from './notify';
import { RpcServer } from '@comonad/model-host';

let server: RpcServer | undefined;
let status: vscode.StatusBarItem | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = vscode.window.createOutputChannel('Comonad Local');
	context.subscriptions.push(output);
	setCatalogNotifyLog((line) => output.appendLine(line));
	const localSettings = new LocalModelSettings();
	await localSettings.load();
	const localKeys = new LocalKeys(context.secrets);
	const host = new LocalModelHost(localSettings, localKeys);
	// The file is the contract, not this panel: a hand edit or another window's save must reach the
	// remote window too. The revision hash is what keeps the watcher from re-notifying our own write.
	// A watcher that cannot be created must not take activation down with it; the remote still has
	// its 60 s/Refresh fallback.
	let watcher: vscode.FileSystemWatcher | undefined;
	try {
		watcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(vscode.Uri.file(dirname(localSettings.path)), basename(localSettings.path)),
		);
	} catch (error) {
		output.appendLine(`settings watcher unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	let reloadTimer: NodeJS.Timeout | undefined;
	const scheduleReload = (): void => {
		if (reloadTimer) {
			clearTimeout(reloadTimer);
		}
		reloadTimer = setTimeout(() => {
			reloadTimer = undefined;
			void (async () => {
				if (await localSettings.load()) {
					host.runtime.invalidateCatalog();
					notifyRemoteCatalogChanged(localSettings.revision());
				}
				refreshModelSettings();
			})();
		}, 150);
	};
	watcher?.onDidChange(scheduleReload);
	watcher?.onDidCreate(scheduleReload);
	watcher?.onDidDelete(scheduleReload);
	context.subscriptions.push({
		dispose: () => {
			if (reloadTimer) {
				clearTimeout(reloadTimer);
			}
			watcher?.dispose();
		},
	});
	const manageKey = async (action: 'setKey' | 'forgetKey'): Promise<void> => {
		const entry = await pickProvider(localSettings);
		if (!entry) {
			return;
		}
		try {
			if (await changeModelKey(localSettings, host, entry, action)) {
				host.runtime.invalidateCatalog();
				notifyRemoteCatalogChanged(localSettings.revision());
				refreshModelSettings();
				const result = action === 'setKey' ? 'updated' : 'forgotten';
				void vscode.window.showInformationMessage(`Comonad Local: key ${result} for ${entry.id}.`);
			}
		} catch (error) {
			void vscode.window.showErrorMessage(error instanceof LocalSettingsConflict
				? error.message : 'Check the provider URL and local SecretStorage, then try again.');
		}
	};
	server = new RpcServer({
		host,
		localVersion: String(context.extension?.packageJSON?.version ?? '0.0.0'),
		log: (line) => output.appendLine(line),
	});
	context.subscriptions.push(
		vscode.commands.registerCommand('comonad.local.rpc', (request: unknown) => server!.handle(request)),
		vscode.commands.registerCommand('comonad.local.openModelSettings', (providerId?: unknown) => {
			showModelSettings(context, localSettings, host, typeof providerId === 'string' ? providerId : undefined);
		}),
		vscode.commands.registerCommand('comonad.local.showStatus', () => {
			const count = localSettings.entries().length;
			void vscode.window.showInformationMessage(
				`Comonad Local is active. ${count} local provider${count === 1 ? '' : 's'} configured.`,
			);
		}),
		vscode.commands.registerCommand('comonad.local.setModelKey', () => manageKey('setKey')),
		vscode.commands.registerCommand('comonad.local.forgetModelKey', () => manageKey('forgetKey')),
	);
	status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
	status.name = 'Comonad Local';
	status.text = '$(plug) Comonad Local';
	status.tooltip = 'Local model host for Comonad remote windows';
	status.command = 'comonad.local.showStatus';
	status.show();
	context.subscriptions.push(status);
	output.appendLine('comonad-local activated');
}

async function pickProvider(settings: LocalModelSettings): Promise<ProviderEntry | undefined> {
	const entries = settings.entries();
	if (!entries.length) {
		void vscode.window.showWarningMessage('Comonad Local: add a provider first.');
		return undefined;
	}
	const picked = await vscode.window.showQuickPick(
		entries.map((entry) => ({ label: entry.id, description: `${endpointLabel(entry.base)} · ${entry.model ?? ''}`, entry })),
		{ title: 'Comonad Local provider', ignoreFocusOut: true },
	);
	return picked?.entry;
}

export function deactivate(): void {
	server?.dispose();
	server = undefined;
	status?.dispose();
	status = undefined;
}
