// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { extname, resolve as resolvePath, sep } from 'node:path';
import {
	createWebFence,
	formatUrlHost,
	normalizeBindHost,
	type FenceHeaders,
} from './authority';
import { CookieCodec, type CookieAuthority } from './cookies';
import { EventHub, type EventRecord } from './events';
import { renderBootPage, type PageContext } from './page';
import { PeerStore, type Interaction, type PeerScope } from './peers';
import { RpcError, RpcRouter } from './rpc';
import { upgradeWebSocket, type WebSocketChannel } from './ws';

export interface AuditEntry {
	readonly event: 'refused' | 'unauthorized' | 'forbidden' | 'exchange' | 'ws-open' | 'ws-refused' | 'internal';
	readonly reason?: string;
	readonly peer?: string;
	readonly path?: string;
}

export type AuditSink = (entry: AuditEntry) => void;

export interface AppServerIdentity {
	readonly version: string;
	readonly workspace: string;
	readonly trusted: boolean;
	readonly sandbox: string;
	readonly capabilities: readonly string[];
	readonly model: boolean;
}

export interface AppServerOptions {
	/** A loopback address literal. Defaults to 127.0.0.1; wildcard and unspecified addresses throw. */
	host?: string;
	/** 0 requests an OS-assigned port. */
	port?: number;
	cookieSecret: Buffer;
	cookieMaxAgeDays?: number;
	trustedHosts?: readonly string[];
	tls?: { cert: string | Buffer; key: string | Buffer };
	identity: () => AppServerIdentity;
	register?: (rpc: RpcRouter) => void;
	maximumEvents?: number;
	/** Request body cap for one RPC call. */
	maxRequestBytes?: number;
	/** Simultaneous event sockets per peer. */
	maxConnectionsPerPeer?: number;
	audit?: AuditSink;
	page?: (context: PageContext) => string;
	/**
	 * A built browser client (`apps/web/dist`). When set, `/` serves its `index.html` behind the
	 * cookie, other files inside the directory are served as anonymous assets (still fenced), and
	 * extension-less GET paths fall back to the document so client routes survive a reload.
	 */
	staticRoot?: string;
	/** Interaction authority assigned to peers created via launch-token exchange. Defaults to `'none'`. */
	defaultPeerInteractions?: Interaction;
	/**
	 * Optional private header credential for embedded desktop shells (e.g. Electron). When present
	 * and matching, requests authenticate without cookies or a URL token exchange.
	 */
	directAuth?: {
		readonly headerName: string;
		readonly token: string;
		readonly interactions: Interaction;
	};
	/**
	 * Optional handler for authenticated non-RPC routes under `/files/` (e.g. streaming binary
	 * previews like PDFs and images). Return `true` if handled.
	 */
	rawHandler?: (
		request: IncomingMessage,
		response: ServerResponse,
		pathname: string,
		peer: PeerScope,
	) => boolean | Promise<boolean>;
}

export interface AppServer {
	readonly host: string;
	readonly port: number;
	/** `scheme://host:port/` — the origin a browser opens. */
	readonly origin: string;
	readonly url: string;
	readonly token: string;
	readonly events: EventHub;
	readonly peers: PeerStore;
	readonly rpc: RpcRouter;
	/** `ws://host:port` or `wss://host:port`. */
	readonly wsOrigin: string;
	close(): Promise<void>;
}

const STATUS_TEXT: Record<number, string> = {
	400: 'Bad Request',
	401: 'Unauthorized',
	403: 'Forbidden',
	404: 'Not Found',
	405: 'Method Not Allowed',
	413: 'Payload Too Large',
	415: 'Unsupported Media Type',
	426: 'Upgrade Required',
	429: 'Too Many Requests',
};

function first(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function fenceHeaders(request: IncomingMessage): FenceHeaders {
	return {
		host: first(request.headers.host),
		origin: first(request.headers.origin),
		'sec-fetch-site': first(request.headers['sec-fetch-site']),
	};
}

function sameToken(supplied: string, expected: string): boolean {
	const left = Buffer.from(supplied, 'utf8');
	const right = Buffer.from(expected, 'utf8');
	return left.length === right.length && timingSafeEqual(left, right);
}

function rejectUpgrade(socket: { write(chunk: string): unknown; destroy(): void }, status: number, message: string): void {
	const body = message + '\n';
	try {
		socket.write(
			'HTTP/1.1 ' + status + ' ' + (STATUS_TEXT[status] ?? 'Error') + '\r\n'
			+ 'Connection: close\r\n'
			+ 'Content-Type: text/plain; charset=utf-8\r\n'
			+ 'Cache-Control: no-store\r\n'
			+ 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n'
			+ body,
		);
	} catch {
		// The peer may have gone already; destroying below is enough.
	}
	socket.destroy();
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
	const chunks: Buffer[] = [];
	let total = 0;
	let tooLarge = false;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		total += buffer.length;
		if (total > limit) {
			tooLarge = true;
			chunks.length = 0;
			continue;
		}
		if (!tooLarge) {
			chunks.push(buffer);
		}
	}
	return tooLarge ? undefined : Buffer.concat(chunks);
}

export async function startAppServer(options: AppServerOptions): Promise<AppServer> {
	if (!Buffer.isBuffer(options.cookieSecret) || options.cookieSecret.length < 32) {
		throw new Error('A cookie secret of at least 32 bytes is required.');
	}
	const bindHost = normalizeBindHost(options.host ?? '127.0.0.1');
	const scheme: 'http' | 'https' = options.tls ? 'https' : 'http';
	const port = options.port ?? 0;
	if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
		throw new Error('The web listener port must be an integer between 0 and 65535.');
	}
	const fence = createWebFence({ bindHost, trustedHosts: options.trustedHosts });
	const cookies = new CookieCodec(options.cookieSecret, { maxAgeDays: options.cookieMaxAgeDays });
	const peers = new PeerStore();
	const events = new EventHub({ capacity: options.maximumEvents });
	const rpc = new RpcRouter();
	options.register?.(rpc);
	const audit: AuditSink = options.audit ?? (() => {});
	const renderPage = options.page ?? renderBootPage;
	const staticRoot = options.staticRoot === undefined ? undefined : realpathSync(options.staticRoot);
	if (staticRoot !== undefined && !statSync(staticRoot).isDirectory()) {
		throw new Error('The static root must be a directory.');
	}
	const token = randomBytes(32).toString('base64url');
	const maxRequestBytes = Math.max(1, options.maxRequestBytes ?? 512 * 1024);
	const maxConnectionsPerPeer = Math.max(1, options.maxConnectionsPerPeer ?? 8);
	const defaultPeerInteractions: Interaction = options.defaultPeerInteractions ?? 'none';
	const directAuth = options.directAuth
		? {
			headerName: options.directAuth.headerName.toLowerCase(),
			token: options.directAuth.token,
			peer: peers.issue(options.directAuth.interactions),
		}
		: undefined;
	const connections = new Map<string, number>();
	const channels = new Set<WebSocketChannel>();
	let origin = '';
	let wsOrigin = '';

	// No CORS headers exist anywhere in these responses: only same-origin pages talk to the Host.
	function respond(
		response: ServerResponse,
		status: number,
		body: string | Buffer,
		headers: Record<string, string | string[]> = {},
	): void {
		response.writeHead(status, {
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			...headers,
		});
		response.end(body);
	}

	function text(response: ServerResponse, status: number, message: string, headers: Record<string, string | string[]> = {}): void {
		respond(response, status, message + '\n', { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
	}

	function jsonError(response: ServerResponse, status: number, code: string, message: string): void {
		respond(response, status, JSON.stringify({ error: { code, message } }), {
			'Content-Type': 'application/json; charset=utf-8',
		});
	}

	function peerOf(request: IncomingMessage, authority: CookieAuthority): PeerScope | undefined {
		if (directAuth) {
			const header = first(request.headers[directAuth.headerName]);
			if (header && sameToken(header, directAuth.token)) {
				return directAuth.peer;
			}
		}
		const claims = cookies.verify(authority, first(request.headers.cookie));
		return claims ? peers.get(claims.peerId) : undefined;
	}

	function authorityOf(host: string, port: number): CookieAuthority {
		return { scheme, host, port };
	}

	const CONTENT_TYPES: Record<string, string> = {
		'.html': 'text/html; charset=utf-8',
		'.js': 'text/javascript; charset=utf-8',
		'.mjs': 'text/javascript; charset=utf-8',
		'.css': 'text/css; charset=utf-8',
		'.json': 'application/json; charset=utf-8',
		'.txt': 'text/plain; charset=utf-8',
		'.svg': 'image/svg+xml',
		'.png': 'image/png',
		'.jpg': 'image/jpeg',
		'.jpeg': 'image/jpeg',
		'.gif': 'image/gif',
		'.ico': 'image/x-icon',
		'.woff': 'font/woff',
		'.woff2': 'font/woff2',
		'.ttf': 'font/ttf',
		'.wasm': 'application/wasm',
	};

	/** Resolve one decoded relative path inside the static root; undefined when it escapes or is no file. */
	function staticFile(relative: string): string | undefined {
		if (!staticRoot || !relative || relative.startsWith('/') || relative.includes('\0')) {
			return undefined;
		}
		if (relative.split(/[\\/]/).some(part => part === '..' || part === '.' || part === '')) {
			return undefined;
		}
		const resolved = resolvePath(staticRoot, relative);
		if (resolved !== staticRoot && !resolved.startsWith(staticRoot + sep)) {
			return undefined;
		}
		try {
			const real = realpathSync(resolved);
			if (real !== staticRoot && !real.startsWith(staticRoot + sep)) {
				return undefined;
			}
			return statSync(real).isFile() ? real : undefined;
		} catch {
			return undefined;
		}
	}

	function serveStaticFile(response: ServerResponse, file: string, head: boolean): void {
		const body = readFileSync(file);
		response.writeHead(200, {
			'Content-Type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Content-Length': body.length,
		});
		response.end(head ? undefined : body);
	}

	function serveStaticDocument(response: ServerResponse, head: boolean): void {
		const file = staticFile('index.html');
		if (!file) {
			text(response, 404, 'Missing index.html.');
			return;
		}
		const csp = [
			"default-src 'none'",
			"script-src 'self'",
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' data: blob:",
			"font-src 'self' data:",
			"connect-src 'self' " + wsOrigin,
			"frame-src 'self' blob:",
			"object-src 'none'",
			"frame-ancestors 'none'",
			"base-uri 'none'",
			"form-action 'none'",
		].join('; ');
		const body = readFileSync(file);
		response.writeHead(200, {
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': csp,
			'Referrer-Policy': 'no-referrer',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Content-Length': body.length,
		});
		response.end(head ? undefined : body);
	}

	function serveIndex(response: ServerResponse, peer: PeerScope, authority: CookieAuthority): void {
		void peer;
		void authority;
		// A supplied document renderer wins over the static index: the chat document needs a fresh
		// nonce for its script tags, which a file on disk cannot carry.
		if (staticRoot !== undefined && options.page === undefined) {
			serveStaticDocument(response, false);
			return;
		}
		const nonce = randomBytes(16).toString('base64');
		const html = renderPage({ nonce, origin, wsOrigin });
		const csp = [
			"default-src 'none'",
			"script-src 'nonce-" + nonce + "'",
			// The chat guests set style attributes (as they do inside an editor webview), so inline
			// styles are allowed here; styles cannot execute script.
			"style-src 'self' 'unsafe-inline'",
			"font-src 'self'",
			"connect-src 'self' " + wsOrigin,
			"img-src 'self' data: blob:",
			"frame-ancestors 'none'",
			"base-uri 'none'",
			"form-action 'none'",
		].join('; ');
		void authority;
		respond(response, 200, html, {
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': csp,
			'Referrer-Policy': 'no-referrer',
		});
	}

	async function handleApi(
		request: IncomingMessage,
		response: ServerResponse,
		pathname: string,
		peer: PeerScope | undefined,
	): Promise<void> {
		if (peer === undefined) {
			audit({ event: 'unauthorized', reason: 'cookie', path: pathname });
			jsonError(response, 401, 'unauthorized', 'Unauthorized.');
			return;
		}
		if (request.method !== 'POST') {
			audit({ event: 'forbidden', reason: 'method', peer: peer.id, path: pathname });
			respond(response, 405, JSON.stringify({ error: { code: 'method_not_allowed', message: 'Use POST.' } }), {
				'Content-Type': 'application/json; charset=utf-8',
				Allow: 'POST',
			});
			return;
		}
		const match = /^\/api\/([a-z][a-zA-Z0-9]*)\/([a-zA-Z0-9]+)$/.exec(pathname);
		const route = match ? rpc.find(match[1], match[2]) : undefined;
		if (!route) {
			jsonError(response, 404, 'method_not_found', 'Unknown method.');
			return;
		}
		if (route.interactions !== undefined && peer.interactions !== route.interactions) {
			audit({ event: 'forbidden', reason: 'interactions', peer: peer.id, path: pathname });
			jsonError(response, 403, 'forbidden', 'This client cannot perform that action.');
			return;
		}
		const type = (first(request.headers['content-type']) ?? '').split(';')[0].trim().toLowerCase();
		if (type !== 'application/json') {
			jsonError(response, 415, 'invalid_request', 'Expected application/json.');
			return;
		}
		let body: Buffer | undefined;
		try {
			body = await readBody(request, maxRequestBytes);
		} catch {
			text(response, 400, 'Bad request.');
			return;
		}
		if (body === undefined) {
			jsonError(response, 413, 'payload_too_large', 'Request body is too large.');
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString('utf8'));
		} catch {
			jsonError(response, 400, 'invalid_request', 'Invalid JSON.');
			return;
		}
		const envelope = parsed as { args?: unknown } | null;
		if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
			jsonError(response, 400, 'invalid_request', 'Expected an object body.');
			return;
		}
		const args = envelope.args ?? {};
		if (args === null || typeof args !== 'object' || Array.isArray(args)) {
			jsonError(response, 400, 'invalid_request', 'Expected an object for args.');
			return;
		}
		try {
			const result = await route.handler(args as Record<string, unknown>, { peer });
			respond(response, 200, JSON.stringify({ result: result ?? null }), {
				'Content-Type': 'application/json; charset=utf-8',
			});
		} catch (error) {
			if (error instanceof RpcError) {
				jsonError(response, error.status, error.code, error.message);
				return;
			}
			audit({ event: 'internal', peer: peer.id, path: pathname });
			jsonError(response, 500, 'internal', 'Internal error.');
		}
	}

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const gate = fence.check(fenceHeaders(request), scheme);
		const pathname = (request.url ?? '/').split('?')[0];
		if (!gate.ok) {
			audit({ event: 'refused', reason: gate.reason, path: pathname });
			text(response, 403, 'Forbidden.');
			return;
		}
		const authority = authorityOf(gate.host, gate.port);
		const peer = peerOf(request, authority);
		if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
			const url = new URL(request.url ?? '/', scheme + '://' + formatUrlHost(gate.host) + ':' + gate.port);
			const supplied = url.searchParams.get('token');
			if (supplied !== null) {
				if (!sameToken(supplied, token)) {
					audit({ event: 'unauthorized', reason: 'token', path: '/' });
					text(response, 401, 'Invalid launch token.');
					return;
				}
				const issued = peers.issue(defaultPeerInteractions);
				const cookie = cookies.issue(authority, issued.id);
				// Cookies ignore ports: expire the sibling authorities' cookies the browser still sends.
				const cleared = cookies.clearSiblings(authority, first(request.headers.cookie));
				audit({ event: 'exchange', peer: issued.id, path: '/' });
				response.writeHead(303, {
					Location: './',
					'Cache-Control': 'no-store',
					'X-Content-Type-Options': 'nosniff',
					'Set-Cookie': [cookie.header, ...cleared],
				});
				response.end();
				return;
			}
			if (!peer) {
				audit({ event: 'unauthorized', reason: 'cookie', path: '/' });
				text(response, 401, 'Open the URL printed by comonad web to sign in.');
				return;
			}
			serveIndex(response, peer, authority);
			return;
		}
		if (
			pathname.startsWith('/files/')
			|| pathname === '/guests/chat'
			|| pathname === '/guests/settings'
			|| pathname === '/guests/review'
			|| pathname === '/guests/file-review'
		) {
			if (!peer) {
				audit({ event: 'unauthorized', reason: 'cookie', path: pathname });
				text(response, 401, 'Unauthorized.');
				return;
			}
			if (options.rawHandler && await options.rawHandler(request, response, pathname, peer)) {
				return;
			}
			text(response, 404, 'Not found.');
			return;
		}
		if (pathname.startsWith('/api/')) {
			if (pathname === '/api/events' && request.method === 'GET') {
				text(response, 426, 'Upgrade Required.', { Upgrade: 'websocket', Connection: 'Upgrade' });
				return;
			}
			await handleApi(request, response, pathname, peer);
			return;
		}
		if (staticRoot !== undefined && (request.method === 'GET' || request.method === 'HEAD')) {
			// Browsers ask for a favicon on every document; answering 204 keeps the console quiet.
			if (pathname === '/favicon.ico') {
				response.writeHead(204, { 'Cache-Control': 'no-store' });
				response.end();
				return;
			}
			let decoded: string;
			try {
				decoded = decodeURIComponent(pathname);
			} catch {
				text(response, 400, 'Bad request.');
				return;
			}
			if (decoded.includes('\0') || decoded.split(/[\\/]/).includes('..')) {
				audit({ event: 'forbidden', reason: 'path', path: pathname });
				text(response, 403, 'Forbidden.');
				return;
			}
			const relative = decoded.replace(/^\/+/, '');
			const extension = extname(relative).toLowerCase();
			if (relative === '' || relative === 'index.html') {
				if (!peer) {
					audit({ event: 'unauthorized', reason: 'cookie', path: pathname });
					text(response, 401, 'Open the URL printed by comonad web to sign in.');
					return;
				}
				serveStaticDocument(response, request.method === 'HEAD');
				return;
			}
			const file = staticFile(relative);
			// A map file is build residue, not an asset: never served.
			if (file !== undefined && extension !== '.map') {
				serveStaticFile(response, file, request.method === 'HEAD');
				return;
			}
			if (extension === '') {
				// Client-side routes fall back to the document, which still needs the cookie.
				if (!peer) {
					audit({ event: 'unauthorized', reason: 'cookie', path: pathname });
					text(response, 401, 'Open the URL printed by comonad web to sign in.');
					return;
				}
				serveStaticDocument(response, request.method === 'HEAD');
				return;
			}
			text(response, 404, 'Not found.');
			return;
		}
		if (request.method === 'OPTIONS') {
			// No CORS surface exists; same-origin callers never use preflight for JSON posts.
			text(response, 405, 'Method not allowed.');
			return;
		}
		audit({ event: 'forbidden', reason: 'path', path: pathname });
		text(response, 404, 'Not found.');
	}

	const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
		void handle(request, response).catch(() => {
			if (!response.headersSent) {
				text(response, 500, 'Internal error.');
			} else {
				response.destroy();
			}
		});
	};
	const listener: HttpServer = options.tls
		? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, onRequest) as unknown as HttpServer
		: createHttpServer(onRequest);

	listener.on('upgrade', (request, socket, head) => {
		const gate = fence.check(fenceHeaders(request), scheme);
		const pathname = (request.url ?? '/').split('?')[0];
		if (!gate.ok) {
			audit({ event: 'ws-refused', reason: gate.reason, path: pathname });
			rejectUpgrade(socket, 403, 'Forbidden.');
			return;
		}
		if (pathname !== '/api/events') {
			rejectUpgrade(socket, 404, 'Not found.');
			return;
		}
		const authority = authorityOf(gate.host, gate.port);
		const peer = peerOf(request, authority);
		if (!peer) {
			audit({ event: 'ws-refused', reason: 'cookie', path: pathname });
			rejectUpgrade(socket, 401, 'Unauthorized.');
			return;
		}
		const count = connections.get(peer.id) ?? 0;
		if (count >= maxConnectionsPerPeer) {
			audit({ event: 'ws-refused', reason: 'limit', peer: peer.id, path: pathname });
			rejectUpgrade(socket, 429, 'Too many connections.');
			return;
		}
		let channel: WebSocketChannel | undefined;
		let registered = false;
		let unsubscribe = (): void => {};
		const release = (): void => {
			unsubscribe();
			if (!registered) {
				return;
			}
			registered = false;
			if (channel) {
				channels.delete(channel);
			}
			const next = (connections.get(peer.id) ?? 1) - 1;
			if (next <= 0) {
				connections.delete(peer.id);
			} else {
				connections.set(peer.id, next);
			}
		};
		channel = upgradeWebSocket(request, socket, head, {
			message: (text) => {
				let message: unknown;
				try {
					message = JSON.parse(text);
				} catch {
					return;
				}
				const record = message as { type?: unknown } | null;
				if (record && typeof record === 'object' && record.type === 'ping' && channel) {
					channel.send(JSON.stringify({ type: 'pong', seq: events.seq }));
				}
				// State changes go through POST RPC; unknown uplink messages are ignored.
			},
			close: release,
		}, { maxMessageBytes: 64 * 1024, maxBufferedBytes: 1024 * 1024 });
		if (!channel) {
			rejectUpgrade(socket, 400, 'Bad WebSocket request.');
			return;
		}
		if (channel.closed) {
			return;
		}
		registered = true;
		connections.set(peer.id, count + 1);
		channels.add(channel);
		audit({ event: 'ws-open', peer: peer.id, path: pathname });

		const url = new URL(request.url ?? '/', origin);
		const sinceParam = url.searchParams.get('since');
		const cursor = sinceParam === null ? undefined : Number(sinceParam);
		const replay = cursor === undefined ? undefined : events.since(cursor);
		const ready = {
			type: 'ready',
			protocol: 1,
			seq: replay === undefined || cursor === undefined ? events.seq : cursor,
			client: peer.id,
			host: options.identity(),
		};
		if (!channel.send(JSON.stringify(ready))) {
			channel.close(1013, 'Slow client');
			return;
		}
		if (cursor !== undefined && replay === undefined) {
			channel.send(JSON.stringify({ type: 'resync', seq: events.seq }));
		}
		for (const item of replay ?? []) {
			if (!channel.send(JSON.stringify(item))) {
				channel.close(1013, 'Slow client');
				return;
			}
		}
		unsubscribe = events.subscribe((item: EventRecord) => {
			const kept = channel?.send(JSON.stringify(item)) ?? false;
			if (!kept && channel && !channel.closed) {
				channel.close(1013, 'Slow client');
			}
			return kept;
		});
	});

	await new Promise<void>((resolve, reject) => {
		const fail = (error: Error): void => reject(error);
		listener.once('error', fail);
		listener.listen(port, bindHost, () => {
			listener.off('error', fail);
			resolve();
		});
	});

	const info = listener.address() as AddressInfo;
	const listeningPort = info.port;
	const hostForUrl = formatUrlHost(bindHost);
	origin = scheme + '://' + hostForUrl + ':' + listeningPort;
	wsOrigin = (scheme === 'https' ? 'wss' : 'ws') + '://' + hostForUrl + ':' + listeningPort;

	return {
		host: bindHost,
		port: listeningPort,
		origin,
		url: origin + '/',
		wsOrigin,
		token,
		events,
		peers,
		rpc,
		async close(): Promise<void> {
			for (const channel of [...channels]) {
				channel.close(1001, 'Server shutting down');
			}
			channels.clear();
			await new Promise<void>((resolve) => {
				listener.close(() => resolve());
				listener.closeAllConnections?.();
			});
		},
	};
}
