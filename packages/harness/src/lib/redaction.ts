// SPDX-License-Identifier: AGPL-3.0-only
import { SecretRedactor } from '@comonad/model-host';

export { SecretRedactor };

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
