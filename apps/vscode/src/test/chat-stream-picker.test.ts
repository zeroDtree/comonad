// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

// compile-tests builds the unminified browser guests first. Run the same functions in a VM with
// deterministic animation frames and host replies, so a race cannot pass by luck on a fast runner.
const guest = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.js'), 'utf8');
type Guest = Record<string, any>;
function section(start: string, end: string): string {
	const from = guest.indexOf(start);
	const to = guest.indexOf(end, from);
	assert.ok(from !== -1 && to > from, start + ' through ' + end);
	return guest.slice(from, to);
}

function clock() {
	let id = 0;
	const callbacks = new Map<number, () => void>();
	const schedule = (callback: () => void) => {
		callbacks.set(++id, callback);
		return id;
	};
	return {
		callbacks,
		setTimeout: schedule, clearTimeout: (key: number) => callbacks.delete(key),
		requestAnimationFrame: schedule, cancelAnimationFrame: (key: number) => callbacks.delete(key),
		next() {
			const [key, fn] = [...callbacks.entries()][0]!;
			callbacks.delete(key);
			fn();
		},
	};
}

function stream() {
	const timer = clock();
	const turn = { steps: [] as Guest[] };
	const g: Guest = {
		...timer, Date: { now: () => g.now }, now: 1000, setInterval: () => 1, clearInterval() {},
		turns: [turn], live: { turn }, toolCards: new Map(), pinned: true, messagesEl: { scrollTop: 0 },
		distanceToEnd: () => 0, currentView: () => g.view, view: 'rendered', md: (text: string) => text,
		paintThoughtTokens() {}, paintTimer() {}, relayCodeblocks() {}, scroll() {}, renderFoot() {},
		refreshActions() {}, updatePromptPills() {}, redraws: 0, renderSteps() { g.redraws++; },
		appendStep: (_turn: Guest, step: Guest) => Object.assign(step, step.kind === 'text' ? { _body: {} } : { _think: {} }),
	};
	runInNewContext([
		section('function turnAnswer(', 'function turnHasProcess('),
		section('function freeze(', 'function appendStep('),
		section('function sameStepContent(', 'function renderTurns('),
		section('function mapToolCards(', 'function syncInert('),
		section('function cancelPaint(', 'function requestResync('),
		section('function endTurn(', 'function approval('),
	].join('\n'), g);
	return { g, timer, turn };
}

suite('Chat streaming settlement', () => {
	test('a command confirmation survives a transcript redraw, while a missed answer resyncs', () => {
		const { g } = stream();
		g.live = null;
		const requests: boolean[] = [];
		g.requestResync = (force: boolean) => requests.push(force);
		g.endTurn({ command: true });
		assert.deepStrictEqual(requests, []);
		g.endTurn({ command: false });
		assert.deepStrictEqual(requests, [true]);
	});

	for (const gap of [0, 24, 49, 51]) {
		test('the final Markdown fence is visible and copied after a ' + gap + ' ms gap', () => {
			const { g, timer, turn } = stream();
			const head = '第一段\n```ts\n  const n = 1;';
			const tail = '\n```\n末段';
			g.appendText(head);
			timer.next();
			g.now += gap;
			g.appendText(tail);
			if (gap) {
				timer.next();
			}
			const stale = [...timer.callbacks.values()];
			g.endTurn({ steps: [{ kind: 'text', text: head + tail }] });
			assert.strictEqual(turn.steps[0]!._body.innerHTML, head + tail);
			assert.strictEqual(g.turnAnswer(turn), head + tail);
			assert.strictEqual(timer.callbacks.size, 0);
			assert.strictEqual(g.redraws, 0, 'unchanged steps keep their DOM');
			g.live = { turn: { steps: [] } };
			g.appendText('next');
			for (const callback of stale) {
				callback();
			}
			assert.strictEqual(g.live.text._body.innerHTML, undefined, 'a late callback has no claim on the next turn');
			timer.next();
			assert.strictEqual(g.live.text._body.innerHTML, 'next');
		});
	}

	test('a dropped delta is repaired without replacing a tool, and separate thoughts stay separate', () => {
		const { g, turn } = stream();
		g.appendReasoning('one');
		g.appendText('body');
		g.appendReasoning('two');
		g.flushOpen();
		g.live.thought = null;
		const tool = { kind: 'tool', id: 'read', result: 'ok' };
		turn.steps.push(tool);
		g.appendText('partial');
		g.endTurn({ steps: [
			{ kind: 'thought', text: 'one' }, { kind: 'text', text: 'body' },
			{ kind: 'thought', text: 'two' }, { ...tool }, { kind: 'text', text: 'complete' },
		] });
		assert.strictEqual(turn.steps[0]!._think.textContent, 'one');
		assert.strictEqual(turn.steps[2]!._think.textContent, 'two');
		assert.strictEqual(turn.steps[3], tool);
		assert.strictEqual(turn.steps[4]!._body.innerHTML, 'complete');
		assert.strictEqual(g.turnAnswer(turn), 'complete');
		assert.strictEqual(g.redraws, 0);
	});

	test('equal-length reordered results and changed tool ids use the settled transcript', () => {
		for (const view of ['rendered', 'raw', 'token']) {
			const { g, turn } = stream();
			g.view = view;
			g.appendText('answer');
			const orphan = { kind: 'tool', id: 'old' };
			turn.steps.push(orphan);
			g.toolCards.set('old', orphan);
			const tool = { kind: 'tool', id: 'new', result: 'read' };
			g.endTurn({ steps: [tool, { kind: 'text', text: 'corrected' }] });
			assert.strictEqual(turn.steps[0], tool);
			assert.strictEqual(g.toolCards.get('new'), tool);
			assert.ok(!g.toolCards.has('old'));
			assert.strictEqual(g.turnAnswer(turn), 'corrected');
			assert.strictEqual(g.redraws, 1);
		}
	});

	test('Stop retains the uncommitted tail and a command never borrows the previous answer', () => {
		for (const end of [{ stopped: true, steps: [] }, { command: true, steps: [{ kind: 'text', text: 'prior' }] }]) {
			const { g, turn } = stream();
			g.appendText('partial');
			g.endTurn(end);
			assert.strictEqual(turn.steps[0]!._body.innerHTML, 'partial');
			assert.strictEqual(g.turnAnswer(turn), 'partial');
		}
	});

	test('a visible-again page resumes its own saved text and rejects reuse after a same-length correction', () => {
		const { g, timer } = stream();
		g.appendText('hidden stream');
		const stale = [...timer.callbacks.values()];
		g.releaseLive(false);
		const step = { kind: 'text', text: 'saved', _body: { innerHTML: 'saved' } };
		const turn = { steps: [step], index: 0, at: 2 };
		g.turns = [turn];
		g.resumeLive(turn);
		g.appendText(' tail');
		for (const callback of stale) {
			callback();
		}
		assert.strictEqual(step._body.innerHTML, 'saved');
		g.endTurn({ at: 2, steps: [{ kind: 'text', text: 'saved tail' }] });
		assert.strictEqual(step._body.innerHTML, 'saved tail');
		g.renderedSession = 'a';
		g.renderedView = g.view;
		g.renderedCard = 'open';
		g.toolCardMode = () => 'open';
		g.messagesEl.querySelectorAll = () => [{ _turn: turn }];
		assert.ok(g.reusableTurns('a', [{ ...turn }]));
		assert.ok(!g.reusableTurns('a', [{ ...turn, steps: [{ kind: 'text', text: 'new answer' }] }]));
	});
});

// Keep CodeMirror's real state, history, spans, extensions and transactions. Only the DOM-backed
// view constructor is replaced. Capture the input events registered by the bundled composer.
function editor() {
	const source = readFileSync(join(__dirname, '..', '..', 'resources', 'composer.js'), 'utf8')
		.replaceAll('view = new EditorView({', 'view = headless(EditorView, {')
		.replace('Prec.highest(EditorView.domEventHandlers({', 'Prec.highest(events({')
		.replace('function create(mount, rawHost, initial) {', 'window.undo = undo; function create(mount, rawHost, initial) {');
	const window: Guest = {};
	const queries: Guest[] = [];
	const result: Guest = { sends: 0, keys: 0, window, queries };
	runInNewContext(source, {
		window, queueMicrotask,
		events(handlers: Guest) { result.handlers = handlers; return []; },
		headless(EditorView: Guest, options: Guest) {
			const view: Guest = {
				state: options.state,
				setState(state: Guest) { view.state = state; },
				destroy() { view.destroyed = true; },
				focus() { view.hasFocus = true; },
				dispatch(spec: Guest) {
					const tr = spec.startState ? spec : view.state.update(spec);
					view.state = tr.state;
					for (const listen of view.state.facet(EditorView.updateListener)) {
						listen({ state: tr.state, transactions: [tr], docChanged: tr.docChanged, selectionSet: !!tr.selection });
					}
				},
			};
			result.content = Object.assign({}, ...view.state.facet(EditorView.contentAttributes));
			result.view = view;
			return view;
		},
	});
	const mount = node();
	mount.attrs.set('aria-label', 'Message Comonad');
	mount.attrs.set('role', 'textbox');
	mount.getAttribute = (key: string) => mount.attrs.get(key);
	result.mount = mount;
	result.api = window.__comonadComposer.create(mount, {
		onQuery(query: Guest) { queries.push(query); },
		onSend() { result.sends++; },
		onKeyDown() { result.keys++; return false; },
	});
	return result;
}

suite('Chat editor boundary', () => {
	test('a draft snapshot restores raw whitespace, caret, pills and undo without reviving the old picker', () => {
		const e = editor();
		assert.ok(!e.mount.attrs.has('role'));
		assert.strictEqual(e.content['aria-label'], 'Message Comonad');
		e.api.setDocument('   ');
		assert.ok(!e.api.isEmpty());
		e.api.insertText('看 ＠a');
		assert.strictEqual(e.queries.at(-1).text, 'a');
		e.api.insertReference({ kind: 'file', path: 'a.ts' }, '@a.ts');
		const saved = e.api.snapshot();
		e.api.restore();
		e.api.insertText('different draft');
		e.api.restore(saved);
		assert.strictEqual(e.api.snapshot(), saved);
		assert.strictEqual(saved.doc.toString(), '   看 @a.ts');
		assert.strictEqual(saved.selection.main.head, saved.doc.length);
		assert.strictEqual(e.api.getReferences()[0].path, 'a.ts');
		assert.ok(e.window.undo(e.view));
		assert.strictEqual(e.view.state.doc.toString(), '   看 ＠a');
		assert.strictEqual(e.api.getReferences().length, 0);
	});

	test('IME commits and deferred writes cannot cross a draft switch', async () => {
		for (const endFirst of [false, true]) {
			const e = editor();
			const old = e.view;
			e.api.insertText('@中');
			e.handlers.compositionstart({}, old);
			assert.strictEqual(e.queries.at(-1), null);
			e.handlers.keydown({ key: 'Enter' });
			e.api.appendText('queued');
			e.api.insertReference({ kind: 'file', path: 'old.ts' }, '@old.ts');
			if (endFirst) {
				e.handlers.compositionend({}, old);
			}
			e.api.restore();
			assert.ok(old.destroyed);
			e.api.insertText('新会话');
			if (!endFirst) {
				e.handlers.compositionend({}, old);
			}
			e.handlers.keydown({ key: 'Enter', keyCode: 229 });
			await Promise.resolve();
			assert.strictEqual(e.api.getText(), '新会话');
			assert.strictEqual(e.api.getReferences().length, 0);
			assert.strictEqual(e.keys + e.sends, 0);
		}
	});

	test('a plain-text paste closes a lookup and never becomes a pick by pressing Enter', () => {
		const e = editor();
		e.api.insertText('@a');
		e.handlers.paste({ preventDefault() {}, clipboardData: { getData: () => 'bc.ts' } });
		assert.strictEqual(e.api.getText(), '@abc.ts');
		assert.strictEqual(e.queries.at(-1), null);
		e.handlers.keydown({ key: 'Enter', preventDefault() {} });
		assert.strictEqual(e.sends, 1);
		assert.strictEqual(e.api.getReferences().length, 0);
	});
});

function node(): Guest {
	const children: Guest[] = [];
	const attrs = new Map<string, string>();
	return {
		attrs, children, dataset: {}, classList: { toggle() {} }, addEventListener() {}, scrollIntoView() {},
		setAttribute: (key: string, value: string) => attrs.set(key, value),
		removeAttribute: (key: string) => attrs.delete(key),
		set innerHTML(_value: string) { children.length = 0; },
		appendChild: (item: Guest) => children.push(item),
		append: (...items: Guest[]) => children.push(...items),
		querySelectorAll: () => children,
	};
}

function picker() {
	const timer = clock();
	const input = node();
	const list = node();
	const sent: Guest[] = [];
	const picks: string[] = [];
	const g: Guest = {
		...timer, mention: null, mentionDismissed: null, mentionEl: { ...node(), id: 'mention' },
		mentionList: list, mentionHead: node(), composerMount: { querySelector: () => input }, document: { createElement: node },
		state: { commands: [{ name: 'help' }], skills: [{ name: 'demo', source: 'local', scope: 'workspace' }] },
		post: (item: Guest) => sent.push(item), MAX_COMPOSER_REFS: 20,
		composer: { focus() {}, getReferences: () => [], insertReference: (ref: Guest) => picks.push(ref.path) },
	};
	runInNewContext([
		section('const MENTION_CATEGORIES =', 'function renderPromptHtml('),
		section('function referenceKey(', 'function composerRefEntry('),
		'function answer(message) { switch (message.type) {',
		section('case "mentionResults":', 'case "command":'), '} }',
	].join('\n'), g);
	const query = (text: string, kind = 'mention') => g.applyQuery({ kind, text, start: 0, end: text.length + 1 });
	const answer = (request: Guest, path?: string, hint?: string) => g.answer({
		...request, type: 'mentionResults', hint,
		items: path ? [{ kind: 'file', label: path, reference: { kind: 'file', path } }] : [],
	});
	const key = (key: string) => g.composerKey({
		key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
	});
	return { g, timer, input, list, sent, picks, query, answer, key };
}

suite('Chat composer suggestions', () => {
	test('Enter during debounce or lookup never sends or picks the previous file', () => {
		const { timer, input, list, sent, picks, query, answer, key } = picker();
		query('a');
		assert.ok(key('Enter'));
		timer.next();
		answer(sent[0]!, 'aa.ts');
		assert.strictEqual(input.attrs.get('aria-controls'), 'mention');
		assert.strictEqual(input.attrs.get('aria-activedescendant'), list.children[0].id);
		assert.match(list.children[0].title, /Path and metadata only/);
		query('ab');
		assert.ok(key('Enter'));
		assert.match(list.children[0].textContent, /Searching/);
		assert.ok(!input.attrs.has('aria-activedescendant'));
		timer.next();
		answer(sent[0]!, 'aa.ts');
		assert.ok(key('Enter'));
		assert.deepStrictEqual(picks, []);
		answer(sent[1]!, 'ab.ts');
		assert.ok(key('Enter'));
		assert.deepStrictEqual(picks, ['ab.ts']);
		assert.ok(!input.attrs.has('aria-controls'));
		assert.strictEqual(timer.callbacks.size, 0);
	});

	test('reopening the same full-width query rejects an old response, and Esc enables literal sending', () => {
		const { timer, sent, picks, query, answer, key, list } = picker();
		query('ａ');
		timer.next();
		assert.strictEqual(sent[0]!.query, 'a');
		assert.ok(key('Escape'));
		assert.ok(!key('Enter'));
		query('a', 'skill');
		query('a');
		timer.next();
		assert.notStrictEqual(sent[0]!.id, sent[1]!.id);
		answer(sent[0]!, 'wrong.ts');
		assert.ok(key('Enter'));
		assert.deepStrictEqual(picks, []);
		answer(sent[1]!);
		assert.match(list.children[0].textContent, /No matching files/);
		query('b');
		timer.next();
		answer(sent[2]!, undefined, 'Could not list workspace files.');
		assert.match(list.children[0].textContent, /Could not list/);
	});

	test('selection auto-pick cannot replace a new run, and command and skill semantics stay distinct', () => {
		const { timer, sent, picks, query, answer, key } = picker();
		query('');
		assert.ok(key('ArrowUp'));
		assert.ok(key('Enter'));
		assert.strictEqual(sent[0]!.kind, 'selection');
		query('new');
		answer(sent[0]!, 'old.ts');
		assert.deepStrictEqual(picks, []);
		timer.next();
		assert.strictEqual(sent[1]!.kind, 'file');
		query('help', 'command');
		assert.ok(!key('Enter'), 'exact /help runs directly');
		query('demo', 'skill');
		assert.ok(key('Enter'));
		assert.deepStrictEqual(picks, ['demo']);
		assert.strictEqual(timer.callbacks.size, 0);
	});

	test('a timed-out search cannot accept a late result or suppress the next chat’s query', () => {
		const { g, timer, sent, picks, query, answer, key, list } = picker();
		g.state.sessionId = 'A';
		query('test');
		timer.next();
		timer.next();
		assert.match(list.children[0].textContent, /timed out/);
		answer(sent[0]!, 'test.ts');
		assert.ok(key('Enter'));
		assert.deepStrictEqual(picks, []);
		assert.ok(key('Escape'));
		g.state.sessionId = 'B';
		query('test');
		assert.ok(key('Enter'));
		assert.ok(!key('Tab'), 'no-result Tab leaves the input accessible');
		assert.strictEqual(timer.callbacks.size, 0);
	});

	test('a keyboard reader can distinguish a short preview, missing lines, a failed or an omitted pick', () => {
		const g: Guest = { messageTime: () => '12:00', tipFor: null };
		runInNewContext(section('function referenceDescription(', 'function referenceChip('), g);
		const first = { form: 'file', truncated: true, referenceTruncated: false, previewTruncated: true };
		const description = g.referenceDescription([first], { startedAt: 100_000 });
		assert.match(description, /Preview shortened/);
		assert.doesNotMatch(description, /Only part/);
		assert.match(description, /Saved with message/);
		assert.match(g.referenceDescription([{ ...first, referenceTruncated: true }], {}), /Only part/);
		for (const form of ['error', 'note']) {
			const pill = node();
			pill.textContent = '@file';
			g.describeReference(pill, g.referenceDescription([{ form, text: 'Reason' }]));
			assert.strictEqual(pill.tabIndex, 0);
			assert.strictEqual(pill.attrs.get('role'), 'note');
			assert.match(pill.attrs.get('aria-label'), /@file.*Reason/);
			assert.match(pill.dataset.tip, form === 'error' ? /Could not read/ : /Omitted/);
		}
	});
});
