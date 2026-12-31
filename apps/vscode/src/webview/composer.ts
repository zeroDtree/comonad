// SPDX-License-Identifier: AGPL-3.0-only
import { referenceKey } from '@comonad/harness/browser';
import { EditorState, Prec, StateField, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, placeholder, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, historyKeymap } from '@codemirror/commands';
import {
	createState,
	insertReference as insertReferenceSpec,
	normalizeSpans,
	queryAt,
	replaceRange,
	serialize,
	setSpans,
	spansOf,
	type ComposerDocument,
	type ComposerQuery,
	type ComposerReference,
	type ComposerSpan,
} from './composer-state';

/**
 * The composer's editor half: the state from `composer-state` plus the pieces that only exist in a
 * browser — a pill widget, paste/drop/copy handling, and the notifications `chat.js` listens to.
 *
 * A pill is a `Decoration.replace` over the notation that is already in the document, and the same
 * ranges are handed to `EditorView.atomicRanges`, so the caret never lands inside one and
 * Backspace/Delete remove it whole. The document is the text the host submits; needs no schema.
 */

const PLACEHOLDER = 'Ask Comonad…  @ to reference context · / for commands · $ for skills';

/** What `chat.js` provides. Everything but the first six is optional. */
export interface ComposerHost {
	/** The document or its pills changed. Read them back with the getters, not from an argument. */
	onChange(): void;
	/** The picker query under the caret, or null when there is none. */
	onQuery(query: ComposerQuery | null): void;
	/** Enter without Shift. */
	onSend(): void;
	/** The host sees the key first: the picker consumes arrows, Tab and Escape. True = handled. */
	onKeyDown(event: KeyboardEvent): boolean;
	/** True when the host took the text (a long paste becomes a chip instead of text). */
	onPasteText(text: string): boolean;
	onPasteFiles(files: File[]): void;
	onFocus?(): void;
}

export interface ComposerInitial {
	text?: string;
	spans?: readonly ComposerSpan[];
}

/** The handle `chat.js` keeps. */
export interface ComposerApi {
	getText(): string;
	getSpans(): ComposerSpan[];
	getReferences(): ComposerReference[];
	getQuery(): ComposerQuery | null;
	/** An opaque, in-memory draft. Includes the original whitespace, selection, pills and undo stack. */
	snapshot(): unknown;
	/** Switch drafts immediately. Only snapshots from this editor are accepted. */
	restore(snapshot?: unknown): void;
	setDocument(text: string, spans?: readonly ComposerSpan[]): void;
	/** Replace an active mention or skill query with the pick, or insert it at the selection. */
	insertReference(reference: ComposerReference, notation: string): void;
	/** Command and skill completion: the typed `/…` or `$…` query becomes `text`. */
	replaceQuery(text: string): void;
	insertText(text: string): void;
	appendText(text: string): void;
	clear(): void;
	focus(): void;
	isEmpty(): boolean;
	scrollToEnd(): void;
	destroy(): void;
}

export interface ComposerFacade {
	create(mount: HTMLElement, host: ComposerHost, initial?: ComposerInitial): ComposerApi;
}

/* ------------------------------------------------------------------ pills */

/** One pill: the notation as its text, the request as its identity. */
class RefPill extends WidgetType {
	constructor(
		readonly notation: string,
		readonly request: ComposerReference,
		readonly end: number,
	) {
		super();
	}

	eq(other: RefPill): boolean {
		return other.notation === this.notation && other.end === this.end && referenceKey(other.request) === referenceKey(this.request);
	}

	toDOM(): HTMLElement {
		const node = document.createElement('span');
		node.className = 'cm-ref-pill';
		node.setAttribute('aria-label', `Reference ${this.notation}`);
		node.title = this.notation;
		node.textContent = this.notation;
		// The pick behind the pill, mapped exactly as the transcript's `promptPillHtml` maps it: the
		// chat delegates a click to `openReference`, which reads this dataset. A folder pick has no
		// target, so its pill keeps the plain caret behaviour.
		const request = this.request;
		node.setAttribute('data-ref-kind', request.kind);
		if (request.kind === 'file' || request.kind === 'symbol' || request.kind === 'skill') {
			node.setAttribute('data-ref-path', request.path);
		}
		if (request.kind === 'file' && request.range) {
			node.setAttribute('data-ref-start', String(request.range.start));
			node.setAttribute('data-ref-end', String(request.range.end));
		}
		// A click on the pill puts the caret after it instead of selecting the whole notation; the
		// next Backspace then removes the pick as one unit.
		node.addEventListener('mousedown', (event) => {
			event.preventDefault();
			const view = EditorView.findFromDOM(node);
			if (!view) {
				return;
			}
			view.dispatch({ selection: { anchor: Math.min(this.end, view.state.doc.length) }, scrollIntoView: true });
			view.focus();
		});
		return node;
	}

	/** The widget is a picture of a range: let the editor own clicks around it. */
	ignoreEvent(): boolean {
		return false;
	}
}

function paint(doc: Text, spans: readonly ComposerSpan[]): DecorationSet {
	const ranges = normalizeSpans(doc, spans)
		.filter((span) => span.end > span.start && span.end <= doc.length)
		.map((span) => Decoration.replace({ widget: new RefPill(doc.sliceString(span.start, span.end), span.request, span.end) }).range(span.start, span.end));
	return Decoration.set(ranges, true);
}

/**
 * The pill ranges, kept in step with the span field: an explicit `setSpans` replaces them, a plain
 * edit maps them, and the extender's `setSpans` covers the edits that dropped a pill. Nothing here
 * reads the transaction's end state, so the field cannot recurse.
 */
const pillField = StateField.define<DecorationSet>({
	create: (state) => paint(state.doc, spansOf(state)),
	update(decorations, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setSpans)) {
				return paint(tr.newDoc, effect.value);
			}
		}
		return tr.docChanged ? decorations.map(tr.changes) : decorations;
	},
	provide: (field) => EditorView.decorations.from(field),
});

const atomicPills: Extension = EditorView.atomicRanges.of((view) => view.state.field(pillField));

/* ------------------------------------------------------------------ theme */

const theme: Extension = EditorView.theme({
	'&': { fontSize: 'inherit', backgroundColor: 'transparent', color: 'inherit' },
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.45', maxHeight: '200px', overflowY: 'auto' },
	'.cm-content': { padding: '0', caretColor: 'var(--vscode-editor-foreground, currentColor)' },
	'.cm-line': { padding: '0' },
	'.cm-placeholder': { color: 'var(--vscode-input-placeholderForeground, #8b8b8b)' },
	'.cm-ref-pill': {
		display: 'inline-block',
		maxWidth: '100%',
		overflow: 'hidden',
		textOverflow: 'ellipsis',
		whiteSpace: 'nowrap',
		padding: '0 4px',
		margin: '0 1px',
		borderRadius: '4px',
		background: 'var(--vscode-editor-selectionBackground, rgba(127, 127, 127, 0.2))',
		color: 'inherit',
		fontSize: 'inherit',
	},
});

/* ------------------------------------------------------------------ helpers */

function filesOf(data: DataTransfer | null): File[] {
	const files: File[] = [];
	if (!data) {
		return files;
	}
	for (const file of Array.from(data.files ?? [])) {
		files.push(file);
	}
	if (!files.length && data.items) {
		for (const item of Array.from(data.items)) {
			if (item.kind === 'file') {
				const file = item.getAsFile();
				if (file) {
					files.push(file);
				}
			}
		}
	}
	return files;
}

/** A host written against an older page may omit a callback; the editor must not care. */
function withDefaults(host: Partial<ComposerHost> | undefined): ComposerHost {
	return {
		onChange: () => host?.onChange?.(),
		onQuery: (query) => host?.onQuery?.(query),
		onSend: () => host?.onSend?.(),
		onKeyDown: (event) => host?.onKeyDown?.(event) === true,
		onPasteText: (text) => host?.onPasteText?.(text) === true,
		onPasteFiles: (files) => host?.onPasteFiles?.(files),
		onFocus: () => host?.onFocus?.(),
	};
}

/* ------------------------------------------------------------------ create */

export function create(mount: HTMLElement, rawHost: ComposerHost, initial?: ComposerInitial): ComposerApi {
	const host = withDefaults(rawHost);
	const snapshots = new WeakSet<EditorState>();
	// An IME owns the document until it commits: no queries, no programmatic rewrites in between.
	let composing = false;
	let finishing = false;
	let retired = false;
	let queuedNotify = false;
	let lastQuery = '';
	let pending: { text: string; mode: 'insert' | 'append' }[] = [];
	const pendingOps: (() => void)[] = [];
	/** A replacement that arrives mid-composition waits for the IME to commit, like inserted text. */
	const defer = (operation: () => void): void => {
		if (composing) {
			pendingOps.push(operation);
			return;
		}
		operation();
	};

	const emitQuery = (state: EditorState, literal = false): void => {
		const query = composing ? null : queryAt(state);
		const key = query ? `${query.kind}|${query.start}|${query.end}|${query.text}` : '';
		if (!literal && key === lastQuery) {
			return;
		}
		lastQuery = key;
		// A pasted path (or command) is prose until the reader edits the run. Enter must not
		// silently turn a pasted string into a reference.
		host.onQuery(literal ? null : query);
	};

	let view: EditorView;

	const write = (text: string, mode: 'insert' | 'append'): void => {
		if (composing) {
			pending.push({ text, mode });
			return;
		}
		if (mode === 'append') {
			const at = view.state.doc.length;
			view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, scrollIntoView: true });
			return;
		}
		view.dispatch(view.state.replaceSelection(text));
	};

	const flush = (): void => {
		if (!pending.length && !pendingOps.length) {
			return;
		}
		const queued = pending;
		pending = [];
		for (const item of queued) {
			write(item.text, item.mode);
		}
		for (const operation of pendingOps.splice(0)) {
			operation();
		}
	};

	const extensions = [
		pillField,
		atomicPills,
		theme,
		EditorView.lineWrapping,
		placeholder(PLACEHOLDER),
		EditorView.contentAttributes.of({
			spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off',
			'aria-label': mount.getAttribute('aria-label') || 'Message', 'aria-multiline': 'true',
		}),
		// Enter is ours (send) and Shift-Enter inserts a newline; leaving the default binding in place
		// would make the key depend on plugin ordering, which is exactly the bug this guards against.
		keymap.of([...historyKeymap, ...defaultKeymap.filter((binding) => binding.key !== 'Enter')]),
		EditorView.updateListener.of((update) => {
			if (retired) {
				return;
			}
			const spansChanged = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setSpans)));
			if (!update.docChanged && !spansChanged && !update.selectionSet) {
				return;
			}
			if (composing) {
				queuedNotify = true;
				return;
			}
			if (update.docChanged || spansChanged) {
				host.onChange();
			}
			emitQuery(update.state, update.transactions.some((tr) => tr.isUserEvent('input.paste')));
		}),
		// Highest precedence: the picker/menu and the send key must see Enter and the arrows before
		// CodeMirror's default keymap does. Without this, defaultKeymap inserts a newline first.
		Prec.highest(EditorView.domEventHandlers({
			compositionstart: (_event, owner) => {
				composing = true;
				// Discard any in-flight lookup, including a pending selection auto-pick.
				emitQuery(owner.state);
				return false;
			},
			compositionend: (_event, owner) => {
				if (retired || owner !== view) {
					return false;
				}
				composing = false;
				finishing = true;
				queueMicrotask(() => {
					if (retired || owner !== view) {
						return;
					}
					finishing = false;
					if (composing) {
						return;
					}
					flush();
					if (queuedNotify) {
						queuedNotify = false;
						host.onChange();
					}
					emitQuery(view.state);
				});
				return false;
			},
			keydown: (event) => {
				if (event.isComposing || composing || event.keyCode === 229) {
					return false;
				}
				// The picker sees keys first; when it consumed one the editor must not act on it.
				if (host.onKeyDown(event)) {
					return true;
				}
				if (event.key === 'Enter') {
					event.preventDefault();
					if (event.shiftKey || event.altKey) {
						write('\n', 'insert');
						return true;
					}
					host.onSend();
					return true;
				}
				// Atomic ranges already skip the caret; this makes the key delete the whole pill even
				// when the browser's own editing command would take one character of the notation.
				if ((event.key === 'Backspace' || event.key === 'Delete') && view.state.selection.main.empty) {
					const head = view.state.selection.main.head;
					const spans = spansOf(view.state);
					const span = event.key === 'Backspace' ? spans.find((item) => item.end === head) : spans.find((item) => item.start === head);
					if (span) {
						event.preventDefault();
						view.dispatch({
							changes: { from: span.start, to: span.end },
							effects: setSpans.of(spans.filter((item) => item !== span)),
							selection: { anchor: span.start },
						});
						return true;
					}
				}
				// Backspace/Delete elsewhere are left to CodeMirror.
				return false;
			},
			paste: (event) => {
				event.preventDefault();
				const data = event.clipboardData;
				if (!data) {
					return true;
				}
				const files = filesOf(data);
				if (files.length) {
					host.onPasteFiles(files);
					return true;
				}
				// `text/html` is never read: a rich paste is not a message and not a reference.
				const text = data.getData('text/plain');
				if (text && host.onPasteText(text)) {
					return true;
				}
				if (text) {
					defer(() => view.dispatch({ ...view.state.replaceSelection(text), userEvent: 'input.paste' }));
				}
				return true;
			},
			drop: (event) => {
				event.preventDefault();
				const files = filesOf(event.dataTransfer);
				if (files.length) {
					host.onPasteFiles(files);
				}
				return true;
			},
			copy: (event) => {
				const data = event.clipboardData;
				const ranges = view.state.selection.ranges.filter((range) => !range.empty);
				if (!data || !ranges.length) {
					return false;
				}
				// The document is what a pill says, so copying a slice yields the notation, not a widget.
				const text = ranges.map((range) => view.state.sliceDoc(range.from, range.to)).join('\n');
				event.preventDefault();
				data.setData('text/plain', text);
				return true;
			},
			focus: () => {
				host.onFocus?.();
				return false;
			},
		})),
	];

	const state = createState(initial?.text ?? '', normalizeSpans(initial?.text ?? '', initial?.spans), extensions);

	mount.textContent = '';
	// CodeMirror's editable content owns the textbox role and its accessible name.
	mount.removeAttribute('role');
	mount.removeAttribute('aria-multiline');
	mount.removeAttribute('aria-label');
	view = new EditorView({ state, parent: mount });

	const documentOf = (): ComposerDocument => serialize(view.state);
	const destroy = (): void => {
		retired = true;
		composing = finishing = queuedNotify = false;
		pending.length = pendingOps.length = 0;
		view.destroy();
	};

	return {
		getText: () => documentOf().text,
		getSpans: () => documentOf().spans,
		getReferences: () => documentOf().references,
		getQuery: () => (composing ? null : queryAt(view.state)),
		snapshot: () => {
			snapshots.add(view.state);
			return view.state;
		},
		restore: (snapshot) => {
			const next = snapshot instanceof EditorState && snapshots.has(snapshot) ? snapshot : createState('', [], extensions);
			lastQuery = '';
			if (composing || finishing || view.compositionStarted) {
				// setState keeps the native composition target alive. Detach it so a late IME
				// commit, queued insertion or compositionend cannot write into the next chat.
				const focused = view.hasFocus;
				destroy();
				retired = false;
				view = new EditorView({ state: next, parent: mount });
				if (focused) {
					view.focus();
				}
			} else {
				view.setState(next);
			}
		},
		setDocument: (text, spans = []) => {
			// A restored document starts a new editing session: the undo stack must not take the box
			// back to the empty state it had before the restore, and the caret goes to the end so the
			// user keeps typing where the restored prompt stopped.
			defer(() => {
				lastQuery = '';
				const next = createState(text, normalizeSpans(text, spans), extensions);
				view.setState(next.update({ selection: { anchor: next.doc.length } }).state);
			});
		},
		insertReference: (reference, notation) => {
			defer(() => {
				const query = queryAt(view.state);
				const range =
					query && (query.kind === 'mention' || query.kind === 'skill')
						? query
						: { start: view.state.selection.main.from, end: view.state.selection.main.to };
				view.dispatch(insertReferenceSpec(view.state, range.start, range.end, reference, notation));
			});
		},
		replaceQuery: (text) => {
			const query = queryAt(view.state);
			if (query) {
				view.dispatch(replaceRange(view.state, query.start, query.end, text));
				return;
			}
			write(text, 'insert');
		},
		insertText: (text) => write(text, 'insert'),
		appendText: (text) => write(text, 'append'),
		clear: () => {
			defer(() => {
				lastQuery = '';
				view.setState(createState('', [], extensions));
			});
		},
		focus: () => view.focus(),
		// A draft can contain just indentation. Only serialization for Send trims whitespace.
		isEmpty: () => view.state.doc.length === 0 && spansOf(view.state).length === 0,
		scrollToEnd: () => {
			view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.length, { y: 'end' }) });
		},
		destroy,
	};
}

declare global {
	interface Window {
		__comonadComposer?: ComposerFacade;
	}
}

const facade: ComposerFacade = { create };

if (typeof window !== 'undefined') {
	window.__comonadComposer = facade;
}

export default facade;
