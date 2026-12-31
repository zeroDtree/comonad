// SPDX-License-Identifier: AGPL-3.0-only
/** The process environment is a capability. Copy only what a child needs to start. */
const INHERITED = [
	'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
	'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
	...(process.platform === 'win32' ? [
		'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
		'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
	] : []),
];

/**
 * Each configured environment belongs to one server or hook. Literal values are never expanded
 * from the host, so a project cannot request a private variable by naming it.
 */
export function sanitizedEnv(configured?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = Object.create(null);
	for (const name of INHERITED) {
		const value = process.env[name];
		if (value !== undefined) {
			env[name] = value;
		}
	}
	for (const [name, value] of Object.entries(configured ?? {})) {
		if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/^COMONAD_(?:BROKER|SANDBOX)_/i.test(name) &&
			typeof value === 'string' && !value.includes('\0')) {
			env[name] = value;
		}
	}
	// Node otherwise copies its coverage destination even when spawn has an explicit env.
	env.NODE_V8_COVERAGE = undefined;
	return env;
}
