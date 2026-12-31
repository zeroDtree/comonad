// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createHarness } from '../src/create-harness';
import { fakeHost, useFakeModel, waitFor } from '../src/test/harness';

async function fixture(t: TestContext, rows = '', mcpServers = {}) {
	const root = mkdtempSync(join(tmpdir(), 'comonad-headless-'));
	const workspace = join(root, 'work');
	const host = fakeHost(root, {
		workingDirectory: workspace,
		mode: 'sw',
		approval: 'manual',
		model: 'test:fake',
		providers: { test: { id: 'test', provider: 'custom', base: 'http://127.0.0.1:1', model: 'fake', protocol: 'openai-chat' } },
		mcpServers,
	}, workspace);
	mkdirSync(join(workspace, '.comonad'), { recursive: true });
	if (rows) {
		writeFileSync(join(workspace, '.comonad', 'cordis.yml'), rows);
	}
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const harness = await createHarness({ host });
	t.after(() => harness.dispose());
	return { ...harness, root, host };
}

test('a headless harness discovers its first MCP tool, cancels a live turn and reaps the server', { timeout: 10_000 }, async (t) => {
	const code = [
		"require('node:fs').writeFileSync('server.pid', String(process.pid));",
		"require('node:readline').createInterface({input: process.stdin}).on('line', line => {",
		"  const {id, method} = JSON.parse(line); if (id === undefined) return;",
		"  const result = method === 'tools/list' ? {tools: [{name:'echo', inputSchema:{type:'object'}}]} : {};",
		"  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
		"});",
	].join('\n');
	const kernel = await fixture(t, '', { fixture: { command: process.execPath, args: ['-e', code], timeoutMs: 2000 } });
	const { ctx, host } = kernel;
	const pidFile = join(host.workspace(), 'server.pid');
	assert.ok(ctx.tools.get('read_file'));
	assert.ok(ctx.tools.get('find_files'));
	assert.ok(ctx.tools.get('git_diff'));
	assert.ok(!ctx.tools.get('get_diagnostics'));
	assert.equal(ctx.mcp.status()[0].name, 'fixture');
	assert.ok(!existsSync(pidFile), 'discovery has not launched any code yet');
	const calls: string[][] = [];
	useFakeModel(kernel, {
		async chat({ tools, signal, emit }) {
			calls.push(tools.map(tool => tool.name));
			if (calls.length > 1) {
				await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
				return { finish: 'aborted' };
			}
			emit('Hello');
			return { message: { role: 'assistant', content: 'Hello' } };
		},
	});
	const sessionId = ctx.sessions.create(ctx.agent.policyFor(), 'first').id;
	const result = await ctx.agent.runTurn({ text: 'hello', sessionId });
	assert.equal(result.text, 'Hello');
	assert.ok(calls[0].includes('fixture__echo'), JSON.stringify(calls[0]));
	const pid = Number(readFileSync(pidFile, 'utf8'));
	const running = ctx.agent.runTurn({ text: 'stop', sessionId });
	await waitFor('second chat', () => calls.length === 2);
	ctx.agent.stop(sessionId);
	assert.equal((await running).stopped, true);
	host.values.mcpServers = {};
	await ctx.mcp.reload();
	assert.equal(ctx.tools.get('fixture__echo'), undefined);
	await Promise.all([kernel.dispose(), kernel.dispose()]);
	await waitFor('MCP process to exit', () => {
		try {
			process.kill(pid, 0);
			return false;
		} catch {
			return true;
		}
	});
});

test('the workspace row retains its ID and unavailable editor rows are reported', async (t) => {
	const { ctx } = await fixture(t, '- id: tools-vscode\n  disabled: true\n- id: ui-chat\n');
	assert.ok(!ctx.tools.get('find_files'));
	assert.ok(!ctx.tools.get('git_diff'));
	assert.ok(ctx.tools.get('read_file'));
	assert.match(ctx.plugins.state().find(row => row.id === 'ui-chat')?.error ?? '', /editor host/);
});
