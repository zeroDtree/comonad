// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from 'node:net';

/**
 * The browser fence. It decides whether a request may talk to this listener at all,
 * before any credential is read: a page on another origin (or a DNS-rebinding name)
 * must not reach the Host even when it guesses no secret.
 */

export interface ParsedHost {
	host: string;
	port?: number;
}

export type FenceReason = 'host-missing' | 'host' | 'origin' | 'cross-site';

export type FenceResult =
	| { ok: true; host: string; port: number }
	| { ok: false; reason: FenceReason };

export interface TrustedHost {
	readonly host: string;
	readonly port?: number;
}

/** The request headers the fence reads. Missing headers are absent properties. */
export interface FenceHeaders {
	host?: string;
	origin?: string;
	'sec-fetch-site'?: string;
}

export interface WebFence {
	readonly bindHost: string;
	readonly trusted: readonly TrustedHost[];
	check(headers: FenceHeaders, scheme: 'http' | 'https'): FenceResult;
}

const HOSTNAME = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

function parsePort(text: string): number | undefined {
	if (!/^\d{1,5}$/.test(text)) {
		return undefined;
	}
	const value = Number(text);
	return value > 0 && value <= 65535 ? value : undefined;
}

/** Lower-case the host and canonicalize an IPv6 literal through the WHATWG URL parser. */
export function normalizeHost(host: string): string | undefined {
	let text = host.trim().toLowerCase();
	if (text.startsWith('[') && text.endsWith(']')) {
		text = text.slice(1, -1);
	}
	if (!text || text.length > 512) {
		return undefined;
	}
	if (isIP(text) === 6) {
		const zone = text.indexOf('%');
		const literal = zone >= 0 ? text.slice(0, zone) : text;
		try {
			return new URL('http://[' + literal + ']:1').hostname.slice(1, -1);
		} catch {
			return undefined;
		}
	}
	if (isIP(text) === 4) {
		return text;
	}
	return HOSTNAME.test(text) ? text : undefined;
}

/** A Host header split into its canonical host and optional explicit port. */
export function parseHostHeader(value: string | undefined): ParsedHost | undefined {
	if (value === undefined) {
		return undefined;
	}
	const text = value.trim().toLowerCase();
	if (!text || text.length > 512 || /\s/.test(text)) {
		return undefined;
	}
	if (text.startsWith('[')) {
		const end = text.indexOf(']');
		if (end < 0) {
			return undefined;
		}
		const host = normalizeHost(text.slice(1, end));
		if (!host || isIP(host) !== 6) {
			return undefined;
		}
		const tail = text.slice(end + 1);
		if (!tail) {
			return { host };
		}
		if (!tail.startsWith(':')) {
			return undefined;
		}
		const port = parsePort(tail.slice(1));
		return port === undefined ? undefined : { host, port };
	}
	const colon = text.indexOf(':');
	if (colon >= 0) {
		if (text.indexOf(':', colon + 1) >= 0) {
			return undefined;
		}
		const host = normalizeHost(text.slice(0, colon));
		const port = parsePort(text.slice(colon + 1));
		return host && port !== undefined ? { host, port } : undefined;
	}
	const host = normalizeHost(text);
	return host ? { host } : undefined;
}

/**
 * Loopback literals only: 127/8, ::1, and an IPv4-mapped address inside 127/8.
 * A name such as `localhost` is deliberately not accepted; pass `--trusted-host` to allow one.
 */
export function isLoopbackLiteral(host: string): boolean {
	const text = normalizeHost(host);
	if (!text) {
		return false;
	}
	if (isIP(text) === 4) {
		return text.startsWith('127.');
	}
	if (text === '::1') {
		return true;
	}
	const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(text);
	return mapped !== null && parseInt(mapped[1], 16) >> 8 === 0x7f;
}

/** The address text a URL puts between the scheme and the port; IPv6 keeps its brackets. */
export function formatUrlHost(host: string): string {
	return host.includes(':') ? '[' + host + ']' : host;
}

/** The listener binds one loopback address literal. Wildcard and unspecified addresses are refused. */
export function normalizeBindHost(host: string): string {
	const normalized = normalizeHost(host);
	if (!normalized || !isLoopbackLiteral(normalized)) {
		throw new Error('The web listener must bind one loopback address literal (127.0.0.1 or ::1).');
	}
	return normalized;
}

function parseTrustedHost(entry: string): TrustedHost {
	const parsed = parseHostHeader(entry);
	if (!parsed) {
		throw new Error('Invalid trusted host: ' + JSON.stringify(entry));
	}
	return parsed.port === undefined ? { host: parsed.host } : { host: parsed.host, port: parsed.port };
}

function sameAuthority(origin: string, hostHeader: string): boolean {
	if (origin === 'null' || origin.length > 2048) {
		return false;
	}
	let parsed: URL;
	try {
		parsed = new URL(origin);
	} catch {
		return false;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' || parsed.origin === 'null') {
		return false;
	}
	try {
		// The Host header is read under the Origin's scheme, so a port-less origin
		// matches a port-less Host on the same default-Port authority.
		return new URL(parsed.protocol + '//' + hostHeader).origin === parsed.origin;
	} catch {
		return false;
	}
}

export function createWebFence(options: { bindHost: string; trustedHosts?: readonly string[] }): WebFence {
	const bindHost = normalizeBindHost(options.bindHost);
	const trusted = (options.trustedHosts ?? []).map(parseTrustedHost);
	const allowed = (host: string, port: number): boolean =>
		isLoopbackLiteral(host)
		|| host === bindHost
		|| trusted.some(item => item.host === host && (item.port === undefined || item.port === port));
	return {
		bindHost,
		trusted,
		check(headers, scheme) {
			const raw = headers.host;
			if (raw === undefined) {
				return { ok: false, reason: 'host-missing' };
			}
			const parsed = parseHostHeader(raw);
			if (!parsed) {
				return { ok: false, reason: 'host' };
			}
			const port = parsed.port ?? (scheme === 'https' ? 443 : 80);
			if (!allowed(parsed.host, port)) {
				return { ok: false, reason: 'host' };
			}
			const site = headers['sec-fetch-site'];
			if (typeof site === 'string' && site.trim().toLowerCase() === 'cross-site') {
				return { ok: false, reason: 'cross-site' };
			}
			const origin = headers.origin;
			if (origin !== undefined && !sameAuthority(origin, raw)) {
				return { ok: false, reason: 'origin' };
			}
			return { ok: true, host: parsed.host, port };
		},
	};
}
