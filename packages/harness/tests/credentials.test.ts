// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as pluginApi from '../src/plugin-api';
import {
	credentialRef,
	describeCredential,
	describeCredentialValue,
	maskCredential,
	resolveCredential,
} from '../src/lib/credentials';

const reader = (value: string | undefined) => ({ secret: async (_id: string) => value });

suite('credential seam', () => {
	test('masking keeps only a short tail and never the whole value', () => {
		assert.equal(maskCredential(''), '');
		assert.equal(maskCredential('abc'), '••••');
		assert.equal(maskCredential('abcd'), '••••');
		assert.equal(maskCredential('sk-1234567890abcdef'), '••••cdef');
		assert.ok(!maskCredential('sk-1234567890abcdef').includes('1234567890'));
	});

	test('a description reports configured state without revealing the value', async () => {
		const described = await describeCredential(reader('fixture-key-exact-836132'), credentialRef('provider:abc'));
		assert.equal(described.configured, true);
		assert.equal(described.writable, true);
		assert.equal(described.masked, '••••6132');
		assert.ok(!JSON.stringify(described).includes('fixture-key'));
		assert.deepEqual(describeCredentialValue(undefined), { configured: false, writable: true });
		assert.deepEqual(describeCredentialValue(''), { configured: false, writable: true });
	});

	test('resolution returns the value for one operation and treats empty as absent', async () => {
		assert.equal(await resolveCredential(reader('value'), credentialRef('id')), 'value');
		assert.equal(await resolveCredential(reader(''), credentialRef('id')), undefined);
		assert.equal(await resolveCredential(reader(undefined), credentialRef('id')), undefined);
	});

	test('references reject empty, spaced and oversized ids', () => {
		assert.equal(credentialRef('provider:abc/1'), 'provider:abc/1');
		for (const id of ['', 'has space', 'line\nbreak', 'x'.repeat(257)]) {
			assert.throws(() => credentialRef(id), /credential/i);
		}
	});

	test('the plugin API exposes no runtime credential or host access', () => {
		// plugin-api is a type-only surface today; nothing there can read a stored secret.
		assert.deepEqual(Object.keys(pluginApi), []);
	});
});
