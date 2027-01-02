// SPDX-License-Identifier: AGPL-3.0-only
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	createHarness, ensureStateSchema, hostStorage, SecretRedactor,
	type Capability, type Harness, type Host, type HostAccess, type HostStorage, type HostTransport, type SandboxKind,
} from '@comonad/harness';
import {
	mergeSettings, readSettings, sandboxAvailable, sandboxKind, sanitizeProviderLayer, settingsFile, type SettingsData, type SettingsScope,
} from '@comonad/harness/host';
import { definitionIdOf, keyEnvNames, providerSecretKey, resolveProviderLayers, type KeyProvider, type ProviderEntry } from '@comonad/model';
import { MODEL_DEFINITIONS } from '@comonad/model-host';
import { PrivateFiles } from './private-files';

export interface NodeOptions {
	workspace: string;
	home?: string;
	trust?: boolean;
	interactive?: boolean;
	write?: boolean;
	shell?: boolean;
	network?: boolean;
	plugins?: boolean;
	hooks?: boolean;
	mcp?: boolean;
	model?: string;
	fallbackModel?: string;
	notify?: (message: string) => void;
}

export const READ_TOOLS = new Set([
	'list_dir', 'read_file', 'grep_files', 'find_files', 'calculate', 'describe_numbers', 'percentile',
	'convert_units', 'ask_user', 'todo_write', 'read_plan', 'list_plans',
]);

export function accessFor(options: NodeOptions, trusted: boolean, library: string, workspace: string): HostAccess {
	const write = trusted && (options.interactive || options.write);
	const shell = trusted && options.shell && sandboxAvailable();
	const capabilities: Capability[] = ['ro', 'ro_plan'];
	if (write) {
		capabilities.push('rw', 'rw_plan');
	}
	if (shell) {
		capabilities.push('shell_ro', 'shell_test');
		if (write) {
			capabilities.push('shell_rw');
		}
	}
	return {
		capabilities,
		network: trusted && !!options.network,
		denyReadPaths: [library, join(workspace, '.comonad'), '.env', '**/.env'],
		mcp: trusted && !!options.mcp,
		hooks: trusted && !!options.hooks,
		projectPlugins: trusted && !!options.plugins,
		allows(tool) {
			if (READ_TOOLS.has(tool.name)) {
				return true;
			}
			if (!trusted) {
				return false;
			}
			if (tool.name === 'git_diff' || tool.name.endsWith('_shell') || tool.name.startsWith('shell_')) {
				return !!shell;
			}
			if (tool.name === 'memory') {
				return !!write;
			}
			return true;
		},
	};
}

export function readLayer(file: string): SettingsData {
	const { data, error } = readSettings(file);
	if (error) {
		throw new Error('Invalid settings file ' + file);
	}
	return data;
}

/** History and trust management must work even if settings are malformed. */
export class NodePaths {
	readonly directory: string;
	readonly library: string;
	readonly userHome: string;
	readonly storage: HostStorage;
	readonly pluginRoot;
	readonly bundledPluginsPath = join(__dirname, 'plugins');
	readonly files: PrivateFiles;

	constructor(options: Pick<NodeOptions, 'home' | 'workspace'>, readonly redactor = new SecretRedactor()) {
		this.directory = realpathSync(options.workspace);
		if (!statSync(this.directory).isDirectory()) {
			throw new Error('The workspace must be a directory.');
		}
		this.userHome = resolve(options.home || process.env.COMONAD_HOME?.trim() || homedir());
		this.library = join(this.userHome, '.comonad');
		this.storage = hostStorage(join(this.library, 'state'));
		this.pluginRoot = join(this.storage.root, 'extensions');
		this.files = new PrivateFiles(this.library, this.redactor);
	}

	settingsPath(scope: SettingsScope) { return settingsFile(this.userHome, this.directory, scope); }

	/** Old transcripts may predate redaction. Never start a catalog or write to the store to list them. */
	protectHistory(trusted = this.files.trusted(this.directory)): void {
		const layers = [readSettings(this.settingsPath('user')).data];
		if (trusted) {
			layers.push(readSettings(this.settingsPath('workspace')).data);
		}
		// Cover both layers even when a project overrides a user provider or disables it.
		for (const layer of layers) {
			for (const entry of Object.values(sanitizeProviderLayer(layer.providers).providers)) {
				if (!entry) {
					continue;
				}
				const definition = MODEL_DEFINITIONS.find(item => item.id === definitionIdOf(entry));
				for (const name of keyEnvNames(entry.keyEnv ?? definition?.keyEnv)) {
					this.redactor.add(process.env[name]?.trim());
				}
				const base = entry.base || definition?.baseURL;
				if (base) {
					this.files.secret(providerSecretKey(base));
				}
			}
		}
	}
}

/** Creating this host is read-only. Only startHarness opens writable state. */
export class NodeHost extends NodePaths implements Host {
	readonly scratchRoot = this.storage.tmp;
	readonly defaultKeySource = 'env';
	readonly access: HostAccess;
	readonly #trusted: boolean;
	#layers: { user: SettingsData; workspace: SettingsData };
	#config: SettingsData;
	readonly #sandbox: SandboxKind = sandboxKind();

	constructor(readonly options: NodeOptions, redactor?: SecretRedactor) {
		super(options, redactor);
		this.#trusted = options.trust ?? this.files.trusted(this.directory);
		this.access = accessFor(options, this.#trusted, this.library, this.directory);
		const user = readLayer(this.settingsPath('user'));
		const workspace = this.#trusted ? readLayer(this.settingsPath('workspace')) : {};
		this.#layers = { user, workspace };
		this.#config = {
			approval: 'whitelist_accept',
			...mergeSettings(user, workspace),
			workingDirectory: this.directory,
			// A single CLI invocation must not start model turns in the background.
			backgroundNotifications: false,
			scratchCleanup: 'manual',
			...(options.model ? { model: options.model } : {}),
		};
	}

	home() { return this.userHome; }
	workspace() { return this.directory; }
	trusted() { return this.#trusted; }
	remoteName() { return undefined; }
	sandboxKind(): SandboxKind { return this.#sandbox; }
	config() { return { ...this.#config }; }
	layers() { return this.#layers; }

	/** Refresh in-memory settings layers after an explicit settings file write (used by interactive Web/Desktop host). */
	reloadSettings(): void {
		const user = readLayer(this.settingsPath('user'));
		const workspace = this.#trusted ? readLayer(this.settingsPath('workspace')) : {};
		this.#layers = { user, workspace };
		this.#config = {
			approval: 'whitelist_accept',
			...mergeSettings(user, workspace),
			workingDirectory: this.directory,
			backgroundNotifications: false,
			scratchCleanup: 'manual',
			...(this.options.model ? { model: this.options.model } : {}),
		};
	}

	// Settings are immutable for a running client. Only the explicit config command changes them.
	async update(): Promise<never> { throw new Error('Use comonad config to edit settings.'); }
	async updateMany(): Promise<never> { return this.update(); }
	async secret(id: string) { return this.files.secret(id); }
	async setSecret(id: string, value: string) { this.files.setSecret(id, value); }
	async deleteSecret(id: string) { this.files.setSecret(id); }
	env(name: string) {
		const value = process.env[name];
		this.redactor.add(value);
		return value;
	}

	async ask(): Promise<string[]> { return []; }
	notify(message: string): void { this.options.notify?.(this.redactor.text(message)); }

	entries(userOnly = false): ProviderEntry[] {
		const user = sanitizeProviderLayer(this.#layers.user.providers);
		const project = sanitizeProviderLayer(userOnly ? undefined : this.#layers.workspace.providers);
		if (user.errors.length || project.errors.length) {
			throw new Error([...user.errors, ...project.errors].join('\n'));
		}
		return Object.values(resolveProviderLayers(user.providers, project.providers).providers);
	}

	/** The loopback model service only uses local user settings and the same credential rules. */
	keys(): KeyProvider {
		return {
			defaultKeySource: this.defaultKeySource,
			keyFor: base => this.secret(providerSecretKey(base)),
			env: name => this.env(name),
		};
	}
}

export async function startHarness(host: NodeHost, modelTransport?: HostTransport): Promise<Harness> {
	host.files.prepareState();
	// Refuse to write state recorded by a newer harness build; a fresh path records this version.
	ensureStateSchema(host.storage.root);
	const app = await createHarness({
		host, modelTransport,
		modelBridge: host.options.fallbackModel ? { fallbackModel: host.options.fallbackModel } : undefined,
	});
	if (!app.ctx.get('agent') || !app.ctx.get('sessions') || !app.ctx.get('model')) {
		await app.dispose();
		throw new Error('A required CLI service is disabled. Check the CLI plugin configuration.');
	}
	return app;
}
