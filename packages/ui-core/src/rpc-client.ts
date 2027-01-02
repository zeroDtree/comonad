// SPDX-License-Identifier: AGPL-3.0-only

export class RpcClientError extends Error {
	constructor(readonly code: string, readonly status: number, message: string) {
		super(message);
		this.name = 'RpcClientError';
	}
}

export interface RpcClientOptions {
	baseUrl?: string;
	headers?: () => Record<string, string>;
}

export class ComonadRpcClient {
	private readonly baseUrl: string;
	private readonly extraHeaders?: () => Record<string, string>;

	constructor(options: RpcClientOptions = {}) {
		this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
		this.extraHeaders = options.headers;
	}

	async call<T>(namespace: string, method: string, args: Record<string, unknown> = {}): Promise<T> {
		const url = `${this.baseUrl}/api/${namespace}/${method}`;
		const response = await fetch(url, {
			method: 'POST',
			credentials: 'same-origin',
			headers: {
				'Content-Type': 'application/json',
				...(this.extraHeaders?.() ?? {}),
			},
			body: JSON.stringify({ args }),
		});
		const payload = await response.json().catch(() => ({})) as {
			result?: T;
			error?: { code?: string; message?: string };
		};
		if (!response.ok) {
			throw new RpcClientError(
				payload.error?.code ?? 'http_error',
				response.status,
				payload.error?.message ?? `Request failed (${response.status})`,
			);
		}
		return payload.result as T;
	}
}
