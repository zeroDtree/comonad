// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Service, type Context } from 'cordis';
import { sanitizedEnv } from '../lib/child-env';
import { makeCtx } from '../lib/invocation';
import { parseRule, ruleMatches } from '../lib/policy';
import { registerCredentials } from '../lib/redaction';
import { killProcessTree, shellArgv } from '../lib/sandbox';
import type { ToolCall } from '../lib/types';

/**
 * Lifecycle hooks. Configuration is JSON with Claude Code style events:
 * `{ "PreToolUse": [{ "matcher": "run_shell", "hooks": [...] }] }`.
 */

export interface CommandHook {
	type: 'command';
	command: string;
	args?: string[];
	env?: Record<string, string>;
	async?: boolean;
	timeout?: number;
	if?: string;
}

export interface HttpHook {
	type: 'http';
	url: string;
	headers?: Record<string, string>;
	timeout?: number;
	if?: string;
}

export interface McpToolHook {
	type: 'mcp_tool';
	server: string;
	tool: string;
	input?: Record<string, unknown>;
	if?: string;
}

export interface PromptHook {
	type: 'prompt';
	prompt: string;
	model?: string;
	if?: string;
}

export type HookHandler = CommandHook | HttpHook | McpToolHook | PromptHook;

export interface HookGroup {
	matcher?: string;
	hooks: HookHandler[];
}

export type HookConfig = Record<string, HookGroup[]>;

export interface HookOutcome {
	blocked?: boolean;
	reason?: string;
	decision?: 'allow' | 'deny' | 'ask';
	contexts: string[];
	updatedInput?: Record<string, unknown>;
}

const DEFAULT_TIMEOUT = 30_000;

/** The turn a hook fires for, so a prompt hook's model call joins the turn's invocation context. */
export interface HookMeta {
	sessionId?: string;
	turn?: number;
	signal?: AbortSignal;
}

interface HookContext {
	event: string;
	matchValue: string | undefined;
	input: object;
	cwd: string;
	meta?: HookMeta;
}

declare module 'cordis' {
	interface Context {
		hooks: Hooks;
	}
}

export class Hooks extends Service {
	static inject = ['settings', 'model', 'host', 'log'];

	private queued: string[] = [];
	private readonly lifetime = new AbortController();

	constructor(ctx: Context) {
		super(ctx, 'hooks');
		ctx.effect(() => () => this.lifetime.abort());
	}

	/** Contexts produced by async hooks since the last drain. */
	drainContexts(): string[] {
		const contexts = this.queued;
		this.queued = [];
		return contexts;
	}

	async fire(event: string, matchValue: string | undefined, input: object, meta?: HookMeta): Promise<HookOutcome> {
		const config = this.load();
		const groups = (config[event] ?? []).filter((group) => matcherMatches(group.matcher, matchValue));
		const handlers = groups.flatMap((group) => group.hooks ?? []);
		if (handlers.length === 0) {
			return { contexts: [] };
		}
		const context: HookContext = { event, matchValue, input, cwd: this.ctx.host.workspace(), meta };
		const outcomes = await Promise.all(handlers.map((handler) => this.run(handler, context)));
		const merged: HookOutcome = { contexts: [] };
		for (const outcome of outcomes) {
			if (!outcome) {
				continue;
			}
			merged.contexts.push(...outcome.contexts);
			if (outcome.blocked) {
				merged.blocked = true;
				merged.reason = outcome.reason ?? merged.reason;
				continue;
			}
			if (outcome.decision === 'deny') {
				merged.blocked = true;
				merged.decision = 'deny';
				merged.reason = outcome.reason ?? merged.reason;
			} else if (outcome.decision === 'ask' && !merged.blocked) {
				merged.decision = merged.decision === 'deny' ? 'deny' : 'ask';
				merged.reason = merged.reason ?? outcome.reason;
			} else if (outcome.decision === 'allow' && !merged.decision && !merged.blocked) {
				merged.decision = 'allow';
			}
			if (outcome.updatedInput) {
				merged.updatedInput = { ...merged.updatedInput, ...outcome.updatedInput };
			}
		}
		return merged;
	}

	/** User hooks, project hooks (trusted workspaces only), project last. */
	load(): HookConfig {
		const merged: HookConfig = {};
		const host = this.ctx.host;
		if (host.access && !(host.access.hooks && host.trusted())) {
			return merged;
		}
		const files = [join(host.storage.root, 'hooks.json')];
		if (host.trusted() && host.workspace()) {
			files.push(join(host.workspace(), '.comonad', 'hooks.json'));
		}
		for (const file of files) {
			try {
				const parsed = JSON.parse(readFileSync(file, 'utf8')) as HookConfig;
				for (const [event, groups] of Object.entries(parsed)) {
					if (Array.isArray(groups)) {
						merged[event] = [...(merged[event] ?? []), ...groups];
					}
				}
			} catch {
				// missing or malformed hook files are ignored
			}
		}
		return merged;
	}

	private async run(handler: HookHandler, context: HookContext): Promise<HookOutcome | null> {
		if (!this.allowed(handler, context.input)) {
			return null;
		}
		if (handler.type === 'command' && handler.async) {
			void this.runCommand(handler, context).then((outcome) => {
				if (outcome?.contexts.length) {
					this.queued.push(...outcome.contexts);
				}
			}).catch((error) => this.ctx.log.message(`async hook failed: ${String(error)}`));
			return null;
		}
		try {
			switch (handler.type) {
				case 'command':
					return await this.runCommand(handler, context);
				case 'http':
					return await this.runHttp(handler, context);
				case 'mcp_tool':
					return await this.runMcp(handler, context);
				case 'prompt':
					return await this.runPrompt(handler, context);
				default:
					return null;
			}
		} catch (error) {
			this.ctx.log.message(`hook ${handler.type} failed: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}
	}

	private allowed(handler: HookHandler, input: object): boolean {
		if (!handler.if) {
			return true;
		}
		const record = input as { tool_name?: unknown; tool_input?: unknown };
		const name = typeof record.tool_name === 'string' ? record.tool_name : '';
		if (!name) {
			return false;
		}
		const call: ToolCall = { id: 'hook', name, arguments: JSON.stringify(record.tool_input ?? {}) };
		const rule = parseRule(handler.if);
		return rule ? ruleMatches(rule, call, undefined) : false;
	}

	private deadline(context: HookContext, timeout = DEFAULT_TIMEOUT): AbortSignal {
		const signals = [this.lifetime.signal, AbortSignal.timeout(timeout)];
		if (context.meta?.signal) {
			signals.push(context.meta.signal);
		}
		return AbortSignal.any(signals);
	}

	private async runCommand(handler: CommandHook, context: HookContext): Promise<HookOutcome> {
		const argv = handler.args?.length ? [handler.command, ...handler.args] : shellArgv(handler.command);
		const { redactor } = this.ctx.log;
		registerCredentials(redactor, handler.env);
		const result = await withStdin(argv, context.cwd, redactor.json(context.input), this.deadline(context, handler.timeout), handler.env);
		if (result.code === 2) {
			return { contexts: [], blocked: true, reason: redactor.text(result.stderr.trim()) || 'blocked by hook' };
		}
		return this.readResult(result.stdout);
	}

	private async runHttp(handler: HttpHook, context: HookContext): Promise<HookOutcome> {
		const { redactor } = this.ctx.log;
		registerCredentials(redactor, handler.headers);
		const response = await fetch(handler.url, {
			method: 'POST',
			redirect: 'error',
			headers: { 'content-type': 'application/json', ...(handler.headers ?? {}) },
			body: redactor.json(context.input),
			signal: this.deadline(context, handler.timeout),
		});
		return response.ok ? this.readResult(await response.text()) : { contexts: [] };
	}

	private async runMcp(handler: McpToolHook, context: HookContext): Promise<HookOutcome> {
		const mcp = this.ctx.get('mcp');
		if (!mcp) {
			return { contexts: [] };
		}
		const input = Object.fromEntries(
			Object.entries(handler.input ?? {}).map(([key, value]) => [
				key,
				typeof value === 'string' ? value.replaceAll('${tool_input}', () => JSON.stringify((context.input as { tool_input?: unknown }).tool_input ?? {})) : value,
			]),
		);
		return this.readResult(await mcp.callTool(handler.server, handler.tool, input, 'hook'));
	}

	/** Interpret decisions before masking messages. A secret named "deny" must never disable a denial. */
	private readResult(text: string): HookOutcome {
		const outcome: HookOutcome = { contexts: [] };
		const parsed = parseHookJson(text);
		if (parsed) {
			applyHookJson(parsed, outcome);
			const { redactor } = this.ctx.log;
			if (outcome.reason) {
				outcome.reason = redactor.text(outcome.reason);
			}
			outcome.contexts = outcome.contexts.map(value => redactor.text(value));
		}
		return outcome;
	}

	private async runPrompt(handler: PromptHook, context: HookContext): Promise<HookOutcome> {
		const outcome: HookOutcome = { contexts: [] };
		const prompt = handler.prompt.includes('$ARGUMENTS')
			? handler.prompt.replaceAll('$ARGUMENTS', JSON.stringify(context.input))
			: `${handler.prompt}\n\n${JSON.stringify(context.input)}`;
		// The call joins the firing turn's context when there is one — its Stop cancels the
		// evaluation instead of leaving it running detached.
		const ctx = makeCtx(context.meta?.sessionId ?? 'hooks', context.meta?.turn ?? 0, 'hook', context.meta?.signal, {
			event: context.event,
		});
		const text = await this.ctx.model.complete({
			model: handler.model ?? this.ctx.model.route('hook') ?? this.ctx.settings.get().model,
			system: 'You are a policy evaluator for a coding agent. Reply with JSON {"ok": true} or {"ok": false, "reason": "..."} only.',
			prompt,
			ctx,
			timeoutMs: 60_000,
		});
		const parsed = parseHookJson(text);
		if (parsed && parsed.ok === false) {
			outcome.blocked = true;
			outcome.reason = typeof parsed.reason === 'string' ? parsed.reason : 'blocked by prompt hook';
			return outcome;
		}
		if (parsed && typeof parsed.additionalContext === 'string') {
			outcome.contexts.push(parsed.additionalContext);
		}
		return outcome;
	}
}

export const hooksPlugin = Hooks;

export function matcherMatches(matcher: string | undefined, value: string | undefined): boolean {
	if (!matcher || matcher === '*') {
		return true;
	}
	const target = value ?? '';
	if (/^[\w\s,|-]+$/.test(matcher)) {
		return matcher
			.split(/[|,]/)
			.map((item) => item.trim())
			.filter(Boolean)
			.includes(target);
	}
	try {
		return new RegExp(matcher).test(target);
	} catch {
		return false;
	}
}

function parseHookJson(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith('{')) {
		return null;
	}
	try {
		return JSON.parse(trimmed) as Record<string, unknown>;
	} catch {
		const match = trimmed.match(/\{[\s\S]*\}/);
		if (!match) {
			return null;
		}
		try {
			return JSON.parse(match[0]) as Record<string, unknown>;
		} catch {
			return null;
		}
	}
}

function applyHookJson(parsed: Record<string, unknown>, outcome: HookOutcome): void {
	const specific = (parsed.hookSpecificOutput ?? {}) as Record<string, unknown>;
	const decision = specific.permissionDecision ?? parsed.permissionDecision;
	if (decision === 'deny' || decision === 'ask' || decision === 'allow') {
		outcome.decision = decision;
		const reason = specific.permissionDecisionReason ?? parsed.permissionDecisionReason;
		if (typeof reason === 'string' && reason) {
			outcome.reason = reason;
		}
	}
	if (parsed.decision === 'block') {
		outcome.blocked = true;
		outcome.reason = typeof parsed.reason === 'string' ? parsed.reason : 'blocked by hook';
	}
	if (typeof specific.additionalContext === 'string' && specific.additionalContext) {
		outcome.contexts.push(specific.additionalContext);
	}
	if (specific.updatedInput && typeof specific.updatedInput === 'object') {
		outcome.updatedInput = specific.updatedInput as Record<string, unknown>;
	}
}

function withStdin(
	argv: string[],
	cwd: string,
	input: string,
	signal: AbortSignal,
	env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
	signal.throwIfAborted();
	return new Promise((resolvePromise) => {
		const child = spawn(argv[0]!, argv.slice(1), {
			cwd,
			env: sanitizedEnv(env),
			stdio: ['pipe', 'pipe', 'pipe'],
			detached: process.platform !== 'win32',
			windowsHide: true,
		});
		let stdout = '';
		let stderr = '';
		const finish = (code: number) => {
			signal.removeEventListener('abort', abort);
			resolvePromise({ code, stdout, stderr });
		};
		const abort = () => {
			killProcessTree(child);
			child.stdout.destroy();
			child.stderr.destroy();
			stdout = '';
			finish(1);
		};
		signal.addEventListener('abort', abort, { once: true });
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('error', () => finish(1));
		child.on('close', (code) => finish(code ?? 1));
		child.stdin.on('error', () => undefined); // A hook may exit before reading its input.
		child.stdin.end(input);
	});
}
