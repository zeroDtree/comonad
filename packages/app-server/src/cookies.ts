// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { formatUrlHost } from './authority';

/**
 * Authority-bound session cookies.
 *
 * Browsers send one host's cookies to every port, so the cookie name carries a tag of
 * the authority it was issued for. A new login expires the sibling cookies the browser
 * still presents for other authorities on the same host instead of letting them pile up.
 */

export interface CookieAuthority {
	readonly scheme: 'http' | 'https';
	readonly host: string;
	readonly port: number;
}

export interface CookieClaims {
	readonly peerId: string;
	readonly audience: string;
	readonly issuedAt: number;
	readonly expiresAt: number;
}

const PREFIX = 'comonad-web-';
const COOKIE_NAME = /^comonad-web-[0-9a-f]{8}$/;
const SIBLING_LIMIT = 16;

export function authorityAudience(authority: CookieAuthority): string {
	return authority.scheme + '://' + formatUrlHost(authority.host) + ':' + authority.port;
}

/** A short public tag for one authority. It names the cookie and never carries a secret. */
export function cookieTag(authority: CookieAuthority): string {
	return createHash('sha256').update(authorityAudience(authority)).digest('hex').slice(0, 8);
}

export function cookieName(authority: CookieAuthority): string {
	return PREFIX + cookieTag(authority);
}

export function parseCookies(header: string | undefined): Map<string, string> {
	const cookies = new Map<string, string>();
	if (!header) {
		return cookies;
	}
	for (const part of header.split(';')) {
		const index = part.indexOf('=');
		if (index <= 0) {
			continue;
		}
		const name = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (name && !cookies.has(name)) {
			cookies.set(name, value);
		}
	}
	return cookies;
}

function expiry(authority: CookieAuthority, name: string): string {
	return name + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict'
		+ (authority.scheme === 'https' ? '; Secure' : '');
}

export interface IssuedCookie {
	readonly name: string;
	readonly value: string;
	/** The Set-Cookie value for the session itself. */
	readonly header: string;
}

export class CookieCodec {
	readonly maxAgeSeconds: number;

	constructor(private readonly secret: Buffer, options: { maxAgeDays?: number } = {}) {
		if (secret.length < 32) {
			throw new Error('The cookie secret must be at least 32 bytes.');
		}
		const days = options.maxAgeDays ?? 7;
		if (!(days > 0) || !Number.isFinite(days)) {
			throw new Error('The cookie lifetime must be a positive number of days.');
		}
		this.maxAgeSeconds = Math.max(1, Math.floor(days * 86400));
	}

	private signature(data: string): string {
		return createHmac('sha256', this.secret).update(data).digest('base64url');
	}

	issue(authority: CookieAuthority, peerId: string, now = Date.now()): IssuedCookie {
		const payload = Buffer.from(JSON.stringify({
			v: 1,
			peerId,
			audience: authorityAudience(authority),
			issuedAt: now,
			expiresAt: now + this.maxAgeSeconds * 1000,
		}), 'utf8').toString('base64url');
		const signed = 'v1.' + payload;
		const value = signed + '.' + this.signature(signed);
		const name = cookieName(authority);
		const header = name + '=' + value + '; Path=/; Max-Age=' + this.maxAgeSeconds
			+ '; HttpOnly; SameSite=Strict' + (authority.scheme === 'https' ? '; Secure' : '');
		return { name, value, header };
	}

	verify(authority: CookieAuthority, cookieHeader: string | undefined, now = Date.now()): CookieClaims | undefined {
		const value = parseCookies(cookieHeader).get(cookieName(authority));
		if (!value) {
			return undefined;
		}
		const parts = value.split('.');
		if (parts.length !== 3 || parts[0] !== 'v1') {
			return undefined;
		}
		const expected = Buffer.from(this.signature(parts[0] + '.' + parts[1]), 'utf8');
		const actual = Buffer.from(parts[2], 'utf8');
		if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
			return undefined;
		}
		let claims: Record<string, unknown>;
		try {
			claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
		} catch {
			return undefined;
		}
		if (claims.v !== 1 || claims.audience !== authorityAudience(authority)
			|| typeof claims.peerId !== 'string' || typeof claims.expiresAt !== 'number'
			|| typeof claims.issuedAt !== 'number' || claims.expiresAt <= now) {
			return undefined;
		}
		return {
			peerId: claims.peerId,
			audience: claims.audience as string,
			issuedAt: claims.issuedAt,
			expiresAt: claims.expiresAt,
		};
	}

	/** Expire the session cookie for this authority. */
	clear(authority: CookieAuthority): string {
		return expiry(authority, cookieName(authority));
	}

	/**
	 * Expire the sibling session cookies the browser presented for other authorities on
	 * this host. A browser cap of sixteen is plenty for the exchange itself.
	 */
	clearSiblings(authority: CookieAuthority, cookieHeader: string | undefined): string[] {
		const own = cookieName(authority);
		const names: string[] = [];
		for (const name of parseCookies(cookieHeader).keys()) {
			if (name !== own && COOKIE_NAME.test(name)) {
				names.push(name);
			}
		}
		return names.slice(0, SIBLING_LIMIT).map(name => expiry(authority, name));
	}
}
