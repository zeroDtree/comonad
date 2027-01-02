// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '@comonad/harness';
import { formatGoalSummary, formatTokens, userSkills } from '@comonad/harness/host';
import { isPriced } from '@comonad/model';
import type { NodeHost } from '@comonad/host-node';
import type { WebUiPrompt } from './web-ui-prompt';
import { pickModelDialog } from './web-model-facts';

export interface SlashResult {
	readonly done: boolean;
	readonly text: string;
	readonly createdSessionId?: string;
	readonly trigger?: 'continue' | 'impersonate' | 'swipe' | 'regenerate' | 'quiet';
	readonly policy?: Record<string, unknown>;
}

const HELP_TEXT = [
	'### Comonad commands',
	'| Command | Description |',
	'| --- | --- |',
	'| `/help` | List commands |',
	'| `/review [focus]` | Review pending changes without editing |',
	'| `/summarize [notes] [--rebuild]` | Summarize the conversation (`/compress`, `/compact`) |',
	'| `/clear` / `/new` | Start a fresh session |',
	'| `/fork` | Fork this session |',
	'| `/context` | Show token budget breakdown |',
	'| `/status` | Show mode, model, workspace, bridge and usage |',
	'| `/clean [--all] [--dry-run]` | Clean old session scratch trees |',
	'| `/cost` | Show token usage and cost breakdown |',
	'| `/audit [call_id]` | Show recent decisions or reconstruct one call trace |',
	'| `/skills [name]` | List or inspect available skills |',
	'| `/permissions` | Show capabilities and effective allow/ask/deny rules |',
	'| `/model [default]` | Switch the active model |',
	'| `/init` | Create `COMONAD.md` project instructions file |',
	'| `/export` | Export this session as Markdown |',
	'| `/resume` | Resume a suspended turn |',
	'| `/persistent` | Toggle persistent mode (rolling 24h long-running mode) |',
	'| `/goal [objective|edit|pause|resume|clear|status]` | Enable persistent mode (bare) or manage the persisted goal |',
	'| `/continue` | Continue generating |',
	'| `/impersonate` | Draft the next user message into the composer |',
	'| `/swipe` | Generate an alternative reply |',
	'| `/regenerate` | Regenerate the last reply |',
	'| `/quiet [text]` | Ask a quiet side question without entering the main history |',
].join('\n');

export function formatAuditTrace(trace: Record<string, any>): string {
	const lines = [
		`### Decision Trace: \`${trace.callId ?? trace.id ?? ''}\``,
		`- **Terminal**: ${trace.terminal ?? trace.decision ?? ''}`,
		`- **Tool**: \`${trace.tool ?? trace.name ?? ''}\``,
		`- **Session**: \`${trace.sessionId ?? ''}\``,
	];
	if (Array.isArray(trace.layers) && trace.layers.length) {
		lines.push('', '| Layer | Decision | Rule | Reason |', '| --- | --- | --- | --- |');
		for (const layer of trace.layers) {
			lines.push(`| ${layer.layer ?? ''} | ${layer.decision ?? ''} | \`${layer.rule ?? ''}\` | ${layer.reason ?? ''} |`);
		}
	}
	return lines.join('\n');
}

export async function confirmResumeIfUnknown(
	harness: Harness,
	ui: WebUiPrompt,
	sessionId: string,
): Promise<boolean> {
	const ctx = harness.ctx as unknown as Record<string, any>;
	const session = ctx.sessions.get(sessionId);
	if (!session?.cursor) {
		return false;
	}
	const paused = ctx.agent.pausedTurn?.(session) as { kind?: string; outcome?: string; message?: string } | undefined;
	if (paused?.kind === 'model' && paused?.outcome === 'unknown') {
		const choice = await ui.confirm({
			title: 'Retry uncertain model request?',
			message: 'The previous model request outcome is unknown. Retrying may send it twice.',
			detail: paused.message,
			modal: true,
			buttons: [
				{ id: 'retry', label: 'Retry request', kind: 'danger' },
				{ id: 'cancel', label: 'Cancel', kind: 'secondary' },
			],
		});
		return choice === 'retry';
	}
	return true;
}

export function registerDesktopSlashCommands(
	host: NodeHost,
	harness: Harness,
	ui: WebUiPrompt,
	actions: {
		exportSession: (sessionId: string) => Promise<void>;
		resumeSession: (sessionId: string) => Promise<void>;
	},
): void {
	const ctx = harness.ctx as unknown as Record<string, any>;
	const commands = ctx.commands;
	if (!commands?.register) {
		return;
	}

	const register = (name: string, description: string, handler: (args: string, api: any) => Promise<SlashResult> | SlashResult) => {
		try {
			commands.register({
				name,
				description,
				run: async (args: string, surface: { markdown(text: string): void; progress(text: string): void }) => {
					const out = await handler(args ?? '', { surface, session: ctx.sessions.active() });
					if (out.done) {
						return {
							done: true,
							...(out.createdSessionId ? { createdSessionId: out.createdSessionId } : {}),
							...(out.text ? { result: out.text } : {}),
						};
					}
					return {
						done: false,
						...(out.text !== undefined ? { text: out.text } : {}),
						...(out.trigger ? { trigger: out.trigger } : {}),
						...(out.policy ? { policy: out.policy } : {}),
					};
				},
			});
		} catch {
			// Skip if already registered by core.
		}
	};

	register('help', 'List commands', () => {
		const extraRows = commands.help?.();
		const extra = Array.isArray(extraRows) && extraRows.length ? '\n\n' + extraRows.join('\n') : '';
		return {
			done: true,
			text: HELP_TEXT + extra + '\n\nCustom commands live under `.comonad/commands/*.md`.',
		};
	});

	register('review', 'Review pending changes without editing', (args) => ({
		done: false,
		text: `Review pending changes in this repository without modifying any file. Start with \`git_diff\`, read relevant files, and report findings by severity with \`file:line\`.${args.trim() ? `\nFocus: ${args.trim()}` : ''}`,
		policy: { mode: 'ro', approval: 'whitelist_accept', network: false },
	}));

	const summarize = async (args: string, api: any): Promise<SlashResult> => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session) {
			return { done: true, text: 'No active session.' };
		}
		const rebuild = /(^|\s)--rebuild(\s|$)/.test(args);
		const notes = args.replace(/(^|\s)--rebuild(\s|$)/g, ' ').trim() || undefined;
		const summary = await ctx.agent.compact(session.id, notes, rebuild);
		return { done: true, text: summary || 'Conversation compacted.' };
	};
	register('summarize', 'Summarize the conversation', summarize);
	register('compress', 'Summarize the conversation', summarize);
	register('compact', 'Summarize the conversation', summarize);

	const newChat = (): SlashResult => {
		const created = ctx.sessions.create(ctx.agent.policyFor());
		ctx.sessions.setActive(created.id);
		return { done: true, text: 'Started a fresh session.', createdSessionId: created.id };
	};
	register('clear', 'Start a fresh session', newChat);
	register('new', 'Start a fresh session', newChat);

	register('fork', 'Fork this session', (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session) {
			return { done: true, text: 'No active session.' };
		}
		const forked = ctx.sessions.fork(session.id);
		ctx.sessions.setActive(forked.id);
		return { done: true, text: `Forked session into \`${forked.id}\`.`, createdSessionId: forked.id };
	});

	register('context', 'Show token budget breakdown', (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session) {
			return { done: true, text: 'No active session.' };
		}
		return { done: true, text: String(ctx.agent.contextReport?.(session.id) ?? 'No context report available.') };
	});

	register('status', 'Show mode, model, workspace and usage', (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		const config = ctx.settings.get(session) as Record<string, any>;
		const usage = session?.usage;
		const total = usage ? usage.inputTokens + usage.outputTokens : 0;
		const sandbox = host.sandboxKind();
		const local = ctx.model?.localStatus?.();
		const lines = [
			`**Model**: ${ctx.model.describe(config.model)}`,
			`**Mode**: ${config.mode} · **Approval**: ${config.approval} · **Danger**: ${config.dangerousCommands} · **Response**: ${config.approvalResponse} · **Network**: ${config.network ? 'on' : 'off'}`,
			`**Host**: desktop (local) · **Sandbox**: ${sandbox}${sandbox === 'none' ? ' *(warning: no OS sandbox)*' : ''}`,
			`**Workspace**: \`${host.directory}\` (${host.trusted() ? 'trusted' : 'untrusted read-only'})`,
			`**Tools visible**: ${ctx.tools?.layout?.()?.filter((t: any) => t.enabled).length ?? 0}`,
			`**Session usage**: ${usage?.requests ? `${formatTokens(total)} tokens · ${usage.requests} reqs` : 'none yet'}`,
		];
		if (local?.state) {
			lines.push(`**Local model host**: ${local.state}`);
		}
		if (session?.cursor) {
			lines.push('**Status**: turn suspended — use `/resume` to continue.');
		}
		return { done: true, text: lines.join('\n') };
	});

	register('clean', 'Clean old session scratch trees', async (args) => {
		const all = /(^|\s)--all(\s|$)/.test(args);
		const dryRun = /(^|\s)--dry-run(\s|$)/.test(args);
		const result = await ctx.scratch?.clean?.({ all, dryRun });
		return {
			done: true,
			text: result
				? `${dryRun ? 'Would remove' : 'Removed'} ${result.removed ?? 0} scratch tree(s) (skipped ${result.skipped ?? 0}).`
				: 'Scratch cleaner is unavailable.',
		};
	});

	register('cost', 'Show token usage', (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		const usage = session?.usage;
		const priced = isPriced(ctx.model?.modelInfo?.(session?.policy?.model ?? '')?.pricing);
		const today = ctx.usage?.today?.();
		const lines = [
			today ? `**Today**: ${formatTokens((today.inputTokens ?? 0) + (today.outputTokens ?? 0))} tokens · $${(today.cost ?? 0).toFixed(3)}` : '**Today**: —',
		];
		if (usage?.requests) {
			const cost = usage.cost > 0 ? `$${usage.cost.toFixed(3)}` : priced ? '$0.000' : '— (unpriced)';
			lines.push(`**Session**: ${usage.requests} requests · ${formatTokens(usage.inputTokens)} in / ${formatTokens(usage.outputTokens)} out · cost ${cost}`);
			if (usage.cachedTokens !== undefined && usage.inputTokens > 0) {
				const share = Math.min(100, Math.round((usage.cachedTokens / usage.inputTokens) * 100));
				lines.push(`**Cache**: ${formatTokens(usage.cachedTokens)} (${share}%)${usage.cacheWriteTokens ? ` · write ${formatTokens(usage.cacheWriteTokens)}` : ''}`);
			}
		} else {
			lines.push('**Session**: no requests yet.');
		}
		return { done: true, text: lines.join('\n') };
	});

	register('audit', 'Show recent decisions or reconstruct one call trace', (args) => {
		const id = args.trim();
		if (id) {
			const trace = ctx.decisions?.reconstruct?.(id);
			if (!trace) {
				return { done: true, text: `No decision trace found for \`${id}\`.` };
			}
			return { done: true, text: formatAuditTrace(trace) };
		}
		const recent = (ctx.decisions?.recent?.(20) ?? []) as any[];
		if (!recent.length) {
			return { done: true, text: 'No decisions recorded yet.' };
		}
		const rows = recent.map(r => `| \`${r.callId ?? r.id ?? ''}\` | ${r.tool ?? r.name ?? ''} | ${r.decision ?? r.terminal ?? ''} | ${r.reason ?? ''} |`);
		return {
			done: true,
			text: ['| Call ID | Tool | Decision | Reason |', '| --- | --- | --- | --- |', ...rows].join('\n'),
		};
	});

	register('skills', 'List or inspect skills', (args) => {
		const name = args.trim().split(/\s+/)[0];
		const skills = userSkills(ctx.catalog?.skills ?? []) as any[];
		if (!name) {
			const issues = (ctx.catalog?.skillIssues ?? []).length;
			if (!skills.length) {
				return { done: true, text: `No skills found.${issues ? ` (${issues} issue(s) — check Skills sidebar.)` : ''}` };
			}
			const rows = skills.map(s => `- \`$${s.id}\` (${s.source ?? 'comonad'} · ${s.scope ?? 'workspace'}) — ${s.description ?? ''}`);
			return { done: true, text: rows.join('\n') + (issues ? `\n\n_${issues} skill issue(s) found._` : '') };
		}
		const found = ctx.catalog?.find?.(name);
		if (!found || found.status === 'none') {
			return { done: true, text: `No skill found matching \`${name}\`.` };
		}
		if (found.status === 'ambiguous') {
			return { done: true, text: `Multiple skills match \`${name}\`: ${found.candidates.map((c: any) => `\`${c.id}\``).join(', ')}` };
		}
		const s = found.skill;
		return {
			done: true,
			text: `**${s.name}** (\`${s.id}\`)\n- Path: \`${s.path}\`\n- Scope: ${s.scope} · Source: ${s.source}\n- User-invocable: ${s.userInvocable === false ? 'no' : 'yes'}\n\n${s.description ?? ''}`,
		};
	});

	register('permissions', 'Show capabilities and permission rules', (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		const config = ctx.settings.get(session) as Record<string, any>;
		const perms = config.permissions ?? {};
		const fmt = (arr: unknown) => Array.isArray(arr) && arr.length ? arr.map(x => `\`${x}\``).join(', ') : '_(none)_';
		return {
			done: true,
			text: [
				`**Mode**: ${config.mode} · **Approval**: ${config.approval} · **Dangerous**: ${config.dangerousCommands} · **Response**: ${config.approvalResponse}`,
				`**Sandbox**: ${config.sandboxMode} (OS: ${host.sandboxKind()}) · **Network**: ${config.network ? 'on' : 'off'}`,
				`**Capabilities**: ${[...host.access.capabilities].join(', ')}`,
				`- **Deny**: ${fmt(perms.deny)}`,
				`- **Ask**: ${fmt(perms.ask)}`,
				`- **Allow**: ${fmt(perms.allow)}`,
			].join('\n'),
		};
	});

	register('model', 'Switch the active model', async (args) => {
		const scope = args.trim() === 'default' ? (host.trusted() ? 'workspace' : 'user') : 'session';
		const model = await pickModelDialog(host, harness, ui, scope);
		return {
			done: true,
			text: model ? `Switched ${scope} model to \`${model}\`.` : 'Model unchanged.',
		};
	});

	register('init', 'Create COMONAD.md', () => {
		const target = join(host.directory, 'COMONAD.md');
		if (existsSync(target)) {
			return { done: true, text: '`COMONAD.md` already exists in this workspace.' };
		}
		writeFileSync(target, '# COMONAD.md\n\n## Build & Test\n\n## Architecture & Conventions\n', 'utf8');
		return { done: true, text: 'Created `COMONAD.md` in the workspace root.' };
	});

	register('export', 'Export this session as Markdown', async (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session) {
			return { done: true, text: 'No active session.' };
		}
		await actions.exportSession(session.id);
		return { done: true, text: 'Exported session as Markdown.' };
	});

	register('resume', 'Resume a suspended turn', async (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session?.cursor) {
			return { done: true, text: 'No suspended turn in this session.' };
		}
		const ok = await confirmResumeIfUnknown(harness, ui, session.id);
		if (!ok) {
			return { done: true, text: 'Resume cancelled.' };
		}
		await actions.resumeSession(session.id);
		return { done: true, text: 'Resuming suspended turn…' };
	});

	register('continue', 'Continue generating', () => ({ done: false, text: '', trigger: 'continue' }));
	register('impersonate', 'Draft next user message', () => ({ done: false, text: '', trigger: 'impersonate' }));
	register('swipe', 'Generate an alternative reply', () => ({ done: false, text: '', trigger: 'swipe' }));
	register('regenerate', 'Regenerate the last reply', () => ({ done: false, text: '', trigger: 'regenerate' }));
	register('quiet', 'Ask a quiet side question', (args) => ({ done: false, text: args, trigger: 'quiet' }));

	register('persistent', 'Toggle persistent mode', (_args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session) {
			return { done: true, text: 'No active session.' };
		}
		const result = ctx.agent.togglePersistentMode(session.id);
		return {
			done: true,
			text: result.enabled
				? 'Persistent mode **enabled** (24h rolling time budget, refreshes every 12h). Use `/persistent` to turn it off.'
				: `Persistent mode **disabled**. Reasoning effort restored to \`${result.reasoningEffort}\`.`,
		};
	});

	register('goal', 'Enable persistent mode or manage the persisted goal', async (args, api) => {
		const session = api?.session ?? ctx.sessions.active();
		if (!session) {
			return { done: true, text: 'No active session.' };
		}
		const trimmed = args.trim();
		if (!trimmed) {
			const existing = ctx.goals?.get(session.id);
			if (existing) {
				return { done: true, text: formatGoalSummary(existing) };
			}
			const result = ctx.agent.togglePersistentMode(session.id, true);
			return {
				done: true,
				text: result.enabled
					? 'Persistent mode enabled. Send your task, or use `/goal <objective>` to create a persisted goal across turns. Use `/persistent` to turn persistent mode off.'
					: 'No goal is set. Use `/goal <objective>` to create one.',
			};
		}
		const lower = trimmed.toLowerCase();
		if (lower === 'status') {
			const existing = ctx.goals?.get(session.id);
			return { done: true, text: existing ? formatGoalSummary(existing) : 'No goal is set. Use `/goal <objective>` to create one.' };
		}
		if (lower === 'clear') {
			return { done: true, text: ctx.goals?.clear(session.id) ? 'Goal cleared.' : 'No goal is set.' };
		}
		if (lower === 'pause') {
			try {
				return { done: true, text: formatGoalSummary(ctx.goals.pause(session.id).goal) };
			} catch (error) {
				return { done: true, text: error instanceof Error ? error.message : String(error) };
			}
		}
		if (lower === 'resume') {
			try {
				return { done: true, text: formatGoalSummary(ctx.goals.resume(session.id).goal) };
			} catch (error) {
				return { done: true, text: error instanceof Error ? error.message : String(error) };
			}
		}
		if (lower === 'edit') {
			if (!ui.hasClient()) {
				return { done: true, text: 'No interactive client available to edit the goal. Use `/goal <objective>` instead.' };
			}
			const existing = ctx.goals?.get(session.id);
			const updated = await ui.input({
				title: existing ? 'Edit Goal Objective' : 'Create Goal Objective',
				prompt: 'Enter the objective for this session goal',
				value: existing?.objective ?? '',
			});
			if (!updated || !updated.trim()) {
				return { done: true, text: 'Goal unchanged.' };
			}
			try {
				return { done: true, text: formatGoalSummary(ctx.goals.set(session.id, { objective: updated }).goal) };
			} catch (error) {
				return { done: true, text: error instanceof Error ? error.message : String(error) };
			}
		}
		try {
			return { done: true, text: formatGoalSummary(ctx.goals.set(session.id, { objective: trimmed }).goal) };
		} catch (error) {
			return { done: true, text: error instanceof Error ? error.message : String(error) };
		}
	});
}
