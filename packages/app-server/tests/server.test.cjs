// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
	CookieCodec, RpcError, requiredString, startAppServer,
} = require('../dist/index.js');
const { connect } = require('./ws-client.cjs');

const SECRET = Buffer.alloc(32, 9);
const IDENTITY = {
	version: '0.0.1-test',
	workspace: '/work/demo',
	trusted: true,
	sandbox: 'none',
	capabilities: ['ro', 'ro_plan'],
	model: false,
};

function request(server, { method = 'GET', path = '/', headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const outgoing = http.request({
			host: '127.0.0.1', port: server.port, method, path, headers,
		}, (response) => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => resolve({
				status: response.statusCode,
				headers: response.headers,
				body: Buffer.concat(chunks).toString('utf8'),
			}));
		});
		outgoing.on('error', reject);
		if (body !== undefined) {
			outgoing.write(body);
		}
		outgoing.end();
	});
}

async function startServer(overrides = {}) {
	const audits = [];
	const counts = { decided: 0, echo: 0 };
	const server = await startAppServer({
		host: '127.0.0.1',
		port: 0,
		cookieSecret: SECRET,
		identity: () => IDENTITY,
		audit: entry => audits.push(entry),
		register(rpc) {
			rpc.register('bootstrap', 'get', {}, () => ({ ok: true }));
			rpc.register('echo', 'say', {}, (args) => {
				if (Object.keys(args).some(key => key !== 'text')) {
					throw new RpcError('invalid_request', 400, 'Unexpected argument.');
				}
				const text = requiredString(args, 'text', 32);
				counts.echo++;
				return { said: text };
			});
			rpc.register('approval', 'decide', { interactions: 'answer' }, () => {
				counts.decided++;
				return { decided: true };
			});
		},
		...overrides,
	});
	return { server, audits, counts };
}

async function login(server, headers = {}) {
	const result = await request(server, { path: '/?token=' + encodeURIComponent(server.token), headers });
	assert.equal(result.status, 303);
	const list = result.headers['set-cookie'];
	assert.ok(Array.isArray(list) && list.length >= 1, 'expected Set-Cookie');
	const own = list.find(value => /^comonad-web-[0-9a-f]{8}=v1\./.test(value));
	assert.ok(own, JSON.stringify(list));
	return { cookie: own.split(';')[0], setCookies: list };
}

function jsonHeaders(cookie, extra = {}) {
	return { Cookie: cookie, 'Content-Type': 'application/json', ...extra };
}

function post(server, cookie, path, args = {}, extra = {}) {
	return request(server, {
		method: 'POST', path, headers: jsonHeaders(cookie, extra), body: JSON.stringify({ args }),
	});
}

test('the launch URL exchanges its token for an authority cookie and serves the page', async (t) => {
	const { server, audits } = await startServer();
	t.after(() => server.close());
	const exchanged = await request(server, { path: '/?token=' + server.token });
	assert.equal(exchanged.status, 303);
	assert.equal(exchanged.headers.location, './');
	assert.equal(exchanged.headers['cache-control'], 'no-store');
	assert.equal(exchanged.headers['access-control-allow-origin'], undefined);
	assert.equal(exchanged.headers['set-cookie'].length, 1);
	const cookie = exchanged.headers['set-cookie'][0];
	assert.match(cookie, /^comonad-web-[0-9a-f]{8}=v1\./);
	assert.match(cookie, /Path=\//);
	assert.match(cookie, /Max-Age=604800/);
	assert.match(cookie, /HttpOnly/);
	assert.match(cookie, /SameSite=Strict/);
	assert.doesNotMatch(cookie, /Secure/);

	const page = await request(server, { path: '/', headers: { Cookie: cookie.split(';')[0] } });
	assert.equal(page.status, 200);
	assert.match(page.headers['content-type'], /text\/html/);
	assert.equal(page.headers['x-content-type-options'], 'nosniff');
	assert.equal(page.headers['cache-control'], 'no-store');
	assert.equal(page.headers['access-control-allow-origin'], undefined);
	const csp = page.headers['content-security-policy'];
	assert.match(csp, /default-src 'none'/);
	assert.match(csp, /frame-ancestors 'none'/);
	assert.match(csp, /base-uri 'none'/);
	assert.ok(csp.includes("connect-src 'self' " + server.wsOrigin), csp);
	const nonce = /script-src 'nonce-([^']+)'/.exec(csp)[1];
	assert.ok(page.body.includes('<script nonce="' + nonce + '">'));
	assert.ok(!page.body.includes('innerHTML'));
	assert.ok(audits.some(entry => entry.event === 'exchange'));
});

test('a bad token and an unauthenticated page or API are refused without a cookie', async (t) => {
	const { server } = await startServer();
	t.after(() => server.close());
	const bad = await request(server, { path: '/?token=not-the-token' });
	assert.equal(bad.status, 401);
	assert.equal(bad.headers['set-cookie'], undefined);
	assert.equal(bad.headers['cache-control'], 'no-store');

	const page = await request(server, { path: '/' });
	assert.equal(page.status, 401);
	assert.equal(page.headers['cache-control'], 'no-store');

	// The token is only accepted at the login route; the API needs the cookie.
	const api = await request(server, { path: '/api/bootstrap?token=' + server.token, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"args":{}}' });
	assert.equal(api.status, 401);
});

test('the exchange expires stale sibling cookies the browser sent', async (t) => {
	const { server } = await startServer();
	t.after(() => server.close());
	const result = await request(server, {
		path: '/?token=' + server.token,
		headers: { Cookie: 'comonad-web-deadbeef=old; unrelated=1' },
	});
	assert.equal(result.status, 303);
	const cookies = result.headers['set-cookie'];
	const expired = cookies.filter(value => value.includes('Max-Age=0'));
	assert.equal(expired.length, 1);
	assert.match(expired[0], /^comonad-web-deadbeef=;/);
	assert.ok(cookies.every(value => !value.startsWith('unrelated=')));
});

test('RPC routes require the cookie, JSON, known methods and valid arguments', async (t) => {
	const { server, counts } = await startServer();
	t.after(() => server.close());
	const { cookie } = await login(server);

	const ok = await post(server, cookie, '/api/bootstrap/get');
	assert.equal(ok.status, 200);
	assert.deepEqual(JSON.parse(ok.body), { result: { ok: true } });
	assert.equal(ok.headers['cache-control'], 'no-store');

	const echoed = await post(server, cookie, '/api/echo/say', { text: 'hi' });
	assert.equal(echoed.status, 200);
	assert.deepEqual(JSON.parse(echoed.body), { result: { said: 'hi' } });
	assert.equal(counts.echo, 1);

	const get = await request(server, { method: 'GET', path: '/api/bootstrap/get', headers: { Cookie: cookie } });
	assert.equal(get.status, 405);
	assert.equal(get.headers.allow, 'POST');

	const type = await request(server, { method: 'POST', path: '/api/bootstrap/get', headers: { Cookie: cookie }, body: '{}' });
	assert.equal(type.status, 415);

	const malformed = await request(server, {
		method: 'POST', path: '/api/bootstrap/get', headers: jsonHeaders(cookie), body: '{oops',
	});
	assert.equal(malformed.status, 400);
	assert.equal(JSON.parse(malformed.body).error.code, 'invalid_request');

	const unknown = await post(server, cookie, '/api/nothing/here');
	assert.equal(unknown.status, 404);
	assert.equal(JSON.parse(unknown.body).error.code, 'method_not_found');

	const extra = await post(server, cookie, '/api/echo/say', { text: 'hi', extra: true });
	assert.equal(extra.status, 400);
	assert.equal(JSON.parse(extra.body).error.code, 'invalid_request');

	const long = await post(server, cookie, '/api/echo/say', { text: 'x'.repeat(33) });
	assert.equal(long.status, 400);

	const notObject = await request(server, {
		method: 'POST', path: '/api/echo/say', headers: jsonHeaders(cookie), body: JSON.stringify({ args: 'nope' }),
	});
	assert.equal(notObject.status, 400);
	assert.equal(counts.echo, 1);
});

test('the source fence runs before credentials and covers the API and the page', async (t) => {
	const { server } = await startServer();
	t.after(() => server.close());
	const { cookie } = await login(server);

	const cases = [
		{ Host: 'evil.example' },
		{ Host: '127.0.0.1:' + server.port, Origin: 'http://evil.example' },
		{ Host: '127.0.0.1:' + server.port, Origin: 'http://127.0.0.1:1' },
		{ Host: '127.0.0.1:' + server.port, 'Sec-Fetch-Site': 'cross-site' },
	];
	for (const extra of cases) {
		const refused = await post(server, cookie, '/api/bootstrap/get', {}, extra);
		assert.equal(refused.status, 403, JSON.stringify(extra));
		assert.equal(refused.headers['cache-control'], 'no-store');
		assert.equal(refused.headers['access-control-allow-origin'], undefined);
		const page = await request(server, { path: '/', headers: { Cookie: cookie, ...extra } });
		assert.equal(page.status, 403, JSON.stringify(extra));
	}
	const same = await post(server, cookie, '/api/bootstrap/get', {}, {
		Origin: server.origin, 'Sec-Fetch-Site': 'same-origin',
	});
	assert.equal(same.status, 200);
});

test('the page peer cannot answer approvals; a peer with the answer interaction can', async (t) => {
	const { server, audits, counts } = await startServer();
	t.after(() => server.close());
	const { cookie } = await login(server);

	const denied = await post(server, cookie, '/api/approval/decide', { id: 'a1', decision: 'allow' });
	assert.equal(denied.status, 403);
	assert.equal(JSON.parse(denied.body).error.code, 'forbidden');
	assert.equal(counts.decided, 0);
	assert.ok(audits.some(entry => entry.event === 'forbidden' && entry.reason === 'interactions'));

	// The authority surface carries its own peer; its cookie still authenticates.
	const authority = server.peers.issue('answer');
	const issued = new CookieCodec(SECRET).issue(
		{ scheme: 'http', host: '127.0.0.1', port: server.port },
		authority.id,
	);
	const allowed = await post(server, issued.name + '=' + issued.value, '/api/approval/decide', {});
	assert.equal(allowed.status, 200);
	assert.equal(counts.decided, 1);

	server.peers.revoke(authority.id);
	const revoked = await post(server, issued.name + '=' + issued.value, '/api/approval/decide', {});
	assert.equal(revoked.status, 401);
});

test('a request body over the configured limit is refused', async (t) => {
	const { server } = await startServer({ maxRequestBytes: 64 });
	t.after(() => server.close());
	const { cookie } = await login(server);
	const tooBig = await post(server, cookie, '/api/echo/say', { text: 'x'.repeat(200) });
	assert.equal(tooBig.status, 413);
	assert.equal(JSON.parse(tooBig.body).error.code, 'payload_too_large');
});

test('the event socket sends ready first, streams sequenced events and answers ping', async (t) => {
	const { server } = await startServer();
	t.after(() => server.close());
	const { cookie } = await login(server);

	const socket = await connect(server.wsOrigin + '/api/events', { Cookie: cookie, Origin: server.origin });
	t.after(() => socket.close());
	const ready = await socket.next();
	assert.equal(ready.type, 'ready');
	assert.equal(ready.protocol, 1);
	assert.equal(ready.seq, 0);
	assert.deepEqual(ready.host, IDENTITY);
	assert.ok(ready.client);

	server.events.publish('turn.delta', { sessionId: 's1', text: 'he' });
	const delta = await socket.next();
	assert.equal(delta.seq, 1);
	assert.equal(delta.type, 'turn.delta');
	assert.equal(delta.text, 'he');

	socket.sendText(JSON.stringify({ type: 'ping' }));
	const pong = await socket.next();
	assert.deepEqual(pong, { type: 'pong', seq: 1 });

	socket.sendText('not json at all');
	socket.sendText(JSON.stringify({ type: 'unknown', value: 1 }));
	server.events.publish('turn.end', { sessionId: 's1', status: 'ok' });
	const end = await socket.next();
	assert.equal(end.seq, 2);
	assert.equal(end.type, 'turn.end');
});

test('a reconnect with a cursor replays exactly the missed events', async (t) => {
	const { server } = await startServer();
	t.after(() => server.close());
	const { cookie } = await login(server);
	for (const index of [1, 2, 3, 4]) {
		server.events.publish('n', { index });
	}
	const socket = await connect(server.wsOrigin + '/api/events?since=2', { Cookie: cookie });
	t.after(() => socket.close());
	const ready = await socket.next();
	assert.equal(ready.type, 'ready');
	assert.equal(ready.seq, 2);
	const replayed = [await socket.next(), await socket.next()];
	assert.deepEqual(replayed.map(item => item.seq), [3, 4]);
	server.events.publish('n', { index: 5 });
	const live = await socket.next();
	assert.equal(live.seq, 5);
});

test('a cursor outside the retained window asks the client to resynchronize', async (t) => {
	const { server } = await startServer({ maximumEvents: 2 });
	t.after(() => server.close());
	const { cookie } = await login(server);
	for (const index of [1, 2, 3, 4]) {
		server.events.publish('n', { index });
	}
	const socket = await connect(server.wsOrigin + '/api/events?since=1', { Cookie: cookie });
	t.after(() => socket.close());
	const ready = await socket.next();
	assert.equal(ready.type, 'ready');
	assert.equal(ready.seq, 4);
	const resync = await socket.next();
	assert.equal(resync.type, 'resync');
	assert.equal(resync.seq, 4);
});

test('the event socket enforces the fence, the cookie and the connection limit', async (t) => {
	const limited = await startServer({ maxConnectionsPerPeer: 1 });
	t.after(() => limited.server.close());
	const { cookie } = await login(limited.server);
	const url = limited.server.wsOrigin + '/api/events';

	await assert.rejects(connect(url), error => error.status === 401);
	await assert.rejects(connect(url, { Cookie: cookie, Host: 'evil.example' }), error => error.status === 403);
	await assert.rejects(connect(url, { Cookie: cookie, Origin: 'http://evil.example' }), error => error.status === 403);
	await assert.rejects(connect(url, { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' }), error => error.status === 403);
	await assert.rejects(connect(limited.server.wsOrigin + '/api/other', { Cookie: cookie }), error => error.status === 404);

	const first = await connect(url, { Cookie: cookie });
	t.after(() => first.close());
	const ready = await first.next();
	assert.equal(ready.type, 'ready');
	await assert.rejects(connect(url, { Cookie: cookie }), error => error.status === 429);
});

test('closing the server closes live sockets and releases the port', async () => {
	const { server } = await startServer();
	const { cookie } = await login(server);
	const socket = await connect(server.wsOrigin + '/api/events', { Cookie: cookie });
	assert.equal((await socket.next()).type, 'ready');
	await server.close();
	await assert.rejects(socket.next(), /socket closed/);
});

test('the listener refuses wildcard bind addresses and short secrets', async () => {
	await assert.rejects(startAppServer({
		host: '0.0.0.0', cookieSecret: SECRET, identity: () => IDENTITY,
	}), /loopback/i);
	await assert.rejects(startAppServer({
		host: 'localhost', cookieSecret: SECRET, identity: () => IDENTITY,
	}), /loopback/i);
	await assert.rejects(startAppServer({
		host: '127.0.0.1', cookieSecret: Buffer.alloc(8), identity: () => IDENTITY,
	}), /32 bytes/);
});

test('a static root serves the browser client behind the cookie, refusing traversal and map files', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'comonad-app-server-static-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'assets'), { recursive: true });
	writeFileSync(join(root, 'index.html'), '<!doctype html><html><body><div id="app"></div><script src="/app.js"></script></body></html>');
	writeFileSync(join(root, 'app.js'), 'console.log("ok")');
	writeFileSync(join(root, 'app.js.map'), '{"version":3}');
	writeFileSync(join(root, 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
	const { server } = await startServer({ staticRoot: root });
	t.after(() => server.close());

	// Assets are anonymous, but the source fence still runs first.
	const asset = await request(server, { path: '/app.js' });
	assert.equal(asset.status, 200);
	assert.match(asset.headers['content-type'], /text\/javascript/);
	assert.equal(asset.body, 'console.log("ok")');
	assert.equal(asset.headers['x-content-type-options'], 'nosniff');
	assert.equal(asset.headers['cache-control'], 'no-store');
	const nested = await request(server, { path: '/assets/logo.svg' });
	assert.equal(nested.status, 200);
	assert.equal(nested.headers['content-type'], 'image/svg+xml');
	assert.equal((await request(server, { path: '/app.js', headers: { Host: 'evil.example' } })).status, 403);
	// Build residue and missing assets are never documents.
	assert.equal((await request(server, { path: '/app.js.map' })).status, 404);
	assert.equal((await request(server, { path: '/missing.js' })).status, 404);
	assert.equal((await request(server, { path: '/assets/../app.js' })).status, 403);
	assert.equal((await request(server, { path: '/%2e%2e/app.js' })).status, 403);

	// The document and every client route need the cookie.
	assert.equal((await request(server, { path: '/' })).status, 401);
	assert.equal((await request(server, { path: '/sessions/abc' })).status, 401);
	const { cookie } = await login(server);
	const page = await request(server, { path: '/', headers: { Cookie: cookie } });
	assert.equal(page.status, 200);
	assert.match(page.body, /<div id="app">/);
	const csp = page.headers['content-security-policy'];
	assert.match(csp, /default-src 'none'/);
	assert.match(csp, /script-src 'self'/);
	assert.ok(csp.includes("connect-src 'self' " + server.wsOrigin), csp);
	assert.equal(page.headers['referrer-policy'], 'no-referrer');
	const route = await request(server, { path: '/sessions/abc', headers: { Cookie: cookie } });
	assert.equal(route.status, 200);
	assert.match(route.body, /<div id="app">/);
	const assetWithCookie = await request(server, { path: '/app.js', headers: { Cookie: cookie } });
	assert.equal(assetWithCookie.status, 200);
});

test('a supplied page renderer replaces the static index and receives a fresh nonce', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'comonad-app-server-page-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, 'index.html'), '<div id="static">static</div>');
	writeFileSync(join(root, 'app.js'), 'console.log("asset")');
	const pages = [];
	const { server } = await startServer({
		staticRoot: root,
		page: (context) => {
			pages.push(context.nonce);
			return `<!doctype html><script nonce="${context.nonce}">void 0</script><div id="rendered">ok</div>`;
		},
	});
	t.after(() => server.close());
	const { cookie } = await login(server);
	const first = await request(server, { path: '/', headers: { Cookie: cookie } });
	assert.equal(first.status, 200);
	assert.match(first.body, /<div id="rendered">ok<\/div>/);
	assert.doesNotMatch(first.body, /id="static"/);
	const nonce = /script-src 'nonce-([^']+)'/.exec(first.headers['content-security-policy'])[1];
	assert.ok(first.body.includes('nonce="' + nonce + '"'));
	assert.equal((await request(server, { path: '/app.js' })).status, 200);
	await request(server, { path: '/', headers: { Cookie: cookie } });
	assert.equal(pages.length, 2);
	assert.notEqual(pages[0], pages[1]);
});
