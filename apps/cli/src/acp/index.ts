// SPDX-License-Identifier: AGPL-3.0-only
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import {
	agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError,
	type AgentContext, type ClientCapabilities, type ListSessionsRequest,
	type LoadSessionRequest, type NewSessionRequest, type PromptRequest, type PromptResponse, type ResumeSessionRequest,
} from '@agentclientprotocol/sdk';
import { listSessions, type Harness, type Session } from '@comonad/harness';
import { definitionIdOf, keyEnvNames } from '@comonad/model';
import { MODEL_DEFINITIONS } from '@comonad/model-host';
import { version } from '../../package.json';
import { NodeHost, startHarness, type NodeOptions } from '../host/node';
import { capabilities, extension, pending, requireIdle, review, reviewParams, sessionParam, taskGraph } from './extensions';
import { readPrompt } from './prompt';
import { Updates } from './updates';

const PAGE_SIZE = 100;
const rpc = methods.agent.session;

function checkWorkspace(host: NodeHost, cwd: string): void {
	try {
		if (isAbsolute(cwd) && realpathSync(cwd) === host.workspace()) {
			return;
		}
	} catch {
		// Return the same response for missing, inaccessible and out-of-scope paths.
	}
	throw RequestError.invalidParams(undefined, 'Use the workspace selected when starting comonad acp.');
}

function checkSetup(host: NodeHost, params: NewSessionRequest | LoadSessionRequest | ResumeSessionRequest): void {
	checkWorkspace(host, params.cwd);
	if (params.mcpServers?.length || params.additionalDirectories?.length || params.systemPrompt || params.configOptions?.length) {
		throw RequestError.invalidParams(undefined, 'This host does not accept client configuration.');
	}
}

/** One connection owns its drafts and in-flight requests. Never use the last selected chat. */
class Sessions {
	private runtime?: Promise<Harness>;
	private readonly opened = new Set<string>();
	private readonly busy = new Set<string>();
	private readonly prompts = new Map<string, AbortController>();
	private clientCapabilities: ClientCapabilities = {};

	constructor(private readonly host: NodeHost) {}

	private harness() {
		return this.runtime ??= startHarness(this.host);
	}

	private async handle<T>(op: () => Promise<T>): Promise<T> {
		try {
			return await op();
		} catch (error) {
			if (error instanceof RequestError) {
				throw error;
			}
			if (error instanceof Error && error.name === 'AbortError') {
				throw RequestError.requestCancelled();
			}
			const message = error instanceof Error ? this.host.redactor.text(error.message) : 'Comonad request failed.';
			throw new RequestError(-32603, message);
		}
	}

	private history() {
		return listSessions(this.host.storage.sessions, this.host.workspace());
	}

	/** History can contain old model output. Register local credentials without querying the catalog. */
	private async protectHistory(): Promise<void> {
		const keys = this.host.keys();
		for (const entry of this.host.entries()) {
			const definition = MODEL_DEFINITIONS.find(item => item.id === definitionIdOf(entry));
			for (const name of keyEnvNames(entry.keyEnv ?? definition?.keyEnv)) {
				this.host.redactor.add(keys.env(name)?.trim());
			}
			const base = entry.base || definition?.baseURL;
			if (base) {
				await keys.keyFor(base, entry.id, entry.origin);
			}
		}
	}

	private async list({ cwd, cursor }: ListSessionsRequest) {
		if (typeof cwd === 'string') {
			checkWorkspace(this.host, cwd);
		}
		const all = this.history();
		const start = typeof cursor !== 'string' ? 0 : all.findIndex(session => session.id === cursor) + 1;
		if (typeof cursor === 'string' && start === 0) {
			throw RequestError.invalidParams(undefined, 'Unknown session cursor.');
		}
		if (all.length) {
			await this.protectHistory();
		}
		const sessions = all.slice(start, start + PAGE_SIZE).map(session => ({
			sessionId: session.id, cwd: this.host.workspace(), title: this.host.redactor.text(session.title),
			updatedAt: new Date(session.updatedAt).toJSON(),
		}));
		return { sessions, nextCursor: start + sessions.length < all.length ? sessions.at(-1)?.sessionId : undefined };
	}

	private using<T>(id: string, operation: (app: Harness, session: Session) => Promise<T>, opening = false): Promise<T> {
		return this.handle(async () => {
			if (!this.opened.has(id) && (!opening || !this.history().some(row => row.id === id))) {
				throw RequestError.sessionNotFound(id);
			}
			if (this.busy.has(id)) {
				throw RequestError.invalidRequest(undefined, 'The session is busy.');
			}
			this.busy.add(id);
			try {
				const app = await this.harness();
				const session = await app.openSession(id);
				return await operation(app, session);
			} finally {
				this.busy.delete(id);
			}
		});
	}

	private updates(client: AgentContext, id: string) {
		return new Updates(client, id, this.host.redactor, this.clientCapabilities);
	}

	private open(params: ResumeSessionRequest, client: AgentContext, signal: AbortSignal, replay: boolean) {
		checkSetup(this.host, params);
		return this.using(params.sessionId, async (app, session) => {
			await this.protectHistory();
			if (replay) {
				await this.updates(client, session.id).replay(session, signal, app.ctx.get('orchestrator')?.board(session));
			}
			signal.throwIfAborted();
			this.opened.add(session.id);
			return {};
		}, true);
	}

	private async prompt(params: PromptRequest, client: AgentContext, signal: AbortSignal): Promise<PromptResponse> {
		const id = params.sessionId;
		if (this.prompts.has(id)) {
			throw RequestError.invalidRequest(undefined, 'The session is busy.');
		}
		const cancel = new AbortController();
		const turn = AbortSignal.any([cancel.signal, signal]);
		this.prompts.set(id, cancel);
		try {
			return await this.using(id, async (app, session) => {
				turn.throwIfAborted();
				const current = app.ctx.agent.policyFor(session);
				const input = await readPrompt(this.host, session, params.prompt, current.denyReadPaths);
				turn.throwIfAborted();
				const resume = !!session.cursor && input.text.trim() === '/resume';
				return this.updates(client, id).run(app, input, turn, resume);
			});
		} catch (error) {
			if (turn.aborted) {
				return { stopReason: 'cancelled' };
			}
			throw error;
		} finally {
			this.prompts.delete(id);
		}
	}

	agent() {
		const host = this.host;
		const server = agent({ name: 'Comonad' })
			.onRequest(methods.agent.initialize, ({ params }) => {
				this.clientCapabilities = params.clientCapabilities ?? {};
				return {
					protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'comonad', version }, authMethods: [],
					agentCapabilities: {
						loadSession: true, sessionCapabilities: { list: {}, resume: {} }, _meta: capabilities(host),
					},
				};
			})
			.onRequest(rpc.list, ({ params }) => this.handle(() => this.list(params)))
			.onRequest(rpc.new, ({ params }) => this.handle(async () => {
				checkSetup(host, params);
				const session = (await this.harness()).createSession();
				this.opened.add(session.id);
				return { sessionId: session.id };
			}))
			.onRequest(rpc.load, ({ params, client, signal }) => this.open(params, client, signal, true))
			.onRequest(rpc.resume, ({ params, client, signal }) => this.open(params, client, signal, false))
			.onRequest(rpc.prompt, ({ params, client, signal }) => this.prompt(params, client, signal))
			.onNotification(rpc.cancel, ({ params }) => { this.prompts.get(params.sessionId)?.abort(); })
			.onRequest(extension.fork, sessionParam, ({ params }) => this.using(params, async (app, session) => {
				requireIdle(app, session);
				// An empty draft has no history to copy and must remain off disk.
				const next = session.transcript.length ? app.fork(session.id) : app.createSession();
				this.opened.add(next.id);
				return { sessionId: next.id };
			}))
			.onRequest(extension.taskGraph, sessionParam, ({ params }) => this.handle(async () => {
				if (!this.opened.has(params)) {
					throw RequestError.sessionNotFound(params);
				}
				const app = await this.harness();
				return taskGraph(host, app, app.ctx.agent.liveSession(params) ?? app.ctx.sessions.require(params));
			}));
		if (host.trusted() && host.options.write) {
			server.onRequest(extension.pending, sessionParam, ({ params }) =>
				this.using(params, (app, session) => pending(host, app, session)));
			for (const action of ['keep', 'undo'] as const) {
				server.onRequest(extension[action], reviewParams, ({ params, client, signal }) =>
					this.using(params.id, (app, session) => review(host, app, session, client, signal, action, params.paths)));
			}
		}
		return server;
	}

	async dispose(): Promise<void> {
		for (const controller of this.prompts.values()) {
			controller.abort();
		}
		const app = await this.runtime;
		await app?.dispose();
	}
}

/** Keep a private stdout writer for ACP. Even a plugin's console.log belongs on stderr. */
export async function serveAcp(options: NodeOptions, signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		return;
	}
	const sessions = new Sessions(new NodeHost({ ...options, interactive: false }));
	const original = process.stdout.write;
	const write = original.bind(process.stdout);
	const output = new WritableStream<Uint8Array>({
		write: chunk => new Promise<void>((resolve, reject) => write(chunk, error => error ? reject(error) : resolve())),
	});
	process.stdout.write = process.stderr.write.bind(process.stderr);
	try {
		const connection = sessions.agent().connect(ndJsonStream(output, Readable.toWeb(process.stdin)));
		const stop = () => connection.close();
		process.stdout.on('error', stop);
		signal.addEventListener('abort', stop, { once: true });
		if (signal.aborted) {
			stop();
		}
		try {
			await connection.closed.finally(() => sessions.dispose());
		} finally {
			signal.removeEventListener('abort', stop);
			process.stdout.off('error', stop);
		}
	} finally {
		process.stdout.write = original;
	}
}
