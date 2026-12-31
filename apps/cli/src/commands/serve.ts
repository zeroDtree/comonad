// SPDX-License-Identifier: AGPL-3.0-only
import { ModelHost, RpcServer } from '@comonad/model-host';
import { version } from '../../package.json';
import { NodeHost } from '../host/node';
import { listenSshBridge } from '../ssh';
import { UsageError } from './config';

/** Model service startup must never load settings, code or secrets from the invoking project. */
export async function serve(port: number, bootstrapFd: number, signal: AbortSignal): Promise<number> {
	if (!Number.isSafeInteger(bootstrapFd) || bootstrapFd < 3) {
		throw new UsageError('Pass --bootstrap-fd with a dedicated pipe. Use scripts/ssh-bridge.mjs to establish the forward.');
	}
	const local = new NodeHost({ workspace: process.cwd(), trust: false });
	const entries = local.entries(true);
	if (!entries.length) {
		throw new UsageError('Configure a user provider before starting the model service.');
	}
	const host = new ModelHost({ entries: () => entries, keys: local.keys() });
	const server = new RpcServer({ host, localVersion: version });
	try {
		const listener = await listenSshBridge(server, { port, bootstrapFd, signal });
		try {
			await listener.closed;
		} finally {
			listener.dispose();
		}
		return signal.aborted ? 130 : 0;
	} finally {
		server.dispose();
	}
}
