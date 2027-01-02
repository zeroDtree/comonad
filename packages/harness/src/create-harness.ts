// SPDX-License-Identifier: AGPL-3.0-only
import { Context, type Plugin } from 'cordis';
import { harnessCompat } from './compat/dsh';
import { agentPlugin } from './services/agent';
import { approvalPlugin } from './services/approval';
import { brokerPlugin } from './services/broker';
import { attachmentsPlugin } from './services/attachments';
import { auditPlugin } from './services/audit';
import { catalogPlugin } from './services/catalog';
import { commandsPlugin } from './services/commands';
import { dangerReviewPlugin } from './services/danger-review';
import { decisionsPlugin } from './services/decisions';
import { graphPlugin } from './services/graph';
import { goalsPlugin } from './services/goals';
import { hooksPlugin } from './services/hooks';
import { modelPlugin } from './services/model';
import { createModelBridgePlugin, type ModelBridgeOptions } from './services/model-bridge-client';
import { logPlugin } from './services/log';
import { mailboxPlugin } from './services/mailbox';
import { mcpPlugin } from './services/mcp';
import { orchestratorPlugin } from './services/orchestrator';
import { runsPlugin } from './services/runs';
import { pluginHost, type PluginRow } from './services/plugins';
import { inWorkspace, sessionsPlugin, type Session } from './services/sessions';
import { settingsPlugin } from './services/settings';
import { scratchPlugin } from './services/scratch';
import { tasksPlugin } from './services/tasks';
import { referencesPlugin } from './services/references';
import { tokenizersPlugin } from './services/tokenizers';
import { toolsPlugin } from './services/tools';
import { usagePlugin } from './services/usage';
import { fsTools } from './tools/fs';
import { goalTools } from './tools/goal';
import { mathTools } from './tools/math';
import { messageTools } from './tools/message';
import { askTools, memoryTools, skillTools } from './tools/misc';
import { orchestrateTools } from './tools/orchestrate';
import { planTools } from './tools/plan';
import { shellTools } from './tools/shell';
import { todoTools } from './tools/todo';
import { webTools } from './tools/web';

import type { Host } from './contracts/host';
import type { HostTransport } from './contracts/host-transport';
import { Checkpoints } from './services/checkpoints';
import { workspaceTools } from './tools/workspace';

/** Every plugin a row can name, by the id the row uses. */
export const CORE_PLUGINS: Record<string, Plugin> = {
	// Compatibility with DeepSeek Harness plugins, deliberately first in the list: it redirects the
	// imports every row below may make, so it has to have run before any of them are loaded.
	harness: harnessCompat,
	audit: auditPlugin,
	decisions: decisionsPlugin,
	sessions: sessionsPlugin,
	attachments: attachmentsPlugin,
	references: referencesPlugin,
	checkpoints: Checkpoints,
	usage: usagePlugin,
	broker: brokerPlugin,
	tasks: tasksPlugin,
	scratch: scratchPlugin,
	tools: toolsPlugin,
	catalog: catalogPlugin,
	tokenizers: tokenizersPlugin,
	model: modelPlugin,
	hooks: hooksPlugin,
	mcp: mcpPlugin,
	approval: approvalPlugin,
	dangerReview: dangerReviewPlugin,
	commands: commandsPlugin,
	graph: graphPlugin,
	mailbox: mailboxPlugin,
	orchestrator: orchestratorPlugin,
	goals: goalsPlugin,
	agent: agentPlugin,
	runs: runsPlugin,
	'tools-fs': fsTools,
	'tools-goal': goalTools,
	'tools-shell': shellTools,
	'tools-plan': planTools,
	'tools-todo': todoTools,
	'tools-web': webTools,
	'tools-vscode': workspaceTools,
	'tools-math': mathTools,
	'tools-ask': askTools,
	'tools-orchestrate': orchestrateTools,
	'tools-message': messageTools,
	'tools-skill': skillTools,
	'tools-memory': memoryTools,
	localModelClient: createModelBridgePlugin(),
};

export const CORE_ROWS: PluginRow[] = [
	// Compatibility, before anything that could import a harness package.
	{ id: 'harness', group: 'compatibility' },

	// Kernel services.
	{ id: 'audit', group: 'kernel' },
	{ id: 'decisions', group: 'kernel' },
	{ id: 'sessions', group: 'kernel' },
	// Image bytes live outside the session JSON; the store is what both the read tool and the composer
	// hand their pictures to.
	{ id: 'attachments', group: 'kernel' },
	// Explicit `@` references: guards, type recognition and budgets. The VS Code text/symbol half is
	// a UI row below, so the kernel itself stays headless.
	{ id: 'references', group: 'kernel' },
	// The change journal: on by default, because an irreversible write is a worse default than a
	// shadow repository. The editor host can also contribute a review surface to this row.
	{ id: 'checkpoints', group: 'kernel' },
	{ id: 'usage', group: 'kernel' },
	// The capability broker: the only process that may apply a new OS sandbox for a nested shell.
	{ id: 'broker', group: 'kernel' },
	{ id: 'tasks', group: 'kernel' },
	// The session scratch trees and their sweep.
	{ id: 'scratch', group: 'kernel' },
	{ id: 'tools', group: 'kernel' },
	{ id: 'catalog', group: 'kernel' },
	{ id: 'tokenizers', group: 'kernel' },
	{ id: 'localModelClient', group: 'kernel' },
	{ id: 'model', group: 'kernel' },
	{ id: 'hooks', group: 'kernel' },
	{ id: 'mcp', group: 'kernel' },
	{ id: 'approval', group: 'kernel' },
	{ id: 'dangerReview', group: 'kernel' },
	{ id: 'commands', group: 'kernel' },
	// The graph engine: the agent's loop is compiled by this plugin from the editable Mermaid source.
	{ id: 'graph', group: 'kernel' },
	// The Orchestrator: the persistent task graph and the shared coordination mailbox. Mounted before
	// the agent because the agent reads the graph when it builds a turn and closes over the service.
	{ id: 'mailbox', group: 'kernel' },
	{ id: 'orchestrator', group: 'kernel' },
	// Persisted thread goals and automatic continuation. Mounted before the agent so prompt building
	// and turn lifecycle hooks see the service without a circular dependency.
	{ id: 'goals', group: 'kernel' },
	{ id: 'agent', group: 'kernel' },
	// The durable run engine sits between the agent and the orchestration tools: it is the only
	// subagent spawner, and the tools call it rather than awaiting a batch themselves.
	{ id: 'runs', group: 'kernel' },

	// Tool providers.
	{ id: 'tools-fs', group: 'tools' },
	{ id: 'tools-goal', group: 'tools' },
	{ id: 'tools-shell', group: 'tools' },
	{ id: 'tools-plan', group: 'tools' },
	{ id: 'tools-todo', group: 'tools' },
	{ id: 'tools-web', group: 'tools' },
	{ id: 'tools-vscode', group: 'tools' },
	{ id: 'tools-math', group: 'tools' },
	{ id: 'tools-ask', group: 'tools' },
	{ id: 'tools-orchestrate', group: 'tools' },
	{ id: 'tools-message', group: 'tools' },
	{ id: 'tools-skill', group: 'tools' },
	{ id: 'tools-memory', group: 'tools' },
];

export type { PluginRow };

export interface HarnessOptions {
	host: Host | ((ctx: Context) => Host);
	/** An absent bridge still permits all runtime providers. */
	modelTransport?: HostTransport;
	modelBridge?: ModelBridgeOptions;
	/** Host overrides, keyed by the same ID as the built-in row. */
	plugins?: Record<string, Plugin>;
	rows?: PluginRow[];
	/** An embedded client may register just the supplied rows, without reading or writing plugin files. */
	pluginFiles?: boolean;
}

export interface Harness {
	readonly ctx: Context;
	createSession(id?: string): Session;
	openSession(id: string, options?: { recover?: boolean }): Promise<Session>;
	runTurn: Context['agent']['runTurn'];
	resume: Context['agent']['resume'];
	stop: Context['agent']['stop'];
	fork: Context['sessions']['fork'];
	promptPreview: Context['agent']['promptPreview'];
	contextReport: Context['agent']['contextReport'];
	dispose(): Promise<void>;
}

/** Own one application tree, including services created by plugins. */
export async function createHarness(options: HarnessOptions): Promise<Harness> {
	const ctx = new Context();
	const rows = options.rows ?? CORE_ROWS;
	const plugins = { ...CORE_PLUGINS, ...options.plugins };
	if (options.modelTransport || options.modelBridge) {
		plugins.localModelClient = createModelBridgePlugin(options.modelTransport, options.modelBridge);
	}
	function bindHost(child: Context): void {
		const host = typeof options.host === 'function' ? options.host(child) : options.host;
		child.provide('host', host);
	}
	bindHost.inject = ['log'];
	const root = ctx.plugin(async function application(child: Context) {
		await child.plugin(logPlugin);
		await child.plugin(bindHost);
		await child.plugin(settingsPlugin);
		if (options.pluginFiles !== false) {
			await child.plugin(pluginHost, { rows, plugins });
			return;
		}
		// Register before awaiting so that services can inject later rows.
		const active = rows.filter((row) => !row.disabled);
		await Promise.all(active.map((row) => child.plugin(plugins[row.name ?? row.id], row.config)));
	});
	let closing: Promise<void> | undefined;
	const dispose = () => closing ??= (async () => {
		try {
			await ctx.get('agent')?.stopAll();
		} finally {
			await root.dispose();
		}
	})();
	try {
		await root;
		if (!ctx.get('host') || !ctx.get('settings')) {
			throw new Error('Harness initialization failed while binding host services');
		}
		await Promise.all([ctx.get('catalog')?.ready, ctx.get('mcp')?.reload()]);
		return {
			ctx,
			createSession: id => ctx.sessions.create(ctx.agent.policyFor(), id),
			async openSession(id, { recover = false } = {}) {
				const session = ctx.sessions.require(id);
				if (session.parentId || session.subagent || !inWorkspace(session, ctx.host.workspace())) {
					throw new Error(`Session ${id} is not a root in this workspace`);
				}
				if (recover) {
					await ctx.runs.recover(id);
					ctx.get('goals')?.recover(id);
				}
				return ctx.sessions.claim(id);
			},
			runTurn: input => ctx.agent.runTurn(input),
			resume: (id, options) => ctx.agent.resume(id, options),
			stop: id => ctx.agent.stop(id),
			fork: id => ctx.sessions.fork(id),
			promptPreview: id => ctx.agent.promptPreview(id),
			contextReport: id => ctx.agent.contextReport(id),
			dispose,
		};
	} catch (error) {
		await dispose();
		throw error;
	}
}
