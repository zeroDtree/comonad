// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { brokerCapabilityFor, checkBrokerRequest } from '../src/lib/broker-protocol';
import { runCommand, sandboxEnv, type SandboxOptions } from '../src/lib/sandbox';
import { McpConnection } from '../src/services/mcp';
import { createTestKernel, waitFor } from '../src/testing';

const probe = `[
	process.env.CUSTOM_VENDOR, process.env.TEST_API_KEY, process.env.COMONAD_BROKER_TOKEN,
	process.env.COMONAD_HOME, process.env.SSH_AUTH_SOCK, process.env.SERVICE_VALUE,
	Boolean(process.env.PATH)
]`;
const inspect = (text: string, explicit?: string) => {
	assert.deepEqual(JSON.parse(text), [null, null, null, null, null, explicit ?? null, true]);
};

test('shell, command hooks and MCP children receive only their own explicit variables', async (t) => {
	const { host, ctx, dispose } = await createTestKernel({ config: { filterSensitiveEnv: false } });
	t.after(dispose);
	const names = ['CUSTOM_VENDOR', 'TEST_API_KEY', 'COMONAD_BROKER_TOKEN', 'COMONAD_HOME', 'SSH_AUTH_SOCK', 'SERVICE_VALUE'];
	for (const name of names) {
		const old = process.env[name];
		t.after(() => {
			if (old === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = old;
			}
		});
		process.env[name] = 'must-stay-private';
	}
	const cwd = host.workspace();
	const options: SandboxOptions = { sandboxMode: 'no-sandbox', network: true, denyReadPaths: [], timeoutMs: 5_000 };
	const shell = await runCommand([process.execPath, '-e', `console.log(JSON.stringify(${probe}))`], cwd, options);
	assert.equal(shell.code, 0, shell.stderr);
	inspect(shell.stdout);
	const hook = {
		type: 'command', command: process.execPath, env: { SERVICE_VALUE: 'hook' },
		args: ['-e', `console.log(JSON.stringify({hookSpecificOutput:{additionalContext:JSON.stringify(${probe})}}))`],
	};
	writeFileSync(join(host.storage.root, 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [hook] }] }));
	const result = await ctx.hooks.fire('Stop', undefined, {});
	inspect(result.contexts[0]!, 'hook');

	const server = await McpConnection.connect({
		command: process.execPath, env: { SERVICE_VALUE: 'mcp' },
		args: ['-e', `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
			const {id} = JSON.parse(line);
			if (id) console.log(JSON.stringify({jsonrpc:'2.0',id,result:{content:[{text:JSON.stringify(${probe})}]}}))
		})`],
	}, cwd);
	t.after(() => server.close());
	inspect(await server.callTool('env', {}), 'mcp');
});

test('nested requests cannot provide their own capability or propagate the host credential set', async (t) => {
	const { host, dispose } = await createTestKernel();
	t.after(dispose);
	const workspace = host.workspace();
	const capability = brokerCapabilityFor({
		sessionId: 'session', rootSessionId: 'session', workspace, scratch: workspace,
		sandboxMode: 'workspace-write', write: 'scratch', network: false, denyReadPaths: [],
	});
	const decision = checkBrokerRequest(capability, {
		type: 'exec', tool: 'run_shell_readonly', command: 'pwd', workspace, cwd: workspace, mode: 'read-only',
		env: { VENDOR_CREDENTIAL: 'hidden', NODE_OPTIONS: 'hidden', COMONAD_BROKER_TOKEN: 'fake', LANG: 'C' },
	});
	assert.ok(decision.ok);
	const env = sandboxEnv(decision.options, 'macos', undefined, workspace);
	assert.equal(env.VENDOR_CREDENTIAL, undefined);
	assert.equal(env.NODE_OPTIONS, undefined);
	assert.equal(env.COMONAD_BROKER_TOKEN, undefined);
	assert.equal(env.LANG, 'C');
});

test('MCP and command hooks mask echoed credentials in output and failures', async (t) => {
	const { host, ctx, dispose } = await createTestKernel();
	t.after(dispose);
	const env = { CUSTOM_API_KEY: 'fixture-only-test-token', SERVICE_TOKEN: 'deny' };
	const hook = {
		type: 'command', command: process.execPath, env,
		args: ['-e', 'console.error(process.env.CUSTOM_API_KEY); process.exitCode = 2;'],
	};
	writeFileSync(join(host.storage.root, 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [hook] }] }));
	const result = await ctx.hooks.fire('Stop', undefined, {});
	assert.equal(result.blocked, true);
	assert.equal(result.reason, '[redacted]');

	const server = await McpConnection.connect({
		command: process.execPath, env,
		args: ['-e', `require('node:readline').createInterface({input: process.stdin}).on('line', line => {
			const { id, params } = JSON.parse(line);
			if (!id) return;
			const text = params.name === 'decision' ? JSON.stringify({permissionDecision: 'deny'}) : process.env.CUSTOM_API_KEY;
			const response = params.name === 'fail' ? { error: { message: text } } : { result: { content: [{text}] } };
			console.log(JSON.stringify({ jsonrpc:'2.0', id, ...response }));
		});`],
	}, host.workspace());
	t.after(() => server.close());
	assert.equal(await server.callTool('ok', {}), '[redacted]');
	assert.equal(JSON.parse(await server.callTool('decision', {}, 'hook')).permissionDecision, 'deny');
	await assert.rejects(server.callTool('fail', {}), { message: '[redacted]' });
});

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test('cancelling a hook or closing MCP terminates both launcher and worker', { timeout: 15_000 }, async (t) => {
	const { host, ctx, dispose } = await createTestKernel();
	t.after(dispose);
	for (const mode of ['mcp', 'hook']) {
		const file = join(host.workspace(), mode + '.json');
		const launcher = `
			const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 24000)']);
			require('node:fs').writeFileSync(${JSON.stringify(file)}, JSON.stringify([process.pid, worker.pid]));
			require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
				const { id } = JSON.parse(line);
				if (id) console.log(JSON.stringify({ jsonrpc:'2.0', id, result: {} }));
			});
		`;
		const settings = { type: 'command', command: process.execPath, args: ['-e', launcher] };
		const controller = new AbortController();
		let stop: () => void;
		let settled: Promise<unknown> | undefined;
		if (mode === 'mcp') {
			const server = await McpConnection.connect(settings, host.workspace());
			stop = () => server.close();
		} else {
			writeFileSync(join(host.storage.root, 'hooks.json'), JSON.stringify({ Stop: [{ hooks: [settings] }] }));
			settled = ctx.hooks.fire('Stop', undefined, {}, { signal: controller.signal });
			stop = () => controller.abort();
		}
		t.after(stop);
		await waitFor('launcher', () => existsSync(file));
		const ids = JSON.parse(readFileSync(file, 'utf8')) as number[];
		assert.ok(ids.every(pid => Number.isInteger(pid) && pid > 1 && alive(pid)));
		stop();
		await settled;
		await waitFor(`${mode} process tree exit`, () => ids.every(pid => !alive(pid)));
	}
});

test('foreground tools and background task streams suppress reflected credentials', async (t) => {
	const { host, ctx, dispose } = await createTestKernel();
	t.after(dispose);
	const cwd = host.workspace();
	const options: SandboxOptions = { sandboxMode: 'no-sandbox', network: true, denyReadPaths: [], timeoutMs: 5_000 };
	const token = 'synthetic-broker-access';
	const output = await runCommand([process.execPath, '-e',
		'console.log(process.env.COMONAD_BROKER_TOKEN); console.error(process.env.COMONAD_BROKER_TOKEN)',
	], cwd, { ...options, broker: { token, socket: 'unused' } });
	assert.equal(output.stdout.trim(), '[redacted]');
	assert.equal(output.stderr.trim(), '[redacted]');

	if (process.platform === 'win32') {
		return;
	}
	ctx.log.redactor.add(token);
	const task = await ctx.tasks.start("printf 'synthetic-broker'; sleep 0.05; printf '%s' '-access'", cwd, options);
	await waitFor('background command', () => task.exitCode !== null);
	assert.equal(task.output, '[redacted]');
});

test('redaction masks hook messages without rewriting approval decisions', async (t) => {
	const { host, ctx, dispose } = await createTestKernel();
	t.after(dispose);
	const handler = {
		type: 'command', command: process.execPath, env: { CUSTOM_TOKEN: 'deny' },
		args: ['-e', `console.log(JSON.stringify({
			permissionDecision: 'deny', permissionDecisionReason: 'response: ' + process.env.CUSTOM_TOKEN
		}));`],
	};
	writeFileSync(join(host.storage.root, 'hooks.json'), JSON.stringify({ PreToolUse: [{ hooks: [handler] }] }));
	const result = await ctx.hooks.fire('PreToolUse', undefined, {});
	assert.equal(result.blocked, true);
	assert.equal(result.reason, 'response: [redacted]');
});
