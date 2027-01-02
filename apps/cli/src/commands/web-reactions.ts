// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '@comonad/harness';
import type { NodeHost } from '@comonad/host-node';

const CATALOG_PATTERN = /(^|\/)\.(comonad\/(skills|agents|commands)|claude\/skills|agents\/skills|github\/skills|copilot\/skills)(\/|$)/;

/**
 * Node equivalent of apps/vscode/src/plugins/reactions.ts:
 * watches workspace/user skills, cordis.yml plugin lists, and mcpServers config changes.
 */
export class WebReactions {
	private readonly watchers: FSWatcher[] = [];
	private readonly disposers: (() => void)[] = [];
	private reloadTimer: NodeJS.Timeout | undefined;
	private lastMcpJson = '';

	constructor(
		private readonly host: NodeHost,
		private readonly harness: Harness,
		private readonly onCatalogChanged: () => void,
	) {
		const ctx = harness.ctx as unknown as Record<string, any>;
		this.lastMcpJson = JSON.stringify(ctx.settings?.get?.()?.mcpServers ?? {});

		// Purge legacy checkpoints on startup if checkpoints plugin is active.
		try {
			void ctx.get?.('checkpoints')?.purgeLegacy?.();
		} catch { /* ignore */ }

		const scheduleCatalog = () => {
			if (this.reloadTimer) {
				clearTimeout(this.reloadTimer);
			}
			this.reloadTimer = setTimeout(() => {
				this.reloadTimer = undefined;
				try {
					ctx.catalog?.reload?.();
					this.onCatalogChanged();
				} catch { /* ignore */ }
			}, 300);
		};

		const watchDir = (dir: string, handler: (filename: string) => void) => {
			if (!existsSync(dir)) {
				return;
			}
			try {
				const w = watch(dir, { recursive: true, persistent: false }, (_event, name) => {
					if (!name) {
						return;
					}
					handler(String(name).replace(/\\/g, '/'));
				});
				w.on('error', () => {});
				this.watchers.push(w);
			} catch {
				// Platform may not support recursive watch on all paths.
			}
		};

		// Workspace .comonad/**
		watchDir(join(host.directory, '.comonad'), (rel) => {
			if (rel.endsWith('cordis.yml')) {
				void ctx.get?.('plugins')?.fileChanged?.(join(host.directory, '.comonad', rel));
				return;
			}
			if (rel.endsWith('settings.json')) {
				return;
			}
			if (CATALOG_PATTERN.test('.comonad/' + rel)) {
				scheduleCatalog();
			}
		});

		// Workspace skill directories from other conventions
		for (const rel of ['.claude/skills', '.agents/skills', '.github/skills']) {
			watchDir(join(host.directory, rel), () => scheduleCatalog());
		}

		// User home skill & plugin dirs
		const home = host.home();
		watchDir(join(home, '.comonad'), (rel) => {
			if (rel.endsWith('cordis.yml')) {
				void ctx.get?.('plugins')?.fileChanged?.(join(home, '.comonad', rel));
				return;
			}
			if (rel.startsWith('skills/') || rel.startsWith('agents/') || rel.startsWith('commands/')) {
				scheduleCatalog();
			}
		});
		for (const rel of ['.claude/skills', '.agents/skills', '.copilot/skills']) {
			watchDir(join(home, rel), () => scheduleCatalog());
		}

		// Reload MCP when mcpServers changes on disk.
		const offSettings = ctx.on?.('settings/file-changed', () => {
			const next = JSON.stringify(ctx.settings?.get?.()?.mcpServers ?? {});
			if (next !== this.lastMcpJson) {
				this.lastMcpJson = next;
				void ctx.mcp?.reload?.();
			}
		});
		if (typeof offSettings === 'function') {
			this.disposers.push(offSettings);
		}
		const offSaved = ctx.on?.('settings/changed', () => {
			this.lastMcpJson = JSON.stringify(ctx.settings?.get?.()?.mcpServers ?? {});
		});
		if (typeof offSaved === 'function') {
			this.disposers.push(offSaved);
		}
	}

	dispose(): void {
		if (this.reloadTimer) {
			clearTimeout(this.reloadTimer);
			this.reloadTimer = undefined;
		}
		for (const w of this.watchers) {
			try {
				w.close();
			} catch { /* ignore */ }
		}
		this.watchers.length = 0;
		for (const d of this.disposers) {
			d();
		}
		this.disposers.length = 0;
	}
}
