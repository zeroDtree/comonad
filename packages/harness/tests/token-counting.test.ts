// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { webPlan } from '../src/services/web-tokenizers';
import { createTestKernel } from '../src/testing';
import {
	BYTES_PER_TOKEN,
	TOKENS_PER_MESSAGE,
	TOKENS_PADDING,
	estimateMessages,
	messageTokens,
	countRaw,
	estimateTokens,
	encodingForModel,
	formatTokens,
	guesstimate,
	setEncoder,
} from '../src/lib/tokens';

suite('Token counting', () => {
	test('a model name picks the same tokenizer SillyTavern picks', () => {
		// The SillyTavern-Tokenizers collection is the kernel's own provider: it claims the models its files cover.
		assert.deepStrictEqual(webPlan('deepseek-chat'), { file: 'deepseek.json.gz', download: true });
		assert.deepStrictEqual(webPlan('deepseek-reasoner'), { file: 'deepseek.json.gz', download: true });
		assert.deepStrictEqual(webPlan('gemini-2.5-flash'), { file: 'gemma.model', download: false });
		assert.deepStrictEqual(webPlan('claude-3-5-sonnet'), { file: 'claude.json', download: false });
		assert.deepStrictEqual(webPlan('llama-3.1-70b'), { file: 'llama3.json', download: false });
		assert.deepStrictEqual(webPlan('qwen2.5-72b'), { file: 'qwen2.json.gz', download: true });
		// Everything else is the kernel's own tiktoken mapping, which is where upstream's default ends too.
		assert.strictEqual(webPlan('gpt-4o'), null);
		assert.strictEqual(encodingForModel('gpt-4o'), 'o200k_base');
		assert.strictEqual(encodingForModel('some-local-model'), 'cl100k_base');
		assert.strictEqual(webPlan(''), null);
	});

	test('the encoding table follows the model families that matter', () => {
		assert.strictEqual(encodingForModel('gpt-4o-mini'), 'o200k_base');
		assert.strictEqual(encodingForModel('o3-mini'), 'o200k_base');
		assert.strictEqual(encodingForModel('gpt-4.1'), 'o200k_base');
		assert.strictEqual(encodingForModel('gpt-4-turbo'), 'cl100k_base');
		assert.strictEqual(encodingForModel('gpt-3.5-turbo'), 'cl100k_base');
		assert.strictEqual(encodingForModel('text-embedding-ada-002'), 'cl100k_base');
		assert.strictEqual(encodingForModel('text-davinci-003'), 'r50k_base');
	});

	test('token counts scale to K, M and G without printing 0K', () => {
		assert.strictEqual(formatTokens(0), '0');
		assert.strictEqual(formatTokens(512), '512');
		assert.strictEqual(formatTokens(1_024), '1K');
		assert.strictEqual(formatTokens(204_800), '200K');
		assert.strictEqual(formatTokens(262_144), '256K');
		assert.strictEqual(formatTokens(1_048_575), '1M', 'a rounded-up 1023K carries into M');
		assert.strictEqual(formatTokens(1_048_576), '1M');
		assert.strictEqual(formatTokens(16_415_908), '15.7M');
		assert.strictEqual(formatTokens(1_073_741_824), '1G');
	});

	test('a count is the encoding plus the message framing SillyTavern adds', async () => {
		const kernel = await createTestKernel();
		try {
			setEncoder(null);
			setEncoder(() => 7);
			assert.strictEqual(countRaw('anything'), 7);
			// Upstream counts a string as a message of its own: 3 per message, 3 of padding.
			assert.strictEqual(estimateTokens('anything'), 13);
			assert.strictEqual(estimateTokens(''), 0, 'an empty field costs nothing');

			// Without an encoder it degrades to upstream's own estimate rather than to zero.
			setEncoder(null);
			assert.strictEqual(guesstimate('abcd'), Math.ceil(4 / BYTES_PER_TOKEN));
			assert.ok(estimateTokens('四字漢字') > 0, 'multibyte text is measured in bytes');
			assert.strictEqual(estimateMessages([{ content: 'a' }, { content: 'b' }]), 2 * (TOKENS_PER_MESSAGE + 1) + TOKENS_PADDING);
			// `reasoning_content` is sent back on every assistant message, so it is part of the bill.
			setEncoder(() => 7);
			assert.strictEqual(messageTokens({ content: 'a', reasoning: 'b' }), TOKENS_PER_MESSAGE + 14);
			assert.strictEqual(estimateMessages([{ content: 'a', reasoning: 'b' }]), TOKENS_PER_MESSAGE + 14 + TOKENS_PADDING);
			setEncoder(null);

			// The real thing: the kernel's tokenizer service installs a BPE for the model.
			setEncoder(null);
			const status = await kernel.ctx.tokenizers.warm('gpt-4o');
			assert.strictEqual(status.kind, 'tiktoken');
			assert.strictEqual(status.label, 'o200k_base');
			assert.strictEqual(countRaw('Hello world'), 2, 'o200k counts this in two tokens');
			assert.strictEqual(estimateTokens('Hello world'), 8, 'and the field shows two plus the framing');
			assert.strictEqual(kernel.ctx.tokenizers.describe().kind, 'tiktoken');
		} finally {
			setEncoder(null);
			await kernel.dispose();
		}
	});
});
