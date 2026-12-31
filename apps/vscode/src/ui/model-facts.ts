// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'cordis';
import type { Config } from '@comonad/harness/host';
import { parseModelRef } from '@comonad/model';

/** Chat and Settings show the same interpretation of the catalog and the active protocol.
 * A provider shadowed by a different endpoint cannot use that endpoint's model facts. */
export function modelFacts(ctx: Context, config: Config) {
	const { model, reasoningEffort } = config;
	const route = ctx.model.resolveRoute(model);
	const ref = parseModelRef(route.model);
	const provider = ref.scope === 'local' ? undefined : ctx.model.providerFor(model);
	const selected = provider && config.providers[provider.id];
	if (!ctx.model.known(model) || (provider && (selected?.base !== provider.base || selected?.wire !== provider.wire))) {
		return { modelWindow: 0, thinking: undefined, reasoningEffortResolved: undefined };
	}
	const info = ctx.model.modelInfo(model);
	const view = ctx.model.thinkingFor(model, reasoningEffort);
	const supported = info?.thinking?.supported;
	return {
		modelWindow: info?.contextWindow ?? 0,
		thinking: {
			...view,
			supported,
			efforts: supported === false ? [] : view.efforts,
			canDisable: supported !== false && view.canDisable,
		},
		reasoningEffortResolved: view.mode === 'level' ? view.level : view.mode === 'off' ? 'none' : 'auto',
	};
}

/** In-memory comparison only. A catalog refresh can redirect Auto, and a provider can be
 * reconfigured without changing its id. Never post this value or include it in logs. */
export function modelDestination(ctx: Context, model: string): string {
	const route = ctx.model.resolveRoute(model);
	const local = route.model.startsWith('local/');
	const entry = local ? undefined : ctx.model.providerFor(model);
	const providerId = local ? ctx.model.providerIdFor(model) : entry?.id ?? '';
	const resolved = ctx.model.modelName(model);
	const identity = [model, route.hostId, route.model, providerId, resolved];
	if (local) {
		const row = ctx.model.localProviders().find(provider => provider.id === providerId);
		const bridge = ctx.model.localStatus();
		return JSON.stringify([...identity, row?.base, row?.definitionId, bridge.state, bridge.stale]);
	}
	return JSON.stringify([...identity, entry?.origin, entry?.base, entry?.wire, entry?.chatPath]);
}
