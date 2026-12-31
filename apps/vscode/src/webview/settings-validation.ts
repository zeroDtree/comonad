// SPDX-License-Identifier: AGPL-3.0-only
/** Form errors name the field, never the value of a header or a credential. */
export class FieldError extends Error {
	constructor(readonly field: string, message: string) {
		super(message);
	}
}

export function clearFieldError(field: HTMLElement): void {
	const note = field.getAttribute('aria-errormessage');
	if (note !== field.id + '-validation') {
		return;
	}
	field.removeAttribute('aria-errormessage');
	field.removeAttribute('aria-invalid');
	document.getElementById(note)?.remove();
}

export function clearFormErrors(root: HTMLElement): void {
	for (const field of root.querySelectorAll<HTMLElement>('[aria-invalid="true"]')) {
		clearFieldError(field);
	}
}

/** Reveal the actual control before focusing it. Closed advanced options otherwise
 * ignore focus and the screen reader stays on the Save button. */
export function showFieldError(error: FieldError, focus = true): void {
	const field = document.getElementById(error.field);
	if (!field) {
		return;
	}
	clearFieldError(field);
	const message = document.createElement('p');
	message.id = field.id + '-validation';
	message.className = 'field-validation';
	message.textContent = error.message;
	(field.closest('.field') ?? field.parentElement)?.append(message);
	field.setAttribute('aria-invalid', 'true');
	field.setAttribute('aria-errormessage', message.id);
	if (focus) {
		for (let node = field.parentElement; node; node = node.parentElement) {
			if (node instanceof HTMLDetailsElement) {
				node.open = true;
			}
		}
		field.focus({ preventScroll: true });
		field.scrollIntoView({ block: 'center', inline: 'nearest' });
	}
}

export function readJson(id: string, text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Some engines put an excerpt of the original data into the SyntaxError.
		throw new FieldError(id, 'Invalid JSON. Check quotes, commas and brackets.');
	}
}
