// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { normalizeAgentPatch, SESSION_KEYS } from '../src/services/settings';
import { createTestKernel, useFakeModel } from '../src/testing';

suite('Settings layer boundaries', () => {
	test('repeated model lookups share validated provider layers until the host invalidates them', async t => {
		const kernel = await createTestKernel({ config: { providers: {
			example: { id: 'example', base: 'https://example.invalid', model: 'first', headers: { name: 'one' } },
		} } });
		t.after(() => kernel.dispose());
		const { ctx, host } = kernel;
		let revision = 1;
		host.settingsRevision = () => revision;
		const reads = t.mock.method(host, 'layers');
		const probe = t.mock.method(host, 'sandboxKind');
		const entry = ctx.settings.providerLayers().user.example!;
		entry.headers!.name = 'mutated';
		const snapshot = ctx.settings.providers()[0]!;
		assert.ok(Object.isFrozen(snapshot.headers));
		assert.equal(ctx.settings.providers()[0], snapshot);
		assert.equal(ctx.model.provider('example')?.headers?.name, 'one');
		assert.equal(ctx.model.known('example:first'), true);
		assert.equal(reads.mock.callCount(), 1);
		assert.equal(probe.mock.callCount(), 0);
		ctx.settings.get().providers.example!.headers!.name = 'changed';
		assert.equal(ctx.model.provider('example')?.headers?.name, 'one');
		host.workspaceValues.providers = { example: null };
		revision++;
		assert.equal(ctx.model.known('example:first'), false);
		assert.equal(reads.mock.callCount(), 2);
	});

	test('credential and endpoint edits preserve unrelated provider listings', async t => {
		const first = 'https://one.invalid/v1';
		const second = 'https://two.invalid/v1';
		const entry = (id: string, base: string) => ({ id, provider: 'custom', model: 'small', base });
		const providers = { a: entry('a', first), b: entry('b', first), c: entry('c', second) };
		const kernel = await createTestKernel({ config: { providers } });
		t.after(() => kernel.dispose());
		const { ctx } = kernel;
		const calls: string[] = [];
		useFakeModel(kernel, {
			chat: async () => assert.fail('a listing cannot start a chat'),
			listModels: async base => { calls.push(base); return ['small']; },
		});
		await ctx.model.availableModels();
		assert.deepEqual(calls.splice(0).sort(), [first, first, second]);
		await ctx.model.setSecret('a', 'fixture');
		await ctx.model.availableModels();
		assert.deepEqual(calls.splice(0), [first, first]);
		const third = 'https://three.invalid/v1';
		await ctx.settings.update('providers', { ...providers, b: entry('b', third) }, 'user');
		await ctx.model.availableModels();
		assert.deepEqual(calls.splice(0), [third]);
		await ctx.settings.update('mode', 'plan', 'user');
		await ctx.model.availableModels();
		assert.equal(calls.length, 0);
	});

	test('User excludes Workspace even in nested values and provider maps', async t => {
		const kernel = await createTestKernel({ config: {
			model: 'user:model',
			providers: { user: { id: 'user', base: 'https://user.invalid', model: 'model' } },
			budget: { turns: 13, tools: 4 },
			permissions: { allow: ['read_file'] },
			toolPrompts: [{ name: 'offline', enabled: false }],
		} });
		t.after(() => kernel.dispose());
		const { ctx, host } = kernel;
		Object.assign(host.workspaceValues, {
			model: 'project:model',
			providers: { user: null, project: { id: 'project', base: 'https://project.invalid', model: 'model' } },
			budget: { turns: 3, tools: 2 },
			permissions: { deny: ['read_file'] },
			toolPrompts: [{ name: 'write_file', enabled: true }],
		});
		const user = ctx.settings.getForScope('user');
		const workspace = ctx.settings.getForScope('workspace');
		assert.equal(user.model, 'user:model');
		assert.deepEqual(Object.keys(user.providers), ['user']);
		assert.deepEqual(user.permissions, { allow: ['read_file'], ask: [], deny: [] });
		assert.equal(user.toolPrompts[0]?.name, 'offline');
		assert.deepEqual(workspace, ctx.settings.get());
		assert.equal(workspace.model, 'project:model');
		assert.deepEqual(Object.keys(workspace.providers), ['project']);
		assert.deepEqual(workspace.permissions, { allow: [], ask: [], deny: ['read_file'] });
		assert.equal(workspace.toolPrompts[0]?.name, 'write_file');
		assert.equal(workspace.commandTimeout, user.commandTimeout, 'a missing workspace setting inherits User');
		assert.equal(normalizeAgentPatch({ budget: { turns: 20 } }, user).budget?.tools, 4);
		assert.equal(normalizeAgentPatch({ budget: { turns: 20 } }, workspace).budget?.tools, 2);
		assert.equal(host.writes.length, 0);
	});

	test('overrides include the independent context controls exactly once, including zero', async t => {
		const kernel = await createTestKernel({ config: { contextWindow: 8192, reasoningEffort: 'low' } });
		t.after(() => kernel.dispose());
		const { ctx } = kernel;
		const session = ctx.sessions.create(ctx.agent.policyFor(), 'context-overrides');
		ctx.sessions.resetSettings(session);
		assert.deepEqual(ctx.settings.sessionOverlay(session), {});
		session.settings = { contextWindow: 42, unrelated: 'ignored' };
		session.contextWindow = 0;
		session.contextForm = 'raw';
		session.reasoningEffort = 'high';
		assert.deepEqual(ctx.settings.sessionOverlay(session), {
			contextWindow: 0, contextForm: 'raw', reasoningEffort: 'high',
		});
		ctx.sessions.updateSettings(session, { contextWindow: undefined });
		assert.equal(ctx.settings.get(session).contextWindow, 8192, 'also removed the duplicate in the settings bag');
		assert.deepEqual(ctx.settings.sessionOverlay(session), { contextForm: 'raw', reasoningEffort: 'high' });
		ctx.sessions.updateSettings(session, { reasoningEffort: undefined });
		assert.equal(ctx.settings.get(session).reasoningEffort, 'low');
		assert.deepEqual(ctx.settings.sessionOverlay(session), { contextForm: 'raw' });
		ctx.sessions.resetSettings(session);
		assert.deepEqual(ctx.settings.sessionOverlay(session), {});
	});

	test('a one-key reset beats each normalizer and leaves every other chat setting intact', async t => {
		const kernel = await createTestKernel();
		t.after(() => kernel.dispose());
		const { ctx, host } = kernel;
		const session = ctx.sessions.create(ctx.agent.policyFor(), 'single-reset');
		const initial = ctx.settings.get();
		const patch = Object.fromEntries(SESSION_KEYS.map(key => [key, initial[key]]));
		const before = host.writes.length;
		ctx.sessions.updateSettings(session, patch);
		const pending = { ...ctx.settings.sessionOverlay(session) };
		assert.deepEqual(Object.keys(pending).sort(), [...SESSION_KEYS].sort());
		for (const key of SESSION_KEYS) {
			ctx.sessions.updateSettings(session, { [key]: undefined });
			delete pending[key];
			assert.deepEqual(ctx.settings.sessionOverlay(session), pending, key);
		}
		assert.equal(host.writes.length, before);
		assert.deepEqual(ctx.settings.get(session), initial);
	});

	test('removing a sandbox override is safe even when the host cannot select that mode', async t => {
		const kernel = await createTestKernel();
		t.after(() => kernel.dispose());
		const { ctx, host } = kernel;
		host.sandboxValue = 'none';
		host.workspaceValues.sandboxMode = 'workspace-read';
		await assert.rejects(ctx.settings.updateMany({ sandboxMode: 'workspace-read' }, 'workspace'));
		await ctx.settings.updateMany({ sandboxMode: undefined }, 'workspace');
		assert.equal(Object.hasOwn(host.workspaceValues, 'sandboxMode'), false);
	});
});
