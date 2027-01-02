// SPDX-License-Identifier: AGPL-3.0-only
import { writeOutput } from '../output/stdio';
import { join } from 'node:path';
import { bundledPlugins, readRows } from '@comonad/harness/host';
import { NodeHost, NodePaths, startHarness } from '@comonad/host-node';
import { plain } from '../output/terminal';
import { UsageError } from './config';

/** The CLI accepts shipped IDs only. Project code and project settings stay out of installation. */
export async function plugins(workspace: string, args: string[], json: boolean): Promise<void> {
	const [action, id] = args;
	const paths = new NodePaths({ workspace });
	const catalog = bundledPlugins(paths.bundledPluginsPath);
	const rows = readRows(join(paths.pluginRoot, 'cordis.yml'));
	if (action === 'list' && args.length === 1) {
		const items = catalog.map(({ id, label, requires }) => {
			const row = rows.find(item => item.id === id);
			return { id, label, requires, installed: !!row, enabled: !!row && !row.disabled };
		});
		if (json) {
			writeOutput(JSON.stringify(items) + '\n');
		} else {
			for (const item of items) {
				const state = !item.installed ? 'not installed' : item.enabled ? 'enabled' : 'disabled';
				writeOutput(plain([item.id, state, item.requires.join(', ')].join('\t')) + '\n');
			}
		}
		return;
	}
	const source = catalog.find(item => item.id === id);
	if (!source || args.length !== 2 || (action !== 'install' && action !== 'uninstall')) {
		throw new UsageError('Choose a bundled ID from comonad plugin list and use plugin install ID or plugin uninstall ID.');
	}
	const host = new NodeHost({ workspace, trust: false });
	const app = await startHarness(host);
	try {
		const manager = app.ctx.plugins;
		if (rows.some(row => row.id === id) && manager.installedDirOf(id) !== join(manager.library, id)) {
			throw new Error('This ID already refers to a custom plugin. Check the CLI cordis.yml.');
		}
		if (action === 'install') {
			const missing = source.requires.find(name => !app.ctx.get(name));
			if (missing) {
				throw new UsageError(id + ' requires the ' + missing + ' service, which is unavailable in this CLI.');
			}
			const state = (await manager.install(source.dir, id)).find(item => item.id === id);
			if (!state?.loaded) {
				const problem = state?.error ?? 'Check the CLI plugin configuration.';
				throw new Error(host.redactor.text('Could not load ' + id + '. ' + problem));
			}
		} else {
			await manager.uninstall(id);
		}
	} finally {
		await app.dispose();
	}
	writeOutput(JSON.stringify({ id, installed: action === 'install' }) + '\n');
}
