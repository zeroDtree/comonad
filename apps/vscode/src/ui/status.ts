// SPDX-License-Identifier: AGPL-3.0-only
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	type Config,
	defaultWriteScope,
	MODE_LABELS,
	PRESET_LABELS,
	presetPolicy,
	SANDBOX_LABELS,
} from '@comonad/harness/host';
import { type Approval, type ApprovalResponse, type SandboxMode, type WorkMode } from '@comonad/harness';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { registerCommand } from './register';

/** Preset, mode, approval, approval-response, network and sandbox commands. */

export function presetName(config: Pick<Config, 'mode' | 'approval' | 'approvalResponse' | 'network' | 'sandboxMode'>): string {
	for (const [name, label] of Object.entries(PRESET_LABELS)) {
		const policy = presetPolicy(name);
		if (
			policy.workMode === config.mode &&
			policy.approval === config.approval &&
			policy.approvalResponse === config.approvalResponse &&
			policy.network === config.network &&
			policy.sandboxMode === config.sandboxMode
		) {
			return label.split(' — ')[0] ?? name;
		}
	}
	return MODE_LABELS[config.mode]?.split(' — ')[0] ?? config.mode;
}

export function controls(ctx: Context): void {
	registerCommand(ctx, 'comonad.pickPreset', () => pickPreset(ctx));
	registerCommand(ctx, 'comonad.pickMode', () => pickMode(ctx));
	registerCommand(ctx, 'comonad.pickApproval', () => pickApproval(ctx));
	registerCommand(ctx, 'comonad.pickApprovalResponse', () => pickApprovalResponse(ctx));
	registerCommand(ctx, 'comonad.pickSandboxMode', () => pickSandboxMode(ctx));
	registerCommand(ctx, 'comonad.toggleNetwork', async () => {
		const network = !ctx.settings.get().network;
		const picker = policyPicker(ctx, 'Network access', ['network']);
		const picked = await vscode.window.showQuickPick(
			[{ label: network ? 'Turn on network access' : 'Turn off network access' }],
			picker.options,
		);
		if (picked) {
			await picker.apply({ network });
		}
	});
}
controls.inject = ['settings', 'host'];

type PolicyPatch = Parameters<Context['settings']['applyPolicy']>[0];

/** Palette commands change inherited defaults. A preset can span both files. */
function policyPicker(ctx: Context, label: string, keys: (keyof PolicyPatch)[]) {
	const directory = ctx.settings.workspace();
	const current = ctx.settings.get();
	const { workspace } = ctx.host.layers();
	const targets = keys.map(key => defaultWriteScope(key, workspace));
	const mixed = new Set(targets).size > 1;
	const destination = mixed ? 'User and Workspace' : targets[0] === 'workspace' ? 'Workspace' : 'User';
	const owners = (scope: string) => keys
		.filter((_, i) => targets[i] === scope)
		.map(key => key === 'approvalResponse' ? 'approval response' : key === 'sandboxMode' ? 'sandbox' : key)
		.join(', ');
	return {
		options: {
			title: `Comonad · ${label} · ${destination} defaults`,
			placeHolder: mixed
				? `User: ${owners('user')} · Workspace: ${owners('workspace')} · Chat overrides are kept.`
				: 'Applies next turn to chats that inherit this setting. Chat overrides are kept.',
			ignoreFocusOut: true,
		},
		async apply(patch: PolicyPatch) {
			const now = ctx.settings.get();
			const latest = ctx.host.layers().workspace;
			if (keys.some((key, i) => targets[i] !== defaultWriteScope(key, latest) || current[key] !== now[key]) ||
				(targets.includes('workspace') && (!ctx.settings.trusted() || directory !== ctx.settings.workspace()))) {
				throw new Error('The defaults changed while the picker was open. Reopen it to review the new settings.');
			}
			await ctx.settings.applyPolicy(patch, mixed ? undefined : targets[0]);
		},
	};
}

export async function pickPreset(ctx: Context): Promise<void> {
	const current = ctx.settings.get();
	const active = presetName(current);
	const items = Object.entries(PRESET_LABELS)
		.filter(([name]) => current.allowFullAccess || name !== 'full')
		.map(([name, label]) => ({
			label: `${active === label.split(' — ')[0] ? '$(check) ' : ''}${label.split(' — ')[0]}`,
			detail: label.split(' — ')[1] ?? '',
			name,
		}));
	const picker = policyPicker(ctx, 'Preset', ['mode', 'approval', 'approvalResponse', 'network', 'sandboxMode']);
	const picked = await vscode.window.showQuickPick(items, picker.options);
	if (!picked) {
		return;
	}
	const policy = presetPolicy(picked.name);
	await picker.apply({
		mode: policy.workMode,
		approval: policy.approval,
		approvalResponse: policy.approvalResponse,
		network: policy.network,
		sandboxMode: policy.sandboxMode,
	});
}

export async function pickMode(ctx: Context): Promise<void> {
	const current = ctx.settings.get().mode;
	const items = (Object.entries(MODE_LABELS) as [WorkMode, string][]).map(([name, label]) => ({
		label: `${name === current ? '$(check) ' : ''}${label.split(' — ')[0]}`,
		detail: label.split(' — ')[1] ?? '',
		name,
	}));
	const picker = policyPicker(ctx, 'Work mode', ['mode']);
	const picked = await vscode.window.showQuickPick(items, picker.options);
	if (picked) {
		await picker.apply({ mode: picked.name });
	}
}

export async function pickApproval(ctx: Context): Promise<void> {
	const current = ctx.settings.get().approval;
	const items = (Object.entries(APPROVAL_LABELS) as [Approval, string][]).map(([name, label]) => ({
		label: `${name === current ? '$(check) ' : ''}${label.split(' — ')[0]}`,
		detail: label.split(' — ')[1] ?? '',
		name,
	}));
	const picker = policyPicker(ctx, 'Tool approval policy', ['approval']);
	const picked = await vscode.window.showQuickPick(items, picker.options);
	if (picked) {
		await picker.apply({ approval: picked.name });
	}
}

export async function pickApprovalResponse(ctx: Context): Promise<void> {
	const current = ctx.settings.get().approvalResponse;
	const items = (Object.entries(APPROVAL_RESPONSE_LABELS) as [ApprovalResponse, string][]).map(([name, label]) => ({
		label: `${name === current ? '$(check) ' : ''}${label.split(' — ')[0]}`,
		detail: label.split(' — ')[1] ?? '',
		name,
	}));
	const picker = policyPicker(ctx, 'Approval response policy', ['approvalResponse']);
	const picked = await vscode.window.showQuickPick(items, picker.options);
	if (picked) {
		await picker.apply({ approvalResponse: picked.name });
	}
}

export async function pickSandboxMode(ctx: Context): Promise<void> {
	const current = ctx.settings.get().sandboxMode;
	const locked = ctx.host.sandboxKind() === 'none';
	const items = (Object.entries(SANDBOX_LABELS) as [SandboxMode, string][]).map(([name, label]) => {
		const unavailable = locked && name !== 'no-sandbox';
		return {
			label: `${name === current ? '$(check) ' : ''}${label.split(' — ')[0]}${unavailable ? ' (unavailable)' : ''}`,
			detail: unavailable ? 'This host has no OS sandbox, so only No sandbox can be used.' : (label.split(' — ')[1] ?? ''),
			name,
			unavailable,
		};
	});
	const picker = policyPicker(ctx, 'Sandbox mode', ['sandboxMode']);
	const picked = await vscode.window.showQuickPick(items, picker.options);
	if (picked && !picked.unavailable) {
		await picker.apply({ sandboxMode: picked.name });
	}
}
