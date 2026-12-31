// SPDX-License-Identifier: AGPL-3.0-only
// Use the same version boundaries for local preparation and GitHub release notes.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const sections = markdown => markdown.split(/(?=^##[ \t])/m);
const body = section => section.replace(/^##[^\n]*/, '').trim();
const matches = (section, version) => section.startsWith(`## [${version}]`);

export function releaseNotes(markdown, version) {
	const entries = sections(markdown).filter(section => matches(section, version));
	if (entries.length !== 1 || !body(entries[0])) {
		throw new Error(`Expected exactly one non-empty CHANGELOG.md section for ${version}.`);
	}
	return body(entries[0]);
}

function commitNotes() {
	const tag = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], { encoding: 'utf8' }).stdout.trim();
	const notes = execFileSync('git', ['log', '--no-merges', '--pretty=- %s', tag ? '-50' : '-20',
		tag ? `${tag}..HEAD` : 'HEAD'], { encoding: 'utf8' }).trim();
	if (!notes) throw new Error('No changes to release. Supply --notes to prepare a metadata-only release.');
	return notes;
}

function prepare(markdown, version, custom) {
	const parts = sections(markdown);
	if (parts.some(section => matches(section, version))) {
		throw new Error(`CHANGELOG.md already has a ${version} section`);
	}
	// Historical entries contain their own [Unreleased] sections. Only promote the leading one.
	const index = parts.findIndex(section => /^## (?:Unreleased|\[)/.test(section));
	const history = index < 0 ? [] : parts.splice(index);
	const pending = /^## (?:Unreleased|\[Unreleased\])[ \t]*\r?$/m.test(history[0] ?? '')
		? body(history.shift())
		: '';
	const notes = custom || pending || commitNotes();
	if (/^##[ \t]/m.test(notes)) throw new Error('Use ### for headings inside release notes.');
	const date = new Date().toISOString().slice(0, 10);
	return [parts.join('').trimEnd(), '## Unreleased', custom && pending, `## [${version}] — ${date}`,
		notes, history.join('').trimEnd()].filter(Boolean).join('\n\n') + '\n';
}

if (process.argv[1] === import.meta.filename) {
	const { positionals, values } = parseArgs({ allowPositionals: true, options: {
		notes: { type: 'string' }, write: { type: 'boolean' }, 'base-url': { type: 'string' },
	} });
	const [command, version] = positionals;
	if (positionals.length !== 2 || !['prepare', 'extract'].includes(command) || !/^\d+\.\d+\.\d+$/.test(version)) {
		throw new Error('Usage: node scripts/changelog.mjs prepare x.y.z [--notes TEXT] [--write] | extract x.y.z [--base-url URL]');
	}
	const file = 'CHANGELOG.md';
	const source = readFileSync(file, 'utf8');
	if (command === 'prepare') {
		const updated = prepare(source, version, values.notes?.trim());
		if (values.write) writeFileSync(file, updated);
		else console.log(releaseNotes(updated, version));
	} else {
		const notes = releaseNotes(source, version);
		const base = values['base-url'];
		// GitHub renders relative links against the release page, outside the source tree.
		console.log(base ? notes.replace(/\]\((?![a-z][a-z0-9+.-]*:|[#/])([^\s)]+)\)/gi,
			(_, path) => `](${new URL(path, base)})`) : notes);
	}
}
