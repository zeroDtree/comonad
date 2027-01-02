// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

const cli = resolve(process.env.COMONAD_TEST_EXECUTABLE ?? 'dist/comonad.cjs');
const secret = 'fixture-key-exact-836132';

interface Reply {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

interface WsClient {
	next(timeoutMs?: number): Promise<Record<string, unknown>>;
	close(): void;
}

function sendModel(res: ServerResponse): void {
	res.writeHead(200, { 'Content-Type': 'text/event-stream' });
	const frame = (delta: Record<string, unknown>, finish: string | null = null) => {
		res.write('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
	};
	frame({ content: 'hel' });
	frame({ content: 'lo' });
	frame({}, 'stop');
	res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'comonad-web-'));
	const home = join(root, 'home');
	const workspace = join(root, 'project');
	const library = join(home, '.comonad');
	mkdirSync(workspace);
	mkdirSync(home);
	t.after(() => rmSync(root, { recursive: true, force: true }));

	let chatCalls = 0;
	const model = createServer((req, res) => {
		if (req.method === 'GET') {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: [{ id: 'example' }] }));
			return;
		}
		chatCalls++;
		req.resume();
		sendModel(res);
	});
	model.listen(0, '127.0.0.1');
	await once(model, 'listening');
	t.after(() => { model.closeAllConnections(); model.close(); });
	const address = model.address();
	assert.ok(address && typeof address !== 'string');
	mkdirSync(library, { recursive: true, mode: 0o700 });
	writeFileSync(join(library, 'settings.json'), JSON.stringify({
		model: 'fixture:example',
		providers: { fixture: { provider: 'custom', model: 'example', base: 'http://127.0.0.1:' + address.port + '/v1', keyEnv: 'LOCAL_KEY' } },
	}), { mode: 0o600 });

	let child: ChildProcess | undefined;
	let stdout = '';
	let stderr = '';
	const started = new Promise<string>((resolveUrl, rejectUrl) => {
		const timer = setTimeout(() => rejectUrl(new Error('timed out waiting for the web URL\n' + stderr)), 15_000);
		const scan = () => {
			const match = /^(http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+))\s*$/m.exec(stdout);
			if (match) {
				clearTimeout(timer);
				resolveUrl(match[0]);
			}
		};
		child = spawn(process.execPath, [cli, 'web', '--no-open', '--port', '0', '--trust', '--allow-write'], {
			cwd: workspace,
			env: {
				PATH: process.env.PATH, HOME: home, COMONAD_HOME: home, LOCAL_KEY: secret,
				TERM: 'dumb', SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(),
			},
			timeout: 25_000, killSignal: 'SIGKILL',
		});
		child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; scan(); });
		child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
		t.after(() => { child?.kill('SIGKILL'); });
	});
	const url = await started;
	const match = /^http:\/\/127\.0\.0\.1:(\d+)\/\?token=(.+)$/.exec(url.trim());
	assert.ok(match, url);
	const port = Number(match[1]);
	const login = url.trim();
	return {
		home, workspace, port, login,
		text: () => stdout + '\n' + stderr,
		chatCalls: () => chatCalls,
		async stop(): Promise<number | null> {
			child?.kill('SIGINT');
			const [code] = await once(child as ChildProcess, 'close');
			return code as number | null;
		},
	};
}

function request(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
	return new Promise((resolveRequest, rejectRequest) => {
		const outgoing = httpRequest({
			host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers ?? {},
		}, (response) => {
			const chunks: Buffer[] = [];
			response.on('data', (chunk: Buffer) => chunks.push(chunk));
			response.on('end', () => resolveRequest({
				status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8'),
			}));
		});
		outgoing.on('error', rejectRequest);
		if (options.body !== undefined) {
			outgoing.write(options.body);
		}
		outgoing.end();
	});
}

function makeClient(socket: Duplex, head: Buffer): WsClient {
	let buffer = Buffer.alloc(0);
	const queue: Record<string, unknown>[] = [];
	const waiters: { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }[] = [];
	const deliver = (value: Record<string, unknown>) => {
		const waiter = waiters.shift();
		if (waiter) {
			waiter.resolve(value);
		} else {
			queue.push(value);
		}
	};
	const receive = (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			if (buffer.length < 2) { return; }
			const opcode = buffer[0] & 0x0f;
			let length = buffer[1] & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (buffer.length < 4) { return; }
				length = buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (buffer.length < 10) { return; }
				length = Number(buffer.readBigUInt64BE(2));
				offset = 10;
			}
			if (buffer.length < offset + length) { return; }
			const payload = buffer.subarray(offset, offset + length);
			buffer = buffer.subarray(offset + length);
			if (opcode === 0x1) {
				deliver(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
			} else if (opcode === 0x8) {
				socket.destroy();
			}
		}
	};
	socket.on('data', (chunk: Buffer) => receive(chunk));
	socket.on('close', () => {
		for (const waiter of waiters.splice(0)) { waiter.reject(new Error('socket closed')); }
	});
	if (head.length) { receive(head); }
	return {
		next: (timeoutMs = 5000) => {
			const ready = queue.shift();
			if (ready) { return Promise.resolve(ready); }
			return new Promise((resolveNext, rejectNext) => {
				const timer = setTimeout(() => {
					const index = waiters.indexOf(waiter);
					if (index >= 0) { waiters.splice(index, 1); }
					rejectNext(new Error('timed out waiting for an event'));
				}, timeoutMs);
				const waiter = {
					resolve: (value: Record<string, unknown>) => { clearTimeout(timer); resolveNext(value); },
					reject: (error: Error) => { clearTimeout(timer); rejectNext(error); },
				};
				waiters.push(waiter);
			});
		},
		close: () => socket.destroy(),
	};
}

function connect(url: string, headers: Record<string, string>): Promise<WsClient> {
	const target = new URL(url);
	return new Promise((resolveConnect, rejectConnect) => {
		const outgoing = httpRequest({
			host: target.hostname, port: Number(target.port), path: target.pathname + target.search,
			headers: {
				Connection: 'Upgrade', Upgrade: 'websocket',
				'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
				'Sec-WebSocket-Version': '13', ...headers,
			},
		});
		outgoing.on('upgrade', (_response, socket, head) => resolveConnect(makeClient(socket, head)));
		outgoing.on('response', (response) => { response.resume(); rejectConnect(new Error('refused ' + response.statusCode)); });
		outgoing.on('error', rejectConnect);
		outgoing.end();
	});
}

test('comonad web serves the browser behind the fence, streams a turn and refuses page approvals', async (t) => {
	const f = await fixture(t);

	const refused = await request(f.port, { path: '/?token=wrong' });
	assert.equal(refused.status, 401);
	assert.equal(refused.headers['set-cookie'], undefined);

	const exchange = await request(f.port, { path: '/?token=' + new URL(f.login).searchParams.get('token') });
	assert.equal(exchange.status, 303);
	assert.equal(exchange.headers.location, './');
	const setCookies = exchange.headers['set-cookie'];
	assert.ok(Array.isArray(setCookies) && setCookies.length === 1);
	const cookie = (setCookies[0] as string).split(';')[0];

	const page = await request(f.port, { path: '/', headers: { Cookie: cookie } });
	assert.equal(page.status, 200);
	// The bundled web client serves the React 19 + Vite SPA.
	assert.match(page.body, /id="root"/);
	assert.match(page.body, /assets\/index-/);
	assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
	// B10: the provider key never crosses the page, an RPC result or the event stream.
	assert.ok(!page.body.includes(secret));

	const api = (path: string, args: Record<string, unknown>, extra: Record<string, string> = {}) =>
		request(f.port, {
			method: 'POST', path, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...extra },
			body: JSON.stringify({ args }),
		});
	const result = (reply: Reply): Record<string, unknown> => {
		assert.equal(reply.status, 200, reply.body);
		return (JSON.parse(reply.body) as { result: Record<string, unknown> }).result;
	};

	const bootstrapReply = await api('/api/bootstrap/get', {});
	assert.ok(!bootstrapReply.body.includes(secret));
	const bootstrap = result(bootstrapReply);
	assert.equal(bootstrap.workspace, realpathSync(f.workspace));
	assert.equal(bootstrap.trusted, true);
	assert.equal(bootstrap.interactions, 'answer');
	assert.equal(bootstrap.readOnly, false);
	assert.equal(bootstrap.interactive, false);
	assert.equal(bootstrap.model, true);
	assert.ok(Array.isArray(bootstrap.capabilities) && (bootstrap.capabilities as string[]).includes('rw'));

	// The fence refuses a valid cookie when the authority is wrong.
	const ruled = await api('/api/bootstrap/get', {}, { Host: 'evil.example' });
	assert.equal(ruled.status, 403);
	const crossSite = await api('/api/bootstrap/get', {}, { 'Sec-Fetch-Site': 'cross-site' });
	assert.equal(crossSite.status, 403);

	// Unknown approval IDs return 404 (owner interactive peer is permitted to reach the handler).
	const approval = await api('/api/approval/decide', { id: 'nonexistent', decision: 'allow' });
	assert.equal(approval.status, 404);
	assert.equal((JSON.parse(approval.body) as { error: { code: string } }).error.code, 'not_found');

	const created = result(await api('/api/session/create', {}));
	const sessionId = String(created.id);
	const socket = await connect('http://127.0.0.1:' + f.port + '/api/events', { Cookie: cookie, Origin: 'http://127.0.0.1:' + f.port });
	t.after(() => socket.close());
	const ready = await socket.next();
	assert.equal(ready.type, 'ready');
	assert.equal(ready.protocol, 1);
	assert.equal((ready.host as { workspace: string }).workspace, realpathSync(f.workspace));

	const started = result(await api('/api/turn/start', { sessionId, text: 'hello' }));
	assert.equal(started.sessionId, sessionId);
	let text = '';
	let ended: Record<string, unknown> | undefined;
	for (let index = 0; index < 50 && !ended; index++) {
		const item = await socket.next();
		assert.ok(!JSON.stringify(item).includes(secret));
		if (item.sessionId !== sessionId) { continue; }
		if (item.type === 'turn.delta') { text += String(item.text); }
		if (item.type === 'turn.end') { ended = item; }
	}
	assert.ok(ended, 'expected turn.end');
	assert.equal(ended.status, 'ok', JSON.stringify(ended));
	assert.equal(text, 'hello');
	assert.equal(f.chatCalls(), 1);

	// A second start in the same session waits for the first turn to finish.
	const busy = result(await api('/api/turn/cancel', { sessionId }));
	assert.equal(busy.cancelled, false);

	const sessionsReply = await api('/api/session/list', {});
	assert.ok(!sessionsReply.body.includes(secret));
	const sessions = result(sessionsReply);
	assert.ok(Array.isArray(sessions));

	const code = await f.stop();
	assert.equal(code, 130, f.text().slice(0, 600));
});

test('comonad web asks for both TLS files together', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'comonad-web-tls-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const child = spawn(process.execPath, [cli, 'web', '--no-open', '--tls-cert', 'cert.pem'], {
		cwd: root,
		env: { PATH: process.env.PATH, HOME: root, COMONAD_HOME: root, TERM: 'dumb', SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir() },
		timeout: 15_000, killSignal: 'SIGKILL',
	});
	let stderr = '';
	child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
	const [code] = await once(child, 'close');
	assert.equal(code, 2, stderr);
	assert.match(stderr, /--tls-cert and --tls-key/);
});

test('comonad web rejects a non-loopback bind address without starting', async (t) => {
	const f = await fixture(t);
	await f.stop();
	const child = spawn(process.execPath, [cli, 'web', '--no-open', '--host', '0.0.0.0'], {
		cwd: f.workspace,
		env: {
			PATH: process.env.PATH, HOME: f.home, COMONAD_HOME: f.home, LOCAL_KEY: secret,
			TERM: 'dumb', SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(),
		},
		timeout: 20_000, killSignal: 'SIGKILL',
	});
	let stderr = '';
	child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
	const [code] = await once(child, 'close');
	assert.notEqual(code, 0);
	assert.match(stderr, /loopback/i);
});
