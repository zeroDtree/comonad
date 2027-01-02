// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CookieCodec, authorityAudience, cookieName, parseCookies } = require('../dist/index.js');

const SECRET = Buffer.alloc(32, 5);
const HTTP_A = { scheme: 'http', host: '127.0.0.1', port: 3000 };
const HTTP_B = { scheme: 'http', host: '127.0.0.1', port: 3001 };
const HTTPS_A = { scheme: 'https', host: '127.0.0.1', port: 3000 };

test('a session cookie verifies for the authority that issued it', () => {
	const codec = new CookieCodec(SECRET);
	const issued = codec.issue(HTTP_A, 'peer-1', 1000);
	assert.equal(issued.name, cookieName(HTTP_A));
	assert.notEqual(cookieName(HTTP_A), cookieName(HTTP_B));
	assert.notEqual(cookieName(HTTP_A), cookieName(HTTPS_A));
	assert.equal(authorityAudience(HTTP_A), 'http://127.0.0.1:3000');
	const claims = codec.verify(HTTP_A, issued.header, 2000);
	assert.equal(claims.peerId, 'peer-1');
	assert.equal(claims.audience, 'http://127.0.0.1:3000');
	assert.equal(claims.issuedAt, 1000);
});

test('a cookie from another authority, port or scheme does not verify', () => {
	const codec = new CookieCodec(SECRET);
	const issued = codec.issue(HTTP_A, 'peer-1', 1000);
	assert.equal(codec.verify(HTTP_B, issued.header, 2000), undefined);
	assert.equal(codec.verify(HTTPS_A, issued.header, 2000), undefined);
	// The name tag itself already isolates authorities.
	assert.equal(codec.verify(HTTP_B, cookieName(HTTP_B) + '=' + issued.value, 2000), undefined);
});

test('expired and tampered cookies are refused', () => {
	const codec = new CookieCodec(SECRET, { maxAgeDays: 1 });
	const issued = codec.issue(HTTP_A, 'peer-1', 1000);
	assert.ok(codec.verify(HTTP_A, issued.header, 1000 + 86400 * 1000 - 1));
	assert.equal(codec.verify(HTTP_A, issued.header, 1000 + 86400 * 1000), undefined);

	const parts = issued.value.split('.');
	const forgedPayload = Buffer.from(JSON.stringify({
		v: 1, peerId: 'attacker', audience: 'http://127.0.0.1:3000', issuedAt: 1000, expiresAt: 9e15,
	}), 'utf8').toString('base64url');
	const tampered = issued.name + '=v1.' + forgedPayload + '.' + parts[2];
	assert.equal(codec.verify(HTTP_A, tampered, 2000), undefined);

	const badSignature = issued.name + '=v1.' + parts[1] + '.' + 'A'.repeat(parts[2].length);
	assert.equal(codec.verify(HTTP_A, badSignature, 2000), undefined);
	assert.equal(codec.verify(HTTP_A, undefined, 2000), undefined);
	assert.equal(codec.verify(HTTP_A, 'unrelated=1', 2000), undefined);
});

test('cookie attributes follow the authority scheme', () => {
	const codec = new CookieCodec(SECRET, { maxAgeDays: 7 });
	const plain = codec.issue(HTTP_A, 'peer-1', 0);
	assert.match(plain.header, /Path=\//);
	assert.match(plain.header, /Max-Age=604800/);
	assert.match(plain.header, /HttpOnly/);
	assert.match(plain.header, /SameSite=Strict/);
	assert.doesNotMatch(plain.header, /Secure/);
	const secure = codec.issue(HTTPS_A, 'peer-1', 0);
	assert.match(secure.header, /; Secure/);
	assert.match(secure.header, /^comonad-web-[0-9a-f]{8}=v1\./);
});

test('the exchange expires sibling session cookies and leaves other cookies alone', () => {
	const codec = new CookieCodec(SECRET);
	const own = cookieName(HTTP_A);
	const header = [
		own + '=old', 'comonad-web-deadbeef=stale', 'comonad-web-0badf00d=stale',
		'unrelated=1', 'comonad-web-short=x',
	].join('; ');
	const cleared = codec.clearSiblings(HTTP_A, header);
	assert.equal(cleared.length, 2);
	assert.ok(cleared.every(value => /^comonad-web-(deadbeef|0badf00d)=;/.test(value)));
	assert.ok(cleared.every(value => /Max-Age=0/.test(value) && /HttpOnly/.test(value) && /SameSite=Strict/.test(value)));
	assert.ok(cleared.every(value => !value.includes(own)));
	assert.deepEqual(codec.clearSiblings(HTTP_A, undefined), []);
	assert.equal(parseCookies('a=1; b=2; a=3').get('a'), '1');
});

test('a secret shorter than 32 bytes is refused', () => {
	assert.throws(() => new CookieCodec(Buffer.alloc(16)), /32 bytes/);
	assert.throws(() => new CookieCodec(SECRET, { maxAgeDays: 0 }), /positive/);
});
