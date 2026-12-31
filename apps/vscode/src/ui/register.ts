// SPDX-License-Identifier: AGPL-3.0-only
import { describe } from '@comonad/harness/host';
import * as vscode from 'vscode';
import type { Context } from 'cordis';

/** Registers a VS Code command owned by the calling plugin, with unified error reporting. */
export function registerCommand<Args extends unknown[] = unknown[]>(ctx: Context, id: string, handler: (...args: Args) => unknown): void {
	ctx.effect(() => {
		const disposable = vscode.commands.registerCommand(id, async (...args: unknown[]) => {
			// Callers such as /model must wait for the picker and its write before reading back.
			try {
				return await handler(...(args as Args));
			} catch (error) {
				void vscode.window.showErrorMessage(`Comonad: ${describe(error)}`);
				return undefined;
			}
		});
		return () => disposable.dispose();
	});
}
