// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { brokerCapabilityFor, checkBrokerRequest } from '../src/lib/broker-protocol';
import { runCommand, sandboxEnv, type SandboxOptions } from '../src/lib/sandbox';
import { McpConnection } from '../src/services/mcp';
import { createTestKernel } from '../src/testing';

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
