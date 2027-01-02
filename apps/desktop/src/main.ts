// SPDX-License-Identifier: AGPL-3.0-only
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, session, shell } from 'electron';

const DESKTOP_HEADER = 'X-Comonad-Desktop-Token';

interface HostHandle {
	readonly workspace: string;
	readonly origin: string;
	readonly wsOrigin: string;
	readonly token: string;
	readonly child: ChildProcess;
	readonly windows: Set<BrowserWindow>;
}

const hosts = new Map<string, HostHandle>();
const originTokens = new Map<string, string>();
let activeTasks = false;
let forceQuit = false;
let primaryWorkspace = '';

function stateFile(): string {
	return join(app.getPath('userData'), 'window-state.json');
}

function readWindowBounds(): { width: number; height: number; x?: number; y?: number } {
	try {
		const raw = JSON.parse(readFileSync(stateFile(), 'utf8')) as Record<string, unknown>;
		const width = typeof raw.width === 'number' && raw.width >= 780 ? raw.width : 1360;
		const height = typeof raw.height === 'number' && raw.height >= 540 ? raw.height : 880;
		const x = typeof raw.x === 'number' ? raw.x : undefined;
		const y = typeof raw.y === 'number' ? raw.y : undefined;
		return { width, height, x, y };
	} catch {
		return { width: 1360, height: 880 };
	}
}

function saveWindowBounds(win: BrowserWindow): void {
	try {
		const bounds = win.getBounds();
		writeFileSync(stateFile(), JSON.stringify(bounds), 'utf8');
	} catch {
		// Ignore bounds persistence errors.
	}
}

function resolveCliPath(): string {
	const candidates = [
		resolve(__dirname, '..', '..', 'cli', 'dist', 'comonad.cjs'),
		join(process.resourcesPath ?? '', 'cli', 'dist', 'comonad.cjs'),
	];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) {
			return candidate;
		}
	}
	throw new Error('Could not locate Comonad CLI bundle (apps/cli/dist/comonad.cjs).');
}

async function ensureHost(workspaceDir: string): Promise<HostHandle> {
	const workspace = resolve(workspaceDir);
	const existing = hosts.get(workspace);
	if (existing) {
		return existing;
	}
	const cli = resolveCliPath();
	const token = randomBytes(32).toString('base64url');
	const child = spawn(
		process.execPath,
		[cli, 'web', '--no-open', '--port', '0', '--trust', '--allow-write', '--allow-shell'],
		{
			cwd: workspace,
			env: {
				...process.env,
				ELECTRON_RUN_AS_NODE: '1',
				COMONAD_DESKTOP_AUTH_TOKEN: token,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	);

	let stdout = '';
	let stderr = '';
	const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
		const timer = setTimeout(() => rejectOrigin(new Error('Timed out waiting for Comonad Host.\n' + stderr)), 25_000);
		child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk;
			const match = /^(http:\/\/127\.0\.0\.1:\d+)\/\?token=/m.exec(stdout);
			if (match) {
				clearTimeout(timer);
				resolveOrigin(match[1]);
			}
		});
		child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.once('exit', (code) => {
			clearTimeout(timer);
			rejectOrigin(new Error(`Comonad Host exited early (${code}).\n${stderr}`));
		});
	});

	const wsOrigin = origin.replace(/^http:/, 'ws:');
	originTokens.set(origin, token);
	originTokens.set(wsOrigin, token);

	const handle: HostHandle = { workspace, origin, wsOrigin, token, child, windows: new Set() };
	hosts.set(workspace, handle);
	return handle;
}

function attachAuthFilter(): void {
	session.defaultSession.webRequest.onBeforeSendHeaders(
		{ urls: ['http://127.0.0.1:*/*', 'ws://127.0.0.1:*/*'] },
		(details, callback) => {
			try {
				const parsed = new URL(details.url);
				const origin = `${parsed.protocol}//${parsed.host}`;
				const token = originTokens.get(origin);
				if (token) {
					callback({
						requestHeaders: {
							...details.requestHeaders,
							[DESKTOP_HEADER]: token,
						},
					});
					return;
				}
			} catch {
				// Leave headers unchanged.
			}
			callback({ requestHeaders: details.requestHeaders });
		},
	);
}

function createWindow(handle: HostHandle): BrowserWindow {
	const bounds = readWindowBounds();
	const win = new BrowserWindow({
		width: bounds.width,
		height: bounds.height,
		x: bounds.x,
		y: bounds.y,
		minWidth: 780,
		minHeight: 540,
		title: `Comonad — ${handle.workspace.split(/[\\/]/).pop() || handle.workspace}`,
		titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
		webPreferences: {
			preload: join(__dirname, 'preload.js'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	handle.windows.add(win);

	// Route external links safely to the OS browser.
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) {
			void shell.openExternal(url);
		}
		return { action: 'deny' };
	});

	win.on('resize', () => saveWindowBounds(win));
	win.on('move', () => saveWindowBounds(win));
	win.on('closed', () => {
		handle.windows.delete(win);
		if (handle.windows.size === 0) {
			handle.child.kill('SIGTERM');
			originTokens.delete(handle.origin);
			originTokens.delete(handle.wsOrigin);
			hosts.delete(handle.workspace);
		}
	});
	void win.loadURL(handle.origin + '/');
	return win;
}

async function openWorkspaceWindow(dir?: string): Promise<void> {
	let target = dir;
	if (!target) {
		const picked = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
		if (picked.canceled || !picked.filePaths[0]) {
			return;
		}
		target = picked.filePaths[0];
	}
	const handle = await ensureHost(target);
	createWindow(handle);
}

function installMenu(): void {
	const isMac = process.platform === 'darwin';
	const template: Electron.MenuItemConstructorOptions[] = [
		...(isMac ? [{ role: 'appMenu' as const }] : []),
		{
			label: 'File',
			submenu: [
				{
					label: 'Open Workspace…',
					accelerator: 'CmdOrCtrl+O',
					click: () => { void openWorkspaceWindow(); },
				},
				{
					label: 'New Window',
					accelerator: 'CmdOrCtrl+Shift+N',
					click: () => {
						const fallback = [...hosts.values()][0]?.workspace || primaryWorkspace;
						if (fallback) {
							void openWorkspaceWindow(fallback);
						}
					},
				},
				{ type: 'separator' },
				isMac ? { role: 'close' as const } : { role: 'quit' as const },
			],
		},
		{ role: 'editMenu' },
		{ role: 'viewMenu' },
		{ role: 'windowMenu' },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc(): void {
	ipcMain.handle('comonad:openExternal', async (_event, url: string) => {
		if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
			await shell.openExternal(url);
		}
	});
	ipcMain.handle('comonad:revealInFolder', (_event, targetPath: string) => {
		if (typeof targetPath !== 'string') { return; }
		if (existsSync(targetPath)) {
			shell.showItemInFolder(targetPath);
		} else {
			const parent = resolve(targetPath, '..');
			if (existsSync(parent)) {
				shell.showItemInFolder(parent);
			}
		}
	});
	ipcMain.handle('comonad:pickDirectory', async (event) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] };
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : result.filePaths[0] ?? null;
	});
	ipcMain.handle('comonad:openWorkspace', async (_event, dir?: string) => {
		await openWorkspaceWindow(dir);
	});
	ipcMain.handle('comonad:openNewWindow', async (_event, dir?: string) => {
		const fallback = dir || [...hosts.values()][0]?.workspace || primaryWorkspace;
		if (fallback) {
			await openWorkspaceWindow(fallback);
		}
	});
	ipcMain.handle('comonad:saveFile', async (event, filename: string, content: string) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		const options: Electron.SaveDialogOptions = { defaultPath: filename || 'export.md' };
		const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
		if (result.canceled || !result.filePath) {
			return false;
		}
		writeFileSync(result.filePath, content, 'utf8');
		return true;
	});
	ipcMain.handle('comonad:notify', (_event, title: string, body: string) => {
		if (Notification.isSupported()) {
			new Notification({ title: String(title || 'Comonad'), body: String(body || '') }).show();
		}
	});
	ipcMain.on('comonad:setBadge', (_event, count: number) => {
		if (process.platform === 'darwin' && app.dock) {
			app.dock.setBadge(count > 0 ? String(count) : '');
		}
	});
	ipcMain.on('comonad:activeTasks', (_event, active: boolean) => {
		activeTasks = Boolean(active);
	});
}

app.on('before-quit', (event) => {
	if (forceQuit || !activeTasks) {
		return;
	}
	event.preventDefault();
	const choice = dialog.showMessageBoxSync({
		type: 'warning',
		buttons: ['Cancel', 'Quit'],
		defaultId: 1,
		cancelId: 0,
		title: 'Quit Comonad?',
		message: 'Comonad has active tasks or pending approvals. Quitting will interrupt them.',
	});
	if (choice === 1) {
		forceQuit = true;
		app.quit();
	}
});

app.on('will-quit', () => {
	for (const handle of hosts.values()) {
		handle.child.kill('SIGTERM');
	}
	hosts.clear();
});

app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') {
		app.quit();
	}
});

app.on('activate', () => {
	if (BrowserWindow.getAllWindows().length === 0 && primaryWorkspace) {
		void openWorkspaceWindow(primaryWorkspace);
	}
});

void app.whenReady().then(async () => {
	attachAuthFilter();
	registerIpc();
	installMenu();
	primaryWorkspace = process.env.COMONAD_WORKSPACE || process.cwd();
	await openWorkspaceWindow(primaryWorkspace);
}).catch((error) => {
	dialog.showErrorBox('Comonad failed to start', error instanceof Error ? error.message : String(error));
	app.quit();
});
