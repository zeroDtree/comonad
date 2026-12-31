// SPDX-License-Identifier: AGPL-3.0-only
import { type ApprovalDecision } from '@comonad/harness';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { approvalDialog } from './approval-dialog';
import { registerCommand } from './register';
import { auditText, resumeActiveTurn } from './slash';

/**
 * VS Code command palette bridge plus the fallback approval dialog. Surfaces answer
 * `approval/request` for their own ids; the fallback answers everything else.
 */

export function palette(ctx: Context): void {
	ctx.on('approval/request', async (request, next): Promise<ApprovalDecision> => {
		if (request.surface) {
			return next();
		}
		return approvalDialog(request, ctx.sessions.get(request.sessionId)?.title);
	});

	registerCommand(ctx, 'comonad.showDecisionTrace', () => showDecisionTrace(ctx));

	registerCommand(ctx, 'comonad.stop', () => {
		const session = ctx.sessions.active();
		if (!session || !ctx.agent.stop(session.id)) {
			void vscode.window.showInformationMessage('Comonad: nothing is running.');
		}
	});
	registerCommand(ctx, 'comonad.stopSubagents', async () => {
		const session = ctx.sessions.active();
		if (!session) {
			void vscode.window.showInformationMessage('Comonad: no session.');
			return;
		}
		// The same verb as the Task Graph's Stop: interrupt, never discard, so Resume can continue.
		const stopped = await ctx.runs.stop(session.id);
		void vscode.window.showInformationMessage(
			stopped.length
				? `Comonad: ${stopped.length} subagent${stopped.length === 1 ? '' : 's'} stopped (resumable from the Task Graph).`
				: 'Comonad: nothing is running.',
		);
	});
	registerCommand(ctx, 'comonad.resumeTurn', async () => {
		const text = await resumeActiveTurn(ctx);
		if (text !== undefined) {
			void vscode.window.showInformationMessage(text || 'Comonad: resumed.');
		}
	});
	registerCommand(ctx, 'comonad.showLog', () => ctx.log.show());
	registerCommand(ctx, 'comonad.selectWorkingDirectory', async () => {
		const folder = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Comonad working directory' });
		if (!folder) {
			return;
		}
		const sub = await vscode.window.showInputBox({ prompt: 'Subpath inside the folder (optional)', ignoreFocusOut: true });
		if (sub === undefined) {
			return;
		}
		const path = sub.trim() ? join(folder.uri.fsPath, sub.trim()) : folder.uri.fsPath;
		await ctx.settings.update('workingDirectory', path);
		void vscode.window.showInformationMessage(`Comonad: working directory set to ${path}`);
	});
}
palette.inject = ['agent', 'runs', 'sessions', 'settings', 'log', 'decisions'];

/** Pick a recent terminal event and open its decision path as a read-only Markdown document. */
async function showDecisionTrace(ctx: Context): Promise<void> {
	const events = ctx.decisions.recent(20);
	if (!events.length) {
		void vscode.window.showInformationMessage('Comonad: no decision traces recorded yet.');
		return;
	}
	const picked = await vscode.window.showQuickPick(
		events.map((event) => ({
			label: `${event.event === 'dispatch_started' ? '$(play)' : '$(circle-slash)'} ${event.tool_name ?? 'tool'}`,
			description: event.call_id,
			detail: `${new Date(event.timestamp).toISOString()}${event.reason ? ` — ${event.reason}` : ''}`,
			callId: event.call_id,
		})),
		{ title: 'Comonad decision trace', ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true },
	);
	if (!picked) {
		return;
	}
	const document = await vscode.workspace.openTextDocument({ content: auditText(ctx, picked.callId), language: 'markdown' });
	await vscode.window.showTextDocument(document, { preview: true });
}
