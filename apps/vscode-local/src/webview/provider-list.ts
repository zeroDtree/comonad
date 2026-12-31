// SPDX-License-Identifier: AGPL-3.0-only
import type { ProviderRow } from '../model-settings-protocol';
import { control, node } from './provider-form';

export function keyLabel(key?: ProviderRow['key']): string {
	if (!key) {
		return 'Key status unavailable';
	}
	if (key.source === 'stored') {
		return 'Stored key';
	}
	if (key.source === 'env') {
		return key.envName ? `Environment · ${key.envName}` : 'Environment variable';
	}
	return 'No API key';
}

export function providerList(onSelect: (id: string) => void) {
	const list = node('provider-list');
	const filter = control('filter');
	let rows: ProviderRow[] = [];
	let selected: string | undefined;

	function render(): void {
		const active = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
		const query = filter.value.trim().toLowerCase();
		const groups = new Map<string, ProviderRow[]>();
		for (const row of rows) {
			if (query && ![row.id, row.providerLabel, row.base, row.model].some(text => text?.toLowerCase().includes(query))) {
				continue;
			}
			const group = groups.get(row.providerLabel) ?? [];
			group.push(row);
			groups.set(row.providerLabel, group);
		}
		node('count').textContent = String(rows.length);
		node('empty').hidden = rows.length > 0;
		node('no-match').hidden = !rows.length || !!groups.size;
		filter.hidden = rows.length < 5 && !query;
		list.replaceChildren();
		const options: HTMLElement[] = [];
		function navigate(index: number): void {
			options.forEach((option, i) => { option.tabIndex = index === i ? 0 : -1; });
			options[index]?.focus();
		}
		for (const [label, group] of groups) {
			const heading = document.createElement('div');
			heading.className = 'provider-group';
			heading.setAttribute('aria-hidden', 'true');
			heading.textContent = label;
			list.append(heading);
			for (const row of group) {
				const option = document.createElement('div');
				option.className = 'provider-row';
				option.dataset.id = row.id;
				option.setAttribute('role', 'option');
				option.setAttribute('aria-selected', String(row.id === selected));
				option.tabIndex = -1;
				const name = document.createElement('div');
				name.className = 'name';
				name.textContent = row.id;
				const detail = document.createElement('div');
				detail.className = 'meta';
				detail.textContent = [row.model, row.base].filter(Boolean).join(' · ');
				const key = document.createElement('div');
				key.className = 'meta';
				key.textContent = keyLabel(row.key);
				option.append(name, detail, key);
				option.title = [row.id, detail.textContent, key.textContent].filter(Boolean).join('\n');
				const index = options.length;
				option.addEventListener('click', () => onSelect(row.id));
				option.addEventListener('keydown', event => {
					if (event.isComposing) {
						return;
					}
					switch (event.key) {
						case 'Enter':
						case ' ':
							onSelect(row.id);
							break;
						case 'ArrowDown': navigate((index + 1) % options.length); break;
						case 'ArrowUp': navigate((index + options.length - 1) % options.length); break;
						case 'Home': navigate(0); break;
						case 'End': navigate(options.length - 1); break;
						default: return;
					}
					event.preventDefault();
				});
				options.push(option);
				list.append(option);
			}
		}
		const target = options.find(option => option.dataset.id === active)
			?? options.find(option => option.dataset.id === selected) ?? options[0];
		if (target) {
			target.tabIndex = 0;
			if (active) {
				target.focus({ preventScroll: true });
			}
		}
	}

	filter.addEventListener('input', render);
	return {
		update(providers: ProviderRow[], selectedId?: string, reveal = false) {
			rows = providers;
			selected = selectedId;
			if (reveal) {
				filter.value = '';
			}
			render();
			if (reveal && selected) {
				const item = list.querySelector<HTMLElement>('[aria-selected="true"]');
				if (item) {
					list.scrollTop += item.getBoundingClientRect().top - list.getBoundingClientRect().top;
				}
			}
		},
	};
}
