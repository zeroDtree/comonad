// SPDX-License-Identifier: AGPL-3.0-only
export { diffLines, editForHunk, hunkKey, type LineHunk, revertHunk, sameDocumentText, splitLines, stripEol } from './lib/line-diff';
export { formatReference, MAX_REFERENCES, referenceKey, type ReferenceLike } from './lib/reference-format';
export { isComonadPath, type FileChange, type JournalEntry, type JournalFile } from './lib/journal';
