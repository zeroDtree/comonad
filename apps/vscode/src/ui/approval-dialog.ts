// SPDX-License-Identifier: AGPL-3.0-only
import type { ApprovalDecision, ApprovalRequest } from '@comonad/harness';
import { preview } from '@comonad/harness/host';
import * as vscode from 'vscode';

/** Text shared by the native modal and the panel. Only the gate can offer a savable rule. */
export function rememberHint(request: ApprovalRequest): string | undefined {
	const memory = request.remember;
	if (!memory) {
		return undefined;
	}
	const { rule, callNumbers } = memory;
	const coverage = callNumbers.map((number) => '#' + number).join(', ');
	const scope = !rule.includes('(')
		? 'This matches every use of this tool.'
		: rule.includes('(domain:')
			? 'This includes subdomains.'
			: /[*?]/.test(rule)
				? 'The wildcard can match other arguments.'
				: 'This may also match a longer path or command.';
	const now = request.calls.length === 1 ? 'Allows this call.' : `Allows all ${request.calls.length} calls now.`;
	return `${now} The rule matches ${coverage}. ${scope} It applies to this chat only. Remove it in Session → Policies → Allow.`;
}

export async function approvalDialog(request: ApprovalRequest, title?: string): Promise<ApprovalDecision> {
	if (request.signal.aborted) {
		return 'deny';
	}
	const calls = request.calls.map((call, index) => `#${index + 1} ${call.name} ${preview(call.arguments, 8_000)}`);
	const hint = rememberHint(request);
	const remember = 'Allow and remember in this chat';
	const picked = await vscode.window.showWarningMessage(
		title ? `Comonad needs approval in “${title}”` : 'Comonad needs approval',
		{
			modal: true,
			detail: [request.reason, ...calls, ...(hint ? ['Rule · ' + request.remember?.rule, hint] : [])].join('\n\n'),
		},
		'Allow once',
		'Deny',
		...(hint ? [remember] : []),
	);
	if (request.signal.aborted) {
		return 'deny';
	}
	return picked === 'Allow once' ? 'allow' : hint && picked === remember ? 'always' : 'deny';
}
