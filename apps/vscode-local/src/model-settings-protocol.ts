// SPDX-License-Identifier: AGPL-3.0-only
/** The local webview receives key status only. Native prompts never cross this channel. */
import type { ProviderEntry } from '@comonad/model';

export interface LocalKeyStatus {
	stored: boolean;
	source: 'stored' | 'env' | 'none';
	envName?: string;
	preferred: 'keychain' | 'env';
}

/** Keep URL credentials, query values and fragments out of lists and confirmations. */
export function endpointLabel(base: string): string {
	try {
		const url = new URL(base);
		if (/^https?:$/.test(url.protocol) && !url.username && !url.password) {
			return url.origin + url.pathname + (url.search ? '?…' : '');
		}
	} catch {
		// A hand-edited file can contain an invalid address.
	}
	return '';
}

export interface ProviderRow {
	id: string;
	providerLabel: string;
	base: string;
	model: string;
	key?: LocalKeyStatus;
}

export interface ProviderPreset {
	id: string;
	label: string;
	base: string;
	wire: string;
	wires: string[];
	models: string[];
	keyEnv: string[];
}

export type Navigation =
	| { type: 'reload' | 'add' }
	| { type: 'select'; id: string; authentication?: boolean };

export type ModelSettingsGuestMessage =
	| { type: 'ready' }
	| ({ requestId: number } & (
		| Navigation
		| { type: 'save' | 'probe'; session: number; draft: unknown }
		| { type: 'delete' | 'setKey' | 'forgetKey'; session: number; id: string }
	));

export type ModelSettingsHostMessage =
	| { type: 'open'; id: string }
	| { type: 'state'; providers: ProviderRow[]; stale: boolean; loadFailed: boolean }
	| { type: 'draft'; requestId: number; session: number; entry: ProviderEntry | null; isNew: boolean;
		definitions: ProviderPreset[]; key?: LocalKeyStatus; authentication?: boolean }
	| { type: 'saved'; requestId: number; entry: ProviderEntry; key?: LocalKeyStatus }
	| { type: 'key'; requestId: number; key?: LocalKeyStatus; changed: boolean }
	| { type: 'probe'; requestId: number; models: string[]; failed: boolean }
	| { type: 'canceled'; requestId: number }
	| { type: 'error'; requestId: number; errors: string[] };

export function isModelSettingsGuestMessage(value: unknown): value is ModelSettingsGuestMessage {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const message = value as Record<string, unknown>;
	if (message.type === 'ready') {
		return true;
	}
	if (typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId) || message.requestId <= 0) {
		return false;
	}
	switch (message.type) {
		case 'reload':
		case 'add':
			return true;
		case 'select':
			return typeof message.id === 'string';
		case 'delete':
		case 'setKey':
		case 'forgetKey':
			return Number.isSafeInteger(message.session) && typeof message.id === 'string';
		case 'save':
		case 'probe':
			return Number.isSafeInteger(message.session) && !!message.draft && typeof message.draft === 'object';
		default:
			return false;
	}
}
