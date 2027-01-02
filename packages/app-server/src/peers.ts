// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';

/**
 * A peer is one authenticated browser login. `interactions` is the authority the peer
 * carries: a page that renders model output is `none`; only an authority surface that
 * never renders that output may answer approvals or questions.
 */
export type Interaction = 'answer' | 'none';

export interface PeerScope {
	readonly id: string;
	readonly principal: 'owner';
	readonly interactions: Interaction;
	readonly createdAt: number;
	revoked: boolean;
}

export class PeerStore {
	private readonly peers = new Map<string, PeerScope>();

	issue(interactions: Interaction = 'none'): PeerScope {
		const peer: PeerScope = {
			id: randomUUID(),
			principal: 'owner',
			interactions,
			createdAt: Date.now(),
			revoked: false,
		};
		this.peers.set(peer.id, peer);
		return peer;
	}

	/** A revoked peer is absent: callers re-check on every request. */
	get(id: string): PeerScope | undefined {
		const peer = this.peers.get(id);
		return peer && !peer.revoked ? peer : undefined;
	}

	revoke(id: string): void {
		const peer = this.peers.get(id);
		if (peer) {
			peer.revoked = true;
		}
	}

	get size(): number {
		return this.peers.size;
	}
}
