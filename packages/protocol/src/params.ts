// SPDX-License-Identifier: AGPL-3.0-only
import { PROTOCOL_LIMITS, type HelloParams } from './capabilities';
import type {
	ModelCancelParams,
	ModelChunkParams,
	ModelCompleteParams,
	ModelCompleteQuietParams,
	ModelNextParams,
	ModelStartParams,
} from './messages';
import type { RpcMethod, RpcRequest } from './rpc';
import { isRpcId } from './validate';

type Empty = Record<string, never> | undefined;
type Params = {
	'bridge.hello': HelloParams;
	'bridge.ping': Empty;
	'bridge.close': Empty;
	'model.catalog': { refresh?: boolean } | undefined;
	'model.open': Empty;
	'model.chunk': ModelChunkParams;
	'model.start': ModelStartParams;
	'model.next': ModelNextParams;
	'model.cancel': ModelCancelParams;
	'model.complete': ModelCompleteParams;
	'model.completeQuiet': ModelCompleteQuietParams;
};

export type RpcCall = {
	[M in RpcMethod]: RpcRequest<M> & { params: Params[M] };
}[RpcMethod];

type Fields = Record<string, unknown>;

function object(value: unknown): value is Fields {
	return !!value && typeof value === 'object' && !Array.isArray(value)
		&& (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function only(value: Fields, ...keys: string[]): boolean {
	return Object.keys(value).every((key) => keys.includes(key));
}

function positive(value: unknown): boolean {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === 'string';
}

function context(value: unknown): boolean {
	if (!object(value) || !only(value, 'conversationId', 'turnId', 'requestId', 'attributes')
		|| !isRpcId(value.conversationId) || !isRpcId(value.turnId) || !isRpcId(value.requestId)) {
		return false;
	}
	const attrs = value.attributes;
	return attrs === undefined || (object(attrs) && Object.values(attrs).every(
		(v) => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)));
}

function sampler(value: unknown): boolean {
	return value === undefined || (object(value) && only(value, 'reasoningEffort', 'temperature', 'topP', 'maxTokens')
		&& optionalString(value.reasoningEffort)
		&& (value.temperature === undefined || Number.isFinite(value.temperature))
		&& (value.topP === undefined || Number.isFinite(value.topP))
		&& (value.maxTokens === undefined || positive(value.maxTokens)));
}

function attachment(value: unknown): boolean {
	if (!object(value)) {
		return false;
	}
	switch (value.kind) {
		case 'text':
			return typeof value.text === 'string' && object(value.source);
		case 'image':
			return isRpcId(value.id) && typeof value.mime === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(value.mime)
				&& (value.dataUrl === undefined || (typeof value.dataUrl === 'string' && value.dataUrl.startsWith('data:' + value.mime + ';base64,')));
		case 'document':
			return isRpcId(value.id) && value.mime === 'application/pdf' && optionalString(value.text);
		default:
			return false;
	}
}

function message(value: unknown): boolean {
	return object(value) && typeof value.role === 'string' && ['system', 'assistant', 'user', 'tool'].includes(value.role)
		&& typeof value.content === 'string' && optionalString(value.reasoning) && optionalString(value.reasoningSignature)
		&& optionalString(value.toolCallId)
		&& (value.attachments === undefined || (Array.isArray(value.attachments) && value.attachments.every(attachment)))
		&& (value.toolCalls === undefined || (Array.isArray(value.toolCalls) && value.toolCalls.every(
			(call) => object(call) && typeof call.id === 'string' && typeof call.name === 'string' && typeof call.arguments === 'string')));
}

function tool(value: unknown): boolean {
	return object(value) && isRpcId(value.name) && typeof value.description === 'string'
		&& object(value.parameters) && value.parameters.type === 'object' && object(value.parameters.properties);
}

function model(value: Fields): boolean {
	return typeof value.model === 'string' && value.model.length <= 1024 && !!value.model.trim() && !/\p{C}/u.test(value.model)
		&& context(value.context) && sampler(value.options);
}

/** Both inline and reassembled starts have the same wire shape. */
export function isModelStart(value: unknown): value is ModelStartParams {
	return object(value) && only(value, 'model', 'context', 'options', 'tools', 'messages', 'bufferId')
		&& model(value) && Array.isArray(value.tools) && value.tools.every(tool)
		&& Array.isArray(value.messages) && value.messages.every(message)
		&& (value.bufferId === undefined || (isRpcId(value.bufferId) && !value.messages.length && !value.tools.length));
}

/** RPC can select a local model and sampling options, never provider URLs, credentials or headers. */
export function hasValidParams(request: RpcRequest): request is RpcCall {
	const p = request.params;
	switch (request.method) {
		case 'bridge.hello':
			return object(p) && only(p, 'clientVersion', 'workspace') && isRpcId(p.clientVersion)
				&& (p.workspace === undefined || (typeof p.workspace === 'string' && p.workspace.length <= 8192));
		case 'bridge.ping':
		case 'bridge.close':
		case 'model.open':
			return p === undefined || (object(p) && only(p));
		case 'model.catalog':
			return p === undefined || (object(p) && only(p, 'refresh') && (p.refresh === undefined || typeof p.refresh === 'boolean'));
		case 'model.chunk':
			return object(p) && only(p, 'bufferId', 'index', 'data') && isRpcId(p.bufferId)
				&& typeof p.index === 'number' && Number.isSafeInteger(p.index) && p.index >= 0 && p.index < PROTOCOL_LIMITS.maxUploadChunks
				&& typeof p.data === 'string' && !!p.data;
		case 'model.start':
			return isModelStart(p);
		case 'model.next':
			return object(p) && only(p, 'streamId', 'waitMs', 'maxBytes', 'maxEvents') && isRpcId(p.streamId)
				&& (p.waitMs === undefined || p.waitMs === 0 || positive(p.waitMs))
				&& (p.maxEvents === undefined || positive(p.maxEvents)) && (p.maxBytes === undefined || positive(p.maxBytes));
		case 'model.cancel':
			return object(p) && only(p, 'streamId') && isRpcId(p.streamId);
		case 'model.complete':
		case 'model.completeQuiet':
			return object(p) && model(p) && object(p.context) && p.requestId === p.context.requestId
				&& only(p, 'model', 'context', 'options', 'system', 'prompt', 'requestId', 'timeoutMs', 'rejectReasoningOnly',
					...(request.method === 'model.completeQuiet' ? ['maxTokens', 'thinkingMaxTokens'] : []))
				&& typeof p.system === 'string' && typeof p.prompt === 'string'
				&& (p.timeoutMs === undefined || positive(p.timeoutMs))
				&& (p.rejectReasoningOnly === undefined || typeof p.rejectReasoningOnly === 'boolean')
				&& (request.method !== 'model.completeQuiet' || (positive(p.maxTokens) && positive(p.thinkingMaxTokens)));
	}
}
