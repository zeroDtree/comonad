// SPDX-License-Identifier: AGPL-3.0-only
import { suite, test } from 'node:test';
import * as assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReferenceRequest } from '../src/lib/types';
import { asReferenceRequests, formatReference, referenceKey } from '../src/lib/references';
import { SKILL_REF_PATTERN, asReferenceLike, isSkillRef, type ReferenceLike } from '../src/lib/reference-format';
import { asReferenceSpans } from '../src/lib/reference-spans';
import { expandSkillMentions } from '../src/lib/skill-mentions';
import { parseSkill, type Skill } from '../src/lib/skills';
import { scopeOf } from '../src/services/references';
import { createTestKernel } from '../src/testing';

/** A real parsed skill, so the pill tests run the production parser over the ref they mention. */
function skillOf(name: string): Skill {
	const root = '/skills/' + name;
	const parsed = parseSkill({
		text: '---\nname: ' + name + '\ndescription: ' + name + ' does the thing.\n---\n\n# ' + name + '\n',
		file: root + '/SKILL.md',
		root,
		source: 'comonad',
		scope: 'workspace',
	});
	assert.ok(parsed.ok, 'the skill parses');
	return parsed.skill;
}

suite('Skill mention pills', () => {
	test('a skill pick round-trips its notation and refuses every malformed ref', () => {
		// The notation is the sigil plus the bare ref: never quoted, because the ref grammar has no
		// space or quote in it.
		assert.strictEqual(formatReference({ kind: 'skill', path: 'demo' }), '$demo');
		assert.strictEqual(formatReference({ kind: 'skill', path: 'comonad:demo' }), '$comonad:demo');
		assert.strictEqual(SKILL_REF_PATTERN, '[a-z0-9][a-z0-9-]*(?::[a-z0-9-]+)?');
		// The ref grammar is whole-string: `name` or `source:name`, lowercase, digit-led allowed.
		for (const ref of ['demo', '2fa', 'a-b2', 'comonad:demo', 'source:a-b']) {
			assert.ok(isSkillRef(ref), ref);
		}
		for (const ref of ['', 'Demo', 'a b', '\x241', 'a_b', '-a', 'a:b:c', 'a:', ':a', 'src/demo.md']) {
			assert.ok(!isSkillRef(ref), JSON.stringify(ref));
		}
		// A pick parses back to the same request and formats back to the same notation.
		const picked = asReferenceLike({ kind: 'skill', path: 'comonad:demo' });
		assert.deepStrictEqual(picked, { kind: 'skill', path: 'comonad:demo' });
		assert.strictEqual(formatReference(picked!), '$comonad:demo');
		assert.strictEqual(referenceKey(picked!), 'skill|comonad:demo||');
		// A skill ref is not a path: uppercase, a space, a dollar-led token and an overlong name are
		// not refs, and a skill carries neither a range nor a symbol.
		for (const path of ['Demo', 'a b', '\x241', 'src/demo.md', 'x'.repeat(1_025)]) {
			assert.strictEqual(asReferenceLike({ kind: 'skill', path }), undefined, JSON.stringify(path));
		}
		assert.strictEqual(asReferenceLike({ kind: 'skill', path: 'demo', range: { start: 1, end: 2 } }), undefined);
		assert.strictEqual(asReferenceLike({ kind: 'skill', path: 'demo', symbol: 'A' }), undefined);
		assert.strictEqual(asReferenceLike({ kind: 'skill', path: '' }), undefined);
		// The webview-facing list parser agrees, so a skill pick is a request on every surface.
		assert.deepStrictEqual(asReferenceRequests([{ kind: 'skill', path: 'demo' }]), [{ kind: 'skill', path: 'demo' }]);
	});

	test('an ingest keeps a skill pill only verbatim and only as a pick the turn carries', () => {
		const text = 'use $demo now';
		const request: ReferenceLike = { kind: 'skill', path: 'demo' };
		const span = { start: 4, end: 9, request };
		assert.strictEqual(text.slice(span.start, span.end), formatReference(request), 'the notation reads back verbatim');
		assert.deepStrictEqual(asReferenceSpans([span], text, [request], 'ingest'), [span]);
		// The whitelist is the turn's picks: a span whose pick the turn does not carry is dropped.
		assert.deepStrictEqual(asReferenceSpans([span], text, [], 'ingest'), []);
		// A rewritten notation is not the one the formatter writes, so ingest refuses it.
		assert.deepStrictEqual(asReferenceSpans([{ start: 4, end: 8, request }], text, [request], 'ingest'), []);
		// A stored prompt is shape-checked only, so a session written by an older build keeps its pills.
		assert.deepStrictEqual(asReferenceSpans([{ start: 4, end: 8, request }], text, [], 'load'), [{ start: 4, end: 8, request }]);
	});

	test('the expansion shifts spans onto its tail, where the notation still reads back verbatim', () => {
		const skill = skillOf('demo');
		const input = 'look $demo now';
		const request: ReferenceLike = { kind: 'skill', path: 'demo' };
		const spans = [{ start: 5, end: 10, request }];
		const expansion = expandSkillMentions([skill], input, spans);
		assert.strictEqual(expansion.loads.length, 1);
		const prompt = expansion.text;
		assert.ok(prompt.endsWith(input), 'the original text is the exact suffix of the expansion');
		// The rule the panel stores by: spans keep only under the suffix shift, and the shifted pill
		// notation then passes ingest verbatim against the expanded turn text.
		const shift = prompt.length - input.length;
		assert.ok(shift > 0);
		const moved = spans.map((span) => ({ ...span, start: span.start + shift, end: span.end + shift }));
		for (const span of moved) {
			assert.strictEqual(prompt.slice(span.start, span.end), formatReference(span.request), 'the shifted notation reads back verbatim');
		}
		assert.deepStrictEqual(asReferenceSpans(moved, prompt, [request], 'ingest'), moved, 'ingest accepts the shifted pills');
		// A hand-typed mention has no pick and no span — it loads nothing and says nothing.
		assert.deepStrictEqual(expandSkillMentions([skill], 'go $demo', []), { text: 'go $demo', loads: [], notices: [] });
	});

	test('resolveAll skips a skill pick whole: no attachment, no error part', async () => {
		const kernel = await createTestKernel();
		try {
			writeFileSync(join(kernel.host.workspace(), 'a.ts'), 'export const a = 1;\n');
			const skill: ReferenceRequest = { kind: 'skill', path: 'demo' };
			const scope = scopeOf(kernel.ctx.agent.policyFor());
			const skipped = await kernel.ctx.references.resolveAll([skill], scope, new AbortController().signal);
			assert.deepStrictEqual(skipped.attachments, [], 'a skill pick resolves to nothing');
			assert.strictEqual(skipped.errors, undefined, 'and reports no error');
			assert.strictEqual(skipped.notices, undefined);
			const mixed = await kernel.ctx.references.resolveAll([skill, { kind: 'file', path: 'a.ts' }], scope, new AbortController().signal);
			assert.strictEqual(mixed.attachments.length, 1, 'only the file beside it resolves');
			assert.strictEqual(mixed.attachments[0]!.source?.path, 'a.ts');
			assert.strictEqual(mixed.errors, undefined);
		} finally {
			await kernel.dispose();
		}
	});
});
