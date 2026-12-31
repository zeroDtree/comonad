// SPDX-License-Identifier: AGPL-3.0-only

/** Only CLI responses use the original stream. Diagnostics from loaded modules go to stderr. */
export const writeOutput = process.stdout.write.bind(process.stdout);

export function reserveOutput(): void {
	process.stdout.write = process.stderr.write.bind(process.stderr);
}
