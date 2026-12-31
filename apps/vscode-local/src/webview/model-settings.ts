// SPDX-License-Identifier: AGPL-3.0-only
import type { ProviderEntry } from '@comonad/model';
import { endpointLabel } from '../model-settings-protocol';
import type {
	ModelSettingsGuestMessage, ModelSettingsHostMessage, Navigation, ProviderPreset, ProviderRow,
} from '../model-settings-protocol';
import {
	applyPreset, clearErrors, control, formSnapshot, node, readProvider, renderProvider, showErrors,
} from './provider-form';
import { modelCombo } from './model-combo';
import { keyLabel, providerList } from './provider-list';

declare function acquireVsCodeApi(): { postMessage(message: ModelSettingsGuestMessage): void };

interface Pending {
	type: Navigation['type'] | 'initial' | 'save' | 'delete' | 'setKey' | 'forgetKey';
	requestId: number;
	version?: number;
	snapshot?: string;
	after?: Navigation;
}

const vscode = acquireVsCodeApi();
let providers: ProviderRow[] = [];
let definitions: ProviderPreset[] = [];
let baseline: ProviderEntry | undefined;
let key: ProviderRow['key'];
let isNew = false;
let stale = false;
let session = 0;
let version = 0;
let cleanSnapshot = '';
let dirty = false;
let sequence = 0;
let pending: Pending | undefined = { type: 'initial', requestId: 0 };
let listing: { requestId: number; version: number; afterSave: boolean } | undefined;
let leaveFor: Navigation | undefined;
let queuedTarget: string | undefined;

const form = node<HTMLFormElement>('form');
const dialog = node<HTMLDialogElement>('leave');
const combo = modelCombo(() => edited('model'));
const list = providerList(id => navigate({ type: 'select', id }));
const button = (id: string) => node<HTMLButtonElement>(id);
const selectedId = () => isNew ? undefined : baseline?.id;

function status(id: string, text: string, failed = false): void {
	const element = node(id);
	element.textContent = text;
	element.classList.toggle('failed', failed);
	element.hidden = !text;
}

function notice(message: string): void {
	status('notice', message);
	if (message) {
		node('notice').focus();
	}
}

function updateKeys(): void {
	if (!baseline) {
		return;
	}
	const changed = control('base').value.trim() !== baseline.base;
	const address = endpointLabel(baseline.base);
	const blocked = isNew || changed || stale || !address;
	const action = node('revert-base');
	action.hidden = isNew || !changed || stale;
	button('set-key').disabled = !!pending || blocked;
	button('forget-key').disabled = !!pending || blocked || key?.stored === false;
	const endpoint = node('key-endpoint');
	const label = node('key-status');
	const hint = node('key-help');
	label.classList.toggle('warn', blocked || !key || key.source === 'none');
	const text = blocked ? 'Key actions paused' : keyLabel(key);
	if (label.textContent !== text) {
		label.textContent = text;
	}
	if (blocked) {
		endpoint.textContent = stale
			? 'Reload this provider to use its saved endpoint.'
			: isNew ? 'Save this provider before setting a key.'
				: changed ? 'Save or revert the URL before changing a key.' : 'Save a valid Base URL before changing a key.';
		hint.textContent = 'Keys are shared by local providers with the same endpoint.';
	} else {
		endpoint.textContent = `This machine · ${baseline.id} · ${address}`;
		const originalNames = Array.isArray(baseline.keyEnv) ? baseline.keyEnv.join(', ') : baseline.keyEnv ?? '';
		const changedSource = control('key-source').value !== (baseline.keySource ?? 'keychain')
			|| control('key-env').value !== originalNames
			|| control('preset').value !== (baseline.provider ?? baseline.id);
		hint.textContent = changedSource
			? 'Showing the saved key source. Save to apply changes to the source or variable names.'
			: 'Stored keys stay in local VS Code SecretStorage. Providers with this endpoint share one key.';
	}
}

function sync(): void {
	const transitioning = !!pending && pending.type !== 'save';
	const loading = pending?.type === 'initial';
	node('loading').hidden = !loading;
	node('editor').hidden = !baseline;
	node('no-selection').hidden = !!baseline || loading;
	node('stale').hidden = !stale;
	node('dirty').hidden = !dirty;
	form.inert = transitioning;
	node('provider-list').inert = !!pending;
	for (const id of ['add', 'empty-add', 'retry-load', 'reload']) {
		button(id).disabled = !!pending;
	}
	button('delete').disabled = !!pending || isNew || stale;
	button('save').disabled = !!pending || !dirty;
	button('probe').disabled = !!pending;
	button('probe').setAttribute('aria-disabled', String(!!pending || !!listing));
	button('probe').textContent = listing ? 'Listing…' : 'List models';
	control('id').readOnly = !isNew || !!pending;
	if (baseline) {
		const title = isNew ? 'New provider' : `Edit ${baseline.id}`;
		node('editor-title').textContent = title;
		node('editor-title').title = title;
		updateKeys();
	}
}

function invalidateModels(): void {
	listing = undefined;
	combo.setModels([]);
	status('model-count', 'Enter a model ID or list models.');
}

function edited(id: string): void {
	if (!baseline) {
		return;
	}
	version++;
	dirty = isNew || formSnapshot() !== cleanSnapshot;
	clearErrors();
	if (pending?.type !== 'save') {
		status('save-status', '');
	}
	if (id !== 'model') {
		invalidateModels();
	}
	if (id === 'base' || id === 'key-env' || id === 'key-source') {
		status('key-action', '');
	}
	sync();
}

function focusProvider(authentication = false): void {
	if (!baseline) {
		button('add').focus();
		return;
	}
	if (authentication) {
		const section = node('auth-card');
		section.scrollIntoView({ block: 'center' });
		const target = button('set-key').disabled ? node('authentication') : button('set-key');
		target.focus({ preventScroll: true });
	} else {
		const target = isNew ? control('id') : node('editor-title');
		target.focus();
		if (isNew) {
			control('id').select();
		}
	}
}

function startNavigation(action: Navigation): void {
	invalidateModels();
	combo.close();
	pending = { type: action.type, requestId: ++sequence };
	sync();
	vscode.postMessage({ ...action, requestId: sequence });
}

function navigate(action: Navigation): void {
	if (pending || leaveFor) {
		if (action.type === 'select' && action.authentication) {
			queuedTarget = action.id;
		}
		return;
	}
	if (action.type === 'select' && action.id === selectedId() && !stale) {
		notice('');
		focusProvider(action.authentication);
		return;
	}
	if (dirty) {
		leaveFor = action;
		combo.close();
		const destination = action.type === 'select' ? `open ${action.id}`
			: action.type === 'reload' ? 'reload saved settings' : 'add another provider';
		node('leave-detail').textContent = `Choose what to do with your local edits before you ${destination}.`;
		dialog.showModal();
	} else {
		startNavigation(action);
	}
}

function openQueued(): void {
	if (queuedTarget !== undefined && !pending && !leaveFor) {
		const id = queuedTarget;
		queuedTarget = undefined;
		navigate({ type: 'select', id, authentication: true });
	}
}

function save(after?: Navigation): void {
	if (!baseline || !dirty || pending) {
		return;
	}
	const draft = readProvider(baseline);
	if (!draft) {
		status('save-status', 'Save failed', true);
		return;
	}
	clearErrors();
	invalidateModels();
	pending = { type: 'save', requestId: ++sequence, version, snapshot: formSnapshot(), after };
	status('save-status', 'Saving…');
	sync();
	vscode.postMessage({ type: 'save', requestId: sequence, session, draft });
}

function probe(afterSave = false): void {
	if (!baseline || pending || listing) {
		return;
	}
	const draft = readProvider(baseline);
	if (!draft) {
		return;
	}
	clearErrors();
	listing = { requestId: ++sequence, version, afterSave };
	status('model-count', 'Listing models…');
	sync();
	vscode.postMessage({ type: 'probe', requestId: sequence, session, draft });
}

function act(type: 'delete' | 'setKey' | 'forgetKey'): void {
	if (pending || isNew || !baseline || stale) {
		return;
	}
	if (type !== 'delete' && control('base').value.trim() !== baseline.base) {
		updateKeys();
		return;
	}
	pending = { requestId: ++sequence, type };
	sync();
	vscode.postMessage({ type, requestId: sequence, session, id: baseline.id });
}

function onDraft(message: Extract<ModelSettingsHostMessage, { type: 'draft' }>, action: Pending): void {
	baseline = message.entry ?? undefined;
	session = message.session;
	definitions = message.definitions;
	isNew = message.isNew;
	key = message.key;
	stale = false;
	version = 0;
	dirty = isNew;
	clearErrors();
	invalidateModels();
	notice('');
	status('key-action', '');
	status('save-status', '');
	node<HTMLDetailsElement>('advanced').open = false;
	if (baseline) {
		renderProvider(baseline, definitions);
		lastPreset = control('preset').value;
		suggestedId = baseline.id;
		cleanSnapshot = formSnapshot();
	} else {
		// Do not retain the previous provider's headers in a hidden form.
		cleanSnapshot = '';
		form.reset();
	}
	sync();
	list.update(providers, selectedId(), true);
	if (message.authentication || action.type !== 'initial') {
		focusProvider(message.authentication);
	}
}

function onSave(message: Extract<ModelSettingsHostMessage, { type: 'saved' }>, action: Pending): void {
	baseline = message.entry;
	key = message.key;
	isNew = false;
	stale = false;
	// A valid receipt advances the disk baseline, even if the user has typed
	// more since submitting it. Only an exact version can finish navigation.
	const current = action.version === version;
	control('id').value = baseline.id;
	cleanSnapshot = current ? formSnapshot() : action.snapshot!;
	dirty = !current;
	status('save-status', current ? 'Saved' : 'Earlier edits saved');
	sync();
	if (current && action.after) {
		startNavigation(action.after);
	} else if (current && queuedTarget === undefined) {
		probe(true);
	}
}

function onProbe(message: Extract<ModelSettingsHostMessage, { type: 'probe' | 'error' }>): void {
	const request = listing!;
	listing = undefined;
	const models = message.type === 'probe' ? message.models : [];
	const failed = message.type === 'error' || message.failed;
	const reveal = !request.afterSave && request.version === version && document.activeElement === button('probe');
	combo.setModels(models, reveal);
	if (message.type === 'error' && request.version === version) {
		showErrors(message.errors);
	}
	const prefix = request.afterSave && request.version === version && !dirty ? 'Saved. ' : '';
	const result = failed ? 'Could not list models. Enter an ID or retry.'
		: models.length ? `${models.length} model${models.length === 1 ? '' : 's'} listed. Use ↓ to choose.`
			: 'No models listed. Enter an ID or retry.';
	status('model-count', prefix + result, failed);
	sync();
}

function receive(message: ModelSettingsHostMessage): void {
	if (message.type === 'open') {
		navigate({ type: 'select', id: message.id, authentication: true });
		return;
	}
	if (message.type === 'state') {
		const first = providers.length === 0;
		providers = message.providers;
		stale = message.stale;
		if (message.loadFailed) {
			notice('Could not read local settings. Check the settings file and reload.');
		}
		if (selectedId() && !stale) {
			const row = providers.find(item => item.id === selectedId());
			if (row) {
				key = row.key;
			}
		}
		list.update(providers, selectedId(), first);
		sync();
		return;
	}
	if (listing?.requestId === message.requestId && (message.type === 'probe' || message.type === 'error')) {
		onProbe(message);
		return;
	}
	if (!pending || pending.requestId !== message.requestId) {
		if (message.type === 'error' && message.requestId === 0) {
			notice(message.errors.join(' '));
		}
		return;
	}
	const action = pending;
	// A state push or a draft (including a legacy validation reply) is never
	// evidence that a save completed, even if it reuses the request id.
	if (message.type === 'draft' && action.type === 'save') {
		receive({ type: 'error', requestId: action.requestId, errors: ['Save was not confirmed. Review the fields and retry.'] });
		return;
	}
	if (message.type !== 'error') {
		const expected = action.type === 'save' ? 'saved'
			: action.type === 'setKey' || action.type === 'forgetKey' ? 'key' : 'draft';
		if (message.type !== expected && !(action.type === 'delete' && message.type === 'canceled')) {
			return;
		}
	}
	pending = undefined;
	if (message.type === 'draft') {
		onDraft(message, action);
	} else if (message.type === 'saved' && action.type === 'save') {
		onSave(message, action);
	} else if (message.type === 'error') {
		sync();
		if (action.type === 'save') {
			status('save-status', 'Save failed', true);
			if (action.version === version) {
				showErrors(message.errors);
			}
		} else {
			notice(message.errors.join(' '));
		}
	} else {
		sync();
		if (message.type === 'key') {
			key = message.key;
			if (message.changed) {
				invalidateModels();
			}
			status('key-action', !message.changed ? 'Key unchanged.' : action.type === 'setKey' ? 'Key stored.' : 'Stored key forgotten.');
			sync();
		}
		if (action.type === 'setKey' || action.type === 'forgetKey') {
			focusProvider(true);
		} else if (action.type === 'delete') {
			button('delete').focus();
		}
	}
	openQueued();
}

function closeLeave(choice: 'save' | 'discard' | 'stay'): void {
	const action = leaveFor;
	leaveFor = undefined;
	dialog.close();
	if (choice === 'stay') {
		queuedTarget = undefined;
	} else if (action && choice === 'save') {
		save(action);
	} else if (action) {
		startNavigation(action);
	}
}

button('save-leave').addEventListener('click', () => closeLeave('save'));
button('discard').addEventListener('click', () => closeLeave('discard'));
button('stay').addEventListener('click', () => closeLeave('stay'));
dialog.addEventListener('cancel', event => {
	event.preventDefault();
	closeLeave('stay');
});
for (const id of ['add', 'empty-add']) {
	button(id).addEventListener('click', () => navigate({ type: 'add' }));
}
for (const id of ['reload', 'retry-load']) {
	button(id).addEventListener('click', () => navigate({ type: 'reload' }));
}
button('probe').addEventListener('click', () => probe());
button('delete').addEventListener('click', () => act('delete'));
button('set-key').addEventListener('click', () => act('setKey'));
button('forget-key').addEventListener('click', () => act('forgetKey'));
button('revert-base').addEventListener('click', () => {
	if (baseline && !isNew) {
		control('base').value = baseline.base;
		edited('base');
		focusProvider(true);
	}
});

function changePreset(): void {
	const preset = definitions.find(row => row.id === control('preset').value);
	if (!preset) {
		return;
	}
	const previous = definitions.find(row => row.id === lastPreset);
	if (isNew) {
		const id = control('id');
		if (!id.readOnly && (!id.value || id.value === suggestedId)) {
			suggestedId = preset.id;
			for (let i = 2; providers.some(row => row.id === suggestedId); i++) {
				suggestedId = `${preset.id}-${i}`;
			}
			id.value = suggestedId;
		}
		const base = control('base');
		if (!base.value.trim() || base.value === previous?.base) {
			base.value = preset.base;
		}
		const model = control('model');
		if (!model.value.trim() || model.value === previous?.models[0]) {
			model.value = preset.models[0] ?? '';
		}
	}
	lastPreset = preset.id;
	applyPreset(preset, preset.wire);
	edited('preset');
}

let suggestedId = '';
let lastPreset = '';
control('preset').addEventListener('change', changePreset);
form.addEventListener('input', event => {
	const id = (event.target as HTMLElement).id;
	if (id !== 'preset') {
		edited(id);
	}
});
form.addEventListener('submit', event => {
	event.preventDefault();
	save();
});
window.addEventListener('keydown', event => {
	if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !event.isComposing && !dialog.open) {
		event.preventDefault();
		save();
	}
});
const head = document.querySelector('.editor-head')!;
new ResizeObserver(() => {
	document.documentElement.style.setProperty('--head-room', `${head.getBoundingClientRect().height + 12}px`);
}).observe(head);

window.addEventListener('message', (event: MessageEvent<ModelSettingsHostMessage>) => receive(event.data));
vscode.postMessage({ type: 'ready' });
