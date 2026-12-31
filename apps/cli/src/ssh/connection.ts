// SPDX-License-Identifier: AGPL-3.0-only
import { constants } from 'node:crypto';
import { PROTOCOL_VERSION } from '@comonad/protocol';

export const LOOPBACK = '127.0.0.1';
export const IDENTITY = 'comonad-model-v' + PROTOCOL_VERSION;
export const HANDSHAKE_MS = 5_000;

// The per-launch key travels through SSH stdin. TLS proves possession on both ends
// of the forward, including if either loopback port is occupied by another process.
export const TLS_OPTIONS = {
	minVersion: 'TLSv1.3',
	maxVersion: 'TLSv1.3',
	ciphers: 'TLS_AES_128_GCM_SHA256',
	secureOptions: constants.SSL_OP_NO_TICKET,
} as const;
