// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import * as vscode from 'vscode';

suite('Comonad Local extension', () => {
	if (process.env.COMONAD_TEST_PAIR !== '1') {
		return;
	}
	test('activates both extensions and completes the local RPC handshake', async () => {
		const workspace = vscode.extensions.getExtension('zeroDtree.comonad');
		const extension = vscode.extensions.getExtension('zeroDtree.comonad-local');
		assert.ok(workspace && extension, 'test:pair requires both development extensions');
		await workspace.activate();
		await extension.activate();
		assert.ok(workspace.isActive && extension.isActive);
		const response = await vscode.commands.executeCommand<{
			ok: boolean;
			result?: { protocol: number; capabilities: string[]; localVersion: string };
		}>('comonad.local.rpc', {
			protocol: 3,
			connectionId: 'test-connection',
			requestId: 'test-request',
			method: 'bridge.hello',
			params: { clientVersion: 'test' },
		});
		assert.equal(response.ok, true);
		assert.equal(response.result?.protocol, 3);
		assert.ok(response.result?.capabilities.includes('model.v1'));
		assert.equal(typeof response.result?.localVersion, 'string');
		const ping = await vscode.commands.executeCommand<{ ok: boolean }>('comonad.local.rpc', {
			protocol: 3,
			connectionId: 'test-connection',
			requestId: 'test-ping',
			method: 'bridge.ping',
		});
		assert.equal(ping.ok, true, 'the lease answers a ping while it is open');
		const close = await vscode.commands.executeCommand<{ ok: boolean }>('comonad.local.rpc', {
			protocol: 3,
			connectionId: 'test-connection',
			requestId: 'test-close',
			method: 'bridge.close',
		});
		assert.equal(close.ok, true, 'the test leaves no lease behind');
	});
});
