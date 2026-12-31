// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const resources = join(__dirname, '..', 'resources');
const template = readFileSync(join(resources, 'model-settings.html'), 'utf8');
const script = readFileSync(join(resources, 'model-settings.js'), 'utf8');
const a = { id: 'a', base: 'https://a.invalid/', provider: 'custom', keyEnv: ['FIRST', 'SECOND'] };
const b = { id: 'b', base: 'https://b.invalid/', provider: 'custom', model: 'my-model' };
const definitions = [{ id: 'custom', label: 'Custom', base: '', wire: 'chat-completions', wires: ['chat-completions'], models: [], keyEnv: [] }];
const key = { source: 'stored', stored: true, preferred: 'keychain' };

// Replay the built guest and control host delivery order without a browser or VS Code.
// Only event targets and DOM methods exercised by these flows are simulated.
function fixture() {
	const posted = [];
	const nodes = new Map();
	class Element {
		attrs = {};
		events = {};
		children = [];
		value = '';
		dataset = {};
		classList = { toggle() {} };
		style = { setProperty() {} };
		scrollTop = 0;
		addEventListener(type, listener) { (this.events[type] ??= []).push(listener); }
		emit(type, event) {
			for (const fn of this.events[type] ?? []) {
				fn({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
			}
		}
		focus() { document.activeElement = this; this.emit('focus'); }
		click() {
			if (!this.disabled) {
				this.focus();
				this.emit('click');
			}
		}
		append(...children) { this.children.push(...children); }
		replaceChildren(...children) { this.children = children; }
		setAttribute(name, value) { this.attrs[name] = value; }
		removeAttribute(name) { delete this.attrs[name]; }
		contains(element) { return this.children.includes(element); }
		querySelectorAll() { return [...nodes.values()].filter(node => node.attrs['aria-invalid']); }
		querySelector() { return this.children.find(node => node.attrs['aria-selected'] === 'true'); }
		getBoundingClientRect() { return { top: 50, height: 30, bottom: 80 }; }
		showModal() { this.open = true; }
		close() { this.open = false; }
		reset() { for (const node of nodes.values()) { node.value = ''; } }
		scrollIntoView() {}
		select() {}
	}
	for (const [tag, id] of template.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
		nodes.set(id, Object.assign(new Element(), { id, hidden: tag.includes('hidden'), disabled: tag.includes('disabled') }));
	}
	const $ = id => nodes.get(id);
	$('advanced').append($('headers'));
	const window = Object.assign(new Element(), { innerHeight: 800 });
	const document = { getElementById: $, createElement: () => new Element(), querySelector: () => new Element() };
	runInNewContext(script, {
		window, document, URL, getComputedStyle: () => ({ position: 'sticky' }),
		ResizeObserver: class { observe() {} },
		acquireVsCodeApi: () => ({ postMessage: message => posted.push(structuredClone(message)) }),
	});
	const send = data => window.emit('message', { data });
	const open = (entry, requestId = 0, session = 1) => {
		send({ type: 'draft', entry, definitions, session, requestId, key, isNew: false });
		send({ type: 'state', providers: [a, b].map(row => ({ ...row, key, providerLabel: 'Custom' })), stale: false });
	};
	const input = (id, value) => {
		$(id).value = value;
		$(id).emit('input');
		$('form').emit('input', { target: $(id) });
	};
	const submit = () => { $('form').emit('submit'); return posted.at(-1); };
	assert.deepEqual(posted, [{ type: 'ready' }]);
	open(a);
	return { $, send, open, input, submit, posted, document };
}

test('invalid JSON and failed or out-of-order saves keep the latest local input and allow retry', () => {
	const { $, input, submit, send, posted } = fixture();
	input('headers', '{"private-string');
	assert.equal($('dirty').hidden, false);
	submit();
	assert.equal(posted.length, 1);
	assert.equal($('headers').attrs['aria-invalid'], 'true');
	assert.doesNotMatch($('form-errors').children[1].textContent, /private-string/);
	$('form-errors').children[1].click();
	assert.equal($('advanced').open, true);
	input('headers', '{}');
	input('model', 'edited');
	const first = submit();
	assert.deepEqual(first.draft.keyEnv, ['FIRST', 'SECOND']);
	send({ type: 'error', requestId: first.requestId, errors: ['base must be a valid URL'] });
	send({ type: 'state', providers: [a], stale: true });
	assert.equal($('model').value, 'edited');
	assert.equal($('dirty').hidden, false);
	assert.equal($('save').disabled, false);
	send({ type: 'state', providers: [a], stale: false });
	const next = submit();
	input('model', 'newer');
	send({ type: 'saved', requestId: first.requestId, entry: first.draft });
	assert.equal($('save').disabled, true);
	send({ type: 'saved', requestId: next.requestId, entry: next.draft });
	assert.equal($('model').value, 'newer');
	assert.equal($('dirty').hidden, false);
	assert.equal($('save').disabled, false);
	const latest = submit();
	send({ type: 'saved', requestId: latest.requestId, entry: latest.draft });
	assert.equal($('dirty').hidden, true);
	const listing = posted.at(-1);
	assert.equal(listing.type, 'probe');
	send({ type: 'probe', requestId: listing.requestId, models: [], failed: true });
	assert.match($('model-count').textContent, /Saved.*Could not list/);
	assert.equal($('model').value, 'newer');
});

test('external selection, Add and Reload share a leave guard. A newer edit prevents save-and-leave', () => {
	const { $, input, send, posted, open } = fixture();
	input('model', 'unsaved');
	for (const id of ['add', 'reload']) {
		$(id).click();
		assert.equal($('leave').open, true);
		$('leave').emit('cancel');
		assert.equal($('leave').open, false);
	}
	assert.equal(posted.length, 1);
	send({ type: 'open', id: 'b' });
	$('save-leave').click();
	const save = posted.at(-1);
	assert.equal(save.type, 'save');
	input('model', 'later');
	send({ type: 'saved', requestId: save.requestId, entry: save.draft });
	assert.equal(posted.at(-1), save);
	assert.equal($('model').value, 'later');
	send({ type: 'open', id: 'b' });
	$('discard').click();
	const selection = posted.at(-1);
	assert.equal(selection.id, 'b');
	assert.equal(selection.authentication, true);
	open(b, selection.requestId, 2);
	assert.equal($('model').value, b.model);
	assert.equal($('dirty').hidden, true);
});

test('credential actions block unsaved endpoints and carry only a stable id. A key receipt never overwrites input', () => {
	const { $, input, send, posted } = fixture();
	input('base', 'https://different.invalid');
	assert.equal($('set-key').disabled, true);
	assert.equal($('forget-key').disabled, true);
	$('revert-base').click();
	assert.equal($('base').value, a.base);
	input('model', 'draft');
	$('set-key').click();
	const action = posted.at(-1);
	assert.deepEqual(action, { type: 'setKey', id: 'a', requestId: 1, session: 1 });
	send({ type: 'key', requestId: action.requestId, key, changed: true });
	assert.equal($('model').value, 'draft');
	assert.equal($('save').disabled, false);
	assert.equal($('dirty').hidden, false);
});

test('late probes cannot replace another provider’s list. Arrow keys, IME and Escape keep selection explicit', () => {
	const { $, send, posted, open } = fixture();
	$('probe').click();
	const first = posted.at(-1);
	send({ type: 'open', id: 'b' });
	open(b, posted.at(-1).requestId, 2);
	$('probe').click();
	const current = posted.at(-1);
	send({ type: 'probe', requestId: current.requestId, models: ['new-one', 'new-two'] });
	send({ type: 'probe', requestId: first.requestId, models: ['old'] });
	assert.equal($('model').value, b.model);
	assert.equal($('model-menu').children.length, 2);
	const press = (key, isComposing = false) => $('model').emit('keydown', { key, isComposing });
	press('ArrowDown');
	assert.equal($('model').attrs['aria-activedescendant'], 'model-option-0');
	press('Enter', true);
	assert.equal($('model').value, b.model);
	press('Escape');
	assert.equal($('model').attrs['aria-expanded'], 'false');
	assert.equal($('model').attrs['aria-activedescendant'], undefined);
	press('ArrowUp');
	press('Enter');
	assert.equal($('model').value, 'new-two');
	assert.equal($('dirty').hidden, false);
});

test('a legacy validation draft cannot acknowledge a pending save', () => {
	const { $, send, input, submit } = fixture();
	input('model', 'unsaved');
	const { requestId } = submit();
	send({ type: 'draft', requestId, entry: a, errors: ['validation failed'], definitions });
	assert.equal($('model').value, 'unsaved');
	assert.equal($('dirty').hidden, false);
	assert.equal($('save').disabled, false);
});

test('a confirmed save continues navigation once, and deleting the last provider clears hidden inputs', () => {
	const { $, input, send, posted, open } = fixture();
	input('headers', '{"x-test":"local-only"}');
	send({ type: 'open', id: 'b' });
	$('save-leave').click();
	const save = posted.at(-1);
	send({ type: 'saved', requestId: save.requestId, entry: save.draft });
	const select = posted.at(-1);
	assert.equal(select.type, 'select');
	assert.equal(select.id, 'b');
	open(b, select.requestId, 2);
	input('headers', '{"another":"test"}');
	$('delete').click();
	const remove = posted.at(-1);
	assert.equal(remove.type, 'delete');
	send({ type: 'draft', requestId: remove.requestId, entry: null, isNew: false, session: 3, definitions });
	assert.equal($('editor').hidden, true);
	assert.equal($('headers').value, '');
});
