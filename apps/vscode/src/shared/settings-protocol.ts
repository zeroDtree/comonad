// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Settings webview message vocabulary shared by the extension host and the guest script.
 */

export interface SettingsSessionTarget {
	/** Required for every Session write. The host verifies both against the active chat. */
	sessionId?: string;
	revision?: number;
}

type SettingsAction =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'listDirs'; path?: string }
	| { type: 'selectScope'; scope?: string }
	| ({ type: 'resetSession' } & SettingsSessionTarget)
	| ({ type: 'resetSetting'; key: string; scope: string } & SettingsSessionTarget)
	| { type: 'close' }
	| ({ type: 'saveAgent'; config?: Record<string, unknown>; scope?: string } & SettingsSessionTarget)
	| { type: 'cleanScratch' }
	| { type: 'saveSubagents'; subagents?: unknown; scope?: string }
	| { type: 'openLocalModels'; id?: string }
	| { type: 'reconnectLocal' }
	| { type: 'configureModel'; scope?: string }
	| { type: 'saveProvider'; entry?: unknown; baseJson?: string; scope?: string }
	| { type: 'setProviderKey'; id?: string; base?: string; scope?: string }
	| { type: 'deleteProvider'; id?: string; base?: string; scope?: string }
	| { type: 'saveProviders'; json?: string; baseJson?: string; scope?: string }
	| { type: 'saveRoutes'; routes?: unknown; scope?: string }
	| { type: 'probeProviders' }
	| { type: 'forgetKey'; id?: string; base?: string; scope?: string }
	| { type: 'disableProvider'; id?: string; base?: string; scope?: string }
	| { type: 'resetProvider'; id: string; scope: string; expected: unknown }
	| { type: 'setKeySource'; id?: string; base?: string; source?: string; scope?: string }
	| { type: 'editKeyEnv'; id?: string; base?: string; scope?: string }
	| { type: 'saveMcp'; json?: string; baseJson?: string; scope?: string }
	| { type: 'reloadMcp' }
	| { type: 'plugins'; action?: string; id?: string; disabled?: boolean }
	| { type: 'pluginTree'; id?: string }
	| { type: 'prompts'; scope?: string }
	| { type: 'inspectPrompts' }
	| { type: 'savePrompts'; prompts?: unknown; scope?: string }
	| { type: 'saveTools'; toolPrompts?: unknown; scope?: string }
	| { type: 'openConfig'; scope?: string };

export type SettingsGuestMessage = SettingsAction & { requestId?: string | number };

export type SettingsHostMessage = {
	type: string;
	requestId?: string | number;
	[key: string]: any;
};

export function isSettingsGuestMessage(value: unknown): value is SettingsGuestMessage {
	return Boolean(value) && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}
