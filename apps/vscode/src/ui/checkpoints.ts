// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'cordis';
import * as vscode from 'vscode';
import { Checkpoints } from '../services/checkpoints';
import { changeDiff } from './change-diff';
import { fileReviewEditor } from './file-review-editor';
import { reviewPanel } from './review-panel';

/** One switch owns the journal, its review surfaces and the commands enabled in the manifest. */
export async function checkpointsPlugin(ctx: Context): Promise<void> {
	await ctx.plugin(Checkpoints);
	ctx.plugin(reviewPanel);
	ctx.plugin(fileReviewEditor);
	ctx.plugin(changeDiff);
	void vscode.commands.executeCommand('setContext', 'comonad.checkpoints', true);
	ctx.effect(() => () => void vscode.commands.executeCommand('setContext', 'comonad.checkpoints', false));
}
checkpointsPlugin.inject = ['log', 'host', 'sessions', 'settings'];
