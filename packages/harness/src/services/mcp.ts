// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { Service, type Context, type Fiber } from 'cordis';
import { sanitizedEnv } from '../lib/child-env';
import { registerCredentials, SecretRedactor } from '../lib/redaction';
import { killProcessTree } from '../lib/sandbox';
import type { Capability, ToolSpec } from '../lib/types';
import { describe } from '../lib/util';
import type { McpServerSettings } from './settings';

/**
 * Minimal MCP client (stdio + streamable HTTP) with no external dependency.
 * Each reload disposes the previous server tree and mounts a fresh one; tools are
 * registered through `ctx.tools`, so the normal policy gate applies and unloads cleanly.
 */

export interface McpToolInfo {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

export interface McpStatus {
	name: string;
	connected: boolean;
	tools: number;
	error?: string;
}

interface RpcMessage {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	result?: unknown;
	error?: { code: number; message: string };
}

interface Transport {
	send(message: Record<string, unknown>): void;
	handler: (message: RpcMessage) => void;
	onError?: (error: Error) => void;
	close(): void;
}

class StdioTransport implements Transport {
	handler: (message: RpcMessage) => void = () => {};
	onError?: (error: Error) => void;
	private buffer = '';
	private readonly child;

	constructor(command: string, args: string[], env: Record<string, string>, cwd: string) {
		this.child = spawn(command, args, {
			cwd,
			env: sanitizedEnv(env),
			stdio: ['pipe', 'pipe', 'pipe'],
			detached: process.platform !== 'win32',
			windowsHide: true,
		});
		this.child.stdout.setEncoding('utf8');
		this.child.stdout.on('data', (chunk: string) => {
			this.buffer += chunk;
			let start = 0;
			let index = this.buffer.indexOf('\n', start);
			while (index >= 0) {
				const line = this.buffer.slice(start, index).trim();
				start = index + 1;
				if (line) {
					try {
						this.handler(JSON.parse(line) as RpcMessage);
					} catch {
						// ignore malformed lines
					}
				}
				index = this.buffer.indexOf('\n', start);
			}
			if (start) {
				this.buffer = this.buffer.slice(start);
			}
			if (this.buffer.length > 8 * 1024 * 1024) {
				this.onError?.(new Error('MCP response exceeded the stdio frame limit'));
			}
		});
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', () => undefined);
		this.child.stdin.on('error', (error) => this.onError?.(error));
		this.child.on('error', (error) => this.onError?.(error));
		this.child.once('exit', () => this.onError?.(new Error('MCP child process exited')));
	}

	send(message: Record<string, unknown>): void {
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	close(): void {
		this.child.stdin.end();
		// A launcher such as npx can exit before its worker, leaving the stdio pipes open.
		killProcessTree(this.child);
	}
}

class HttpTransport implements Transport {
	handler: (message: RpcMessage) => void = () => {};
	private session: string | undefined;
	private readonly lifetime = new AbortController();

	constructor(private readonly url: string, private readonly headers: Record<string, string>, private readonly timeoutMs: number) {}

	send(message: Record<string, unknown>): void {
		void this.deliver(message);
	}

	private async deliver(message: Record<string, unknown>): Promise<void> {
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			...this.headers,
		};
		if (this.session) {
			headers['mcp-session-id'] = this.session;
		}
		try {
			const response = await fetch(this.url, {
				method: 'POST',
				redirect: 'error',
				headers,
				body: JSON.stringify(message),
				signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)]),
			});
			const session = response.headers.get('mcp-session-id');
			if (session) {
				this.session = session;
			}
			if (!response.ok) {
				return;
			}
			const type = response.headers.get('content-type') ?? '';
			const text = await response.text();
			if (!text.trim()) {
				return;
			}
			const messages = type.includes('text/event-stream') ? parseSse(text) : parseJsonMessages(text);
			for (const item of messages) {
				this.handler(item);
			}
		} catch {
			// network errors surface through request timeouts
		}
	}

	close(): void {
		this.lifetime.abort();
		this.session = undefined;
	}
}

function parseJsonMessages(text: string): RpcMessage[] {
	try {
		return [JSON.parse(text) as RpcMessage];
	} catch {
		return [];
	}
}

function parseSse(text: string): RpcMessage[] {
	const messages: RpcMessage[] = [];
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('data:')) {
			continue;
		}
		try {
			messages.push(JSON.parse(trimmed.slice(5).trim()) as RpcMessage);
		} catch {
			// ignore malformed events
		}
	}
	return messages;
}

export class McpConnection {
	private nextId = 1;
	private closed?: Error;
	private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

	private constructor(
		private readonly transport: Transport,
		private readonly timeoutMs: number,
		private readonly redactor: SecretRedactor,
	) {
		transport.handler = (message) => this.route(message);
		transport.onError = (error) => this.close(error);
	}

	static async connect(
		settings: McpServerSettings,
		cwd: string,
		signal?: AbortSignal,
		redactor = new SecretRedactor(),
	): Promise<McpConnection> {
		signal?.throwIfAborted();
		registerCredentials(redactor, settings.url ? settings.headers : settings.env);
		const timeoutMs = settings.timeoutMs && settings.timeoutMs > 0 ? settings.timeoutMs : 30_000;
		let transport: Transport;
		if (settings.url) {
			transport = new HttpTransport(settings.url, settings.headers ?? {}, timeoutMs);
		} else if (settings.command) {
			transport = new StdioTransport(settings.command, settings.args ?? [], settings.env ?? {}, cwd);
		} else {
			throw new Error('server needs command or url');
		}
		const connection = new McpConnection(transport, timeoutMs, redactor);
		const abort = () => connection.close();
		signal?.addEventListener('abort', abort, { once: true });
		try {
			await connection.request('initialize', {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'comonad', version: '0.2.0' },
			});
			connection.notify('notifications/initialized', {});
			return connection;
		} catch (error) {
			connection.close();
			throw error;
		} finally {
			signal?.removeEventListener('abort', abort);
		}
	}

	async listTools(): Promise<McpToolInfo[]> {
		const result = (await this.request('tools/list', {})) as { tools?: McpToolInfo[] };
		return result.tools ?? [];
	}

	async callTool(name: string, args: unknown, target: 'model' | 'hook' = 'model'): Promise<string> {
		const result = (await this.request('tools/call', { name, arguments: args ?? {} })) as {
			content?: { type?: string; text?: string }[];
			isError?: boolean;
			structuredContent?: unknown;
		};
		const parts: string[] = [];
		for (const item of result.content ?? []) {
			if (typeof item.text === 'string') {
				parts.push(item.text);
			}
		}
		if (result.structuredContent !== undefined) {
			parts.push(JSON.stringify(result.structuredContent));
		}
		const text = parts.join('\n') || '(no output)';
		if (result.isError) {
			return this.redactor.text(`Error: ${text}`);
		}
		// Only the hook interpreter may consume control fields before masking messages.
		return target === 'hook' ? text : this.redactor.text(text);
	}

	close(reason = new Error('connection closed')): void {
		if (this.closed) {
			return;
		}
		this.closed = reason;
		for (const waiter of this.pending.values()) {
			waiter.reject(reason);
		}
		this.pending.clear();
		this.transport.close();
	}

	private route(message: RpcMessage): void {
		if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
			// The id comes back as the number this sent it as, or — since JSON-RPC allows either — as the
			// string of it. `Number` reads both, and an id that names no request waits for its timeout
			// rather than being answered as something else.
			const id = Number(message.id);
			const waiter = this.pending.get(id);
			if (!waiter) {
				return;
			}
			this.pending.delete(id);
			if (message.error) {
				waiter.reject(new Error(this.redactor.text(String(message.error.message))));
			} else {
				waiter.resolve(message.result);
			}
			return;
		}
		if (message.method && message.id !== undefined) {
			this.transport.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not supported' } });
		}
	}

	private request(method: string, params: Record<string, unknown>): Promise<unknown> {
		if (this.closed) {
			return Promise.reject(this.closed);
		}
		const id = this.nextId++;
		return new Promise((resolvePromise, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out`));
			}, this.timeoutMs);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolvePromise(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			try {
				this.transport.send({ jsonrpc: '2.0', id, method, params });
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private notify(method: string, params: Record<string, unknown>): void {
		this.transport.send({ jsonrpc: '2.0', method, params });
	}
}

interface ServerState {
	settings: McpServerSettings;
	connection?: McpConnection;
	toolsFiber?: Fiber;
	tools: number;
	error?: string;
}

declare module 'cordis' {
	interface Context {
		mcp: Mcp;
	}
}

export class Mcp extends Service {
	static inject = ['settings', 'tools', 'log'];

	private readonly state = new Map<string, ServerState>();
	private lifetime = new AbortController();
	private connecting?: Promise<void>;

	constructor(private readonly owner: Context) {
		super(owner, 'mcp');
		owner.effect(() => () => this.disconnect());
	}

	private async disconnect(): Promise<void> {
		this.lifetime.abort();
		const entries = [...this.state.values()];
		this.state.clear();
		this.connecting = undefined;
		for (const entry of entries) {
			entry.connection?.close();
		}
		await Promise.all(entries.map(({ toolsFiber }) => toolsFiber?.dispose()));
	}

	/** Record configuration at startup. Only the first actual turn starts server processes. */
	async reload(): Promise<void> {
		const closing = this.disconnect();
		const lifetime = this.lifetime = new AbortController();
		await closing;
		if (lifetime.signal.aborted) {
			return;
		}
		const host = this.ctx.get('host');
		if (host?.access && !(host.access.mcp && host.trusted())) {
			return;
		}
		for (const [name, settings] of Object.entries(this.ctx.settings.get().mcpServers)) {
			if (settings.enabled !== false) {
				this.state.set(name, { settings, tools: 0 });
			}
		}
	}

	ensure(): Promise<void> {
		const { signal } = this.lifetime;
		return this.connecting ??= Promise.all(
			[...this.state].map(([name, entry]) => this.connect(name, entry, signal)),
		).then(() => undefined);
	}

	status(): McpStatus[] {
		return [...this.state.entries()].map(([name, entry]) => ({
			name,
			connected: Boolean(entry.connection) && !entry.error,
			tools: entry.tools,
			error: entry.error,
		}));
	}

	async callTool(server: string, tool: string, args: Record<string, unknown>, target: 'model' | 'hook' = 'model'): Promise<string> {
		await this.ensure();
		const entry = this.state.get(server);
		if (!entry?.connection) {
			throw new Error(`MCP server ${server} is not connected`);
		}
		return entry.connection.callTool(tool, args, target);
	}

	private async connect(name: string, entry: ServerState, signal: AbortSignal): Promise<void> {
		const { settings } = entry;
		try {
			const connection = await McpConnection.connect(settings, this.ctx.settings.workspace(), signal, this.ctx.log.redactor);
			if (signal.aborted) {
				connection.close();
				return;
			}
			entry.connection = connection;
			const tools = await connection.listTools();
			signal.throwIfAborted();
			const excluded = new Set(settings.exclude ?? []);
			const specs = tools.filter(tool => !excluded.has(tool.name)).map(tool => mcpToolSpec(name, settings, connection, tool));
			const fiber = this.owner.plugin(registerTools, specs);
			entry.toolsFiber = fiber;
			await fiber;
			if (!signal.aborted) {
				entry.tools = specs.length;
				this.ctx.log.message(`mcp ${name}: ${specs.length} tools`);
			}
		} catch (error) {
			entry.connection?.close();
			if (!signal.aborted) {
				entry.error = this.ctx.log.redactor.text(describe(error));
				this.ctx.log.message(`mcp ${name} failed: ${entry.error}`);
			}
		}
		if (!signal.aborted) {
			this.ctx.emit('tools/changed');
		}
	}
}

export const mcpPlugin = Mcp;

function registerTools(ctx: Context, specs: ToolSpec[]): void {
	for (const spec of specs) {
		ctx.tools.register(spec);
	}
}
registerTools.inject = ['tools'];

function mcpToolSpec(server: string, settings: McpServerSettings, connection: McpConnection, tool: McpToolInfo): ToolSpec {
	const override = settings.overrides?.[tool.name];
	const capability: Capability = override?.capability ?? ((settings.writeTools ?? []).includes(tool.name) ? 'rw' : settings.capability ?? 'ro');
	const needsNetwork = override?.needsNetwork ?? Boolean(settings.url);
	return {
		name: `${sanitize(server)}__${sanitize(tool.name)}`,
		description: tool.description ?? `${tool.name} (MCP server ${server})`,
		parameters: asSchema(tool.inputSchema),
		capability,
		needsNetwork,
		needsWorkspace: false,
		origin: 'mcp',
		execute: (args) => connection.callTool(tool.name, args),
	};
}

function asSchema(input: Record<string, unknown> | undefined): ToolSpec['parameters'] {
	if (input && typeof input === 'object' && (input as { type?: unknown }).type === 'object') {
		return input as unknown as ToolSpec['parameters'];
	}
	return { type: 'object', properties: {}, additionalProperties: true };
}

function sanitize(value: string): string {
	return value.replace(/[^\w-]/g, '_');
}
