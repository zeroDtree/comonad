// SPDX-License-Identifier: AGPL-3.0-only
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { isInside, sanitizeProviderLayer, writeSettings } from '@comonad/harness/host';
import { providerSecretKey } from '@comonad/model';
import type { NodeHost } from '@comonad/host-node';

export class UsageError extends Error {}

export async function inputText(signal: AbortSignal, limit = 1024 * 1024): Promise<string> {
	if (process.stdin.isTTY) {
		throw new UsageError('Pipe input on stdin.');
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of addAbortSignal(signal, process.stdin)) {
		size += chunk.length;
		if (size > limit) {
			throw new UsageError('Input exceeds the size limit.');
		}
		chunks.push(chunk);
	}
	signal.throwIfAborted();
	return Buffer.concat(chunks).toString('utf8').trim();
}

export async function configure(host: NodeHost, args: string[], signal: AbortSignal, model?: string, keyEnv?: string): Promise<unknown> {
	const [command, id, base] = args;
	if (!command || (command === 'show' && args.length === 1)) {
		return {
			settings: host.settingsPath('user'), state: host.storage.root, workspace: host.workspace(),
			trusted: host.trusted(), model: host.config().model ?? 'auto',
			providers: host.entries().map(entry => entry.id),
		};
	}
	if (!id) {
		throw new UsageError('Expected a provider or model ID.');
	}
	if (command === 'set-key' || command === 'delete-key') {
		if (args.length !== 2) {
			throw new UsageError('Pass only the provider ID. API keys are read from stdin.');
		}
		const entry = host.entries(true).find(p => p.id === id);
		if (!entry) {
			throw new UsageError('Only user providers can store credentials.');
		}
		// User providers imply an existing settings directory. Check its physical path, including
		// any symlink in COMONAD_HOME, before reading the secret from the pipe.
		const library = realpathSync(host.library);
		if (command === 'set-key' && isInside(host.workspace(), library) &&
			(host.workspace() !== realpathSync(homedir()) || library !== join(host.workspace(), '.comonad'))) {
			throw new UsageError('Choose a user home outside the workspace for private credentials.');
		}
		host.files.setSecret(providerSecretKey(entry.base), command === 'set-key' ? await inputText(signal, 65536) : undefined);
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
	return { settings, model: user.model };
}
