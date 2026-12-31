// SPDX-License-Identifier: AGPL-3.0-only
import {
	Checkpoints,
	clearWorkspaceIgnoreCache,
	createTestKernel,
	DEFAULT_PROMPT_FOLD_LINES,
	fsTools,
	issueAuthorization,
	MAX_PASTED_TEXT_CHARS,
	MAX_PASTED_TEXTS,
	pluginHost,
	Settings,
	useFakeModel,
} from '@comonad/harness/testing';
import { hunkKey, type ReferenceLike } from '@comonad/harness/browser';
import { type Host, hostStorage, type ReferenceRequest, type ToolCall } from '@comonad/harness';
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { renderPromptHtml } from '../shared/prompt-html';
import { messageTime } from '../shared/message-time';
import { fenceFor, inlineCode, selectsWholeBlock, wrapTex } from 'comonad-plugin-math/format';
import { mentionItems, mentionResults, WorkspaceFileCache } from '../ui/mentions';
import { pdfResolver } from 'comonad-plugin-pdf/extract';
import { checkpointsPlugin } from '../ui/checkpoints';
import { vscodeTools } from '../tools/vscode';
import { Context } from 'cordis';
import { PLUGINS, ROWS } from '../app';
import { slashCommands } from '../ui/slash';
import mathEntry from 'comonad-plugin-math';
import { ChatWebviewAssets } from '../ui/chat-assets';
import {
	MAX_ANSWER_CHARS,
	chatDocument,
	clampLineRange,
	repaintsAfterForeignTurn,
	sanitizeQuestionAnswers,
	sessionDetail,
	statusDetail,
} from '../ui/chat-panel';
import { parseSetupRef, providerStatusRow, settingsDocument, settingsPanel } from '../ui/settings-panel';
import { applyFileReviewChanges, fileReviewDocument } from '../ui/file-review-editor';
import { reviewDocument } from '../ui/review-panel';
import { keepHunkAction, undoHunkAction } from '../ui/hunk-actions';

/** The math plugin, built by `npm run compile` beside the host. */
const MATH_PACKAGE = join(__dirname, '..', '..', 'packages', 'comonad-plugin-math');
const MATH_RESOURCES = join(MATH_PACKAGE, 'resources');

const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: '1', name, arguments: JSON.stringify(args) });

/**
 * The per-file journal against a real shadow repository on a temporary disk. These tests cover
 * what the review relies on: nothing outside the journal is touched, unsaved text and outside
 * edits refuse before any write, and restores put back exactly the files written after a point.
 */

interface Harness {
	ctx: Context;
	root: string;
	work: string;
	checkpoints: Checkpoints;
	/** Change the raw settings store between reads; `Settings.get()` reads it each time. */
	setConfig(patch: Record<string, unknown>): void;
	dispose(): void;
}

async function harness(): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), 'comonad-journal-'));
	const work = join(root, 'ws');
	mkdirSync(work, { recursive: true });
	const values: Record<string, unknown> = {};
	const host = {
		storage: hostStorage(join(root, 'storage')),
		resourceRoot: undefined,
		home: () => root,
		workspace: () => work,
		trusted: () => true,
		config: () => values,
		layers: () => ({ user: values, workspace: {} }),
		update: async () => undefined,
		updateMany: async () => undefined,
		secret: async () => undefined,
		setSecret: async () => undefined,
		env: () => undefined,
		remoteName: () => undefined,
		sandboxKind: () => 'bwrap' as const,
		ask: async () => [],
		notify: () => undefined,
	} as unknown as Host;
	const ctx = new Context();
	ctx.provide('host', host);
	const fiber = ctx.plugin(async function journal(child: Context) {
		await child.plugin(Settings);
		await child.plugin(Checkpoints);
	});
	await fiber;
	const checkpoints = ctx.checkpoints;
	return {
		ctx,
		root,
		work,
		checkpoints,
		setConfig(patch) {
			Object.assign(values, patch);
		},
		dispose() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/** Writes a file the way the agent's tools do: journal the before, write, journal the after. */
async function agentWrite(h: Harness, sessionId: string, turn: number, rel: string, content: string | null): Promise<void> {
	const before = await h.checkpoints.store(h.work, sessionId, rel);
	if (content === null) {
		rmSync(join(h.work, rel), { force: true });
	} else {
		mkdirSync(join(h.work, rel, '..'), { recursive: true });
		writeFileSync(join(h.work, rel), content);
	}
	const after = await h.checkpoints.store(h.work, sessionId, rel);
	await h.checkpoints.record(h.work, sessionId, turn, rel, before, after);
}

/** The prompt renderer is a pure module the guest and the tests both import. */
function promptRenderer(_js?: string): (text: string, spans?: readonly unknown[]) => string {
	return renderPromptHtml;
}

/** A tiny, valid PDF with one text line per page; enough for pdf.js without a binary fixture. */
function pdfOf(pages: readonly string[]): Buffer {
	const objects: string[] = [];
	const pageIds: number[] = [];
	const contentIds: number[] = [];
	let id = 3;
	for (let index = 0; index < pages.length; index += 1) {
		pageIds.push(id++);
		contentIds.push(id++);
	}
	const fontId = id++;
	objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
	objects[2] = `<< /Type /Pages /Kids [${pageIds.map((page) => `${page} 0 R`).join(' ')}] /Count ${pages.length} >>`;
	for (let index = 0; index < pages.length; index += 1) {
		objects[pageIds[index]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentIds[index]!} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
		const stream = `BT /F1 24 Tf 72 720 Td (${pages[index]}) Tj ET`;
		objects[contentIds[index]!] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
	}
	objects[fontId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
	let out = '%PDF-1.4\n';
	const offsets: number[] = [0];
	for (let index = 1; index < objects.length; index += 1) {
		offsets[index] = Buffer.byteLength(out);
		out += `${index} 0 obj\n${objects[index]}\nendobj\n`;
	}
	const xref = Buffer.byteLength(out);
	out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
	for (let index = 1; index < objects.length; index += 1) {
		out += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
	}
	out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, 'latin1');
}

/** Run a read-capability tool without a whole turn. */
function directToolContext(kernel: Awaited<ReturnType<typeof createTestKernel>>, callIds: readonly string[] = []) {
	const signal = new AbortController().signal;
	const sessionId = 'images';
	const batch = 0;
	return {
		sessionId,
		batch,
		authorization: issueAuthorization({ sessionId, batch, callIds }),
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		resolveReference: (path: string, options?: { range?: { start: number; end: number; unit: 'line' | 'page' } }) =>
			kernel.ctx.references.resolvePath(
				path,
				{
					workingDirectory: kernel.host.workspace(),
					sandboxMode: kernel.ctx.agent.policyFor().sandboxMode,
					denyReadPaths: kernel.ctx.agent.policyFor().denyReadPaths,
				},
				signal,
				options,
			),
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: {
			start: async () => ({ id: 't', command: '', cwd: '', startedAt: 0, output: '', exitCode: null }),
			read: () => '',
			stop: () => false,
			list: () => [],
		},
	};
}

suite('Comonad domain', () => {

	test('question answers are sanitized against the offered options', () => {
		assert.deepStrictEqual(sanitizeQuestionAnswers(['b', 'x', 'a'], ['a', 'b'], false), ['b']);
		assert.deepStrictEqual(sanitizeQuestionAnswers(['a', 'b', 'a'], ['a', 'b'], true), ['a', 'b']);
		assert.deepStrictEqual(sanitizeQuestionAnswers(['  text  '], undefined, false), ['text']);
		assert.deepStrictEqual(sanitizeQuestionAnswers(['   '], undefined, false), []);
		assert.deepStrictEqual(sanitizeQuestionAnswers('nope', undefined, false), []);
		const long = sanitizeQuestionAnswers(['x'.repeat(MAX_ANSWER_CHARS + 10)], undefined, false);
		assert.strictEqual(long[0]?.length, MAX_ANSWER_CHARS);
	});

	test('typed answers are accepted beside the offered options', () => {
		assert.deepStrictEqual(sanitizeQuestionAnswers(['a'], ['a', 'b'], false, 'c'), ['c']);
		assert.deepStrictEqual(sanitizeQuestionAnswers(['b', 'a'], ['a', 'b'], false, ''), ['b']);
		assert.deepStrictEqual(sanitizeQuestionAnswers(['a', 'b'], ['a', 'b'], true, 'c'), ['a', 'b', 'c']);
		assert.deepStrictEqual(sanitizeQuestionAnswers([], ['a', 'b'], true, 'c'), ['c']);
		assert.deepStrictEqual(sanitizeQuestionAnswers(['a'], ['a'], true, 'a'), ['a'], 'a duplicate is not repeated');
		assert.deepStrictEqual(sanitizeQuestionAnswers(['a', 'x', 'b'], ['a', 'b'], false, '   '), ['a']);
		assert.deepStrictEqual(sanitizeQuestionAnswers([], ['a'], false, 42), [], 'a non-string manual is ignored');
		assert.deepStrictEqual(sanitizeQuestionAnswers(['legacy'], undefined, false, 'typed'), ['typed']);
		assert.deepStrictEqual(sanitizeQuestionAnswers([], undefined, false, '  typed  '), ['typed']);
		const long = sanitizeQuestionAnswers([], ['a'], false, 'x'.repeat(MAX_ANSWER_CHARS + 10));
		assert.strictEqual(long[0]?.length, MAX_ANSWER_CHARS);
	});

	test('a turn this panel did not stream repaints the chat even while its own turn starts', () => {
		const panel = { ownSurface: 'panel', sessionId: 'chat', activeSessionId: 'chat' };
		// The preemption window: a `system` wake turn ends after `send()` set `running`, and that must
		// not stop the replay that draws its card.
		assert.strictEqual(repaintsAfterForeignTurn({ ...panel, surface: 'system' }), true, 'a wake turn must be replayed');
		assert.strictEqual(repaintsAfterForeignTurn({ ...panel, surface: 'panel' }), false, 'its own turn was streamed');
		assert.strictEqual(
			repaintsAfterForeignTurn({ ...panel, surface: 'system', sessionId: 'child' }),
			false,
			'a child run belongs to its own overlay',
		);
		assert.strictEqual(
			repaintsAfterForeignTurn({ ...panel, surface: 'system', activeSessionId: 'other' }),
			false,
			'a chat this panel is not showing',
		);
	});

	test('a path escape from edit_ranges is an error, not a success', async () => {
		const kernel = await createTestKernel({ config: { sandboxMode: 'workspace-write' as const } });
		try {
			await kernel.ctx.plugin(vscodeTools);
			const outcome = await kernel.ctx.tools.invoke(call('edit_ranges', { path: '../escape.txt', edits: [] }), directToolContext(kernel, ['1']));
			assert.strictEqual(outcome.isError, true);
			assert.match(outcome.content, /cannot write outside the workspace/);
		} finally {
			await kernel.dispose();
		}
	});

	test('denyReadPaths hide a nested secret from grep, listing and git', async () => {
		const kernel = await createTestKernel({ config: { denyReadPaths: ['src/secret.txt', '.env'] } });
		try {
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(vscodeTools);
			const workspace = kernel.host.workspace();
			mkdirSync(join(workspace, 'src'), { recursive: true });
			writeFileSync(join(workspace, 'src', 'secret.txt'), 'TOKEN=hidden-secret\n');
			writeFileSync(join(workspace, 'src', 'visible.txt'), 'TOKEN=visible\n');
			writeFileSync(join(workspace, '.env'), 'TOKEN=env-secret\n');
			writeFileSync(join(workspace, 'readme.txt'), 'hello\n');
			const grep = kernel.ctx.tools.get('grep_files');
			const list = kernel.ctx.tools.get('list_dir');
			const diff = kernel.ctx.tools.get('git_diff');
			assert.ok(grep && list && diff);
			const context = directToolContext(kernel);
			const hits = String(await grep.execute({ pattern: 'TOKEN', path: 'src' }, context));
			assert.match(hits, /visible\.txt/);
			assert.doesNotMatch(hits, /hidden-secret/);
			assert.doesNotMatch(hits, /secret\.txt/);
			const listing = String(await list.execute({ path: '.' }, context));
			assert.doesNotMatch(listing, /\.env/);
			assert.match(listing, /readme\.txt/);
			execFileSync('git', ['init'], { cwd: workspace });
			execFileSync('git', ['add', '.env', 'readme.txt'], { cwd: workspace });
			execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'seed'], { cwd: workspace });
			writeFileSync(join(workspace, '.env'), 'TOKEN=env-changed\n');
			writeFileSync(join(workspace, 'readme.txt'), 'hello world\n');
			const git = String(await diff.execute({}, context));
			assert.match(git, /hello world/);
			assert.doesNotMatch(git, /env-changed/);
			assert.doesNotMatch(git, /env-secret/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a `hidden` attribute hides, in both webview documents', () => {
		// A user-agent style is the weakest kind: `[hidden] { display: none }` loses to any class that
		// sets `display`, so an element toggled with the attribute simply stays visible. That is how the
		// world-book entry editor refused to fold — and how a folded entry's fields were still on screen
		// while nothing had wired them.
		for (const file of ['settings.css', 'chat.css']) {
			const css = readFileSync(join(__dirname, '..', '..', 'resources', file), 'utf8');
			assert.match(
				css,
				/\[hidden\]\s*\{[^}]*display:\s*none\s*!important/,
				`${file} must force \`[hidden]\` to hide, or every module in that document that toggles it breaks`,
			);
		}
	});

	test('the chat’s header is born folded: the chats list is all it holds', () => {
		// `#bar` is the recent-chats dropdown's frame and nothing else — with the list closed it is not
		// there at all. Born visible, it read as a black band under the title until the first state push
		// (which waits on model discovery): a shadow while the extension was still loading.
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /<header id="bar" hidden>/, 'the bar starts folded');
		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.css'), 'utf8');
		assert.match(css, /#bar\[hidden\]/, 'and the stylesheet knows how to hide it');
	});

	test('Prompts edits Comonad blocks and previews the assembled messages', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(panel, /tabButton\('prompts'/, 'the panel has a Prompts tab');
		assert.match(panel, /data-pane="prompts"/, 'and a pane for it');
		assert.match(panel, /<label>Comonad blocks<\/label>/, 'the editor lists Comonad blocks');
		assert.match(panel, /<label>Messages<\/label>/, 'and the assembled message preview');
		assert.ok(!/tabButton\('inspect'/.test(panel), 'Inspect is no longer a settings tab');
		assert.ok(!/data-inspect=/.test(panel), 'and it has no Inspect sub-tabs');
		assert.ok(!/Tool Policy Flow/.test(panel), 'the policy flow stays in the docs');

		assert.match(panel, /case 'prompts'/, 'the host answers the prompt list’s request on demand');
		assert.match(panel, /case 'savePrompts'/, 'and writes the edited block layout back');
		assert.match(panel, /case 'inspectPrompts'/, 'and the assembled-message preview');
		assert.match(panel, /ctx\.agent\.promptBlocks/, 'with the agent’s own named blocks');
		assert.match(panel, /ctx\.agent\.promptPreview\(session\.id\)/, 'and the assembled messages');

		assert.ok(!/id="pr-title"/.test(panel) && !/id="pr-view"/.test(panel), 'no side-by-side preview column');

		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /function renderPrompts/, 'renders the prompt layout');
		assert.match(guest, /case 'prompts':/, 'and handles the reply');
		assert.match(guest, /function openPromptDialog/, 'a row opens its own sheet');
		assert.match(guest, /pr-prefix/, 'where a Comonad row edits its static prefix');
		assert.ok(!/function renderPromptPreview/.test(guest), 'the old side-column preview is gone');
		assert.match(guest, /promptDrag/, 'rows can be dragged into a new order');
		assert.match(guest, /savePrompts/, 'and the block layout is saved on its own');
		assert.match(guest, /function renderInspectPrompts\(/, 'the guest renders the message sequence');
		assert.ok(!/JSON\.stringify\(preview\.messages/.test(guest), 'the pane is a list, not a JSON dump');
		assert.match(guest, /function messagePreviewText\(/, 'it builds a one-line preview per message');
		assert.match(guest, /function openInspectMessageDialog\(/, 'and opens the full message dialog');
		assert.match(guest, /type: 'inspectPrompts'/, 'and asks for it when the tab opens');
		assert.match(guest, /case 'inspectPrompts':/, 'and caches the answer');
		assert.ok(!/function showInspect/.test(guest), 'there is no Inspect sub-tab switch');

		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'settings.css'), 'utf8');
		assert.match(css, /#pr-wrap,/, 'the tab has its own layout');
		assert.match(css, /\.pr-row\s*\{/, 'with a row per prompt');
		assert.match(css, /\.pr-item\s*\{/, 'and a card that can be dragged');
		assert.match(css, /\.pr-dialog\s*\{/, 'the row sheet has its own overlay');
		assert.match(panel, /class="inspect-prompts-pane"/, 'the message pane has its own layout container');
		assert.match(panel, /id="inspect-prompts-list"/, 'and a message list, not a raw <pre>');
		assert.ok(!/<pre id="inspect-prompts"/.test(panel), 'the old JSON dump is gone');
		assert.match(css, /\.inspect-prompts-pane\s*\{[^}]*width:\s*100%/, 'the pane has an explicit full width');
		assert.match(css, /\.inspect-message-list\s*\{[^}]*width:\s*100%/, 'and so does the message list');
		for (const role of ['system', 'user', 'assistant', 'tool']) {
			assert.match(css, new RegExp('\\.inspect-message-' + role + '\\b'), `the ${role} role has its own color class`);
		}
	});

	test('Tools is the catalog: switches, order, offered reason and definitions', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(panel, /tabButton\('tools'/, 'the panel has a Tools tab');
		assert.match(panel, /data-pane="tools"/, 'and a pane for it');
		assert.match(panel, /id="tl-list"/, 'with the editable tool list');
		assert.match(panel, /case 'saveTools'/, 'the host writes the tool layout back');
		assert.match(panel, /ctx\.tools\.layout/, 'every tool in the user’s order');
		assert.match(panel, /parameters: tool\.parameters/, 'with each tool’s definition, schema included');
		assert.match(panel, /network: tool\.needsNetwork/, 'and whether it needs the network');
		assert.match(panel, /workspace: tool\.needsWorkspace/, 'and whether it needs a workspace');
		assert.match(guest, /function renderTools/, 'the guest renders the catalog');
		assert.match(guest, /function saveTools/, 'and saves the tool switches');
		assert.match(guest, /type: 'saveTools'/, 'through the tool save message');
		assert.ok(!/table\(\$\('tools'\)/.test(guest), 'the old read-only tools table is gone');
	});

	test('the agent tab carries the command timeout override', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(panel, /id="timeout-override"[^>]*data-key="commandTimeoutOverride"/, 'the override is a live agent-tab control');
		assert.match(panel, /commandTimeoutOverride: config\.commandTimeoutOverride/, 'its state is pushed with the rest of the agent config');
		assert.match(panel, /The model's fallback when it picks no timeout/, 'the number explains its fallback role');
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /checked\('timeout-override', config\.commandTimeoutOverride\)/, 'the guest renders it');
	});

	test('the agent tab carries the compaction settings', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(panel, /id="compaction-headroom"[^>]*data-key="compactionHeadroom"/, 'the headroom is a live agent-tab control');
		assert.match(panel, /id="compaction-retain"[^>]*data-key="compactionRetainPercent"/, 'the retain share sits beside it');
		assert.match(panel, /compactionHeadroom: config\.compactionHeadroom/, 'the headroom is pushed with the agent config');
		assert.match(panel, /compactionRetainPercent: config\.compactionRetainPercent/, 'and so is the retain share');
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /put\(\$\('compaction-headroom'\), String\(config\.compactionHeadroom\)\)/, 'the guest renders the headroom');
		assert.match(guest, /put\(\$\('compaction-retain'\), String\(config\.compactionRetainPercent\)\)/, 'and the retain share');
	});

	test('the UI tab carries the question notification switch', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(panel, /id="question-notification"[^>]*data-key="questionNotification"/, 'the switch is a live UI-tab control');
		assert.match(panel, /questionNotification: config\.questionNotification/, 'its state is pushed with the rest of the config');
		assert.match(panel, /<h2 class="group-title">Notifications<\/h2>/, 'it has its own notifications group');
		assert.match(
			panel,
			/Show a VS Code notification when a question waits for an answer and the chat panel is closed\./,
			'the hint explains when it fires',
		);
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /checked\('question-notification', config\.questionNotification\)/, 'the guest renders it');
	});

	test('the UI tab carries the folded prompt height', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(
			panel,
			/id="prompt-fold-lines"[^>]*min="3"[^>]*max="40"[^>]*data-key="promptFoldLines"/,
			'the height is a live UI-tab control',
		);
		assert.match(panel, /promptFoldLines: config\.promptFoldLines/, 'its state is pushed with the rest of the config');
		assert.match(panel, /How many lines a long prompt keeps before it folds/, 'the hint explains the number');
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /put\(\$\('prompt-fold-lines'\), String\(config\.promptFoldLines\)\)/, 'the guest renders it');
	});

	test('the UI tab carries the process auto-collapse switch', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(
			panel,
			/id="auto-collapse-process"[^>]*data-key="autoCollapseProcess"/,
			'the switch is a live UI-tab control',
		);
		assert.match(panel, /autoCollapseProcess: config\.autoCollapseProcess/, 'its state is pushed with the rest of the config');
		assert.match(panel, /When a reply finishes, hide its thought blocks and tool cards/, 'the hint explains the default');
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /checked\('auto-collapse-process', config\.autoCollapseProcess\)/, 'the guest renders it');
		const chat = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(chat, /autoCollapseProcess: config\.autoCollapseProcess/, 'the chat snapshot carries the setting');
	});

	test('the UI tab carries the .comonad review exclusion switch', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.match(panel, /id="exclude-comonad"[^>]*data-key="excludeComonadFromReview"/, 'the switch is a live UI-tab control');
		assert.match(
			panel,
			/excludeComonadFromReview: config\.excludeComonadFromReview/,
			'its state is pushed with the rest of the config',
		);
		assert.match(panel, /<h2 class="group-title">Review<\/h2>/, 'it has its own review group');
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(guest, /checked\('exclude-comonad', config\.excludeComonadFromReview\)/, 'the guest renders it');
		assert.match(panel, /id="exclude-gitignored"[^>]*data-key="excludeGitignoredFromReferences"/);
		assert.match(panel, /id="exclude-comonad-refs"[^>]*data-key="excludeComonadFromReferences"/);
		assert.match(guest, /checked\('exclude-gitignored', config\.excludeGitignoredFromReferences\)/);
		assert.match(guest, /checked\('exclude-comonad-refs', config\.excludeComonadFromReferences\)/);
		assert.match(panel, /id="grep-max-hits"[^>]*data-key="grepMaxHits"/);
		assert.match(guest, /put\(\$\('grep-max-hits'\), String\(config\.grepMaxHits\)\)/);
		assert.match(
			readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'file-review-editor.ts'), 'utf8'),
			/includeExcluded: true/,
			'an explicit file open still asks for the hidden file',
		);
	});

	test('a write without a scope follows the layer that already owns the key', async () => {
		const kernel = await createTestKernel();
		try {
			// The workspace file shadows the user value; writing the user one would leave the panel
			// reading the workspace's old value back, which is how saving looked like it undid itself.
			kernel.host.workspaceValues.model = 'workspace-model';
			await kernel.ctx.settings.update('model', 'next');
			assert.strictEqual(kernel.host.workspaceValues.model, 'next', 'the owning workspace layer is written');
			assert.strictEqual(kernel.host.values.model, 'auto', 'the user layer keeps its own value');

			// A key no project owns goes to the user: one configuration follows every window.
			await kernel.ctx.settings.update('network', true);
			assert.strictEqual(kernel.host.values.network, true);
			assert.strictEqual(kernel.host.workspaceValues.network, undefined);

			// An explicit scope is obeyed even when the other layer owns the key.
			await kernel.ctx.settings.update('model', 'user-model', 'user');
			assert.strictEqual(kernel.host.values.model, 'user-model');
			assert.strictEqual(kernel.host.workspaceValues.model, 'next');
			assert.deepStrictEqual(kernel.host.writes.at(-1), { key: 'model', value: 'user-model', scope: 'user' });
		} finally {
			await kernel.dispose();
		}
	});

	test('the chat composer saves its picks to the active session', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(
			panel,
			/const sessionTarget = \(\): Session => ctx\.sessions\.active\(\) \?\? ctx\.sessions\.ensureActive\(ctx\.agent\.policyFor\(\)\)/,
			'the composer resolves the active chat (or a draft) as the target',
		);
		assert.ok(!panel.includes('composerScope'), 'the old file-scoped composer helper is gone');
		assert.match(panel, /ctx\.sessions\.updateSettings\(sessionTarget\(\), patch\)/, 'the helper writes the Session layer');
		for (const call of [
			'saveSessionSettings({ mode: message.mode as WorkMode })',
			'saveSessionSettings({ approval: message.approval as Approval })',
			'saveSessionSettings({ sandboxMode: message.sandboxMode as SandboxMode })',
			'saveSessionSettings({ reasoningEffort: asReasoningEffort(message.effort) })',
			'saveSessionSettings({ contextWindow: Math.max(0, Number(message.window) || 0) })',
			'saveSessionSettings({ model })',
		]) {
			assert.ok(panel.includes(call), `${call} writes the active chat`);
		}
		assert.match(panel, /ctx\.sessions\.updateSettings\(session, \{[\s\S]*?mode: buildMode/, 'the plan card writes its model and mode to the chat');
		assert.match(panel, /const refreshSession = \(session = ctx\.sessions\.active\(\)\): void/, 'a session refresh resolves the active chat once');
		assert.match(panel, /ctx\.on\('sessions\/changed', scheduleSessionRefresh\)/, 'session changes use the coalesced refresh');
		assert.ok(!panel.includes("ctx.on('sessions/changed', refresh)"), 'a session change no longer rebuilds the model list');
		const status = readFileSync(join(root, 'src', 'ui', 'status.ts'), 'utf8');
		assert.ok(!status.includes('composerScope'), 'the status bar keeps the implicit rule');
	});

	test('the manifest runs as a workspace extension with limited trust', () => {
		const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
			extensionKind?: string[];
			capabilities?: { virtualWorkspaces?: boolean; untrustedWorkspaces?: { supported?: string } };
		};
		// The agent runs where the workspace is, exactly like Cursor's server and Copilot's
		// workspace extension; credentials stay in client-side SecretStorage.
		assert.deepStrictEqual(manifest.extensionKind, ['workspace'], 'the agent runs with the workspace');
		assert.strictEqual(manifest.capabilities?.virtualWorkspaces, false, 'node:fs needs a real file system');
		assert.strictEqual(manifest.capabilities?.untrustedWorkspaces?.supported, 'limited', 'project plugins and hooks need trust');
	});

	test('the workspace extension and its local host share one version', () => {
		// `out/test` → apps/vscode → apps → the monorepo root.
		const repo = join(__dirname, '..', '..', '..', '..');
		const versionOf = (path: string): string =>
			(JSON.parse(readFileSync(join(repo, path), 'utf8')) as { version: string }).version;
		const version = versionOf('apps/vscode/package.json');
		assert.strictEqual(versionOf('apps/vscode-local/package.json'), version, 'both extensions ship one version');
		assert.strictEqual(versionOf('package.json'), version, 'the monorepo root follows');
		assert.strictEqual(versionOf('packaging/comonad-extension-pack/package.json'), version, 'the extension pack follows');
		const bump = readFileSync(join(repo, 'scripts', 'bump-version.sh'), 'utf8');
		assert.ok(bump.includes('bump("apps/vscode-local/package.json"'), 'the release bump moves both extensions');
		const publish = readFileSync(join(repo, 'scripts', 'auto_publish.sh'), 'utf8');
		assert.ok(publish.includes('apps/vscode-local/package.json'), 'publishing validates the local manifest');
	});

	test('the manifest contributes the file review custom editor, not a webview panel', () => {
		const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
			activationEvents?: string[];
			contributes: { customEditors?: Array<{ viewType?: string; priority?: string; selector?: Array<{ filenamePattern?: string }> }> };
		};
		const fileReview = (manifest.contributes.customEditors ?? []).find((editor) => editor.viewType === 'comonad.fileReview');
		assert.ok(fileReview, 'the custom editor is contributed');
		assert.strictEqual(fileReview!.priority, 'option', 'normal file opens keep the text editor');
		assert.deepStrictEqual(fileReview!.selector, [{ filenamePattern: '*' }]);
		assert.ok(!(manifest.activationEvents ?? []).includes('onWebviewPanel:comonad.fileReview'), 'the panel view type is gone');
	});

	test('the settings panel injects every service it reads', () => {
		const root = join(__dirname, '..', '..');
		const source = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		// Cordis members that need no service of their own; every other `ctx.X` is an injected service.
		const members = new Set(['on', 'once', 'emit', 'get', 'inject', 'effect', 'plugin', 'provide', 'scope', 'dispose']);
		const used = [...new Set([...source.matchAll(/\bctx\.([a-zA-Z]+)/g)].map((match) => match[1]!))]
			.filter((name) => !members.has(name))
			.sort();
		const inject = ((settingsPanel as unknown as { inject?: readonly string[] }).inject ?? []).slice().sort();
		// A service read without an injection throws `cannot get property "X" without inject` the moment
		// the panel builds its state — which takes every dropdown on the page down with it.
		assert.deepStrictEqual(inject, used);
	});

	test('the settings panel exposes dangerous commands and the review route', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const js = readFileSync(join(root, 'src', 'webview', 'settings.ts'), 'utf8');
		for (const id of ['dangerous-commands', 'route-dangerReview-provider', 'route-dangerReview']) {
			assert.ok(panel.includes(`id="${id}"`), `the panel has ${id}`);
		}
		assert.ok(panel.includes('DANGER_LABELS'), 'the policy labels are sent to the guest');
		assert.ok(js.includes("fillSelect($('dangerous-commands')"), 'the guest fills the control');
		assert.match(js, /function choiceName\(label/, 'the guest has a short label helper');
		assert.match(js, /optionNode\.textContent = choiceName\(entry\[1\]\)/, 'choice options display their short label');
		assert.match(js, /optionNode\.title = String\(entry\[1\]/, 'the full label stays available as a tooltip');
		assert.ok(js.includes("'dangerReview'"), 'the routing row is wired');
	});

	test('every UI surface injects the row services it reads', () => {
		const root = join(__dirname, '..', '..');
		const dir = join(root, 'src', 'ui');
		// Cordis members that need no service, plus the platform rows mounted above the plugin host:
		// every surface reaches those through its ancestors without an injection of its own.
		const free = new Set([
			'on', 'once', 'emit', 'get', 'inject', 'effect', 'plugin', 'provide', 'scope', 'dispose',
			'host', 'log', 'settings',
		]);
		// Helpers and pane factories take the caller's context; they are not plugins and declare no inject.
		const helpers = new Set(['hunk-actions.ts', 'journal-actions.ts', 'mentions.ts']);
		const scanned: string[] = [];
		for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts') && !helpers.has(name))) {
			const source = readFileSync(join(dir, file), 'utf8');
			const used = [...new Set([...source.matchAll(/\bctx\.([a-zA-Z]+)/g)].map((match) => match[1]!))]
				.filter((name) => !free.has(name))
				.sort();
			if (!used.length) {
				continue;
			}
			// A service read without an injection throws at the moment the surface can first reach the
			// branch that reads it — the `@` picker once died on a `references` read this way.
			const declared = /\.inject\s*=\s*\[([^\]]*)\]/.exec(source);
			assert.ok(declared, `${file} reads ${used.join(', ')} but declares no inject`);
			const inject = new Set([...declared![1].matchAll(/'([^']+)'/g)].map((match) => match[1]!));
			for (const name of used) {
				assert.ok(inject.has(name), `${file} reads ctx.${name} without inject`);
			}
			scanned.push(file);
		}
		assert.ok(scanned.includes('chat-panel.ts') && scanned.includes('participant.ts') && scanned.includes('slash.ts'), 'the scan sees the chat surfaces');
	});
});

suite('Cordis kernel', () => {

	test('a completed chat turn stays forkable while another reply streams', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const handler = panel.slice(panel.indexOf("case 'fork':"), panel.indexOf("case 'regenerate':"));
		assert.match(handler, /forkBoundary\(/, 'the handler resolves a safe boundary');
		assert.match(handler, /writingTranscript\(session\.id\)/, 'a transcript-writing run protects its tail');
		assert.doesNotMatch(handler, /sessionRunning\(session\.id\)/, 'a running chat is not rejected wholesale');
		assert.match(handler, /type: 'notice'/, 'an unavailable boundary is explained, not silently ignored');
		const helper = panel.slice(
			panel.indexOf('const writingTranscript ='),
			panel.indexOf('/** References picked'),
		);
		assert.match(helper, /trigger !== 'quiet' && trigger !== 'impersonate/);
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const row = guest.slice(guest.indexOf('function actionRow('), guest.indexOf('function copyAction('));
		assert.match(row, /button\.disabled = disabled === true/);
		const foot = guest.slice(guest.indexOf('function renderFoot('), guest.indexOf('function replyEl('));
		assert.match(foot, /disabled: busy/, 'only the live turn disables its own fork');
		assert.match(foot, /Wait for this turn to finish before forking from it/);
		assert.match(readFileSync(join(root, 'resources', 'chat.css'), 'utf8'), /\.msg-actions \.act:disabled/);
	});

	test('the settings panel is where the plugin list is read and changed', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const script = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(panel, /tabButton\('plugins'/, 'the panel has a Plugins tab');
		assert.match(panel, /data-pane="plugins"/, 'and a pane for it');
		// The host is what mounts this row, so the list has to be read when the tab is drawn.
		assert.match(panel, /ctx\.get\('plugins'\)/, 'the row that draws it does not inject the host’s own service');
		assert.match(panel, /case 'plugins'/, 'the host answers the pane');
		assert.match(panel, /pluginHost\(\)\?\.set\(/, 'a toggle goes through the host, so it is written down');
		assert.match(script, /function renderPlugins\(/, 'the pane renders the list');
		assert.match(script, /action: 'toggle'/, 'with a button per row');
		assert.match(script, /action: 'uninstall'/, 'and an Uninstall one for a row that is not built in');
		assert.match(script, /plugin-path/, 'a resolved file is a Path button');
		assert.match(script, /pathButton\.dataset\.tip = row\.target/, 'whose hover tip carries the full path');
		assert.match(panel, /installedDirOf\(/, 'the confirmation says what an uninstall would delete');
		assert.match(panel, /\.uninstall\(/, 'and the host undoes the install');
		assert.match(script, /plugin-error/, 'and a row that did not load says so');
	});

	test('the Subagents tab shows each role’s ceiling and grant defaults', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const script = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(panel, /capabilities: agent\.capabilities/, 'the host sends the role capabilities');
		assert.match(panel, /risk: agent\.risk/, 'and its read/write risk');
		assert.match(panel, /network: agent\.network/, 'and its network default');
		assert.match(panel, /subagentGrant\(config, agent\)/, 'the grant comes from the role, not a duplicate table');
		assert.match(script, /agent\.capabilities/, 'the pane renders the capabilities');
		assert.match(script, /agent\.risk/, 'and the risk');
	});

	test('the Plugins tab opens a dependency tree from a row, and draws no diagram of it', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const script = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(panel, /data-pane="plugins"/, 'the Plugins tab is the plugin list');
		assert.match(panel, /id="pg-detail-wrap"/, 'and holds the dependency tree');
		assert.match(panel, /case 'pluginTree'/, 'the host answers the per-row drill-down');
		assert.match(panel, /dependencies = pluginDependencies\(\)|dependencies: pluginDependencies\(\)/, 'and pushes what the table is built from');
		assert.match(script, /function renderPlugins\(/, 'the pane is a table');
		assert.match(script, /type: 'pluginTree'/, 'whose rows can be picked');
		assert.ok(!/function renderPluginDeps\(/.test(script), 'there is no second plugin table');
		// The diagram was asked for and then not wanted: nothing here may draw the tree as Mermaid.
		assert.ok(!/pg-graph|pluginGraph|schedulePluginGraph/.test(panel), 'the host sends no diagram');
		assert.ok(!/pg-graph|pluginGraph|schedulePluginGraph|pg-focus/.test(script), 'and the pane draws none');
	});

	test('the command menu merges registered and custom commands, the registered one owning a shared name', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(slashCommands);
			assert.ok(
				!kernel.ctx.commands.suggestions().some((row) => row.name === 'plan'),
				'the /plan command is removed',
			);
			const builtin = kernel.ctx.commands.suggestions().find((row) => row.name === 'review');
			assert.ok(builtin && !builtin.custom && builtin.hint === '[focus]', 'a built-in row carries its argument hint');
			assert.ok(
				!kernel.ctx.commands.suggestions().some((row) => row.name === 'skill'),
				'the old skill runner is gone: a message mentions $name instead',
			);
			const browser = kernel.ctx.commands.suggestions().find((row) => row.name === 'skills');
			assert.ok(browser && !browser.custom && browser.description === 'Browse the skills you can run', 'the skills browser is a built-in row');

			const dir = join(kernel.host.workspace(), '.comonad', 'commands');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'explain.md'), '---\ndescription: Explain a file\nargument-hint: <path>\n---\nRead $ARGUMENTS.\n');
			// A custom file under a registered name never runs: `handle()` resolves the spec first.
			writeFileSync(join(dir, 'review.md'), '---\ndescription: shadowed\n---\nnot this\n');
			await kernel.ctx.catalog.reload();

			const rows = kernel.ctx.commands.suggestions();
			const explain = rows.find((row) => row.name === 'explain');
			assert.ok(explain?.custom === true, 'the custom command is in the menu');
			assert.strictEqual(explain.description, 'Explain a file');
			assert.strictEqual(explain.hint, '<path>');
			const review = rows.find((row) => row.name === 'review');
			assert.ok(review && !review.custom && review.description !== 'shadowed', 'the registered command owns the name');

			// A user plan.md, previously shadowed by the built-in, now runs as a custom command.
			writeFileSync(join(dir, 'plan.md'), '---\ndescription: user plan\n---\nuser plan\n');
			await kernel.ctx.catalog.reload();
			const customPlan = kernel.ctx.commands.suggestions().find((row) => row.name === 'plan');
			assert.ok(customPlan?.custom === true, 'a user plan.md runs as an ordinary custom command');
		} finally {
			await kernel.dispose();
		}
	});

	test('/skills browses the user-invocable skills and never starts a turn', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(slashCommands);
			const dir = join(kernel.host.workspace(), '.comonad', 'skills', 'demo');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: Demo skill.\n---\n\n# demo\n');
			await kernel.ctx.catalog.reload();
			const answers: string[] = [];
			const surface = { markdown: (text: string) => void answers.push(text), progress: () => undefined };
			const listed = await kernel.ctx.commands.handle(undefined, '/skills', surface);
			assert.strictEqual(listed.done, true, 'the list answers in place: no turn starts');
			assert.ok(answers[0]?.includes('`comonad:demo`'), 'each row names the skill by id');
			assert.ok(answers[0]?.includes('(comonad · workspace)'), 'with source · scope');
			assert.ok(answers[0]?.includes('Run it by mentioning `$comonad:demo <task>`.'), 'and how a message runs one');
			answers.length = 0;
			const shown = await kernel.ctx.commands.handle(undefined, '/skills demo', surface);
			assert.strictEqual(shown.done, true, 'showing one is browsing too');
			assert.ok(answers[0]?.includes('# Skill: comonad:demo'), 'the metadata is what a mention would show');
			assert.ok(answers[0]?.includes('Run it by mentioning `$comonad:demo <task>`.'), 'and the run note is there');
			answers.length = 0;
			const missing = await kernel.ctx.commands.handle(undefined, '/skills nope', surface);
			assert.strictEqual(missing.done, true);
			assert.ok(answers[0]?.includes('No skill matches `nope`'), 'an unknown name is a notice, never a turn');
		} finally {
			await kernel.dispose();
		}
	});

	test('the change journal is a row of the shipped tree: on by default, one row to turn it off', async () => {
		// The safety net is in the tree itself: no install step stands between a fresh window and a
		// journaled write — and one row is still all it takes to opt out.
		assert.ok(ROWS.some((row) => row.id === 'checkpoints' && row.group === 'kernel'), 'the shipped tree names it');
		assert.strictEqual(PLUGINS.checkpoints, checkpointsPlugin, 'one row mounts the journal and its review');
		const kernel = await createTestKernel({ skip: ['checkpoints'], config: { checkpoints: true } });
		try {
			// The row, mounted the way the tree mounts it.
			await kernel.ctx.plugin(pluginHost, { rows: [{ id: 'checkpoints' }], plugins: { checkpoints: checkpointsPlugin } });
			assert.ok(kernel.ctx.get('checkpoints'), 'the row provides the journal');

			// And it journals for real: the agent's own write tools go through the row it found.
			const workspace = kernel.host.workspace();
			writeFileSync(join(workspace, 'journaled.txt'), 'before\n');
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'journaled');
			kernel.ctx.sessions.save(session);
			useFakeModel(kernel, {
				name: 'writer',
				async chat(request) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user') {
						const toolCall: ToolCall = { id: `w${request.messages.length}`, name: 'write_file', arguments: JSON.stringify({ path: 'journaled.txt', content: 'written\n' }) };
						return { message: { role: 'assistant', content: '', toolCalls: [toolCall] }, toolCalls: [toolCall], usage: { input: 1, output: 1 } };
					}
					return { message: { role: 'assistant', content: 'done' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.agent.runTurn({
				text: 'write it',
				sessionId: 'journaled',
				policy: { workMode: 'aw', approval: 'universal_accept' },
				surface: 'test',
			});
			const pending = await kernel.ctx.checkpoints.pending(workspace, 'journaled');
			assert.deepStrictEqual(pending.files.map((file) => file.path), ['journaled.txt'], 'the row journals the write');

			// One toggle: off, and a write is just a write again.
			await kernel.ctx.plugins.set('checkpoints', { disabled: true });
			assert.strictEqual(kernel.ctx.get('checkpoints'), undefined, 'the row off leaves no journal');
			assert.deepStrictEqual(
				kernel.ctx.sessions.require(kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plain').id).marks,
				[],
				'and no restore point is recorded',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('the settings document is built from the core tabs and the scope selector', async () => {
		const kernel = await createTestKernel();
		const root = join(__dirname, '..', '..');
		const panel = vscode.window.createWebviewPanel('comonad.test.settings', 'settings', vscode.ViewColumn.Active, {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(root)],
		});
		try {
			const scope = {
				defaultScope: 'workspace' as const,
				folderOpen: true,
				trusted: true,
				userFile: '~/.comonad/settings.json',
				workspaceFile: '/ws/.comonad/settings.json',
			};
			const document = settingsDocument(panel.webview, vscode.Uri.file(root), scope);
			assert.match(document, /id="side-resizer"/, 'the sidebar has a resize sash');
			assert.match(document, /id="scope-bar"/, 'the scope selector is common to every tab');
			assert.match(document, /class="scope-title">[\s\S]*?Scope<\/span>/, 'and names itself on one line');
			assert.match(document, /data-scope="user"/, 'with the user scope');
			assert.match(document, /data-scope="workspace"/, 'and the workspace scope');
			assert.match(document, /data-scope="session"/, 'and the per-chat session scope');
			assert.match(document, /data-session-available="false"/, 'the first paint knows whether a chat exists');
			assert.ok(!document.includes('id="agent-model"'), 'the Agent tab no longer repeats the current model');
			assert.ok(!document.includes('id="agent-model-open"'), 'and no longer sends model edits through a jump button');
			assert.match(document, /id="model"[^>]*data-key="model"/, 'Models holds the default model');
			assert.match(document, /id="reasoning-effort"/, 'reasoning is editable in settings');
			assert.match(document, /id="context-window"/, 'and so is the context window');
			assert.ok(
				document.indexOf('data-pane="models"') < document.indexOf('id="reasoning-effort"') &&
					document.indexOf('id="reasoning-effort"') < document.indexOf('data-pane="policies"'),
				'Reasoning sits on the Models pane',
			);
			assert.match(document, /class="tab-group">Setup/, 'the sidebar groups everyday pages');
			assert.match(document, /class="tab-group">Chat[\s\S]*data-tab="prompts"/, 'Prompts sits with the chat pages');
			assert.match(document, /class="tab-group">Extend[\s\S]*data-tab="tools"/, 'Tools sits with the extend pages');
			assert.ok(!document.includes('class="tab-group">Inspect'), 'there is no Inspect group');
			assert.ok(!document.includes('data-tab="inspect"'), 'and no Inspect tab');
			assert.match(document, /id="mcp-list"/, 'MCP has a server list');
			assert.match(document, /id="reasoning-effort"/, 'reasoning is editable in settings');
			assert.match(document, /data-scope="workspace"[^>]*aria-checked="true"/, 'a trusted folder opens on workspace');
			assert.match(document, /data-scope="user"[^>]*aria-checked="false"/, 'with user unselected');
			assert.match(
				document,
				/data-scope="workspace" data-folder-open="true" data-trusted="true"/,
				'the first paint already knows the folder is trusted',
			);
			assert.match(document, /data-workspace-file="\/ws\/\.comonad\/settings\.json"/, 'and names the workspace file');
			assert.match(document, /id="scope-path"[^>]*class="link scope-icon-button"/, 'the file path is an icon control');
			assert.ok(!document.includes('id="scope-hint"'), 'the explanation line is gone');
			assert.ok(!document.includes('id="status"'), 'the duplicate sidebar status is gone');
			assert.match(document, /id="save-status"[^>]*role="status"[^>]*aria-live="polite"/, 'the save status is live');
			assert.match(document, /aria-label="Search settings"/, 'the search field has an accessible name');
			assert.match(document, /id="search"[^>]*size="16"/, 'the search field reserves a font-relative width for its placeholder');
			assert.match(document, /id="search-results"/, 'search has its own result view');
			assert.match(document, /role="radiogroup"/, 'the scope selector is a radio group, not a fake tab panel');
			assert.match(document, /class="[^"]*budget-grid"/, 'the budget inputs use one compact grid');
			assert.match(document, /id="providers-reset"/, 'the provider editor can discard a draft');
			assert.match(document, /id="provider-editor"/, 'a provider row opens a form, not only the JSON box');
			assert.match(document, /id="pe-save"/, 'the form can save one provider');
			assert.match(document, /Click a row to edit it/, 'the list no longer sends every edit through Advanced');
			assert.match(document, /id="mcp-reset"/, 'the MCP editor can discard a draft');
			assert.match(document, /id="mcp-reload"/, 'MCP has a Reload button');
			const mcpPane = document.slice(document.indexOf('data-pane="mcp"'), document.indexOf('data-pane="plugins"'));
			const advancedEnd = mcpPane.indexOf('</details>');
			assert.ok(advancedEnd >= 0, 'MCP Advanced JSON is a details fold');
			assert.ok(mcpPane.indexOf('id="mcp-reload"') > advancedEnd, 'Reload sits with Status, outside Advanced JSON');
			assert.ok(mcpPane.indexOf('id="mcp-status"') < mcpPane.indexOf('id="mcp-reload"'), 'Reload follows the status table');
			assert.ok(
				document.indexOf('id="scope-bar"') < document.indexOf('<section data-pane="agent">'),
				'the selector precedes the tab content',
			);
			assert.match(document, /class="tab-icon"/, 'and every tab carries an icon');
			const scripts = [...document.matchAll(/<script nonce="[^"]*" src="([^"]+)"/g)].map((match) => basename(decodeURIComponent(match[1])));
			assert.deepStrictEqual(scripts, ['settings.js'], 'the settings client is the only script');
			assert.ok(!document.includes('cdn.jsdelivr.net'), 'the settings document does not load a CDN');
			assert.match(document, /id="plugins-install"/, 'and the host’s own tabs are still there');
			assert.match(document, /class="inspect-prompts-pane"/, 'and the assembled-message pane container is in the document');
			assert.match(document, /id="inspect-prompts-list"/, 'with its message list');
			assert.match(document, /id="inspect-prompts-meta"/, 'and metadata line');
			assert.match(document, /id="timeout-override"[^>]*data-key="commandTimeoutOverride"/, 'including the timeout override');
			assert.match(document, /id="approval-response"[^>]*data-key="approvalResponse"/, 'the approval response policy control');
			assert.match(document, /id="sandbox-mode"[^>]*data-key="sandboxMode"/, 'the sandbox mode control');
			assert.match(document, /User rules/, 'the rule lists are named as the pipeline names them');
			assert.match(document, /data-tab="policies"/, 'the policies tab is a core tab');
			assert.match(document, /<section data-pane="policies" hidden>/, 'with its own section');
			assert.match(document, /How the transcript is drawn: rendered cards, token counts, or raw text/, 'Display describes the transcript, not the model context');
			assert.match(document, /data-tab="subagents"/, 'the subagents tab is a core tab');
			assert.match(document, /<section data-pane="subagents" hidden>/, 'with its own section');
			assert.match(document, /id="subagent-rows"/, 'holding the grant matrix');
			for (const id of [
				'budget-turns',
				'budget-tools',
				'budget-tokens',
				'budget-milliseconds',
				'subagent-budget-turns',
				'subagent-budget-tools',
				'subagent-budget-tokens',
				'subagent-budget-milliseconds',
			]) {
				assert.match(document, new RegExp(`id="${id}"`), `the ${id} control is in the document`);
			}
			assert.match(document, /id="subagent-budget-mode"[^>]*data-key="subagentBudgetMode"/, 'the child budget source is a control');
			assert.match(document, /id="subagent-budget-note"/, 'with an effective-value note');
			assert.match(document, /id="subagent-concurrency"[^>]*data-key="subagentConcurrency"/, 'the global child concurrency control');
			assert.match(document, /id="orchestration-mode"[^>]*data-key="orchestrationMode"/, 'the scheduler mode control');
			assert.match(document, /id="background-notifications"[^>]*data-key="backgroundNotifications"/, 'the background notification control');
			const hostScript = readFileSync(join(root, 'src', 'webview', 'settings.ts'), 'utf8');
			assert.ok(hostScript.includes('renderLiveForm();'), 'live controls refill on every state push');
			assert.ok(
				hostScript.includes('Policies, Agent and UI share this fill'),
				'a remembered Policies tab is filled even when Agent was never shown',
			);
			assert.match(hostScript, /function renderBudget\(/, 'the client draws all four dimensions');
			assert.match(hostScript, /saveBudget\('budget'/, 'and saves the root budget as one object');
			assert.match(hostScript, /saveBudget\('subagentBudget'/, 'and the child budget as one object');
			assert.match(hostScript, /function syncSubagentBudget\(/, 'the inherit mode disables the child inputs');
			assert.match(hostScript, /function renderSubagents\(/, 'the client draws the matrix');
			assert.match(hostScript, /type: 'saveSubagents'/, 'and saves a grant');
			assert.match(hostScript, /settingsScope/, 'the guest remembers the chosen scope');
			assert.match(hostScript, /script\[data-scope\]/, 'a fresh panel reads the first-paint scope');
			assert.match(hostScript, /dataset\.folderOpen/, 'and whether a folder is open');
			assert.match(hostScript, /dataset\.workspaceFile/, 'and the file paths');
			assert.match(hostScript, /Changes apply globally/, 'the user hint says what it affects');
			assert.match(hostScript, /Applies only to this workspace/, 'the workspace hint says what it overrides');
			assert.match(hostScript, /Applies only to this chat/, 'the session hint says what it affects');
			assert.match(hostScript, /SESSION_TABS/, 'the client knows which tabs Session can edit');
			assert.match(hostScript, /SESSION_TABS = new Set\(\['agent', 'policies', 'models'\]\)/, 'Session can edit the model defaults on Models');
			assert.match(hostScript, /SESSION_MODEL_CONTROLS/, 'and keeps providers locked on that page');
			assert.match(hostScript, /function syncScopeControls\(/, 'scope availability has one owner');
			const showTabBody = hostScript.slice(hostScript.indexOf('function showTab('), hostScript.indexOf('const tabButtons'));
			assert.match(showTabBody, /syncScopeControls\(\)/, 'a tab switch re-enables Session on Agent, Policies and Models');
			assert.match(hostScript, /sessionConfig/, 'the client keeps the chat-effective config beside the global one');
			assert.match(hostScript, /configOf/, 'and chooses the right effective view per scope');
			assert.match(hostScript, /scope: activeScope/, 'every save payload carries the selected scope');
			assert.match(hostScript, /type: 'openConfig'/, 'and the path asks the host to open the file');
			assert.match(hostScript, /const SIDE_MIN = 132;/, 'the drag minimum matches the CSS floor');
			assert.match(hostScript, /savedSide\.sideMode === 'manual'/, 'an older fixed width migrates to the fitted sidebar');
			assert.match(hostScript, /sideWidth === null \? '' : sideWidth \+ 'px'/, 'auto width is left to CSS');
			for (const needle of [
				'function buildSearchIndex(',
				'function renderSearchResults(',
				'function openSearchResult(',
				'function decorateFields(',
				'field--actions',
				'function bindDataTips(',
				'dirtyEditors',
				'markDirty(',
				'hasDirtyEditors',
				'search-result',
				'save-status',
				'aria-checked',
			]) {
				assert.ok(hostScript.includes(needle), needle);
			}

			// Without a trusted folder the same document starts on the user's file.
			const untrusted = settingsDocument(panel.webview, vscode.Uri.file(root), {
				...scope,
				defaultScope: 'user',
				folderOpen: false,
				trusted: false,
				workspaceFile: '',
			});
			assert.match(untrusted, /data-scope="user"[^>]*aria-checked="true"/, 'no folder lands on user');
			assert.match(untrusted, /data-folder-open="false" data-trusted="false"/, 'and says why');

			const css = readFileSync(join(root, 'resources', 'settings.css'), 'utf8');
			assert.match(css, /body \{[^}]*padding: 0;/, 'the document clears the webview host body gutter');
			assert.match(css, /#side \{[^}]*width: max-content;/, 'the sidebar follows its longest tab label');
			assert.match(css, /#side \{[^}]*min-width: 132px;/, 'with a floor that keeps the search field readable');
			assert.match(css, /#side \{[^}]*max-width: 380px;/, 'capped at the drag maximum');
			assert.match(css, /#side \{[^}]*padding: 14px 6px 12px;/, 'the sidebar has one small symmetric gutter');
			assert.match(css, /#search \{[^}]*min-width: 0;/, 'the search field shrinks with the sidebar');
			assert.match(css, /\.scope-title \{[^}]*display: inline-flex;/, 'the scope title icon and label share a flex line');
			assert.match(css, /\.scope-title \{[^}]*align-items: center;/, 'and the clock icon centers on the label');
			assert.match(css, /#tabs \{[^}]*width: 100%;/, 'the tab list fills the sidebar');
			assert.match(css, /\.tab \{[^}]*width: 100%;/, 'every tab fills its sidebar row');
			assert.match(css, /#side\.compact \{[^}]*width: 52px;/, 'the compact rail keeps its fixed width');
			assert.match(css, /#side\.compact \{[^}]*min-width: 0;/, 'and is not held open by the fitted minimum');
			assert.match(css, /#side\.compact \{[^}]*padding: 10px 0 8px;/, 'the compact rail has no horizontal gutter');
			assert.match(css, /#side\.compact \.tab \{[^}]*width: 100%;/, 'compact tabs fill the rail');
			assert.match(css, /#side\.compact \.tab \{[^}]*border-radius: 0 8px 8px 0;/, 'compact active rows keep a right edge');
			assert.ok(css.includes('.scope-bar {\n\tposition: sticky;'), 'the scope bar sticks to the page');
			assert.ok(css.includes('.search-result {'), 'search results have their own row style');
			assert.ok(css.includes('.field--row'), 'short fields get the row template');
			assert.match(css, /\.field\.field--row \{[^}]*align-items: center;/, 'row controls are vertically centered');
			assert.match(
				css,
				/\.field\.field--row \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto;/,
				'the control column is content-sized so descriptions get the remaining width',
			);
			assert.match(css, /\.field\.field--row \{[^}]*column-gap: 20px;/, 'the row gap is tight');
			assert.match(
				css,
				/\.field\.field--row > select\.control \{[^}]*width: max-content;[^}]*min-width: 0;/,
				'row selects size to their short labels',
			);
			assert.match(
				css,
				/\.field\.field--row > \.row \{[^}]*justify-content: flex-end;[^}]*max-width: 280px;/,
				'action rows align to the right within a bounded width',
			);
			assert.ok(css.includes('.budget-grid'), 'the budget grid has a compact layout');
			assert.ok(css.includes('.table-scroll'), 'wide tables own a horizontal scroller');
			assert.ok(css.includes('width: 22%; /* error */'), 'the provider status error column has its own width');
			assert.ok(!css.includes('/* vendor */'), 'the removed vendor column no longer has a width');
			const panelSource = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
			assert.match(panelSource, /case 'openConfig'/, 'the host opens the file the path names');
			assert.match(panelSource, /settingsFiles/, 'and the state names both files');
			const renderSites = panelSource.split('\n').filter((line) => line.includes('settingsDocument(panel.webview'));
			assert.strictEqual(renderSites.length, 1, 'the document is rendered in one place');
			assert.match(renderSites[0]!, /scopeState\(initialScope\)/, 'the document and the state agree');
		} finally {
			panel.dispose();
			await kernel.dispose();
		}
	});

	test('the file review tray is attached to the composer shell', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const shell = panel.indexOf('id="composer-shell"');
		assert.ok(shell > panel.indexOf('id="delete-bar"'), 'the delete row stays above the composer shell');
		assert.ok(shell < panel.indexOf('id="changes-panel"'), 'the shell contains the changes tray');
		assert.ok(panel.indexOf('id="changes-panel"') < panel.indexOf('id="editor"'), 'the tray precedes the editor');
		assert.ok(panel.indexOf('id="editor"') < panel.indexOf('id="pills"'), 'the editor keeps the pill row outside');
		assert.match(guest, /editor\.classList\.add\('has-changes'\)/);
		assert.match(guest, /editor\.classList\.remove\('has-changes'\)/);
		assert.ok(css.includes('#composer-shell'));
		assert.ok(css.includes('#editor.has-changes'));
		assert.match(css, /#changes-panel \{\n\tborder:[^\n]*\n\tborder-bottom: 0;/);
		assert.match(css, /#changes-head \{[^}]*min-height: 26px;/, 'the review head is one compact row');
		assert.match(css, /#changes-actions button \{[^}]*height: 20px;/, 'its action buttons match the composer controls');
		assert.ok(!css.includes('margin-bottom: 7px;\n\tbackground: var(--vscode-sideBar-background, transparent);'), 'the old floating-card margin is gone');
	});

	test('a local provider edit reaches the workspace extension', () => {
		const root = join(__dirname, '..', '..');
		const app = readFileSync(join(root, 'src', 'app.ts'), 'utf8');
		const receiver = readFileSync(join(root, 'src', 'plugins', 'local-catalog.ts'), 'utf8');
		const settingsPanel = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const guest = readFileSync(join(root, 'src', 'webview', 'settings.ts'), 'utf8');
		assert.match(receiver, /LOCAL_CATALOG_CHANGED_COMMAND/, 'the remote receiver uses it');
		assert.match(receiver, /inject = \['model', 'log'\]/, 'the receiver injects what it reads');
		assert.match(receiver, /invalidateLocalCatalog/, 'and only refreshes the local catalog');
		assert.doesNotMatch(app, /LOCAL_CATALOG_CHANGED_COMMAND/, 'the app context registers nothing itself');
		assert.match(app, /localCatalog/, 'the receiver is a plugin row');
		assert.doesNotMatch(app, /'comonad\.remote\.modelCatalogChanged'/, 'no second copy of the id');
		assert.match(settingsPanel, /refreshModels\(true, 'local'\)/, 'and does not force remote provider probes');
		assert.match(guest, /row\.models > 1/, 'the local row says how many models the provider lists');
	});

	test('the local model card reports the bridge state and offers a reconnect', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'settings.ts'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const chat = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(panel, /id="local-provider-status"/, 'the card has a status line');
		assert.match(panel, /id="local-reconnect"/, 'and a Reconnect button');
		assert.match(panel, /localModelHost: ctx\.model\.localStatus\(\)/, 'the state carries catalog freshness');
		assert.match(panel, /case 'reconnectLocal'/, 'the host answers the button');
		assert.match(panel, /comonad\.reconnectLocalModelHost/, 'and the command palette can do the same');
		assert.match(guest, /function localStatusText\(/, 'the guest names each bridge state');
		assert.match(guest, /type: 'reconnectLocal'/, 'the button posts the reconnect message');
		assert.match(guest, /local host disconnected/, 'a stale row says why it is stale');
		const fillModels = guest.slice(guest.indexOf('function fillModels('), guest.indexOf('/** The routing pair'));
		assert.match(fillModels, /refreshModelCombo\(node\)/, 'the empty branch resyncs the visible combo');
		assert.ok(!fillModels.includes('choiceName'), 'model options keep their full names');
		assert.match(chat, /'Reconnect'/, 'the chat notice offers a Reconnect button');
		assert.match(chat, /'reconnectLocal'/, 'and that button asks the host to reconnect');
	});

	test('the settings guest boots against its document and asks the host for state', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'resources', 'settings.js'), 'utf8');
		const posted: Array<{ type?: string }> = [];
		const element = () => ({
			addEventListener() {},
			classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
			style: {},
			dataset: {},
			setAttribute() {},
			removeAttribute() {},
			append() {},
			appendChild() {},
			textContent: '',
			title: '',
			disabled: false,
			value: '',
			checked: false,
			hidden: false,
			getBoundingClientRect: () => ({ left: 0 }),
		});
		const document = {
			getElementById: element,
			querySelector: () => null,
			querySelectorAll: () => [],
			createElement: element,
			createTextNode: () => ({}),
			body: element(),
			activeElement: null,
			addEventListener() {},
		};
		const vscode = {
			postMessage: (message: { type?: string }) => posted.push(message),
			getState: () => ({}),
			setState() {},
		};
		const sandbox = {
			document,
			window: { addEventListener() {} },
			acquireVsCodeApi: () => vscode,
			setTimeout,
			clearTimeout,
			console,
		};
		// The guest opens with the scope selector and then wires every tab. An undefined call during
		// boot kills the whole script before it registers its message listener, which is how the panel
		// once came up as static HTML: no tab clicks, an empty model menu and blank fields.
		runInNewContext(guest, sandbox, { filename: 'settings.js' });
		assert.strictEqual(posted.length, 1, 'the guest sends exactly its opening request');
		assert.strictEqual(posted[0]!.type, 'ready', 'and it is the request for the first state');
	});

	test('the providers list paints an unread endpoint as pending, never as healthy', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'resources', 'settings.js'), 'utf8');
		const make = (): Record<string, any> => {
			const node: Record<string, any> = {
				children: [] as Record<string, any>[],
				className: '',
				textContent: '',
				title: '',
				value: '',
				checked: false,
				hidden: false,
				disabled: false,
				dataset: {},
				style: {},
				tabIndex: 0,
			};
			node.append = (...kids: Record<string, any>[]) => node.children.push(...kids);
			node.appendChild = (kid: Record<string, any>) => node.children.push(kid);
			node.removeChild = (kid: Record<string, any>) => {
				const at = node.children.indexOf(kid);
				if (at >= 0) {
					node.children.splice(at, 1);
				}
			};
			node.addEventListener = () => {};
			node.removeEventListener = () => {};
			node.setAttribute = () => {};
			node.removeAttribute = () => {};
			node.getAttribute = () => null;
			node.scrollIntoView = () => {};
			node.focus = () => {};
			node.querySelector = () => null;
			node.querySelectorAll = () => [];
			node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
			node.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
			// `innerHTML = ''` is how every render clears its node; without that here the stub keeps
			// every previous paint and a test would read a row that is no longer on screen.
			Object.defineProperty(node, 'innerHTML', {
				set() {
					node.children.length = 0;
				},
				get() {
					return '';
				},
			});
			return node;
		};
		const elements = new Map<string, Record<string, any>>();
		const listeners: Array<(event: { data: unknown }) => void> = [];
		const document = {
			getElementById(id: string) {
				if (!elements.has(id)) {
					elements.set(id, make());
				}
				return elements.get(id)!;
			},
			querySelector: (selector: string) => (selector.includes('.tab[data-tab=') ? make() : null),
			querySelectorAll: () => [],
			createElement: () => make(),
			createTextNode: () => ({}),
			body: make(),
			activeElement: null,
			addEventListener() {},
		};
		const sandbox = {
			document,
			window: {
				addEventListener(type: string, fn: (event: { data: unknown }) => void) {
					if (type === 'message') {
						listeners.push(fn);
					}
				},
			},
			acquireVsCodeApi: () => ({ postMessage() {}, getState: () => ({ tab: 'models' }), setState() {} }),
			setTimeout,
			clearTimeout,
			console,
		};
		runInNewContext(guest, sandbox, { filename: 'settings.js' });
		const send = (data: Record<string, unknown>): void => {
			for (const listener of listeners) {
				listener({ data });
			}
		};
		const rowOf = (): Record<string, any> | undefined =>
			document
				.getElementById('provider-list')
				.children.find((child: Record<string, any>) => child.className === 'provider-list-row');
		const dotOf = (): string => String(rowOf()?.children[0]?.className ?? '');
		const chipOf = (): string =>
			String(rowOf()?.children.find((child: Record<string, any>) => String(child.className).startsWith('provider-key'))?.textContent ?? '');
		send({
			type: 'state',
			config: { permissions: {} },
			labels: {},
			providerLayers: { user: {}, workspace: {} },
			providerIssues: [],
			subagents: { agents: [] },
			plugins: { rows: [], dependencies: [] },
			models: [],
			endpoints: [
				{ id: 'fresh', definitionId: 'deepseek', providerLabel: 'DeepSeek', base: 'https://api.deepseek.com', model: 'flash', origin: 'user' },
			],
			providerStatus: [],
			settingsFiles: { user: '', workspace: '' },
			folderOpen: true,
			trusted: true,
			mcp: [],
			tools: [],
			flow: '',
			workspace: '',
			home: '',
			environment: {},
		});
		// The row exists before its credential was read. Painting that "unknown" and green at the same
		// time is what made a provider that was just added look broken — or healthy — by accident.
		assert.match(dotOf(), /is-pending/, 'a row with no status yet is pending');
		assert.doesNotMatch(dotOf(), /is-ok/, 'and is never painted as healthy');
		assert.strictEqual(chipOf(), 'checking…', 'the chip says what it is waiting for');

		// The credential half lands first: the row already names the source while the endpoint is asked.
		const row = (probing: boolean, listed = 0) => ({
			id: 'fresh',
			key: 'keychain (user)',
			keyStored: true,
			storedScope: 'user',
			keyEnvName: '',
			keyPreferred: 'keychain',
			listed,
			rules: '',
			fallback: '',
			error: '',
			probing,
		});
		send({ type: 'providerStatus', rows: [row(true)] });
		assert.match(dotOf(), /is-pending/, 'still probing');
		assert.strictEqual(chipOf(), 'keychain (user)', 'but the credential is already named');

		send({ type: 'providerStatus', rows: [row(false, 3)] });
		assert.match(dotOf(), /is-ok/, 'the probe landing turns it green in place');
		assert.strictEqual(chipOf(), 'keychain (user)');
	});

	test('the panel re-reads a changed provider set and keeps only the newest run', () => {
		const source = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'settings-panel.ts'), 'utf8');
		// A provider added anywhere but this panel (chat menu, command palette, slash command, a hand
		// edit) lands as settings/changed; only a change to the endpoint set may cost a probe.
		assert.match(source, /if \(providerSignature\(\) === lastProviderSignature\)/, 'an unchanged endpoint set skips the probe');
		assert.match(source, /scheduleProviderStatus\(\);/, 'a changed one is re-read');
		assert.match(source, /run !== statusRun/, 'an older run may not overwrite a newer snapshot');
		assert.match(source, /probing: probe === undefined/, 'the credential half is marked before the endpoint answers');
	});

	test('the chat controls are title-bar commands with icons', () => {
		// The header row inside the webview was dropped on the user's request ("能把这些合并到一行么");
		// its three controls must stay reachable from the view title bar.
		const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
			contributes: { commands: { command: string; icon?: string }[]; menus: Record<string, { command: string; when?: string }[]> };
		};
		const icons = new Map(manifest.contributes.commands.map((entry) => [entry.command, String(entry.icon ?? '')]));
		const chatEntries = [...(manifest.contributes.menus['view/title'] ?? []), ...(manifest.contributes.menus['editor/title'] ?? [])].filter((entry) => String(entry.when).includes('comonad.chat'));
		for (const id of ['comonad.toggleHistory', 'comonad.selectMessages', 'comonad.openSettings', 'comonad.newSession']) {
			assert.ok(chatEntries.some((entry) => entry.command === id), `${id} is contributed to the chat title bar`);
			assert.match(icons.get(id) ?? '', /^\$\(\w+\)$/, `${id} has a codicon`);
		}
		assert.ok(
			[...(manifest.contributes.menus['view/title'] ?? []), ...(manifest.contributes.menus['editor/title'] ?? [])].some((entry) => entry.command === 'comonad.toggleHistory'),
			'the chat list is reachable from both chat surfaces',
		);
	});

	test('the new-chat control is Cmd+N, and only on the chat surfaces', () => {
		// The user asked for "只要有一个新建会话就可以，默认快捷键为cmd+N": one control, one chord.
		const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
			contributes: { keybindings: { command: string; key: string; mac?: string; when?: string }[] };
		};
		const binding = manifest.contributes.keybindings.find((entry) => entry.command === 'comonad.newSession');
		assert.ok(binding, 'comonad.newSession is bound');
		assert.strictEqual(binding.mac, 'cmd+n');
		assert.strictEqual(binding.key, 'ctrl+alt+n');
		// It must not take Cmd+N away from the editor: the chord fires only while a Comonad surface
		// has focus, so New Text File still owns it everywhere else.
		for (const surface of ['comonad.chat', 'comonad.sessions', 'comonad.tasks']) {
			assert.ok(String(binding.when).includes(surface), `the chord fires from ${surface}`);
		}
		// A chord pressed inside a webview is resolved against the workbench's root context, where
		// `focusedView` and `auxiliaryBarFocus` are out of scope: the chat has to publish its own
		// focus (webview `focusState` → `setContext`), or the chord falls through to New Text File.
		assert.ok(String(binding.when).includes('comonad.chatFocused'), 'the chat publishes its own focus');
	});

	test('Cmd+L on a selection adds it to the chat without taking the line-selection chord', () => {
		const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
			contributes: {
				commands: { command: string }[];
				keybindings: { command: string; key: string; mac?: string; when?: string }[];
			};
		};
		assert.ok(manifest.contributes.commands.some((entry) => entry.command === 'comonad.referenceSelection'));
		const binding = manifest.contributes.keybindings.find((entry) => entry.command === 'comonad.referenceSelection');
		assert.ok(binding, 'comonad.referenceSelection is bound');
		assert.strictEqual(binding.mac, 'cmd+l');
		assert.strictEqual(binding.key, 'ctrl+l');
		// With no selection the chord must fall through to VS Code's select-line command.
		assert.match(String(binding.when), /editorTextFocus/);
		assert.match(String(binding.when), /editorHasSelection/);
		// The chord follows the chat's side bar: `activeAuxiliary` names the container it currently
		// shows, so switching that bar to another agent's chat releases Cmd+L even though Comonad's
		// webview is still alive behind it. A collapsed bar keeps the chord once the chat has been
		// used, and an open Comonad panel keeps it regardless of the side bar.
		assert.match(String(binding.when), /activeAuxiliary == workbench\.view\.extension\.comonadChat/);
		assert.match(String(binding.when), /comonad\.chatPanel/);
		assert.match(String(binding.when), /comonad\.chatUsed && !auxiliaryBarVisible/);
	});

	test('the webview carries the thought, history and the inline composer controls', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of [
			'thought-tokens',
			'paintThoughtTokens',
			'estimateThoughtTokens',
			"type: 'setHistoryScope'",
			"'chats-scope'",
			'paintJump',
			"'jump-latest'",
			'window.__comonadComposer',
			'promptSpansOf(',
			'welcome-workspace',
			'<code>@</code> to reference context',
			'label: effortLabel(id)',
			'reasoningEffortResolved',
		]) {
			assert.ok(js.includes(needle), needle);
		}
		assert.ok(!js.includes('Ask for a change, a review or an explanation.'), 'the welcome card carries no lead sentence');
		assert.ok(!js.includes('welcome-lead'), 'the welcome lead is gone from the card');
		// The composer is CodeMirror behind the facade: the chat reads the document from it instead of
		// a textarea, and a pick is a pill in that document, not a chip in a row.
		for (const needle of [
			'composer.getText()',
			'composer.getSpans()',
			'composer.getReferences()',
			'composer.insertReference(',
			'onPasteText(text',
			'onPasteFiles(files',
		]) {
			assert.ok(js.includes(needle), needle);
		}
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		for (const needle of [
			"tokens: step.kind === 'thought'",
			"case 'setHistoryScope'",
			'id="chats-scope"',
			'id="jump-latest"',
			'<div id="input" class="composer-input" role="textbox" aria-multiline="true"',
			'data-placeholder="Ask Comonad…  @ to reference context · / for commands · $ for skills"',
			'modelWindow',
			'reasoningEffortResolved',
		]) {
			assert.ok(panel.includes(needle), needle);
		}
		const composerSrc = readFileSync(join(root, 'src', 'webview', 'composer.ts'), 'utf8');
		assert.ok(composerSrc.includes('@ to reference context'), 'the editor placeholder names context');
		assert.ok(!panel.includes('<textarea id="input"'), 'the input is the composer bundle mount, not a textarea');
		assert.ok(!panel.includes('composer-refs'), 'the chip row beside the input is gone');
		// The composer bundle has to be on the page before the chat script calls its facade.
		const tags = panel.slice(
			panel.indexOf('<script nonce="${nonce}" src="${escapeAttribute(composer)}"'),
			panel.indexOf('<script nonce="${nonce}" src="${escapeAttribute(script)}"'),
		);
		assert.ok(tags.includes('escapeAttribute(composer)') && tags.includes('escapeAttribute(markdown)'), 'composer.js loads before markdown.js and chat.js');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.thought-tokens') && css.includes('#chats-scope') && css.includes('#jump-latest'));
		assert.ok(css.includes('.composer-input') && css.includes('.cm-ref-pill'), 'the composer and its pills are styled');
		assert.ok(css.includes('.ref-inline'), 'a transcript pill is styled too');
		assert.ok(!css.includes('.welcome-lead'), 'the welcome lead style is gone with the sentence');
		const editor = css.slice(css.indexOf('.composer-input .cm-editor {'), css.indexOf('.composer-input .cm-editor.cm-focused'));
		assert.match(editor, /max-height: 200px/, 'a long prompt caps and scrolls at 200px');
	});

	test('a settled turn can fold its process away without its answer', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of [
			'const processChoice = new Map()',
			'function turnHasProcess(',
			'function turnHasAnswer(',
			'function processHidden(',
			'function processActionVisible(',
			'function applyProcessState(',
			'function toggleProcess(',
			'function processAnchorEl(',
			'turn._anchor',
			"'process-anchor'",
			'chevronRight:',
			'processChoice.clear()',
			'shownAutoCollapse',
			"state.autoCollapseProcess",
			"'Hide process'",
			"'Show process'",
		]) {
			assert.ok(js.includes(needle), needle);
		}
		const foot = js.slice(js.indexOf('function renderFoot('), js.indexOf('/** The reply column'));
		assert.match(foot, /if \(processActionVisible\(turn, busy\)\)/, 'the toggle waits for a settled turn');
		assert.ok(!/processActionVisible\(turn, busy\) && !processHidden\(turn\)/.test(foot), 'the footer toggle stays in both states');
		assert.match(foot, /actionRow\(actions\)/, 'the toggle rides the turn action row');
		assert.match(foot, /applyProcessState\(turn\)/, 'the class and the action paint together');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.turn.process-hidden .steps > details.thinking'), 'thought rows fold away');
		assert.ok(
			css.includes('.turn.process-hidden .steps > .tool-card:not(.plan-card):not(.compaction-card)'),
			'ordinary tool cards fold away, while plan and compaction cards stay',
		);
		assert.ok(!/\.turn\.process-hidden[^{]*\.step-text/.test(css), 'prose is never hidden by the process fold');
		const processAnchor = js.slice(js.indexOf('function applyProcessState('), js.indexOf('function toggleProcess('));
		assert.match(processAnchor, /turn\._anchor\.hidden = !canFold/, 'the in-flow anchor follows the settled process');
		assert.ok(!/if \(!hidden\) \{\s*turn\._anchor\.remove\(\);/.test(processAnchor), 'the anchor stays visible when expanded');
		assert.match(processAnchor, /turn\._steps\.prepend\(turn\._anchor\)/, 'the Process title sits at the top of the step column');
		assert.ok(!/last\.after\(turn\._anchor\)/.test(processAnchor), 'the anchor is not placed after the last process step');
		assert.ok(!/processEls/.test(processAnchor), 'the old boundary scan is gone');
		assert.match(
			processAnchor,
			/\(hidden \? ICONS\.chevronRight : ICONS\.chevron\)/,
			'the anchor chevron flips between folded and open',
		);
		assert.ok(css.includes('.process-anchor'), 'the in-flow process control is styled');
		assert.match(css, /\.foot \.msg-actions\s*\{[^}]*margin-top:\s*0/, 'the footer action row is not pushed below the meta line');
		assert.ok(css.includes(".msg-actions .act.text[data-act='process']"), 'the footer toggle reads as a button');
	});

	test('the provider-first model wiring reaches every surface', () => {
		const root = join(__dirname, '..', '..');
		const chat = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(chat.includes('pill-flyout-group'), 'chat flyout groups by provider');
		assert.ok(chat.includes('modelState.setup'), 'setup rows ride the models message');
		assert.ok(chat.includes('pill-flyout-search'), 'the chat model flyout has a search field');
		assert.ok(chat.includes('function modelMatches'), 'and filters by name or id');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.ok(panel.includes("startsWith('__setup:')"), 'setModel routes setup rows to the setup flow');
		assert.ok(panel.includes("type: 'models', models: lastModels"), 'the models message keeps its shape');
		const settings = readFileSync(join(root, 'src', 'webview', 'settings.ts'), 'utf8');
		assert.ok(settings.includes('model-provider'), 'the default model pairs a provider select with the model select');
		assert.ok(settings.includes("'-provider'"), 'routing rows pair provider and model selects');
		assert.ok(!settings.includes('optgroup'), 'the flat grouped select is gone');
		assert.ok(settings.includes('renderProviderList'), 'the Providers section renders endpoint rows');
		assert.ok(!settings.includes('shippedProvidersJson'), 'the provider JSON is a raw scope layer, not shipped defaults');
		assert.ok(settings.includes("type: 'editKeyEnv'"), 'the key chip opens the environment variable name editor');
		assert.ok(settings.includes('fillRoutes'), 'routing uses model selects');
		assert.ok(settings.includes('function enhanceModelSelect'), 'model selects become searchable comboboxes');
		assert.ok(settings.includes('function modelComboMatches'), 'the combobox filters by display name or id');
		assert.ok(settings.includes('state.providerLayers'), 'the JSON editor reads the raw scope layer');
		assert.ok(settings.includes('provider-origin'), 'provider rows show their layer');
		assert.ok(
			settings.includes("key.className = 'provider-key ' + (stale || row.needsKey ? 'is-missing' : 'is-stored')"),
			'a local provider colours its key state like a remote row',
		);
		assert.ok(settings.includes('disableProvider') && settings.includes('forgetKey'), 'provider actions carry their scope');
		const settingsCss = readFileSync(join(root, 'resources', 'settings.css'), 'utf8');
		assert.ok(settingsCss.includes('#local-provider-list .provider-key'), 'the local key chip stays read-only');
		assert.match(settingsCss, /\.provider-list-row \{[^}]*box-sizing: border-box;/, 'provider rows include their padding in width');
		assert.match(settingsCss, /\.provider-list-text \{[^}]*flex: 1 1 0;/, 'provider text yields space to the action chips');
		assert.match(settingsCss, /@media \(max-width: 700px\) \{[^}]*\.provider-list-row \{[^}]*flex-wrap: wrap;/, 'narrow provider rows wrap instead of clipping');
		assert.ok(settingsCss.includes('.model-combo-menu') && settingsCss.includes('.model-combo-native'), 'the combobox has its own layout');
		const chatCss = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(chatCss.includes('.pill-flyout-search') && chatCss.includes('.pill-flyout-list'), 'the flyout search and list have their own layout');
		const markup = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		assert.ok(markup.includes('id="provider-list"'), 'the Models pane has the Providers section');
		assert.ok(markup.includes('providerLayers: ctx.settings.providerLayers()'), 'state carries both raw provider layers');
		assert.ok(markup.includes('sanitizeProviderLayer(parsed'), 'the JSON save validates before writing');
		assert.ok(markup.includes("case 'editKeyEnv'"), 'the host handles the environment variable name edit');
		assert.ok(markup.includes('id="route-compaction"') && markup.includes('id="route-compaction-provider"'), 'routing rows pair provider and model selects');
		assert.ok(!markup.includes('id="model-add"'), 'the moved Add button is gone from the Agent pane');
		assert.ok(markup.includes('Configure a provider'), 'the gear row says provider, not connection');
		assert.ok(markup.includes('Providers JSON'), 'the advanced section says Providers');
		assert.ok(!/connection/i.test(markup), 'no connection wording survives in the panel');
	});

	test('the status line adds a cumulative cache segment only when reported', () => {
		const window = 131_072;
		const usage = { inputTokens: 1_048_576, outputTokens: 0, requests: 2, cost: 0.012, cachedTokens: 524_288 };
		assert.strictEqual(
			statusDetail({ usage, turnIndex: 5, lastInputTokens: 65_536 }, window),
			'1M tokens · $0.012  ·  cache 512K (50%)  ·  turn 5  ·  context 50% · 64K/128K',
		);
		const silent = { inputTokens: 100, outputTokens: 20, requests: 1, cost: 0 };
		assert.strictEqual(statusDetail({ usage: silent, turnIndex: 1 }, window), '120 tokens · $0.000  ·  turn 1');
		assert.strictEqual(
			statusDetail({ usage: { ...silent, cachedTokens: 0 }, turnIndex: 1 }, window),
			'120 tokens · $0.000  ·  cache 0 (0%)  ·  turn 1',
			'a reported zero is shown, unlike an absent field',
		);
		assert.strictEqual(
			statusDetail({ usage: { ...silent, cachedTokens: 50 }, turnIndex: 1 }, window),
			'120 tokens · $0.000  ·  cache 50 (50%)  ·  turn 1',
		);
		assert.strictEqual(
			statusDetail(
				{
					usage: {
						...silent,
						cachedTokens: 50,
						last: { input: 40, cached: 30, at: 1 },
					},
					turnIndex: 1,
				},
				window,
			),
			'120 tokens · $0.000  ·  cache 50 (50%) · last 75%  ·  turn 1',
		);
		assert.strictEqual(
			statusDetail({ usage: silent, turnIndex: 1, lastInputTokens: 306_049 }, 262_144),
			'120 tokens · $0.000  ·  turn 1  ·  context 117% · 299K/256K',
			'an over-window request is shown honestly rather than clamped',
		);
		const first = { inputTokens: 0, outputTokens: 0, requests: 0, cost: 0 };
		assert.strictEqual(
			statusDetail({ usage: first, turnIndex: 0, lastInputTokens: 70_656 }, 262_144, true),
			'turn 0  ·  context ~27% · ~69K/256K',
			'a first-reply estimate is marked provisional on both numbers',
		);
		assert.strictEqual(
			statusDetail({ usage: first, turnIndex: 0, lastInputTokens: 70_656 }, 262_144),
			'turn 0  ·  context 27% · 69K/256K',
			'the same count without the flag is a measurement',
		);
		assert.strictEqual(
			statusDetail({ usage: silent, turnIndex: 1, lastInputTokens: 306_049 }, 262_144, true),
			'120 tokens · $0.000  ·  turn 1  ·  context ~117% · ~299K/256K',
			'an estimate over the window is shown honestly too',
		);
		assert.strictEqual(statusDetail(undefined, window), '', 'no chat, no line');
	});

	test('the session segments leave the context share to the ring', () => {
		const usage = { inputTokens: 1_048_576, outputTokens: 0, requests: 2, cost: 0.012, cachedTokens: 524_288 };
		assert.strictEqual(
			sessionDetail({ usage, turnIndex: 5 }),
			'1M tokens · $0.012  ·  cache 512K (50%)  ·  turn 5',
			'the footer keeps the session totals and drops the context segment',
		);
		const silent = { inputTokens: 100, outputTokens: 20, requests: 1, cost: 0 };
		assert.strictEqual(sessionDetail({ usage: silent, turnIndex: 1 }), '120 tokens · $0.000  ·  turn 1');
		assert.strictEqual(sessionDetail(undefined), '', 'no chat, no line');
	});

	test('the webview carries the Task Graph pill, modal and delegation seams', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of [
			"case 'task-board'",
			"case 'task-graph'",
			"delegate: 'Delegate tasks'",
			"task_graph: 'Record task graph'",
			"task_status: 'Task status'",
			"message: 'Coordination note'",
			"step.name === 'delegate'",
			'data-subagent',
			'verificationSessionIds',
			'Open the verifier session',
			'syncDelegations',
			'data-task-ids',
			'tool-delegation',
			'taskStateLabel',
			'renderTaskGraphPill',
			'renderTaskGraph',
			'openTaskGraph',
			'closeTaskGraph',
			'syncInert',
			'data-stop-task',
			'data-resume-task',
			'stopTasks',
			'resumeTask',
			'taskLive',
			'delegation-stop',
		]) {
			assert.ok(js.includes(needle), needle);
		}
		assert.ok(!js.includes('renderTasks'), 'the footer task bar renderer is gone');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		for (const needle of [
			'id="task-graph-pill"',
			'id="task-graph-view"',
			'id="task-graph-close"',
			'id="task-graph-stop"',
			'id="subagent-stop"',
			'aria-modal="true" aria-label="Task graph"',
			"ctx.on('orchestrator/changed'",
			'taskBoard: session ? ctx.orchestrator.board(session) : undefined',
			"type: 'task-graph'",
			"case 'openTaskGraph'",
			"case 'closeTaskGraph'",
			"case 'stopTasks'",
			"case 'resumeTask'",
			'ctx.runs.stop',
			'ctx.runs.resumeTask',
			'taskGraphViewOf',
		]) {
			assert.ok(panel.includes(needle), needle);
		}
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		for (const needle of [
			'#task-graph-view',
			'#task-graph-pill',
			'.tg-card',
			'.tg-dot',
			'.task.rejected',
			'.tg-dot.interrupted',
			'.tg-stop',
			'.delegation-stop',
		]) {
			assert.ok(css.includes(needle), needle);
		}
		assert.ok(!css.includes('#tasks'), 'the footer task bar style is gone');
	});

	test('a provider status row reports its credential before the endpoint answers', () => {
		const entry = {
			id: 'ds',
			base: 'https://api.deepseek.com',
			model: 'deepseek-flash',
			origin: 'workspace' as const,
		};
		const stored = {
			source: 'stored' as const,
			stored: true,
			storedScope: 'workspace' as const,
			env: false,
			preferred: 'keychain' as const,
		};
		// Phase one is the keychain read alone: the row must name the source immediately, and the
		// listing it could not know yet keeps its previous value instead of dropping to zero.
		const pending = providerStatusRow(entry, stored);
		assert.strictEqual(pending.probing, true, 'the probe half is still running');
		assert.strictEqual(pending.key, 'keychain (workspace)');
		assert.strictEqual(pending.listed, 0);
		const probed = providerStatusRow(entry, stored, { ids: ['deepseek-flash', 'deepseek-pro'] });
		assert.strictEqual(probed.probing, false);
		assert.strictEqual(probed.listed, 2);
		assert.strictEqual(providerStatusRow(entry, stored, undefined, probed).listed, 2, 'a credential pass keeps the framed listing');
		// A probe that fails is recorded; it does not turn a stored key into "no key".
		const failed = providerStatusRow(entry, stored, { ids: [], error: '401 unauthorized' });
		assert.strictEqual(failed.error, '401 unauthorized');
		assert.strictEqual(failed.key, 'keychain (workspace)');
		assert.strictEqual(
			providerStatusRow(entry, { ...stored, source: 'env', envName: 'DEEPSEEK_API_KEY', preferred: 'env' }).key,
			'env DEEPSEEK_API_KEY',
		);
		assert.strictEqual(
			providerStatusRow(entry, { ...stored, source: 'none', stored: false, storedScope: 'none' }).key,
			'missing',
		);
		// An entry that cannot resolve must not read as "add a key": the model is what needs fixing.
		const broken = providerStatusRow(entry, {
			...stored,
			source: 'none',
			stored: false,
			storedScope: 'none',
			error: 'provider "ds" names no model',
		});
		assert.strictEqual(broken.key, 'unknown');
		assert.match(broken.error, /names no model/);
	});

	test('a setup ref parses provider and optional model, colons in model intact', () => {
		assert.strictEqual(parseSetupRef('__setup:openai')?.providerId, 'openai');
		assert.strictEqual(parseSetupRef('__setup:openai')?.model, undefined);
		assert.deepStrictEqual(parseSetupRef('__setup:openai:gpt-6'), { providerId: 'openai', model: 'gpt-6' });
		assert.deepStrictEqual(parseSetupRef('__setup:openai:weird:model'), { providerId: 'openai', model: 'weird:model' });
		assert.strictEqual(parseSetupRef('deepseek:flash'), undefined, 'a real ref is not a setup ref');
		assert.strictEqual(parseSetupRef('auto'), undefined);
	});
});

suite('Per-file checkpoints', () => {

	test('a block stays keepable when the file changed outside the agent', async () => {
		const h = await harness();
		try {
			writeFileSync(join(h.work, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\nthree\nfour\nFIVE\n');
			// A shell edit in an untouched region: outside the journal, still part of the diff.
			writeFileSync(join(h.work, 'a.txt'), 'ONE\ntwo\nthree\nFOUR\nFIVE\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(change.changedOutside, true);
			const target = change.hunks.find((hunk) => hunk.newStart === 1)!;

			await keepHunkAction(h.ctx, { sessionId: 's', workspace: h.work }, 'a.txt', target);
			const after = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(after.baseline, 'ONE\ntwo\nthree\nfour\nfive\n', 'only the shown block advanced');
			assert.strictEqual(readFileSync(join(h.work, 'a.txt'), 'utf8'), 'ONE\ntwo\nthree\nFOUR\nFIVE\n', 'keep writes nothing');
			assert.strictEqual(after.changedOutside, true, 'the outside edit is still reported');
			assert.strictEqual(after.hunks.length, 1, 'the outside block stays pending');
			assert.strictEqual(after.hunks[0]!.newStart, 4);
		} finally {
			h.dispose();
		}
	});

	test('a block can be undone in the open document, and the journal notes it', async () => {
		const h = await harness();
		const file = join(h.work, 'a.txt');
		let document: vscode.TextDocument | undefined;
		try {
			writeFileSync(file, 'one\nkeep\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\nkeep\nTWO\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(change.hunks.length, 2, 'two blocks separated by context');
			document = (await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true })).document;
			const outcome = await undoHunkAction(h.ctx, { sessionId: 's', workspace: h.work }, 'a.txt', hunkKey(change.hunks[0]!));
			assert.strictEqual(outcome.kind, 'done');
			if (outcome.kind === 'done') {
				assert.strictEqual(outcome.change.current, readFileSync(file, 'utf8'), 'the outcome carries the post-undo change');
			}
			assert.strictEqual(readFileSync(file, 'utf8'), 'one\nkeep\nTWO\n', 'the first block is back on disk');
			const after = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(after.changedOutside, false, 'amend kept the review edit inside the journal');
			assert.strictEqual(after.hunks.length, 1, 'the block that was not undone is still pending');
		} finally {
			if (document?.isDirty) {
				await document.save();
			}
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			h.dispose();
		}
	});

	test('a dirty editor refuses a block undo before the disk is touched', async () => {
		const h = await harness();
		const file = join(h.work, 'a.txt');
		writeFileSync(file, 'one\n');
		await agentWrite(h, 's', 1, 'a.txt', 'one\ntwo\n');
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
		const editor = await vscode.window.showTextDocument(document, { preview: true });
		try {
			await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), 'unsaved\n'));
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			const outcome = await undoHunkAction(h.ctx, { sessionId: 's', workspace: h.work }, 'a.txt', hunkKey(change.hunks[0]!));
			assert.strictEqual(outcome.kind, 'dirty');
			assert.strictEqual(readFileSync(file, 'utf8'), 'one\ntwo\n', 'nothing was written');
		} finally {
			if (document.isDirty) {
				await document.save();
			}
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			h.dispose();
		}
	});

	test('a block undo keeps an outside edit elsewhere in the file', async () => {
		const h = await harness();
		const file = join(h.work, 'a.txt');
		let document: vscode.TextDocument | undefined;
		try {
			writeFileSync(file, 'one\ntwo\nthree\nfour\nfive\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\nthree\nfour\nFIVE\n');
			writeFileSync(file, 'ONE\ntwo\nthree\nFOUR\nFIVE\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(change.changedOutside, true);
			const target = change.hunks.find((hunk) => hunk.newStart === 1)!;
			document = (await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true })).document;

			const outcome = await undoHunkAction(h.ctx, { sessionId: 's', workspace: h.work }, 'a.txt', hunkKey(target));
			assert.strictEqual(outcome.kind, 'done');
			assert.strictEqual(readFileSync(file, 'utf8'), 'one\ntwo\nthree\nFOUR\nFIVE\n', 'the block is back, the outside edit survives');
			const after = await h.checkpoints.change(h.work, 's', 'a.txt');
			assert.strictEqual(after.changedOutside, true, 'no amend: the outside edit is still reported');
			assert.strictEqual(after.baseline, 'one\ntwo\nthree\nfour\nfive\n', 'the baseline did not move');
			assert.strictEqual(after.hunks.length, 1, 'the outside block is still pending');
		} finally {
			if (document?.isDirty) {
				await document.save();
			}
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			h.dispose();
		}
	});

	test('a block undo refuses a buffer that is behind the disk', async () => {
		const h = await harness();
		const file = join(h.work, 'a.txt');
		let document: vscode.TextDocument | undefined;
		try {
			writeFileSync(file, 'one\ntwo\n');
			await agentWrite(h, 's', 1, 'a.txt', 'ONE\ntwo\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			document = (await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true })).document;
			// The disk moves on while the editor still holds the old text.
			writeFileSync(file, 'ONE\ntwo\noutside\n');
			const outcome = await undoHunkAction(h.ctx, { sessionId: 's', workspace: h.work }, 'a.txt', hunkKey(change.hunks[0]!));
			assert.ok(outcome.kind === 'stale' || outcome.kind === 'done', 'the review never writes from a stale buffer');
			assert.match(readFileSync(file, 'utf8'), /outside/, 'the outside edit is never lost');
			if (outcome.kind === 'stale') {
				assert.strictEqual(readFileSync(file, 'utf8'), 'ONE\ntwo\noutside\n', 'a refusal writes nothing');
			}
		} finally {
			if (document?.isDirty) {
				await document.save();
			}
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			h.dispose();
		}
	});

	test('a block undo handles a UTF-8 BOM file', async () => {
		const h = await harness();
		const file = join(h.work, 'a.txt');
		let document: vscode.TextDocument | undefined;
		try {
			writeFileSync(file, '\uFEFFone\ntwo\nthree\n');
			await agentWrite(h, 's', 1, 'a.txt', '\uFEFFone\nTWO\nTHREE\n');
			const change = await h.checkpoints.change(h.work, 's', 'a.txt');
			document = (await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true })).document;
			const outcome = await undoHunkAction(h.ctx, { sessionId: 's', workspace: h.work }, 'a.txt', hunkKey(change.hunks[0]!));
			assert.strictEqual(outcome.kind, 'done');
			const onDisk = readFileSync(file);
			assert.strictEqual(onDisk[0], 0xef, 'the BOM survives the save');
			assert.strictEqual(onDisk.toString('utf8'), '\uFEFFone\ntwo\nthree\n');
		} finally {
			if (document?.isDirty) {
				await document.save();
			}
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			h.dispose();
		}
	});
});

suite('Explicit references', () => {

	test('a clicked line range is clamped to the document', () => {
		assert.deepStrictEqual(clampLineRange(2, 3, 10), { start: 1, end: 2 });
		assert.deepStrictEqual(clampLineRange(2, 130, 10), { start: 1, end: 9 });
		assert.deepStrictEqual(clampLineRange(99, 130, 10), { start: 9, end: 9 });
		assert.deepStrictEqual(clampLineRange(1, 1, 1), { start: 0, end: 0 });
		assert.strictEqual(clampLineRange(0, 3, 10), undefined);
		assert.strictEqual(clampLineRange(3, 2, 10), undefined);
		assert.strictEqual(clampLineRange(1, 2, 0), undefined);
	});

	test('the mention picker derives folders and ranks files by name', () => {
		const paths = ['src/a.ts', 'src/lib/b.ts', 'docs/readme.md'];
		const file = mentionItems('file', 'b', paths)[0]!;
		assert.strictEqual(file.notation, '@src/lib/b.ts', 'the notation is display text');
		assert.deepStrictEqual(file.reference, { kind: 'file', path: 'src/lib/b.ts' }, 'the pick is structured');
		const folder = mentionItems('folder', 'lib', paths)[0]!;
		assert.strictEqual(folder.notation, '@src/lib/', 'a folder shows its trailing slash');
		assert.deepStrictEqual(folder.reference, { kind: 'folder', path: 'src/lib' }, 'the request carries no slash');
	});

	test('the picker cache lists files and folders under the session root', async () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-cache-'));
		const cache = new WorkspaceFileCache();
		try {
			mkdirSync(join(root, 'src'));
			mkdirSync(join(root, 'content', '机器学习'), { recursive: true });
			writeFileSync(join(root, 'src', 'a.ts'), 'a');
			writeFileSync(join(root, 'content', '机器学习', '广义特征值.md'), 'x');
			const scope = { workingDirectory: root, sandboxMode: 'no-sandbox' as const, denyReadPaths: [] };
			const index = await cache.index(scope);
			assert.deepStrictEqual(index.files.map((entry) => entry.path), ['content/机器学习/广义特征值.md', 'src/a.ts']);
			assert.ok(index.folders.some((entry) => entry.path === 'content/机器学习'), 'the folder is derived once');
			assert.strictEqual(index.truncated, false);
			assert.deepStrictEqual(await cache.list(scope), ['content/机器学习/广义特征值.md', 'src/a.ts']);
		} finally {
			// The cache owns a file watcher now; release it before the directory goes away.
			cache.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('the picker hides gitignored and .comonad paths unless the switches say otherwise', async () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-picker-ignore-'));
		const cache = new WorkspaceFileCache();
		try {
			writeFileSync(join(root, '.gitignore'), 'ignored/\n*.log\n!keep.log\n.comonad/\n');
			writeFileSync(join(root, 'visible.ts'), 'x');
			writeFileSync(join(root, 'debug.log'), 'x');
			writeFileSync(join(root, 'keep.log'), 'x');
			mkdirSync(join(root, 'ignored'));
			writeFileSync(join(root, 'ignored', 'a.ts'), 'x');
			mkdirSync(join(root, '.comonad', 'plans'), { recursive: true });
			writeFileSync(join(root, '.comonad', 'plans', 'x.md'), 'x');
			const scope = (ignore: { excludeGitignored: boolean; excludeComonad: boolean }) => ({
				workingDirectory: root,
				sandboxMode: 'no-sandbox' as const,
				denyReadPaths: [] as string[],
				ignore,
			});
			const paths = async (options: { excludeGitignored: boolean; excludeComonad: boolean }) =>
				(await mentionResults('file', '', scope(options), cache)).items.map((item) => item.reference.path);
			const on = await paths({ excludeGitignored: true, excludeComonad: true });
			assert.ok(on.includes('visible.ts') && on.includes('keep.log'));
			assert.ok(!on.includes('ignored/a.ts') && !on.includes('debug.log') && !on.includes('.comonad/plans/x.md'));
			const gitOff = await paths({ excludeGitignored: false, excludeComonad: true });
			assert.ok(gitOff.includes('ignored/a.ts') && gitOff.includes('debug.log'));
			assert.ok(!gitOff.includes('.comonad/plans/x.md'));
			const comonadOff = await paths({ excludeGitignored: true, excludeComonad: false });
			assert.ok(comonadOff.includes('.comonad/plans/x.md'));
			assert.ok(!comonadOff.includes('ignored/a.ts'));
			const folders = async (options: { excludeGitignored: boolean; excludeComonad: boolean }) =>
				(await mentionResults('folder', '', scope(options), cache)).items.map((item) => item.reference.path);
			assert.ok(!(await folders({ excludeGitignored: true, excludeComonad: true })).includes('ignored'));
			assert.ok((await folders({ excludeGitignored: false, excludeComonad: true })).includes('ignored'));
		} finally {
			cache.dispose();
			clearWorkspaceIgnoreCache();
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('the chat document carries the picker, the inline composer and the send payload', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(panel.includes('id="mention"'), 'the picker is in the document');
		assert.ok(panel.includes('commands: ctx.commands.suggestions()'), 'the state carries the command menu');
		assert.ok(panel.includes('skills: userSkills(ctx.catalog.skills)'), 'and the skills a $ mention may load');
		assert.ok(css.includes('.mention-menu') && css.includes('.composer-input') && css.includes('.cm-ref-pill'));
		assert.ok(js.includes('mentionQuery') && js.includes('mentionResults') && js.includes('mention.composing'), 'an IME commit defers the picker');
		assert.ok(js.includes('function applyQuery(query') && js.includes("query.kind === 'command'"), 'the composer reports the query; the guest opens the menu');
		assert.ok(js.includes('function commandRows(') && js.includes("mention.mode === 'command'"), 'the picker completes commands');
		assert.ok(js.includes('function halfWidth('), 'a Chinese IME query is folded to half width');
		assert.ok(js.includes('MENTION_QUERY_END'), 'prose punctuation ends the picker query');
		// A pick is a pill inside the prompt: the composer owns the notation and its span, and the
		// guest sends the structured requests beside the text.
		assert.ok(js.includes('const MAX_COMPOSER_REFS = 20'));
		assert.ok(js.includes('function insertComposerReference(') && js.includes('composer.insertReference('));
		assert.ok(js.includes('function spansFromReferences('), 'a host that could not measure the spans still gets pills');
		assert.ok(js.includes('composer.setDocument('), 'a draft or a refusal hands the document back');
		assert.ok(js.includes("case 'addReference':"), 'the host hands a pick over as a request');
		assert.ok(
			js.includes("post({ type: 'send', text, references, referenceSpans: spans, attachments });"),
			'the payload carries the requests and where their pills sit',
		);
		assert.ok(js.includes('pendingSend = { text, spans, sentImages, sentPastes };'), 'a pending send remembers the pills');
		assert.ok(
			js.includes('if (!text && !composerImages.length && !composerPastes.length && !references.length) {'),
			'a message may be references only',
		);
		assert.ok(!js.includes('composerRefs') && !js.includes('ref-token'), 'nothing paints a chip row or a token into the prompt');
		assert.ok(js.includes("part.form === 'source'"), 'a source reference still opens its file');
		assert.ok(js.includes('function skillRows(') && js.includes("kind: 'skill'"), 'the picker completes $ skill mentions locally');
		assert.ok(js.includes("skill: 'Skills'") && js.includes("skill: 'No matching skills'"), 'the skill menu labels itself and its empty row');
		assert.ok(js.includes("skill: '$'"), 'and its icon');
	});

	test('each message shows a local timestamp', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.ok(js.includes('function messageTimeEl('), 'the guest formats message stamps');
		const turn = js.slice(js.indexOf('function turnEl('), js.indexOf('/** Closes an open prompt editor'));
		assert.ok(turn.includes("messageTimeEl(turn.startedAt, 'Sent at')"), 'a prompt carries its send time');
		assert.match(turn, /row\.prepend\(sent\)/, 'the stamp sits beside the prompt actions');
		const foot = js.slice(js.indexOf('function renderFoot('), js.indexOf('/** The reply column'));
		assert.ok(foot.includes("messageTimeEl(turn.endedAt || turn.startedAt, 'Replied at')"), 'a reply carries its completion time');
		const subagent = js.slice(js.indexOf('function renderSubagentTurns('), js.indexOf('function attachSubagentLink('));
		assert.ok(subagent.includes("messageTimeEl(turn.endedAt || turn.startedAt, 'Replied at')"), 'a subagent turn carries its reply time');
		const notice = js.slice(js.indexOf('function noticeEl('), js.indexOf('function currentView('));
		assert.ok(notice.includes("messageTimeEl(turn.startedAt, 'Received at')"), 'a runtime notice carries its arrival time');
		assert.ok(css.includes('.msg-time') && css.includes('.msg.user .msg-actions .msg-time'), 'the stamp has its own muted style');
		assert.ok(panel.includes('startedAt: turn.startedAt') && panel.includes('endedAt: turn.endedAt'), 'the history payload still carries both ends');
		const morning = new Date(2026, 5, 15, 9, 5).getTime();
		assert.strictEqual(messageTime(morning, new Date(2026, 5, 15, 18, 0).getTime()), '09:05', 'today is clock time');
		assert.strictEqual(messageTime(morning, new Date(2026, 5, 16, 18, 0).getTime()), '06-15 09:05', 'an earlier day this year adds its date');
		assert.strictEqual(messageTime(morning, new Date(2027, 0, 1, 18, 0).getTime()), '2026-06-15 09:05', 'another year adds the year');
		assert.strictEqual(messageTime(0, morning), '', 'a missing timestamp stays empty');
		assert.strictEqual(messageTime(undefined, morning), '', 'an absent timestamp stays empty');
	});

	test('the context bar leaves unused space neutral', () => {
		const root = join(__dirname, '..', '..');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const bar = css.slice(css.indexOf('.context-bar {'), css.indexOf('.context-bar-segment {'));
		assert.ok(bar.includes('color-mix('), 'the unused track is a neutral tint');
		assert.ok(!bar.includes('--vscode-progressBar-background'), 'the track is not the progress bar colour');
		assert.ok(css.includes('.row-modes'), 'Work modes has its own swatch colour');
	});

	test('the submit path expands $ mentions and the removed command is gone from the code', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const participant = readFileSync(join(root, 'src', 'ui', 'participant.ts'), 'utf8');
		// The submit path loads every mentioned skill before the command layer or the model reads the
		// prompt: notices are posted, every load is audited as a mention, and a slash input — whose
		// `$ARGUMENTS` is a command template — is never expanded.
		assert.ok(panel.includes('expandSkillMentions(ctx.catalog.skills, input, spans)'), 'the panel expands the picks');
		assert.ok(panel.includes('if (!slashName(input))'), 'a slash input is left to its command');
		assert.ok(panel.includes("kind: 'skill'") && panel.includes("via: 'mention'"), 'every load writes its audit row');
		assert.ok(panel.includes('turnText.endsWith(input)'), 'spans follow the pre-expansion text as the tail');
		assert.ok(
			!participant.includes('expandSkillMentions') && !participant.includes('skill-mentions'),
			'the chat participant has no picks and never expands prose',
		);
		// The old skill command is gone from the shipped code, the help table and the tests: a
		// message mentions `$name`, and the skills command only ever browses.
		const banned = new RegExp('/' + 'skill(?![a-z>_-])');
		const hits: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) {
					walk(path);
				} else if (banned.test(readFileSync(path, 'utf8'))) {
					hits.push(path.slice(root.length + 1));
				}
			}
		};
		walk(join(root, 'src'));
		for (const file of ['src/webview/chat.ts', 'src/webview/settings.ts', 'package.json']) {
			if (banned.test(readFileSync(join(root, file), 'utf8'))) {
				hits.push(file);
			}
		}
		assert.deepStrictEqual(hits, [], 'nothing ships the removed command');
	});

	test('a long prompt folds, keeps its state, and its body paints only the pills it was given', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(js.includes('const promptOpen = new Set()') && js.includes('function promptStateKey('));
		assert.ok(js.includes('function promptIsLong(') && js.includes('function togglePrompt('));
		assert.ok(js.includes('Show more') && js.includes('Show less') && js.includes('aria-expanded'));
		assert.ok(js.includes("classList.toggle('collapsed'"), 'the bubble carries the folded state');
		assert.ok(js.includes('prompt-body'), 'only the prompt text is clamped');
		assert.ok(css.includes('.msg.user .bubble.collapsed .prompt-body') && css.includes('.msg-actions .act.text'));
		// The folded height is a reader setting, not a constant: the guest reads it for the CSS height
		// and for the row budget that decides which prompts fold.
		assert.ok(js.includes('function promptFoldLines(') && js.includes('state.promptFoldLines'));
		assert.ok(js.includes("setProperty('--prompt-fold-lines'"), 'the setting reaches the stylesheet');
		assert.ok(js.includes('shownFoldLines'), 'a new height re-decides what folds');
		assert.ok(
			js.includes(`const DEFAULT_PROMPT_FOLD_LINES = ${DEFAULT_PROMPT_FOLD_LINES}`),
			'the guest default mirrors the setting default',
		);
		assert.ok(
			css.includes(`calc(var(--prompt-fold-lines, ${DEFAULT_PROMPT_FOLD_LINES}) * 1lh)`),
			'the folded height follows the setting',
		);
		// The prompt body is the stored text with its pills painted: an `@` the reader typed is prose,
		// a pick is a pill — the renderer is handed the spans, not a token grammar.
		const render = promptRenderer(js);
		const text = '把 @src/a.ts:2-3 改成 @b.ts';
		const request: ReferenceRequest = { kind: 'file', path: 'src/a.ts', range: { start: 2, end: 3 } };
		const noteRequest: ReferenceRequest = { kind: 'file', path: 'b.ts' };
		const at = text.indexOf('@src/a.ts:2-3');
		const html = render(text, [{ start: at, end: at + '@src/a.ts:2-3'.length, request }]);
		assert.ok(html.includes('data-ref-path="src/a.ts"') && html.includes('data-ref-start="2" data-ref-end="3"'), 'a file pick opens the lines it read');
		assert.ok(html.includes(' 改成 @b.ts'), 'the slices are exact, not searched');
		assert.ok(html.includes('data-ref-key="file|src/a.ts|2-3|"'), 'the pill carries the pick it stands for');
		// Without spans nothing is a pill: a prompt written before pills existed is plain text.
		assert.strictEqual(render(text), '把 @src/a.ts:2-3 改成 @b.ts');
		assert.ok(!render(text, []).includes('ref-inline'));
		// A second pick paints at its own span without disturbing the first.
		const second = text.indexOf('@b.ts');
		const both = render(text, [
			{ start: at, end: at + '@src/a.ts:2-3'.length, request },
			{ start: second, end: second + '@b.ts'.length, request: noteRequest },
		]);
		assert.ok(both.includes('data-ref-path="src/a.ts"') && both.endsWith('@b.ts</span>'));
		assert.ok(
			js.includes('function promptChipViews(') && js.includes('!view.request || !covered.has(referenceKey(view.request))'),
			'an attachment no pill covers is still drawn as a chip',
		);
		assert.ok(js.includes('function referenceChip(') && js.includes('box.appendChild(referenceChip(view, turn))'));
		// A span that does not fit its text loses its pill, never the text.
		assert.strictEqual(render('short', [{ start: 0, end: 99, request: noteRequest }]), 'short');
		assert.ok(js.includes("className = 'muted no-reply'"), 'the empty reply is marked');
		assert.ok(js.includes("querySelector('.no-reply')"), 'a real step clears it');
	});

	test('a runtime notice folds into a card, and the prompt it carries never changes', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		// The card is a head the reader folds, not a bubble full of text: it starts shut, and only the
		// head is painted before the first click.
		assert.ok(js.includes('function noticeEl(turn') && js.includes('function applyNoticeState(turn'));
		assert.ok(js.includes('const noticeOpen = new Set()') && js.includes('function toggleNotice(turn'));
		assert.ok(js.includes("head.setAttribute('aria-expanded', 'false')"), 'a notice starts folded');
		assert.ok(js.includes("head.setAttribute('aria-controls', bodyId)"), 'the head names the body it folds');
		assert.ok(js.includes('function replyEl(turn'), 'the reply column is shared, so a card is still followed by its answer');
		assert.ok(js.includes("turn.notice || (turn.origin === 'runtime' && turnHasPrompt(turn))"), 'a notice is drawn as a card');
		assert.ok(js.includes("turn.command || turn.notice ||"), 'a notice is not a prompt the reader can edit');
		assert.ok(js.includes('noticeOpen.delete(promptStateKey(removed))'), 'a cut turn forgets its expansion');
		// The card is styled from the theme, folds without measuring, and keeps its motion opt-out.
		assert.ok(css.includes('.msg.user.notice') && css.includes('.notice-card') && css.includes('.notice-head'));
		assert.ok(css.includes('.notice-body') && css.includes('.notice-card.open .notice-body'), 'the body is a 0fr → 1fr fold');
		assert.ok(css.includes('.notice-chip.accepted') && css.includes('.notice-chip.rejected'), 'each way a task settled has a colour');
		assert.ok(css.includes('prefers-reduced-motion'), 'the fold respects the reader');
		// The facts travel on the message, so a fork, a truncation or a reload carries the card with it.
		assert.ok(panel.includes('...(turn.notice ? { notice: turn.notice } : {})'), 'the projection sends the card');
	});

	test('the chat carries a read-only subagent session overlay', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const id of [
			'subagent-view',
			'subagent-head',
			'subagent-title',
			'subagent-status',
			'subagent-children',
			'subagent-messages',
			'subagent-close',
		]) {
			assert.ok(panel.includes(`id="${id}"`), `the overlay has ${id}`);
		}
		for (const needle of [
			'renderSubagentTurns',
			'renderSubagentChildren',
			'openSubagent',
			'closeSubagent',
			'tool-open-subagent',
			'subagent-start',
			'subagentWanted',
			"case 'subagent-children'",
		]) {
			assert.ok(js.includes(needle), needle);
		}
		assert.ok(
			css.includes('#subagent-view') &&
				css.includes('.tool-open-subagent') &&
				css.includes('#subagent-children') &&
				css.includes('.tool-delegation'),
			'the overlay, its link and the delegation badges are styled',
		);
		assert.ok(
			panel.includes("type: 'subagent'") && panel.includes("'subagent/changed'") && panel.includes("type: 'subagent-children'"),
			'the host sends snapshots and follows the child and its siblings',
		);
	});

	test('the chat carries the remote and no-sandbox state', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.css'), 'utf8');
		const js = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(panel.includes('id="environment"'), 'the chip is in the document');
		assert.ok(panel.includes('sandbox: ctx.host.sandboxKind()'), 'the state carries the sandbox kind');
		assert.ok(js.includes("state.sandbox === 'none'") && js.includes('remote · no OS sandbox'), 'the guest renders it');
		assert.ok(js.includes("item.id !== 'no-sandbox'") && js.includes('only No sandbox can be used'), 'confined modes stay visible but locked');
		assert.ok(css.includes('#environment') && css.includes('.pill-choice:disabled'), 'and it is styled');
	});

	test('a reference chip carries its pick, and a click opens the lines it read', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const chips = js.slice(js.indexOf('function referenceChip('), js.indexOf('function renderPromptAttachments'));
		for (const needle of ['dataset.refPath', 'dataset.pasteTurn', "first.origin === 'reference'", 'text.slice(0, 2_000)']) {
			assert.ok(chips.includes(needle), needle);
		}
		// One pick, one chip: the parts are grouped by the request they carry, and a part stored
		// before picks were kept keeps a chip of its own.
		const views = js.slice(js.indexOf('function referenceViews('), js.indexOf('function referenceChip('));
		assert.ok(views.includes('part.source && part.source.request'), 'the chip reads the stored pick');
		assert.ok(views.includes('referenceKey(request)') && views.includes('group.parts.push(part)'), 'one request, one chip');
		assert.ok(views.includes('referenceIsValid(request)'), 'a mangled request becomes its own chip');
		assert.ok(!js.includes('ref-token'), 'the body no longer paints clickable tokens');
		assert.ok(js.includes("type: 'openReference'") && js.includes("type: 'openPastedText'"), 'both chip kinds ask the host');
		assert.ok(js.includes('function openReference'), 'click and keyboard share one activation');
		assert.ok(css.includes('.msg.user .ref[data-ref-path]') && css.includes(':focus-visible'));
		assert.ok(css.includes('cursor: pointer'));
		for (const needle of [
			"case 'openReference'",
			"case 'openPastedText'",
			'PASTE_SCHEME',
			'registerTextDocumentContentProvider',
			'asReferenceRequests',
			"type: 'addReference'",
			'clampLineRange',
			'InCenterIfOutsideViewport',
		]) {
			assert.ok(panel.includes(needle), needle);
		}
		assert.ok(!panel.includes('parseReferences') && !panel.includes('referenceFromToken'), 'the host never parses prose');
		assert.match(panel, /guardPath\(workspace, target\.path/, 'the path is guarded before opening');
	});
});

suite('Markdown math plugin', () => {
	test('workspace plugin sources cannot be installed under a short folder name', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			for (const name of ['math', 'pdf']) {
				const source = join(__dirname, '..', '..', '..', '..', 'plugins', name);
				await assert.rejects(kernel.ctx.plugins.install(source, name), /Choose the built plugin/);
				assert.ok(!existsSync(join(kernel.ctx.plugins.library, name)));
			}
		} finally {
			await kernel.dispose();
		}
	});

	test('math is the bundled default and pdf stays opt-in', () => {
		const math = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'plugins', 'math', 'package.json'), 'utf8')) as {
			comonad?: { bundledDefault?: boolean };
		};
		const pdf = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'plugins', 'pdf', 'package.json'), 'utf8')) as {
			comonad?: { bundledDefault?: boolean };
		};
		assert.strictEqual(math.comonad?.bundledDefault, true);
		assert.strictEqual(pdf.comonad?.bundledDefault, undefined);
	});

	test('a chat asset contribution registers, replaces and removes with one event each', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(ChatWebviewAssets);
			let events = 0;
			kernel.ctx.on('chatWebview/changed', () => {
				events += 1;
			});
			const remove = kernel.ctx.chatWebview.register({
				id: 'a',
				scripts: ['/x/a.js'],
				styles: ['/x/a.css'],
				roots: ['/x/fonts'],
			});
			assert.deepStrictEqual(kernel.ctx.chatWebview.list().map((spec) => spec.id), ['a']);
			assert.deepStrictEqual(kernel.ctx.chatWebview.directories(), ['/x', '/x/fonts']);
			kernel.ctx.chatWebview.register({ id: 'a', scripts: ['/y/a.js'] });
			assert.strictEqual(kernel.ctx.chatWebview.list().length, 1, 'the same id replaces, it does not duplicate');
			assert.deepStrictEqual(kernel.ctx.chatWebview.list()[0]!.scripts, ['/y/a.js']);
			remove();
			assert.deepStrictEqual(kernel.ctx.chatWebview.list(), []);
			assert.strictEqual(events, 3, 'register, replace, remove');
		} finally {
			await kernel.dispose();
		}
	});

	test('the chat document loads contributions before chat.js and allows fonts', () => {
		const root = join(__dirname, '..', '..');
		const panel = vscode.window.createWebviewPanel('comonad.test.chat', 'chat', vscode.ViewColumn.Active, {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(root)],
		});
		try {
			const document = chatDocument(panel.webview, vscode.Uri.file(root), [
				{
					id: 'math',
					scripts: [join(MATH_RESOURCES, 'math.js')],
					styles: [join(MATH_RESOURCES, 'katex.min.css'), join(MATH_RESOURCES, 'math.css')],
				},
			]);
			const scripts = [...document.matchAll(/<script nonce="[^"]*" src="([^"]+)"/g)].map((match) =>
				basename(decodeURIComponent(match[1]!)),
			);
			assert.deepStrictEqual(scripts, ['math.js', 'composer.js', 'markdown.js', 'chat.js'], 'the editor, hooks and renderer load before the chat script');
			const styles = [...document.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) =>
				basename(decodeURIComponent(match[1]!)),
			);
			assert.deepStrictEqual(styles, ['chat.css', 'katex.min.css', 'math.css']);
			assert.match(document, /font-src [^;]+;/, 'KaTeX may load its fonts');
			const plain = chatDocument(panel.webview, vscode.Uri.file(root));
			assert.strictEqual([...plain.matchAll(/<script nonce="[^"]*" src="/g)].length, 3, 'the editor, the renderer and the chat script, even with no contribution');
		} finally {
			panel.dispose();
		}
	});

	test('the review document loads its guest and stylesheet under a nonce', () => {
		const root = join(__dirname, '..', '..');
		const panel = vscode.window.createWebviewPanel('comonad.test.review', 'review', vscode.ViewColumn.Active, {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(root)],
		});
		try {
			const document = reviewDocument(panel.webview, vscode.Uri.file(root));
			const scripts = [...document.matchAll(/<script nonce="[^"]*" src="([^"]+)"/g)].map((match) => basename(decodeURIComponent(match[1]!)));
			assert.deepStrictEqual(scripts, ['review.js']);
			const styles = [...document.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => basename(decodeURIComponent(match[1]!)));
			assert.deepStrictEqual(styles, ['review.css']);
			assert.match(document, /default-src 'none'/);
			assert.match(document, /script-src 'nonce-[^']+';/);
			assert.doesNotMatch(document, /script-src [^;]*unsafe-inline/, 'no inline script may run');
			assert.match(document, /img-src [^;]*data:/);
			for (const id of ['rv-top', 'rv-files-toggle', 'rv-wrap', 'rv-files', 'rv-files-head', 'rv-hunks', 'rv-notice']) {
				assert.match(document, new RegExp(`id="${id}"`), `${id} is part of the shell`);
			}
		} finally {
			panel.dispose();
		}
	});

	test('the file review document loads its editor bundle under a nonce', () => {
		const root = join(__dirname, '..', '..');
		const panel = vscode.window.createWebviewPanel('comonad.test.fileReview', 'file review', vscode.ViewColumn.Active, {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(root)],
		});
		try {
			const document = fileReviewDocument(panel.webview, vscode.Uri.file(root));
			const scripts = [...document.matchAll(/<script nonce="[^"]*" src="([^"]+)"/g)].map((match) => basename(decodeURIComponent(match[1]!)));
			assert.deepStrictEqual(scripts, ['file-review.js']);
			const styles = [...document.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => basename(decodeURIComponent(match[1]!)));
			assert.deepStrictEqual(styles, ['file-review.css']);
			assert.match(document, /default-src 'none'/);
			assert.match(document, /script-src 'nonce-[^']+';/);
			assert.doesNotMatch(document, /script-src [^;]*unsafe-inline/, 'no inline script may run');
			for (const id of ['fr-top', 'fr-path', 'fr-next', 'fr-auto', 'fr-open', 'fr-diff', 'fr-undo', 'fr-keep', 'fr-editor', 'fr-notice']) {
				assert.match(document, new RegExp(`id="${id}"`), `${id} is part of the shell`);
			}
			assert.match(document, /id="fr-auto"[^>]*aria-pressed="true"/, 'Auto Jump starts on');
			assert.match(document, />Open in Editor</, 'the escape hatch to the standard editor is named for what it does');
		} finally {
			panel.dispose();
		}
	});

	test('the file review command opens the file in the custom editor', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'comonad-file-review-'));
		const file = join(dir, 'example.ts');
		writeFileSync(file, 'export const a = 1;\n');
		const uri = vscode.Uri.file(file);
		let tab: vscode.Tab | undefined;
		try {
			await vscode.commands.executeCommand('comonad.reviewFile', uri);
			for (let attempt = 0; attempt < 40; attempt += 1) {
				tab = vscode.window.tabGroups.all
					.flatMap((group) => group.tabs)
					.find((candidate) => candidate.input instanceof vscode.TabInputCustom && candidate.input.viewType === 'comonad.fileReview' && candidate.input.uri.fsPath === file);
				if (tab) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			assert.ok(tab, 'the command opened the custom editor tab');
			assert.strictEqual(tab.label, 'example.ts', 'the tab is named like a file tab');
		} finally {
			if (tab) {
				await vscode.window.tabGroups.close(tab);
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('guest edits apply through checked ranges and keep the file byte-clean', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'comonad-edit-'));
		try {
			const file = join(dir, 'a.txt');
			writeFileSync(file, 'one\ntwo\nthree\n');
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
			assert.strictEqual(
				await applyFileReviewChanges(document, [
					{ fromLine: 0, fromCh: 0, toLine: 0, toCh: 3, removed: 'one', text: 'ONE' },
					{ fromLine: 2, fromCh: 0, toLine: 2, toCh: 5, removed: 'three', text: 'THREE' },
				]),
				'ok',
			);
			assert.strictEqual(document.getText(), 'ONE\ntwo\nTHREE\n');
			assert.strictEqual(document.isDirty, true);
			await document.save();
			assert.strictEqual(readFileSync(file, 'utf8'), 'ONE\ntwo\nTHREE\n');

			// A batch whose removed text no longer matches is refused, never applied in the wrong place.
			assert.strictEqual(
				await applyFileReviewChanges(document, [{ fromLine: 0, fromCh: 0, toLine: 0, toCh: 3, removed: 'one', text: 'x' }]),
				'stale',
			);
			assert.strictEqual(document.getText(), 'ONE\ntwo\nTHREE\n');

			// A CRLF file keeps its line endings when a multi-line edit is saved.
			const crlfFile = join(dir, 'crlf.txt');
			writeFileSync(crlfFile, 'one\r\ntwo\r\n');
			const crlf = await vscode.workspace.openTextDocument(vscode.Uri.file(crlfFile));
			assert.strictEqual(
				await applyFileReviewChanges(crlf, [{ fromLine: 0, fromCh: 0, toLine: 0, toCh: 3, removed: 'one', text: 'ONE\none' }]),
				'ok',
			);
			await crlf.save();
			assert.strictEqual(readFileSync(crlfFile, 'utf8'), 'ONE\r\none\r\ntwo\r\n');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the file review guest loads and renders a diff without failing', async () => {
		const root = join(__dirname, '..', '..');
		const panel = vscode.window.createWebviewPanel('comonad.test.fileReviewGuest', 'file review guest', vscode.ViewColumn.Active, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.file(root)],
		});
		const messages: Array<Record<string, unknown>> = [];
		panel.webview.onDidReceiveMessage((message: Record<string, unknown>) => messages.push(message));
		try {
			panel.webview.html = fileReviewDocument(panel.webview, vscode.Uri.file(root));
			const deadline = Date.now() + 8000;
			while (Date.now() < deadline && !messages.some((message) => message.type === 'ready')) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			assert.ok(messages.some((message) => message.type === 'ready'), 'the guest bundle loads and installs its listener');
			// The webview DOM is not reachable from the extension host: a state that draws and reports
			// no error is the assertion that CodeMirror and the merge view constructed.
			const first = { key: '["2",1,"2",1]', anchorLine: 2, oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, additions: 1, deletions: 1 };
			const second = { key: '["4",1,"4",1]', anchorLine: 4, oldStart: 4, oldLines: 1, newStart: 4, newLines: 1, additions: 1, deletions: 1 };
			const state = {
				path: 'src/a.py',
				reason: 'ready',
				message: '',
				baseline: 'import os\nold one\nkeep\nold two\n',
				hunks: [first, second],
				created: false,
				deleted: false,
				changedOutside: false,
				dirty: false,
				truncated: false,
				blockedReason: '',
			};
			await panel.webview.postMessage({ type: 'state', state });
			await panel.webview.postMessage({ type: 'document', text: 'import os\nnew one\nkeep\nnew two\n', languageId: 'python', tabSize: 4 });
			await panel.webview.postMessage({ type: 'dirty', dirty: true });
			await panel.webview.postMessage({ type: 'replace', text: 'import os\nnewer one\nkeep\nnew two\n' });
			// A refresh can drop one block while the other stays, without rebuilding the editor.
			await panel.webview.postMessage({ type: 'state', state: { ...state, hunks: [second] } });
			// The diff can disappear and come back without the editor being thrown away.
			await panel.webview.postMessage({ type: 'state', state: { ...state, reason: 'no-pending', baseline: '', hunks: [], message: 'No pending changes for this file.' } });
			await panel.webview.postMessage({ type: 'state', state });
			await new Promise((resolve) => setTimeout(resolve, 500));
			const failure = messages.find((message) => message.type === 'notice' && message.level === 'error');
			assert.strictEqual(failure, undefined, `the guest reported: ${String(failure?.text ?? '')}`);
		} finally {
			panel.dispose();
		}
	});

	test('the review command opens the review tab', async () => {
		await vscode.commands.executeCommand('comonad.review');
		let labels: string[] = [];
		for (let attempt = 0; attempt < 20; attempt += 1) {
			labels = vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label));
			if (labels.some((label) => label.includes('Review'))) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const tab = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((candidate) => candidate.label.includes('Review'));
		try {
			assert.ok(tab, `the command opened the Review tab; tabs: ${labels.join(' | ')}`);
		} finally {
			if (tab) {
				await vscode.window.tabGroups.close(tab);
			}
		}
	});

	test('the math plugin contributes its bundle, styles and fonts', async () => {
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(ChatWebviewAssets);
			let events = 0;
			kernel.ctx.on('chatWebview/changed', () => {
				events += 1;
			});
			const fiber = await kernel.ctx.plugin(mathEntry, { resources: MATH_RESOURCES });
			const math = kernel.ctx.chatWebview.list().find((spec) => spec.id === 'math');
			assert.ok(math, 'the contribution is registered');
			assert.deepStrictEqual(math!.scripts?.map((file) => basename(file)), ['math.js']);
			assert.deepStrictEqual(math!.styles?.map((file) => basename(file)), ['katex.min.css', 'math.css']);
			assert.deepStrictEqual(math!.roots, [MATH_RESOURCES]);
			for (const file of [...(math!.scripts ?? []), ...(math!.styles ?? [])]) {
				assert.ok(existsSync(file), `${basename(file)} exists beside the plugin`);
			}
			assert.ok(existsSync(join(MATH_RESOURCES, 'fonts', 'KaTeX_Main-Regular.woff2')));
			await fiber.dispose();
			assert.deepStrictEqual(kernel.ctx.chatWebview.list(), [], 'disposing the row removes its files');
			assert.ok(events >= 2, 'the panel is told to rebuild');
		} finally {
			await kernel.dispose();
		}
	});

	test('the plugin ships as an installable row with its built Math bundle', async () => {
		const extension = vscode.extensions.getExtension('zeroDtree.comonad');
		assert.ok(extension, 'the extension is installed in the test host');
		const source = join(extension!.extensionUri.fsPath, 'packages', 'comonad-plugin-math');
		assert.ok(existsSync(join(source, 'dist', 'index.js')), 'the plugin bundle is built beside the extension');
		assert.ok(existsSync(join(source, 'resources', 'math.js')), 'and its browser bundle is built');
		const kernel = await createTestKernel();
		try {
			await kernel.ctx.plugin(pluginHost, { rows: [], plugins: {} });
			await kernel.ctx.plugin(ChatWebviewAssets);
			const state = await kernel.ctx.plugins.install(source);
			const row = state.find((entry) => entry.id === 'comonad-plugin-math');
			assert.strictEqual(row?.loaded, true, `the shipped plugin loads from the library (${row?.error ?? ''})`);
			const math = kernel.ctx.chatWebview.list().find((spec) => spec.id === 'math');
			assert.ok(math, 'and registers its webview assets');
			for (const file of [...(math?.scripts ?? []), ...(math?.styles ?? [])]) {
				assert.ok(existsSync(file), `${basename(file)} is found beside the installed build`);
			}
		} finally {
			await kernel.dispose();
		}
	});

	test('the math bundle and its KaTeX assets are valid', () => {
		const bundle = join(MATH_RESOURCES, 'math.js');
		assert.ok(existsSync(bundle), 'the browser bundle is built');
		execFileSync(process.execPath, ['--check', bundle]);
		const source = readFileSync(bundle, 'utf8');
		for (const needle of ['__comonadMath', 'clipboardData', 'cloneContents', 'data-tex']) {
			assert.ok(source.includes(needle), needle);
		}
		const css = readFileSync(join(MATH_RESOURCES, 'katex.min.css'), 'utf8');
		assert.ok(css.includes('@font-face'));
		assert.ok(existsSync(join(MATH_RESOURCES, 'fonts', 'KaTeX_Main-Regular.woff2')));
	});

	test('the copy formatter writes the requested dollar delimiters', () => {
		assert.strictEqual(wrapTex('x^2', false), '$x^2$');
		assert.strictEqual(wrapTex('x', true), '$$x$$');
		assert.strictEqual(wrapTex('a\nb', true), '$$\na\nb\n$$');
		assert.strictEqual(wrapTex('  ', false), '');
		assert.strictEqual(fenceFor('a```b'), '````');
	});

	test('the copy formatter fences a code block only when the whole text is selected', () => {
		assert.strictEqual(selectsWholeBlock('npm run check-types', 'npm run check-types'), true);
		assert.strictEqual(selectsWholeBlock('npm run check-types', 'npm run'), false);
		assert.strictEqual(selectsWholeBlock('a\nb\n', 'a\nb'), true, 'a trailing newline does not make a full block partial');
		assert.strictEqual(selectsWholeBlock('a\nb', 'a\n'), false);
	});

	test('the copy formatter uses the shortest inline-code delimiter', () => {
		assert.strictEqual(inlineCode('selectsWholeBlock'), '`selectsWholeBlock`');
		assert.strictEqual(inlineCode('a`b'), '``a`b``');
		assert.strictEqual(inlineCode('`x`'), '`` `x` ``');
	});

	test('the chat delegates to its math and markdown renderers', () => {
		const math = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'math.ts'), 'utf8');
		for (const needle of ['__comonadMath', 'mathHost', 'data-tex', 'math-block', 'math_inline', 'math_block']) {
			assert.ok(math.includes(needle), needle);
		}
		const chat = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(chat.includes('__comonadMarkdown'), 'the chat delegates rendering to the bundle');
	});

	test('the chat and settings webview bundles are built', () => {
		const root = join(__dirname, '..', '..');
		for (const file of ['chat.js', 'settings.js', 'composer.js', 'markdown.js']) {
			const bundle = join(root, 'resources', file);
			assert.ok(existsSync(bundle), `${file} is a build artifact`);
			execFileSync(process.execPath, ['--check', bundle]);
		}
	});

	test('the markdown renderer bundle is built and loaded before chat.js', () => {
		const root = join(__dirname, '..', '..');
		const bundle = join(root, 'resources', 'markdown.js');
		assert.ok(existsSync(bundle), 'the renderer is built beside chat.js');
		execFileSync(process.execPath, ['--check', bundle]);
		const source = readFileSync(bundle, 'utf8');
		assert.ok(source.includes('__comonadMarkdown') && source.includes('highlightCode'));
		const chat = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(chat.includes('__comonadMarkdown'), 'the chat calls the renderer');
		assert.ok(!chat.includes('window.hljs'), 'the highlighter no longer rides on a separately loaded global');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.hljs-keyword') && css.includes('.hljs-string'));
	});

	test('the tool card keeps its title, preview and copy seams', () => {
		const root = join(__dirname, '..', '..');
		const chat = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of ['tool-card', 'tool-details', 'tool-preview', 'tool-command', 'tool-out', 'tool-menu', 'data-copy', 'step._open', 'shellUtilities', 'toolCardMode']) {
			assert.ok(chat.includes(needle), needle);
		}
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		for (const needle of ['.tool-card', '.tool-head', '.tool-preview', '.tool-command', '.tool-out', '.tool-menu']) {
			assert.ok(css.includes(needle), needle);
		}
		const host = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.strictEqual(host.match(/description: shellDescription\(/g)?.length, 2, 'replay and live payloads carry the title');
	});
});

suite('Chat markdown renderer', () => {
	type MarkdownApi = { render(src: string): string; highlightCode(lang: string, code: string): string };

	const load = (() => {
		let pending: Promise<MarkdownApi> | null = null;
		return (): Promise<MarkdownApi> => {
			pending ??= import(pathToFileURL(join(__dirname, '..', '..', 'resources', 'markdown.js')).href).then(() => {
				const api = (globalThis as { __comonadMarkdown?: MarkdownApi }).__comonadMarkdown;
				assert.ok(api, 'resources/markdown.js exposes the renderer');
				return api;
			});
			return pending;
		};
	})();

	test('a fence indented under a list item renders as a code block', async () => {
		const api = await load();
		const source = [
			'1. 目前只是本地提交，还没有 `git push`。要让新仓库克隆也拿到这个结构，需要推送：',
			'',
			'   ```bash',
			'   git push',
			'   ```',
			'',
			'2. 已有旧 clone 拉取后需要：',
			'',
			'   ```bash',
			'   git submodule sync --recursive',
			'   ```',
		].join('\n');
		const html = api.render(source);
		assert.match(
			html,
			/<ol>[\s\S]*<div class="codeblock">[\s\S]*<pre data-lang="bash">[\s\S]*git push[\s\S]*<\/ol>/,
			'the fence lives inside the list',
		);
		assert.strictEqual([...html.matchAll(/<div class="codeblock">/g)].length, 2, 'both fences render');
		assert.ok(!html.includes('```'), 'no fence markers survive as text');
	});

	test('tilde, long and annotated fences render', async () => {
		const api = await load();
		assert.match(api.render('~~~js\nconst x = 1;\n~~~'), /data-lang="js"/);
		assert.match(api.render('```bash title="x"\ngit status\n```'), /data-lang="bash"/);
		const long = api.render('````\n```\ninner\n```\n````');
		assert.strictEqual([...long.matchAll(/<div class="codeblock">/g)].length, 1, 'the inner fence stays code');
		assert.ok(long.includes('```'), 'the inner three backticks are content');
	});

	test('links keep the host contract and unsafe markup stays text', async () => {
		const api = await load();
		assert.match(
			api.render('[site](https://example.com/?a=1&b=2)'),
			/<a href="#" data-url="https:\/\/example\.com\/\?a=1&amp;b=2">site<\/a>/,
		);
		assert.match(api.render('<b>x</b>'), /&lt;b&gt;x&lt;\/b&gt;/, 'raw HTML is escaped');
		assert.ok(!api.render('[x](javascript:alert(1))').includes('data-url="javascript:'), 'protocols are validated');
	});

	test('the bundle highlights and escapes without a DOM', async () => {
		const api = await load();
		assert.match(api.highlightCode('bash', 'if [ -f x ]; then echo "$HOME"; fi'), /hljs-keyword/);
		assert.strictEqual(api.highlightCode('text', 'a<b'), 'a&lt;b');
	});

	test('the math hook keeps its wrappers and waits for a closer', async () => {
		const api = await load();
		const host = globalThis as { __comonadMath?: { render(tex: string, display: boolean): string } };
		try {
			host.__comonadMath = {
				render: (tex, display) => '<i class="' + (display ? 'D' : 'I') + '">' + tex + '</i>',
			};
			assert.match(api.render('$x^2$'), /<span class="math-inline" data-tex="x\^2">/);
			const block = api.render('$$\na+b\n$$');
			assert.match(block, /<span class="math-block" data-tex="a\+b/);
			assert.ok(!block.includes('<p>'), 'a display formula is a block, not a paragraph');
			const open = api.render('$$\nstreaming');
			assert.ok(!open.includes('math-block'), 'without a closer the source stays literal');
		} finally {
			delete host.__comonadMath;
		}
		assert.ok(api.render('\\(x\\)').includes('\\('), 'without a renderer the backslashes stay');
	});
});

suite('Images', () => {

	test('the webview carries the image seams', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of ['onPasteText(text', 'onPasteFiles(files', 'data-attachment-id', "type: 'attachment'", 'imageThumbs', 'composerImages']) {
			assert.ok(js.includes(needle), needle);
		}
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.thumbs') && css.includes('.composer-images'));
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.ok(panel.includes('id="composer-images"'));
	});

	test('the composer clears only after the host accepts, and keeps a refused prompt', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(js.includes('let pendingSend'), 'the guest keeps what it sent');
		assert.ok(js.includes('function acceptPendingSend()'), 'turn-start settles the pending send');
		assert.ok(js.includes('function refusePendingSend('), 'a refusal leaves the text in place');
		assert.match(js, /case 'send-refused':/);
		const submit = js.slice(js.indexOf('async function submit()'), js.indexOf('function runGeneration'));
		assert.ok(!/input\.value = ''/.test(submit), 'Send must not clear before the host accepts');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.ok(panel.includes("type: 'send-refused'"), 'the host answers an unaccepted send');
		assert.ok(panel.includes('refuseIfModelMissing'), 'a model turn is refused before it starts when no provider can run');
		assert.ok(panel.includes('modelReady:'), 'the chat snapshot says whether the current model can run');
		assert.ok(js.includes('data-setup="provider"'), 'the empty chat offers Add provider');
		assert.ok(js.includes("post({ type: 'configureModel' })"), 'that button opens the provider setup');
		assert.ok(panel.includes('pendingPrompt'), 'the in-flight prompt is published to a resync');
		assert.ok(panel.includes('live: turn.index === liveIndex'), 'only the host-marked live turn is re-armed');
	});

	test('the composer holds picks as pills and sends them beside the prompt', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		// The input is the composer bundle's mount: the picks live inside the prompt, not in a row.
		assert.match(panel, /id="composer-images"[\s\S]{0,400}id="input" class="composer-input"/);
		assert.ok(!panel.includes('composer-refs'), 'the chip row beside the input is gone');
		assert.ok(css.includes('.composer-input .cm-editor .cm-ref-pill'), 'a pill is styled in the editor');
		assert.ok(css.includes('caret-color: var(--vscode-editorCursor-foreground'), 'the caret follows the editor cursor colour');
		assert.ok(css.includes('display: inline-flex') && css.includes('height: 1.45em'), 'a pill is exactly one line tall');
		const composerSource = readFileSync(join(root, 'src', 'webview', 'composer.ts'), 'utf8');
		assert.ok(!composerSource.includes('drawSelection') && !composerSource.includes("verticalAlign: 'bottom'"), 'the native caret and the stylesheet own the line box');
		assert.match(js, /composerMount\.classList\.add\('composer-input'\)/);
		assert.ok(js.includes('window.__comonadComposer.create('), 'the guest mounts the editor instead of reading a textarea');
		// A pick is a pill, never a chip: the query leaves the box and the request goes beside the text.
		assert.ok(js.includes('function insertComposerReference(') && js.includes('const MAX_COMPOSER_REFS = 20'));
		assert.ok(
			js.includes("addNotice('Only ' + MAX_COMPOSER_REFS + ' references can be added to one message.');"),
			'a message carries at most 20 picks',
		);
		assert.ok(js.includes('composer.insertReference(entry.reference, entry.notation);'), 'a pick becomes a pill at the caret');
		assert.ok(js.includes('composer.replaceQuery(item.notation + suffix);'), 'a command is completed as text');
		assert.ok(!js.includes('composerRefs') && !js.includes('ref-token'), 'nothing paints a chip row or a token into the prompt');
		// Send: the document is the prompt and the spans are where its pills sit.
		const submit = js.slice(js.indexOf('async function submit()'), js.indexOf('function runGeneration'));
		assert.match(submit, /const text = composer\.getText\(\);/);
		assert.match(submit, /const spans = composer\.getSpans\(\);/);
		assert.match(submit, /const references = composer\.getReferences\(\);/);
		assert.match(submit, /!composerImages\.length && !composerPastes\.length && !references\.length/, 'a message may be references only');
		assert.match(submit, /pendingSend = \{ text, spans, sentImages, sentPastes \};/, 'the pending send remembers the pills it sent');
		assert.match(submit, /type: 'send', text, references, referenceSpans: spans, attachments/);
		const accept = js.slice(js.indexOf('function acceptPendingSend('), js.indexOf('function refusePendingSend('));
		assert.match(accept, /composer\.getText\(\) === pendingSend\.text/, 'a prompt edited while the host accepted it is not cleared');
		assert.match(accept, /composer\.clear\(\)/);
		const refuse = js.slice(js.indexOf('function refusePendingSend('), js.indexOf('async function submit()'));
		assert.match(refuse, /composer\.setDocument\(text, spans\);/, 'a refusal hands the text and its pills back');
		// Edit: the stored spans put every pick back where the composer wrote it, and the host validates
		// the document it gets.
		assert.ok(js.includes('referencesOfAttachments(turn.promptAttachments)'), 'an edited prompt rebuilds its chips');
		assert.ok(js.includes('const spans = promptSpansOf(turn);'), 'and its pills from the stored spans');
		assert.ok(js.includes('const references = legacy ? undefined : editComposer.getReferences();'), 'a list the editor cannot rebuild is left to the host');
		assert.match(js, /type: 'editPrompt', turn: turn\.index, text, restoreFiles, references, referenceSpans/);
		assert.ok(panel.includes('const references = asReferenceRequests(message.references);'), 'the host validates the picks it was sent');
		assert.ok(
			panel.includes('message.references === undefined ? undefined : asReferenceRequests(message.references)'),
			'an edit that cannot rebuild its picks keeps the stored set instead of clearing it',
		);
		assert.ok(panel.includes("asReferenceSpans(trimmed.spans, trimmed.text, references, 'ingest')"), 'the host re-checks every pill against the trimmed prompt');
		assert.ok(
			panel.includes('all[all.length - 1]!.references = pendingPrompt!.references'),
			'a resync draws the picks of a prompt whose attachments are still resolving',
		);
		assert.ok(
			panel.includes('This generation type does not use references'),
			'a generation trigger drops picks with a notice instead of resolving them',
		);
		assert.match(
			js,
			/case 'attachments':[\s\S]{0,600}?imageThumbs\(live\.turn\.promptAttachments\)/,
			'a live image pick rebuilds its thumbnail strip when the attachments arrive',
		);
		assert.ok(
			js.includes("!composer.isEmpty() && composer.getText() !== String(message.text || '')"),
			'a refusal draft never overwrites newer typing',
		);
		assert.ok(
			panel.includes('const kept = spans ? new Set(spans.map((span) => referenceKey(span.request)))'),
			'an edit redraw hides the parts whose pill was removed',
		);
		const composerSrc = readFileSync(join(root, 'src', 'webview', 'composer.ts'), 'utf8');
		assert.ok(composerSrc.includes('pendingOps') && composerSrc.includes('defer('), 'an IME commit defers a programmatic replacement');
		// Cmd+L queues a descriptor for the composer, not a token.
		assert.match(panel, /const reference: ReferenceRequest = \{ kind: 'file', path, range: \{ start, end: Math\.max\(start, end\) \} \}/);
		assert.ok(panel.includes('pendingReferences.push({ reference, notation })'), 'a pick queued before the composer loads keeps its request');
		assert.match(panel, /post\(\{ type: 'addReference', reference, notation \}/);
	});

	test('a composer pill opens its pick when clicked', () => {
		const root = join(__dirname, '..', '..');
		const composerSource = readFileSync(join(root, 'src', 'webview', 'composer.ts'), 'utf8');
		// The pill carries its pick as data, mapped exactly as `promptPillHtml` maps a transcript pill.
		assert.ok(composerSource.includes("node.setAttribute('data-ref-kind', request.kind)"), 'every pill names its kind');
		assert.ok(
			composerSource.includes("request.kind === 'file' || request.kind === 'symbol' || request.kind === 'skill'"),
			'only a pick with a target is clickable',
		);
		assert.ok(
			composerSource.includes("node.setAttribute('data-ref-path', request.path)"),
			'a file, symbol or skill pill carries its path; a folder pill does not',
		);
		assert.ok(
			composerSource.includes("node.setAttribute('data-ref-start', String(request.range.start))") &&
				composerSource.includes("node.setAttribute('data-ref-end', String(request.range.end))"),
			'a file pill carries its line range',
		);
		assert.ok(composerSource.includes("node.addEventListener('mousedown'"), 'the click still leaves the caret after the pill');
		assert.ok(!composerSource.includes("node.addEventListener('click'"), 'the widget handles no click itself: the event bubbles to the chat');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(js.includes("event.target.closest('.cm-ref-pill[data-ref-path]')"), 'the delegation finds the clicked pill');
		assert.ok(js.includes('openReference(pill)'), 'and opens it through the channel the transcript already uses');
		assert.ok(
			js.includes("composerMount.addEventListener('click', composerPillClick)") &&
				js.includes("area.addEventListener('click', composerPillClick)"),
			'both composers delegate: the main input and the edit box',
		);
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(
			css,
			/\.composer-input \.cm-editor \.cm-ref-pill\[data-ref-path\] \{\s*cursor: pointer;/,
			'a clickable composer pill shows a pointer',
		);
		assert.ok(css.includes('.composer-input .cm-editor .cm-ref-pill[data-ref-path]:hover'), 'and brightens on hover');
		assert.match(css, /\.ref-inline\[data-ref-path\] \{\s*cursor: pointer;/, 'a transcript pill shows the same pointer');
		assert.ok(css.includes('.ref-inline[data-ref-path]:hover'), 'and the same hover');
	});

	test('a transcript reference pill sits centred on the prompt text', () => {
		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.css'), 'utf8');
		assert.match(
			css,
			/\.ref-inline,\s*\.ref-inline\.in-composer\s*\{[^}]*vertical-align:\s*middle/,
			'a clipped inline-block would otherwise be pinned to the text line by its bottom edge',
		);
		assert.match(
			css,
			/\.ref-inline,\s*\.ref-inline\.in-composer\s*\{[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/,
			'a long notation still clips with an ellipsis',
		);
	});

	test('a long paste becomes a chip instead of composer text', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(js.includes('const PASTE_CHIP_CHARS = 20_000'), 'the chip threshold is explicit');
		// The guest and the kernel bound one paste and the number of pastes to the same numbers.
		const pasteLimit = /const MAX_PASTE_CHARS = ([\d_]+)/.exec(js);
		assert.strictEqual(Number(pasteLimit?.[1].replace(/_/g, '')), MAX_PASTED_TEXT_CHARS);
		const pasteCount = /const MAX_COMPOSER_PASTES = (\d+)/.exec(js);
		assert.strictEqual(Number(pasteCount?.[1]), MAX_PASTED_TEXTS);
		assert.ok(js.includes('function addPastedText'), 'a block is kept beside the prompt');
		// The editor asks the guest before inserting a paste: a long one becomes a chip there, and only
		// what the guest declines is written into the document.
		assert.ok(js.includes('onPasteText(text') && js.includes('return interceptPastedText(text'), 'the paste arrives through the host callback');
		const composerSrc = readFileSync(join(root, 'src', 'webview', 'composer.ts'), 'utf8');
		assert.ok(composerSrc.includes("getData('text/plain')") && !composerSrc.includes("getData('text/html')"), 'the editor reads plain text only');
		assert.ok(js.includes("kind: 'text'"), 'the block is sent as a text attachment');
		assert.ok(js.includes('composerPastes.length = 0'), 'sending clears the pending blocks');
		assert.ok(!js.includes('INPUT_MAX_HEIGHT') && !js.includes('composerCapped'), 'the editor caps its own height');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.ok(panel.includes('data-placeholder=') && !panel.includes('<textarea'), 'the editor runs no spellchecker over a long prompt');
		assert.ok(panel.includes('id="composer-pastes"'), 'the chip row exists above the input');
		assert.ok(panel.includes('asPastedTextAttachment'), 'the host validates a pasted block');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.composer-paste'), 'the chip is styled');
	});

	test('a new step does not drag a scrolled reader', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(js, /toolCards\.set\(message\.id, step\);\s*tick\(\);\s*(?:\/\/[^\n]*\s*)*scroll\(\);/);
		assert.match(js, /messagesEl\.appendChild\(root\);\s*\}\s*(?:\/\/[^\n]*\s*)*scroll\(\);/);
		// The deliberate jumps stay: a turn the user just sent, and the Latest control they press.
		assert.match(js, /renderFoot\(turn\);\s*(?:\/\/[^\n]*\s*)*tick\(\);\s*refreshActions\(\);\s*scroll\(true\);/);
		assert.match(js, /jumpButton\.addEventListener\('click', \(\) => \{\s*pinned = true;\s*scroll\(true\);/);
	});

	test('opening a tool card does not steal the reader’s scroll position', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		// A programmatic follow must be recognised as ours; otherwise its own scroll event is read as
		// the reader leaving the end and the transcript unpins every frame while it streams.
		assert.match(js, /let requestedTop = -1;/);
		assert.match(js, /requestedTop = Math\.max\(0, messagesEl\.scrollHeight - messagesEl\.clientHeight\)/);
		assert.match(js, /Math\.abs\(top - requestedTop\) <= 1/);
		assert.ok(!js.includes('const grew = height > lastHeight'), 'the stale height/top heuristic is gone');
		// A click on a message is not a leave-the-end gesture; only the scrollbar gutter unpins.
		assert.match(js, /event\.clientX >= rect\.left \+ messagesEl\.clientWidth/);
		assert.ok(!js.includes("messagesEl.addEventListener('pointerdown', () => {\n\t\tpinned = false;"), 'a plain click no longer drops follow');
		assert.match(js, /function noteUserScroll\(\) \{\s*requestedTop = -1;/);
		assert.match(js, /if \(event\.key === 'End'\) \{\s*(?:\/\/[^\n]*\s*)*pinned = true;\s*scroll\(true\);/);
		// The card toggle is a reader action, not a new bottom to follow; it also remembers its state
		// across a full transcript redraw, where the step object is rebuilt.
		assert.match(js, /const openToolCards = new Map\(\)/);
		assert.match(
			js,
			/details\.addEventListener\('toggle', \(\) => \{\s*step\._open = details\.open;\s*if \(step\.id\) \{\s*openToolCards\.set\(step\.id, details\.open\);/,
		);
		assert.match(js, /pinned = false;\s*paintJump\(\);\s*if \(details\.open\) \{\s*showImages\(\);/);
		// A tool result updates its own card instead of replacing the node the reader has open.
		assert.ok(js.includes('function updateToolCard(step'));
		assert.match(js, /if \(!updateToolCard\(step\)\) \{\s*card\.replaceWith\(toolCard\(step\)\);/);
		// The redraw path has to preserve a reader’s position rather than force the newest output.
		assert.match(js, /const followEnd = pinned \|\| sessionId !== previousSession/);
		assert.match(js, /if \(followEnd\) \{\s*pinned = true;\s*scroll\(true\);/);
		// Nested output boxes hand a wheel at their edge back to the transcript.
		assert.ok(js.includes('function relayWheelAtBoundary'));
		assert.ok(js.includes("body.querySelectorAll('.tool-command, .tool-args, .tool-out')"));
		assert.match(js, /event\?\.deltaMode === 1/);
		assert.match(js, /messagesEl\.scrollTop \+= wheelPixels\(event\)/);
		assert.match(js, /pinned = distanceToEnd\(\) < 8/);
		assert.ok(js.includes("root.querySelectorAll('.codeblock pre')"), 'streaming fences relay the wheel too');
		// An unpinned reader keeps their place when the live markdown is replaced.
		assert.match(js, /const atEnd = distanceToEnd\(\) < 8;\s*const keepTop = messagesEl\.scrollTop;/);
		assert.match(js, /if \(!pinned\) \{\s*if \(atEnd\) \{\s*pinned = true;\s*\} else \{\s*messagesEl\.scrollTop = keepTop;/);
		assert.match(js, /think\.textContent = live\.think;\s*think\.scrollTop = thinkTop;/);
	});

	test('a tool read keeps its picture behind a chip until asked for', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(js.includes('function imageReveal'), 'the folded card builds a chip, not the picture');
		assert.ok(js.includes('imageReveal(step, details)'), 'tool cards use the chip');
		assert.ok(js.includes("details.addEventListener('toggle'"), 'opening the card is what builds the picture');
		assert.ok(js.includes('body.insertBefore(thumbs, body.firstChild)'), 'the picture lives in the body, not the summary');
		assert.ok(js.includes('imageThumbs(turn.promptAttachments)'), 'a prompt’s own pictures still preview');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.image-reveal'), 'the chip is styled');
		assert.ok(css.includes('.tool-details[open] .image-reveal'), 'the chip gives way to the picture');
	});

	test('the chat carries the summary card, original details and pagination seams', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of ['summary-card', 'summary-originals', 'summaryTitle', 'loadOlder', 'rebuildSummary', 'prependTurns', 'coveredTurns']) {
			assert.ok(js.includes(needle), needle);
		}
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.summary-card') && css.includes('.summary-originals') && css.includes('.load-older'));
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		for (const needle of ["case 'loadOlder'", "case 'rebuildSummary'", 'summaryMeta', 'modelContextVersion']) {
			assert.ok(panel.includes(needle), needle);
		}
	});

	test('a fold is a card inside the turn, live and replayed', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		for (const needle of [
			'function compactionCard',
			"case 'compaction'",
			'function appendCompaction',
			'compaction-card',
			'compaction-stats',
			'compaction-summary',
			'Conversation summarized',
			"kind: 'note'",
			'md(String(note.summary',
			'flushOpen();',
		]) {
			assert.ok(js.includes(needle), needle);
		}
		assert.match(js, /case 'compaction':[\s\S]{0,300}appendCompaction\(message\)/);
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.compaction-card') && css.includes('.compaction-stats') && css.includes('.compaction-summary'));
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		for (const needle of [
			"step.kind === 'note' && step.note",
			'turnsOf(pending ? [...session.transcript, pending] : session.transcript, 0, session.notes ?? [])',
			'turnsOf(session?.transcript ?? [], 0, session?.notes ?? [])',
			"detail?.kind === 'compaction'",
			"type: 'compaction'",
		]) {
			assert.ok(panel.includes(needle), needle);
		}
	});

	test('a replayed transcript does not run the live rise animation', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(js.includes("classList.add('no-anim')"), 'renderTurns settles the messages it replays');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(css, /\.msg\.no-anim\s*\{\s*animation:\s*none;/, 'the class cancels the animation');
	});
});

suite('PDF documents', () => {
	const scopeOf = (kernel: Awaited<ReturnType<typeof createTestKernel>>) => ({
		workingDirectory: kernel.host.workspace(),
		sandboxMode: 'no-sandbox' as const,
		denyReadPaths: [] as string[],
	});

	test('a registered PDF resolver turns a pick into page-marked text', async () => {
		const kernel = await createTestKernel();
		try {
			const off = kernel.ctx.references.register(pdfResolver);
			writeFileSync(join(kernel.host.workspace(), 'doc.pdf'), pdfOf(['Hello one', 'Hello two']));
			const request: ReferenceRequest = { kind: 'file', path: 'doc.pdf' };
			const result = await kernel.ctx.references.resolveAll([request], scopeOf(kernel), new AbortController().signal);
			const document = result.attachments.find((part) => part.kind === 'document');
			assert.ok(document?.kind === 'document');
			assert.strictEqual(document.pageCount, 2);
			assert.deepStrictEqual(document.pages, { start: 1, end: 2, unit: 'page' }, 'the pages actually included');
			assert.deepStrictEqual(document.source?.request, request, 'the pick is kept beside the read');
			assert.strictEqual(document.source?.path, 'doc.pdf', 'a stored document keeps its workspace path');
			assert.ok(document.text?.includes('[page 1]') && document.text.includes('Hello one') && document.text.includes('Hello two'));
			off();
		} finally {
			await kernel.dispose();
		}
	});

	test('a page range keeps the ask and reports the pages actually read', async () => {
		const kernel = await createTestKernel();
		try {
			const off = kernel.ctx.references.register(pdfResolver);
			writeFileSync(join(kernel.host.workspace(), 'doc.pdf'), pdfOf(['Hello one', 'Hello two']));
			const asked: ReferenceRequest = { kind: 'file', path: 'doc.pdf', range: { start: 2, end: 2 } };
			const result = await kernel.ctx.references.resolveAll([asked], scopeOf(kernel), new AbortController().signal);
			const document = result.attachments.find((part) => part.kind === 'document');
			assert.ok(document?.kind === 'document');
			assert.deepStrictEqual(document.pages, { start: 2, end: 2, unit: 'page' }, 'the pages actually included');
			assert.deepStrictEqual(document.source?.range, { start: 2, end: 2, unit: 'page' });
			assert.deepStrictEqual(document.source?.request, asked, 'the request keeps the pages the user asked for');
			assert.ok(document.text?.includes('Hello two') && !document.text.includes('Hello one'));

			// A range past the end is the resolver's to clamp: `pages` is the truth, the ask is history.
			const beyond: ReferenceRequest = { kind: 'file', path: 'doc.pdf', range: { start: 1, end: 25 } };
			const clamped = await kernel.ctx.references.resolveAll([beyond], scopeOf(kernel), new AbortController().signal);
			const two = clamped.attachments.find((part) => part.kind === 'document');
			assert.ok(two?.kind === 'document');
			assert.deepStrictEqual(two.pages, { start: 1, end: 2, unit: 'page' }, 'a two-page PDF cannot give 25 pages');
			assert.deepStrictEqual(two.source?.request?.range, { start: 1, end: 25 }, 'and the ask is still 1-25');
			off();
		} finally {
			await kernel.dispose();
		}
	});

	test('a PDF attached as bytes is completed by the same resolver', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.references.register(pdfResolver);
			const stored = await kernel.ctx.attachments.putDocument(pdfOf(['Composer page']), 'doc.pdf');
			const part = await kernel.ctx.references.completeDocument({ ...stored, origin: 'user' }, new AbortController().signal);
			assert.ok(part.text?.includes('Composer page'));
			assert.strictEqual(part.pageCount, 1);
		} finally {
			await kernel.dispose();
		}
	});

	test('read_file reads PDF pages as text through the same resolver', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.references.register(pdfResolver);
			await kernel.ctx.plugin(fsTools);
			writeFileSync(join(kernel.host.workspace(), 'doc.pdf'), pdfOf(['Hello one', 'Hello two']));
			const tool = kernel.ctx.tools.get('read_file')!;
			const text = await tool.execute({ path: 'doc.pdf', pages: '2' }, directToolContext(kernel));
			assert.ok(typeof text === 'string');
			assert.ok(text.includes('Hello two') && !text.includes('Hello one'));
			assert.match(text, /pages 2-2 of 2/);
		} finally {
			await kernel.dispose();
		}
	});

	test('the PDF plugin ships as an installable row', () => {
		const root = join(__dirname, '..', '..');
		const manifest = JSON.parse(readFileSync(join(root, 'packages', 'comonad-plugin-pdf', 'package.json'), 'utf8')) as {
			comonad?: { plugin?: boolean };
		};
		assert.strictEqual(manifest.comonad?.plugin, true);
		assert.ok(existsSync(join(root, 'packages', 'comonad-plugin-pdf', 'dist', 'index.js')));
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(js.includes('isPdfFile') && js.includes('composer-doc'));
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.ok(panel.includes('putDocument') && panel.includes('application\\/pdf'));
	});
});

suite('Skill mention pills', () => {

	test('a skill pill in a prompt body is clickable and its notation is its text', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const render = promptRenderer(js);
		const text = 'use $demo now';
		const request: ReferenceLike = { kind: 'skill', path: 'demo' };
		const html = render(text, [{ start: 4, end: 9, request }]);
		assert.ok(html.includes('data-ref-path="demo"') && html.includes('data-ref-kind="skill"'), 'the pill carries its click target');
		assert.ok(html.includes('data-ref-key="skill|demo||"'), 'and the pick it stands for');
		assert.ok(html.includes('>$demo</span>'), 'the notation is the pill text');
		assert.ok(!render(text).includes('ref-inline'), 'a mention with no pick is prose');
	});

	test('a skill pick travels as a pill through the webview and the host', () => {
		const root = join(__dirname, '..', '..');
		const js = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const dollar = '\x24';
		// The picker row carries the pick beside the notation, and accepting it is a pill, not text.
		assert.ok(js.includes("reference: { kind: 'skill', path: insert }"), 'a skill row carries its pick');
		const accept = js.slice(js.indexOf('function acceptMention('), js.indexOf('function mentionKey('));
		assert.ok(accept.includes('composer.insertReference(item.reference, item.notation'), 'a skill pick becomes a pill like an @ pick');
		assert.ok(!accept.includes("item.kind === 'command' || item.kind === 'skill'"), 'a skill is not text-completed like a command');
		// The three mirrors know the kind: notation, glyph and validity.
		assert.ok(js.includes("return '" + dollar + "' + reference.path;"), 'the notation is the sigil plus the bare ref');
		assert.ok(js.includes("reference.kind === 'skill' ? ''"), 'a skill chip needs no glyph');
		assert.ok(js.includes("reference.kind !== 'skill'"), 'the validity gate opens for skill');
		// A skill pill is clickable: the pill carries the ref and the kind, and the click reports both.
		assert.ok(js.includes('data-ref-kind="skill"') && js.includes('kind: element.dataset.refKind,'), 'the click names the kind');
		// The picker row keeps its whole label: only the detail compresses.
		assert.ok(!css.includes('max-width: 48%'), 'the label is no longer half-width');
		assert.ok(/\.mention-label \{[^}]*flex: 0 0 auto/.test(css) && /\.mention-detail \{[^}]*min-width: 0/.test(css), 'the label never shrinks; the detail may');
		assert.ok(js.includes("row.title = item.label + '\\n' + (item.description || '');"), 'the tooltip shows the full row');
		// The host opens a skill pill through the catalog, without a workspace guard.
		assert.ok(panel.includes("if (message.kind === 'skill') {"), 'the host knows the skill branch');
		assert.ok(panel.includes("ctx.catalog.find(String(message.path ?? ''))"), 'the ref resolves through the catalog');
		assert.ok(panel.includes('vscode.window.showTextDocument(vscode.Uri.file(skill.path))'), 'and opens the SKILL.md wherever it lives');
		// The expansion shifts the spans onto its tail instead of clearing them.
		assert.ok(panel.includes('const shift = turnText.length - input.length;'), 'the spans move by the suffix shift');
		assert.ok(panel.includes('spans.map((span) => ({ ...span, start: span.start + shift, end: span.end + shift }))'), 'and keep their pills');
		assert.ok(!panel.includes('turnText === input ? spans : []'), 'the old clearing rule is gone');
	});
});
