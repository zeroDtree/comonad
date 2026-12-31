// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { hasValidParams, isRpcRequest, PROTOCOL_LIMITS } = require('../dist/index.js');

const context = { conversationId: 'chat', turnId: 'turn', requestId: 'model' };
const start = { context, model: 'provider:model', messages: [{ role: 'user', content: 'hi' }], tools: [] };
const complete = { context, requestId: 'model', model: 'provider:model', system: '', prompt: 'hi' };

function valid(method, params) {
	const request = { protocol: 3, method, params, connectionId: 'channel', requestId: 'rpc' };
	return isRpcRequest(request) && hasValidParams(request);
}

test('v3 accepts legacy empty params, explicit inline messages and chunk references', () => {
	for (const method of ['bridge.ping', 'bridge.close', 'model.open', 'model.catalog']) {
		assert.equal(valid(method), true);
		assert.equal(valid(method, {}), true);
		assert.equal(valid(method, []), false);
		assert.equal(valid(method, { headers: {} }), false);
	}
	assert.equal(valid('bridge.hello', { clientVersion: '1.3.1', workspace: 'file:///folder' }), true);
	assert.equal(valid('model.start', start), true);
	assert.equal(valid('model.start', { ...start, messages: [], bufferId: 'upload' }), true);
	assert.equal(valid('model.start', { ...start, bufferId: 'upload' }), false);
	assert.equal(valid('model.complete', complete), true);
	assert.equal(valid('model.completeQuiet', { ...complete, maxTokens: 20, thinkingMaxTokens: 50 }), true);
	assert.equal(valid('model.next', { streamId: 's', waitMs: 0 }), true);
});

test('malformed operation ids, poll limits and upload indexes fail before execution', () => {
	for (const id of [null, undefined, [], 1, 'a\nb', 'x'.repeat(257), '', '   ']) {
		assert.equal(valid('model.cancel', { streamId: id }), false);
		assert.equal(valid('model.start', { ...start, context: { ...context, requestId: id } }), false);
	}
	for (const index of [-1, 0.5, NaN, Infinity, PROTOCOL_LIMITS.maxUploadChunks, '1']) {
		assert.equal(valid('model.chunk', { bufferId: 'upload', index, data: 'x' }), false);
	}
	for (const waitMs of [-1, 0.5, NaN, Infinity, '1']) {
		assert.equal(valid('model.next', { streamId: 's', waitMs }), false);
	}
	assert.equal(valid('model.complete', { ...complete, requestId: 'other' }), false);
	assert.equal(valid('model.complete', { ...complete, timeoutMs: -1 }), false);
	assert.equal(valid('model.completeQuiet', complete), false);
	assert.equal(valid('model.completeQuiet', { ...complete, maxTokens: 1, thinkingMaxTokens: null }), false);
});

test('remote input cannot inject transport options, arbitrary URLs or invalid model data', () => {
	assert.equal(isRpcRequest({ protocol: 3, method: 'model.start', connectionId: 'c', requestId: 'r', params: start, headers: {} }), false);
	for (const invalid of [
		{ model: 'a\nb' },
		{ baseURL: 'https://example.test' },
		{ options: { headers: { Authorization: 'private' } } },
		{ context: { ...context, signal: {} } },
		{ context: { ...context, attributes: { nested: {} } } },
		{ options: { temperature: NaN } },
		{ tools: [{ name: 'tool', description: '', parameters: { type: 'string' } }] },
		{ messages: [{ role: 'user', content: 2 }] },
		{ messages: [{ role: 'root', content: '' }] },
		{ messages: [{ role: 'assistant', content: '', toolCalls: [{}] }] },
		{ messages: [{ role: 'user', content: '', attachments: [
			{ kind: 'image', id: 'x.png', mime: 'image/png', dataUrl: 'http://example.test/file' },
		] }] },
	]) {
		assert.equal(valid('model.start', { ...start, ...invalid }), false);
	}
});
