// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from 'cordis';
import { brokerFromEnv } from '../src/lib/broker-client';
import { brokerCapabilityFor, checkBrokerRequest, gitReadArgv, type BrokerExecRequest, type BrokerHandle } from '../src/lib/broker-protocol';
import { sandboxKind, sandboxNested } from '../src/lib/sandbox';
import { realPathFor } from '../src/lib/scratch';
import type { ToolContext } from '../src/lib/types';
import { Broker } from '../src/services/broker';
import { gitDiff } from '../src/tools/workspace';

function policy(workingDirectory: string, denyReadPaths: string[] = []): ToolContext {
	return {
		policy: { workingDirectory, sandboxMode: 'workspace-write', denyReadPaths },
		signal: new AbortController().signal,
	} as ToolContext;
}

function capability(workspace: string, scratch: string) {
	return {
		sessionId: 'test',
		rootSessionId: 'test',
		workspace,
		scratch,
		sandboxMode: 'workspace-write' as const,
		write: 'scratch' as const,
		network: true,
		denyReadPaths: ['outer.txt'],
	};
}

async function nested<T>(endpoint: BrokerHandle | undefined, action: () => Promise<T>): Promise<T> {
	const keys = ['COMONAD_SANDBOX_ACTIVE', 'COMONAD_BROKER_SOCKET', 'COMONAD_BROKER_TOKEN'];
	const before = keys.map((key) => process.env[key]);
	try {
		process.env.COMONAD_SANDBOX_ACTIVE = '1';
		if (endpoint) {
			process.env.COMONAD_BROKER_SOCKET = endpoint.socket;
			process.env.COMONAD_BROKER_TOKEN = endpoint.token;
		} else {
			delete process.env.COMONAD_BROKER_SOCKET;
			delete process.env.COMONAD_BROKER_TOKEN;
		}
		return await action();
	} finally {
		keys.forEach((key, index) => {
			if (before[index] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = before[index];
			}
		});
	}
}

suite('Nested git_diff', () => {
	test('a nested process cannot fall back to a direct Git command without a broker', async () => {
		await nested(undefined, () => assert.rejects(gitDiff.execute({}, policy(tmpdir())), /NestedSandboxUnsupported/));
	});

	test('the broker retains both deny lists and accepts only fixed read-only Git operations', () => {
		const root = realPathFor(tmpdir());
		const cap = brokerCapabilityFor(capability(root, root));
		const command = { git: 'staged' as const, excludes: [":(exclude)quote's name"], denyReadPaths: [join(root, 'inner.txt')] };
		const request: BrokerExecRequest = {
			type: 'exec', tool: 'run_shell_readonly', command, workspace: root, cwd: root, mode: 'workspace-read',
		};
		const decision = checkBrokerRequest(cap, request);
		assert.ok(decision.ok);
		assert.strictEqual(decision.options.network, false);
		assert.strictEqual(decision.options.write, 'none');
		assert.strictEqual(decision.options.sandboxMode, 'workspace-read');
		assert.strictEqual(decision.child.network, false);
		assert.strictEqual(decision.child.read, 'workspace');
		assert.deepStrictEqual(decision.options.denyReadPaths, [join(root, 'outer.txt'), join(root, 'inner.txt')]);
		const argv = gitReadArgv(command, root, decision.options.denyReadPaths);
		assert.strictEqual(argv[0], 'git');
		assert.ok(argv.includes('--cached'));
		assert.ok(argv.includes(":(exclude)quote's name"));
		assert.ok(argv.includes(':(exclude,literal)outer.txt'));
		assert.ok(argv.includes(':(exclude,literal)inner.txt'));
		assert.strictEqual(checkBrokerRequest(cap, { ...request, tool: 'run_shell' }).ok, false);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, mode: 'workspace-write' }).ok, false);
		assert.strictEqual(checkBrokerRequest(cap, { ...request, command: { ...command, excludes: ['--help'] } }).ok, false);
	});

	test('an authenticated broker runs Git without exposing either side’s denied staged contents', async () => {
		if (brokerFromEnv() || sandboxNested() || sandboxKind() === 'none') {
			return;
		}
		const root = mkdtempSync(join(tmpdir(), 'git-'));
		const project = join(root, "quoted 'work'");
		const scratch = join(root, 's');
		const ctx = new Context();
		ctx.provide('host', {} as Context['host']);
		const row = ctx.plugin(Broker);
		try {
			await row;
			mkdirSync(project);
			mkdirSync(scratch);
			const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' });
			git('init', '--quiet');
			writeFileSync(join(project, 'outer.txt'), 'hidden-outer\n');
			writeFileSync(join(project, "inner's file.txt"), 'hidden-inner\n');
			writeFileSync(join(project, 'allowed.txt'), 'visible\n');
			git('add', '.');
			const endpoint = await ctx.broker.open(capability(project, scratch));
			const tool = policy(project, ["inner's file.txt"]);
			const result = String(await nested(endpoint, () => gitDiff.execute({ staged: true }, tool)));
			assert.match(result, /\+visible/);
			assert.doesNotMatch(result, /outer|inner|hidden/);
			await assert.rejects(
				nested({ socket: endpoint.socket, token: 'invalid' }, () => gitDiff.execute({}, tool)),
				/unknown, expired|invalid token/i,
			);
		} finally {
			await row.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
