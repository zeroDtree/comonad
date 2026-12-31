// SPDX-License-Identifier: AGPL-3.0-only
import type { ProviderEntry } from '@comonad/model';
import type { ProviderPreset } from '../model-settings-protocol';

export const node = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const control = (id: string) => node<HTMLInputElement>(id);
const jsonFields = {
	headers: 'headers', options: 'options', retry: 'retry', timeouts: 'timeouts', fallback: 'fallback',
	models: 'models', modelRules: 'model-rules', auth: 'auth',
} as const;
const fieldIds: Record<string, string> = {
	...jsonFields, id: 'id', provider: 'preset', base: 'base', model: 'model', wire: 'wire',
	keySource: 'key-source', keyEnv: 'key-env', chatPath: 'chat-path', modelsPath: 'models-path',
};

export function clearErrors(): void {
	const errors = node('form-errors');
	errors.hidden = true;
	errors.replaceChildren();
	for (const element of node('form').querySelectorAll('[aria-invalid]')) {
		element.removeAttribute('aria-invalid');
		element.removeAttribute('aria-errormessage');
	}
}

export function showErrors(messages: string[]): void {
	clearErrors();
	const errors = node('form-errors');
	const title = document.createElement('strong');
	title.textContent = 'Review these fields';
	errors.append(title);
	let first: HTMLElement | undefined;
	for (const message of messages) {
		const field = message.split(/[.\s]/)[0];
		const element = Object.hasOwn(fieldIds, field) ? node(fieldIds[field]) : null;
		if (!element) {
			const text = document.createElement('p');
			text.textContent = message;
			errors.append(text);
			continue;
		}
		element.setAttribute('aria-invalid', 'true');
		element.setAttribute('aria-errormessage', 'form-errors');
		const link = document.createElement('button');
		link.type = 'button';
		link.textContent = message;
		link.addEventListener('click', () => {
			if (node('advanced').contains(element)) {
				node<HTMLDetailsElement>('advanced').open = true;
			}
			element.focus();
		});
		errors.append(link);
		first ??= link;
	}
	if (!first) {
		title.hidden = true;
	}
	errors.hidden = false;
	(first ?? errors).focus();
}

function selectOptions(id: string, options: { id: string; label: string }[], selected: string): void {
	const select = node<HTMLSelectElement>(id);
	select.replaceChildren();
	if (selected && !options.some(option => option.id === selected)) {
		options = [{ id: selected, label: `${selected} (unavailable)` }, ...options];
	}
	for (const row of options) {
		const option = document.createElement('option');
		option.value = row.id;
		option.textContent = row.label;
		select.append(option);
	}
	select.value = selected;
}

export function applyPreset(preset: ProviderPreset | undefined, wire: string): void {
	const wires = (preset?.wires ?? []).map(id => ({ id, label: id }));
	selectOptions('wire', [{ id: '', label: 'Automatic' }, ...wires], wire);
	control('key-env').placeholder = preset?.keyEnv?.length ? preset.keyEnv.join(', ') : 'FIRST_KEY, SECOND_KEY';
}

export function renderProvider(entry: ProviderEntry, definitions: ProviderPreset[]): void {
	const preset = entry.provider ?? entry.id;
	selectOptions('preset', definitions, preset);
	applyPreset(definitions.find(definition => definition.id === preset), entry.wire ?? '');
	control('id').value = entry.id;
	control('base').value = entry.base;
	control('model').value = entry.model ?? '';
	control('key-source').value = entry.keySource ?? 'keychain';
	control('key-env').value = Array.isArray(entry.keyEnv) ? entry.keyEnv.join(', ') : entry.keyEnv ?? '';
	control('chat-path').value = entry.chatPath ?? '';
	control('models-path').value = entry.modelsPath ?? '';
	for (const [key, id] of Object.entries(jsonFields)) {
		const value = entry[key as keyof ProviderEntry];
		control(id).value = value === undefined ? '' : JSON.stringify(value, null, 2);
	}
}

/** An in-memory snapshot also tracks invalid JSON while it is being edited. */
export function formSnapshot(): string {
	return JSON.stringify(Object.values(fieldIds).map(id => control(id).value));
}

function readKeyEnv(original: ProviderEntry['keyEnv']): ProviderEntry['keyEnv'] {
	const names = control('key-env').value.split(',').map(name => name.trim()).filter(Boolean);
	if (!names.length) {
		if (Array.isArray(original) && !original.length) {
			return [];
		}
		return original === undefined ? undefined : null;
	}
	return names.length === 1 && !Array.isArray(original) ? names[0] : names;
}

export function readProvider(baseline: ProviderEntry): ProviderEntry | undefined {
	const json: Record<string, unknown> = {};
	const errors: string[] = [];
	for (const [key, id] of Object.entries(jsonFields)) {
		const text = control(id).value.trim();
		if (text) {
			try {
				json[key] = JSON.parse(text);
			} catch {
				// A JSON parser error can include a header or other private input.
				errors.push(`${key} must be valid JSON.`);
			}
		}
	}
	if (errors.length) {
		showErrors(errors);
		return;
	}
	const id = control('id').value.trim().toLowerCase();
	const provider = control('preset').value;
	const source = control('key-source').value;
	return {
		...json,
		id,
		provider: baseline.provider === undefined && provider === id ? undefined : provider,
		base: control('base').value.trim(),
		wire: control('wire').value || undefined,
		model: control('model').value.trim() || undefined,
		keySource: source === 'env' ? 'env' : baseline.keySource === undefined ? undefined : 'keychain',
		keyEnv: readKeyEnv(baseline.keyEnv),
		chatPath: control('chat-path').value.trim() || undefined,
		modelsPath: control('models-path').value.trim() || undefined,
	};
}
