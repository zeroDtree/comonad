// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import type { Harness, HostTransport, Session } from '@comonad/harness';
import { startHarness, type NodeHost } from '../host/node';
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

export async function conversation(host: NodeHost, options: Conversation, controller: AbortController): Promise<number> {
	const { signal } = controller;
	let sessionId = options.id ?? randomUUID();
	let app: Harness | undefined;
	let session: Session;
	const terminal = new Terminal(!!host.options.interactive, host.redactor, () => controller.abort());
	let current: TurnOutput | undefined;
	const output = () => current ??= new TurnOutput(sessionId, options.json, host.redactor);
	if (options.json) {
		output();
	}
	let transport: HostTransport | undefined;
	try {
		signal.throwIfAborted();
		transport = await options.bridge?.();
		app = await startHarness(host, transport);
		signal.throwIfAborted();
		session = options.id === undefined ? app.createSession(sessionId)
			: await app.openSession(sessionId, { recover: options.resume && host.trusted() });
		const notify = (value: string) => process.stderr.write(plain(host.redactor.text(value)) + '\n');
		if (options.chat) {
			notify('Session ' + sessionId + '   /new   /fork   /context   /resume   /exit');
		}
		let prompt = options.text;
		let resume = options.resume && !!session.cursor;
		if (resume && prompt) {
			throw new Error('Resume the suspended turn without supplying a new prompt.');
		}
		if (!options.chat && !resume && !prompt && options.resume) {
			const previous = session.transcript.findLast(message => message.role === 'assistant');
			return output().finish({ sessionId, text: previous?.content ?? '' }, signal);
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
				const status = turn.finish(result, signal);
				if (!options.chat) {
					return status;
				}
			} finally {
				off();
			}
			current = undefined;
			resume = false;
			prompt = '';
		}
		return signal.aborted ? EXIT.cancelled : EXIT.ok;
	} catch (error) {
		return output().fail(error, signal);
	} finally {
		terminal.close();
		if (app) {
			await app.dispose();
		} else {
			await transport?.dispose?.();
		}
	}
}
