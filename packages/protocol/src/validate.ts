// SPDX-License-Identifier: AGPL-3.0-only
import { PROTOCOL_LIMITS, PROTOCOL_VERSION } from './capabilities';
import type { RpcFailure, RpcMethod, RpcRequest } from './rpc';

const METHODS: readonly RpcMethod[] = [
	'bridge.hello',
	'bridge.ping',
	'bridge.close',
	'model.catalog',
	'model.open',
	'model.chunk',
	'model.start',
	'model.next',
	'model.cancel',
	'model.complete',
	'model.completeQuiet',
];

export function isRpcMethod(value: unknown): value is RpcMethod {
	return typeof value === 'string' && (METHODS as readonly string[]).includes(value);
}

export function isRpcId(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 256 && !!value.trim() && !/\p{C}/u.test(value);
}

export function isRpcRequest(value: unknown): value is RpcRequest {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const fields = ['protocol', 'method', 'params', 'requestId', 'connectionId'];
	if (Object.keys(value).some((field) => !fields.includes(field)) ||
		(Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
		return false;
	}
	const candidate = value as Partial<RpcRequest>;
	return (
		candidate.protocol === PROTOCOL_VERSION &&
		isRpcId(candidate.connectionId) &&
		isRpcId(candidate.requestId) &&
		isRpcMethod(candidate.method)
	);
}

export function bodyBytes(body: string | undefined): number {
	return body ? Buffer.byteLength(body, 'utf8') : 0;
}

export function validateBodySize(body: string | undefined): RpcFailure['error'] | undefined {
	if (bodyBytes(body) > PROTOCOL_LIMITS.maxBodyBytes) {
		return { code: 'request_limit', message: `request body exceeds ${PROTOCOL_LIMITS.maxBodyBytes} bytes` };
	}
	return undefined;
}

export function protocolMismatch(): RpcFailure['error'] {
	return { code: 'protocol_mismatch', message: `protocol ${PROTOCOL_VERSION} required` };
}
