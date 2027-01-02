// SPDX-License-Identifier: AGPL-3.0-only
import type { Host } from '../contracts/host';

/**
 * The credential seam. A reference names one stored secret; the value crosses only the resolve
 * boundary to the consumer that needs it (the model adapter). Configuration surfaces use the
 * description, which never carries the secret itself. Callers re-resolve per operation rather
 * than caching the value across operations, so a rotated credential reaches the next request.
 */

const REFERENCE = /^[A-Za-z0-9._:/@-]{1,256}$/;

export type CredentialRef = string & { readonly __credentialRef: unique symbol };

/** Validate and brand one stored-secret id. */
export function credentialRef(id: string): CredentialRef {
	if (!REFERENCE.test(id)) {
		throw new Error('Invalid credential reference.');
	}
	return id as CredentialRef;
}

/** A fixed-width preview: at most the last four characters of a long secret, never more. */
export function maskCredential(value: string): string {
	if (!value) {
		return '';
	}
	return value.length <= 4 ? '••••' : '••••' + value.slice(-4);
}

export interface CredentialDescription {
	readonly configured: boolean;
	readonly writable: boolean;
	/** A masked preview; absent when nothing is stored. */
	readonly masked?: string;
}

export function describeCredentialValue(value: string | undefined): CredentialDescription {
	if (!value) {
		return { configured: false, writable: true };
	}
	return { configured: true, writable: true, masked: maskCredential(value) };
}

/** Resolve the value for one operation. An empty stored value is absent everywhere. */
export async function resolveCredential(
	host: Pick<Host, 'secret'>,
	ref: CredentialRef,
): Promise<string | undefined> {
	const value = await host.secret(ref);
	return value ? value : undefined;
}

/** What a configuration surface may show: configured state and a masked preview, never the value. */
export async function describeCredential(
	host: Pick<Host, 'secret'>,
	ref: CredentialRef,
): Promise<CredentialDescription> {
	return describeCredentialValue(await host.secret(ref));
}
