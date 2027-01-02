// SPDX-License-Identifier: AGPL-3.0-only
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('comonadDesktop', {
	platform: process.platform,
	openExternal: (url: string) => {
		void ipcRenderer.invoke('comonad:openExternal', url);
	},
	revealInFolder: (path: string) => {
		void ipcRenderer.invoke('comonad:revealInFolder', path);
	},
	pickDirectory: () => ipcRenderer.invoke('comonad:pickDirectory') as Promise<string | null>,
	openWorkspace: (dir?: string) => {
		void ipcRenderer.invoke('comonad:openWorkspace', dir);
	},
	openNewWindow: (dir?: string) => {
		void ipcRenderer.invoke('comonad:openNewWindow', dir);
	},
	saveFile: (filename: string, content: string) =>
		ipcRenderer.invoke('comonad:saveFile', filename, content) as Promise<boolean>,
	notify: (title: string, body: string) => {
		void ipcRenderer.invoke('comonad:notify', title, body);
	},
	setBadge: (count: number) => {
		ipcRenderer.send('comonad:setBadge', count);
	},
	notifyActiveTasks: (active: boolean) => {
		ipcRenderer.send('comonad:activeTasks', active);
	},
});
