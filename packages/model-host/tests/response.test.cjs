// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: nextTick } = require('node:timers/promises');
const { ModelError, makeFakeEntry, makeFakeProtocol, makeFakeProvider } = require('@comonad/model');
const { ModelHost } = require('../dist/index.js');

const credential = 'fixture-private-credential';
const ctx = { conversationId: 'chat', turnId: 'turn', requestId: 'request', signal: new AbortController().signal };
const request = { model: 'fake:fake-small', messages: [{ role: 'user', content: 'test' }], tools: [], ctx };

test('a slow endpoint overlaps the other menus with bounded concurrency and stable Auto order', async () => {
	const entries = Array.from({ length: 7 }, (_, i) => makeFakeEntry({ id: 'host' + i }));
	const replies = [];
	let keys = 0;
	const protocol = makeFakeProtocol({
		listModels: () => new Promise(resolve => replies.push(() => resolve(['small']))),
	});
	const host = new ModelHost({
		definitions: [makeFakeProvider()], protocols: [protocol.definition], entries: () => entries,
		keys: { keyFor: async () => { keys++; return credential; }, env: () => undefined },
	});
	const pending = host.availableModels();
	await nextTick();
	assert.equal(replies.length, 4);
	for (const finish of replies.slice(1)) {
		finish();
	}
	await nextTick();
	assert.equal(replies.length, entries.length);
	for (const finish of replies.slice(4)) {
		finish();
	}
	replies[0]();
	assert.deepEqual((await pending).map(row => row.id), entries.map(entry => entry.id + ':small'));
	assert.equal(keys, entries.length);
});

test('a superseded menu cannot overwrite fresher labels for the same provider id', async () => {
	const replies = [];
	const protocol = makeFakeProtocol({ listModels: () => new Promise(resolve => replies.push(resolve)) });
	const host = new ModelHost({
		definitions: [makeFakeProvider()], protocols: [protocol.definition], entries: () => [makeFakeEntry()],
		keys: { keyFor: async () => credential, env: () => undefined },
	});
	const first = host.availableModels();
	await nextTick();
	const second = host.availableModels({ refresh: true });
	await nextTick();
	replies[1]([{ id: 'fake-small', label: 'Current menu' }]);
	await second;
	replies[0]([{ id: 'fake-small', label: 'Obsolete menu' }]);
	await first;
	assert.equal(host.describe('fake:fake-small'), 'Current menu');
	host.invalidateCatalog('fake');
	assert.notEqual(host.describe('fake:fake-small'), 'Current menu');
});

function fixture(handler) {
	const protocol = makeFakeProtocol({
		handler,
		listModels: () => ['fake-small', { id: 'unsafe', label: credential }, credential],
	});
	const host = new ModelHost({
		definitions: [makeFakeProvider()], protocols: [protocol.definition],
		keys: { defaultKeySource: 'env', env: () => credential, keyFor: async () => assert.fail('unexpected secret lookup') },
		entries: () => [makeFakeEntry()],
	});
	return { host, calls: protocol.calls };
}

test('stream, assembled chat, completion and catalog keep reflected credentials on the provider host', async () => {
	const { host } = fixture((_, emit) => {
		for (const type of ['reasoning', 'text']) {
			emit({ type, text: 'hello ' + credential.slice(0, 8) });
			emit({ type, text: credential.slice(8) + ' f' });
		}
		emit({ type: 'finish', reason: 'stop' });
		return { message: { role: 'assistant', content: 'hello ' + credential + ' f', reasoning: 'hello ' + credential + ' f' } };
	});
	const expected = 'hello [redacted] f';
	for (const method of ['chat', 'stream']) {
		const events = [];
		const result = await host[method]({ ...request, onEvent: event => events.push(event) });
		assert.equal(result.message.content, expected);
		assert.equal(result.message.reasoning, expected);
		for (const type of ['reasoning', 'text']) {
			assert.equal(events.filter(row => row.type === type).map(row => row.text).join(''), expected);
		}
		assert.equal(events.at(-1).type, 'finish');
	}
	const completion = await host.complete({ model: request.model, ctx, system: '', prompt: 'hi' });
	assert.equal(completion, expected);
	const catalog = await host.catalog();
	assert.deepEqual(catalog.choices.map(row => row.id), ['fake:fake-small']);
	assert.ok(!JSON.stringify(catalog).includes(credential));
});

test('a reflected credential in a tool call cannot become an executable rewritten argument', async () => {
	const { host, calls } = fixture((_, emit) => {
		const call = { id: '123', name: 'read_file', arguments: JSON.stringify({ path: credential }) };
		emit({ type: 'tool-call', call: { ...call, arguments: '{"path":"fixture-private' } });
		emit({ type: 'tool-call', call });
		return { finish: 'tool_calls', toolCalls: [call], message: { role: 'assistant', content: '', toolCalls: [call] } };
	});
	const events = [];
	await assert.rejects(host.chat({ ...request, onEvent: event => events.push(event) }), { code: 'protocol', retryable: false });
	assert.equal(calls.length, 1);
	assert.ok(!JSON.stringify(events).includes('fixture-private'));
});

test('provider error detail is masked without changing timeout or replay semantics', async () => {
	const { host, calls } = fixture(() => {
		throw new ModelError('timeout', credential, { phase: 'idle', detail: credential, providerRequestId: credential });
	});
	await assert.rejects(host.chat(request), error => {
		assert.equal(error.message, '[redacted]');
		assert.equal(error.detail, '[redacted]');
		assert.equal(error.providerRequestId, '[redacted]');
		return error.code === 'timeout' && error.phase === 'idle' && error.outcome === 'unknown' && !error.retryable;
	});
	assert.equal(calls.length, 1);
});
