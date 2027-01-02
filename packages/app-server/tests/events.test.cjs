// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventHub } = require('../dist/index.js');

test('sequence numbers increase and every subscriber sees each item in order', () => {
	const hub = new EventHub();
	const seenA = [];
	const seenB = [];
	const offA = hub.subscribe(item => { seenA.push(item.seq); return true; });
	hub.subscribe(item => { seenB.push(item.seq); return true; });
	const first = hub.publish('turn.delta', { sessionId: 's', text: 'a' });
	assert.equal(first.seq, 1);
	assert.equal(first.type, 'turn.delta');
	hub.publish('turn.end', { status: 'ok' });
	assert.deepEqual(seenA, [1, 2]);
	assert.deepEqual(seenB, [1, 2]);
	offA();
	hub.publish('turn.delta', { text: 'b' });
	assert.deepEqual(seenA, [1, 2]);
	assert.deepEqual(seenB, [1, 2, 3]);
	assert.equal(hub.subscribers, 1);
});

test('a subscriber that cannot keep up is dropped and never blocks the publisher', () => {
	const hub = new EventHub();
	let calls = 0;
	hub.subscribe(() => { calls++; return false; });
	hub.subscribe(() => { throw new Error('boom'); });
	hub.publish('a', {});
	hub.publish('b', {});
	assert.equal(calls, 1);
	assert.equal(hub.seq, 2);
	assert.equal(hub.subscribers, 0);
});

test('since returns the missed window and reports a gap beyond the retained capacity', () => {
	const hub = new EventHub({ capacity: 3 });
	for (let index = 0; index < 5; index++) {
		hub.publish('n', { index });
	}
	assert.equal(hub.seq, 5);
	assert.deepEqual(hub.since(5), []);
	assert.deepEqual(hub.since(4).map(item => item.seq), [5]);
	assert.deepEqual(hub.since(2).map(item => item.seq), [3, 4, 5]);
	// seq 1 fell out of the retained window; the caller must resynchronize.
	assert.equal(hub.since(1), undefined);
	assert.equal(hub.since(0), undefined);
	assert.equal(hub.since(-1), undefined);
	assert.equal(hub.since(6), undefined);
	assert.equal(hub.since(Number.NaN), undefined);
});
