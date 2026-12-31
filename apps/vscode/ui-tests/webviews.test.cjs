// SPDX-License-Identifier: AGPL-3.0-only
// Run after building the extensions. The fixtures use the production markup and bundles, a
// memory-only VS Code API, an isolated browser and no live endpoints or credentials.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { compileFunction } = require('node:vm');
const { join, basename } = require('node:path');
const { readFileSync } = require('node:fs');
const { buildSync } = require('esbuild');
const { chromium } = require(process.env.COMONAD_PLAYWRIGHT || 'playwright-core');
const h = require('@comonad/harness/host');

const app = join(__dirname, '..');
let browser;
before(async () => {
	browser = await chromium.launch({ headless: true, executablePath: process.env.COMONAD_CHROMIUM || undefined });
});
after(async () => browser?.close());

function documentFor(name) {
	if (name === 'local') {
		return readFileSync(join(app, '../vscode-local/resources/model-settings.html'), 'utf8')
			.replaceAll('{{nonce}}', 'fixture').replaceAll('{{scriptCsp}}', "'self'").replaceAll('{{styleCsp}}', "'self'")
			.replace('{{script}}', 'model-settings.js').replace('{{style}}', 'model-settings.css');
	}
	const source = buildSync({
		entryPoints: [join(app, 'src/ui/' + name + '-panel.ts')], bundle: true, platform: 'node',
		packages: 'external', format: 'cjs', write: false,
	}).outputFiles[0].text;
	const mod = { exports: {} };
	const shell = { Uri: { joinPath: join } };
	compileFunction(source, ['require', 'module'])(id => id === 'vscode' ? shell : require(id), mod);
	const webview = { asWebviewUri: file => basename(file), cspSource: "'self'" };
	return mod.exports[name + 'Document'](webview, app, name === 'chat' ? [] : {
		defaultScope: 'user', folderOpen: true, trusted: true, sessionAvailable: true,
		sessionTitle: 'Example', userFile: 'user/settings.json', workspaceFile: 'project/settings.json',
	});
}

async function view(t, name, width = 900, height = 680, initialState = {}) {
	const p = await browser.newPage({ viewport: { width, height }, colorScheme: 'dark' });
	const errors = [];
	p.setDefaultTimeout(3500);
	p.on('pageerror', error => errors.push(error.message));
	t.after(async () => {
		await p.close();
		assert.deepEqual(errors, [], 'no uncaught webview errors');
	});
	const html = documentFor(name);
	await p.route('**/*', route => {
		const file = basename(route.request().url());
		if (file === 'index.html') {
			return route.fulfill({ contentType: 'text/html', body: html });
		}
		if (!/^(chat|settings|markdown|composer|model-settings)\.(js|css)$/.test(file)) {
			return route.abort();
		}
		const resources = name === 'local' ? '../vscode-local/resources' : 'resources';
		return route.fulfill({ path: join(app, resources, file) });
	});
	await p.addInitScript(initial => {
		let preferences = initial;
		window.out = [];
		window.acquireVsCodeApi = () => ({
			getState: () => preferences,
			setState: next => { preferences = next; },
			postMessage: data => window.out.push(structuredClone(data)),
		});
	}, initialState);
	await p.goto('https://webview.invalid/index.html');
	await p.evaluate(() => {
		document.documentElement.style.setProperty('--vscode-font-size', '13px');
		document.documentElement.style.setProperty('--vscode-font-family', 'system-ui');
		document.documentElement.style.setProperty('--vscode-editor-font-size', '12px');
		document.documentElement.style.setProperty('--vscode-editor-font-family', 'monospace');
	});
	return p;
}

async function emit(p, ...messages) {
	await p.evaluate(events => events.forEach(data => window.dispatchEvent(new MessageEvent('message', { data }))), messages);
}
const last = (p, type) => p.evaluate(kind => window.out.findLast(msg => msg.type === kind), type);
const empty = sessionId => ({ type: 'turns', sessionId, turns: [], totalTurns: 0 });

const entry = { id: 'sample', base: 'https://sample.invalid/v1', provider: 'custom', model: 'test' };
const models = [{ id: 'auto', label: 'Auto' }, {
	id: 'remote/sample:test', provider: 'sample', providerLabel: 'Sample', label: 'Test', modelId: 'test', scope: 'remote',
}];
const config = {
	model: models[1].id, mode: 'sw', approval: 'manual', approvalResponse: 'ask',
	sandboxMode: 'workspace-write', dangerousCommands: 'ask', commandTimeout: 60, promptFoldLines: 10,
	permissions: { allow: [], ask: [], deny: [] }, contextForm: 'rendered', displayForm: 'rendered',
	reasoningEffort: 'auto', contextWindow: 0, compactionHeadroom: 10000, compactionRetainPercent: 25,
	toolCard: 'collapsed', budget: {}, subagentBudget: {}, modelRoutes: {}, providers: { sample: entry },
};
const split = labels => Object.entries(labels).map(([id, label]) => ({ id, label: label.split(' — ')[0] }));
const chat = {
	...config, type: 'state', sessionId: 'a', workspace: '/sample', running: false, modelReady: true,
	modelLabel: 'Test', sandbox: 'sandbox-exec', display: 'rendered', modelWindow: 128000, windowTokens: 128000,
	modes: split(h.MODE_LABELS), approvals: split(h.APPROVAL_LABELS), sandboxes: split(h.SANDBOX_LABELS),
	generations: h.GENERATION_TRIGGERS.map(value => ({ value, label: h.GENERATION_LABELS[value] })),
	sessions: [], todos: [], commands: [], skills: [],
};
const server = {
	command: 'workspace', timeoutMs: 3000, args: ['two\nlines', ''], env: { A: 'X=Y' },
	exclude: ['hidden'], writeTools: ['write'], overrides: { read: { capability: 'ro' } },
};
const definitions = [{ id: 'custom', label: 'Custom', wires: ['openai'] }];
const settings = {
	type: 'state', folderOpen: true, trusted: true, config, selectedScope: 'user', sessionAvailable: true,
	sessionConfig: { ...config, mode: 'plan' }, session: { id: 'a', title: 'Example', overrides: ['mode'], revision: 5 },
	sessionKeys: h.SESSION_KEYS, providerLayers: { user: { sample: entry }, workspace: {} },
	layerConfigs: { user: { ...config, mode: 'ro' }, workspace: config },
	layerKeys: { user: ['providers', 'mode', 'mcpServers'], workspace: ['mode', 'mcpServers'] },
	mcpLayers: { user: { A: { command: 'user' } }, workspace: { B: server } },
	labels: {
		modes: h.MODE_LABELS, approvals: h.APPROVAL_LABELS, dangerous: h.DANGER_LABELS,
		approvalResponses: h.APPROVAL_RESPONSE_LABELS, sandboxes: h.SANDBOX_LABELS,
		scratchCleanups: { manual: 'Manual' }, displays: { rendered: 'Rendered' },
		toolCards: { collapsed: 'Collapsed' }, contexts: { rendered: 'Rendered' },
	},
	models, definitions, endpoints: [{ ...entry, providerLabel: 'Custom', definitionId: 'custom', origin: 'user' }],
	providerStatus: [{ ...entry, key: 'keychain', listed: 2 }], mcpServers: { B: server },
	mcp: [], tools: [], subagents: { agents: [], grants: {} }, workspace: '/sample',
	environment: { sandbox: 'sandbox-exec' }, localModelHost: { state: 'ready' }, localProviders: [],
};
const scope = name => 'button[data-scope="' + name + '"]';
async function switchScope(p, name) {
	await p.click(scope(name));
	const request = await last(p, 'selectScope');
	assert.equal(request.scope, name);
	await emit(p, { ...settings, selectedScope: name, requestId: request.requestId });
}

test('a remembered Policies tab opens with current permissions before Agent is visited', async t => {
	const p = await view(t, 'settings', 900, 680, { tab: 'policies' });
	const user = { ...settings.layerConfigs.user, permissions: { deny: ['shell(git clean)'] } };
	await emit(p, { ...settings, layerConfigs: { ...settings.layerConfigs, user } });
	assert.ok(await p.isVisible('#mode'));
	assert.equal(await p.inputValue('#mode'), 'ro');
	assert.equal(await p.inputValue('#rules-deny'), 'shell(git clean)');
	assert.equal(await p.locator('#context option').count(), 0);
	await p.click('#tab-agent');
	assert.equal(await p.inputValue('#context'), user.contextForm);
});

test('restoring the Models tab uses the initial host probe only', async t => {
	const p = await view(t, 'settings', 900, 680, { tab: 'models' });
	await emit(p, settings);
	assert.equal(await p.inputValue('#model'), config.model);
	assert.equal(await last(p, 'probeProviders'), undefined);
	await p.click('#tab-agent');
	await p.click('#tab-models');
	assert.equal((await last(p, 'probeProviders')).type, 'probeProviders');
});

test('a hidden model picker defers its options and opens with the newest listing', async t => {
	const p = await view(t, 'settings');
	const options = [...models, ...Array.from({ length: 200 }, (_, i) => ({
		...models[1], id: 'remote/sample:row-' + i, modelId: 'row-' + i, label: 'Row ' + i,
	}))];
	await emit(p, settings, { type: 'models', models: options });
	assert.equal(await p.locator('#model option').count(), 0);
	assert.equal(await p.locator('#mode option').count(), 0);
	await p.click('#tab-models');
	assert.equal(await p.locator('#model option').count(), 201);
	assert.equal(await p.inputValue('#model'), config.model);
	const first = await p.locator('#model option').first().elementHandle();
	await emit(p, { ...settings, models: undefined }, { type: 'providerStatus', rows: [] });
	assert.equal(await first.evaluate(node => node.isConnected), true);
	await emit(p, { ...settings, models: [] });
	assert.equal(await first.evaluate(node => node.isConnected), false);
	assert.equal(await p.locator('#model option').count(), 1);
});

test('a collapsed history can open on demand and a concurrent repaint preserves rows and focus', async t => {
	const p = await view(t, 'chat', 430, 680);
	await emit(p, { ...chat, sessions: undefined }, empty('a'), {
		type: 'toggleHistory', historyScope: 'workspace', sessionTotal: 1,
		sessions: [{ id: 'a', title: 'Recent title', updatedAt: Date.now(), active: true }],
	});
	assert.equal((await last(p, 'historyVisibility')).visible, true);
	await emit(p, { ...chat, sessions: undefined });
	assert.ok(await p.getByText('Recent title', { exact: true }).isVisible());
	await emit(p, { type: 'toggleHistory' });
	assert.equal((await last(p, 'historyVisibility')).visible, false);
	await p.click('[data-control="mode"] .pill-trigger');
	await p.locator('#mode-choices button').first().focus();
	await emit(p, chat);
	assert.ok(await p.evaluate(() => document.activeElement.closest('#mode-choices') !== null));
});

test('the last chunk and authoritative text render when settlement beats the next frame', async t => {
	const p = await view(t, 'chat', 360, 640);
	const content = '开头 + 最后一段';
	await emit(p, chat, empty('a'),
		{ type: 'turn-start', sessionId: 'a', text: 'test' },
		{ type: 'text', sessionId: 'a', text: '开头' },
		{ type: 'text', sessionId: 'a', text: ' + 最后一段' },
		{ type: 'turn-end', sessionId: 'a', steps: [{ kind: 'text', text: content }] });
	assert.equal((await p.locator('.step-text .body').innerText()).trim(), content);
});

test('selection, references and unsent text stay in their own editor and session', async t => {
	const p = await view(t, 'chat', 380, 720);
	const input = p.locator('#input .cm-content');
	await emit(p, chat, empty('a'));
	await input.click();
	await p.keyboard.insertText('中文草稿A');
	await p.keyboard.press('ArrowLeft');
	await emit(p, { ...chat, sessionId: 'b' }, empty('b'));
	assert.equal(await input.locator('.cm-placeholder').count(), 1);
	await p.keyboard.insertText('B');
	await emit(p, { type: 'addReference', sessionId: 'a', reference: { kind: 'file', path: 'wrong.ts' }, notation: '@wrong.ts' });
	assert.equal(await input.locator('.cm-ref-pill').count(), 0);
	await emit(p, { type: 'addReference', sessionId: 'b', reference: { kind: 'file', path: 'test.ts' }, notation: '@test.ts' });
	assert.equal(await input.locator('.cm-ref-pill').count(), 1);
	await emit(p, chat, empty('a'));
	await p.keyboard.insertText('!');
	assert.equal((await input.innerText()).trim(), '中文草稿!A');
	await emit(p, { ...chat, sessionId: 'b' }, empty('b'));
	assert.equal(await input.locator('.cm-ref-pill').count(), 1);
	await p.keyboard.press('Enter');
	const send = await last(p, 'send');
	assert.equal(send.sessionId, 'b');
	assert.equal(send.references[0].path, 'test.ts');
	assert.equal(send.referenceSpans.length, 1);
	await emit(p, { type: 'turn-start', sessionId: 'b', text: 'From the other panel' },
		{ type: 'send-accepted', requestId: 'someone-else' });
	assert.equal(await input.locator('.cm-ref-pill').count(), 1);
	await emit(p, chat, empty('a'), { type: 'send-accepted', requestId: send.requestId });
	assert.equal((await input.innerText()).trim(), '中文草稿!A');
	await emit(p, { ...chat, sessionId: 'b' }, empty('b'));
	assert.equal(await input.locator('.cm-placeholder').count(), 1);
	await p.keyboard.insertText('Keep this newer draft');
	await emit(p, { type: 'send-finished', requestId: send.requestId, refused: true });
	assert.equal((await input.innerText()).trim(), 'Keep this newer draft');
	await p.click('.draft-recovery');
	assert.equal(await input.locator('.cm-ref-pill').count(), 1, 'retry has the original reference');
	await p.click('.draft-recovery');
	assert.equal((await input.innerText()).trim(), 'Keep this newer draft');
});

test('Enter while a replacement query is pending never picks a stale file or submits', async t => {
	const p = await view(t, 'chat', 360, 680);
	await emit(p, chat, empty('a'));
	await p.click('#input .cm-content');
	await p.keyboard.type('@a');
	await p.waitForFunction(() => window.out.some(item => item.type === 'mentionQuery'));
	const request = await last(p, 'mentionQuery');
	const file = { kind: 'file', label: 'aa.ts', notation: '@aa.ts', reference: { kind: 'file', path: 'aa.ts' } };
	await emit(p, { ...request, type: 'mentionResults', items: [file] });
	await p.keyboard.type('b');
	await p.keyboard.press('Enter');
	assert.equal(await last(p, 'send'), undefined);
	assert.equal((await p.locator('#input .cm-content').innerText()).trim(), '@ab');
	await p.keyboard.press('Escape');
	await p.keyboard.press('Enter');
	assert.equal((await last(p, 'send')).text, '@ab');
});

test('a one-field MCP change preserves transport details and other-layer servers', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await p.click('#tab-mcp');
	assert.equal(await p.locator('#mcp-list button.provider-list-row').count(), 1);
	assert.match(await p.locator('#mcp-list').innerText(), /A · user/);
	await switchScope(p, 'workspace');
	await p.locator('#mcp-list button.provider-list-row').focus();
	await p.keyboard.press('Space');
	await p.fill('#mcp-timeout', '9000');
	await p.click('#mcp-editor-save');
	const sent = await last(p, 'saveMcp');
	assert.equal(sent.scope, 'workspace');
	assert.deepEqual(JSON.parse(sent.baseJson), { B: server });
	assert.deepEqual(JSON.parse(sent.json), { B: { ...server, timeoutMs: 9000 } });
	await emit(p, { type: 'ok', requestId: sent.requestId, reloadFailed: true, message: 'Saved but disconnected' });
	assert.equal(await p.inputValue('#mcp-timeout'), '9000');
	assert.equal(await p.isEnabled('#mcp-editor-save'), true);
	await p.click('#mcp-editor-save');
	const retry = await last(p, 'saveMcp');
	assert.deepEqual(JSON.parse(retry.baseJson), JSON.parse(sent.json), 'the file was already written');
	await emit(p, { type: 'ok', requestId: retry.requestId, message: 'Saved' });
	assert.equal(await p.isVisible('#mcp-editor'), false);
});

test('provider edits survive refresh and failed or unrelated replies, then save to the original target', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await p.click('#tab-models');
	await p.click('#provider-list .provider-list-row');
	const first = 'https://first.invalid/api';
	const second = 'https://second.invalid/api';
	await p.fill('#pe-base', first);
	assert.equal(await p.isEnabled('#pe-set-key'), false);
	await p.click(scope('workspace'));
	await p.getByRole('button', { name: 'Keep editing' }).click();
	await p.click('#pe-save');
	const sent = await last(p, 'saveProvider');
	assert.equal(sent.scope, 'user');
	assert.equal(sent.entry.base, first);
	await emit(p, { type: 'error', message: 'Failed', requestId: sent.requestId }, settings);
	assert.equal(await p.inputValue('#pe-base'), first);
	assert.equal(await p.isEnabled('#pe-save'), true);
	await p.click('#pe-save');
	const retry = await last(p, 'saveProvider');
	await p.fill('#pe-base', second);
	await emit(p, { type: 'ok', requestId: sent.requestId }, { type: 'ok', requestId: retry.requestId }, settings);
	assert.equal(await p.isEnabled('#pe-save'), true);
	assert.equal(await p.inputValue('#pe-base'), second);
	await p.click(scope('workspace'));
	await p.getByRole('button', { name: 'Save and continue' }).click();
	const final = await last(p, 'saveProvider');
	assert.equal(final.scope, 'user');
	assert.equal(final.entry.base, second);
	await emit(p, { type: 'ok', requestId: final.requestId });
	await p.waitForFunction(() => window.out.some(msg => msg.type === 'selectScope' && msg.scope === 'workspace'));
	assert.equal(await p.isVisible('#provider-editor'), false);
});

test('a session deep link waits for a fresh identity and sends the selected revision', async t => {
	const p = await view(t, 'settings', 860, 660);
	await emit(p, settings);
	await p.click('#tab-policies');
	assert.equal(await p.inputValue('#mode'), 'ro');
	await switchScope(p, 'workspace');
	assert.equal(await p.inputValue('#mode'), 'sw');
	await emit(p, { type: 'navigate', scope: 'session', sessionId: 'a', tab: 'policies', field: 'mode' });
	const request = await last(p, 'selectScope');
	assert.equal(request.scope, 'session');
	assert.ok(await p.locator('section[data-pane="policies"]').evaluate(node => node.inert));
	assert.equal(await p.locator('#scope-tabs').evaluate(node => Boolean(node.closest('[inert]'))), false);
	await emit(p, { ...settings, selectedScope: 'session', requestId: request.requestId });
	assert.equal(await p.inputValue('#mode'), 'plan');
	await p.selectOption('#mode', 'ro');
	const saved = await last(p, 'saveAgent');
	assert.equal(saved.scope, 'session');
	assert.equal(saved.sessionId, 'a');
	assert.equal(saved.revision, 5);
	await emit(p, { ...settings, session: { id: 'b', title: 'Other', revision: 7, overrides: [] }, selectedScope: 'session' });
	await p.selectOption('#mode', 'sw');
	assert.equal((await last(p, 'saveAgent')).sessionId, 'b');
	await p.click('#tab-models');
	assert.equal(await p.locator('.model-combo-input').first().isEnabled(), true);
	await p.click('#tab-mcp');
	assert.equal(await p.isEnabled('#mcp-add'), false);
	await switchScope(p, 'user');
	assert.equal(await p.isEnabled('#mcp-add'), true);
});

test('compact search opens advanced fields and cancellation keeps both the result and the draft', async t => {
	const p = await view(t, 'settings', 360, 720);
	await emit(p, settings);
	await p.keyboard.press('Control+f');
	assert.equal(await p.locator('#search').evaluate(node => document.activeElement === node), true);
	await p.fill('#search', 'Providers JSON');
	await p.locator('.search-result-title').filter({ hasText: /^Providers JSON$/ }).click();
	await p.locator('#providers').waitFor({ state: 'visible' });
	const draft = '{"pending": {}}';
	await p.fill('#providers', draft);
	await p.click('#open-search');
	await p.fill('#search', '命令超时');
	await p.locator('.search-result').first().click();
	const guard = p.getByRole('dialog', { name: 'Unsaved changes' });
	await guard.waitFor({ state: 'visible' });
	await p.keyboard.press('Escape');
	assert.ok(await p.isVisible('#search-results'));
	assert.equal(await p.inputValue('#search'), '命令超时');
	assert.equal(await p.inputValue('#providers'), draft);
	await p.keyboard.press('Escape');
	assert.ok(await p.isVisible('#providers'));
	assert.equal(await p.inputValue('#providers'), draft);
	await p.click('#providers-reset');
	await p.keyboard.press('Meta+f');
	await p.fill('#search', 'Provider ID');
	await p.locator('.search-result-title').filter({ hasText: /^Provider ID$/ }).click();
	await p.locator('#pe-id').waitFor({ state: 'visible' });
	assert.equal(await p.inputValue('#pe-id'), entry.id);
});

test('scope choices and errors fit narrow panes and each tab restores its own scroll', async t => {
	const p = await view(t, 'settings', 960, 700);
	await emit(p, settings);
	await p.click('#tab-policies');
	const saved = await p.locator('#content').evaluate(node => {
		node.scrollTop = 500;
		return node.scrollTop;
	});
	assert.ok(saved > 0);
	await p.click('#tab-models');
	assert.equal(await p.locator('#content').evaluate(node => node.scrollTop), 0);
	await p.click('#tab-policies');
	assert.equal(await p.locator('#content').evaluate(node => node.scrollTop), saved);
	await p.click('#tab-models');
	await switchScope(p, 'session');
	await emit(p, { type: 'error', message: 'Could not save routing. Review the selected model and try again.' });
	for (const width of [960, 640, 500, 360]) {
		await p.setViewportSize({ width, height: 720 });
		const dimensions = await p.evaluate(() => {
			const content = document.querySelector('#content');
			const controls = [...document.querySelectorAll('#scope-tabs button, #save-status')];
			return {
				overflow: content.scrollWidth - content.clientWidth,
				usable: controls.every(node => {
					const box = node.getBoundingClientRect();
					return box.width > 20 && box.left >= 0 && box.right <= window.innerWidth && node.scrollWidth <= node.clientWidth + 1;
				}),
			};
		});
		assert.ok(dimensions.overflow <= 1, 'no page-wide horizontal scrolling at ' + width);
		assert.ok(dimensions.usable, 'scope and status fit at ' + width);
	}
});

test('session model filtering has an accessible active option and retains focus after keyboard selection', async t => {
	const p = await view(t, 'settings', 620, 660);
	await emit(p, settings);
	await p.click('#tab-models');
	await switchScope(p, 'session');
	const next = { ...models[1], id: 'remote/sample:second', label: 'Second', modelId: 'second' };
	await emit(p, { type: 'models', models: [...models, next] });
	const input = p.locator('#model-search');
	assert.equal(await input.isEnabled(), true);
	assert.equal(await p.isEnabled('#route-compaction-search'), false);
	assert.equal(await p.isEnabled('#providers-add'), false);
	await input.click();
	await input.fill('second');
	const active = await input.getAttribute('aria-activedescendant');
	assert.ok(active);
	assert.equal(await p.locator('#' + active).getAttribute('aria-selected'), 'true');
	await input.press('Enter');
	assert.equal((await last(p, 'saveAgent')).config.model, next.id);
	assert.equal(await input.getAttribute('aria-activedescendant'), null);
	assert.equal(await input.getAttribute('aria-expanded'), 'false');
	assert.ok(await input.evaluate(node => document.activeElement === node));
	await switchScope(p, 'user');
	assert.equal(await p.isEnabled('#route-compaction-search'), true);
});

test('the model issue offers one repair action and never sends a draft for the user', async t => {
	const p = await view(t, 'chat', 320, 520);
	const expect = async (issue, type, field) => {
		await emit(p, { ...chat, modelReady: false, setup: issue }, empty('a'));
		assert.equal(await p.locator('.welcome-setup button, #chat-notice button').count(), 1);
		await p.getByRole('button', { name: issue.label, exact: true }).click();
		const action = await last(p, type);
		assert.ok(action);
		if (field) {
			assert.equal(action.field, field);
		}
		return action;
	};
	await expect({ action: 'configure', label: 'Configure model', hint: 'Choose a model' }, 'configureModel');
	const local = await expect({ action: 'local-key', providerId: 'second', hint: 'Key needed', label: 'Set local key' }, 'openLocalModels');
	assert.equal(local.id, 'second');
	const remote = await expect({
		action: 'remote-key', providerId: 'sample', scope: 'user', hint: 'Key needed', label: 'Set key',
	}, 'openSettings', 'pe-set-key');
	assert.equal(remote.scope, 'user');
	assert.equal(remote.providerId, 'sample');
	await expect({ action: 'reconnect', label: 'Reconnect', hint: 'Offline' }, 'reconnectLocal');
	await emit(p, { ...chat, modelReady: false, setup: { action: 'switch', label: 'Switch model', hint: 'Removed' } });
	await p.getByRole('button', { name: 'Switch model', exact: true }).click();
	assert.ok(await p.isVisible('#model-submenu'));
	assert.equal(await last(p, 'send'), undefined);
});

test('Comonad Local at two widths keeps environment names and edits after a rejected save', async t => {
	const p = await view(t, 'local', 460, 680);
	const local = { ...entry, keyEnv: ['ONE', 'TWO'], wire: 'openai' };
	const key = { stored: false, source: 'none', preferred: 'keychain' };
	const preset = { ...definitions[0], base: entry.base, wire: 'openai', models: ['test'], keyEnv: [] };
	await emit(p, { type: 'state', providers: [{ ...local, providerLabel: 'Custom', key }], loadFailed: false, stale: false },
		{ type: 'draft', requestId: 0, session: 1, isNew: false, entry: local, definitions: [preset], key });
	for (const width of [460, 800]) {
		await p.setViewportSize({ width, height: 680 });
		assert.ok(await p.isVisible('#save'));
		assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
	}
	assert.match(await p.inputValue('#key-env'), /ONE,\s*TWO/);
	await p.fill('#base', 'https://edited.invalid/v2');
	assert.equal(await p.isEnabled('#set-key'), false);
	await p.click('#save');
	const sent = await last(p, 'save');
	assert.deepEqual(sent.draft.keyEnv, ['ONE', 'TWO']);
	await emit(p, { type: 'error', requestId: sent.requestId, errors: ['Example rejection'] });
	assert.equal(await p.inputValue('#base'), 'https://edited.invalid/v2');
	assert.equal(await p.isEnabled('#save'), true);
	assert.ok(await p.isVisible('#form-errors'));
	await p.click('#save');
	const retry = await last(p, 'save');
	assert.ok(retry.requestId > sent.requestId);
	await emit(p, { type: 'saved', requestId: retry.requestId, entry: { ...local, base: 'https://edited.invalid/v2' }, key });
	assert.equal(await p.isEnabled('#set-key'), true);
});

test('scrolling away reveals a focused approval shortcut and long-term rules are opt-in', async t => {
	const p = await view(t, 'chat', 360, 540);
	const transcript = Array.from({ length: 14 }, (_, index) => ({
		index, at: index + 1, prompt: 'Review ' + index, steps: [{ kind: 'text', text: 'An earlier response' }],
	}));
	await emit(p, chat, { ...empty('a'), turns: transcript, totalTurns: transcript.length });
	await p.locator('#messages').hover();
	await p.mouse.wheel(0, -8000);
	await p.waitForFunction(() => document.querySelector('#messages').scrollTop < 5);
	await emit(p, { type: 'approval', id: 'review', sessionId: 'a', reason: 'Check the target',
		rule: 'read_file(notes)', ruleHint: 'Only this path', calls: [{ name: 'read_file', args: 'notes' }] });
	const jump = p.locator('#jump-latest.has-decision');
	await jump.waitFor({ state: 'visible' });
	assert.match(await jump.innerText(), /approval/i);
	await jump.focus();
	await p.keyboard.press('Enter');
	assert.ok(await p.evaluate(() => document.activeElement.matches('.msg.approval')));
	assert.equal(await p.isVisible('[data-d="always"]'), false);
	await p.click('.a-memory summary');
	assert.match(await p.locator('.a-memory').innerText(), /read_file\(notes\)/);
	await p.click('[data-d="allow"]');
	const answer = await last(p, 'approve');
	assert.deepEqual([answer.id, answer.decision, answer.sessionId], ['review', 'allow', 'a']);
	await emit(p, { type: 'approval-withdraw', ids: ['review'], sessionId: 'a', decision: 'allow' });
	assert.equal(await p.isVisible('#jump-latest.has-decision'), false);
	assert.equal(await p.locator('.approval button[data-d]').count(), 0);
});

test('the scope comparison shows three different values and resets only the chosen override', async t => {
	const p = await view(t, 'settings', 720, 640);
	await emit(p, settings);
	await p.click('#tab-policies');
	await switchScope(p, 'session');
	await p.click('#scope-info summary');
	const row = p.locator('.layer-item').filter({ has: p.locator('[data-reset-key="mode"]') });
	const comparison = await row.innerText();
	for (const id of ['ro', 'sw', 'plan']) {
		assert.ok(comparison.includes(h.MODE_LABELS[id].split(' — ')[0]), id);
	}
	await row.locator('button').click();
	await p.locator('dialog button.primary').click();
	const request = await last(p, 'resetSetting');
	assert.deepEqual([request.scope, request.key, request.sessionId, request.revision], ['session', 'mode', 'a', 5]);
	assert.equal(await last(p, 'resetSession'), undefined);
});

test('an unsupported effort has no invented levels and the saved value is retained', async t => {
	const p = await view(t, 'settings');
	const facts = {
		...config, reasoningEffort: 'max', reasoningEffortResolved: 'auto',
		thinking: { supported: false, efforts: [], canDisable: false }, contextWindow: 50000, modelWindow: 32768,
	};
	await emit(p, { ...settings, layerConfigs: { ...settings.layerConfigs, user: facts } });
	await p.click('#tab-models');
	assert.equal(await p.inputValue('#reasoning-effort'), 'max');
	assert.match(await p.locator('#reasoning-effort option:checked').innerText(), /Max → Auto/);
	assert.deepEqual(await p.locator('#reasoning-effort option:enabled').evaluateAll(rows => rows.map(row => row.value)), ['auto']);
	assert.match(await p.locator('#window-hint').innerText(), /Above/);
	assert.equal(await last(p, 'saveAgent'), undefined);
});

test('the model summary and policy anchors describe the next turn independently of the edited layer', async t => {
	const p = await view(t, 'settings');
	const next = {
		...settings, providerStatus: [{ ...entry, key: 'missing' }],
		sessionConfig: { ...config, mode: 'aw', network: true, sandboxMode: 'no-sandbox' },
		session: { ...settings.session, overrides: ['model', 'mode', 'network', 'sandboxMode'] },
	};
	await emit(p, next);
	await p.click('#tab-models');
	assert.match(await p.innerText('#model-summary-route'), /Session · Workspace host · sample\.invalid/);
	assert.match(await p.innerText('#model-summary-status'), /Missing API key/);
	await p.click('#model-summary-action');
	await p.waitForFunction(() => document.activeElement.id === 'pe-set-key');
	assert.equal(await p.inputValue('#pe-id'), entry.id);
	assert.equal(await last(p, 'setProviderKey'), undefined, 'navigation never modifies credentials');
	const locals = [
		{ ...models[1], scope: 'local', id: 'local/unset:a', needsKey: true },
		{ ...models[1], scope: 'local', id: 'local/ready:b', needsKey: false },
	];
	await emit(p, {
		...next, sessionConfig: { ...next.sessionConfig, model: 'auto' }, models: [...models, ...locals],
		localProviders: [{ id: 'unset', needsKey: true }, { id: 'ready', models: 1 }],
	});
	assert.match(await p.innerText('#model-summary-name'), /Auto → local\/ready:b/);
	assert.match(await p.innerText('#model-summary-status'), /1 model listed/);
	await p.click('#tab-policies');
	assert.equal(await p.inputValue('#mode'), 'ro');
	assert.match(await p.innerText('#policy-warning'), /unconfined/);
	assert.equal(await p.innerText('#policy-summary [data-field="mode"] strong'), h.MODE_LABELS.aw.split(' — ')[0]);
	await p.locator('#policy-summary [data-field="network"]').press('Enter');
	assert.ok(await p.locator('#network').evaluate(node => document.activeElement === node));
	assert.equal(await last(p, 'saveAgent'), undefined);
});

test('a prompt preview belongs to one chat and a late refresh cannot restore the previous chat', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await p.click('#tab-prompts');
	const first = await last(p, 'inspectPrompts');
	await emit(p, { ...settings, session: { id: 'b', title: 'Second', overrides: [], revision: 6 } });
	const second = await last(p, 'inspectPrompts');
	assert.notEqual(first.requestId, second.requestId);
	const preview = (request, sessionId, title) => ({
		...request, refreshedAt: 1735689600000,
		preview: { title, sessionId, messages: [{ role: 'user', content: 'Message for ' + title }] },
	});
	await emit(p, preview(second, 'b', 'Second'), preview(first, 'a', 'First'));
	assert.match(await p.innerText('#inspect-prompts-meta'), /Second[\s\S]*Refreshed/);
	assert.match(await p.innerText('#inspect-prompts-list'), /Message for Second/);
	assert.doesNotMatch(await p.innerText('#inspect-prompts-list'), /First/);
	await p.click('#inspect-prompts-refresh');
	await emit(p, preview(await last(p, 'inspectPrompts'), 'a', 'Mismatch'));
	assert.doesNotMatch(await p.innerText('#inspect-prompts-list'), /Mismatch/);
});

test('availability filters preserve hidden tools and review links leave policy unchanged', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await p.click('#tab-tools');
	const prompts = {
		chat: { title: 'Example', mode: 'Plan' }, toolsBlockEnabled: true, comonad: [],
		tools: [
			{ name: 'read', visible: true, enabled: true, tokens: 9 },
			{ name: 'fetch', visible: false, enabled: true, reason: 'network is off', tokens: 15 },
		],
	};
	await emit(p, { ...await last(p, 'prompts'), prompts });
	await p.selectOption('#tl-filter', 'unavailable');
	assert.equal(await p.locator('#tl-list .pr-item').count(), 1);
	assert.match(await p.innerText('#tl-list'), /network is off/);
	assert.equal(await p.locator('#tl-list .pr-controls button:enabled').count(), 0);
	await p.getByRole('button', { name: 'Review network' }).click();
	const request = await last(p, 'selectScope');
	assert.equal(request.scope, 'session');
	await emit(p, { ...settings, selectedScope: 'session', requestId: request.requestId });
	await p.waitForFunction(() => document.activeElement.id === 'network');
	assert.equal(await last(p, 'saveAgent'), undefined);
	await switchScope(p, 'user');
	await p.click('#tab-tools');
	await emit(p, { ...await last(p, 'prompts'), prompts });
	await p.click('#tl-list .switch input');
	await p.click('#tl-save');
	assert.deepEqual((await last(p, 'saveTools')).toolPrompts, [{ name: 'read', enabled: true }, { name: 'fetch', enabled: false }]);
});

test('role search, plugin dependencies and MCP availability remain readable in a narrow view', async t => {
	const p = await view(t, 'settings');
	const panel = {
		...settings,
		plugins: { trusted: true, user: '/user/cordis.yml', writable: '/example/cordis.yml', rows: [
			{ id: 'sample', source: 'user', target: 'built-in', enabled: true, loaded: true, usedBy: ['other'] },
		] },
		subagents: { agents: [{ name: 'edit', description: 'Change files' }, { name: 'read', description: 'Explore' }] },
		mcp: [{ name: 'A', connected: true, tools: 7 }, { name: 'B', connected: true, tools: 3 }],
	};
	await emit(p, panel);
	await p.click('#tab-subagents');
	await p.fill('#subagent-filter', 'explore');
	assert.equal(await p.locator('#subagent-rows .subagent-card:visible .subagent-name').innerText(), 'read');
	await p.click('#tab-mcp');
	assert.match(await p.innerText('#mcp-list'), /Overridden by Workspace/);
	assert.doesNotMatch(await p.innerText('#mcp-list'), /7 tools/);
	await p.click(scope('workspace'));
	await emit(p, { ...panel, selectedScope: 'workspace', requestId: (await last(p, 'selectScope')).requestId });
	assert.match(await p.innerText('#mcp-list'), /Connected · 3 tools/);
	await p.click('#tab-plugins');
	await p.setViewportSize({ width: 360, height: 680 });
	assert.match(await p.innerText('#plugin-impact'), /example\/cordis\.yml/);
	assert.match(await p.innerText('#plugins'), /Used by other/);
	assert.match(await p.innerText('#plugins .plugin-write-target'), /\/user\/cordis\.yml/);
	await p.locator('#plugins .plugin-tree').press('Enter');
	assert.equal((await last(p, 'pluginTree')).id, 'sample');
	assert.equal(await last(p, 'plugins'), undefined);
	assert.ok(await p.locator('#content').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
});

test('a pending PDF follows the original chat and a refused preflight preserves both drafts', async t => {
	const p = await view(t, 'chat', 360, 620);
	const input = p.locator('#input .cm-content');
	await emit(p, chat, empty('a'));
	await input.click();
	await p.keyboard.insertText('Original');
	await input.evaluate(node => {
		const read = FileReader.prototype.readAsDataURL;
		FileReader.prototype.readAsDataURL = function (file) {
			window.finishPdf = () => read.call(this, file);
		};
		const data = new DataTransfer();
		data.items.add(new File(['%PDF-1.4'], 'design.pdf', { type: 'application/pdf' }));
		node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
	});
	await p.keyboard.press('Enter');
	assert.equal(await last(p, 'send'), undefined);
	await emit(p, { ...chat, sessionId: 'b' }, empty('b'));
	await p.keyboard.insertText('In chat B');
	assert.equal(await p.locator('#composer-images .composer-doc').count(), 0);
	await emit(p, chat, empty('a'));
	await p.evaluate(() => window.finishPdf());
	await p.locator('#attachments-toggle').waitFor();
	assert.match(await p.locator('#attachments-toggle').innerText(), /1 attachment/);
	await p.click('#attachments-toggle');
	await p.locator('#composer-images .composer-doc').waitFor();
	assert.equal(await last(p, 'send'), undefined, 'switching chats during a read cancels submission');
	assert.equal((await input.innerText()).trim(), 'Original');
	await input.press('Enter');
	const submitted = await last(p, 'send');
	assert.equal(submitted.sessionId, 'a');
	assert.equal(submitted.attachments[0].name, 'design.pdf');
	assert.match(submitted.attachments[0].data, /^data:application\/pdf;base64,/);
	await p.keyboard.press('End');
	await p.keyboard.insertText(' plus more');
	await emit(p, { type: 'send-refused', requestId: submitted.requestId });
	assert.equal((await input.innerText()).trim(), 'Original plus more');
	await p.click('.draft-recovery');
	assert.equal((await input.innerText()).trim(), 'Original');
	assert.equal(await p.locator('#composer-images .composer-doc').count(), 1);
	await emit(p, { ...chat, sessionId: 'b' }, empty('b'));
	assert.equal((await input.innerText()).trim(), 'In chat B');
});

test('paused turns distinguish interrupted approvals from uncertain model requests', async t => {
	const p = await view(t, 'chat', 320, 520);
	const pause = { kind: 'model', outcome: 'unknown', pauseId: 'req', message: 'Connection lost' };
	await emit(p, { ...chat, suspended: true, pause }, empty('a'));
	const box = p.locator('.paused-turn');
	assert.match(await box.innerText(), /may send the request twice/);
	assert.equal(await last(p, 'resume'), undefined);
	await box.locator('button').click();
	assert.deepEqual(await last(p, 'resume'), { type: 'resume', sessionId: 'a', pauseId: 'req' });
	assert.equal(await box.locator('button').isDisabled(), true);
	await emit(p, { ...chat, suspended: true, pause: { kind: 'approval', pauseId: 'approval' } });
	assert.equal(await box.locator('button').innerText(), 'Review calls');
	assert.doesNotMatch(await box.innerText(), /retry request/i);
});

test('scope navigation remains usable if checking a chat takes too long or fails', async t => {
	const p = await view(t, 'settings', 500, 600);
	await emit(p, settings);
	await p.click('#tab-policies');
	await p.click(scope('session'));
	const check = await last(p, 'selectScope');
	await switchScope(p, 'workspace');
	await emit(p, { ...settings, selectedScope: 'session', requestId: check.requestId });
	assert.equal(await p.inputValue('#mode'), 'sw');
	assert.equal(await p.getAttribute(scope('workspace'), 'aria-checked'), 'true');
	await p.click(scope('session'));
	const retry = await last(p, 'selectScope');
	await emit(p, { type: 'error', requestId: retry.requestId, message: 'Active chat unavailable' });
	assert.equal(await p.getAttribute(scope('workspace'), 'aria-checked'), 'true');
	assert.match(await p.locator('#save-status').innerText(), /unavailable/);
});

test('MCP keeps edits made during a save and cannot revive a deleted row on reload failure', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await p.click('#tab-mcp');
	await p.click('#mcp-list .provider-list-row');
	await p.fill('#mcp-command', 'changed');
	await p.click('#mcp-editor-save');
	const first = await last(p, 'saveMcp');
	await p.fill('#mcp-command', 'user');
	await emit(p, { type: 'ok', requestId: first.requestId });
	assert.equal(await p.inputValue('#mcp-command'), 'user');
	assert.equal(await p.isEnabled('#mcp-editor-save'), true);
	await p.click('#mcp-editor-save');
	const next = await last(p, 'saveMcp');
	assert.deepEqual(JSON.parse(next.baseJson), JSON.parse(first.json));
	assert.equal(JSON.parse(next.json).A.command, 'user');
	await emit(p, { type: 'ok', requestId: next.requestId });
	await p.click('#mcp-list .provider-list-row');
	await p.click('#mcp-editor-delete');
	await p.click('dialog[open] button.primary');
	const removal = await last(p, 'saveMcp');
	assert.deepEqual(JSON.parse(removal.json), {});
	await emit(p, { type: 'ok', requestId: removal.requestId, reloadFailed: true, message: 'Reload failed' });
	assert.equal(await p.isVisible('#mcp-editor'), false);
	assert.equal(await p.locator('#mcp-list button.provider-list-row').count(), 0);
	assert.match(await p.locator('#save-status').innerText(), /Reload failed/);
});

test('switching MCP transport names removed fields and Escape cancels deferred navigation', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await switchScope(p, 'workspace');
	await p.click('#tab-mcp');
	await p.click('#mcp-list .provider-list-row');
	await p.selectOption('#mcp-kind', 'http');
	await p.fill('#mcp-url', 'https://example.invalid/mcp');
	await p.click(scope('user'));
	await p.click('dialog[open] button.primary');
	assert.match(await p.locator('dialog[open]').innerText(), /command, args, env/);
	await p.keyboard.press('Escape');
	assert.equal(await last(p, 'saveMcp'), undefined);
	await p.click('#mcp-editor-save');
	await p.click('dialog[open] button.primary');
	const saved = await last(p, 'saveMcp');
	const { command, args, env, ...other } = server;
	assert.deepEqual(JSON.parse(saved.json).B, { ...other, url: 'https://example.invalid/mcp' });
	await emit(p, { type: 'ok', requestId: saved.requestId });
	assert.equal(await p.getAttribute(scope('workspace'), 'aria-checked'), 'true');
});

test('display changes leave model context alone and a disabled Tools block leads to its own switch', async t => {
	const p = await view(t, 'settings');
	const panel = {
		...settings,
		labels: { ...settings.labels, displays: { rendered: 'Rendered', raw: 'Raw' } },
		layerKeys: { ...settings.layerKeys, workspace: [...settings.layerKeys.workspace, 'prompts'] },
	};
	await emit(p, panel);
	await p.click('button[data-jump="ui"]');
	await p.waitForFunction(() => document.activeElement.id === 'display');
	await p.selectOption('#display', 'raw');
	assert.match(await p.innerText('#display-example'), /full file-read record/);
	const saved = await last(p, 'saveAgent');
	assert.deepEqual(saved.config, { displayForm: 'raw' });
	assert.equal(await last(p, 'send'), undefined);
	await emit(p, { type: 'ok', requestId: saved.requestId });
	await p.click('#tab-tools');
	const prompts = {
		chat: { title: 'Example', mode: 'Plan' }, toolsBlockEnabled: false,
		comonad: [{ id: 'comonad-tools', name: 'Tools', enabled: false, prefix: '' }],
		tools: [{ name: 'read', visible: false, enabled: true, reason: 'the Tools block is off' }],
	};
	await emit(p, { ...await last(p, 'prompts'), prompts });
	await p.getByRole('button', { name: 'Review Tools block' }).click();
	assert.equal((await last(p, 'selectScope')).scope, 'workspace');
	const request = await last(p, 'prompts');
	assert.equal(request.scope, 'workspace');
	await emit(p, { ...request, prompts });
	await p.waitForFunction(() => document.activeElement.id === 'prompt-tools-switch');
	assert.equal(await p.isChecked('#prompt-tools-switch'), false);
	assert.equal(await last(p, 'savePrompts'), undefined);
});

test('short chat preserves reading space, failure evidence and keyboard access to every menu', async t => {
	const p = await view(t, 'chat', 320, 520);
	const tool = (id, result) => ({
		kind: 'tool', id, name: 'read_file', args: '{"path":"src/review.md"}', result, ms: 150,
	});
	const turn = { index: 0, at: Date.now() - 9000, prompt: '检查一下代码', steps: [
		{ kind: 'thought', text: 'Working on a review', ms: 520 }, tool('1', 'body {}'),
		tool('2', 'Rejected: policy'), tool('3', 'Error: absent'), { kind: 'text', text: '以下项目需要逐项检查。' },
	] };
	const files = Array.from({ length: 10 }, (_, index) => ({
		path: 'src/webview/chat' + index + '.ts', additions: 7, deletions: 4, dirty: index === 0, changedOutside: index === 3,
	}));
	const todos = Array.from({ length: 8 }, (_, id) => ({ text: '复查工作区变更 ' + id, status: 'pending' }));
	await emit(p, { ...chat, autoCollapseProcess: true, mode: 'execute', approval: 'whitelist', todos },
		{ ...empty('a'), turns: [turn], totalTurns: 1 }, { type: 'changes', sessionId: 'a', files },
		{ type: 'models', models });
	await p.click('#input .cm-content');
	await p.keyboard.insertText('Checking one line\n'.repeat(16));
	assert.equal(await p.isVisible('.tool-card[data-status="ok"]'), false);
	assert.ok(await p.isVisible('.tool-card[data-status="denied"]'));
	assert.ok(await p.isVisible('.tool-card[data-status="error"]'));
	await p.locator('.process-anchor').first().click();
	assert.ok(await p.isVisible('.tool-card[data-status="ok"]'));
	assert.equal(await p.isVisible('#changes-list'), false);
	assert.match(await p.locator('#changes-title').innerText(), /2 need review/);
	await p.click('#changes-toggle');
	assert.ok(await p.isVisible('#changes-list'));
	await p.click('#todos-toggle');
	assert.ok(await p.isVisible('#todos-list'));
	assert.equal(await p.isVisible('#changes-list'), false);
	await p.click('#todos-toggle');
	const fits = async (selector, width) => {
		const box = await p.locator(selector).boundingBox();
		assert.ok(box && box.x >= 7.9 && box.x + box.width <= width - 7.9 &&
			box.y >= 7.9 && box.y + box.height <= 512.1, JSON.stringify({ selector, width, box }));
	};
	for (const width of [280, 300, 320, 360, 420, 560, 800]) {
		await p.setViewportSize({ width, height: 520 });
		await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
		assert.ok((await p.locator('#messages').boundingBox()).height >= 160, 'reading space at ' + width);
		for (const selector of ['#send', '#changes-review']) {
			assert.ok(await p.locator(selector).evaluate(control => {
				const b = control.getBoundingClientRect();
				return b.left >= 0 && b.right <= window.innerWidth && b.bottom <= window.innerHeight &&
					control.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
			}), selector + ' is reachable at ' + width);
		}
		for (const id of ['generate', 'sandbox', 'mode', 'approval', 'model']) {
			await p.focus('[data-control="' + id + '"] .pill-trigger');
			await p.keyboard.press('ArrowDown');
			await fits('#' + id + '-choices', width);
			if (id === 'model') {
				await p.keyboard.press('ArrowRight');
				await fits('#model-submenu', width);
				await p.keyboard.press('Escape');
			}
			await p.keyboard.press('Escape');
			assert.equal(await p.evaluate(() => document.activeElement.closest('[data-control]')?.dataset.control), id);
		}
	}
	await p.setViewportSize({ width: 480, height: 830 });
	await p.locator('#todos-list').waitFor({ state: 'visible' });
	assert.ok(await p.isVisible('#changes-list'));
	await emit(p, { ...chat, sessionId: 'b' }, empty('b'), { type: 'changes', sessionId: 'a', files });
	assert.equal(await p.isVisible('#changes-toggle'), false, 'a late change list cannot follow the user to another chat');
});

test('all nine pages fit the available width across file and chat scopes', async t => {
	const p = await view(t, 'settings', 1280, 720);
	await emit(p, settings);
	const pages = ['models', 'policies', 'agent', 'ui', 'prompts', 'mcp', 'plugins', 'subagents', 'tools'];
	for (const width of [1280, 960, 720, 640, 500, 360]) {
		await p.setViewportSize({ width, height: 720 });
		for (const layer of ['workspace', 'session', 'user']) {
			await switchScope(p, layer);
			const issues = await p.evaluate(async tabs => {
				const errors = [];
				for (const name of tabs) {
					document.querySelector('#tab-' + name).click();
					await new Promise(resolve => requestAnimationFrame(resolve));
					const pane = document.querySelector('[data-pane="' + name + '"]');
					const content = document.querySelector('#content');
					const extra = content.scrollWidth - content.clientWidth;
					if (extra > 1 || pane.hidden || pane.offsetWidth < 100 || document.documentElement.scrollWidth > window.innerWidth + 1) {
						errors.push({ name, extra, hidden: pane.hidden, width: pane.offsetWidth });
					}
				}
				return errors;
			}, pages);
			assert.deepEqual(issues, [], 'viewport ' + width + ', ' + layer);
		}
	}
});

test('validation opens advanced fields, focuses the cause and never echoes invalid header contents', async t => {
	const p = await view(t, 'settings', 500, 680);
	await emit(p, settings);
	await p.click('#tab-models');
	await p.click('#provider-list .provider-list-row');
	await p.locator('#pe-headers').evaluate(node => { node.closest('details').open = true; });
	await p.fill('#pe-headers', '{"X-Test": "SENSITIVE_FIXTURE"');
	await p.locator('#pe-headers').evaluate(node => { node.closest('details').open = false; });
	await p.click('#pe-save');
	assert.equal(await last(p, 'saveProvider'), undefined);
	assert.equal(await p.evaluate(() => document.activeElement.id), 'pe-headers');
	assert.equal(await p.getAttribute('#pe-headers', 'aria-invalid'), 'true');
	assert.doesNotMatch(await p.locator('#save-status').innerText(), /SENSITIVE_FIXTURE/);
	assert.match(await p.locator('#pe-headers-validation').innerText(), /Invalid JSON/);
	await p.fill('#pe-headers', '{}');
	assert.equal(await p.getAttribute('#pe-headers', 'aria-invalid'), null);
	await p.fill('#pe-base', 'bad');
	await p.click('#pe-save');
	const save = await last(p, 'saveProvider');
	await emit(p, { type: 'error', requestId: save.requestId, field: 'base', message: 'Expected an HTTP URL' });
	assert.equal(await p.evaluate(() => document.activeElement.id), 'pe-base');
	assert.equal(await p.getAttribute('#pe-base', 'aria-errormessage'), 'pe-base-validation');
	await p.click('#tab-mcp');
	await p.getByRole('button', { name: 'Discard changes' }).click();
	await p.click('#mcp-add');
	await p.fill('#mcp-id', 'A');
	await p.click('#mcp-editor-save');
	assert.equal(await p.evaluate(() => document.activeElement.id), 'mcp-id');
	assert.match(await p.locator('#mcp-id-validation').innerText(), /already exists/);
	assert.equal(await last(p, 'saveMcp'), undefined);
});

test('unfinished answers follow their question, respect IME keys and clear on withdrawal', async t => {
	const p = await view(t, 'chat', 360, 620);
	const message = { type: 'question', id: 'q-1', sessionId: 'a', question: '选择检查项', multi: true, options: ['文档', '测试'] };
	const active = { ...chat, pendingDecisionIds: ['q-1'] };
	const other = { ...chat, sessionId: 'b', pendingDecisionIds: [] };
	const text = p.locator('.question textarea');
	await emit(p, active, empty('a'), message);
	await p.locator('.question input[type=checkbox]').last().check();
	await text.fill('补充说明');
	await text.evaluate(node => {
		node.setSelectionRange(1, 3);
		node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
		node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	});
	assert.equal(await last(p, 'answer'), undefined);
	assert.equal(await last(p, 'stop'), undefined);
	await emit(p, other, empty('b'));
	assert.equal(await text.count(), 0);
	await emit(p, active, empty('a'), message, message);
	assert.equal(await text.count(), 1);
	assert.equal(await text.inputValue(), '补充说明');
	assert.deepEqual(await text.evaluate(node => [node.selectionStart, node.selectionEnd]), [1, 3]);
	assert.equal(await p.locator('.question input[type=checkbox]').last().isChecked(), true);
	assert.equal(await p.isEnabled('button[data-q="send"]'), true);
	await emit(p, other, empty('b'), { type: 'question-withdraw', ids: ['q-1'] }, active, empty('a'), message);
	assert.equal(await text.inputValue(), '');
	assert.equal(await p.isEnabled('button[data-q="send"]'), false);
	await text.fill('重新选择');
	await text.press('Enter');
	assert.deepEqual(await last(p, 'answer'), { type: 'answer', sessionId: 'a', id: 'q-1', answers: [], manual: '重新选择' });
});

test('a late file save acknowledgement cannot restore tool availability from the previous chat', async t => {
	const p = await view(t, 'settings');
	await emit(p, settings);
	await p.click('#tab-tools');
	const viewFor = (sessionId, name) => ({
		sessionId, chat: { title: sessionId, mode: 'Plan' }, toolsBlockEnabled: true, comonad: [],
		tools: [{ name, visible: true, enabled: true, tokens: 10 }],
	});
	const first = viewFor('a', 'tool_a');
	await emit(p, { ...await last(p, 'prompts'), prompts: first });
	await p.click('#tl-list .switch input');
	await p.click('#tl-save');
	const save = await last(p, 'saveTools');
	await emit(p, { ...settings, session: { id: 'b', title: 'Second', revision: 11, overrides: [] } });
	await emit(p, { ...await last(p, 'prompts'), prompts: viewFor('b', 'tool_b') },
		{ type: 'prompts', scope: 'user', saved: 'tools', requestId: save.requestId, prompts: first });
	assert.match(await p.innerText('#tl-chat'), /^b · Plan/);
	await emit(p, { ...await last(p, 'prompts'), prompts: viewFor('b', 'tool_b') });
	assert.doesNotMatch(await p.innerText('#tl-list'), /tool_a/);
	assert.match(await p.innerText('#tl-list'), /tool_b/);
	assert.equal(await p.isDisabled('#tl-save'), true);
});

test('forced colors and reduced motion keep chat and settings usable with larger text', async t => {
	for (const name of ['chat', 'settings']) {
		const p = await view(t, name, name === 'chat' ? 320 : 360, 600);
		await p.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
		await p.evaluate(() => {
			document.body.classList.add('vscode-high-contrast');
			document.documentElement.style.setProperty('--vscode-font-size', '17px');
			document.documentElement.style.setProperty('--vscode-editor-font-size', '17px');
		});
		if (name === 'chat') {
			await emit(p, chat, empty('a'), { type: 'question', id: 'q', sessionId: 'a',
				question: '下一步应该做什么？', options: ['检查配置', '核对工作区路径'] });
			await p.locator('textarea.q-input').focus();
			await p.keyboard.press('Tab');
			assert.equal(await p.evaluate(() => document.activeElement?.dataset.q), 'send');
			assert.equal(await p.locator('.msg.question').evaluate(node => getComputedStyle(node).animationName), 'none');
			await p.locator('[data-control="mode"] .pill-trigger').focus();
			await p.keyboard.press('ArrowDown');
			const menu = await p.locator('#mode-choices').boundingBox();
			assert.ok(menu && menu.x >= 7.9 && menu.x + menu.width <= 312.1);
			await p.keyboard.press('Escape');
		} else {
			await emit(p, settings);
			await p.click('#tab-models');
			await p.focus(scope('user'));
			await p.keyboard.press('ArrowRight');
			assert.equal(await p.getAttribute(scope('workspace'), 'aria-checked'), 'true');
			assert.equal(await p.locator(scope('workspace')).evaluate(node => getComputedStyle(node).outlineStyle), 'solid');
			assert.equal(await p.locator('#content').evaluate(node => node.scrollWidth - node.clientWidth), 0);
		}
		assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
	}
});

test('returning to a chat restores its first visible turn and leaves pinned chats at the end', async t => {
	const p = await view(t, 'chat', 360, 600);
	const items = Array.from({ length: 24 }, (_, index) => ({
		index, at: 500 + index, prompt: 'Read ' + index, steps: [{ kind: 'text', text: '分析说明与建议。'.repeat(6) }],
	}));
	const full = id => ({ ...empty(id), turns: items, totalTurns: items.length });
	const other = { ...chat, sessionId: 'b' };
	await emit(p, chat, full('a'));
	const move = async () => {
		await p.locator('#messages').evaluate(node => {
			node.scrollTop += node.querySelectorAll(':scope > .turn')[4].getBoundingClientRect().top -
				node.getBoundingClientRect().top + 19;
			node.dispatchEvent(new Event('scroll'));
		});
	};
	const offset = () => p.locator('#messages').evaluate(node =>
		node.querySelectorAll(':scope > .turn')[4].getBoundingClientRect().top - node.getBoundingClientRect().top);
	const distance = () => p.locator('#messages').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
	await move();
	assert.ok(await distance() > 1000);
	const before = await offset();
	await emit(p, other, full('b'));
	assert.ok(await distance() < 8);
	await emit(p, chat, full('a'));
	assert.ok(Math.abs(await offset() - before) <= 1);
	assert.equal(await p.isVisible('#jump-latest'), true);
	await emit(p, other, full('b'), chat, { ...full('a'), turns: items.slice(12), firstTurnIndex: 12, hasMore: true });
	assert.match(await p.innerText('.load-older button'), /resume reading/);
	assert.equal(await last(p, 'loadOlder'), undefined);
	await p.click('.load-older button');
	assert.equal((await last(p, 'loadOlder')).before, 12);
	await emit(p, { ...full('a'), turns: items.slice(0, 12), firstTurnIndex: 0, hasMore: false, prepend: true });
	assert.ok(Math.abs(await offset() - before) <= 1);
	await emit(p, other, full('b'), chat, { ...full('a'), turns: items.map(item => ({ ...item, at: item.at + 9000 })) });
	assert.ok(await distance() < 8, 'a replaced transcript has no matching turn');
});
