// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createHarness, LocalExecutionHost, type HostAccess, type ToolContext } from '../src';
import { issueAuthorization } from '../src/lib/authorization';
import { brokerFromEnv } from '../src/lib/broker-client';
import { sandboxAvailable, sandboxNested } from '../src/lib/sandbox';
import { fakeHost, useFakeModel, waitFor } from '../src/testing';

const limits: HostAccess = {
	capabilities: ['ro', 'rw', 'ro_plan', 'rw_plan', 'shell_ro', 'shell_rw', 'shell_test'],
	network: false, denyReadPaths: ['private', '.env'], hooks: false, mcp: false, projectPlugins: false,
	allows: tool => tool.name !== 'stop_shell',
};

async function fixture(t: TestContext, access: HostAccess = limits) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'execution-')));
	const workspace = join(root, 'work');
	mkdirSync(workspace);
	const execution = new LocalExecutionHost();
	const host = Object.assign(fakeHost(root, {
		mode: 'aw', approval: 'universal_accept', checkpoints: true, sandboxMode: 'no-sandbox', network: true,
		model: 'test:fake',
		providers: { test: { provider: 'custom', base: 'http://127.0.0.1:1', model: 'fake', protocol: 'openai-chat' } },
	}, workspace), { execution, access, scratchRoot: join(root, 'tmp') });
	const harness = await createHarness({ host });
	t.after(async () => {
		await harness.dispose();
		rmSync(root, { recursive: true, force: true });
	});
	const { ctx } = harness;
	const sessionId = 'tools';
	const batch = 0;
	const signal = new AbortController().signal;
	const invoke = (name: string, args: object, overrides: Partial<ToolContext> = {}) =>
		ctx.tools.invoke({ id: 'call', name, arguments: JSON.stringify(args) }, {
			sessionId, batch, workspace, signal, tasks: ctx.tasks, log: () => {}, ask: async () => [], todos: () => [],
			authorization: issueAuthorization({ sessionId, batch, callIds: ['call'] }),
			policy: {
				...ctx.agent.policyFor(), workMode: name.includes('plan') ? 'plan' : 'aw', capabilities: [...limits.capabilities],
				sandboxMode: 'no-sandbox', workingDirectory: root, network: true, denyReadPaths: ['local.txt'],
			},
			...overrides,
		});
	return { execution, workspace, root, harness, invoke, signal };
}

test('dispatch authorizes each call and binds only the trusted host after checking paths', async t => {
	const { execution, workspace, invoke } = await fixture(t, { ...limits, capabilities: ['ro'] });
	writeFileSync(join(workspace, 'visible'), 'on disk');
	const fake = t.mock.method(execution, 'read', async () => Buffer.from('from host'));
	const write = t.mock.method(execution, 'write');
	const stat = t.mock.method(execution, 'lstat');
	const caller = new LocalExecutionHost();
	const wrong = t.mock.method(caller, 'read');
	const denied = await invoke('read_file', { path: 'visible' }, { authorization: undefined });
	assert.match(denied.content, /not authorized/);
	assert.equal((await invoke('write_file', { path: 'visible', content: 'changed' })).isError, true);
	for (const path of ['.env', 'private/file.txt', 'local.txt', '../outside']) {
		assert.equal((await invoke('read_file', { path })).isError, true, path);
	}
	assert.equal(stat.mock.callCount(), 0);
	assert.equal(fake.mock.callCount(), 0);
	assert.equal(write.mock.callCount(), 0);
	const result = await invoke('read_file', { path: 'visible' }, { execution: caller });
	assert.equal(result.content, 'from host');
	assert.equal(fake.mock.calls[0]?.arguments[0], join(workspace, 'visible'));
	assert.equal(wrong.mock.callCount(), 0);
	assert.equal(readFileSync(join(workspace, 'visible'), 'utf8'), 'on disk');
});

test('find, grep, directory listings and line windows use host I/O and skip denied subtrees', async t => {
	const { execution, workspace, invoke } = await fixture(t);
	const list = t.mock.method(execution, 'list');
	const read = t.mock.method(execution, 'read');
	const lines = t.mock.method(execution, 'lines');
	mkdirSync(join(workspace, 'src', 'private'), { recursive: true });
	writeFileSync(join(workspace, '.gitignore'), 'ignored.txt\n');
	writeFileSync(join(workspace, 'src', 'ignored.txt'), 'sample');
	writeFileSync(join(workspace, 'src', 'private', 'file.txt'), 'sample');
	writeFileSync(join(workspace, 'src', 'note.txt'), 'a\r\nsample\r\nc\n');
	assert.doesNotMatch((await invoke('list_dir', { path: 'src' })).content, /private/);
	assert.equal((await invoke('find_files', { glob: '**/*.txt' })).content, 'src/note.txt');
	assert.equal((await invoke('grep_files', { path: 'src', pattern: 'sample' })).content, `${join('src', 'note.txt')}:2:sample`);
	assert.equal((await invoke('read_file', { path: 'src/note.txt', startLine: 2, lines: 1 })).content, '2\tsample\n[...more lines]');
	assert.equal(lines.mock.callCount(), 1);
	assert.ok(list.mock.callCount() > 1);
	assert.ok(read.mock.callCount() > 1);
	for (const call of [...list.mock.calls, ...read.mock.calls]) {
		assert.doesNotMatch(relative(workspace, call.arguments[0]), /[/\\]private(?:[/\\]|$)|ignored\.txt$/);
	}
});

test('file and plan writes share the journal lock and only successful creation grants provenance', async t => {
	const { execution, workspace, invoke } = await fixture(t);
	const order: string[] = [];
	const io = new LocalExecutionHost();
	const options: Partial<ToolContext> = {
		edit: async (path, write) => {
			assert.ok(path.startsWith(workspace));
			order.push('lock');
			await write();
			order.push('unlock');
		},
		noteCreated: () => order.push('created'),
		noteCreatedDir: () => order.push('dir'),
	};
	t.mock.method(execution, 'write', async (...args: Parameters<typeof io.write>) => {
		order.push('write');
		await io.write(...args);
	});
	t.mock.method(execution, 'read', async (...args: Parameters<typeof io.read>) => {
		order.push('read');
		return io.read(...args);
	});
	const path = 'src/note.txt';
	const name = 'work.md';
	for (const [tool, args] of [['write_file', { path, content: 'a' }], ['write_plan', { name, content: 'a' }]] as const) {
		const result = await invoke(tool, args, options);
		assert.equal(result.isError, false, result.content);
		assert.deepEqual(order.splice(0), ['lock', 'write', 'dir', 'created', 'unlock']);
	}
	const edit = { old: 'a', new: '$&' };
	for (const [tool, args] of [['edit_text', { path, ...edit }], ['edit_plan', { name, edits: [edit] }]] as const) {
		const result = await invoke(tool, args, options);
		assert.equal(result.isError, false, result.content);
		assert.deepEqual(order.splice(0), ['lock', 'read', 'write', 'unlock']);
	}
	assert.equal(readFileSync(join(workspace, path), 'utf8'), '$&');
	assert.equal((await invoke('read_plan', { name })).content, '$&');
	assert.equal((await invoke('list_plans', {})).content, name);
	order.length = 0;
	t.mock.method(execution, 'write', async () => { throw new Error('write failed'); });
	assert.match((await invoke('write_file', { path: 'new/file', content: 'x' }, options)).content, /write failed/);
	assert.deepEqual(order, ['lock']);
});

test('a real turn records and undoes a host write using the session checkpoint', async t => {
	const { harness, workspace, execution } = await fixture(t);
	const session = harness.createSession();
	const write = t.mock.method(execution, 'write');
	const file = join(workspace, 'note.txt');
	writeFileSync(file, 'before');
	let calls = 0;
	useFakeModel(harness, {
		async chat() {
			if (calls++ === 0) {
				const call = { id: 'edit', name: 'write_file', arguments: '{"path":"note.txt","content":"after"}' };
				return { message: { role: 'assistant', content: '', toolCalls: [call] }, toolCalls: [call] };
			}
			return { message: { role: 'assistant', content: 'done' } };
		},
	});
	const result = await harness.runTurn({ sessionId: session.id, text: 'change the note' });
	assert.equal(write.mock.callCount(), 1, result.text);
	assert.equal(readFileSync(file, 'utf8'), 'after');
	const { checkpoints } = harness.ctx;
	assert.deepEqual((await checkpoints.pending(workspace, session.id)).files.map(file => file.path), ['note.txt']);
	await checkpoints.undo(workspace, session.id, ['note.txt']);
	assert.equal(readFileSync(file, 'utf8'), 'before');
});

test('the local host does not follow dangling links or truncate multiply linked files', async t => {
	if (process.platform === 'win32') {
		return t.skip('creating symlinks requires elevated privileges');
	}
	const { root, workspace, invoke } = await fixture(t);
	const outside = join(root, 'outside');
	symlinkSync(outside, join(workspace, 'link'));
	assert.equal((await invoke('write_file', { path: 'link', content: 'changed' })).isError, true);
	assert.equal(existsSync(outside), false);
	writeFileSync(outside, 'unchanged');
	linkSync(outside, join(workspace, 'hard'));
	assert.equal((await invoke('write_file', { path: 'hard', content: 'changed' })).isError, true);
	assert.equal(readFileSync(outside, 'utf8'), 'unchanged');
	writeFileSync(join(workspace, 'visible'), 'permitted');
	symlinkSync('visible', join(workspace, 'alias'));
	symlinkSync('visible', join(workspace, '.env'));
	assert.equal((await invoke('read_file', { path: 'alias' })).content, 'permitted');
	assert.equal((await invoke('read_file', { path: '.env' })).isError, true);
});

test('foreground and background shells receive only the constrained sandbox profile', async t => {
	if (brokerFromEnv() || sandboxNested() || !sandboxAvailable()) {
		return t.skip('needs a local OS sandbox');
	}
	const { root, workspace, execution, invoke, harness, signal } = await fixture(t);
	writeFileSync(join(workspace, '.env'), 'private');
	const run = t.mock.method(execution, 'run');
	const spawn = t.mock.method(execution, 'spawn');
	const args = { command: 'printf ready', description: 'check the shell' };
	const result = await invoke('run_shell_readonly', { ...args, timeout: 4 });
	assert.match(result.content, /ready/);
	const [, cwd, options] = run.mock.calls[0]!.arguments;
	assert.equal(cwd, workspace);
	assert.equal(options.network, false);
	assert.equal(options.sandboxMode, 'workspace-only');
	assert.equal(options.timeoutMs, 4_000);
	assert.equal(options.write, 'none');
	assert.equal(options.signal, signal);
	assert.ok(options.denyReadPaths.includes(join(workspace, '.env')));
	writeFileSync(join(root, 'outside.txt'), 'private');
	const denied = await invoke('run_shell_readonly', { ...args, command: 'cat .env ../outside.txt' });
	assert.doesNotMatch(denied.content, /stdout:/);
	assert.doesNotMatch(denied.content, /exit_code: 0/);
	const blocked = await invoke('run_shell_readonly', { ...args, command: 'printf x > blocked' });
	assert.equal(existsSync(join(workspace, 'blocked')), false, blocked.content);
	const started = await invoke('start_shell', args);
	assert.match(started.content, /started task/);
	const tasks = harness.ctx.tasks;
	await waitFor('background shell', () => tasks.list().some(task => task.exitCode === 0));
	assert.ok(tasks.list().some(task => task.output === 'ready'));
	assert.equal(spawn.mock.callCount(), 1);
	assert.equal(spawn.mock.calls[0]!.arguments[2].sandboxMode, 'workspace-only');
	assert.equal(spawn.mock.calls[0]!.arguments[2].network, false);
});

test('a cancellation or link change while queued for the journal never reaches a write', async t => {
	const { workspace, invoke, execution } = await fixture(t);
	const write = t.mock.method(execution, 'write');
	const stop = new AbortController();
	const args = { path: 'note.txt', content: 'after' };
	await assert.rejects(invoke('write_file', args, {
		signal: stop.signal,
		edit: async (_path, save) => {
			stop.abort();
			await save();
		},
	}), { name: 'AbortError' });
	assert.equal(write.mock.callCount(), 0);
	if (process.platform !== 'win32') {
		const result = await invoke('write_file', args, {
			edit: async (path, save) => {
				symlinkSync('local.txt', path);
				await save();
			},
		});
		assert.equal(result.isError, true);
		assert.equal(write.mock.callCount(), 0);
		assert.equal(existsSync(join(workspace, 'local.txt')), false);
	}
});

test('a restricted host never invokes shell snippets in a custom command outside the tool gate', async t => {
	const { execution, harness } = await fixture(t);
	const run = t.mock.method(execution, 'run');
	const { catalog, commands } = harness.ctx;
	t.mock.method(catalog, 'command', () => ({
		name: 'probe', description: '', path: 'probe.md', template: 'Probe !`printf ready`',
	}));
	const outcome = await commands.handle('probe', '', { markdown: () => {}, progress: () => {} });
	assert.match(outcome.text ?? '', /snippets are unavailable/);
	assert.equal(run.mock.callCount(), 0);
});
