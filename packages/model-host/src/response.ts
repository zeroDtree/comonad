// SPDX-License-Identifier: AGPL-3.0-only
import { ModelError, type ChatRequest, type ChatResult, type KeyProvider, type RuntimeStreamEvent } from '@comonad/model';
import type { SecretRedactor } from './redaction';

/** Learn credentials when selected, without probing a second provider or changing precedence. */
export function trackedKeys(keys: KeyProvider, secrets: SecretRedactor): KeyProvider {
	function register(key?: string) {
		secrets.add(key?.trim());
		return key;
	}
	return {
		defaultKeySource: keys.defaultKeySource,
		env: name => register(keys.env(name)),
		keyFor: async (...args) => register(await keys.keyFor(...args)),
	};
}

/** A provider may echo request credentials even in an HTTP 200 response. Protect both the
 * live streams and the assembled message before any tool, session or RPC client sees them. */
export async function protectReply(
	secrets: SecretRedactor,
	request: ChatRequest,
	invoke: (request: ChatRequest) => Promise<ChatResult>,
): Promise<ChatResult> {
	const text = secrets.stream();
	const reasoning = secrets.stream();
	function emit(type: 'text' | 'reasoning', value: string) {
		if (value) {
			request.onEvent?.({ type, text: value });
		}
	}
	function flush() {
		emit('reasoning', reasoning.end());
		emit('text', text.end());
	}
	function onEvent(event: RuntimeStreamEvent) {
		switch (event.type) {
			case 'text': return emit('text', text.write(event.text));
			case 'reasoning': return emit('reasoning', reasoning.write(event.text));
			case 'finish': flush(); break;
			case 'notice': event = { ...event, message: secrets.text(event.message) }; break;
			case 'tool-call': {
				// Calls carry a cumulative snapshot. Withhold a possible credential suffix in
				// the arguments until the next snapshot disambiguates it.
				const { id, name, arguments: args } = event.call;
				event = { type: 'tool-call', call: {
					id: secrets.text(id), name: secrets.text(name), arguments: secrets.stream().write(args),
				} };
				break;
			}
		}
		request.onEvent?.(event);
	}
	const result = await invoke({ ...request, onEvent: request.onEvent && onEvent });
	flush();
	const { message } = result;
	// Never execute a rewritten tool argument or alter opaque provider signatures.
	for (const call of new Set([...result.toolCalls, ...(message.toolCalls ?? [])])) {
		for (const field of [call.id, call.name, call.arguments, call.invalid, call.extraContent && JSON.stringify(call.extraContent)]) {
			if (field && field !== secrets.text(field)) {
				throw new ModelError('protocol', 'A provider credential was reflected in a tool call.');
			}
		}
	}
	if (message.reasoningSignature && secrets.text(message.reasoningSignature) !== message.reasoningSignature) {
		throw new ModelError('protocol', 'A provider credential was reflected in a reasoning signature.');
	}
	return {
		...result,
		message: {
			...message,
			content: secrets.text(message.content),
			...(message.reasoning ? { reasoning: secrets.text(message.reasoning) } : {}),
		},
	};
}

/** Preserve typed retry/abort metadata while discarding unsafe provider detail. */
export function safeFailure(error: unknown, secrets: SecretRedactor): unknown {
	if (error instanceof ModelError) {
		const message = secrets.text(error.message);
		const detail = error.detail && secrets.text(error.detail);
		const providerRequestId = error.providerRequestId && secrets.text(error.providerRequestId);
		if (message !== error.message || detail !== error.detail || providerRequestId !== error.providerRequestId) {
			return new ModelError(error.code, message, { ...error, detail, providerRequestId, cause: undefined });
		}
	} else if (error instanceof Error && error.message !== secrets.text(error.message)) {
		return new Error(secrets.text(error.message));
	}
	return typeof error === 'string' ? secrets.text(error) : error;
}
