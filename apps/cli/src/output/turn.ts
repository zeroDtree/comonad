// SPDX-License-Identifier: AGPL-3.0-only
import { writeOutput } from './stdio';
import { randomUUID } from 'node:crypto';
import type { Harness, SecretRedactor, TurnRef, TurnResult } from '@comonad/harness';
import { plain, type Terminal } from './terminal';

export const EXIT = { ok: 0, error: 1, usage: 2, denied: 3, paused: 4, cancelled: 130 } as const;
type Status = Exclude<keyof typeof EXIT, 'usage'>;
type Event =
	| { type: 'start' }
	| { type: 'delta' | 'notice'; text: string }
	| { type: 'tool'; callId: string; name: string; state: 'started' | 'completed' | 'denied'; reason?: string }
	| { type: 'approval'; tools: string[]; decision: 'allow' | 'deny' }
	| { type: 'question'; question: string; answered: boolean }
	| { type: 'end'; status: Status; text: string; exitCode: number; outcome?: TurnResult['paused'] };

/** One output contract per top-level turn. Child runs do not own the caller's stdout. */
export class TurnOutput {
	readonly turnId = randomUUID();
	private readonly stream;
	private ended = false;
	private streamed = false;

	constructor(readonly sessionId: string, private readonly json: boolean, private readonly redact: SecretRedactor) {
		this.stream = redact.stream();
		this.emit({ type: 'start' });
	}

	private emit(event: Event): void {
		if (this.ended) {
			return;
		}
		if (this.json) {
			writeOutput(JSON.stringify({ version: 1, sessionId: this.sessionId, turnId: this.turnId, ...event }) + '\n');
			return;
		}
		switch (event.type) {
			case 'delta':
				writeOutput(plain(event.text));
				break;
			case 'tool':
				process.stderr.write(plain('[' + event.state + '] ' + event.name + (event.reason ? ' — ' + event.reason : '')) + '\n');
				break;
			case 'notice':
				process.stderr.write(plain(event.text) + '\n');
				break;
			case 'end':
				if (event.status === 'error' || event.status === 'paused') {
					process.stderr.write(plain(event.text) + '\n');
				} else if (!this.streamed && event.text) {
					writeOutput(plain(event.text));
				}
				if (this.streamed || event.text) {
					writeOutput('\n');
				}
				break;
		}
	}

	private delta(text: string): void {
		if (text) {
			this.streamed = true;
			this.emit({ type: 'delta', text });
		}
	}

	listen({ ctx }: Harness, terminal: Terminal): () => void {
		const matches = (ref: TurnRef) => ref.sessionId === this.sessionId && ref.surface === this.turnId;
		const mask = (text: string) => this.redact.text(text);
		const off = [
			ctx.on('agent/token', (ref, text) => {
				if (matches(ref)) { this.delta(this.stream.write(text)); }
			}),
			ctx.on('agent/notice', (ref, text) => {
				if (matches(ref)) { this.emit({ type: 'notice', text: mask(text) }); }
			}),
			ctx.on('agent/tool-start', (ref, call) => {
				if (matches(ref)) { this.emit({ type: 'tool', callId: mask(call.id), name: mask(call.name), state: 'started' }); }
			}),
			ctx.on('agent/tool-result', (ref, call) => {
				if (matches(ref)) { this.emit({ type: 'tool', callId: mask(call.id), name: mask(call.name), state: 'completed' }); }
			}),
			ctx.on('agent/tool-denied', (ref, call, reason) => {
				if (matches(ref)) { this.emit({ type: 'tool', callId: mask(call.id), name: mask(call.name), state: 'denied', reason: mask(reason) }); }
			}),
			ctx.on('approval/request', async (request, next) => {
				if (!matches(request)) { return next(); }
				const decision = await terminal.approve(request);
				this.emit({ type: 'approval', tools: request.calls.map(call => mask(call.name)), decision: decision === 'allow' ? 'allow' : 'deny' });
				return decision;
			}),
			ctx.on('question/request', async (request, next) => {
				if (!matches(request)) { return next(); }
				const answers = await terminal.ask(request);
				this.emit({ type: 'question', question: mask(request.question), answered: answers.length > 0 });
				return answers;
			}),
		];
		return () => off.forEach(dispose => dispose());
	}

	finish(result: TurnResult, signal: AbortSignal): number {
		const status: Status = signal.aborted || (result.stopped && !result.budget) ? 'cancelled'
			: result.paused ? 'paused'
			: result.failed || result.budget || result.promptKept === false ? 'error'
			: result.denied ? 'denied' : 'ok';
		return this.end(status, result.text, result.paused);
	}

	fail(error: unknown, signal: AbortSignal): number {
		return signal.aborted ? this.end('cancelled', '') : this.end('error', error instanceof Error ? error.message : String(error));
	}

	private end(status: Status, message: string, outcome?: TurnResult['paused']): number {
		const exitCode = EXIT[status];
		this.delta(this.stream.end());
		this.emit({ type: 'end', status, text: this.redact.text(message), exitCode, outcome });
		this.ended = true;
		return exitCode;
	}
}
