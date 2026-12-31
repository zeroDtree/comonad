// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SecretRedactor } from '../src/lib/redaction';
import { parseRules } from '../src/lib/policy';
import { policySnapshot } from '../src/lib/trace';
import { createTestKernel } from '../src/testing';

test('split credentials are held only until the longest possible match is known', () => {
	const redactor = new SecretRedactor();
	redactor.add('a.credential');
	redactor.add('a.credential-long');
	redactor.add('fake "🔐"\nnewline');
	for (const input of [
		'a.credential-long', 'x:a.credential-long:a.credential', 'a.credentiala.credential',
		'prefix a.cred', 'fake "🔐"\nnewline', 'fake %22', 'names and numbers', '',
	]) {
		for (let i = 0; i <= input.length; i++) {
			const stream = redactor.stream();
			const text = stream.write(input.slice(0, i)) + stream.write(input.slice(i)) + stream.end();
			assert.equal(text, redactor.text(input));
			assert.doesNotMatch(text, /a\.credential|🔐/);
		}
		const bytewise = redactor.stream();
		assert.equal(input.split('').map(c => bytewise.write(c)).join('') + bytewise.end(), redactor.text(input));
	}
	const stream = redactor.stream();
	assert.equal(stream.write('Hello a.cred'), 'Hello ');
	assert.equal(stream.write('ential'), '');
	assert.equal(stream.write('-long'), '[redacted]');
	assert.equal(stream.end(), '');
	assert.equal(stream.end(), '');
});

test('redaction preserves JSON syntax, Unicode and ordinary keys', () => {
	const secret = 'private + \\ " \n🔐';
	const redactor = new SecretRedactor();
	redactor.add(secret);
	const obj = { [secret]: secret, details: [secret, JSON.stringify(secret), encodeURIComponent(secret)], ok: 1, unicode: '树' };
	const output = redactor.json(obj);
	assert.doesNotMatch(output, /private|🔐/);
	assert.deepEqual(JSON.parse(output), { '[redacted]': '[redacted]', details: ['[redacted]', '"[redacted]"', '[redacted]'], ok: 1, unicode: '树' });
	assert.equal(obj[secret], secret);
	assert.equal(new SecretRedactor().text(secret), secret, 'credentials are scoped to their host');
});

test('audit JSONL, decision records, debug history and attached sinks receive masked strings', async (t) => {
	const { host, ctx, dispose } = await createTestKernel();
	t.after(dispose);
	const secret = 'synthetic.secret/unsafe-value';
	const redactor = new SecretRedactor();
	redactor.add(secret);
	Object.assign(host, { redactor });
	const lines: string[] = [];
	ctx.log.attach({ write: line => lines.push(line) });
	ctx.log.message('failure ' + encodeURIComponent(secret));
	ctx.audit.write('session', { kind: 'error', details: { message: secret } });
	const snapshot = policySnapshot(ctx.agent.policyFor(), parseRules({ deny: [`read_file(${secret})`] }));
	const trace = ctx.decisions.begin(
		{ sessionId: 'session', turn: 0, providerCallId: 'call', toolName: 'test' },
		[{ layer: 'capability', decision: 'deny', matchedRule: secret, reason: secret }], snapshot,
	);
	ctx.decisions.terminal(trace, 'denied', secret);
	const view = ctx.decisions.reconstruct(trace.callId);
	assert.equal(view?.nodes[0]?.reason, '[redacted]');
	assert.equal(view?.terminal?.reason, '[redacted]');
	await ctx.audit.flush();
	for (const directory of [host.storage.audit, join(host.storage.audit, 'decisions')]) {
		const records = readdirSync(directory).filter(file => file.endsWith('.jsonl'));
		assert.ok(records.length);
		for (const file of records) {
			const contents = readFileSync(join(directory, file), 'utf8').trim();
			assert.doesNotMatch(contents, /synthetic\.secret/);
			assert.match(contents, /\[redacted\]/);
			for (const line of contents.split('\n')) {
				assert.doesNotThrow(() => JSON.parse(line));
			}
		}
	}
	assert.ok(lines.length);
	assert.doesNotMatch([...ctx.log.history(), ...lines].join(''), /synthetic\.secret/);
});
