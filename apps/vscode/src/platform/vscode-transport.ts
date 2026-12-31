// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import type { RpcResponse } from '@comonad/protocol';
import { HostTransportMissingError, type HostTransport } from '../contracts/host-transport';

/** VS Code owns discovery, window events and the command that crosses extension hosts. */
export const vscodeTransport: HostTransport = {
	hostId: 'vscode',
	available: () => Boolean(vscode.env.remoteName || vscode.extensions.getExtension('zeroDtree.comonad-local')),
	hello: () => ({
		clientVersion: String(vscode.extensions.getExtension('zeroDtree.comonad')?.packageJSON?.version ?? '0.0.0'),
		workspace: vscode.workspace.workspaceFolders?.[0]?.uri.toString(),
	}),
	onWake(check) {
		const listener = vscode.window.onDidChangeWindowState((event) => {
			if (event.focused) {
				check();
			}
		});
		return () => listener.dispose();
	},
	async invoke(request, signal) {
		signal.throwIfAborted();
		try {
			// executeCommand cannot cancel an in-flight command. The bridge sends model.cancel.
			return await vscode.commands.executeCommand<RpcResponse>('comonad.local.rpc', request);
		} catch (error) {
			if (error instanceof Error && /comonad\.local\.rpc.*not found/i.test(error.message)) {
				throw new HostTransportMissingError(error.message, { cause: error });
			}
			throw error;
		}
	},
};
