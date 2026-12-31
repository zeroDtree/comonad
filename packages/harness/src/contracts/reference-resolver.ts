// SPDX-License-Identifier: AGPL-3.0-only
import type { DocumentAttachment, ImageAttachment, ReferenceRequest, TextAttachment } from '@comonad/model';

export interface ReferenceLimits {
	perReference: number;
	total: number;
	references: number;
	folderEntries: number;
	mentionItems: number;
	/** Files the picker indexes before it starts truncating a very large workspace. */
	indexFiles: number;
	queryChars: number;
	maxReadBytes: number;
	maxImageBytes: number;
	maxImages: number;
	maxImageTotalBytes: number;
	maxDocumentBytes: number;
	maxDocuments: number;
	maxDocumentPages: number;
	maxDocumentTotalPages: number;
	maxDocumentText: number;
}

/** What a resolver produces; the core stamps `origin` before placing it. */
export type ResolvedPart =
	| Omit<TextAttachment, 'origin'>
	| Omit<ImageAttachment, 'origin'>
	| Omit<DocumentAttachment, 'origin'>;

export interface ClaimInput {
	reference: ReferenceRequest;
	path: string;
	displayPath: string;
	size: number;
	head: Uint8Array;
}

export interface ResolveInput extends ClaimInput {
	readText(maxBytes: number): Promise<string>;
	readBytes(maxBytes: number): Promise<Uint8Array>;
	store(data: Uint8Array, name?: string): Promise<Omit<ImageAttachment, 'origin'> | Omit<DocumentAttachment, 'origin'>>;
	limits: ReferenceLimits;
	signal: AbortSignal;
}

export interface ReferenceResolver {
	id: string;
	/** Lower claims first. Built-in text is the fallback, after every registered resolver. */
	priority?: number;
	mimes?: readonly string[];
	extensions?: readonly string[];
	claim(input: ClaimInput): boolean | Promise<boolean>;
	resolve(input: ResolveInput): Promise<ResolvedPart[]>;
}
