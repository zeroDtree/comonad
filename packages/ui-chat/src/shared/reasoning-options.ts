// SPDX-License-Identifier: AGPL-3.0-only
import type { ThinkingView } from '@comonad/model';

type ThinkingFacts = Pick<ThinkingView, 'efforts' | 'canDisable' | 'defaultEffort'> & { supported?: boolean };

export function effortLabel(id: string): string {
	if (id === 'none') {
		return 'Off';
	}
	if (id === 'persistent') {
		return 'Persistent';
	}
	return id === 'xhigh' ? 'XHigh' : id.charAt(0).toUpperCase() + id.slice(1);
}

/** An empty list, a missing profile, and support for turning reasoning off are distinct. */
export function effortOptions(facts?: ThinkingFacts) {
	const unavailable = facts?.supported === false;
	const levels = unavailable ? [] : [...new Set(facts?.efforts || [])].filter(id => id !== 'none' && id !== 'auto' && id !== 'persistent');
	const canDisable = !unavailable && facts?.canDisable === true;
	const hint = unavailable
		? 'This model does not support reasoning controls.'
		: !facts || facts.supported === undefined
			? levels.length ? 'Model support is unconfirmed. These levels come from the protocol.' : 'Reasoning capabilities are unknown.'
			: levels.length ? 'Available levels come from this model and its protocol.' : 'This model has no selectable effort levels.';
	const provider = facts?.defaultEffort ? 'Provider default (' + effortLabel(facts.defaultEffort) + ').' : 'Provider default.';
	return { levels, canDisable, hint, provider };
}

export function effortValue(preference: string, resolved?: string): string {
	if (preference === 'persistent') {
		return 'Persistent';
	}
	const label = effortLabel(preference);
	return resolved && resolved !== preference ? label + ' → ' + effortLabel(resolved) : label;
}
