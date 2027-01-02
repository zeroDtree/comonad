// SPDX-License-Identifier: AGPL-3.0-only
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	type CommandSpec,
	DANGER_LABELS,
	formatGoalSummary,
	formatSkillSummary,
	formatUsage,
	isLoopbackBase,
	MODE_CAPS,
	MODE_LABELS,
	previewDescription,
	providersOf,
	SANDBOX_LABELS,
	sandboxStatus,
	userSkills,
	workspaceFirstScope,
} from '@comonad/harness/host';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { isPriced } from '@comonad/model';

const resuming = new WeakSet<object>();

/** Both the palette and /resume must bind a retry to exactly the pause being confirmed. */
export async function resumeActiveTurn(ctx: Context): Promise<string | undefined> {
	const session = ctx.sessions.active();
	if (!session) {
		return 'No active session.';
	}
	const { cursor, id } = session;
	const pause = ctx.agent.pausedTurn(session);
	if (!cursor || !pause) {
		return 'This chat has no suspended turn.';
	}
	if (ctx.agent.isRunning(id) || resuming.has(cursor)) {
		return 'This turn is already being resumed.';
	}
	resuming.add(cursor);
	try {
		if (pause.kind === 'model' && pause.outcome === 'unknown') {
			const title = session.title.length > 42 ? session.title.slice(0, 42) + '…' : session.title;
			const choice = await vscode.window.showWarningMessage(
				`Retry the request in “${title}”?`,
				{ modal: true, detail: 'The outcome is unknown. The model may have received the original request. Retrying could send it twice.' },
				'Retry request',
			);
			const current = ctx.sessions.active();
			if (current?.id !== id) {
				return;
			}
			const latest = ctx.agent.pausedTurn(current);
			if (current.cursor !== cursor || latest?.kind !== 'model' || latest.outcome !== 'unknown' || ctx.agent.isRunning(id)) {
				return 'The suspended turn changed. Review it before retrying.';
			}
			if (choice !== 'Retry request') {
				return 'Retry cancelled. The turn is still paused.';
			}
		}
		// Tool approvals keep their own gate in agent.resume. Never relay an old answer to a new chat.
		const result = await ctx.agent.resume(id);
		return ctx.sessions.active()?.id === id ? result.text : undefined;
	} finally {
		resuming.delete(cursor);
	}
}

/** Built-in slash commands, available from every chat surface. */

const HELP = [
	'**Comonad commands**',
	'',
	'| command | purpose |',
	'| --- | --- |',
	'| `/review [focus]` | review pending changes without editing |',
	'| `/summarize [notes] [--rebuild]` | summarize the model context; `--rebuild` rewrites it from the full chat (`/compress` and `/compact` are aliases) |',
	'| `/clear` `/new` | start a fresh session |',
	'| `/fork` | fork this session and keep exploring |',
	'| `/context` | token budget breakdown for this session |',
	'| `/status` | mode, model, workspace, sandbox, usage |',
	'| `/cost` | token usage for today and this session |',
	'| `/permissions` | show mode capabilities and permission rules |',
	'| `/audit [call_id]` | show a tool call\'s decision trace, or the recent terminals |',
	'| `/skills [name]` | browse the skills you can run, or show one; a message runs one as `$name <task>` |',
	'| `/model` | choose the next model for this chat |',
	'| `/model default` | change the default for chats that inherit it |',
	'| `/init` | create a COMONAD.md project instruction file |',
	'| `/export` | export this session as markdown |',
	'| `/resume` | resume a suspended turn |',
	'| `/persistent` | toggle persistent mode (rolling 24h long-running mode) |',
	'| `/goal [objective|edit|pause|resume|clear|status]` | enable persistent mode (bare) or manage the persisted goal |',
	'| `/continue` | continue the last message |',
	'| `/impersonate` | write your next message for you |',
	'| `/swipe` | generate another version of the last reply |',
	'| `/regenerate` | generate the last reply again |',
	'| `/quiet [text]` | generate a reply without adding it to the transcript |',
];

const HELP_TAIL = [
	'',
	'Custom commands come from `.comonad/commands/*.md`.',
	'',
	'Tip: open the dedicated panel with **Comonad: Open Chat** (⌘⌥C / Ctrl+Alt+C).',
];

export function slashCommands(ctx: Context): void {
	const register = (name: string, description: string, run: CommandSpec['run'], hint?: string): void => {
		ctx.commands.register({ name, description, hint, run });
	};

	register('help', 'List commands', (_args, surface) => {
		// Read now, not at registration: a plugin's rows arrive with the plugin, which may be later.
		surface.markdown([...HELP, ...ctx.commands.help(), ...HELP_TAIL].join('\n'));
		return { done: true };
	});

	register(
		'review',
		'Review pending changes without editing',
		(args) => {
			const focus = args.trim() ? `\n\nFocus: ${args}` : '';
			return {
				done: false,
				text: `Review the pending workspace changes. Start with the git_diff tool, read the relevant files, and report issues ordered by severity with file:line references. Do not modify anything.${focus}`,
				policy: { workMode: 'ro', approval: 'whitelist_accept', network: false },
			};
		},
		'[focus]',
	);

	const summarize: CommandSpec['run'] = async (args, surface) => {
		const session = ctx.sessions.active();
		if (!session) {
			surface.markdown('No active session yet.');
			return { done: true };
		}
		const rebuild = /(^|\s)--rebuild(\s|$)/.test(args);
		const notes = args.replaceAll('--rebuild', '').trim() || undefined;
		surface.progress(rebuild ? 'Rebuilding the summary from the full chat…' : 'Summarizing…');
		try {
			surface.markdown(await ctx.agent.compact(session.id, notes, rebuild));
		} catch (error) {
			surface.markdown(`Summarizing failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		return { done: true };
	};

	// `/summarize` is the name; the other two are what people reach for, and what other tools call it.
	register('summarize', 'Summarize the conversation to free up context', summarize, '[notes] [--rebuild]');
	register('compress', 'Summarize the conversation to free up context', summarize, '[notes] [--rebuild]');
	register('compact', 'Summarize the conversation to free up context', summarize, '[notes] [--rebuild]');

	const startFresh: CommandSpec['run'] = (_args, surface) => {
		const created = ctx.sessions.create(ctx.agent.policyFor());
		surface.markdown('Started a new session.');
		return { done: true, createdSessionId: created.id };
	};
	register('clear', 'Start a fresh session', startFresh);
	register('new', 'Start a fresh session', startFresh);

	register('fork', 'Fork this session', (_args, surface) => {
		const source = ctx.sessions.active();
		if (!source) {
			surface.markdown('No active session.');
			return { done: true };
		}
		const forked = ctx.sessions.fork(source.id);
		surface.markdown(`Forked into **${forked.title}** — the conversation continues in a new session.`);
		return { done: true, createdSessionId: forked.id };
	});

	register('context', 'Show the token budget breakdown', (_args, surface) => {
		const session = ctx.sessions.active();
		surface.markdown(session ? ctx.agent.contextReport(session.id) : 'No active session.');
		return { done: true };
	});

	register('status', 'Show mode, model, workspace and usage', async (_args, surface) => {
		surface.markdown(await statusText(ctx));
		return { done: true };
	});

	register('clean', 'Remove stale scratch trees', (args, surface) => {
		const dryRun = /(^|\s)--dry-run(\s|$)/.test(args);
		const all = /(^|\s)--all(\s|$)/.test(args);
		const result = ctx.scratch.clean({ all, dryRun });
		const trees = `${result.removed} scratch tree${result.removed === 1 ? '' : 's'}`;
		surface.markdown(
			`${dryRun ? 'Would remove' : 'Removed'} ${trees}${result.skipped ? ` (skipped ${result.skipped})` : ''}.`,
		);
		return { done: true };
	}, '[--all] [--dry-run]');

	register('cost', 'Show token usage', (_args, surface) => {
		const session = ctx.sessions.active();
		const lines = [`**Today:** ${formatUsage(ctx.usage.today())}`];
		if (session) {
			const usage = session.usage;
			// An unpriced model has no cost to name: "—", never a fake $0.000.
			const priced = isPriced(ctx.model.modelInfo(session.policy.model)?.pricing);
			const cost = usage.cost > 0 ? `$${usage.cost.toFixed(3)}` : priced ? '$0.000' : '—';
			const cache = usage.cachedTokens !== undefined ? ` · ${usage.cachedTokens} cached` : '';
			const written = usage.cacheWriteTokens ? ` · ${usage.cacheWriteTokens} cache-write` : '';
			const last =
				usage.last && usage.last.input > 0 && usage.last.cached !== undefined
					? ` · last ${Math.min(100, Math.round((usage.last.cached / usage.last.input) * 100))}%`
					: '';
			lines.push(
				`**This session:** ${usage.requests} requests · ${usage.inputTokens + usage.outputTokens} tokens (${usage.inputTokens} in / ${usage.outputTokens} out)${cache}${last}${written} · ${cost}`,
			);
			if (usage.summary?.requests) {
				const summary = usage.summary;
				const summaryCache =
					summary.cached !== undefined && summary.input > 0
						? ` · ${Math.min(100, Math.round((summary.cached / summary.input) * 100))}% cached`
						: '';
				lines.push(
					`**Summaries:** ${summary.requests} requests · ${summary.input + summary.output} tokens (${summary.input} in / ${summary.output} out)${summaryCache}${summary.cost ? ` · ${summary.cost.toFixed(3)}` : ''}`,
				);
			}
		}
		surface.markdown(lines.join('\n\n'));
		return { done: true };
	});

	register(
		'audit',
		'Show the decision trace for a tool call',
		(args, surface) => {
			surface.markdown(auditText(ctx, args.trim()));
			return { done: true };
		},
		'[call_id]',
	);

	register(
		'skills',
		'Browse the skills you can run',
		(args, surface) => {
			const trimmed = args.trim();
			if (!trimmed) {
				surface.markdown(skillListText(ctx));
				return { done: true };
			}
			// The first word names the skill; this command only ever browses — a turn starts when
			// the user mentions `$name <task>` in their message.
			const ref = trimmed.split(/\s/)[0] ?? trimmed;
			const resolution = ctx.catalog.find(ref);
			const skill = resolution.skill;
			if (!skill) {
				if (resolution.candidates.length === 0) {
					surface.markdown(`No skill matches \`${ref}\`. Run \`/skills\` to list the skills you can use.`);
					return { done: true };
				}
				// A bare name in several sources is never guessed: the ids name each one.
				const ids = resolution.candidates.map((candidate) => `\`${candidate.id}\``).join(', ');
				surface.markdown(`Several skills match \`${ref}\`: ${ids}. Show one by its full id.`);
				return { done: true };
			}
			// Metadata only: the body is not sent anywhere, and no turn starts.
			surface.markdown(
				[
					formatSkillSummary(skill),
					'',
					`SKILL.md: \`${skill.path}\``,
					'',
					skill.userInvocable
						? `Run it by mentioning \`$${skill.id} <task>\`.`
						: 'It is not user-invocable (`user-invocable: false`); the model loads it when a task needs it.',
				].join('\n'),
			);
			return { done: true };
		},
		'[name]',
	);

	register('permissions', 'Show capabilities and permission rules', (_args, surface) => {
		const session = ctx.sessions.active();
		const config = ctx.settings.get(session);
		const policy = ctx.agent.policyFor(session);
		surface.markdown(
			[
				session ? '**This chat · next turn**' : '**New chat defaults**',
				`**Mode:** ${MODE_LABELS[policy.workMode] ?? policy.workMode}`,
				`Capabilities: ${(policy.capabilities ?? [...MODE_CAPS[policy.workMode]]).join(', ') || 'none'}`,
				`**Tool approval:** ${policy.approval} — ${APPROVAL_LABELS[policy.approval]}`,
				`**Dangerous commands:** ${policy.dangerousCommands} — ${DANGER_LABELS[policy.dangerousCommands]}`,
				`**Approval response:** ${policy.approvalResponse} — ${APPROVAL_RESPONSE_LABELS[policy.approvalResponse]}`,
				`**Network access:** ${policy.network ? 'on' : 'off'}`,
				`**Sandbox mode:** ${SANDBOX_LABELS[policy.sandboxMode]} (\`${policy.sandboxMode}\`)`,
				'',
				'Effective permission rules',
				`- allow: ${config.permissions.allow.join(', ') || '(none)'}`,
				`- ask: ${config.permissions.ask.join(', ') || '(none)'}`,
				`- deny: ${config.permissions.deny.join(', ') || '(none)'}`,
			].join('\n'),
		);
		return { done: true };
	});

	register('model', 'Choose the next model for this chat', async (args, surface) => {
		const sessionId = ctx.sessions.active()?.id ?? null;
		const defaults = args.trim().toLowerCase() === 'default';
		const scope = defaults ? workspaceFirstScope(ctx.settings.workspace(), ctx.settings.trusted()) : 'session';
		const changed = await vscode.commands.executeCommand<boolean>('comonad.pickModel', scope, sessionId);
		const active = ctx.sessions.active();
		if ((active?.id ?? null) !== sessionId && (sessionId !== null || !changed || defaults)) {
			return { done: true };
		}
		const selected = ctx.settings.get(active).model;
		const lines = [`This chat · Next turn · **${ctx.model.describe(selected)}**`];
		const inherited = ctx.settings.get().model;
		if (defaults || inherited !== selected) {
			lines.push(`Default · **${ctx.model.describe(inherited)}**`);
		}
		if (!changed) {
			lines.unshift('Model selection unchanged.');
		}
		surface.markdown(lines.join('\n\n'));
		return { done: true };
	}, '[default]');

	register('init', 'Create a COMONAD.md project file', async (_args, surface) => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (!folder) {
			surface.markdown('Open a folder first.');
			return { done: true };
		}
		const target = vscode.Uri.joinPath(folder.uri, 'COMONAD.md');
		try {
			await vscode.workspace.fs.stat(target);
			surface.markdown('`COMONAD.md` already exists.');
		} catch {
			const template = ['# Project instructions', '', '- Build: ', '- Test: ', '- Conventions: ', ''].join('\n');
			await vscode.workspace.fs.writeFile(target, Buffer.from(template, 'utf8'));
			surface.markdown('Created `COMONAD.md`. Fill in build, test and convention notes.');
		}
		return { done: true };
	});

	register('export', 'Export this session as markdown', async () => {
		await vscode.commands.executeCommand('comonad.exportSession');
		return { done: true };
	});

	register('resume', 'Resume a suspended turn', async () => ({
		done: true, result: await resumeActiveTurn(ctx),
	}));

	// The generation types the composer offers. Each one is a real generation: the type decides how
	// the text is written down.
	register('continue', 'Continue the last message instead of answering a new one', () => ({ done: false, text: '', trigger: 'continue' }));
	register('impersonate', 'Write your next message for you', () => ({ done: false, text: '', trigger: 'impersonate' }));
	register('swipe', 'Generate another version of the last reply', () => ({ done: false, text: '', trigger: 'swipe' }));
	register('regenerate', 'Generate the last reply again', () => ({ done: false, text: '', trigger: 'regenerate' }));
	register('quiet', 'Generate a reply without adding it to the transcript', (args) => ({ done: false, text: args, trigger: 'quiet' }), '[text]');

	register('persistent', 'Toggle persistent mode for long-running tasks', (_args, surface) => {
		const session = ctx.sessions.active();
		if (!session) {
			surface.markdown('No active session yet.');
			return { done: true };
		}
		const result = ctx.agent.togglePersistentMode(session.id);
		surface.markdown(
			result.enabled
				? 'Persistent mode **enabled** (24h rolling time budget, refreshes every 12h). Use `/persistent` to turn it off.'
				: `Persistent mode **disabled**. Reasoning effort restored to \`${result.reasoningEffort}\`.`,
		);
		return { done: true };
	});

	register(
		'goal',
		'Enable persistent mode or manage the persisted thread goal',
		async (args, surface) => {
			const session = ctx.sessions.active();
			if (!session) {
				surface.markdown('No active session yet.');
				return { done: true };
			}
			const trimmed = args.trim();
			if (!trimmed) {
				const existing = ctx.goals.get(session.id);
				if (existing) {
					surface.markdown(formatGoalSummary(existing));
					return { done: true };
				}
				// Mirror Codex: bare `/goal` can enable persistent mode, while `/persistent` turns it off.
				const result = ctx.agent.togglePersistentMode(session.id, true);
				surface.markdown(
					result.enabled
						? 'Persistent mode enabled. Send your task, or use `/goal <objective>` to create a persisted goal across turns. Use `/persistent` to turn persistent mode off.'
						: 'No goal is set. Use `/goal <objective>` to create one.',
				);
				return { done: true };
			}
			const lower = trimmed.toLowerCase();
			if (lower === 'status') {
				const existing = ctx.goals.get(session.id);
				surface.markdown(existing ? formatGoalSummary(existing) : 'No goal is set. Use `/goal <objective>` to create one.');
				return { done: true };
			}
			if (lower === 'clear') {
				const cleared = ctx.goals.clear(session.id);
				surface.markdown(cleared ? 'Goal cleared.' : 'No goal is set.');
				return { done: true };
			}
			if (lower === 'pause') {
				try {
					const out = ctx.goals.pause(session.id);
					surface.markdown(formatGoalSummary(out.goal));
				} catch (error) {
					surface.markdown(error instanceof Error ? error.message : String(error));
				}
				return { done: true };
			}
			if (lower === 'resume') {
				try {
					const out = ctx.goals.resume(session.id);
					surface.markdown(formatGoalSummary(out.goal));
				} catch (error) {
					surface.markdown(error instanceof Error ? error.message : String(error));
				}
				return { done: true };
			}
			if (lower === 'edit') {
				const existing = ctx.goals.get(session.id);
				const updated = await vscode.window.showInputBox({
					title: existing ? 'Edit Goal Objective' : 'Create Goal Objective',
					value: existing?.objective ?? '',
					prompt: 'Enter the objective for this session goal',
				});
				if (updated === undefined) {
					return { done: true };
				}
				try {
					const out = ctx.goals.set(session.id, { objective: updated });
					surface.markdown(formatGoalSummary(out.goal));
				} catch (error) {
					surface.markdown(error instanceof Error ? error.message : String(error));
				}
				return { done: true };
			}
			try {
				const out = ctx.goals.set(session.id, { objective: trimmed });
				surface.markdown(formatGoalSummary(out.goal));
			} catch (error) {
				surface.markdown(error instanceof Error ? error.message : String(error));
			}
			return { done: true };
		},
		'[objective|edit|pause|resume|clear|status]',
	);

}
slashCommands.inject = ['commands', 'agent', 'settings', 'sessions', 'model', 'usage', 'host', 'tools', 'decisions', 'catalog', 'scratch', 'goals'];

/** `/skills` with no name: what the user may run, and the SKILL.md files that would not load. */
function skillListText(ctx: Context): string {
	const skills = userSkills(ctx.catalog.skills);
	const issues = ctx.catalog.skillIssues.length;
	const lines = skills.length
		? [
				`**Skills you can run** (${skills.length}):`,
				'',
				...skills.map(
					(skill) =>
						`- \`${skill.id}\` (${skill.source} · ${skill.scope}) — ${previewDescription(skill.description)}  Run it by mentioning \`$${skill.id} <task>\`.`,
				),
			]
		: ['No user-invocable skills found. Add `<workspace>/.comonad/skills/<name>/SKILL.md`.'];
	lines.push('', `Skill issues: ${issues}`);
	return lines.join('\n');
}

/** `/audit`: recent terminal events, or one call's path from its terminal back to the root. */
export function auditText(ctx: Context, callId: string): string {
	const cell = (value: unknown): string => String(value ?? '').replaceAll('|', '\\|').replace(/\s+/g, ' ').trim() || '—';
	const time = (at: number): string => new Date(at).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
	if (!callId) {
		const events = ctx.decisions.recent(20);
		if (!events.length) {
			return 'No decision traces recorded yet.';
		}
		return [
			'**Recent decision terminals**',
			'',
			'| time | event | tool | call id | reason |',
			'| --- | --- | --- | --- | --- |',
			...events.map((event) => `| ${time(event.timestamp)} | ${cell(event.event)} | ${cell(event.tool_name)} | \`${cell(event.call_id)}\` | ${cell(event.reason)} |`),
			'',
			'Use `/audit <call_id>` to reconstruct one path.',
		].join('\n');
	}
	const view = ctx.decisions.reconstruct(callId);
	if (!view) {
		return `No decision trace for \`${callId}\`.`;
	}
	const terminal = view.terminal
		? `**Terminal:** \`${view.terminal.event}\` at ${time(view.terminal.timestamp)}${view.terminal.reason ? ` — ${cell(view.terminal.reason)}` : ''}`
		: '**Terminal:** none (suspended or incomplete)';
	const context = view.context ?? {};
	const lines = [
		`**Decision trace** \`${view.callId}\`${context.toolName ? ` — ${cell(context.toolName)}` : ''}`,
		terminal,
		...(context.providerCallId ? [`**Provider call:** \`${cell(context.providerCallId)}\` · session \`${cell(context.sessionId)}\` · turn ${context.turn ?? '—'}`] : []),
		...(view.nodes[0]?.policy_revision ? [`**Policy revision:** \`${view.nodes[0].policy_revision}\``] : []),
		'',
		'| # | layer | decision | matched rule | reason |',
		'| --- | --- | --- | --- | --- |',
		...view.nodes.map(
			(node, index) =>
				`| ${index + 1} | ${cell(node.layer)} | ${cell(node.decision)} | ${cell(node.matched_rule)} | ${cell(node.reason)} |`,
		),
	];
	if (view.policy) {
		const policy = view.policy;
		lines.push(
			'',
			`**Policy:** mode \`${policy.workMode}\` · tool approval \`${policy.approval}\` · dangerous commands \`${policy.dangerousCommands}\` · response \`${policy.approvalResponse}\` · network \`${policy.network ? 'on' : 'off'}\` · sandbox \`${policy.sandboxMode}\``,
			`**Capabilities:** ${(policy.capabilities ?? []).join(', ') || 'none'}`,
			...(policy.tools ? [`**Tools:** ${policy.tools.join(', ') || '(none)'}`] : []),
			`**Rules:** deny ${policy.rules.deny.length} · ask ${policy.rules.ask.length} · allow ${policy.rules.allow.length} · denied reads ${policy.denyReadPaths.length}`,
		);
		if (policy.rules.deny.length || policy.rules.ask.length || policy.rules.allow.length) {
			lines.push(
				'```text',
				...policy.rules.deny.map((rule) => `deny  ${rule}`),
				...policy.rules.ask.map((rule) => `ask   ${rule}`),
				...policy.rules.allow.map((rule) => `allow ${rule}`),
				'```',
			);
		}
	}
	return lines.join('\n');
}

function bridgeLabel(ctx: Context): string {
	const status = ctx.model.localStatus();
	if (status.state === 'ready') {
		const parts = ['local + remote'];
		if (status.localVersion) {
			parts.push(`local ${status.localVersion}`);
		}
		if (status.stale) {
			parts.push('catalog stale');
		}
		if (status.error) {
			parts.push(status.error);
		}
		return parts.join(' · ');
	}
	if (status.state === 'missing') {
		return 'remote only — Comonad Local is not installed';
	}
	return `remote only${status.error ? ` — ${status.error}` : ''}`;
}

async function statusText(ctx: Context): Promise<string> {
	const session = ctx.sessions.active();
	const config = ctx.settings.get(session);
	const policy = ctx.agent.policyFor(session);
	const visible = ctx.tools.visible(policy);
	const remote = ctx.host.remoteName();
	const sandbox = ctx.host.sandboxKind();
	const inherited = ctx.settings.get().model;
	const lines = [
		session ? '**Comonad status · this chat · next turn**' : '**Comonad status · new chat defaults**',
		'',
		`- Model: ${ctx.model.describe(policy.model)}`,
		...(policy.model !== inherited ? [`- Default model: ${ctx.model.describe(inherited)}`] : []),
		`- Mode: ${policy.workMode} · tool approval: ${policy.approval} · dangerous commands: ${policy.dangerousCommands} · approval response: ${policy.approvalResponse} · network: ${policy.network ? 'on' : 'off'}`,
		`- Workspace host: ${remote ? `remote (${remote})` : 'local'} · ${sandboxStatus(policy.sandboxMode, sandbox)}`,
		`- Local model host: ${bridgeLabel(ctx)}`,
		`- Workspace: ${policy.workingDirectory || '(none)'}`,
		`- Tools available next turn: ${visible.length}`,
		`- Today: ${formatUsage(ctx.usage.today())}`,
	];
	if (sandbox === 'none') {
		lines.push(
			policy.network
				? '- No OS sandbox: only No sandbox can be used; writable shell commands run unconfined.'
				: '- No OS sandbox: only No sandbox can be used; shell commands are refused until network access is on.',
		);
	}
	const loopback = remote
		? providersOf(config)
				.filter((instance) => isLoopbackBase(instance.base))
				.map((instance) => instance.id)
		: [];
	if (loopback.length) {
		lines.push(`- Loopback endpoint(s) ${loopback.join(', ')} resolve on the remote machine, not yours.`);
	}
	if (session) {
		lines.push(`- Session: ${session.title} (${session.id.slice(0, 8)}…) · ${session.turnIndex} turns · ${session.transcript.length} messages`);
		const pause = !ctx.agent.isRunning(session.id) && ctx.agent.pausedTurn(session);
		if (pause && pause.kind === 'model') {
			lines.push(pause.outcome === 'unknown'
				? '- The model may have received the request. `/resume` asks before retrying.'
				: '- The model request was not sent. Run `/resume` to retry.');
		} else if (pause) {
			lines.push('- A tool call is awaiting approval. Run `/resume` to review it.');
		}
	}
	return lines.join('\n');
}
