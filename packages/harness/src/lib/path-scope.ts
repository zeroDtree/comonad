// SPDX-License-Identifier: AGPL-3.0-only
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Lexical containment, inclusive of the root. Resolve symlinks first for physical access checks. */
export function isInside(root: string, target: string): boolean {
	const path = relative(resolve(root), resolve(target));
	return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}
