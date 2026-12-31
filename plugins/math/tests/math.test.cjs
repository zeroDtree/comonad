// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { readFileSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Context } = require('cordis');
const { default: math } = require('comonad-plugin-math');
const { inlineCode, selectsWholeBlock, wrapTex } = require('comonad-plugin-math/format');

const resources = join(__dirname, '..', 'resources');

test('the plugin contributes its built assets to the host Cordis context until disposal', async () => {
	const ctx = new Context();
	const contributions = new Set();
	ctx.provide('chatWebview', {
		register(asset) {
			contributions.add(asset);
			return () => { contributions.delete(asset); };
		},
	});
	const fiber = await ctx.plugin(math);
	try {
		assert.deepEqual([...contributions], [{
			id: 'math',
			scripts: [join(resources, 'math.js')],
			styles: [join(resources, 'katex.min.css'), join(resources, 'math.css')],
			roots: [resources],
		}]);
	} finally {
		await fiber.dispose();
	}
	assert.equal(contributions.size, 0);
});

test('every font referenced by the shipped KaTeX stylesheet is readable', () => {
	const css = readFileSync(join(resources, 'katex.min.css'), 'utf8');
	const fonts = [...css.matchAll(/url\(["']?(fonts\/[^"')]+)["']?\)/g)];
	assert.ok(fonts.length);
	for (const [, file] of fonts) {
		assert.ok(statSync(join(resources, file)).size > 0, file);
	}
});

test('the built browser renderer typesets TeX and copies a selection as the original Markdown', () => {
	const element = {
		nodeType: 1, isConnected: true,
		closest: selector => selector === '[data-tex]' ? element : null,
		getAttribute: name => name === 'data-tex' ? 'a^2' : null,
		classList: { contains: () => false },
	};
	const selection = { rangeCount: 1, getRangeAt: () => ({ startContainer: element, endContainer: element }) };
	let copy;
	const document = {
		compatMode: 'CSS1Compat',
		addEventListener: (event, handler) => { if (event === 'copy') { copy = handler; } },
		getSelection: () => selection,
		getElementById: id => id === 'messages' ? { contains: node => node === element } : null,
	};
	const window = {};
	runInNewContext(readFileSync(join(resources, 'math.js'), 'utf8'), { window, document });
	assert.match(window.__comonadMath.render('a^2', false), /class="katex"/);
	assert.equal(window.__comonadMath.render('\\frac{', false), null);
	let copied;
	copy({ preventDefault() {}, clipboardData: { setData: (...data) => { copied = data; } } });
	assert.deepEqual(copied, ['text/plain', '$a^2$']);
});

test('the formatting subpath preserves multiline formulas and partial code selections', () => {
	assert.equal(wrapTex('x\ny', true), '$$\nx\ny\n$$');
	assert.equal(selectsWholeBlock('a\nb', 'a'), false);
	assert.equal(inlineCode('x`'), '`` x` ``');
});
