// SPDX-License-Identifier: AGPL-3.0-only
import { ModelError } from '@comonad/model';
import type { RpcErrorCode } from '@comonad/protocol';

/** Only these deliberately authored errors may cross the provider boundary verbatim. */
export class RpcFault extends Error {
	constructor(readonly code: RpcErrorCode, message: string) {
		super(message);
	}
}

export function wireError(error: unknown): RpcFault {
	if (error instanceof RpcFault) {
		return error;
	}
	// Provider error messages can contain request headers, URLs and reflected credentials.
	if (error instanceof ModelError) {
		switch (error.code) {
			case 'auth':
				return new RpcFault('missing_key', 'check the model host credentials');
			case 'aborted':
				return new RpcFault('aborted', 'model request cancelled');
			case 'timeout':
				return new RpcFault('timeout', 'model request timed out');
			case 'invalid_request':
				return new RpcFault('invalid_request', 'check the requested model and provider configuration');
			default:
				return new RpcFault('transport', 'model request failed (' + error.code + ')');
		}
	}
	return new RpcFault('internal', 'model host request failed');
}
