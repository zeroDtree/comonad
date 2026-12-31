// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { suite, test, type TestContext } from 'node:test';
import { compileFunction } from 'node:vm';
import type {} from '@comonad/harness';
import type { CommandSpec } from '@comonad/harness/host';
import type { InputBoxOptions, QuickPickOptions } from 'vscode';

const importFromApp = createRequire(join(process.cwd(), 'package.json'));
const { buildSync } = importFromApp('esbuild') as typeof import('esbuild');
const { createTestKernel } = importFromApp('@comonad/harness/testing') as typeof import('@comonad/harness/testing');
const { providerSecretKey, workspaceProviderSecretKey } = importFromApp('@comonad/model') as typeof import('@comonad/model');

// Exercise actual registration and cross-command awaits. Only the native UI and model list are simulated.
const load = compileFunction(buildSync({
	stdin: { contents: [
		"export { settingsPanel } from './src/ui/settings-panel';",
		"export { repairModelKey } from './src/ui/model-setup';",
		"export { controls } from './src/ui/status';",
		"export { palette } from './src/ui/palette';",
		"export { slashCommands } from './src/ui/slash';",
		"export { registerCommand } from './src/ui/register';",
	].join('\n'), resolveDir: process.cwd() },
	bundle: true, platform: 'node', packages: 'external', format: 'cjs', write: false,
}).outputFiles[0].text, ['require', 'module']);

const endpoint = 'https://catalog.invalid/v1';
const existing = { id: 'deepseek', model: 'first', base: endpoint };
const configured = { providers: { deepseek: existing }, model: 'deepseek:first' };
const preset = { providerId: 'deepseek', model: 'org/new:latest' };
interface Pick { id?: string; use?: string; name?: string; label: string }

async function fixture(t: TestContext, config: Record<string, unknown> = {}) {
	const kernel = await createTestKernel({ config: { providers: {}, ...config } });
	t.after(() => kernel.dispose());
	const { host, ctx } = kernel;
	const commands = new Map<string, (...args: unknown[]) => Promise<unknown>>();
	const slash = new Map<string, CommandSpec>();
	const visits: unknown[][] = [];
	const prompts: InputBoxOptions[] = [];
	const menus: { rows: Pick[]; options: QuickPickOptions }[] = [];
	const inputs: (string | undefined)[] = [];
	const choices: (string | undefined)[] = [];
	const notices: string[] = [];
	const warnings: string[] = [];
	const dialogs: { modal?: boolean; detail?: string }[] = [];
	const errors: string[] = [];
	const list = { models: [{ id: preset.model }], ids: [preset.model], error: '' };
	const probe = t.mock.method(ctx.model, 'probeProvider', async () => list);
	const keys = t.mock.method(host, 'setSecret');
	const run = async (name: string, ...args: unknown[]) => {
		const command = commands.get('comonad.' + name);
		assert.ok(command, `missing registration: ${name}`);
		return command(...args);
	};
	const hooks = {
		onPick: (_options: QuickPickOptions) => {},
		onInput: (_options: InputBoxOptions) => {},
		onWarning: (): string | undefined | Promise<string | undefined> => choices.shift(),
	};
	const shell = {
		QuickPickItemKind: { Separator: -1 },
		commands: {
			registerCommand: (id: string, handler: (...args: unknown[]) => Promise<unknown>) => commands.set(id, handler),
			executeCommand: (id: string, ...args: unknown[]) => {
				if (id === 'comonad.pickModel' || id === 'comonad.configureModel') {
					return commands.get(id)!(...args);
				}
				visits.push([id, ...args]);
			},
		},
		window: {
			showQuickPick: (rows: Pick[], options: QuickPickOptions) => {
				menus.push({ rows, options });
				hooks.onPick(options);
				const choice = choices.shift();
				if (choice === undefined) {
					return;
				}
				const picked = rows.find(row => [row.use, row.id, row.name, row.label].includes(choice));
				assert.ok(picked, `No “${choice}” on ${options.title}`);
				return picked;
			},
			showInputBox: (options: InputBoxOptions) => {
				prompts.push(options);
				hooks.onInput(options);
				return inputs.shift();
			},
			showInformationMessage: (text: string) => { notices.push(text); },
			showWarningMessage: (text: string, options?: { modal?: boolean; detail?: string }) => {
				warnings.push(text);
				dialogs.push(options ?? {});
				return hooks.onWarning();
			},
			showErrorMessage: (text: string) => { errors.push(text); },
		},
	};
	const loaded: { exports?: any } = {};
	load((id: string) => id === 'vscode' ? shell : importFromApp(id), loaded);
	const context = {
		host, settings: ctx.settings, model: ctx.model, sessions: ctx.sessions, agent: ctx.agent, tools: ctx.tools, usage: ctx.usage,
		effect: (start: () => void) => start(), on: () => {},
		commands: { register: (spec: CommandSpec) => slash.set(spec.name, spec) },
	};
	const api = loaded.exports;
	api.settingsPanel(context);
	api.controls(context);
	api.palette(context);
	api.slashCommands(context);
	const invoke = async (command: string, args = '') => {
		const output: string[] = [];
		const outcome = await slash.get(command)!.run(args, { markdown: line => output.push(line), progress: () => {} });
		if (outcome.result) {
			output.push(outcome.result);
		}
		return output.join('\n');
	};
	return {
		host, ctx, run, invoke, menus, prompts, inputs, choices, errors, notices, warnings, dialogs, hooks, visits, keys, probe, list,
		repair: (model: string, sessionId?: string | null) => api.repairModelKey(context, model, sessionId),
		register: (id: string, handler: () => unknown) => api.registerCommand(context, 'comonad.' + id, handler),
	};
}

suite('Provider setup', () => {
	test('cancelling a credential prompt or the final choice leaves the provider, key, chat and defaults alone', async t => {
		const f = await fixture(t);
		f.inputs.push(endpoint, undefined);
		await f.run('configureModel', preset);
		assert.equal(f.probe.mock.callCount(), 0);
		f.inputs.push(endpoint, 'fixture-only');
		await f.run('configureModel', preset);
		assert.equal(f.probe.mock.callCount(), 1);
		assert.equal(f.menus.at(-1)?.rows[0]?.use, 'default');
		assert.deepEqual(f.errors, []);
		assert.deepEqual(f.host.writes, []);
		assert.equal(f.keys.mock.callCount(), 0);
		assert.equal(f.ctx.sessions.active(), undefined);
	});

	test('first provider can set the Workspace default explicitly, with no key in the file or feedback', async t => {
		const f = await fixture(t);
		f.inputs.push(endpoint, 'fixture-only');
		f.choices.push('default');
		await f.run('configureModel', preset);
		assert.deepEqual(f.errors, []);
		assert.equal(f.host.workspaceValues.model, 'deepseek:org/new:latest');
		assert.equal(f.host.values.model, 'auto');
		assert.equal(await f.host.secret(workspaceProviderSecretKey(f.host.workspace(), endpoint)), 'fixture-only');
		assert.equal(await f.host.secret(providerSecretKey(endpoint)), undefined);
		assert.doesNotMatch(JSON.stringify([f.host.writes, f.notices, f.warnings]), /fixture-only|connected/i);
		assert.match(f.notices.join(' '), /Workspace default/);
	});

	test('manual fallback after listing fails keeps an existing default and never copies an inherited key', async t => {
		const f = await fixture(t, { model: 'other:keep' });
		await f.host.setSecret(providerSecretKey(endpoint), 'inherited-only');
		f.list.error = 'raw error with sensitive details';
		f.choices.push('workspace', 'deepseek', '', 'provider');
		f.inputs.push('lab', endpoint, '', 'manual/one:tag');
		await f.run('configureModel', { scope: 'workspace' });
		assert.deepEqual(f.errors, []);
		assert.equal(f.menus.at(-1)?.rows[0]?.use, 'provider');
		assert.match(f.menus.at(-1)?.options.placeHolder ?? '', /listing failed/);
		assert.equal(f.ctx.settings.get().providers.lab?.model, 'manual/one:tag');
		assert.equal(f.ctx.settings.get().model, 'other:keep');
		assert.equal(f.host.workspaceValues.model, undefined);
		assert.equal(f.probe.mock.calls[0]?.arguments[0]?.origin, 'workspace');
		assert.equal(f.probe.mock.calls[0]?.arguments[1], undefined);
		assert.equal(await f.host.secret(workspaceProviderSecretKey(f.host.workspace(), endpoint)), undefined);
		assert.match(f.notices.join(' '), /saved.*listing failed.*Retry/);
		assert.doesNotMatch(f.notices.join(' '), /connected|raw error|inherited-only/i);
	});

	test('only-this-chat on a blank composer creates exactly one session and leaves defaults intact', async t => {
		const f = await fixture(t);
		f.inputs.push(endpoint, 'fixture-only');
		f.choices.push('session');
		const result = await f.run('configureModel', { ...preset, sessionId: null, scope: 'user' }) as { createdSessionId: string };
		assert.deepEqual(f.errors, []);
		assert.ok(result?.createdSessionId);
		assert.equal(result.createdSessionId, f.ctx.sessions.active()?.id);
		assert.equal(f.ctx.settings.get(f.ctx.sessions.active()).model, 'deepseek:org/new:latest');
		assert.equal(f.ctx.settings.get().model, 'auto');
		assert.equal(f.ctx.sessions.active()?.transcript.length, 0);
		assert.deepEqual(f.host.writes.map(row => row.key), ['providers']);
	});

	test('stale setup rows reuse a configured alias without replacing the provider or its model', async t => {
		const f = await fixture(t, { providers: { lab: { ...existing, id: 'lab', provider: 'deepseek' } } });
		await f.host.setSecret(providerSecretKey(endpoint), 'fixture-only');
		const chat = f.ctx.sessions.create(f.ctx.agent.policyFor());
		f.choices.push('session');
		await f.run('configureModel', { ...preset, sessionId: chat.id });
		assert.deepEqual(f.errors, []);
		assert.equal(f.ctx.settings.get(f.ctx.sessions.active()).model, 'lab:org/new:latest');
		assert.equal(f.ctx.settings.get().providers.lab?.model, 'first');
		assert.deepEqual(f.host.writes, []);
		assert.equal(f.probe.mock.callCount(), 0);
	});

	test('the local path hands off without creating a workspace provider', async t => {
		const f = await fixture(t);
		f.choices.push('local');
		await f.run('configureModel');
		assert.deepEqual(f.errors, []);
		assert.deepEqual(f.visits, [['comonad.openLocalModelSettings']]);
		assert.deepEqual(f.host.writes, []);
		assert.deepEqual(f.prompts, []);
	});

	test('a switch before confirmation stops all writes, even when the wizard started in a blank chat', async t => {
		const f = await fixture(t);
		f.inputs.push(endpoint, 'fixture-only');
		f.choices.push('session');
		f.hooks.onPick = () => { f.ctx.sessions.create(f.ctx.agent.policyFor()); };
		await f.run('configureModel', { ...preset, sessionId: null });
		assert.match(f.errors.join(' '), /active chat changed/);
		assert.deepEqual(f.host.writes, []);
		assert.equal(f.keys.mock.callCount(), 0);
	});

	test('a provider added concurrently aborts the probe before the supplied key leaves the prompt', async t => {
		const f = await fixture(t);
		f.inputs.push(endpoint, 'fixture-only');
		f.choices.push('default');
		f.hooks.onInput = options => {
			if (options.password) {
				f.host.workspaceValues.providers = { deepseek: { ...existing, base: 'https://changed.invalid/api' } };
			}
		};
		await f.run('configureModel', preset);
		assert.match(f.errors.join(' '), /provider changed/);
		assert.equal(f.probe.mock.callCount(), 0);
		assert.equal(f.keys.mock.callCount(), 0);
		assert.deepEqual(f.host.writes, []);
	});

	test('a masked User provider cannot be selected in place of a distinct Workspace endpoint', async t => {
		const f = await fixture(t);
		f.host.workspaceValues.providers = { deepseek: { ...existing, base: 'https://project.invalid/v1' } };
		f.ctx.sessions.create(f.ctx.agent.policyFor());
		f.inputs.push(endpoint, '');
		f.choices.push('provider');
		await f.run('configureModel', { ...preset, scope: 'user' });
		assert.deepEqual(f.errors, []);
		assert.ok(!f.menus.at(-1)?.rows.some(row => row.use === 'session'));
		assert.equal(f.menus.at(-1)?.rows[0]?.use, 'provider');
		assert.equal(f.ctx.settings.getForScope('user').providers.deepseek?.base, endpoint);
		assert.equal(f.ctx.settings.get().providers.deepseek?.base, 'https://project.invalid/v1');
		assert.equal(f.ctx.settings.get().model, 'auto');
	});

	test('a failed key write reports the partial save and keeps sensitive details out of feedback', async t => {
		const f = await fixture(t);
		t.mock.method(f.host, 'setSecret', async (_id: string, key: string) => { throw new Error(key); });
		f.inputs.push(endpoint, 'fixture-only');
		f.choices.push('provider');
		assert.equal(await f.run('configureModel', preset), undefined);
		assert.match(f.errors.join(' '), /saved.*API key could not be stored/);
		assert.doesNotMatch(f.errors.join(' '), /fixture-only/);
		assert.equal(f.ctx.settings.get().providers.deepseek?.base, endpoint);
		assert.deepEqual(f.notices, []);
	});

	test('switching chats during storage leaves the newly active chat untouched', async t => {
		const f = await fixture(t);
		const first = f.ctx.sessions.create(f.ctx.agent.policyFor());
		const write = f.host.setSecret;
		t.mock.method(f.host, 'setSecret', async (id: string, key: string) => {
			await write(id, key);
			f.ctx.sessions.create(f.ctx.agent.policyFor());
		});
		f.inputs.push(endpoint, 'fixture-only');
		f.choices.push('session');
		await f.run('configureModel', { ...preset, sessionId: first.id });
		assert.deepEqual(f.errors, []);
		assert.notEqual(f.ctx.sessions.active()?.id, first.id);
		assert.equal(f.ctx.settings.get(f.ctx.sessions.active()).model, 'auto');
		assert.equal(f.ctx.settings.get(first).model, 'auto');
		assert.match(f.warnings.join(' '), /Provider saved.*selection was kept/);
	});
});

suite('Resuming from the command palette and /resume', () => {
	async function paused(t: TestContext) {
		const f = await fixture(t, configured);
		const session = f.ctx.sessions.create(f.ctx.agent.policyFor());
		const payload = { kind: 'model', phase: 'run', outcome: 'unknown', message: 'private model details' };
		session.cursor = { node: 'model', payload, step: 1, state: { private: 'hidden context' } };
		const resume = t.mock.method(f.ctx.agent, 'resume', async (sessionId: string) => ({ sessionId, text: 'resumed' }));
		return { ...f, session, payload, resume };
	}

	test('an unknown model outcome requires a modal decision without exposing the suspended request', async t => {
		const f = await paused(t);
		assert.match(await f.invoke('status'), /may have received.*asks before retrying/);
		assert.match(await f.invoke('resume'), /Retry cancelled/);
		assert.equal(f.resume.mock.callCount(), 0);
		assert.equal(f.dialogs[0]?.modal, true);
		assert.match(f.dialogs[0]?.detail ?? '', /unknown.*twice/);
		assert.doesNotMatch(JSON.stringify([f.warnings, f.dialogs]), /private model details|hidden context/);
		f.choices.push('Retry request');
		assert.equal(await f.invoke('resume'), 'resumed');
		assert.equal(f.resume.mock.callCount(), 1);
		assert.equal(f.resume.mock.calls[0]?.arguments[0], f.session.id);
	});

	test('a concurrent palette action shares the pending confirmation and cannot dispatch another request', async t => {
		const f = await paused(t);
		let confirm!: (choice: string) => void;
		const decision = new Promise<string>(resolve => { confirm = resolve; });
		f.hooks.onWarning = () => decision;
		const pending = f.invoke('resume');
		await f.run('resumeTurn');
		assert.equal(f.dialogs.length, 1);
		assert.match(f.notices[0] ?? '', /already being resumed/);
		assert.equal(f.resume.mock.callCount(), 0);
		confirm('Retry request');
		assert.equal(await pending, 'resumed');
		assert.equal(f.resume.mock.callCount(), 1);
	});

	test('a changed session or replacement pause invalidates the original confirmation', async t => {
		const f = await paused(t);
		f.hooks.onWarning = () => {
			f.ctx.sessions.create(f.ctx.agent.policyFor());
			return 'Retry request';
		};
		assert.equal(await f.invoke('resume'), '');
		f.ctx.sessions.setActive(f.session.id);
		f.hooks.onWarning = () => {
			f.session.cursor = { ...f.session.cursor!, step: 2 };
			return 'Retry request';
		};
		await f.run('resumeTurn');
		assert.match(f.notices.join(' '), /suspended turn changed/);
		assert.equal(f.resume.mock.callCount(), 0);
	});

	test('a known unsent request and an approval use their original resume path', async t => {
		const f = await paused(t);
		f.payload.outcome = 'not-sent';
		assert.match(await f.invoke('status'), /request was not sent/);
		await f.run('resumeTurn');
		assert.deepEqual(f.notices, ['resumed']);
		f.session.cursor!.payload = [];
		assert.match(await f.invoke('status'), /awaiting approval/);
		assert.equal(await f.invoke('resume'), 'resumed');
		assert.equal(f.resume.mock.callCount(), 2);
		assert.deepEqual(f.warnings, []);
	});

	test('a response received after switching chats is not printed in the new chat', async t => {
		const f = await paused(t);
		f.choices.push('Retry request');
		f.resume.mock.mockImplementation(async (sessionId: string) => {
			f.ctx.sessions.create(f.ctx.agent.policyFor());
			return { sessionId, text: 'prior chat answer' };
		});
		assert.equal(await f.invoke('resume'), '');
		assert.equal(f.resume.mock.callCount(), 1);
		assert.deepEqual(f.notices, []);
	});
});

suite('Model and policy commands', () => {
	test('registered commands return asynchronous results and report failures once', async t => {
		const f = await fixture(t);
		f.register('answer', async () => 42);
		f.register('problem', () => { throw new Error('test failure'); });
		assert.equal(await f.run('answer'), 42);
		assert.equal(await f.run('problem'), undefined);
		assert.deepEqual(f.errors, ['Comonad: test failure']);
	});

	test('missing-key repair targets the resolved local id or remote endpoint owner, with no new provider', async t => {
		const f = await fixture(t, configured);
		const chat = f.ctx.sessions.create(f.ctx.agent.policyFor());
		await f.repair('local/desktop:org/model', chat.id);
		await f.repair('remote/deepseek:org/model', chat.id);
		f.host.workspaceValues.providers = { deepseek: { ...existing, base: 'https://project.invalid/api' } };
		await f.repair('auto', chat.id);
		assert.deepEqual(f.visits, [
			['comonad.openLocalModelSettings', 'desktop'],
			...['user', 'workspace'].map(scope => ['comonad.openSettings', scope, {
				tab: 'models', field: 'pe-set-key', providerId: 'deepseek', sessionId: chat.id,
			}]),
		]);
		assert.deepEqual(f.host.writes, []);
	});

	test('/model waits for the chat override and /model default updates only the inherited default', async t => {
		const f = await fixture(t, configured);
		const chat = f.ctx.sessions.create(f.ctx.agent.policyFor());
		await f.host.setSecret(providerSecretKey(endpoint), 'fixture-only');
		t.mock.method(f.ctx.model, 'availableModels', async () => ['second', 'third'].map(name => ({
			id: 'deepseek:' + name, label: name, definitionId: 'deepseek', providerLabel: 'DeepSeek', description: '', needsKey: false,
		})));
		f.choices.push('deepseek:second', 'deepseek:third');
		const current = await f.invoke('model');
		assert.deepEqual(f.errors, []);
		assert.match(current, /Next turn.*second/);
		assert.match(current, /Default.*first/);
		assert.match(f.menus[0].options.title ?? '', /This chat/);
		assert.equal(f.ctx.settings.get(chat).model, 'deepseek:second');
		assert.deepEqual(f.host.writes, []);
		const updated = await f.invoke('model', 'default');
		assert.deepEqual(f.errors, []);
		assert.match(updated, /Next turn.*second/);
		assert.match(updated, /Default.*third/);
		assert.match(f.menus[1].options.title ?? '', /Workspace default/);
		assert.equal(f.host.workspaceValues.model, 'deepseek:third');
		assert.equal(f.host.values.model, 'deepseek:first');
		assert.equal(f.ctx.settings.get(chat).model, 'deepseek:second');
		assert.match(await f.invoke('model'), /unchanged/);
	});

	test('a remote setup shortcut stays separate from a Local catalog of the same vendor', async t => {
		const f = await fixture(t);
		t.mock.method(f.ctx.model, 'availableModels', async () => [{
			id: 'local/desktop:first', scope: 'local', label: 'first', definitionId: 'deepseek',
			providerLabel: 'DeepSeek', description: '', needsKey: false,
		}]);
		await f.run('pickModel');
		const groups = f.menus[0].rows.map(row => row.label);
		const local = groups.indexOf('Local · DeepSeek');
		const remote = groups.indexOf('Workspace host · DeepSeek');
		assert.ok(local >= 0 && remote > local);
		assert.equal(f.menus[0].rows[local + 1].id, 'local/desktop:first');
		assert.match(f.menus[0].rows[remote + 1].id ?? '', /^__setup:deepseek/);
		assert.deepEqual(f.host.writes, []);
	});

	test('a model whose key disappeared while the picker was open routes to the right editor', async t => {
		const f = await fixture(t, configured);
		const chat = f.ctx.sessions.create(f.ctx.agent.policyFor());
		t.mock.method(f.ctx.model, 'availableModels', async () => [{
			id: 'deepseek:second', label: 'second', definitionId: 'deepseek',
			providerLabel: 'DeepSeek', description: '', needsKey: false,
		}]);
		f.choices.push('deepseek:second');
		assert.equal(await f.run('pickModel', 'session', chat.id), false);
		assert.deepEqual(f.visits, [['comonad.openSettings', 'user', {
			tab: 'models', field: 'pe-set-key', providerId: 'deepseek', sessionId: chat.id,
		}]]);
		assert.equal(f.ctx.settings.get(chat).model, 'deepseek:first');
		assert.deepEqual(f.host.writes, []);
	});

	test('/status and /permissions report the next-turn policy for the active chat', async t => {
		const f = await fixture(t, configured);
		const chat = f.ctx.sessions.create(f.ctx.agent.policyFor());
		f.ctx.sessions.updateSettings(chat, { mode: 'ro', network: true, model: 'deepseek:second', approval: 'whitelist_accept' });
		const status = await f.invoke('status');
		assert.match(status, /this chat · next turn/);
		assert.match(status, /Model: .*second/);
		assert.match(status, /Default model: .*first/);
		assert.match(status, /Mode: ro .*whitelist_accept.*network: on/);
		const permissions = await f.invoke('permissions');
		assert.match(permissions, /This chat · next turn/);
		assert.match(permissions, /Tool approval:\*\* whitelist_accept/);
		assert.match(permissions, /Network access:\*\* on/);
		assert.deepEqual(f.host.writes, []);
	});

	test('switching sessions while resolving the key cancels the pending choice', async t => {
		const f = await fixture(t, configured);
		const chat = f.ctx.sessions.create(f.ctx.agent.policyFor());
		t.mock.method(f.ctx.model, 'availableModels', async () => [{
			id: 'deepseek:second', label: 'second', definitionId: 'deepseek', providerLabel: 'DeepSeek', description: '', needsKey: false,
		}]);
		t.mock.method(f.ctx.model, 'keyReady', async () => {
			f.ctx.sessions.create(f.ctx.agent.policyFor());
			return true;
		});
		f.choices.push('deepseek:second');
		await f.run('pickModel', 'session', chat.id);
		assert.match(f.errors.join(' '), /active chat changed/);
		assert.equal(f.ctx.settings.get(f.ctx.sessions.active()).model, 'deepseek:first');
		assert.equal(f.ctx.settings.get(chat).model, 'deepseek:first');
		assert.deepEqual(f.host.writes, []);
	});

	test('palette labels actual destinations and cancellation never toggles a default', async t => {
		const f = await fixture(t);
		f.host.workspaceValues.network = false;
		await f.run('toggleNetwork');
		await f.run('pickPreset');
		assert.deepEqual(f.host.writes, []);
		assert.match(f.menus[0].options.title ?? '', /Workspace defaults/);
		assert.match(f.menus[1].options.title ?? '', /User and Workspace defaults/);
		assert.match(f.menus[1].options.placeHolder ?? '', /Workspace: network/);
		f.choices.push('Turn on network access', 'ro');
		await f.run('toggleNetwork');
		await f.run('pickMode');
		assert.deepEqual(f.errors, []);
		assert.equal(f.host.workspaceValues.network, true);
		assert.equal(f.host.values.network, false);
		assert.equal(f.host.values.mode, 'ro');
		assert.match(f.menus.at(-1)?.options.title ?? '', /User defaults/);
	});

	test('a changed policy owner cannot redirect an already-open picker from User to Workspace', async t => {
		const f = await fixture(t);
		f.choices.push('ro');
		f.hooks.onPick = () => { f.host.workspaceValues.mode = 'sw'; };
		await f.run('pickMode');
		assert.deepEqual(f.host.writes, []);
		assert.match(f.errors.join(' '), /defaults changed/);
	});
});
