// SPDX-License-Identifier: AGPL-3.0-only
import { realpath, stat } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RequestError, type ContentBlock } from '@agentclientprotocol/sdk';
import type { ReferenceRequest, ReferenceSpan, Session, TurnInput } from '@comonad/harness';
import { formatReference, guardPath } from '@comonad/harness/host';
import type { NodeHost } from '@comonad/host-node';

/** An ACP resource link is an explicit pick. A non-file URI remains inert text. */
export async function readPrompt(
	host: NodeHost, session: Session, blocks: ContentBlock[], denied: readonly string[],
): Promise<TurnInput> {
	let text = '';
	const references: ReferenceRequest[] = [];
	const referenceSpans: ReferenceSpan[] = [];
	for (const block of blocks) {
		if (block.type === 'text') {
			text += block.text;
			continue;
		}
		if (block.type !== 'resource_link') {
			throw RequestError.invalidParams(undefined, 'Only text and resource_link were negotiated.');
		}
		try {
			const uri = new URL(block.uri);
			if (uri.username || uri.password) {
				throw new Error();
			}
			if (uri.protocol !== 'file:') {
				text += uri.href;
				continue;
			}
			if (uri.host) {
				throw new Error();
			}
			const workspace = host.workspace();
			const path = await guardPath(workspace, await realpath(fileURLToPath(uri)), {
				access: 'read', sandboxMode: 'workspace-read',
				denyReadPaths: [...denied, ...session.policy.denyReadPaths],
			});
			const info = await stat(path);
			if (!info.isFile() && !info.isDirectory()) {
				throw new Error();
			}
			const request: ReferenceRequest = {
				kind: info.isDirectory() ? 'folder' : 'file',
				path: relative(workspace, path).split(sep).join('/') || '.',
			};
			const start = text.length;
			text += formatReference(request);
			references.push(request);
			referenceSpans.push({ start, end: text.length, request });
		} catch {
			throw RequestError.invalidParams(undefined, 'Invalid or inaccessible resource link.');
		}
	}
	if (!text.trim()) {
		throw RequestError.invalidParams(undefined, 'Empty prompt.');
	}
	return { sessionId: session.id, text, references, referenceSpans };
}
