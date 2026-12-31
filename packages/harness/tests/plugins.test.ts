// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type { ToolCall } from '../src/lib/types';
import { fsTools } from '../src/tools/fs';
import { Context, Service } from 'cordis';
import type { Plugins, PluginState } from '../src/services/plugins';
import { pluginNodeStatus, pluginTree, type PluginNode } from '../src/lib/plugins';
import { harnessAliases, harnessCompat } from '../src/compat/dsh';
import { pluginHost, readRows, removeRow, writeRow } from '../src/services/plugins';
import { createTestKernel, useFakeModel } from '../src/testing';

suite('Cordis kernel', () => {

	test('an installed copy of a bundled plugin is refreshed from this build', async () => {
		const kernel = await createTestKernel();
		try {
			// The extension's own tree: one package that declares itself a plugin.
			const extension = join(kernel.root, 'extension');
			const source = join(extension, 'packages', 'demo');
			mkdirSync(join(source, 'dist'), { recursive: true });
			mkdirSync(join(source, 'resources'), { recursive: true });
			writeFileSync(
				join(source, 'package.json'),
				JSON.stringify({ name: 'demo', main: './dist/index.js', comonad: { plugin: true }, files: ['dist', 'resources'] }),
			);
			writeFileSync(join(source, 'dist', 'index.js'), 'module.exports = () => {};');
			writeFileSync(join(source, 'resources', 'page.js'), '// current');
			(kernel.host as { bundledPluginsPath?: string }).bundledPluginsPath = join(extension, 'packages');

			// The copy an install left in the library, from an older build of the same plugin.
			const installed = join(kernel.host.home(), '.comonad', 'plugins', 'demo');
			mkdirSync(join(installed, 'dist'), { recursive: true });
			mkdirSync(join(installed, 'resources'), { recursive: true });
			writeFileSync(join(installed, 'dist', 'index.js'), 'module.exports = () => {}; // old');
			writeFileSync(join(installed, 'resources', 'page.js'), '// old');
			// A plugin of the user's own is not the extension's to rewrite.
			const own = join(kernel.host.home(), '.comonad', 'plugins', 'mine');
			mkdirSync(join(own, 'dist'), { recursive: true });
			writeFileSync(join(own, 'dist', 'index.js'), '// mine');

			// Mounting is what refreshes: the row that loads next must be this build's bundle.
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			assert.strictEqual(readFileSync(join(installed, 'dist', 'index.js'), 'utf8'), 'module.exports = () => {};', 'the bundle is this build’s');
			assert.strictEqual(readFileSync(join(installed, 'resources', 'page.js'), 'utf8'), '// current', 'and so are its client files');
			assert.strictEqual(readFileSync(join(own, 'dist', 'index.js'), 'utf8'), '// mine', 'a plugin of the user’s own is left alone');
			assert.deepStrictEqual(kernel.ctx.plugins.refreshBundled(), [], 'a copy that is current is not rewritten');
		} finally {
			await kernel.dispose();
		}
	});

	test('a bundled default plugin is installed once and its decisions are remembered', async () => {
		const kernel = await createTestKernel();
		try {
			const extension = join(kernel.root, 'extension');
			const source = join(extension, 'packages', 'demo');
			mkdirSync(join(source, 'dist'), { recursive: true });
			writeFileSync(
				join(source, 'package.json'),
				JSON.stringify({ name: 'demo', main: './dist/index.js', comonad: { plugin: true, bundledDefault: true } }),
			);
			writeFileSync(join(source, 'dist', 'index.js'), 'module.exports = () => {};');
			(kernel.host as { bundledPluginsPath?: string }).bundledPluginsPath = join(extension, 'packages');

			const home = kernel.host.home();
			const library = join(home, '.comonad', 'plugins');
			const userFile = join(home, '.comonad', 'cordis.yml');
			const decisionsFile = join(library, '.defaults.json');
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });

			assert.ok(existsSync(join(library, 'demo', 'dist', 'index.js')), 'the default is copied into the library');
			assert.deepStrictEqual(readRows(userFile).map((row) => row.id), ['demo'], 'and written into the user list');
			assert.deepStrictEqual(kernel.ctx.plugins.takeInstalledDefaults(), ['demo'], 'the notice is owed once');
			assert.match(readFileSync(decisionsFile, 'utf8'), /"demo": "installed"/);

			await kernel.ctx.plugins.reload();
			assert.deepStrictEqual(kernel.ctx.plugins.takeInstalledDefaults(), [], 'a reload installs nothing new');
			assert.deepStrictEqual(readRows(userFile).map((row) => row.id), ['demo'], 'and does not duplicate the row');

			// Uninstall: the row and the folder go, and the decision says never again.
			await kernel.ctx.plugins.uninstall('demo');
			assert.ok(!existsSync(join(library, 'demo')), 'uninstall deletes the copy');
			assert.deepStrictEqual(readRows(userFile), [], 'and the row');
			assert.match(readFileSync(decisionsFile, 'utf8'), /"demo": "uninstalled"/);
			await kernel.ctx.plugins.reload();
			assert.ok(!existsSync(join(library, 'demo')), 'an uninstalled default is not put back');
			assert.deepStrictEqual(readRows(userFile), []);

			// A manual install is the user saying yes again; a hand-deleted row stays deleted.
			await kernel.ctx.plugins.install(source, 'demo');
			assert.match(readFileSync(decisionsFile, 'utf8'), /"demo": "installed"/);
			assert.deepStrictEqual(readRows(userFile).map((row) => row.id), ['demo']);
			removeRow(userFile, 'demo');
			await kernel.ctx.plugins.reload();
			assert.deepStrictEqual(readRows(userFile), [], 'a hand-deleted row is not resurrected');
			assert.ok(existsSync(join(library, 'demo')), 'the installed copy is not deleted by a list edit');
		} finally {
			await kernel.dispose();
		}
	});

	test('a disabled bundled default is remembered as a decision and not copied', async () => {
		const kernel = await createTestKernel();
		try {
			const extension = join(kernel.root, 'extension');
			const source = join(extension, 'packages', 'demo');
			mkdirSync(join(source, 'dist'), { recursive: true });
			writeFileSync(
				join(source, 'package.json'),
				JSON.stringify({ name: 'demo', main: './dist/index.js', comonad: { plugin: true, bundledDefault: true } }),
			);
			writeFileSync(join(source, 'dist', 'index.js'), 'module.exports = () => {};');
			(kernel.host as { bundledPluginsPath?: string }).bundledPluginsPath = join(extension, 'packages');

			const home = kernel.host.home();
			const userFile = join(home, '.comonad', 'cordis.yml');
			writeRow(userFile, { id: 'demo', disabled: true });
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			assert.ok(!existsSync(join(home, '.comonad', 'plugins', 'demo')), 'the user already has a row; nothing is copied');
			assert.match(readFileSync(join(home, '.comonad', 'plugins', '.defaults.json'), 'utf8'), /"demo": "installed"/);
			assert.deepStrictEqual(kernel.ctx.plugins.takeInstalledDefaults(), []);
		} finally {
			await kernel.dispose();
		}
	});

	test('a corrupt defaults decision file is treated as empty and rewritten', async () => {
		const kernel = await createTestKernel();
		try {
			const extension = join(kernel.root, 'extension');
			const source = join(extension, 'packages', 'demo');
			mkdirSync(join(source, 'dist'), { recursive: true });
			writeFileSync(
				join(source, 'package.json'),
				JSON.stringify({ name: 'demo', main: './dist/index.js', comonad: { plugin: true, bundledDefault: true } }),
			);
			writeFileSync(join(source, 'dist', 'index.js'), 'module.exports = () => {};');
			(kernel.host as { bundledPluginsPath?: string }).bundledPluginsPath = join(extension, 'packages');

			const library = join(kernel.host.home(), '.comonad', 'plugins');
			mkdirSync(library, { recursive: true });
			writeFileSync(join(library, '.defaults.json'), 'not json');
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			assert.ok(existsSync(join(library, 'demo')), 'a broken decision file does not block the default');
			assert.match(readFileSync(join(library, '.defaults.json'), 'utf8'), /"demo": "installed"/, 'and is rewritten as valid JSON');
		} finally {
			await kernel.dispose();
		}
	});

	test('a plugin is only loaded from the workspace once the workspace is trusted', async () => {
		const kernel = await createTestKernel();
		try {
			const library = join(kernel.root, 'ws', '.comonad');
			mkdirSync(library, { recursive: true });
			writeFileSync(join(library, 'probe.js'), `module.exports = { name: 'probe', apply: () => {} };`);
			writeRow(join(library, 'cordis.yml'), { id: 'gamma', name: './probe.js' });

			kernel.host.trusted = () => false;
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			const plugins = kernel.ctx.plugins;
			assert.deepStrictEqual(plugins.state(), [], 'an untrusted workspace contributes no rows');

			kernel.host.trusted = () => true;
			await plugins.mount();
			assert.strictEqual(plugins.state()[0]?.id, 'gamma', 'and a trusted one does');
		} finally {
			await kernel.dispose();
		}
	});

	test('the dependency graph reads what each row provides, needs and is needed by', async () => {
		const kernel = await createTestKernel();
		try {
			// A service is provided either by the row itself or by a plugin the row mounts; both are rows
			// as far as the graph is concerned.
			class Shelf extends Service {
				constructor(ctx: Context) {
					super(ctx, 'shelf');
				}
			}
			class Ledger extends Service {
				constructor(ctx: Context) {
					super(ctx, 'ledger');
				}
			}
			await kernel.ctx.plugin(pluginHost, {
				rows: [{ id: 'service' }, { id: 'nested', group: 'kernel' }, { id: 'consumer' }, { id: 'pending' }, { id: 'lonely' }],
				plugins: {
					service: Shelf,
					nested: { name: 'nested', inject: ['tools'], apply: (ctx: Context) => void ctx.plugin(Ledger) },
					consumer: { name: 'consumer', inject: ['ledger'], apply: () => void 0 },
					pending: { name: 'pending', inject: ['not-provided'], apply: () => void 0 },
					lonely: () => void 0,
				},
			});
			const graph = new Map(kernel.ctx.plugins.dependencies().map((row) => [row.id, row]));
			assert.deepStrictEqual(graph.get('service')?.provides, ['shelf'], 'a service row says what it provides');
			assert.deepStrictEqual(graph.get('nested')?.provides, ['ledger'], 'so does a row whose own plugin provides one');
			assert.deepStrictEqual(graph.get('nested')?.usedBy, ['consumer'], 'and who needs it');
			assert.deepStrictEqual(
				graph.get('consumer')?.requires,
				[{ name: 'ledger', provider: 'nested' }],
				'the arrow carries the service name and the row that provides it',
			);
			assert.deepStrictEqual(graph.get('pending')?.requires, [{ name: 'not-provided' }], 'a service nobody provides has no source');
			// What the kernel provides is not a hole in the tree: the platform is not a row.
			assert.deepStrictEqual(
				graph.get('nested')?.requires,
				[{ name: 'tools', external: true }],
				'a service the platform provides is marked as external rather than as missing',
			);
			assert.deepStrictEqual(graph.get('nested')?.usedBy, ['consumer'], 'and a row names the rows that stop with it');
			assert.deepStrictEqual(graph.get('pending')?.injects, ['not-provided']);
			assert.deepStrictEqual(graph.get('lonely')?.requires, [], 'a row that needs nothing depends on nothing');
			assert.strictEqual(graph.get('nested')?.group, 'kernel', 'and a row keeps the layer it declared');

			// A row that is turned off still says what it provides: that is what its dependents wait for.
			await kernel.ctx.plugins.set('nested', { disabled: true });
			const off = new Map(kernel.ctx.plugins.dependencies().map((row) => [row.id, row]));
			assert.deepStrictEqual(off.get('nested')?.provides, ['ledger'], 'the service it provided is remembered');
			assert.deepStrictEqual(off.get('consumer')?.requires, [{ name: 'ledger', provider: 'nested' }], 'so the arrow still has a source');
			assert.deepStrictEqual(off.get('nested')?.usedBy, ['consumer'], 'and what it would stop');
		} finally {
			await kernel.dispose();
		}
	});

	test('the dependency tree says what a row stands on, and the whole chain that stops with it', () => {
		const nodes: PluginNode[] = [
			{ id: 'content', status: 'off', provides: ['content'], requires: [], usedBy: ['ui-content-commands'] },
			{
				id: 'ui-content-commands',
				status: 'waiting',
				provides: [],
				requires: [{ name: 'content', provider: 'content' }, { name: 'sessions', provider: 'sessions' }, { name: 'bookkeeping', provider: 'ledger' }],
				usedBy: [],
			},
			{ id: 'sessions', status: 'loaded', provides: ['sessions'], requires: [], usedBy: ['ui-content-commands'] },
			{ id: 'ledger', status: 'loaded', provides: ['ledger'], requires: [], usedBy: ['ui-content-commands'] },
			{ id: 'mine', status: 'failed', provides: [], requires: [{ name: 'nobody-makes-this' }], usedBy: [] },
		];

		const tree = pluginTree(nodes, 'content');
		assert.match(tree, /^content — off — provides content/, 'the tree starts with the row itself');
		assert.match(tree, /needed by\n  └─ ui-content-commands/, 'then what stands on it');
		assert.match(
			pluginTree(nodes, 'ui-content-commands'),
			/content ← content \(off\)/,
			'a require names the service, the row that provides it, and its state',
		);
		assert.match(pluginTree(nodes, 'mine'), /waits for nobody-makes-this — nobody provides it/, 'and a service nothing provides is named as such');
		assert.match(pluginTree(nodes, 'mine'), /needed by\n  └─ \(none\)/, 'a row nothing depends on says so');
		assert.ok(!pluginTree(nodes, 'mine').includes('requires'), 'a row that needs nothing has nothing to require');
		assert.strictEqual(pluginTree(nodes, 'nope'), '', 'a row that is not there has no tree');

		// The chain, not one hop: a row two rows away still stops with this one.
		const chain = pluginTree(
			[
				{ id: 'a', status: 'loaded', provides: ['a'], requires: [], usedBy: ['b'] },
				{ id: 'b', status: 'loaded', provides: [], requires: [{ name: 'a', provider: 'a' }], usedBy: ['c'] },
				{ id: 'c', status: 'waiting', provides: [], requires: [{ name: 'b', provider: 'b' }], usedBy: [] },
			],
			'a',
		);
		assert.match(chain, /turning this plugin off also stops\n  └─ b, c/, 'the whole chain, not one hop');

		// What the table colours: off, waiting on a service, failed on its own.
		assert.strictEqual(pluginNodeStatus({ enabled: false, loaded: false }), 'off');
		assert.strictEqual(pluginNodeStatus({ enabled: true, loaded: true }), 'loaded');
		assert.strictEqual(pluginNodeStatus({ enabled: true, loaded: false, error: 'pending: waiting for tools' }), 'waiting');
		assert.strictEqual(pluginNodeStatus({ enabled: true, loaded: false, error: 'boom' }), 'failed');
	});

	test('a toggle applies that row on its own, and a row that others inject takes them with it', async () => {
		const kernel = await createTestKernel();
		try {
			const log: string[] = [];
			// A service of a plugin's own: rows that want it declare it.
			class Ledger extends Service {
				constructor(ctx: Context) {
					super(ctx, 'ledger');
				}
			}
			await kernel.ctx.plugin(pluginHost, {
				rows: [{ id: 'provider' }, { id: 'dependent' }, { id: 'independent' }],
				plugins: {
					provider: {
						name: 'provider',
						apply: (ctx: Context) => {
							ctx.plugin(Ledger);
							ctx.effect(() => () => void log.push('unload provider'));
						},
					},
					dependent: { name: 'dependent', inject: ['ledger'], apply: () => void log.push('load dependent') },
					independent: {
						name: 'independent',
						apply: (ctx: Context) => ctx.effect(() => () => void log.push('unload independent')),
					},
				},
			});
			assert.deepStrictEqual(
				kernel.ctx.plugins.state().map((row) => [row.id, row.loaded]),
				[['provider', true], ['dependent', true], ['independent', true]],
			);

			// Turning a row off is that row's business: the surface asking for it — the settings panel, in
			// the real tree — is a row of the same tree and must survive the click.
			await kernel.ctx.plugins.set('provider', { disabled: true });
			const after = kernel.ctx.plugins.state();
			assert.deepStrictEqual(
				after.map((row) => [row.id, row.enabled, row.loaded]),
				[['provider', false, false], ['dependent', true, false], ['independent', true, true]],
				'a row that was turned off takes the rows that inject it with it',
			);
			assert.match(after[1]?.error ?? '', /waiting for ledger/, 'and the row says what it is waiting for');
			assert.deepStrictEqual(log, ['load dependent', 'unload provider'], 'the row that was turned off went, and nothing else did');

			// And it comes back the same way, with the rows that want it.
			await kernel.ctx.plugins.set('provider', { disabled: false });
			assert.deepStrictEqual(
				kernel.ctx.plugins.state().map((row) => [row.id, row.loaded]),
				[['provider', true], ['dependent', true], ['independent', true]],
				'a row that came back brought its dependents back',
			);
			assert.deepStrictEqual(log, ['load dependent', 'unload provider', 'load dependent'], 'so the row was applied again');

			// The host's own write reaches the watcher too, and is not mistaken for someone editing the file.
			await kernel.ctx.plugins.fileChanged(kernel.ctx.plugins.patchFile);
			assert.deepStrictEqual(log, ['load dependent', 'unload provider', 'load dependent'], 'and the list was not applied a second time for it');

			// A file someone else wrote is applied line by line: the row that changed moves, and the rows
			// that did not are left running — an open panel is not collateral of someone's editor.
			writeRow(kernel.ctx.plugins.patchFile, { id: 'independent', disabled: true });
			await kernel.ctx.plugins.fileChanged(kernel.ctx.plugins.patchFile);
			const edited = kernel.ctx.plugins.state();
			assert.strictEqual(edited.find((row) => row.id === 'independent')?.enabled, false, 'the edited row was applied');
			assert.deepStrictEqual(
				edited.map((row) => [row.id, row.loaded]),
				[['provider', true], ['dependent', true], ['independent', false]],
				'and the rows the edit did not mention are exactly where they were',
			);
			assert.deepStrictEqual(
				log,
				['load dependent', 'unload provider', 'load dependent', 'unload independent'],
				'only the edited row was applied, and the rows the edit did not mention were left running',
			);

			// A reload is the blunt one: a plugin's own file may have changed, which no diff can see, so
			// unlike `reconcile()` it may not leave an unedited row running.
			await kernel.ctx.plugins.reload();
			assert.ok(log.includes('unload provider'), 'a reload takes the whole list down and applies it again');
		} finally {
			await kernel.dispose();
		}
	});

	test('a toggle is written where it can be read: the project when trusted, your own list when not', async () => {
		const kernel = await createTestKernel();
		try {
			const library = join(kernel.root, 'ws', '.comonad');
			mkdirSync(library, { recursive: true });
			kernel.host.trusted = () => false;
			await kernel.ctx.plugin(pluginHost, { rows: [{ id: 'probe' }], plugins: { probe: () => void 0 } });
			const plugins = kernel.ctx.plugins;

			// An untrusted workspace's own list is not read *and* not written: the toggle lands in the
			// user's library, which is the list that is read there.
			assert.strictEqual(plugins.projectFile, join(library, 'cordis.yml'));
			assert.strictEqual(plugins.patchFile, plugins.userFile);
			await plugins.set('probe', { disabled: true });
			assert.deepStrictEqual(readRows(plugins.userFile).map((row) => [row.id, row.disabled]), [['probe', true]]);
			assert.ok(!existsSync(plugins.projectFile), 'nothing was written into the workspace');
			assert.strictEqual(plugins.state().find((row) => row.id === 'probe')?.loaded, false, 'and the list was applied again');

			// Once the workspace is trusted, a row the project declares is toggled in the project.
			kernel.host.trusted = () => true;
			assert.strictEqual(plugins.patchFile, plugins.projectFile);
			writeRow(plugins.projectFile, { id: 'probe' });
			await plugins.set('probe', { disabled: false });
			assert.deepStrictEqual(readRows(plugins.projectFile).map((row) => [row.id, row.disabled]), [['probe', false]]);
			assert.strictEqual(plugins.state().find((row) => row.id === 'probe')?.loaded, true);

		} finally {
			await kernel.dispose();
		}
	});

	test('a toggle of an installed row is written back to your list, not copied into the project', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.host.trusted = () => true;
			const userList = join(kernel.root, 'home', '.comonad');
			const projectList = join(kernel.root, 'ws', '.comonad');
			mkdirSync(userList, { recursive: true });
			writeFileSync(join(userList, 'delta.js'), `module.exports = { apply: () => void 0 };`);
			writeRow(join(userList, 'cordis.yml'), { id: 'delta', name: './delta.js' });
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			const plugins = kernel.ctx.plugins;
			await plugins.set('delta', { disabled: true });
			assert.deepStrictEqual(readRows(join(userList, 'cordis.yml')).map((row) => [row.id, row.disabled]), [['delta', true]]);
			assert.ok(!existsSync(join(projectList, 'cordis.yml')), 'nothing was written into the project');
		} finally {
			await kernel.dispose();
		}
	});

	test('a row named by a file of your own is read from your folder, even when a project toggles it', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.host.trusted = () => true;
			const userList = join(kernel.root, 'home', '.comonad');
			const projectList = join(kernel.root, 'ws', '.comonad');
			mkdirSync(userList, { recursive: true });
			writeFileSync(join(userList, 'delta.js'), `module.exports = { apply: () => void 0 };`);
			writeRow(join(userList, 'cordis.yml'), { id: 'delta', name: './delta.js' });
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			const plugins = kernel.ctx.plugins;
			assert.strictEqual(plugins.state().find((row) => row.id === 'delta')?.loaded, true);

			// The project only says on or off: the name stays with the list that declared it, so the path is
			// read from the user's folder rather than the project's.
			await plugins.set('delta', { disabled: true });
			await plugins.set('delta', { disabled: false });
			assert.ok(!existsSync(join(projectList, 'cordis.yml')), 'the project is not written for a row it does not declare');
			assert.deepStrictEqual(
				readRows(join(userList, 'cordis.yml')).map((row) => [row.id, row.name, row.disabled]),
				[['delta', './delta.js', false]],
			);
			assert.strictEqual(plugins.state().find((row) => row.id === 'delta')?.loaded, true, 'and the row still loads');
		} finally {
			await kernel.dispose();
		}
	});

	test('a row may name its plugin by an absolute path or by ~/, and both are read as files', async () => {
		const kernel = await createTestKernel();
		const home = process.env.HOME;
		try {
			kernel.host.trusted = () => true;
			const userList = join(kernel.root, 'home', '.comonad');
			const elsewhere = join(kernel.root, 'elsewhere');
			mkdirSync(userList, { recursive: true });
			mkdirSync(elsewhere, { recursive: true });
			writeFileSync(join(elsewhere, 'abs.js'), `module.exports = { apply: () => void 0 };`);
			writeFileSync(join(kernel.root, 'home', 'tilde.js'), `module.exports = { apply: () => void 0 };`);
			// `~` is the user's home folder, which the test points at its own root for the duration.
			process.env.HOME = join(kernel.root, 'home');
			writeRow(join(userList, 'cordis.yml'), { id: 'abs', name: join(elsewhere, 'abs.js') });
			writeRow(join(userList, 'cordis.yml'), { id: 'tilde', name: '~/tilde.js' });
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			const plugins = kernel.ctx.plugins;
			assert.deepStrictEqual(
				plugins.state().filter((row) => ['abs', 'tilde'].includes(row.id)).map((row) => [row.id, row.loaded, row.error]),
				[['abs', true, undefined], ['tilde', true, undefined]],
			);
			// The list shows where a file is by the same rule: `~/` inside the home folder, absolute outside it.
			assert.deepStrictEqual(
				plugins.state().filter((row) => ['abs', 'tilde'].includes(row.id)).map((row) => row.target),
				[join(elsewhere, 'abs.js'), '~/tilde.js'],
			);
		} finally {
			if (home === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = home;
			}
			await kernel.dispose();
		}
	});

	test('a relative name in a project list is read from the project folder, and a missing file is reported', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.host.trusted = () => true;
			const userList = join(kernel.root, 'home', '.comonad');
			const projectList = join(kernel.root, 'ws', '.comonad');
			mkdirSync(userList, { recursive: true });
			mkdirSync(projectList, { recursive: true });
			writeFileSync(join(userList, 'delta.js'), `module.exports = { apply: () => void 0 };`);
			writeRow(join(userList, 'cordis.yml'), { id: 'delta', name: './delta.js' });
			// The same relative path, written in the project: there is no `delta.js` beside it.
			writeRow(join(projectList, 'cordis.yml'), { id: 'delta', name: './delta.js' });
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			const delta = kernel.ctx.plugins.state().find((row) => row.id === 'delta');
			assert.strictEqual(delta?.loaded, false);
			assert.ok(delta?.error?.includes(join(projectList, 'delta.js')), 'the error names the file the project asked for');
		} finally {
			await kernel.dispose();
		}
	});

	test('a row mounted while the tree is still being applied is up by the time the list says so', async () => {
		const kernel = await createTestKernel();
		try {
			// The shape of Comonad's own activation: the application's `apply` mounts the plugin host, and
			// the host mounts the rows — so a row is created while its own parent fiber is still loading.
			class Library extends Service {
				constructor(ctx: Context) {
					super(ctx, 'library');
				}
			}
			let rows: PluginState[] = [];
			await kernel.ctx.plugin(async function app(ctx: Context) {
				await ctx.plugin(pluginHost, {
					rows: [{ id: 'content' }],
					plugins: {
						content: async (row: Context) => {
							await row.plugin(Library);
						},
					},
				});
				rows = (ctx.get('plugins') as Plugins).state();
			});
			assert.deepStrictEqual(
				rows.map((row) => [row.id, row.loaded, row.error]),
				[['content', true, undefined]],
				'a row that has loaded is not reported as loading',
			);
			assert.ok(kernel.ctx.get('library'), 'and what it provided is there');
		} finally {
			await kernel.dispose();
		}
	});

	test('a plugin that cannot be loaded is reported rather than fatal', async () => {
		const kernel = await createTestKernel();
		try {
			const library = join(kernel.root, 'ws', '.comonad');
			mkdirSync(library, { recursive: true });
			writeRow(join(library, 'cordis.yml'), { id: 'missing', name: './not-there.js' });
			await kernel.ctx.plugin(pluginHost, { rows: [{ id: 'good' }], plugins: { good: () => void 0 } });
			const plugins = kernel.ctx.plugins;
			const state = new Map(plugins.state().map((row) => [row.id, row]));
			assert.match(state.get('missing')?.error ?? '', /no plugin at/);
			assert.strictEqual(state.get('missing')?.loaded, false);
			assert.strictEqual(state.get('good')?.loaded, true, 'the rest of the tree is mounted anyway');
		} finally {
			await kernel.dispose();
		}
	});

	test('a plugin is installed by copying its folder and writing a row, and it requires the host’s modules', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			// What a plugin author hands over: a folder with a manifest and its build, requiring the
			// modules a plugin is loaded *with* rather than carrying a copy of them.
			const source = join(kernel.root, 'download', 'mine');
			mkdirSync(join(source, 'dist'), { recursive: true });
			writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'mine', main: './dist/index.js', comonad: { plugin: true } }));
			writeFileSync(
				join(source, 'dist', 'index.js'),
				[
					"const { Service } = require('cordis');",
					'class Ledger extends Service {',
					"	constructor(ctx) { super(ctx, 'ledger'); this.rows = []; }",
					'}',
					'module.exports = function plugin(ctx) { ctx.plugin(Ledger); };',
					'module.exports.inject = [];',
				].join('\n'),
			);

			const state = await kernel.ctx.plugins.install(source);
			const row = state.find((entry) => entry.id === 'mine');
			assert.ok(row, 'the row is part of the list now');
			assert.strictEqual(row?.loaded, true, 'and it is loaded: `install` applies the list again');
			assert.ok(kernel.ctx.get('ledger'), 'its service came up, from the host’s own cordis');
			// The two things an install does, both visible on disk: the files, and the row.
			assert.ok(existsSync(join(kernel.ctx.plugins.library, 'mine', 'dist', 'index.js')), 'the folder is copied into the library');
			assert.ok(existsSync(join(kernel.ctx.plugins.library, 'node_modules', 'cordis', 'package.json')), 'and the modules it requires are lent beside it');
			const written = readRows(join(kernel.host.home(), '.comonad', 'cordis.yml'));
			assert.deepStrictEqual(written.map((entry) => [entry.id, entry.name]), [['mine', './plugins/mine/dist/index.js']], 'the row names the copy in your library');

			// Turning the row off is what the tab writes — a disable, not a delete.
			await kernel.ctx.plugins.set('mine', { disabled: true });
			assert.strictEqual(kernel.ctx.get('ledger'), undefined, 'a disabled row provides nothing');
		} finally {
			await kernel.dispose();
		}
	});

	test('uninstalling a plugin undoes the install: the row goes, the folder goes, the plugin with it', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			const source = join(kernel.root, 'download', 'mine');
			mkdirSync(join(source, 'dist'), { recursive: true });
			writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'mine', main: './dist/index.js', comonad: { plugin: true } }));
			writeFileSync(
				join(source, 'dist', 'index.js'),
				[
					"const { Service } = require('cordis');",
					'class Ledger extends Service {',
					"	constructor(ctx) { super(ctx, 'ledger'); }",
					'}',
					'module.exports = function plugin(ctx) { ctx.plugin(Ledger); };',
					'module.exports.inject = [];',
				].join('\n'),
			);
			await kernel.ctx.plugins.install(source);
			assert.ok(kernel.ctx.get('ledger'), 'the install brought the service up');

			// What the confirmation names before anything is deleted: the folder an install copied.
			assert.strictEqual(kernel.ctx.plugins.installedDirOf('mine'), join(kernel.ctx.plugins.library, 'mine'));

			const states = await kernel.ctx.plugins.uninstall('mine');
			assert.ok(!states.some((entry) => entry.id === 'mine'), 'the row is gone from the list');
			assert.strictEqual(kernel.ctx.get('ledger'), undefined, 'and the plugin is disposed with it');
			assert.ok(!existsSync(join(kernel.ctx.plugins.library, 'mine')), 'the folder it was copied into is deleted');
			assert.deepStrictEqual(readRows(join(kernel.host.home(), '.comonad', 'cordis.yml')), [], 'the row is gone from your cordis.yml');
			assert.ok(existsSync(join(kernel.ctx.plugins.library, 'node_modules', 'cordis', 'package.json')), 'the modules lent to plugins stay');

			// A row of yours, whose code is not a copy in the library: the row goes, the file stays.
			const workspace = join(kernel.root, 'ws', '.comonad');
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, 'mine.js'), `module.exports = { name: 'hand', apply: () => void 0 };`);
			writeRow(join(workspace, 'cordis.yml'), { id: 'hand', name: './mine.js' });
			await kernel.ctx.plugins.reconcile();
			assert.strictEqual(kernel.ctx.plugins.installedDirOf('hand'), undefined, 'nothing of it was ever installed');
			await kernel.ctx.plugins.uninstall('hand');
			assert.deepStrictEqual(kernel.ctx.plugins.state(), [], 'the row is gone from the list');
			assert.deepStrictEqual(readRows(join(workspace, 'cordis.yml')), [], 'and from the project’s own yml');
			assert.ok(existsSync(join(workspace, 'mine.js')), 'but the file it loaded is yours and stays');
		} finally {
			await kernel.dispose();
		}
	});

	test('disposing one DSH row preserves another host and the last disposal unregisters aliases', async () => {
		const first = await createTestKernel();
		const second = await createTestKernel();
		const caller = createRequire(join(second.root, 'caller.cjs'));
		try {
			const left = await first.ctx.plugin(harnessCompat);
			const right = await second.ctx.plugin(harnessCompat);
			assert.strictEqual(caller('@deepseek-ai/cordis').Service, Service);
			await left.dispose();
			assert.ok(harnessAliases().length > 0);
			assert.ok(harnessAliases().every(row => row.cjs.startsWith(second.root)));
			assert.strictEqual(caller('@deepseek-ai/dsh-tools').defineTool('test'), 'test');
			assert.throws(() => caller('@deepseek-ai/unsupported-private-api'), /Cannot find module/);
			await right.dispose();
			assert.deepStrictEqual(harnessAliases(), []);
			assert.throws(() => caller('@deepseek-ai/dsh-brand'), /Cannot find module/);
		} finally {
			await first.dispose();
			await second.dispose();
		}
	});

	test('a harness plugin runs as written: its imports resolve, its hooks fire, its tools register', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true } });
		try {
			const library = join(kernel.root, 'ws', '.comonad');
			mkdirSync(library, { recursive: true });
			// An ES module plugin, imports and all, as the harness cookbook writes one.
			writeFileSync(
				join(library, 'policy.mjs'),
				[
					"import { Service } from '@deepseek-ai/cordis';",
					"import { defineTool } from '@deepseek-ai/dsh-tools';",
					'',
					"export const name = 'policy';",
					"export const inject = ['tools'];",
					'',
					'class Ledger extends Service {',
					"\tconstructor(ctx) { super(ctx, 'ledger'); this.calls = []; }",
					'}',
					'',
					'export function apply(ctx) {',
					'\tctx.plugin(Ledger);',
					"\tctx.on('tools/pre-execute', (exec, next) =>",
					"\t\texec.name === 'write_file' && String(exec.arguments?.path ?? '').endsWith('sealed.txt')",
					"\t\t\t? { kind: 'deny', reason: 'sealed.txt is sealed by the policy plugin' }",
					'\t\t\t: next(),',
					'\t);',
					'\tctx.tools.register(defineTool({',
					"\t\tname: 'harness_echo',",
					"\t\tdescription: 'Echo a value back.',",
					'\t\tparameters: { type: "object", properties: { value: { type: "string" } } },',
					'\t\toutput: { schema: { type: "string" } },',
					'\t\texecute: async (args) => ({ echoed: args.value }),',
					'\t}));',
					'}',
					'',
				].join('\n'),
			);
			// A CommonJS plugin, which resolves by `require`, through the other half of the redirection.
			writeFileSync(
				join(library, 'ledger.cjs'),
				[
					"const { Service } = require('@deepseek-ai/cordis');",
					'',
					'module.exports = {',
					"\tname: 'ledger',",
					"\tinject: ['tools'],",
					'\tapply(ctx) {',
					'\t\tconst seen = [];',
					'\t\tclass Book extends Service { constructor(ctx) { super(ctx, "book"); this.seen = seen; } }',
					'\t\tctx.plugin(Book);',
					"\t\t// The listener keeps the array it owns: reading the service back needs an inject of its own.",
					"\t\tctx.on('tools/result', (exec, result) => seen.push(`${exec.name}:${result.isError}`));",
					'\t},',
					'};',
					'',
				].join('\n'),
			);
			writeRow(join(library, 'cordis.yml'), { id: 'policy', name: './policy.mjs' });
			writeRow(join(library, 'cordis.yml'), { id: 'ledger', name: './ledger.cjs' });

			writeFileSync(join(kernel.host.workspace(), 'sealed.txt'), 'original\n');
			await kernel.ctx.plugin(pluginHost, {
				rows: [{ id: 'harness', config: { shimDirectory: join(kernel.root, 'shims') } }],
				plugins: { harness: harnessCompat },
			});
			const plugins = kernel.ctx.plugins;
			assert.deepStrictEqual(
				plugins.state().map((state) => [state.id, state.loaded]),
				[['harness', true], ['policy', true], ['ledger', true]],
				`both plugins loaded, and the shims were in place before their first import ran — ${JSON.stringify(plugins.state().filter((state) => !state.loaded))}`,
			);
			assert.deepStrictEqual(
				harnessAliases().map((alias) => alias.name),
				['@deepseek-ai/cordis', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-brand', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-llm'],
			);
			// The services the plugins built are real services, which they are only if `Service` was ours.
			assert.strictEqual((kernel.ctx.get('ledger') as { constructor: { name: string } } | undefined)?.constructor.name, 'Ledger');
			assert.strictEqual((kernel.ctx.get('book') as { constructor: { name: string } } | undefined)?.constructor.name, 'Book');

			let told = '';
			useFakeModel(kernel, {
				name: 'caller',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'tool') {
						told = last.content;
						return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
					}
					const asked = request.messages.filter(
						(message) => message.role === 'user' && !message.content.startsWith('Runtime state for this turn'),
					).length;
					const call: ToolCall =
						asked === 1
							? { id: 'w', name: 'write_file', arguments: JSON.stringify({ path: 'sealed.txt', content: 'hacked\n' }) }
							: { id: 'e', name: 'harness_echo', arguments: JSON.stringify({ value: 'hi' }) };
					return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(fsTools);
			const turn = await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'write it', surface: 'test' });
			assert.strictEqual(readFileSync(join(kernel.host.workspace(), 'sealed.txt'), 'utf8'), 'original\n', 'the policy plugin refused the write');
			assert.ok(
				/sealed by the policy plugin/.test(told),
				`the model reads the plugin's reason: told=${JSON.stringify(told)} turn=${JSON.stringify(turn)} transcript=${JSON.stringify(
					kernel.ctx.sessions.require(turn.sessionId).transcript.map((message) => `${message.role}:${message.content.slice(0, 80)}`),
				)}`,
			);

			await kernel.ctx.agent.runTurn({ sessionId: kernel.sessionId, text: 'echo it', surface: 'test' });
			assert.ok(/echoed/.test(told), `a tool from a harness definition answers as JSON text: ${told}`);
			assert.deepStrictEqual(
				(kernel.ctx.get('book') as { seen: string[] }).seen,
				['write_file:true', 'harness_echo:false'],
				'a plugin that only imports and observes saw every settled call',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('a custom role mode is only an input that narrows its capabilities', async () => {
		const kernel = await createTestKernel();
		try {
			const dir = join(kernel.host.workspace(), '.comonad', 'agents');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'narrow.md'), '---\nmode: ro\ncapabilities: [ro, rw, shell_ro]\n---\nNarrow role.');
			await kernel.ctx.catalog.reload();
			const role = kernel.ctx.catalog.agents.find((agent) => agent.id === 'narrow');
			assert.ok(role);
			assert.deepStrictEqual(role.capabilities, ['ro', 'shell_ro'], 'rw is outside the ro ceiling');
			assert.ok(!('workMode' in role), 'the role stores capabilities, not the input mode');
		} finally {
			await kernel.dispose();
		}
	});
});
