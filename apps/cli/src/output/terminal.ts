// SPDX-License-Identifier: AGPL-3.0-only
import { createInterface, type Interface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ApprovalDecision, ApprovalRequest, QuestionRequest, SecretRedactor } from '@comonad/harness';

/** Keep untrusted output from injecting terminal control sequences. */
export function plain(value: string): string {
	return [...stripVTControlCharacters(value)].filter(c => c === '\n' || c === '\t' || (c >= ' ' && (c < '\x7f' || c > '\x9f'))).join('');
}

export class Terminal {
	private readonly reader?: Interface;
	private closed = false;

	constructor(interactive: boolean, private readonly redact: SecretRedactor, cancel: () => void) {
		if (!interactive) {
			return;
		}
		this.reader = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
		this.reader.on('SIGINT', cancel);
		this.reader.on('close', () => { this.closed = true; });
	}

	async read(prompt: string, signal: AbortSignal): Promise<string | undefined> {
		if (!this.reader || this.closed || signal.aborted) {
			return;
		}
		try {
			return (await this.reader.question(plain(this.redact.text(prompt)), { signal })).trim();
		} catch (error) {
			if (!signal.aborted && !this.closed) {
				throw error;
			}
		}
	}

	async approve(request: ApprovalRequest): Promise<ApprovalDecision> {
		const summary = request.calls.map(call => call.name + ' ' + call.arguments.slice(0, 1024)).join('\n');
		const answer = await this.read('\n' + request.reason + '\n' + summary + '\nAllow once? [y/N] ', request.signal);
		return answer && /^(?:y|yes)$/i.test(answer) ? 'allow' : 'deny';
	}

	async ask(request: QuestionRequest): Promise<string[]> {
		const choices = request.options?.map((option, i) => (i + 1) + ') ' + option).join('\n');
		const answer = await this.read('\n' + request.question + (choices ? '\n' + choices : '') + '\n> ', request.signal);
		if (!answer) {
			return [];
		}
		const values = request.multi ? answer.split(',').map(item => item.trim()).filter(Boolean) : [answer];
		return values.map(value => request.options?.[Number(value) - 1] ?? value);
	}

	close(): void {
		this.reader?.close();
	}
}
