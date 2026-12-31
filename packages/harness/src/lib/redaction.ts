// SPDX-License-Identifier: AGPL-3.0-only
const MASK = '[redacted]';

/**
 * One registry per host. Register secrets at lookup time, before a provider, hook or transport
 * can log them. Keep tokens split across stream events inside the same matcher.
 */
export class SecretRedactor {
	readonly #byFirst = new Map<string, string[]>();

	add(secret?: string): void {
		if (typeof secret !== 'string' || !secret) {
			return;
		}
		// An HTTP error can contain a quoted JSON value or a credential in a query parameter.
		const forms = new Set([secret, JSON.stringify(secret).slice(1, -1)]);
		try {
			forms.add(encodeURIComponent(secret));
		} catch {
			// Lone surrogates have no URL encoding. Keep the raw and JSON forms.
		}
		for (const value of forms) {
			const first = value[0]!;
			const candidates = this.#byFirst.get(first) ?? [];
			if (!candidates.includes(value)) {
				candidates.push(value);
				candidates.sort((a, b) => b.length - a.length);
				this.#byFirst.set(first, candidates);
			}
		}
	}

	text(value: string): string {
		return this.scan(value, true).text;
	}

	/** Mask keys and string values before encoding, so quotes and line breaks cannot corrupt JSONL. */
	json(value: unknown): string {
		return JSON.stringify(value, (_key, item) => {
			if (typeof item === 'string') {
				return this.text(item);
			}
			if (item && typeof item === 'object' && !Array.isArray(item)) {
				let masked: Record<string, unknown> | undefined;
				for (const key of Object.keys(item)) {
					const name = this.text(key);
					if (key !== name) {
						masked ??= { ...item as Record<string, unknown> };
						masked[name] = item[key];
						delete masked[key];
					}
				}
				return masked ?? item;
			}
			return item;
		}) ?? 'null';
	}

	/** A stream is local to one output channel. Flush end() before its terminal event. */
	stream(): { write(chunk: string): string; end(): string } {
		let pending = '';
		return {
			write: (chunk) => {
				const result = this.scan(pending + chunk, false);
				pending = result.pending;
				return result.text;
			},
			end: () => {
				const text = this.text(pending);
				pending = '';
				return text;
			},
		};
	}

	private scan(value: string, final: boolean): { text: string; pending: string } {
		if (!this.#byFirst.size) {
			return { text: value, pending: '' };
		}
		let text = '';
		let start = 0;
		for (let i = 0; i < value.length; i++) {
			const candidates = this.#byFirst.get(value[i]!);
			if (!candidates) {
				continue;
			}
			for (const secret of candidates) {
				if (value.startsWith(secret, i)) {
					text += value.slice(start, i) + MASK;
					start = i + secret.length;
					i = start - 1;
					break;
				}
				// A longer credential may share a prefix with a shorter one. Delay matching
				// the shorter value until there are enough characters to disambiguate.
				if (!final && i + secret.length > value.length && secret.startsWith(value.slice(i))) {
					return { text: text + value.slice(start, i), pending: value.slice(i) };
				}
			}
		}
		return { text: text + value.slice(start), pending: '' };
	}
}

/** Register literal credentials supplied to the selected subprocess or HTTP service. */
export function registerCredentials(redactor: SecretRedactor, fields?: Readonly<Record<string, string>>): void {
	for (const [name, value] of Object.entries(fields ?? {})) {
		if (typeof value !== 'string' || !/(?:^|[-_])(?:authorization|auth|(?:api[-_]?)?key|secret|token|password|passwd|credentials?|cookie)$/i.test(name)) {
			continue;
		}
		redactor.add(value);
		const bare = /^(?:Basic|Bearer)\s+(.+)$/i.exec(value);
		if (bare) {
			redactor.add(bare[1]);
		}
	}
}
