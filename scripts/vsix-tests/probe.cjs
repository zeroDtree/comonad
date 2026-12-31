// SPDX-License-Identifier: AGPL-3.0-only
// Loaded as a user Cordis plugin inside the isolated home. No test commands enter shipping code.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const vscode = require('vscode');

function probe(ctx) {
	const command = vscode.commands.registerCommand('comonad.vsix.probe', async phase => {
		await plugins(ctx, phase);
		if (phase === 'seed') {
			return { seeded: true };
		}
		if (phase === 'restart') {
			return { reinstalled: true };
		}
		const result = await exercise(ctx.localModelClient);
		if (phase === 'fresh') {
			await ctx.plugins.uninstall('comonad-plugin-math');
		}
		return { ...result, pdfPage: 2 };
	});
	ctx.effect(() => () => command.dispose());
}
probe.inject = ['plugins', 'localModelClient', 'chatWebview', 'references'];
module.exports = probe;

async function plugins(ctx, phase) {
	const math = 'comonad-plugin-math';
	const pdf = 'comonad-plugin-pdf';
	const row = id => ctx.plugins.state().find(item => item.id === id);
	const sources = ctx.plugins.bundled();
	const bundle = id => sources.find(item => item.id === id).dir;
	if (phase === 'restart') {
		assert.equal(row(math), undefined, 'uninstalled default reappeared after restart');
		await ctx.plugins.install(bundle(math), math);
	} else if (phase === 'upgrade') {
		assert.equal(row(math)?.enabled, false, 'the M0 opt-out must persist');
		assert.equal(row(pdf)?.loaded, true, 'the M0 PDF row must survive an upgrade');
		await ctx.plugins.set(math, { disabled: false });
	} else {
		assert.equal(row(math)?.loaded, true, 'fresh installs enable the bundled Math plugin');
		assert.equal(row(pdf), undefined, 'PDF is opt-in');
		await ctx.plugins.install(bundle(pdf));
	}
	if (phase === 'fresh') {
		await ctx.plugins.uninstall(pdf);
		assert.equal(ctx.references.supports('pdf'), false);
		await ctx.plugins.install(bundle(pdf), pdf);
	}
	for (const id of [math, pdf]) {
		assert.equal(ctx.plugins.state().filter(item => item.id === id).length, 1);
		assert.equal(row(id.slice('comonad-plugin-'.length)), undefined);
		assert.equal(row(id)?.loaded, true, `${id}: ${row(id)?.error}`);
		const bytes = dir => readFileSync(join(dir, 'dist', 'index.js'));
		assert.ok(bytes(bundle(id)).equals(bytes(ctx.plugins.installedDirOf(id))), `stale copy of ${id}`);
	}
	const assets = ctx.chatWebview.list().find(item => item.id === 'math');
	assert.ok(assets?.scripts?.length && assets?.styles?.length);
	for (const file of [...assets.scripts, ...assets.styles]) {
		assert.ok(existsSync(file));
	}
	if (phase === 'seed') {
		await ctx.plugins.set(math, { disabled: true });
		assert.equal(row(math).enabled, false);
		return;
	}
	const request = { kind: 'file', path: 'sample.pdf', range: { start: 2, end: 2 } };
	const scope = { workingDirectory: join(process.env.COMONAD_HOME, 'fixtures'), sandboxMode: 'workspace-read', denyReadPaths: [] };
	const result = await ctx.references.resolveAll([request], scope, new AbortController().signal);
	const document = result.attachments.find(part => part.kind === 'document');
	assert.equal(document?.pageCount, 2, JSON.stringify(result.errors));
	assert.match(document.text, /Second page/);
	assert.doesNotMatch(document.text, /First page/);
}

const model = 'custom:matrix';
function context(signal = new AbortController().signal) {
	return { conversationId: 'matrix', turnId: randomUUID(), requestId: randomUUID(), signal };
}

async function exercise(client) {
	// M0 put invoke on the client, current versions put it on the injected transport. Preserve the
	// actual RPC dispatch and discard exactly one response after the local model has finished.
	assert.equal(await client.ensureReady(), true);
	const endpoint = client.transport ?? client;
	const invoke = endpoint.invoke;
	assert.equal(typeof invoke, 'function', 'expected a VS Code command transport');
	const methods = [];
	let connectionId;
	let dropped = false;
	endpoint.invoke = async function (request, ...rest) {
		const response = await invoke.call(this, request, ...rest);
		assert.equal(request.protocol, 3);
		assert.equal(response.protocol, 3);
		assert.equal(response.requestId, request.requestId);
		assert.ok(!JSON.stringify([request, response]).includes(process.env.COMONAD_VSIX_FIXTURE_KEY));
		methods.push(request.method);
		if (request.method === 'bridge.hello') {
			assert.ok(response.result.capabilities.includes('model.streaming'));
			assert.equal(response.result.connectionId, request.connectionId);
			connectionId = request.connectionId;
		}
		if (!dropped && request.method === 'model.complete' && request.params.prompt === 'lost') {
			assert.equal(response.result.text, 'matrix-reply');
			dropped = true;
			throw new Error('matrix response lost');
		}
		return response;
	};
	try {
		assert.equal(await client.reconnect(), true);
		assert.ok(connectionId);
		const catalog = await client.catalog({ refresh: true });
		assert.ok(catalog.choices.some(choice => choice.id === model));
		const stream = (content, onEvent, signal) => client.chat({
			model, messages: [{ role: 'user', content }], tools: [], onEvent, ctx: context(signal),
		});
		const deltas = [];
		const large = await stream(`chunks ${'🙂汉'.repeat(80_000)}`, event => {
			if (event.type === 'text') {
				deltas.push(event.text);
			}
		});
		assert.equal(large.message.content, 'matrix-reply');
		assert.deepEqual(deltas, ['matrix-', 'reply']);
		const chunks = methods.filter(method => method === 'model.chunk').length;
		assert.ok(chunks >= 3);
		const controller = new AbortController();
		await assert.rejects(stream('cancel', event => {
			if (event.type === 'text') {
				controller.abort();
			}
		}, controller.signal), /abort|cancel|stopped/i);
		assert.ok(controller.signal.aborted);
		// Force loss of the actual v3 lease and let the installed client negotiate another one.
		const close = await vscode.commands.executeCommand('comonad.local.rpc', {
			protocol: 3, connectionId, requestId: randomUUID(), method: 'bridge.close',
		});
		assert.equal(close.ok, true);
		const helloCount = () => methods.filter(method => method === 'bridge.hello').length;
		const before = helloCount();
		assert.equal((await stream('reconnect')).message.content, 'matrix-reply');
		assert.ok(helloCount() > before);
		assert.ok(methods.includes('model.cancel'));
		const call = prompt => ({ model, system: 'Reply briefly.', prompt, ctx: context() });
		const interrupted = pattern => error => {
			assert.match(error.message, pattern);
			if (client.transport) {
				assert.equal(error.name, 'ModelBridgePausedError');
				assert.equal(error.outcome, 'unknown');
				assert.equal(error.retryable, false);
			}
			return true;
		};
		await assert.rejects(client.complete(call('lost')), interrupted(/matrix response lost/));
		assert.ok(dropped);
		assert.equal(await client.reconnect(), true);
		await assert.rejects(client.complete({ ...call('timeout'), timeoutMs: 750 }), interrupted(/timed out|exceeded|timeout/i));
		assert.equal(await client.reconnect(), true);
		assert.equal(await client.completeQuiet({ ...call('quiet'), maxTokens: 20, thinkingMaxTokens: 32 }), 'matrix-reply');
		return { protocol: 3, chunks, hellos: helloCount(), cancelled: true, dropped, timedOut: true };
	} finally {
		endpoint.invoke = invoke;
	}
}
