// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(__dirname, '..', '..');

test('catalog changes have a typed event', () => {
	const events = readFileSync(join(root, 'src', 'events.ts'), 'utf8');
	assert.match(events, /'model\/local-catalog-changed'/, 'a local edit has its own event');
});

test('notice cards survive projection and are sanitized on load', () => {
	const turns = readFileSync(join(root, 'src', 'lib', 'turns.ts'), 'utf8');
	const sessions = readFileSync(join(root, 'src', 'services', 'sessions.ts'), 'utf8');
	assert.ok(turns.includes('notice?: PromptNotice') && turns.includes('...(message.notice ? { notice: message.notice } : {})'));
	assert.ok(
		sessions.includes('function sanitizePromptNotice(') && sessions.includes('sanitizePromptNotice(_notice)'),
		'a card read back from disk is bounded like any other stored field',
	);
});

test('summaries never insert a transient progress label', () => {
	assert.ok(!readFileSync(join(root, 'src', 'services', 'agent.ts'), 'utf8').includes('Summarizing the conversation'));
});

test('skill mentions stay structural from parsing through resolution', () => {
	const agent = readFileSync(join(root, 'src', 'services', 'agent.ts'), 'utf8');
	const references = readFileSync(join(root, 'src', 'services', 'references.ts'), 'utf8');
	const mentions = readFileSync(join(root, 'src', 'lib', 'skill-mentions.ts'), 'utf8');
	// Resolution skips a skill pick; the ingest whitelist never filters one away.
	assert.ok(references.includes("if (request.kind === 'skill') {"), 'resolution skips skill picks');
	const wanted = agent.slice(agent.indexOf('function wantedReferences('), agent.indexOf('function referenceRequests('));
	assert.ok(!wanted.includes('skill'), 'the span ingest whitelist keeps skill picks');
	// The scanner builds its ref from the one grammar the pill types export.
	assert.ok(!mentions.includes('parseSkillMentions') && !mentions.includes('FULLWIDTH_SIGIL'), 'nothing reads prose for a name');
	// The prompt rules dropped the prose-naming trigger: only a pick or a description match loads.
	const skillsSource = readFileSync(join(root, 'src', 'lib', 'skills.ts'), 'utf8');
	assert.ok(!skillsSource.includes('names a skill in plain text'), 'prose naming is not a trigger');
	assert.ok(skillsSource.includes('written in plain prose is not a request'), 'the rules say prose is inert');
});

test('quiet reply history retains attachments and valid anchors', () => {
	const sessions = readFileSync(join(root, 'src', 'services', 'sessions.ts'), 'utf8');
	assert.match(sessions, /quietReplies\?: QuietReply\[\]/);
	assert.match(sessions, /addQuietReply\(id: string/);
	assert.match(sessions, /dismissQuietReply\(id: string, replyId: string\)/);
	assert.match(sessions, /sanitizeQuietReply\(/);
	assert.match(sessions, /sanitizeQuietReplies\(/);
	assert.match(sessions, /sanitizeQuietImages\(/);
	assert.match(sessions, /quietReplies: sanitizeQuietReplies/, 'a stored history is sanitised on load');
	assert.match(sessions, /quietReply: _legacyQuiet/, 'the single-card build is migrated');
	assert.match(sessions, /quietReplies: undefined/, 'a fork starts without the source history');
	const attachments = sessions.slice(sessions.indexOf('attachmentIds(): Set<string>'), sessions.indexOf('private sweepAttachments'));
	assert.match(attachments, /session\.quietReplies/, 'quiet images are kept alive for the sweep');
	assert.match(sessions, /anchor: number/, 'the card names its place in the chat');
	assert.match(sessions, /sanitizeQuietReply\(reply, session\.transcript\.length, randomUUID\(\)\)/, 'the service writes the anchor itself');
	assert.match(sessions, /sanitizeQuietReplies\(session\.quietReplies, transcript\.length, _legacyQuiet\)/, 'a stored anchor is read against the transcript it names');
	assert.match(sessions, /Math\.min\(raw\.anchor, transcriptLength\)/, 'a position past the transcript is clamped to its end');
	assert.match(sessions, /return replies\.length \? replies : undefined;/, 'every stored card survives a reload');
	assert.match(sessions, /session\.quietReplies = \[\.\.\.\(session\.quietReplies \?\? \[\]\), clean\];/, 'a new card is appended, never trimmed');
	assert.doesNotMatch(sessions, /MAX_QUIET_REPLIES/, 'the history is not capped: a card is never dropped for being old');
});
