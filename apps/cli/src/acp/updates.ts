// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import {
	methods, RequestError, type AgentContext, type ClientCapabilities, type ElicitationPropertySchema,
	type PlanEntry, type PromptResponse, type SessionUpdate, type ToolCall as AcpTool, type ToolKind,
} from '@agentclientprotocol/sdk';
import type {
	ApprovalDecision, ApprovalRequest, Harness, QuestionRequest, SecretRedactor, Session,
	ToolCall, TurnInput, TurnRef, TurnResult,
} from '@comonad/harness';
import type { TaskBoard } from '@comonad/harness/host';

const RESPONSE_TIMEOUT_MS = 120_000;

function kind(name: string): ToolKind {
	switch (name) {
		case 'read_file': case 'list_dir': case 'read_plan': return 'read';
		case 'write_file': case 'edit_text': case 'apply_patch': return 'edit';
		case 'find_files': case 'grep_files': case 'web_search': return 'search';
		case 'run_shell': case 'run_shell_readonly': case 'start_shell': case 'run_shell_test': return 'execute';
		case 'fetch_url': return 'fetch';
		default: return 'other';
	}
}

/** One approval concerns one concrete call. Neither the client nor a model can install a rule. */
export async function permit(client: AgentContext, sessionId: string, toolCall: AcpTool, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) {
		return false;
	}
	try {
		// A client may never answer the request after a cancellation. Stop waiting locally too.
		const wait = AbortSignal.any([signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)]);
		const response = await client.request(methods.client.session.requestPermission, {
			sessionId, toolCall,
			options: [
				{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
				{ optionId: 'reject', kind: 'reject_once', name: 'Deny' },
			],
		}, { cancellationSignal: wait, stopWaitingOnCancel: true });
		return !wait.aborted && response.outcome.outcome === 'selected' && response.outcome.optionId === 'allow';
	} catch {
		return false;
	}
}

/** A single prompt or history replay. Drain the queue before answering the client. */
export class Updates {
	private readonly calls = new Map<string, AcpTool>();
	private readonly stream;
	private delivery: Promise<void> = Promise.resolve();
	private streamed = false;

	constructor(
		private readonly client: AgentContext,
		private readonly sessionId: string,
		private readonly redact: SecretRedactor,
		private readonly capabilities: ClientCapabilities,
	) {
		this.stream = redact.stream();
	}

	private send(update: SessionUpdate): void {
		this.delivery = this.delivery.then(() => this.client.notify(methods.client.session.update, {
			sessionId: this.sessionId, update,
		}));
		// A broken pipe can reject before prompt completion. The final await propagates that error.
		this.delivery.catch(() => {});
	}

	private text(type: 'user_message_chunk' | 'agent_message_chunk', text: string): void {
		if (text) {
			this.send({ sessionUpdate: type, content: { type: 'text', text } });
		}
	}

	private start(call: ToolCall, status: 'pending' | 'in_progress'): AcpTool {
		const previous = this.calls.get(call.id);
		if (previous) {
			if (status === 'in_progress') {
				this.send({ sessionUpdate: 'tool_call_update', toolCallId: previous.toolCallId, status });
			}
			return previous;
		}
		let rawInput: unknown;
		try {
			rawInput = JSON.parse(this.redact.json(JSON.parse(call.arguments)));
		} catch {
			rawInput = this.redact.text(call.arguments);
		}
		const name = this.redact.text(call.name);
		const path = rawInput && typeof rawInput === 'object' && 'path' in rawInput ? rawInput.path : undefined;
		const title = typeof path === 'string' ? name + ' ' + path : name;
		const toolCall: AcpTool = { toolCallId: randomUUID(), title, name, kind: kind(name), status, rawInput };
		this.calls.set(call.id, toolCall);
		this.send({ sessionUpdate: 'tool_call', ...toolCall });
		return toolCall;
	}

	private finish(id: string, output: string, denied = false): void {
		const call = this.calls.get(id);
		if (!call) {
			return;
		}
		this.calls.delete(id);
		this.send({
			sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId,
			status: denied || /^(Error|Rejected):/.test(output) ? 'failed' : 'completed',
			content: [{ type: 'content', content: { type: 'text', text: this.redact.text(output) } }],
		});
	}

	private async approve(request: ApprovalRequest): Promise<ApprovalDecision> {
		if (!request.calls.length) {
			return 'deny';
		}
		for (const call of request.calls) {
			const tool = this.start(call, 'pending');
			await this.delivery;
			const approved = await permit(this.client, this.sessionId, {
				...tool,
				content: [{ type: 'content', content: { type: 'text', text: this.redact.text(request.reason) } }],
			}, request.signal);
			if (!approved) {
				return 'deny';
			}
		}
		return 'allow';
	}

	private async ask(request: QuestionRequest): Promise<string[]> {
		if (!this.capabilities.elicitation?.form || request.signal.aborted) {
			return [];
		}
		// Only present a closed set of choices. Never solicit passwords or other free-form secrets.
		const choices = request.options?.map(option => this.redact.text(option));
		if (!choices?.length) {
			return [];
		}
		const answer: ElicitationPropertySchema = request.multi
			? { type: 'array', items: { type: 'string', enum: choices } }
			: { type: 'string', enum: choices };
		const wait = AbortSignal.any([request.signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)]);
		try {
			const response = await this.client.request(methods.client.elicitation.create, {
				mode: 'form', message: this.redact.text(request.question), sessionId: this.sessionId,
				requestedSchema: { type: 'object', properties: { answer }, required: ['answer'] },
			}, { cancellationSignal: wait, stopWaitingOnCancel: true });
			if (response.action !== 'accept' || !response.content || typeof response.content !== 'object' || !('answer' in response.content)) {
				return [];
			}
			const value = response.content.answer;
			const values: unknown[] = Array.isArray(value) && request.multi ? value : [value];
			return values.filter((entry): entry is string => typeof entry === 'string' && choices.includes(entry));
		} catch {
			return [];
		}
	}

	private plan(board?: TaskBoard): void {
		if (!board) {
			return;
		}
		const entries: PlanEntry[] = board.nodes.map(node => ({
			content: this.redact.text(node.title), priority: 'medium',
			status: node.status === 'accepted' ? 'completed'
				: node.status === 'running' || node.status === 'verifying' ? 'in_progress' : 'pending',
		}));
		this.send(this.capabilities.plan
			? { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'comonad-tasks', entries } }
			: { sessionUpdate: 'plan', entries });
	}

	async replay(session: Session, signal: AbortSignal, board?: TaskBoard): Promise<void> {
		for (const message of session.transcript) {
			signal.throwIfAborted();
			if (message.role === 'user' && !message.synthetic && message.origin !== 'runtime') {
				this.text('user_message_chunk', this.redact.text(message.content));
			} else if (message.role === 'assistant') {
				this.text('agent_message_chunk', this.redact.text(message.content));
				for (const call of message.toolCalls ?? []) {
					this.start(call, 'in_progress');
				}
			} else if (message.role === 'tool' && message.toolCallId) {
				this.finish(message.toolCallId, message.content);
			}
			await this.delivery;
		}
		this.plan(board);
		await this.delivery;
	}

	private result(result: TurnResult): PromptResponse {
		if (result.budget?.stopped) {
			return { stopReason: result.budget.stopped === 'tokens' ? 'max_tokens' : 'max_turn_requests' };
		}
		if (result.stopped) {
			return { stopReason: 'cancelled' };
		}
		if (result.failed || result.paused) {
			const hint = result.paused ? ' Send /resume to explicitly retry this turn.' : '';
			throw new RequestError(-32603, this.redact.text(result.text) + hint);
		}
		return { stopReason: result.denied || result.promptKept === false ? 'refusal' : 'end_turn' };
	}

	async run(app: Harness, input: TurnInput, signal: AbortSignal, resume: boolean): Promise<PromptResponse> {
		const { ctx } = app;
		const surface = 'acp/' + randomUUID();
		const matched = (ref: TurnRef) => ref.sessionId === this.sessionId && ref.surface === surface;
		const dispose = [
			ctx.on('orchestrator/changed', (id, board) => {
				if (id === this.sessionId) { this.plan(board); }
			}),
			ctx.on('goal/updated', (id, goal) => {
				if (id === this.sessionId && this.capabilities.session?.notices) {
					this.send({ sessionUpdate: 'notice', severity: 'info', title: this.redact.text(`Goal (${goal.status}): ${goal.objective.slice(0, 140)}`) });
				}
			}),
			ctx.on('goal/cleared', (id) => {
				if (id === this.sessionId && this.capabilities.session?.notices) {
					this.send({ sessionUpdate: 'notice', severity: 'info', title: 'Goal cleared' });
				}
			}),
			ctx.on('agent/token', (ref, chunk) => {
				if (matched(ref)) {
					this.streamed ||= !!chunk;
					this.text('agent_message_chunk', this.stream.write(chunk));
				}
			}),
			ctx.on('agent/notice', (ref, message) => {
				if (matched(ref) && this.capabilities.session?.notices) {
					this.send({ sessionUpdate: 'notice', severity: 'info', title: this.redact.text(message) });
				}
			}),
			ctx.on('approval/request', (request, next) => matched(request) ? this.approve(request) : next()),
			ctx.on('question/request', (request, next) => matched(request) ? this.ask(request) : next()),
			ctx.on('agent/tool-start', (ref, call) => {
				if (matched(ref)) { this.start(call, 'in_progress'); }
			}),
			ctx.on('agent/tool-denied', (ref, call, reason) => {
				if (matched(ref)) {
					this.start(call, 'pending');
					this.finish(call.id, reason, true);
				}
			}),
			ctx.on('agent/tool-result', (ref, call, output) => {
				if (matched(ref)) { this.finish(call.id, output); }
			}),
		];
		try {
			const result = resume
				? await app.resume(this.sessionId, { surface, signal })
				: await app.runTurn({ ...input, surface, signal });
			if (!this.streamed && !result.failed && !result.paused && !result.stopped) {
				this.text('agent_message_chunk', this.redact.text(result.text));
			}
			return this.result(result);
		} finally {
			for (const off of dispose) {
				off();
			}
			for (const id of this.calls.keys()) {
				this.finish(id, signal.aborted ? 'Cancelled' : 'Tool did not complete', true);
			}
			this.text('agent_message_chunk', this.stream.end());
			await this.delivery;
		}
	}
}
