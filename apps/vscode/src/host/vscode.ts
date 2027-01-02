// SPDX-License-Identifier: AGPL-3.0-only
import {
	defaultWriteScope,
	mergeSettings,
	readSettings,
	sandboxKind,
	type SettingsData,
	settingsFile,
	type SettingsScope,
	writeSettings,
} from '@comonad/harness/host';
import { type Capability, type Host, type HostAccess, hostStorage } from '@comonad/harness';
import { chmodSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Context } from 'cordis';

/** The VS Code implementation of the Host contract. This is the only vscode-bound core module. */

export function createVSCodeHost(ctx: Context, extension: vscode.ExtensionContext): Host {
	const output = vscode.window.createOutputChannel('Comonad');
	ctx.effect(() => () => output.dispose());

	// `COMONAD_HOME` moves the user's library — and therefore their settings file — into a home of
	// its own; the test host sets it so a developer's real `~/.comonad` is never read.
	const home = (): string => process.env.COMONAD_HOME?.trim() || homedir();
	const workspace = (): string => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
	const trusted = (): boolean => vscode.workspace.isTrusted;
	const fileOf = (scope: SettingsScope): string => settingsFile(home(), workspace(), scope);
	/** Saves made by this process, so the watchers do not answer them as external edits. */
	const written = new Map<string, string>();
	let cached: { user: SettingsData; workspace: SettingsData; merged: SettingsData } | undefined;
	let revision = 0;

	const invalidate = (): void => {
		cached = undefined;
		revision++;
	};

	const readLayer = (file: string, label: string): Record<string, unknown> => {
		const result = readSettings(file);
		if (result.error) {
			output.appendLine(`settings: ${label}: ${result.error}`);
		}
		return result.data;
	};

	/** The raw layers plus the generic merged view. */
	const readLayers = (): { user: SettingsData; workspace: SettingsData; merged: SettingsData } => {
		if (!cached) {
			const user = readLayer(fileOf('user'), 'user settings');
			const project = workspace() && trusted() ? readLayer(fileOf('workspace'), 'workspace settings') : {};
			cached = { user, workspace: project, merged: mergeSettings(user, project) };
		}
		return cached;
	};

	/** The effective record: user file first, the trusted workspace file over it. */
	const readConfig = (): Record<string, unknown> => ({ ...readLayers().merged });

	/** Writes one scope file and remembers the text, so its watcher event is recognisable. */
	const writeScope = (file: string, data: Record<string, unknown>): void => {
		const result = writeSettings(file, data);
		if (result.backup) {
			output.appendLine(`settings: ${file} was not valid JSON; copied it to ${result.backup}`);
		}
		if (file === fileOf('user') && process.platform !== 'win32') {
			// MCP headers and env can hold tokens; the user's file is theirs alone.
			try {
				chmodSync(file, 0o600);
			} catch {
				// Best effort: a filesystem that cannot chmod still gets the content.
			}
		}
		try {
			written.set(file, readFileSync(file, 'utf8'));
		} catch {
			// The watcher will simply treat the next event as an external edit.
		}
		invalidate();
	};

	const requireWritable = (scope: SettingsScope): string => {
		const file = fileOf(scope);
		if (!file) {
			throw new Error('Open a workspace folder before using workspace settings.');
		}
		if (scope === 'workspace' && !trusted()) {
			throw new Error('Trust this workspace before using workspace settings.');
		}
		return file;
	};

	const updateMany: Host['updateMany'] = async (entries, scope) => {
		const file = requireWritable(scope);
		const existing = readSettings(file).data;
		const next = { ...existing };
		for (const [key, value] of Object.entries(entries)) {
			if (value === undefined) {
				delete next[key];
			} else {
				next[key] = value;
			}
		}
		writeScope(file, next);
	};

	const update: Host['update'] = async (key, value, scope) => {
		const layers = readLayers();
		const project = workspace() && trusted() ? layers.workspace : undefined;
		await updateMany({ [key]: value }, scope ?? defaultWriteScope(key, project));
	};

	// Reuse a positive capability for settings and history. Command execution independently
	// resolves the wrapper and refuses a confined command if it has disappeared.
	let sandbox: { path: string | undefined; kind: ReturnType<typeof sandboxKind> } | undefined;
	const hostSandbox = () => {
		const path = process.env.PATH;
		if (!sandbox || sandbox.path !== path || sandbox.kind === 'none') {
			sandbox = { path, kind: sandboxKind() };
		}
		return sandbox.kind;
	};

	// Both panels can ask for the same key in the same frame. Only share outstanding
	// reads. A completed lookup, a write or a change from another window ends sharing.
	const reading = new Map<string, Promise<string | undefined>>();
	/**
	 * The capability ceiling for this window. Harness policy is always read through this, so an
	 * untrusted folder or a workspace setting cannot widen what the editor instance may do:
	 * writes need a trusted workspace, shell capabilities need a usable OS sandbox, and the
	 * user's library and `.env` files stay unreadable even when a session asks for more.
	 */
	const access = (): HostAccess => {
		const capabilities: Capability[] = ['ro', 'ro_plan'];
		if (trusted()) {
			capabilities.push('rw', 'rw_plan');
		}
		if (hostSandbox() !== 'none') {
			capabilities.push('shell_ro', 'shell_test');
			if (trusted()) {
				capabilities.push('shell_rw');
			}
		}
		const denyReadPaths = [join(home(), '.comonad'), '.env', '**/.env'];
		if (workspace()) {
			denyReadPaths.push(join(workspace(), '.comonad'));
		}
		return {
			capabilities,
			network: trusted(),
			denyReadPaths,
			hooks: true,
			mcp: true,
			projectPlugins: true,
			allows: () => true,
		};
	};

	const secret = (id: string): Promise<string | undefined> => {
		const pending = reading.get(id);
		if (pending) {
			return pending;
		}
		const result = Promise.resolve(extension.secrets.get(id)).finally(() => {
			if (reading.get(id) === result) {
				reading.delete(id);
			}
		});
		reading.set(id, result);
		return result;
	};
	ctx.effect(() => {
		const changes = extension.secrets.onDidChange(({ key }) => reading.delete(key));
		return () => changes.dispose();
	});

	const service: Host = {
		storage: hostStorage(extension.globalStorageUri.fsPath),
		resourceRoot: extension.extensionPath,
		bundledPluginsPath: vscode.Uri.joinPath(extension.extensionUri, 'packages').fsPath,
		pluginModules: { vscode },
		pluginCapabilities: ['chatWebview', 'references'],
		recoverSessions: true,
		sessionHistoryFile: join(extension.globalStorageUri.fsPath, '.session-history-v1'),
		home,
		workspace,
		trusted,
		get access() { return access(); },
		config: readConfig,
		settingsRevision: () => revision,
		layers: () => {
			const layers = readLayers();
			return { user: { ...layers.user }, workspace: { ...layers.workspace } };
		},
		update,
		updateMany,
		settingsPath: fileOf,
		secret,
		setSecret: async (id, value) => {
			reading.delete(id);
			await extension.secrets.store(id, value);
			reading.delete(id);
		},
		deleteSecret: async (id) => {
			reading.delete(id);
			await extension.secrets.delete(id);
			reading.delete(id);
		},
		env: (name) => process.env[name],
		remoteName: () => vscode.env.remoteName,
		sandboxKind: hostSandbox,
		ask: async (question, options, multi) => {
			if (options?.length) {
				const picked = await vscode.window.showQuickPick(options, { title: question, canPickMany: Boolean(multi), ignoreFocusOut: true });
				return Array.isArray(picked) ? picked : picked ? [picked] : [];
			}
			const answer = await vscode.window.showInputBox({ prompt: question, ignoreFocusOut: true });
			return answer ? [answer] : [];
		},
		notify: (message) => void vscode.window.showInformationMessage(`Comonad: ${message}`),
	};
	ctx.log.attach({ write: (line) => output.appendLine(line), show: () => output.show() });
	ctx.log.message(`host: ${vscode.env.remoteName ? `remote (${vscode.env.remoteName})` : 'local'} · sandbox: ${hostSandbox()}`);

	/** A file change we did not make: drop the cache and let every surface read again. */
	const external = (uri: vscode.Uri): void => {
		let text: string | undefined;
		try {
			text = readFileSync(uri.fsPath, 'utf8');
		} catch {
			text = undefined;
		}
		if (text !== undefined && written.get(uri.fsPath) === text) {
			return;
		}
		written.delete(uri.fsPath);
		invalidate();
		ctx.emit('settings/file-changed');
		ctx.emit('settings/changed');
	};

	ctx.effect(() => {
		// The user's file lives outside the workspace; the workspace pattern follows folder changes.
		const userWatcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(vscode.Uri.file(home()), '.comonad/settings.json'),
		);
		const projectWatcher = vscode.workspace.createFileSystemWatcher('**/.comonad/settings.json');
		for (const watcher of [userWatcher, projectWatcher]) {
			watcher.onDidCreate(external);
			watcher.onDidChange(external);
			watcher.onDidDelete(external);
		}
		const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => {
			invalidate();
			ctx.emit('settings/file-changed');
			ctx.emit('settings/changed');
		});
		const trust = vscode.workspace.onDidGrantWorkspaceTrust(() => {
			invalidate();
			ctx.emit('settings/file-changed');
			ctx.emit('settings/changed');
		});
		return () => {
			userWatcher.dispose();
			projectWatcher.dispose();
			folders.dispose();
			trust.dispose();
		};
	});
	return service;
}
