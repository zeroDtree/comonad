// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
	existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
	client, methods, ndJsonStream, PROTOCOL_VERSION, type ClientCapabilities, type CreateElicitationRequest,
	type NewSessionRequest, type RequestPermissionRequest, type SessionNotification,
} from '@agentclientprotocol/sdk';

const cli = resolve(process.env.COMONAD_TEST_EXECUTABLE ?? 'dist/comonad.cjs');
const rpc = methods.agent.session;
const prefix = '_io.github.zerodtree.comonad/';
const key = 'acp-fixture-only-secret';

async function until(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (condition()) {
			return;
		}
		await delay(20);
	}
	assert.fail('Timed out waiting for ACP event.');
}

/** An isolated CLI process per client. The only provider is a local streaming HTTP fixture. */
async function fixture(t: TestContext, settings: Record<string, unknown> = {}, clientCapabilities: ClientCapabilities = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'comonad-acp-')));
	const home = join(root, 'home');
	const cwd = join(root, 'workspace');
	mkdirSync(join(home, '.comonad'), { recursive: true, mode: 0o700 });
	mkdirSync(cwd);
	const calls: string[] = [];
	const errors: unknown[] = [];
	const server = createServer((req, res) => {
		if (req.method === 'GET' && req.url === '/v1/models') {
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fake' }] }));
			return;
		}
		let body = '';
		req.setEncoding('utf8').on('data', chunk => { body += chunk; });
		req.on('end', () => {
			try {
				assert.equal(req.url, '/v1/chat/completions');
				assert.equal(req.headers.authorization, 'Bearer ' + key);
				const { messages, model, stream } = JSON.parse(body);
				assert.equal(model, 'fake');
				assert.equal(stream, true);
				const last = messages.at(-1);
				calls.push(body);
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				const send = (delta: object, finish_reason: string | null = null) => {
					res.write('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
				};
				if (last.role === 'user' && last.content === 'wait') {
					send({ content: 'waiting' });
					return;
				}
				const tool = (name: string, args: object) => {
					send({ tool_calls: [{ index: 0, id: 'call_fixture', type: 'function',
						function: { name, arguments: JSON.stringify(args) },
					}] });
					send({}, 'tool_calls');
				};
				if (last.role === 'user' && String(last.content).startsWith('write ')) {
					tool('write_file', { path: last.content.slice(6), content: 'change made by agent' });
				} else if (last.role === 'user' && last.content === 'task board') {
					tool('task_graph', {
						objective: 'Make tea', mode: 'model',
						nodes: ['boil', 'pour'].map((id, index) => ({
							id, title: id, role: 'general-purpose', objective: id + ' the water',
							acceptance: [{ id: 'a1', description: 'water ready', check: 'evidence' }],
							dependsOn: index === 0 ? [] : ['boil'],
						})),
					});
				} else if (last.role === 'user' && last.content === 'ask') {
					tool('ask_user', { question: 'Which tea?', options: ['green', 'black'] });
				} else {
					send({ reasoning_content: 'internal reasoning' });
					send({ content: '你好 acp-fixture-' });
					send({ content: 'only-secret!' });
					send({}, 'stop');
				}
				res.end('data: [DONE]\n\n');
			} catch (error) {
				errors.push(error);
				res.writeHead(400).end();
			}
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	writeFileSync(join(home, '.comonad', 'settings.json'), JSON.stringify({
		model: 'test:fake', mode: 'sw', approval: 'manual', checkpoints: true, memory: false, instructions: false,
		providers: {
			test: { provider: 'custom', model: 'fake', wire: 'chat-completions', keySource: 'env',
				base: 'http://127.0.0.1:' + address.port + '/v1', keyEnv: 'FIXTURE_KEY' },
		},
		...settings,
	}));
	const clients = new Set<() => Promise<void>>();
	t.after(async () => {
		try {
			await Promise.all([...clients].map(close => close()));
			assert.deepEqual(errors, []);
		} finally {
			server.close();
			server.closeAllConnections();
			rmSync(root, { recursive: true, force: true });
		}
	});

	async function connect(...args: string[]) {
		const child = spawn(process.execPath, [cli, 'acp', ...args], {
			cwd, env: { PATH: process.env.PATH, HOME: home, COMONAD_HOME: home, FIXTURE_KEY: key },
		});
		const exit = once(child, 'exit');
		const data: Buffer[] = [];
		child.stdout.on('data', chunk => data.push(chunk));
		let stderr = '';
		child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
		const updates: SessionNotification[] = [];
		const permissions: RequestPermissionRequest[] = [];
		const questions: CreateElicitationRequest[] = [];
		const response = { choice: 'allow' };
		const connection = client({ name: 'Comonad integration tests' })
			.onNotification(methods.client.session.update, ({ params }) => { updates.push(params); })
			.onRequest(methods.client.elicitation.create, ({ params }) => {
				questions.push(params);
				return { action: 'accept', content: { answer: 'green' } };
			})
			.onRequest(methods.client.session.requestPermission, async ({ params }) => {
				permissions.push(params);
				if (response.choice === 'ignore') {
					return new Promise<never>(() => {});
				}
				return { outcome: { outcome: 'selected', optionId: response.choice } };
			})
			.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
		const { agent } = connection;
		const setup: NewSessionRequest = { cwd, mcpServers: [] };
		async function close() {
			clients.delete(close);
			child.stdin.end();
			const force = setTimeout(() => child.kill('SIGKILL'), 3500);
			const [code, signal] = await exit;
			clearTimeout(force);
			assert.equal(signal, null, stderr);
			assert.equal(code, 0, stderr);
			const stdout = Buffer.concat(data).toString();
			assert.ok(!stdout.includes(key) && !stderr.includes(key), 'credential was not masked');
			assert.ok(!stdout.includes('internal reasoning'));
			for (const line of stdout.trimEnd().split('\n')) {
				assert.equal(JSON.parse(line).jsonrpc, '2.0');
			}
		}
		clients.add(close);
		const init = await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities });
		return {
			agent, init, updates, permissions, questions, response, close, setup,
			create: async () => (await agent.request(rpc.new, setup)).sessionId,
			prompt: (sessionId: string, text: string) => agent.request(rpc.prompt, { sessionId, prompt: [{ type: 'text', text }] }),
			messages: (id: string) => updates.flatMap(({ sessionId, update }) =>
				sessionId === id && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
					? [update.content.text] : []),
		};
	}
	return { cwd, home, calls, connect };
}

test('standard ACP v1 creates independent drafts, streams and restores across processes', async t => {
	const peer = await fixture(t);
	const a = await peer.connect();
	assert.equal(a.init.protocolVersion, 1);
	assert.equal(a.init.agentCapabilities?.loadSession, true);
	assert.deepEqual(a.init.agentCapabilities?.sessionCapabilities, { list: {}, resume: {} });
	assert.deepEqual((await a.agent.request(rpc.list, {})).sessions, []);
	assert.ok(!existsSync(join(peer.home, '.comonad', 'state')));
	assert.equal(peer.calls.length, 0);
	const first = await a.create();
	const second = await a.create();
	assert.notEqual(first, second);
	assert.deepEqual((await a.agent.request(rpc.list, {})).sessions, []);
	assert.equal((await a.prompt(first, 'hello ' + key)).stopReason, 'end_turn');
	assert.deepEqual(a.messages(first), ['你好 ', '[redacted]!']);
	assert.deepEqual(a.messages(second), []);
	assert.equal((await a.prompt(second, 'next')).stopReason, 'end_turn');
	assert.deepEqual(a.messages(second), a.messages(first));
	await a.close();

	const b = await peer.connect();
	const rows = (await b.agent.request(rpc.list, { cwd: peer.cwd })).sessions;
	assert.deepEqual(new Set(rows.map(item => item.sessionId)), new Set([first, second]));
	assert.ok(rows.every(item => item.cwd === peer.cwd));
	assert.ok(rows.some(item => item.title?.includes('[redacted]')));
	await assert.rejects(b.prompt(first, 'must open first'), { code: -32002 });
	await b.agent.request(rpc.resume, { ...b.setup, sessionId: second });
	assert.equal(b.updates.length, 0);
	await b.agent.request(rpc.load, { ...b.setup, sessionId: first });
	assert.deepEqual(b.updates.map(row => row.update.sessionUpdate), ['user_message_chunk', 'agent_message_chunk']);
	assert.deepEqual(b.messages(first), ['你好 [redacted]!']);
	assert.equal((await b.prompt(second, 'continued')).stopReason, 'end_turn');
	assert.equal(peer.calls.length, 3);
	const { messages }: { messages: Array<{ role: string; content: string }> } = JSON.parse(peer.calls[2]);
	const prompts = messages.filter(item => item.role === 'user').map(item => item.content);
	assert.ok(prompts.includes('next') && prompts.at(-1) === 'continued');
	assert.ok(!prompts.some(text => text.startsWith('hello ')));
});

test('session/cancel interrupts one live SSE response without affecting another draft', async t => {
	const peer = await fixture(t);
	const a = await peer.connect();
	const id = await a.create();
	const other = await a.create();
	const stalled = a.prompt(id, 'wait');
	await until(() => a.messages(id).includes('waiting'));
	await assert.rejects(a.prompt(id, 'busy'), { code: -32600 });
	assert.equal((await a.prompt(other, 'still live')).stopReason, 'end_turn');
	await a.agent.notify(rpc.cancel, { sessionId: id });
	assert.equal((await stalled).stopReason, 'cancelled');
	assert.deepEqual(a.messages(id), ['waiting']);
	assert.equal((await a.prompt(id, 'after cancel')).stopReason, 'end_turn');
});

test('approval is per call, reject and cancellation do not write, clients can ignore extensions', async t => {
	const peer = await fixture(t);
	const a = await peer.connect('--trust', '--allow-write');
	const sessionId = await a.create();
	const path = join(peer.cwd, 'accepted.txt');
	assert.equal((await a.prompt(sessionId, 'write accepted.txt')).stopReason, 'end_turn');
	assert.equal(readFileSync(path, 'utf8'), 'change made by agent');
	assert.equal(a.permissions.length, 1);
	const [request] = a.permissions;
	assert.equal(request.sessionId, sessionId);
	assert.deepEqual(request.options.map(option => option.kind), ['allow_once', 'reject_once']);
	const activity = a.updates.flatMap(({ update }) =>
		update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update' ? [update] : []);
	assert.deepEqual(activity.map(update => update.status), ['pending', 'in_progress', 'completed']);
	assert.ok(activity.every(update => update.toolCallId === request.toolCall.toolCallId));

	a.response.choice = 'reject';
	assert.equal((await a.prompt(sessionId, 'write rejected.txt')).stopReason, 'refusal');
	assert.equal(a.permissions.length, 2);
	assert.ok(!existsSync(join(peer.cwd, 'rejected.txt')));
	a.response.choice = 'ignore';
	const waiting = a.prompt(sessionId, 'write cancelled.txt');
	await until(() => a.permissions.length === 3);
	await a.agent.notify(rpc.cancel, { sessionId });
	assert.equal((await waiting).stopReason, 'cancelled');
	assert.ok(!existsSync(join(peer.cwd, 'cancelled.txt')));
	assert.ok(a.updates.some(({ update }) => update.sessionUpdate === 'tool_call_update'
		&& update.toolCallId === a.permissions[2].toolCall.toolCallId && update.status === 'failed'));
	assert.equal((await a.prompt(sessionId, 'ok')).stopReason, 'end_turn');
});

test('trusted-only review, graph and fork use named extensions without implicit overwrites', async t => {
	const peer = await fixture(t);
	const a = await peer.connect('--trust', '--allow-write');
	const sessionId = await a.create();
	const meta = a.init.agentCapabilities?._meta?.['io.github.zerodtree.comonad/agent'];
	const methods = ['fork', 'taskGraph', 'pending', 'keep', 'undo'].map(name => prefix + name);
	assert.deepEqual(meta, { version: 1, methods });
	const draft = await a.agent.request<{ sessionId: string }>(prefix + 'fork', { sessionId });
	assert.notEqual(draft.sessionId, sessionId);
	assert.deepEqual((await a.agent.request(rpc.list, {})).sessions, []);
	const path = join(peer.cwd, 'change.txt');
	const selection = { sessionId, paths: ['change.txt'] };
	writeFileSync(path, 'original');
	await a.prompt(sessionId, 'write change.txt');
	await assert.rejects(a.agent.request(prefix + 'undo', { sessionId, paths: ['../escape'] }), { code: -32602 });
	await assert.rejects(a.agent.request(prefix + 'undo', { ...selection, overwrite: true }), { code: -32602 });
	const review = () => a.agent.request<{ files: { path: string }[] }>(prefix + 'pending', { sessionId });
	assert.deepEqual((await review()).files.map(file => file.path), ['change.txt']);
	writeFileSync(path, 'other editor');
	await assert.rejects(a.agent.request(prefix + 'undo', selection));
	assert.equal(readFileSync(path, 'utf8'), 'other editor');
	writeFileSync(path, 'change made by agent');
	a.response.choice = 'reject';
	await assert.rejects(a.agent.request(prefix + 'undo', selection));
	assert.equal(readFileSync(path, 'utf8'), 'change made by agent');
	a.response.choice = 'allow';
	await a.agent.request(prefix + 'undo', selection);
	assert.equal(readFileSync(path, 'utf8'), 'original');
	await a.prompt(sessionId, 'write change.txt');
	await a.agent.request(prefix + 'keep', selection);
	assert.equal(readFileSync(path, 'utf8'), 'change made by agent');
	assert.deepEqual((await review()).files, []);
	assert.deepEqual(await a.agent.request(prefix + 'taskGraph', { sessionId }), { graph: null });
	const fork = await a.agent.request<{ sessionId: string }>(prefix + 'fork', { sessionId });
	assert.notEqual(fork.sessionId, sessionId);
	assert.equal((await a.prompt(fork.sessionId, 'fork only')).stopReason, 'end_turn');
	assert.ok(peer.calls.at(-1)?.includes('write change.txt'));
});

test('workspace, resources and write permissions remain under CLI control', async t => {
	const peer = await fixture(t);
	const settings = join(peer.cwd, '.comonad');
	mkdirSync(settings);
	// If the untrusted project layer is loaded at all, this malformed file would prevent startup.
	writeFileSync(join(settings, 'settings.json'), '{broken');
	writeFileSync(join(peer.cwd, 'ok.txt'), 'contents of an explicit reference');
	writeFileSync(join(peer.cwd, '.env'), 'must stay private');
	writeFileSync(join(peer.home, 'outside.txt'), 'outside workspace');
	if (process.platform !== 'win32') {
		symlinkSync(join(peer.home, 'outside.txt'), join(peer.cwd, 'link'));
	}
	const a = await peer.connect('--allow-write');
	for (const params of [
		{ ...a.setup, cwd: peer.home },
		{ ...a.setup, cwd: '.' },
		{ ...a.setup, additionalDirectories: [peer.home] },
		{ ...a.setup, mcpServers: [{ name: 'no', command: 'false', args: [], env: [] }] },
		{ ...a.setup, configOptions: [{ configId: 'provider', value: 'override' }] },
	]) {
		await assert.rejects(a.agent.request(rpc.new, params), { code: -32602 });
	}
	await assert.rejects(a.agent.request(rpc.list, { cwd: peer.home }), { code: -32602 });
	const sessionId = await a.create();
	const link = (uri: string) => a.agent.request(rpc.prompt, {
		sessionId, prompt: [{ type: 'text', text: 'Read ' }, { type: 'resource_link', name: 'reference', uri }],
	});
	for (const path of ['.env', 'link', '.comonad/settings.json', '../home/outside.txt']) {
		await assert.rejects(link(pathToFileURL(join(peer.cwd, path)).href), { code: -32602 });
	}
	await assert.rejects(link('https://username:pw@example.org/'), { code: -32602 });
	await assert.rejects(a.agent.request(rpc.prompt, { sessionId, prompt: [] }), { code: -32602 });
	await assert.rejects(a.agent.request(rpc.prompt, {
		sessionId, prompt: [{ type: 'image', data: '', mimeType: 'image/png' }],
	}), { code: -32602 });
	assert.equal(peer.calls.length, 0);
	assert.equal((await link(pathToFileURL(join(peer.cwd, 'ok.txt')).href)).stopReason, 'end_turn');
	assert.ok(peer.calls.at(-1)?.includes('Reference source: ok.txt'));
	assert.ok(!peer.calls.at(-1)?.includes('contents of an explicit reference'));
	assert.equal((await link('https://example.org/')).stopReason, 'end_turn');
	assert.ok(peer.calls.at(-1)?.includes('https://example.org/'));
	await a.prompt(sessionId, 'write blocked.txt');
	assert.equal(a.permissions.length, 0);
	assert.ok(!existsSync(join(peer.cwd, 'blocked.txt')));
	await assert.rejects(a.agent.request(prefix + 'pending', { sessionId }), { code: -32601 });
	assert.deepEqual(a.init.agentCapabilities?._meta?.['io.github.zerodtree.comonad/agent'], {
		version: 1, methods: [prefix + 'fork', prefix + 'taskGraph'],
	});
});

test('a second client cannot take a live root or read an unsaved draft', async t => {
	const peer = await fixture(t);
	const a = await peer.connect();
	const b = await peer.connect();
	const sessionId = await a.create();
	const load = () => b.agent.request(rpc.load, { ...b.setup, sessionId });
	await assert.rejects(load(), { code: -32002 });
	await a.prompt(sessionId, 'hello');
	await assert.rejects(load());
	await assert.rejects(b.prompt(sessionId, 'not mine'), { code: -32002 });
	assert.equal(b.updates.length, 0);
	await a.close();
	await load();
	assert.deepEqual(b.messages(sessionId), ['你好 [redacted]!']);
});

test('disconnect interrupts a stalled prompt and releases the workspace lease', async t => {
	const peer = await fixture(t);
	const first = await peer.connect();
	const sessionId = await first.create();
	await first.prompt(sessionId, 'initial');
	const disconnected = assert.rejects(first.prompt(sessionId, 'wait'));
	await until(() => first.messages(sessionId).includes('waiting'));
	await first.close();
	await disconnected;
	const next = await peer.connect();
	await next.agent.request(rpc.resume, { ...next.setup, sessionId });
	assert.equal((await next.prompt(sessionId, 'again')).stopReason, 'end_turn');
});

test('never-approve policy is stricter than a willing client with the write flag', async t => {
	const peer = await fixture(t, { approvalResponse: 'never' });
	const a = await peer.connect('--trust', '--allow-write');
	const sessionId = await a.create();
	await a.prompt(sessionId, 'write nope.txt');
	assert.ok(!existsSync(join(peer.cwd, 'nope.txt')));
	await assert.rejects(a.agent.request(prefix + 'keep', { sessionId, paths: ['nope.txt'] }), { code: -32600 });
	assert.equal(a.permissions.length, 0);
});

test('an opted-in client gets native plan updates and choices, the extension preserves dependencies', async t => {
	const peer = await fixture(t, {}, { plan: {}, elicitation: { form: {} } });
	const a = await peer.connect('--trust');
	const sessionId = await a.create();
	await a.prompt(sessionId, 'ask');
	assert.equal(a.questions.length, 1);
	assert.equal(a.questions[0].mode, 'form');
	assert.ok(peer.calls.at(-1)?.includes('green'));
	await a.prompt(sessionId, 'task board');
	const plans = a.updates.flatMap(({ update }) =>
		update.sessionUpdate === 'plan_update' && update.plan.type === 'items' ? [update.plan] : []);
	assert.deepEqual(plans.at(-1)?.entries.map(entry => entry.content), ['boil', 'pour']);
	const { graph } = await a.agent.request<{ graph: { tasks: { dependsOn: string[] }[] } }>(prefix + 'taskGraph', { sessionId });
	assert.deepEqual(graph.tasks[1].dependsOn, ['boil']);
});

test('default clients receive a flat plan and never receive unnegotiated forms', async t => {
	const peer = await fixture(t);
	const a = await peer.connect('--trust');
	const sessionId = await a.create();
	await a.prompt(sessionId, 'ask');
	assert.equal(a.questions.length, 0);
	await a.prompt(sessionId, 'task board');
	assert.ok(a.updates.some(({ update }) => update.sessionUpdate === 'plan' && update.entries.length === 2));
	assert.ok(!a.updates.some(({ update }) => update.sessionUpdate === 'plan_update'));
});

test('reopening a previously writable session cannot restore an old write grant', async t => {
	const peer = await fixture(t);
	const writer = await peer.connect('--trust', '--allow-write');
	const sessionId = await writer.create();
	await writer.prompt(sessionId, 'write persisted.txt');
	await writer.close();
	const reader = await peer.connect('--trust');
	await reader.agent.request(rpc.load, { ...reader.setup, sessionId });
	assert.ok(reader.updates.some(({ update }) => update.sessionUpdate === 'tool_call' && update.name === 'write_file'));
	await reader.prompt(sessionId, 'write forbidden.txt');
	assert.equal(reader.permissions.length, 0);
	assert.ok(!existsSync(join(peer.cwd, 'forbidden.txt')));
	await assert.rejects(reader.agent.request(prefix + 'undo', { sessionId, paths: ['persisted.txt'] }), { code: -32601 });
	assert.equal(readFileSync(join(peer.cwd, 'persisted.txt'), 'utf8'), 'change made by agent');
});
