// SPDX-License-Identifier: AGPL-3.0-only
import { control, node } from './provider-form';

/** Free-form model IDs always work, even after an empty or failed listing. */
export function modelCombo(onChange: () => void) {
	const input = control('model');
	const menu = node('model-menu');
	let models: string[] = [];
	let visible: string[] = [];
	let active = -1;

	function close(): void {
		menu.hidden = true;
		input.setAttribute('aria-expanded', 'false');
		input.removeAttribute('aria-activedescendant');
		active = -1;
	}

	function position(): void {
		if (menu.hidden) {
			return;
		}
		const rect = input.getBoundingClientRect();
		const head = document.querySelector('.editor-head')!;
		const top = getComputedStyle(head).position === 'sticky' ? head.getBoundingClientRect().height : 0;
		const below = window.innerHeight - rect.bottom - 12;
		const above = rect.top - top - 12;
		const up = below < 180 && above > below;
		menu.classList.toggle('above', up);
		menu.style.setProperty('--menu-height', `${Math.max(36, Math.min(228, up ? above : below))}px`);
	}

	function highlight(index: number): void {
		menu.children[active]?.setAttribute('aria-selected', 'false');
		active = index;
		const option = menu.children[active] as HTMLElement | undefined;
		if (!option) {
			input.removeAttribute('aria-activedescendant');
			return;
		}
		option.setAttribute('aria-selected', 'true');
		input.setAttribute('aria-activedescendant', option.id);
		if (option.offsetTop < menu.scrollTop) {
			menu.scrollTop = option.offsetTop;
		} else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight) {
			menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight;
		}
	}

	function choose(model: string): void {
		const changed = input.value !== model;
		input.value = model;
		close();
		if (changed) {
			onChange();
		}
	}

	function open(filter = false): void {
		if (!models.length) {
			close();
			return;
		}
		const term = input.value.trim().toLowerCase();
		visible = filter && term ? models.filter(id => id.toLowerCase().includes(term)) : models;
		const nodes = visible.map((model, index) => {
			const option = document.createElement('div');
			option.className = 'combo-option';
			option.id = `model-option-${index}`;
			option.setAttribute('role', 'option');
			option.setAttribute('aria-selected', 'false');
			option.textContent = model;
			option.addEventListener('mousedown', event => event.preventDefault());
			option.addEventListener('click', () => choose(model));
			return option;
		});
		if (!nodes.length) {
			const empty = document.createElement('div');
			empty.className = 'combo-empty';
			empty.setAttribute('role', 'option');
			empty.setAttribute('aria-disabled', 'true');
			empty.textContent = 'No matches. You can use this ID.';
			nodes.push(empty);
		}
		menu.replaceChildren(...nodes);
		menu.scrollTop = 0;
		menu.hidden = false;
		input.setAttribute('aria-expanded', 'true');
		position();
		highlight(-1);
	}

	input.addEventListener('focus', () => open());
	input.addEventListener('click', () => {
		if (menu.hidden) {
			open();
		}
	});
	input.addEventListener('input', event => {
		if (!(event as InputEvent).isComposing) {
			open(true);
		}
	});
	input.addEventListener('compositionend', () => open(true));
	input.addEventListener('blur', close);
	input.addEventListener('keydown', event => {
		if (event.isComposing || event.keyCode === 229) {
			return;
		}
		if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && models.length) {
			event.preventDefault();
			if (menu.hidden) {
				open();
			}
			if (visible.length) {
				const delta = event.key === 'ArrowDown' ? 1 : -1;
				highlight(active < 0 ? (delta > 0 ? 0 : visible.length - 1) : (active + delta + visible.length) % visible.length);
			}
		} else if (event.key === 'Enter' && !menu.hidden) {
			event.preventDefault();
			if (visible[active]) {
				choose(visible[active]);
			} else {
				close();
			}
		} else if (event.key === 'Escape' && !menu.hidden) {
			event.preventDefault();
			event.stopPropagation();
			close();
		} else if (event.key === 'Tab') {
			close();
		}
	});
	window.addEventListener('resize', position);
	window.addEventListener('scroll', position, { passive: true });
	return {
		close,
		setModels(ids: string[], reveal = false) {
			models = [...new Set(ids)];
			if (reveal && models.length) {
				input.focus();
				open();
			} else if (!menu.hidden && models.length) {
				open(true);
			} else {
				close();
				menu.replaceChildren();
			}
		},
	};
}
