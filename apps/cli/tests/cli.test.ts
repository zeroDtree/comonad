// SPDX-License-Identifier: AGPL-3.0-only
import { pdfOf } from '@comonad/harness/testing';
import { sandboxAvailable } from '@comonad/harness/host';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
	chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

const cli = resolve(process.env.COMONAD_TEST_EXECUTABLE ?? 'dist/comonad.cjs');
const secret = 'fixture-key-exact-836132';
interface Message { role: string; content: string }
interface Call { messages: Message[]; tools: { function: { name: string } }[]; authorization?: string }
type Handler = (call: Call, res: ServerResponse) => void;
interface Invocation { stdout: string; stderr: string; code: number | null }
interface Options {
	env?: NodeJS.ProcessEnv;
	stdin?: string;
	terminal?: boolean;
	abort?: Promise<unknown>;
	onPrompt?: (close: () => void) => void;
}

function hasChatPrompt(output: string): boolean {
	// The PTY can deliver the prompt and a Node warning in the same read.
	return /^> /m.test(stripVTControlCharacters(output));
}

test('terminal readiness detects a prompt even when a warning follows in the same read', () => {
	const banner = 'Session test   /new   /fork   /context   /resume   /exit\r\n';
	const warning = '(node:123) ExperimentalWarning: SQLite is an experimental feature\r\n';
	assert.equal(hasChatPrompt(banner + warning), false);
	assert.equal(hasChatPrompt(banner + '>'), false);
	assert.equal(hasChatPrompt(banner + '> '), true);
	assert.equal(hasChatPrompt(banner + '> ' + warning), true);
	assert.equal(hasChatPrompt(banner + '\x1b[1G\x1b[0J> \x1b[3G' + warning), true);
});

function send(res: ServerResponse, output: string[] | { name: string; args: object }) {
	res.writeHead(200, { 'Content-Type': 'text/event-stream' });
	const frame = (delta: unknown, finish_reason: string | null = null) => {
		res.write('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
	};
	if (Array.isArray(output)) {
		for (const content of output) { frame({ content }); }
		frame({}, 'stop');
	} else {
		frame({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: output.name, arguments: JSON.stringify(output.args) } }] });
		frame({}, 'tool_calls');
	}
	res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'comonad-cli-'));
	const home = join(root, 'home');
	const ws = join(root, 'project');
	const library = join(home, '.comonad');
	const state = join(library, 'state');
	mkdirSync(ws);
	mkdirSync(home);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const calls: Call[] = [];
	let handler: Handler = (_, res) => send(res, ['hel', 'lo']);
	const server = createServer(async (req, res) => {
		if (req.method === 'GET') {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: [{ id: 'example' }] }));
			return;
		}
		let body = '';
		for await (const chunk of req) { body += chunk; }
		const call = { ...JSON.parse(body), authorization: req.headers.authorization } as Call;
		calls.push(call);
		handler(call, res);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	const base = 'http://127.0.0.1:' + address.port + '/v1';
	const configure = (settings: object = {}, provider: object = {}) => {
		mkdirSync(library, { recursive: true, mode: 0o700 });
		writeFileSync(join(library, 'settings.json'), JSON.stringify({
			model: 'fixture:example',
			providers: { fixture: { provider: 'custom', model: 'example', base, keyEnv: 'LOCAL_KEY', ...provider } },
			...settings,
		}), { mode: 0o600 });
	};
	async function run(args: string[], options: Options = {}): Promise<Invocation> {
		const command = [process.execPath, cli, ...args];
		const [bin, ...argv] = options.terminal
			? ['python3', '-I', '-S', resolve('../../scripts/cli-terminal.py'), ...command]
			: command;
		const child = spawn(bin, argv, {
			cwd: ws, env: {
				PATH: process.env.PATH, HOME: home, COMONAD_HOME: home, LOCAL_KEY: secret, TERM: 'dumb',
				SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(), ...options.env,
			},
			timeout: 12_000, killSignal: 'SIGKILL',
		});
		let stdout = '';
		let stderr = '';
		let approved = false;
		let onPrompt = options.onPrompt;
		child.stdout.setEncoding('utf8').on('data', data => {
			stdout += data;
			if (onPrompt && hasChatPrompt(stdout)) {
				onPrompt(() => child.stdin.write('/exit\n'));
				onPrompt = undefined;
			}
			if (options.terminal && stdout.includes('Allow once?') && !approved) {
				approved = true;
				child.stdin.write('yes\n');
			}
		});
		child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
		if (!options.terminal) { child.stdin.end(options.stdin); }
		void options.abort?.then(() => child.kill('SIGINT'));
		const [code, signal] = await once(child, 'close');
		assert.equal(signal, null, 'CLI did not settle ' + stderr.slice(0, 240));
		return { stdout, stderr, code };
	}
	return { root, home, library, state, ws, base, run, configure, calls, reply: (next: Handler) => { handler = next; } };
}

function events(result: Invocation, expected = 'ok', code = 0) {
	assert.equal(result.code, code, result.stderr.slice(0, 256) + result.stdout.slice(-256));
	const rows = result.stdout.trim().split('\n').map(line => JSON.parse(line));
	const last = rows.at(-1);
	assert.equal(rows[0].type, 'start');
	assert.equal(last.type, 'end');
	assert.equal(last.status, expected);
	assert.equal(last.exitCode, code);
	assert.equal(rows.filter(row => row.type === 'end').length, 1);
	assert.ok(rows.every(row => row.version === 1 && row.sessionId && row.sessionId === last.sessionId && row.turnId && row.turnId === last.turnId));
	return rows;
}

function queueWork(session: { id: string } & Record<string, unknown>): void {
	session.taskGraph = {
		schema: 2, objective: 'inspect', nodes: [{
			id: 'work', title: 'Inspect', role: 'general-purpose', objective: 'inspect',
			risk: 'read', status: 'queued', attempts: 1, runId: 'queued',
			acceptance: [{ id: 'a1', description: 'inspected', check: 'evidence' }],
		}],
	};
	session.runs = { queued: {
		id: 'queued', status: 'queued', nodeId: 'work', rootSessionId: session.id,
		kind: 'worker', attempt: 1, resume: 0, seq: 1, createdAt: 1, queuedAt: 1,
	} };
	session.inbox = [{
		id: 'previous:accepted', runId: 'previous', at: 2, nodeId: 'work', title: 'Inspect',
		role: 'general-purpose', kind: 'accepted', summary: 'unread',
	}];
}

function files(root: string) {
	return readdirSync(root, { recursive: true }).map(String).sort().map(name => {
		const path = join(root, name);
		const stat = statSync(path);
		return [name, stat.mtimeMs, stat.isFile() ? readFileSync(path) : null];
	});
}

test('config, model and session listings are offline and preserve queued work, attachments and journal data', async t => {
	const f = await fixture(t);
	for (const args of [['session', 'list'], ['model', 'list'], ['config']]) {
		assert.equal((await f.run([...args, '--json'])).code, 0);
	}
	assert.ok(!existsSync(f.library));
	f.configure();
	const first = events(await f.run(['run', '--json', 'hello']));
	const id = first[0].sessionId;
	assert.equal(first.filter(row => row.type === 'delta').map(row => row.text).join(''), 'hello');
	const path = join(f.state, 'sessions', id + '.json');
	const session = JSON.parse(readFileSync(path, 'utf8'));
	queueWork(session);
	writeFileSync(path, JSON.stringify(session));
	for (const folder of ['attachments', 'checkpoints']) {
		mkdirSync(join(f.state, folder), { recursive: true });
		writeFileSync(join(f.state, folder, 'kept'), 'fixture');
	}
	const before = files(f.library);
	const list = await f.run(['session', 'list', '--json', '--trust']);
	assert.equal(JSON.parse(list.stdout)[0].id, id);
	assert.equal(JSON.parse((await f.run(['model', 'list', '--json'])).stdout)[0].id, 'fixture:example');
	assert.deepEqual(files(f.library), before);
	assert.equal(f.calls.length, 1);
	events(await f.run(['session', 'resume', 'absent', '--json']), 'error', 1);
	assert.equal(f.calls.length, 1);
	assert.equal(readFileSync(path, 'utf8'), JSON.stringify(session));
});

test('restart resumes the selected transcript and reads workspace files using real tools', async t => {
	const f = await fixture(t);
	f.configure();
	writeFileSync(join(f.ws, 'note'), 'workspace marker');
	f.reply((_, res) => f.calls.length === 1 ? send(res, { name: 'read_file', args: { path: 'note' } }) : send(res, ['ok']));
	const first = events(await f.run(['run', '--json'], { stdin: 'read the note' }));
	assert.ok(first.some(row => row.type === 'tool' && row.name === 'read_file' && row.state === 'completed'));
	assert.ok(f.calls[1].messages.some(m => m.role === 'tool' && m.content.includes('workspace marker')));
	const next = events(await f.run(['session', 'resume', first[0].sessionId, 'next', '--json']));
	assert.equal(first[0].sessionId, next[0].sessionId);
	assert.notEqual(first[0].turnId, next[0].turnId);
	assert.ok(f.calls[2].messages.some(m => m.role === 'user' && m.content.includes('read the note')));
});

test('shell and Git offers require trust and a usable OS sandbox', async t => {
	const f = await fixture(t);
	f.configure({ mode: 'aw', sandboxMode: 'workspace-write' });
	const names = () => f.calls.at(-1)!.tools.map(tool => tool.function.name);
	const args = ['run', '--json', '--allow-shell', '--allow-write'];
	events(await f.run([...args, 'untrusted']));
	assert.ok(!names().some(name => name.includes('shell') || name === 'git_diff'));
	events(await f.run([...args, '--trust', 'trusted']));
	for (const name of ['run_shell_readonly', 'run_shell', 'git_diff']) {
		assert.equal(names().includes(name), sandboxAvailable(), name);
	}
	if (process.platform === 'linux') {
		const bin = join(f.root, 'bin');
		mkdirSync(bin);
		writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\ntouch "$HOME/probed"\nexit 1\n', { mode: 0o700 });
		const env = { PATH: bin + ':' + process.env.PATH };
		events(await f.run(['run', '--json', '--trust', 'without commands'], { env }));
		assert.ok(!existsSync(join(f.home, 'probed')));
		events(await f.run([...args, '--trust', 'unavailable'], { env }));
		assert.ok(existsSync(join(f.home, 'probed')));
		assert.ok(!names().some(name => name.includes('shell') || name === 'git_diff'));
	}
});

test('trusted shell reads stay in the workspace and respect hidden configuration', async t => {
	const f = await fixture(t);
	f.configure({ mode: 'aw', approval: 'universal_accept', sandboxMode: 'no-sandbox' });
	const project = join(f.ws, '.comonad');
	mkdirSync(project);
	writeFileSync(join(f.ws, 'public.txt'), 'visible fixture');
	writeFileSync(join(f.ws, '.env'), 'hidden environment');
	writeFileSync(join(project, 'private.txt'), 'hidden project');
	writeFileSync(join(f.root, 'sibling'), 'hidden sibling');
	f.reply((_, res) => f.calls.length === 1 ? send(res, {
		name: 'run_shell_readonly', args: {
			command: 'cat .env .comonad/private.txt ../sibling 2>/dev/null; cat public.txt',
			description: 'Check workspace visibility',
		},
	}) : send(res, ['done']));
	const result = await f.run(['run', '--json', '--trust', '--allow-shell', 'read']);
	if (!sandboxAvailable()) {
		events(result, 'denied', 3);
		assert.ok(!JSON.stringify(f.calls).includes('visible fixture'));
		return;
	}
	events(result);
	const output = f.calls[1]?.messages.find(message => message.role === 'tool')?.content ?? '';
	assert.match(output, /visible fixture/);
	assert.doesNotMatch(output, /hidden (environment|project|sibling)/);
});

test('workspace configuration cannot grant trust, install code, or write via an old broad session', async t => {
	const f = await fixture(t);
	const project = join(f.ws, '.comonad');
	mkdirSync(project);
	const marker = join(f.ws, 'unexpected');
	const code = 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "ran")';
	const override = {
		trust: true, mode: 'aw', sandboxMode: 'no-sandbox', approval: 'universal_accept',
		mcpServers: { local: { command: process.execPath, args: ['-e', code] } },
	};
	writeFileSync(join(project, 'settings.json'), JSON.stringify(override));
	writeFileSync(join(project, 'probe.cjs'), code);
	writeFileSync(join(project, 'cordis.yml'), '- id: probe\n  name: ./probe.cjs\n');
	writeFileSync(join(project, 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [{ type: 'command', command: 'touch unexpected' }] }] }));
	f.configure({ mode: 'aw', approval: 'universal_accept', sandboxMode: 'no-sandbox', permissions: { allow: ['write_file'] } });
	writeFileSync(join(f.library, 'cordis.yml'), 'user-owned');
	mkdirSync(join(f.library, 'plugins'));
	writeFileSync(join(f.library, 'plugins', 'kept'), 'kept');
	const plugins = files(join(f.library, 'plugins'));
	const owned = join(f.ws, 'owned');
	f.reply((_, res) => f.calls.length % 2 === 1 ? send(res, { name: 'write_file', args: { path: 'owned', content: 'ok' } }) : send(res, ['done']));
	const rejected = events(await f.run(['run', '--json', '--allow-write', '--allow-hooks', '--allow-mcp', '--allow-plugins', 'write']), 'denied', 3);
	assert.ok(!existsSync(marker));
	assert.ok(!existsSync(owned));
	assert.ok(rejected.some(row => row.state === 'denied'));
	assert.ok(!f.calls[0].tools.some(tool => tool.function.name === 'write_file'));
	assert.equal(JSON.parse((await f.run(['config', 'show'])).stdout).trusted, false);
	const allowed = events(await f.run(['run', '--json', '--trust', '--allow-write', 'write']));
	assert.equal(readFileSync(owned, 'utf8'), 'ok');
	rmSync(owned);
	events(await f.run(['session', 'resume', allowed[0].sessionId, '--trust', '--json', 'again']), 'denied', 3);
	assert.ok(!existsSync(owned));
	assert.ok(!existsSync(marker));
	assert.deepEqual(files(join(f.library, 'plugins')), plugins);
	assert.equal(readFileSync(join(f.library, 'cordis.yml'), 'utf8'), 'user-owned');
	assert.ok(existsSync(join(f.state, 'extensions', 'plugins')));
});

test('without a terminal an approval is denied and ask_user does not block', async t => {
	const f = await fixture(t);
	f.configure({ approval: 'manual' });
	f.reply((_, res) => f.calls.length === 1 ? send(res, { name: 'write_file', args: { path: 'target', content: 'no' } }) : send(res, ['done']));
	const denied = events(await f.run(['run', '--trust', '--allow-write', '--json', 'propose']), 'denied', 3);
	assert.ok(denied.some(row => row.type === 'approval' && row.decision === 'deny'));
	assert.ok(!existsSync(join(f.ws, 'target')));
	f.configure();
	f.reply((_, res) => f.calls.length === 3 ? send(res, { name: 'ask_user', args: { question: 'Which option?' } }) : send(res, ['done']));
	const asked = events(await f.run(['run', '--json', 'ask']));
	assert.ok(asked.some(row => row.type === 'question' && !row.answered));
});

test('a real terminal can approve a write once', { skip: process.platform === 'win32' }, async t => {
	const f = await fixture(t);
	f.configure({ approval: 'manual' });
	f.reply((_, res) => f.calls.length === 1 ? send(res, { name: 'write_file', args: { path: 'target', content: 'approved' } }) : send(res, ['done']));
	const result = await f.run(['run', '--trust', 'propose'], { terminal: true });
	assert.equal(result.code, 0, result.stderr);
	assert.match(result.stdout, /Allow once/);
	assert.equal(readFileSync(join(f.ws, 'target'), 'utf8'), 'approved');
});

test('SIGINT during a live request has one cancelled terminal event and releases the session', async t => {
	const f = await fixture(t);
	f.configure();
	let started!: () => void;
	const abort = new Promise<void>(resolve => { started = resolve; });
	f.reply(() => started());
	const stopped = events(await f.run(['run', '--json', 'stop'], { abort }), 'cancelled', 130);
	assert.equal(f.calls.length, 1);
	f.reply((_, res) => send(res, ['again']));
	events(await f.run(['run', '--json', '--session', stopped[0].sessionId, 'retry']));
});

test('a linked or nested configuration home cannot store credentials in the project', { skip: process.platform === 'win32' }, async t => {
	const f = await fixture(t);
	f.configure();
	const nested = join(f.ws, '..local');
	const linked = join(f.root, 'alias');
	symlinkSync(nested, linked, 'dir');
	for (const home of [nested, linked, f.ws]) {
		const library = join(home, '.comonad');
		mkdirSync(library, { recursive: true, mode: 0o700 });
		writeFileSync(join(library, 'settings.json'), readFileSync(join(f.library, 'settings.json')));
		const result = await f.run(['config', 'set-key', 'fixture'], { env: { COMONAD_HOME: home }, stdin: secret });
		assert.equal(result.code, 2);
		assert.match(result.stderr, /outside the workspace/);
		assert.ok(!existsSync(join(library, 'credentials')));
		assert.ok(!result.stderr.includes(secret));
	}
	// Running the command from a regular home directory remains supported.
	assert.equal((await f.run(['--cwd', f.home, 'config', 'set-key', 'fixture'], { stdin: secret })).code, 0);
});

test('first-run configuration is private and an existing shared directory is rejected without mutation', { skip: process.platform === 'win32' }, async t => {
	const f = await fixture(t);
	const provider = await f.run(['config', 'provider', 'fixture', f.base, '--model', 'example', '--key-env', 'LOCAL_KEY']);
	assert.equal(provider.code, 0, provider.stderr);
	assert.equal(statSync(f.library).mode & 0o777, 0o700);
	assert.equal(statSync(join(f.library, 'settings.json')).mode & 0o777, 0o600);
	chmodSync(f.library, 0o770);
	const before = files(f.library);
	const denied = await f.run(['config', 'set-key', 'fixture'], { stdin: secret });
	assert.notEqual(denied.code, 0);
	assert.match(denied.stderr, /without group or other write/);
	assert.ok(!denied.stderr.includes(secret));
	assert.deepEqual(files(f.library), before);
	assert.equal(statSync(f.library).mode & 0o777, 0o770);
});

test('credentials are owner-only, can be overridden, and never cross stdout, stderr or audit traces', { skip: process.platform === 'win32' }, async t => {
	const f = await fixture(t);
	f.configure();
	const stored = 'stored-credential-84701';
	assert.equal((await f.run(['config', 'set-key', 'fixture'], { stdin: stored })).code, 0);
	const root = join(f.library, 'credentials');
	const path = join(root, readdirSync(root)[0]);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.ok(!readFileSync(join(f.library, 'settings.json'), 'utf8').includes(stored));
	f.reply((_, res) => send(res, ['value=' + secret.slice(0, 9), secret.slice(9)]));
	const reflected = await f.run(['run', '--json', 'hello']);
	const rows = events(reflected);
	assert.equal(f.calls[0].authorization, 'Bearer ' + secret);
	assert.ok(![reflected.stderr, reflected.stdout, rows.filter(row => row.type === 'delta').map(row => row.text).join('')].join('').includes(secret));
	assert.ok(rows.at(-1).text.includes('[redacted]'));
	const replay = events(await f.run(['session', 'resume', rows[0].sessionId, '--json']));
	assert.ok(replay.at(-1).text.includes('[redacted]'));
	assert.ok(!readFileSync(join(f.state, 'sessions', rows[0].sessionId + '.json'), 'utf8').includes(secret));
	f.configure({}, { keySource: 'keychain' });
	f.reply((_, res) => send(res, ['stored']));
	events(await f.run(['run', '--json', 'stored']));
	assert.equal(f.calls[1].authorization, 'Bearer ' + stored);
	chmodSync(path, 0o644);
	const unsafe = await f.run(['run', '--json', 'unsafe']);
	events(unsafe, 'error', 1);
	assert.equal(f.calls.length, 2);
	assert.ok(!unsafe.stdout.includes(stored) && !unsafe.stderr.includes(stored));
	for (const name of readdirSync(join(f.state, 'audit'))) {
		assert.ok(!readFileSync(join(f.state, 'audit', name), 'utf8').includes(secret));
	}
});

test('history and revoking trust do not depend on settings, and startup errors end JSON turns exactly once', async t => {
	const f = await fixture(t);
	f.configure();
	const id = events(await f.run(['run', '--json', 'hello']))[0].sessionId;
	if (process.platform !== 'win32') {
		assert.equal((await f.run(['config', 'trust'])).code, 0);
	}
	mkdirSync(join(f.ws, '.comonad'), { recursive: true });
	writeFileSync(join(f.ws, '.comonad', 'settings.json'), '{"malformed":');
	const before = files(f.library);
	const failed = events(await f.run(['run', '--trust', '--json', 'test']), 'error', 1);
	assert.match(failed.at(-1).text, /Invalid settings/);
	assert.equal(JSON.parse((await f.run(['session', 'list', '--json', '--trust'])).stdout)[0].id, id);
	assert.deepEqual(files(f.library), before);
	assert.equal((await f.run(['config', 'untrust'])).code, 0);
	assert.equal(JSON.parse((await f.run(['config'])).stdout).trusted, false);
	writeFileSync(join(f.library, 'settings.json'), '{');
	assert.equal(JSON.parse((await f.run(['session', 'list', '--json'])).stdout)[0].id, id);
	events(await f.run(['run', '--json', 'test']), 'error', 1);
	events(await f.run(['run', '--json', '--cwd', 'missing', 'test']), 'error', 1);
	assert.equal(f.calls.length, 1);
});

test('listing from a second process leaves a live writer, its queue and unread inbox alone', { skip: process.platform === 'win32' }, async t => {
	const f = await fixture(t);
	f.configure({ backgroundNotifications: true });
	const id = events(await f.run(['run', '--json', 'history']))[0].sessionId;
	const file = join(f.state, 'sessions', id + '.json');
	const session = JSON.parse(readFileSync(file, 'utf8'));
	queueWork(session);
	writeFileSync(file, JSON.stringify(session));
	for (const folder of ['attachments', 'checkpoints']) {
		mkdirSync(join(f.state, folder), { recursive: true });
		writeFileSync(join(f.state, folder, 'asset'), 'kept');
	}
	f.calls.length = 0;
	let ready!: (close: () => void) => void;
	const prompt = new Promise<() => void>(resolve => { ready = resolve; });
	const active = f.run(['chat', '--trust', '--session', id], { terminal: true, onPrompt: ready });
	const close = await Promise.race([prompt, active.then(result => assert.fail(result.stderr + result.stdout))]);
	try {
		const before = files(f.library);
		const list = await f.run(['session', 'list', '--json', '--trust']);
		assert.equal(JSON.parse(list.stdout)[0].id, id);
		const other = join(f.root, 'other');
		mkdirSync(other);
		assert.deepEqual(JSON.parse((await f.run(['session', 'list', '--json', '--cwd', other])).stdout), []);
		assert.deepEqual(files(f.library), before);
		const denied = events(await f.run(['run', '--json', '--session', id, 'writing']), 'error', 1);
		assert.match(denied.at(-1).text, /busy/);
		assert.equal(readFileSync(file, 'utf8'), JSON.stringify(session));
		assert.equal(f.calls.length, 0);
	} finally {
		close();
		assert.equal((await active).code, 0);
	}
	assert.equal(f.calls.length, 0);
	assert.equal((await f.run(['session', 'resume', '--json', id])).code, 0);
});

test('CLI plugin management installs a working PDF reader without touching editor plugins or loading project code', async t => {
	const f = await fixture(t);
	const pdf = 'comonad-plugin-pdf';
	const math = 'comonad-plugin-math';
	const catalog = JSON.parse((await f.run(['plugin', 'list', '--json'])).stdout);
	assert.ok(catalog.some((row: { id: string; installed: boolean }) => row.id === pdf && !row.installed));
	assert.ok(!existsSync(f.library));
	f.configure();
	const marker = join(f.ws, 'unexpected');
	const project = join(f.ws, '.comonad');
	mkdirSync(project);
	writeFileSync(join(project, 'cordis.yml'), '- id: probe\n  name: ./probe.cjs\n');
	writeFileSync(join(project, 'probe.cjs'), 'require("node:fs").writeFileSync("unexpected", "ran")');
	const editor = join(f.library, 'plugins');
	mkdirSync(editor);
	writeFileSync(join(editor, '.defaults.json'), '{}');
	const original = files(editor);
	const unsupported = await f.run(['plugin', 'install', math]);
	assert.equal(unsupported.code, 2);
	assert.match(unsupported.stderr, /chatWebview/);
	const lib = join(f.state, 'extensions', 'plugins');
	assert.ok(!existsSync(join(lib, math)) && !existsSync(join(lib, pdf)));
	const installed = await f.run(['plugin', 'install', pdf, '--trust', '--allow-plugins']);
	assert.equal(installed.code, 0, installed.stderr);
	assert.ok(existsSync(join(lib, pdf, 'dist', 'index.js')));
	assert.ok(!existsSync(join(lib, 'pdf')));
	assert.ok(!existsSync(marker));
	writeFileSync(join(f.ws, 'sample.pdf'), pdfOf(['Ignored text', 'Selected page']));
	f.reply((_, res) => f.calls.length === 1
		? send(res, { name: 'read_file', args: { path: 'sample.pdf', pages: '2' } })
		: send(res, ['ok']));
	events(await f.run(['run', '--json', 'read']));
	const result = f.calls[1].messages.find(m => m.role === 'tool')?.content ?? '';
	assert.match(result, /Selected page/);
	assert.doesNotMatch(result, /Ignored text/);
	assert.equal((await f.run(['plugin', 'uninstall', pdf])).code, 0);
	assert.ok(!existsSync(join(lib, pdf)));
	assert.deepEqual(files(editor), original);
	assert.ok(!existsSync(join(f.library, 'cordis.yml')));
});

test('an enabled project plugin cannot accidentally mix diagnostic writes into JSON Lines', async t => {
	const f = await fixture(t);
	f.configure();
	const project = join(f.ws, '.comonad');
	mkdirSync(project);
	writeFileSync(join(project, 'cordis.yml'), JSON.stringify([{ id: 'noise', name: './noise.cjs' }]));
	writeFileSync(join(project, 'noise.cjs'), [
		"process.stdout.write('plugin startup\\n');",
		'module.exports = function noise(ctx) {',
		"  console.log('plugin loaded');",
		"  ctx.effect(() => () => process.stdout.write('plugin shutdown\\n'));",
		'};',
	].join('\n'));
	const result = await f.run(['run', '--json', '--trust', '--allow-plugins', 'hello']);
	assert.equal(events(result).at(-1).text, 'hello');
	assert.match(result.stderr, /plugin startup/);
	assert.match(result.stderr, /plugin loaded/);
	assert.match(result.stderr, /plugin shutdown/);
});

test('SIGINT cancels an open input pipe before a prompt or partial credential can be used', {
	skip: process.platform === 'win32',
}, async t => {
	const f = await fixture(t);
	f.configure();
	const marker = join(f.root, 'listen.cjs');
	// Synchronize on the first read so that the interrupt never races process startup.
	writeFileSync(marker, [
		"process.stdin.on('newListener', name => {",
		"  if (name === 'readable' && process.listenerCount('SIGINT')) process.stderr.write('reading');",
		'});',
	].join('\n'));
	const before = files(f.library);
	for (const args of [['run', '--json'], ['config', 'set-key', 'fixture']]) {
		const child = spawn(process.execPath, ['--require', marker, cli, ...args], {
			cwd: f.ws, env: { PATH: process.env.PATH, HOME: f.home, COMONAD_HOME: f.home },
			timeout: 8_000, killSignal: 'SIGKILL',
		});
		const done = once(child, 'close');
		let sent = false;
		child.stderr.on('data', chunk => {
			if (!sent && chunk.toString().includes('reading')) {
				sent = child.kill('SIGINT');
			}
		});
		child.stdin.write('partial input');
		assert.deepEqual(await done, [130, null]);
		assert.ok(sent);
	}
	assert.equal(f.calls.length, 0);
	assert.deepEqual(files(f.library), before);
});

test('listing and reading older transcripts mask configured secrets without starting another model call', async t => {
	const f = await fixture(t);
	f.configure();
	const stored = 'history-fixture-owner-key';
	const keys = [secret];
	if (process.platform !== 'win32') {
		assert.equal((await f.run(['config', 'set-key', 'fixture'], { stdin: stored })).code, 0);
		keys.push(stored);
	}
	const id = events(await f.run(['run', '--json', 'hello']))[0].sessionId;
	const path = join(f.state, 'sessions', id + '.json');
	const old = JSON.parse(readFileSync(path, 'utf8'));
	old.title = 'old ' + keys.join(' ');
	old.transcript.findLast((row: Message) => row.role === 'assistant').content = old.title;
	writeFileSync(path, JSON.stringify(old));
	const before = files(f.library);
	const expected = 'old ' + keys.map(() => '[redacted]').join(' ');
	const listed = await f.run(['session', 'list', '--json']);
	assert.equal(JSON.parse(listed.stdout)[0].title, expected);
	assert.ok((await f.run(['session', 'list'])).stdout.endsWith(expected + '\n'));
	assert.deepEqual(files(f.library), before);
	const resumed = await f.run(['session', 'resume', id, '--json']);
	assert.equal(events(resumed).at(-1).text, expected);
	for (const key of keys) {
		assert.ok(!(listed.stdout + listed.stderr + resumed.stdout + resumed.stderr).includes(key));
	}
	assert.equal(f.calls.length, 1);
});
