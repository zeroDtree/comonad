// SPDX-License-Identifier: AGPL-3.0-only
export type { ReferenceResolver } from './contracts/reference-resolver';
export type { DocumentAttachment } from '@comonad/model';

export interface ChatAssetSpec {
	/** A stable id: registering it again replaces the earlier contribution. */
	id: string;
	/** Absolute paths, in load order, for the client's scripts. */
	scripts?: string[];
	/** Absolute paths, in load order, for the client's stylesheets. */
	styles?: string[];
	/** Extra folders the client may read from — fonts or images beside the files above. */
	roots?: string[];
}
