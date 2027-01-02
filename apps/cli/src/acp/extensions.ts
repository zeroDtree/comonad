// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { RequestError, type AgentContext } from '@agentclientprotocol/sdk';
import type { Harness, Session } from '@comonad/harness';
import { gateCall, guardPath, hasActiveWork, taskGraphViewOf } from '@comonad/harness/host';
import type { NodeHost } from '@comonad/host-node';
import { permit } from './updates';

const namespace = 'io.github.zerodtree.comonad/';
export const extension = {
	fork: '_' + namespace + 'fork',
	taskGraph: '_' + namespace + 'taskGraph',
	goal: '_' + namespace + 'goal',
	pending: '_' + namespace + 'pending',
	keep: '_' + namespace + 'keep',
	undo: '_' + namespace + 'undo',
};

export function capabilities(host: NodeHost) {
	const methods = [extension.fork, extension.taskGraph, extension.goal];
	if (host.trusted() && host.options.write) {
		methods.push(extension.pending, extension.keep, extension.undo);
	}
	return { [namespace + 'agent']: { version: 1, methods } };
}

export function sessionParam(value: unknown): string {
	if (!value || typeof value !== 'object' || !('sessionId' in value) || typeof value.sessionId !== 'string' || !value.sessionId) {
		throw RequestError.invalidParams(undefined, 'Expected a sessionId.');
	}
	return value.sessionId;
}

function relativePath(value: unknown): value is string {
	return typeof value === 'string' && !/[:\\\u0000-\u001f]/.test(value)
		&& value.split('/').every(part => part && part !== '.' && part !== '..');
}

export function reviewParams(value: unknown) {
	const id = sessionParam(value);
	if (!value || typeof value !== 'object' || !('paths' in value) || !Array.isArray(value.paths)
		|| !value.paths.length || !value.paths.every(relativePath) || 'overwrite' in value) {
		throw RequestError.invalidParams(undefined, 'Expected pending workspace-relative paths. Overwrite is unavailable.');
	}
	return { id, paths: [...new Set(value.paths)] };
}

export function requireIdle(app: Harness, session: Session): void {
	if (session.cursor || hasActiveWork(session) || app.ctx.agent.isRunning(session.id)) {
		throw RequestError.invalidRequest(undefined, 'The session has unfinished work.');
	}
}

export function taskGraph(host: NodeHost, app: Harness, session: Session) {
	const { ctx } = app;
	const board = ctx.get('orchestrator')?.board(session);
	if (!board) {
		return { graph: null };
	}
	const graph = taskGraphViewOf(board, id => {
		const child = ctx.sessions.get(id);
		return child?.parentId === session.id ? child : undefined;
	});
	return { graph: JSON.parse(host.redactor.json(graph)) };
}

export function goalState(host: NodeHost, app: Harness, session: Session) {
	const goal = app.ctx.get('goals')?.get(session.id) ?? null;
	return { goal: goal ? JSON.parse(host.redactor.json(goal)) : null };
}

function checkpoints(host: NodeHost, app: Harness, session: Session) {
	const journal = app.ctx.get('checkpoints');
	if (!host.trusted() || !host.options.write || !journal || !app.ctx.settings.get(session).checkpoints) {
		throw RequestError.invalidRequest(undefined, 'Change review requires trusted workspace writes and checkpoints.');
	}
	return journal;
}

export async function pending(host: NodeHost, app: Harness, session: Session) {
	const journal = checkpoints(host, app, session);
	const workspace = host.workspace();
	const policy = app.ctx.agent.policyFor(session);
	const entries = await journal.entries(workspace, session.id);
	const paths: string[] = [];
	for (const path of new Set(entries.map(entry => entry.path))) {
		try {
			await guardPath(workspace, path, {
				access: 'read', sandboxMode: 'workspace-read',
				denyReadPaths: [...session.policy.denyReadPaths, ...policy.denyReadPaths],
			});
			paths.push(path);
		} catch {
			// A later policy or a new symlink may hide a previously journaled path.
		}
	}
	const { available, files } = await journal.pending(workspace, session.id, undefined, { paths, diff: false });
	return {
		available,
		files: files.map(({ path, created, deleted, changedOutside }) =>
			({ path: host.redactor.text(path), created, deleted, changedOutside })),
	};
}

/** Journal mutations cross the same policy and sandbox boundary as write_file. */
async function checkChanges(host: NodeHost, app: Harness, session: Session, paths: string[]) {
	requireIdle(app, session);
	const { ctx } = app;
	const tool = ctx.tools.get('write_file');
	for (const policy of [session.policy, ctx.agent.policyFor(session)]) {
		for (const path of paths) {
			const call = { id: randomUUID(), name: 'write_file', arguments: JSON.stringify({ path }) };
			const gate = gateCall(call, tool, policy, policy.rules ?? ctx.settings.rules(session), { sandbox: host.sandboxKind() });
			if (gate.decision === 'reject' || policy.approvalResponse === 'never' || !ctx.tools.isEnabled('write_file')) {
				throw RequestError.invalidRequest(undefined, 'The current write policy disallows review.');
			}
			await guardPath(host.workspace(), path, { ...policy, access: 'write' });
		}
	}
}

export async function review(
	host: NodeHost, app: Harness, session: Session, client: AgentContext,
	signal: AbortSignal, action: 'keep' | 'undo', paths: string[],
) {
	const journal = checkpoints(host, app, session);
	const workspace = host.workspace();
	await checkChanges(host, app, session, paths);
	const { files } = await journal.pending(workspace, session.id, undefined, { paths, diff: false });
	const names = new Set(files.map(file => file.path));
	if (paths.some(path => !names.has(path))) {
		throw RequestError.invalidParams(undefined, 'Every selected path must be pending.');
	}
	if (action === 'undo' && files.some(file => file.changedOutside)) {
		throw RequestError.invalidRequest(undefined, 'Undo would overwrite an external change.');
	}
	const selection = { paths: paths.map(path => host.redactor.text(path)) };
	const approved = await permit(client, session.id, {
		toolCallId: randomUUID(), kind: 'edit', status: 'pending',
		title: action === 'keep' ? 'Keep selected changes' : 'Undo selected changes',
		rawInput: selection,
	}, signal);
	signal.throwIfAborted();
	if (!approved) {
		throw RequestError.invalidRequest(undefined, 'Review was not approved.');
	}
	// A symlink or the file itself may have changed while the user was deciding.
	await checkChanges(host, app, session, paths);
	signal.throwIfAborted();
	if (action === 'undo') {
		await journal.undo(workspace, session.id, paths);
	} else {
		await journal.keep(workspace, session.id, paths);
	}
	return selection;
}
