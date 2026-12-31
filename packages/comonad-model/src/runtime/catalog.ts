// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The model catalog: live endpoint listings shaped by data rules (prefix stripping,
 * skip lists) and merged with shipped facts, cached briefly so a menu opens instantly
 * and a key change or TTL refreshes it. "Providers disagree on the shape" is handled
 * here, once, not in every vendor.
 */
import { createHash } from 'node:crypto';
import { mergeFacts } from '../config/facts';
import type { ResolvedProvider } from '../config/schema';
import type { ModelInfo } from '../types';

/** Canonicalizes the ids an endpoint lists: drop the skip-list, strip the display prefix. */
export function shapeModelIds(ids: readonly string[], rules: { prefix: string; skip?: RegExp }): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const id of ids) {
		if (rules.skip?.test(id)) {
			continue;
		}
		const shaped = rules.prefix && id.startsWith(rules.prefix) ? id.slice(rules.prefix.length) : id;
		if (shaped && !seen.has(shaped)) {
			seen.add(shaped);
			out.push(shaped);
		}
	}
	// Endpoint order preserved: the menu lists what the provider reports, in its own order.
	return out;
}

/** The same shaping for listings that carry a display label; the first label for an id wins. */
function shapeModels(models: readonly ModelInfo[], rules: { prefix: string; skip?: RegExp }): ModelInfo[] {
	const out: ModelInfo[] = [];
	const seen = new Set<string>();
	for (const model of models) {
		if (rules.skip?.test(model.id)) {
			continue;
		}
		const id = rules.prefix && model.id.startsWith(rules.prefix) ? model.id.slice(rules.prefix.length) : model.id;
		if (!id || seen.has(id)) {
			continue;
		}
		seen.add(id);
		const label = model.label?.trim();
		out.push(label ? { ...model, id, label } : { ...model, id });
	}
	return out;
}

interface CatalogEntry {
	models: ModelInfo[];
	at: number;
	identity: string;
}

interface PendingListing {
	identity: string;
	controller: AbortController;
	result: Promise<ModelInfo[]>;
	readers: number;
}

/** An instance id may be reused for a different endpoint or account. Do not retain the
 * credential or configured headers in an account-level cache key. */
function fingerprint(wire: ResolvedProvider): string {
	return createHash('sha256').update(JSON.stringify([
		wire.definitionId, wire.protocolId, wire.modelsURL, wire.key, wire.auth, wire.headers,
		wire.options, wire.modelRules.prefix, wire.modelRules.skip?.toString(), wire.overrides,
	])).digest('hex');
}

export class ModelCatalog {
	private readonly cache = new Map<string, CatalogEntry>();
	private readonly pending = new Map<string, PendingListing>();

	constructor(private readonly ttlMs: number = 10 * 60_000) {}

	/** The shaped, fact-merged models an instance offers, live-fetched at most once per TTL. */
	async list(
		providerId: string,
		wire: ResolvedProvider,
		fetchModels: (signal: AbortSignal) => Promise<ModelInfo[]>,
		now: () => number = Date.now,
		signal?: AbortSignal,
	): Promise<ModelInfo[]> {
		signal?.throwIfAborted();
		const identity = fingerprint(wire);
		const cached = this.cache.get(providerId);
		if (cached && cached.identity === identity && now() - cached.at < this.ttlMs) {
			return cached.models;
		}
		if (cached && cached.identity !== identity) {
			this.cache.delete(providerId);
		}
		let pending = this.pending.get(providerId);
		if (!pending || pending.identity !== identity) {
			const controller = new AbortController();
			const result = this.load(wire, fetchModels, controller.signal).then(models => {
				// A forced refresh, credential rotation or invalidation may have overtaken us.
				if (this.pending.get(providerId)?.controller === controller) {
					this.cache.set(providerId, { models, at: now(), identity });
				}
				return models;
			}).finally(() => {
				if (this.pending.get(providerId)?.controller === controller) {
					this.pending.delete(providerId);
				}
			});
			pending = { identity, result, controller, readers: 0 };
			this.pending.set(providerId, pending);
		}
		// Chat, settings and credential probes can share a listing. Stopping any one of
		// them must release its own wait without aborting the others.
		pending.readers++;
		const { result, controller } = pending;
		try {
			if (!signal) {
				return await result;
			}
			return await new Promise<ModelInfo[]>((resolve, reject) => {
				const cancel = () => reject(signal.reason);
				if (signal.aborted) {
					cancel();
				} else {
					signal.addEventListener('abort', cancel, { once: true });
				}
				result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
			});
		} finally {
			if (--pending.readers === 0 && signal?.aborted) {
				if (this.pending.get(providerId) === pending) {
					this.pending.delete(providerId);
				}
				controller.abort(signal.reason);
			}
		}
	}

	private async load(wire: ResolvedProvider, fetchModels: (signal: AbortSignal) => Promise<ModelInfo[]>, signal: AbortSignal): Promise<ModelInfo[]> {
		const listed = shapeModels(await fetchModels(signal), wire.modelRules);
		return listed.map((entry) => {
			// The endpoint's own row wins over the shipped table, field by field: a vendor's facts
			// fill the gaps the listing leaves, they do not overwrite what it measured.
			const merged = mergeFacts(entry.id, wire.models.get(entry.id), entry, wire.overrides[entry.id]) ?? entry;
			// A listing without a display name still displays something: its id.
			return merged.label ? merged : { ...merged, label: merged.id };
		});
	}

	invalidate(providerId?: string): void {
		if (providerId === undefined) {
			this.cache.clear();
			this.pending.clear();
		} else {
			this.cache.delete(providerId);
			this.pending.delete(providerId);
		}
	}

	/** The last listing without a fetch: a synchronous preview for menus and estimates. */
	peek(providerId: string): ModelInfo[] | undefined {
		return this.cache.get(providerId)?.models;
	}
}
