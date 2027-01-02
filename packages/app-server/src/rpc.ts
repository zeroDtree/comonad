// SPDX-License-Identifier: AGPL-3.0-only
import type { PeerScope } from './peers';

/** A failed RPC returns its code and HTTP status; internal errors never leak details. */
export class RpcError extends Error {
	constructor(readonly code: string, readonly status: number, message: string) {
		super(message);
		this.name = 'RpcError';
	}
}

export function invalid(message: string): RpcError {
	return new RpcError('invalid_request', 400, message);
}

export interface RpcContext {
	readonly peer: PeerScope;
}

export type RpcHandler = (
	args: Record<string, unknown>,
	context: RpcContext,
) => unknown | Promise<unknown>;

export interface RpcPolicy {
	/**
	 * When present, the peer must carry this interaction. The page peer carries `none`,
	 * so a decision route registered with `answer` is reachable only from an authority client.
	 */
	interactions?: 'answer';
}

export interface Route {
	readonly namespace: string;
	readonly method: string;
	readonly interactions: 'answer' | undefined;
	readonly handler: RpcHandler;
}

const NAME = /^[a-z][a-zA-Z0-9]*$/;

export class RpcRouter {
	private readonly routes = new Map<string, Route>();

	register(namespace: string, method: string, options: RpcPolicy, handler: RpcHandler): void {
		if (!NAME.test(namespace) || !NAME.test(method)) {
			throw new Error('Invalid RPC name: ' + namespace + '/' + method);
		}
		const key = namespace + '.' + method;
		if (this.routes.has(key)) {
			throw new Error('RPC method is already registered: ' + key);
		}
		this.routes.set(key, {
			namespace,
			method,
			interactions: options.interactions,
			handler,
		});
	}

	find(namespace: string, method: string): Route | undefined {
		return this.routes.get(namespace + '.' + method);
	}

	list(): string[] {
		return [...this.routes.values()].map(route => route.namespace + '.' + route.method).sort();
	}
}

/** Every method validates its own arguments; the router never coerces values. */
export function rejectUnknownKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
	for (const key of Object.keys(args)) {
		if (!allowed.includes(key)) {
			throw invalid('Unexpected argument: ' + key);
		}
	}
}

export function requiredString(args: Record<string, unknown>, key: string, max = 4096): string {
	const value = args[key];
	if (typeof value !== 'string' || !value.length || value.length > max) {
		throw invalid('Expected a non-empty string for ' + key + '.');
	}
	return value;
}

export function optionalString(args: Record<string, unknown>, key: string, max = 4096): string | undefined {
	const value = args[key];
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'string' || value.length > max) {
		throw invalid('Expected a string for ' + key + '.');
	}
	return value;
}

export function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
	const value = args[key];
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'boolean') {
		throw invalid('Expected a boolean for ' + key + '.');
	}
	return value;
}

export function optionalInteger(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
	const value = args[key];
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
		throw invalid('Expected an integer in range for ' + key + '.');
	}
	return value;
}

export function optionalArray(args: Record<string, unknown>, key: string, maxLength = 200): unknown[] | undefined {
	const value = args[key];
	if (value === undefined || value === null) {
		return undefined;
	}
	if (!Array.isArray(value) || value.length > maxLength) {
		throw invalid('Expected an array for ' + key + '.');
	}
	return value;
}

export function optionalObject(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
	const value = args[key];
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'object' || Array.isArray(value)) {
		throw invalid('Expected an object for ' + key + '.');
	}
	return value as Record<string, unknown>;
}
