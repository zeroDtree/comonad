// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, Plugin } from 'cordis';
import type { ReferenceResolver } from '@comonad/harness/plugin-api';
import { pdfResolver } from './extract';

export { pdfResolver };

/**
 * PDF documents for Comonad, as an installable row.
 *
 * The plugin contributes one reference resolver: `%PDF-` files are parsed for their text, page by
 * page. The core keeps the message model, budgets, framing and placement; turning this row off
 * removes PDF support without touching anything already stored in a transcript.
 */

export async function apply(ctx: Context): Promise<void> {
	const registry: { register(value: ReferenceResolver): () => void } | undefined = ctx.get('references');
	if (!registry) {
		throw new Error('The pdf plugin requires the references service');
	}
	ctx.effect(() => registry.register(pdfResolver));
}

const plugin: Plugin.Function = apply;
Object.defineProperty(plugin, 'name', { value: 'pdf', configurable: true });
plugin.inject = ['references'];
export default plugin;
