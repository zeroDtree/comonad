// SPDX-License-Identifier: AGPL-3.0-only
import type { Plugin } from 'cordis';
import type { ExtensionContext } from 'vscode';
import { CORE_PLUGINS, CORE_ROWS, createHarness, type PluginRow } from './create-harness';
import { createVSCodeHost } from './host';
import { vscodeTransport } from './platform/vscode-transport';
import { reactions } from './plugins/reactions';
import { localCatalog } from './plugins/local-catalog';
import { vscodeTools } from './tools/vscode';
import { chatPanel } from './ui/chat-panel';
import { checkpointsPlugin } from './ui/checkpoints';
import { gitView } from './ui/git-view';
import { referenceProviders } from './ui/reference-providers';
import { inline } from './ui/inline';
import { palette } from './ui/palette';
import { participant } from './ui/participant';
import { sessionsView } from './ui/sessions-view';
import { settingsPanel } from './ui/settings-panel';
import { skillsView } from './ui/skills-view';
import { slashCommands } from './ui/slash';
import { controls } from './ui/status';
import { tasksView } from './ui/tasks-view';

export const PLUGINS: Record<string, Plugin> = {
	...CORE_PLUGINS,
	checkpoints: checkpointsPlugin,
	'tools-vscode': vscodeTools,
	localCatalog,
	'ui-slash': slashCommands,
	'ui-palette': palette,
	'ui-controls': controls,
	'ui-sessions': sessionsView,
	'ui-tasks': tasksView,
	'ui-skills': skillsView,
	'ui-git': gitView,
	'ui-settings': settingsPanel,
	'ui-inline': inline,
	'ui-reference-providers': referenceProviders,
	'ui-chat': chatPanel,
	'ui-participant': participant,
	reactions,
};

export const ROWS: PluginRow[] = [
	...CORE_ROWS,
	{ id: 'localCatalog', group: 'kernel' },
	// Command surfaces and UI.
	{ id: 'ui-slash', group: 'ui' },
	{ id: 'ui-palette', group: 'ui' },
	{ id: 'ui-controls', group: 'ui' },
	{ id: 'ui-sessions', group: 'ui' },
	{ id: 'ui-tasks', group: 'ui' },
	// Read-only: every skill found, by layer and by source, and the SKILL.md files that would not load.
	{ id: 'ui-skills', group: 'ui' },
	// The real repository's changes: staged, unstaged, untracked and merge.
	{ id: 'ui-git', group: 'ui' },
	{ id: 'ui-settings', group: 'ui' },
	{ id: 'ui-inline', group: 'ui' },
	{ id: 'ui-reference-providers', group: 'ui' },
	{ id: 'ui-chat', group: 'ui' },
	{ id: 'ui-participant', group: 'ui' },

	// Environment reactions (watchers). Each service reads its own library when it is constructed.
	{ id: 'reactions', group: 'environment' },
];

export function createApp(extension: ExtensionContext) {
	return createHarness({
		host: (ctx) => createVSCodeHost(ctx, extension),
		modelTransport: vscodeTransport,
		rows: ROWS,
		plugins: PLUGINS,
	});
}
