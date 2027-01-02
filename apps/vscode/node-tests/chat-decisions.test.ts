// SPDX-License-Identifier: AGPL-3.0-only
// Run from apps/vscode with node ../../scripts/test-node.mjs node-tests.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import type { ApprovalRequest } from '@comonad/harness';
import type { ChatGuestMessage, ChatHostMessage } from '@comonad/ui-chat/shared/chat-protocol';

const app = createRequire(join(process.cwd(), 'package.json'));
const { buildSync } = app('esbuild') as typeof import('esbuild');
function moduleFor(entry: string, vscode: object) {
	const source = buildSync({
		entryPoints: ['src/ui/' + entry + '.ts'], bundle: true, format: 'cjs', platform: 'node',
		packages: 'external', write: false,
	}).outputFiles[0].text;
	const target: { exports?: any } = {};
	compileFunction(source, ['require', 'module'])((id: string) => id === 'vscode' ? vscode : app(id), target);
	return target.exports;
}

function fixture() {
	let active = 'first';
	const listeners = new Map<string, (...args: any[]) => any>();
	const receive: ((msg: ChatGuestMessage) => void)[] = [];
	const messages: ChatHostMessage[][] = [[], []];
	let provider: { resolveWebviewView(view: object): void };
	const shell = {
		Uri: { file: (fsPath: string) => ({ fsPath }), joinPath: () => 'panel:' },
		commands: { registerCommand: () => ({}), executeCommand: () => {} },
		workspace: { registerTextDocumentContentProvider: () => ({}) },
		window: {
			registerWebviewViewProvider: (_id: string, impl: typeof provider) => { provider = impl; },
		},
	};
	const { chatPanel } = moduleFor('chat-panel', shell);
	chatPanel({
		host: { resourceRoot: process.cwd(), home: () => process.cwd() },
		plugin() {}, get() {}, effect(start: () => void) { start(); },
		on(event: string, listener: (...args: any[]) => any) { listeners.set(event, listener); },
		sessions: { active: () => ({ id: active }), isActive: (id: string) => active === id },
		log: { message: assert.fail },
	});
	for (const out of messages) {
		provider!.resolveWebviewView({
			onDidDispose() {}, onDidChangeVisibility() {},
			webview: {
				asWebviewUri: (uri: string) => uri,
				onDidReceiveMessage: (listener: (message: ChatGuestMessage) => void) => receive.push(listener),
				postMessage: (message: ChatHostMessage) => out.push(structuredClone(message)),
			},
		});
	}
	const ask = (kind: 'approval' | 'question', details: object) =>
		listeners.get(kind + '/request')!({ sessionId: 'first', surface: 'panel', ...details });
	const latest = (type: string, panel = 0) => messages[panel]!.findLast(message => message.type === type);
	const emit = (event: string, ...args: any[]) => listeners.get(event)?.(...args);
	return { receive, ask, latest, emit, activate: (chat: string) => { active = chat; } };
}

const approval = (): ApprovalRequest => ({
	sessionId: 'first',
	surface: 'panel',
	calls: [
		{ id: 'one', name: 'read_file', arguments: '{"path":"notes"}' },
		{ id: 'two', name: 'read_file', arguments: '{"path":"other"}' },
	],
	reason: 'manual',
	remember: { rule: 'read_file(notes)', callNumbers: [1] },
	signal: new AbortController().signal,
});

test('a decision belongs to the visible chat, resolves once and retires both panels', async () => {
	const { receive, ask, latest, activate } = fixture();
	const result = ask('approval', approval());
	const item = latest('approval')!;
	assert.equal(item.rule, 'read_file(notes)');
	assert.match(item.ruleHint, /all 2 calls/);
	assert.match(item.ruleHint, /matches #1\./);
	assert.equal(latest('approval', 1)?.id, item.id);
	assert.deepEqual(latest('decision-counts')?.waiting, { first: { approvals: 1, questions: 0 } });
	const choice = { type: 'approve', id: item.id, sessionId: 'first', decision: 'always' } as const;
	activate('another');
	receive[0]!(choice);
	activate('first');
	receive[1]!({ ...choice, sessionId: 'another' });
	assert.equal(latest('approval-withdraw'), undefined);
	receive[0]!(choice);
	receive[1]!({ ...choice, decision: 'deny' });
	assert.equal(await result, 'always');
	assert.equal(latest('approval-withdraw', 1)?.decision, 'always');
	assert.deepEqual(latest('decision-counts')?.waiting, {});
});

test('a failed wake shows its error only in the chat it belongs to', () => {
	const { emit, latest, activate } = fixture();
	emit('runs/wake-failed', 'first', 'Error: fetch failed');
	assert.equal(latest('notice')?.text, 'Error: fetch failed');
	assert.equal(latest('notice', 1)?.text, 'Error: fetch failed', 'both views of the active chat report it');
	activate('another');
	emit('runs/wake-failed', 'first', 'Error: stale chat');
	assert.equal(latest('notice')?.text, 'Error: fetch failed', 'an inactive chat posts nothing');
	emit('runs/wake-failed', 'another', 'Error: visible chat');
	assert.equal(latest('notice')?.text, 'Error: visible chat', 'the newly active chat receives its own error');
});

test('a background question shares counts only, and an abort drops its pending entry', async () => {
	const { ask, latest } = fixture();
	const controller = new AbortController();
	const result = ask('question', { sessionId: 'other', question: 'Choose?', signal: controller.signal });
	assert.equal(latest('question'), undefined);
	assert.deepEqual(latest('decision-counts')?.waiting, { other: { approvals: 0, questions: 1 } });
	controller.abort();
	assert.deepEqual(await result, []);
	assert.deepEqual(latest('decision-counts', 1)?.waiting, {});
	assert.equal(latest('question-withdraw')?.ids.length, 1);
});

test('a typed answer and a concurrent approval independently release their own counts', async () => {
	const { receive, ask, latest } = fixture();
	const controller = new AbortController();
	const result = ask('question', { question: 'Choose?', signal: controller.signal });
	const gate = ask('approval', { ...approval(), signal: controller.signal });
	assert.deepEqual(latest('decision-counts')?.waiting, { first: { approvals: 1, questions: 1 } });
	const message = { type: 'answer', id: latest('question')!.id, answers: [], manual: 'typed answer' } as const;
	receive[0]!({ ...message, sessionId: 'another' });
	assert.equal(latest('question-withdraw'), undefined);
	receive[1]!({ ...message, sessionId: 'first' });
	assert.deepEqual(await result, ['typed answer']);
	assert.equal(latest('question-withdraw')?.answered, true);
	assert.deepEqual(latest('decision-counts')?.waiting, { first: { approvals: 1, questions: 0 } });
	controller.abort();
	assert.equal(await gate, 'deny');
	assert.deepEqual(latest('decision-counts')?.waiting, {});
});

test('no panel or native action can remember an unsupported rule on resume', async () => {
	const { receive, ask, latest } = fixture();
	const request = { ...approval(), remember: undefined };
	const result = ask('approval', request);
	receive[0]!({ type: 'approve', id: latest('approval')!.id, sessionId: 'first', decision: 'always' });
	assert.equal(await result, 'deny');
	let offered: string[] = [];
	const { approvalDialog } = moduleFor('approval-dialog', {
		window: { showWarningMessage: (_: string, _options: object, ...choices: string[]) => {
			offered = choices;
			return 'Allow and remember in this chat';
		} },
	});
	assert.equal(await approvalDialog(request), 'deny');
	assert.deepEqual(offered, ['Allow once', 'Deny']);
	assert.equal(await approvalDialog(approval()), 'always');
	assert.ok(offered.includes('Allow and remember in this chat'));
});
