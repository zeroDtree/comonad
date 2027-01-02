// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
	createWebFence, isLoopbackLiteral, normalizeBindHost, parseHostHeader,
} = require('../dist/index.js');

test('only loopback literals are accepted as Host authorities', () => {
	for (const host of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1', '[::1]', '[::ffff:7f00:1]']) {
		assert.equal(isLoopbackLiteral(host), true, host);
	}
	for (const host of ['0.0.0.0', '::', '10.0.0.1', 'localhost', 'evil.example', '127.0.0.1.evil.example', '']) {
		assert.equal(isLoopbackLiteral(host), false, host);
	}
});

test('the listener refuses wildcard, unspecified and named bind hosts', () => {
	assert.equal(normalizeBindHost('127.0.0.1'), '127.0.0.1');
	assert.equal(normalizeBindHost('::1'), '::1');
	// A mapped loopback literal canonicalizes to its IPv6 form and stays loopback.
	assert.equal(normalizeBindHost('::ffff:127.0.0.1'), '::ffff:7f00:1');
	for (const host of ['0.0.0.0', '::', 'localhost', '10.0.0.1', '', '[::]']) {
		assert.throws(() => normalizeBindHost(host), /loopback/i, host);
	}
});

test('Host headers parse with and without ports and reject junk', () => {
	assert.deepEqual(parseHostHeader('127.0.0.1:3000'), { host: '127.0.0.1', port: 3000 });
	assert.deepEqual(parseHostHeader('127.0.0.1'), { host: '127.0.0.1' });
	assert.deepEqual(parseHostHeader('[::1]:3000'), { host: '::1', port: 3000 });
	assert.deepEqual(parseHostHeader('[::ffff:127.0.0.1]:81'), { host: '::ffff:7f00:1', port: 81 });
	for (const value of ['', '127.0.0.1:abc', '127.0.0.1:99999', 'a b', '::1', '[not-ip]:1', 'evil.example/x']) {
		assert.equal(parseHostHeader(value), undefined, JSON.stringify(value));
	}
});

test('the fence accepts a loopback Host on any port and refuses other authorities', () => {
	const fence = createWebFence({ bindHost: '127.0.0.1' });
	assert.deepEqual(fence.check({ host: '127.0.0.1:4321' }, 'http'), { ok: true, host: '127.0.0.1', port: 4321 });
	assert.equal(fence.check({ host: '[::1]:4321' }, 'http').ok, true);
	assert.equal(fence.check({ host: '127.0.0.1' }, 'http').port, 80);
	assert.equal(fence.check({ host: '127.0.0.1' }, 'https').port, 443);
	assert.deepEqual(fence.check({ host: 'evil.example:4321' }, 'http'), { ok: false, reason: 'host' });
	assert.deepEqual(fence.check({ host: 'localhost:4321' }, 'http'), { ok: false, reason: 'host' });
	assert.deepEqual(fence.check({ host: '0.0.0.0:4321' }, 'http'), { ok: false, reason: 'host' });
	assert.deepEqual(fence.check({}, 'http'), { ok: false, reason: 'host-missing' });
});

test('an Origin must name the same authority as the Host', () => {
	const fence = createWebFence({ bindHost: '127.0.0.1' });
	const ok = fence.check({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }, 'http');
	assert.equal(ok.ok, true);
	// A port-less authority under its own scheme.
	assert.equal(fence.check({ host: '127.0.0.1:80', origin: 'http://127.0.0.1' }, 'http').ok, true);
	assert.equal(fence.check({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3001' }, 'http').ok, false);
	// Host is read under the Origin's scheme, so the same host:port authority matches.
	assert.equal(fence.check({ host: '127.0.0.1:3000', origin: 'https://127.0.0.1:3000' }, 'http').ok, true);
	assert.equal(fence.check({ host: '127.0.0.1:3000', origin: 'http://evil.example' }, 'http').ok, false);
	assert.equal(fence.check({ host: '127.0.0.1:3000', origin: 'null' }, 'http').ok, false);
	assert.equal(fence.check({ host: '127.0.0.1:3000', origin: 'file:///etc/passwd' }, 'http').ok, false);
	assert.deepEqual(fence.check({ host: '127.0.0.1:3000', origin: 'http://' }, 'http'), { ok: false, reason: 'origin' });
});

test('a cross-site fetch is refused before any credential is read', () => {
	const fence = createWebFence({ bindHost: '127.0.0.1' });
	assert.deepEqual(
		fence.check({ host: '127.0.0.1:3000', 'sec-fetch-site': 'cross-site' }, 'http'),
		{ ok: false, reason: 'cross-site' },
	);
	assert.equal(fence.check({ host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin' }, 'http').ok, true);
	assert.equal(fence.check({ host: '127.0.0.1:3000', 'sec-fetch-site': 'none' }, 'http').ok, true);
});

test('trusted hosts admit named authorities for proxies and asks for a port when given one', () => {
	const fence = createWebFence({ bindHost: '127.0.0.1', trustedHosts: ['app.example', 'tunnel.example:8443'] });
	assert.equal(fence.check({ host: 'app.example:9000' }, 'http').ok, true);
	assert.equal(fence.check({ host: 'app.example', origin: 'https://app.example' }, 'https').ok, true);
	assert.equal(fence.check({ host: 'tunnel.example:8443' }, 'http').ok, true);
	assert.equal(fence.check({ host: 'tunnel.example:9000' }, 'http').ok, false);
	assert.throws(() => createWebFence({ bindHost: '127.0.0.1', trustedHosts: ['bad host'] }), /trusted host/i);
});
