// SPDX-License-Identifier: AGPL-3.0-only
import { chmodSync } from 'node:fs';
import { isInside, sanitizeProviderLayer, writeSettings } from '@comonad/harness/host';
import { providerSecretKey } from '@comonad/model';
import type { NodeHost } from '../host/node';

export class UsageError extends Error {}

export async function inputText(limit = 1024 * 1024): Promise<string> {
	if (process.stdin.isTTY) {
		throw new UsageError('Pipe input on stdin.');
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > limit) {
			throw new UsageError('Input exceeds the size limit.');
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8').trim();
}

export async function configure(host: NodeHost, args: string[], model?: string, keyEnv?: string): Promise<unknown> {
	const [command, id, base] = args;
	if (!command || command === 'show') {
		return {
			settings: host.settingsPath('user'), state: host.storage.root, workspace: host.workspace(),
			trusted: host.trusted(), model: host.config().model ?? 'auto',
			providers: host.entries().map(entry => entry.id),
		};
	}
	if (command === 'trust' || command === 'untrust') {
		if (args.length !== 1) {
			throw new UsageError('Choose the workspace using --cwd.');
		}
		host.files.trust(host.workspace(), command === 'trust');
		return { workspace: host.workspace(), trusted: command === 'trust' };
	}
	if (!id) {
		throw new UsageError('Expected a provider or model ID.');
	}
	if (command === 'set-key' || command === 'delete-key') {
		if (args.length !== 2) {
			throw new UsageError('Pass only the provider ID. API keys are read from stdin.');
		}
		if (isInside(host.workspace(), host.library) && host.workspace() !== host.home()) {
			throw new UsageError('Choose a user home outside the workspace for private credentials.');
		}
		const entry = host.entries(true).find(p => p.id === id);
		if (!entry) {
			throw new UsageError('Only user providers can store credentials.');
		}
		host.files.setSecret(providerSecretKey(entry.base), command === 'set-key' ? await inputText(65536) : undefined);
		return { provider: id, stored: command === 'set-key' };
	}
	const settings = host.settingsPath('user');
	const user = { ...host.layers().user };
	if (command === 'model' && args.length === 2) {
		user.model = id;
	} else if (command === 'provider' && args.length === 3 && base && model) {
		const value = { provider: 'custom', base, wire: 'chat-completions', model, keyEnv };
		const { errors, providers } = sanitizeProviderLayer({ [id]: value });
		if (errors.length || !providers[id] || new URL(base).search || new URL(base).hash || (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv))) {
			throw new UsageError('Use a lowercase provider ID, a plain HTTP(S) base URL, a model and an optional environment variable name.');
		}
		user.providers = { ...user.providers as Record<string, unknown>, [id]: value };
		user.model = id + ':' + model;
	} else {
		throw new UsageError('Expected config [show | trust | untrust | provider ID URL --model NAME | model ID | set-key ID | delete-key ID].');
	}
	writeSettings(settings, user);
	if (process.platform !== 'win32') {
		chmodSync(settings, 0o600);
	}
	return { settings, model: user.model };
}
