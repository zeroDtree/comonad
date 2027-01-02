// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { formatGoalSummary, SecretRedactor, type Harness, type HostTransport, type TurnResult } from '@comonad/harness';
import { NodeHost, startHarness, type NodeOptions } from '@comonad/host-node';
import { EXIT, TurnOutput } from '../output/turn';
import { Terminal, plain } from '../output/terminal';

interface Conversation {
	text: string;
	id?: string;
	chat: boolean;
	resume: boolean;
	json: boolean;
	bridge?: () => Promise<HostTransport>;
}

export async function conversation(node: NodeOptions, options: Conversation, controller: AbortController): Promise<number> {
	const { signal } = controller;
	let sessionId = options.id ?? randomUUID();
	const redactor = new SecretRedactor();
	const terminal = new Terminal(!!node.interactive, redactor, () => controller.abort());
	let current: TurnOutput | undefined;
	const output = () => current ??= new TurnOutput(sessionId, options.json, redactor);
	if (options.json) {
		output();
	}
	// A non-interactive turn is only successful after persistence and transport shutdown.
	try {
		const result = await run();
		if (result) {
			return output().finish(result, signal);
		}
		return signal.aborted ? EXIT.cancelled : EXIT.ok;
	} catch (error) {
		return output().fail(error, signal);
	}

	async function run(): Promise<TurnResult | undefined> {
		let app: Harness | undefined;
		let transport: HostTransport | undefined;
		try {
			signal.throwIfAborted();
			const host = new NodeHost(node, redactor);
			if (options.id) {
				host.protectHistory(host.trusted());
			}
			transport = await options.bridge?.();
			app = await startHarness(host, transport);
			return await interact(app, host);
		} finally {
			terminal.close();
			if (app) {
				await app.dispose();
			} else {
				await transport?.dispose?.();
			}
		}
	}

	async function interact(app: Harness, host: NodeHost): Promise<TurnResult | undefined> {
		signal.throwIfAborted();
		let session = options.id === undefined ? app.createSession(sessionId)
			: await app.openSession(sessionId, { recover: options.resume && host.trusted() });
		const notify = (value: string) => process.stderr.write(plain(host.redactor.text(value)) + '\n');
		if (options.chat) {
			notify('Session ' + sessionId + '   /new   /fork   /context   /goal   /persistent   /resume   /exit');
		}
		let prompt = options.text;
		let resume = options.resume && !!session.cursor;
		if (resume && prompt) {
			throw new Error('Resume the suspended turn without supplying a new prompt.');
		}
		if (!options.chat && !resume && !prompt && options.resume) {
			const previous = session.transcript.findLast(message => message.role === 'assistant');
			return { sessionId, text: previous?.content ?? '' };
		}
		while (!signal.aborted) {
			if (!resume && !prompt) {
				if (!options.chat) {
					throw new Error('A prompt is required.');
				}
				const input = await terminal.read('> ', signal);
				if (input === undefined || input === '/exit' || input === '/quit') {
					break;
				}
				if (!input) { continue; }
				if (input === '/new' || input === '/fork') {
					session = input === '/fork' ? app.fork(sessionId) : app.createSession();
					sessionId = session.id;
					notify('Session ' + sessionId);
					continue;
				}
				if (input === '/context') {
					notify(app.contextReport(sessionId));
					continue;
				}
				if (input === '/persistent') {
					const toggled = app.ctx.agent.togglePersistentMode(sessionId);
					notify(
						toggled.enabled
							? 'Persistent mode enabled (24h rolling budget). Use /persistent to turn it off.'
							: 'Persistent mode disabled. Reasoning effort restored to ' + toggled.reasoningEffort + '.',
					);
					continue;
				}
				if (input === '/goal' || input.startsWith('/goal ')) {
					const arg = input.slice('/goal'.length).trim();
					if (!arg) {
						const existing = app.ctx.goals.get(sessionId);
						if (existing) {
							notify(formatGoalSummary(existing));
						} else {
							const toggled = app.ctx.agent.togglePersistentMode(sessionId, true);
							notify(
								toggled.enabled
									? 'Persistent mode enabled. Send your task or use /goal <objective>.'
									: 'No goal is set. Use /goal <objective> to create one.',
							);
						}
					} else if (arg.toLowerCase() === 'status') {
						const existing = app.ctx.goals.get(sessionId);
						notify(existing ? formatGoalSummary(existing) : 'No goal is set.');
					} else if (arg.toLowerCase() === 'clear') {
						notify(app.ctx.goals.clear(sessionId) ? 'Goal cleared.' : 'No goal is set.');
					} else if (arg.toLowerCase() === 'pause') {
						try {
							notify(formatGoalSummary(app.ctx.goals.pause(sessionId).goal));
						} catch (error) {
							notify(error instanceof Error ? error.message : String(error));
						}
					} else if (arg.toLowerCase() === 'resume') {
						try {
							notify(formatGoalSummary(app.ctx.goals.resume(sessionId).goal));
						} catch (error) {
							notify(error instanceof Error ? error.message : String(error));
						}
					} else {
						try {
							notify(formatGoalSummary(app.ctx.goals.set(sessionId, { objective: arg }).goal));
						} catch (error) {
							notify(error instanceof Error ? error.message : String(error));
						}
					}
					continue;
				}
				resume = input === '/resume';
				prompt = resume ? '' : input;
			}
			const turn = output();
			const off = turn.listen(app, terminal);
			try {
				const surface = turn.turnId;
				const result = await (resume
					? app.resume(sessionId, { signal, surface })
					: app.runTurn({ sessionId, text: prompt, signal, surface, policy: host.options.model ? { model: host.options.model } : undefined }));
				if (!options.chat) {
					return result;
				}
				turn.finish(result, signal);
			} finally {
				off();
			}
			current = undefined;
			resume = false;
			prompt = '';
		}
	}
}
