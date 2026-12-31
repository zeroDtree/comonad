// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

suite('Cancellation', () => {

	test('the webview turns Stop into a stopping state and withdraws approvals and questions', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(guest, /function requestStop/);
		assert.match(guest, /Stopping…/);
		assert.match(guest, /A turn is still running in this chat/);
		assert.match(guest, /case 'approval-withdraw'/);
		assert.match(guest, /function withdrawApprovals/);
		assert.match(guest, /function question\(/);
		assert.match(guest, /function settleQuestion/);
		assert.match(guest, /function withdrawQuestions/);
		assert.match(guest, /case 'question'/);
		assert.match(guest, /case 'question-withdraw'/);
		assert.match(guest, /type: 'answer'/);
		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.css'), 'utf8');
		assert.match(css, /#stop:disabled/);
		assert.match(css, /\.question-card/);
		assert.match(css, /\.q-option/);
		assert.match(css, /\.q-input/);
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /question\/request/);
		assert.match(panel, /case 'answer':/);
		assert.match(panel, /postPendingQuestions/);
	});

	test('the question card accepts a typed answer beside its options', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(guest, /q-manual/);
		assert.match(guest, /function submitQuestion/);
		assert.match(guest, /type: 'answer', id: card\.dataset\.id, answers, \.\.\.\(manual \? \{ manual \} : \{\}\)/);
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(css, /\.q-manual/);
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /sanitizeQuestionAnswers\(message\.answers, pending\.options, pending\.multi, message\.manual\)/);
	});

	test('a state snapshot cannot outlive the turn it describes', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /const state = \(session = ctx\.sessions\.active\(\)\): Record<string, unknown> => \{/);
		const start = panel.indexOf('const state = ');
		const end = panel.indexOf('/** run_shell_readonly', start);
		assert.ok(start >= 0 && end > start, 'state() sits before the shell helpers');
		const body = panel.slice(start, end);
		assert.ok(!/\bawait\b/.test(body), 'the snapshot has no suspension point');
		assert.ok(!body.includes('availableModels'), 'the model list is not part of the snapshot');
		const refresh = panel.slice(panel.indexOf('const refreshState ='), panel.indexOf('// Pending checkpoint changes'));
		assert.match(refresh, /post\(state\(session\)\)/, 'the snapshot is posted, not awaited');
		assert.ok(!panel.includes('await state()'), 'no sender waits before posting a snapshot');
	});

	test('a finished model step repaints the context card without rebuilding the snapshot', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(!guest.includes('function renderStatus'), 'the footer status line is gone');
		assert.ok(!guest.includes("$('status')"), 'nothing writes a status element');
		const notice = guest.slice(guest.indexOf('function renderChatNotice'), guest.indexOf('function renderContextRing'));
		assert.match(notice, /state\.suspended && !state\.running && state\.pause/);
		assert.match(notice, /renderPausedTurn\(node, state\.sessionId, state\.pause\)/);
		assert.match(notice, /type: 'resume', sessionId, pauseId: pause\.pauseId/);
		assert.match(notice, /modelIssue\(\)/);
		assert.match(guest, /function modelIssue\(\)[\s\S]*?state\.localHost/);
		assert.match(notice, /chat-notice/);
		const render = guest.indexOf('function renderState()');
		const renderBody = guest.slice(render, guest.indexOf('/** The pending or reviewed changes'));
		assert.match(renderBody, /renderChatNotice\(\)/);
		assert.match(renderBody, /renderContextRing\(\)/);
		const handler = guest.slice(guest.indexOf("case 'status':"), guest.indexOf("case 'models':"));
		assert.match(handler, /message\.sessionId === state\.sessionId/);
		assert.match(handler, /state\.card = message\.card/);
		assert.match(handler, /renderContextRing\(\)/);
		assert.ok(!handler.includes('state.detail'), 'a status message no longer paints a separate line');
		assert.ok(!handler.includes('renderState()'), 'a status message never rebuilds the snapshot');

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const listener = panel.slice(panel.indexOf("ctx.on('agent/usage'"), panel.indexOf("ctx.on('agent/subagent-start'"));
		assert.match(listener, /type: 'status'/);
		assert.match(listener, /sessionId: ref\.sessionId/);
		assert.match(listener, /card: contextCardOf\(/, 'the status message carries the context card');
		assert.match(listener, /estimates\.delete\(ref\.sessionId\)/, 'a measurement retires the estimate');
		assert.ok(!listener.includes('refreshState'), 'the update is not a full refresh');
		assert.ok(!listener.includes('sessions.active'), 'the update does not read the chat back from disk');
		const estimateListener = panel.slice(panel.indexOf("ctx.on('agent/estimate'"), panel.indexOf("ctx.on('agent/usage'"));
		assert.match(estimateListener, /type: 'status'/);
		assert.match(estimateListener, /sessionId: ref\.sessionId/);
		assert.match(estimateListener, /estimated\.context/);
		assert.match(estimateListener, /card: contextCardOf\(/);
		assert.ok(!estimateListener.includes('refreshState'), 'the estimate is a status update, not a snapshot');
		assert.ok(!estimateListener.includes('sessions.active'), 'the estimate does not read the chat back from disk');
		const snapshot = panel.slice(panel.indexOf('const state = '), panel.indexOf('suspended: Boolean'));
		assert.match(snapshot, /card: cardOf\(session, priced, windowTokens\)/, 'the context card shares the snapshot window');
		assert.ok(!snapshot.includes('detail: sessionDetail'), 'the snapshot has no separate status line');
	});

	test('the context ring opens a card built from the chat snapshot', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const ring = panel.indexOf('id="context-ring"');
		assert.ok(ring > panel.indexOf('<div id="sendbar">'), 'the ring lives in the send bar');
		assert.ok(ring < panel.indexOf('data-control="generate"'), 'the ring sits before Generate');
		assert.match(panel, /id="context-card" class="context-card" role="dialog" aria-labelledby="context-card-title" hidden/);
		assert.match(guest, /function renderContextRing\(\)/);
		assert.match(guest, /function renderContextCard\(\)/);
		assert.match(guest, /function openContextCard\(\)/);
		assert.match(guest, /function closeContextCard\(focusRing/);
		const card = guest.slice(guest.indexOf('function renderContextCard'), guest.indexOf('function openContextCard'));
		assert.ok(!card.includes('innerHTML'), 'the card is built with DOM APIs only');
		assert.match(card, /replaceChildren\(/, 'the card replaces its contents rather than assigning HTML');
		const keydown = guest.slice(guest.indexOf("document.addEventListener('keydown'"), guest.indexOf("document.addEventListener('keydown'") + 4_000);
		assert.ok(keydown.indexOf('contextCardOpen') < keydown.indexOf('closeToolMenus'), 'Escape closes the card before the menus and Stop');
		const mousedown = guest.slice(guest.indexOf("document.addEventListener('mousedown'"), guest.indexOf("window.addEventListener('blur'"));
		assert.match(mousedown, /#context-ring/);
		assert.match(mousedown, /#context-card/);
		assert.match(css, /#controls \.context-ring/);
		assert.match(css, /\.context-card \{/);
		assert.match(css, /prefers-reduced-motion[\s\S]*?\.context-ring-value/);
	});

	test('the composer has no status line but keeps actionable notices', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.ok(!panel.includes('id="status"'), 'the old status line is gone');
		assert.match(panel, /id="chat-notice"/, 'actionable notices keep a home');
		assert.ok(!guest.includes('function renderStatus'), 'the guest no longer paints a status line');
	});

	test('the model list is fetched off the state path and posted on its own', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /const refreshModels = \(reuseLocal = false\): void => \{/);
		assert.match(panel, /modelsInFlight\?\.abort\(\)/, 'superseded menus release their wait');
		assert.match(panel, /if \(signal\.aborted \|\| disposed\)/, 'late responses cannot overwrite a newer menu');
		assert.match(panel, /type: 'models', models: lastModels/);
		const refresh = panel.slice(panel.indexOf('const refresh = '), panel.indexOf('const resyncClient'));
		assert.match(refresh, /refreshModels\(\)/, 'a refresh also refreshes the list');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(guest, /case 'models':/);
		assert.match(guest, /modelState\.models = Array\.isArray\(message\.models\)/);
		assert.match(guest, /function planModelChoices\(\) \{\s*return modelState\.models;/);
		assert.ok(!/modelState\.models\s*=\s*state\.models/.test(guest), 'a state message cannot clear a newer list');
	});

	test('folding a prompt keeps the reader in place', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const start = guest.indexOf('function togglePrompt');
		const toggle = guest.slice(start, guest.indexOf('/** The status word', start));
		assert.match(toggle, /closest\('\.msg-actions'\)/, 'the action row is the anchor');
		assert.match(toggle, /getBoundingClientRect\(\)\.top/, 'the anchor is measured before and after the fold');
		assert.match(toggle, /scrollTop \+= delta/, 'the offset is compensated');
		assert.match(toggle, /if \(pinned\)/, 'a reader at the end is handled separately');
		assert.match(toggle, /scroll\(true\)/, 'and stays at the end');
	});

	test('the chat model menu only offers models that can run', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const settings = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(panel, /usableOnly: true/, 'the chat asks for the usable half');
		assert.match(panel, /lastSetup = \[\]/, 'and sends no per-vendor setup rows');
		assert.doesNotMatch(settings, /usableOnly/, 'Settings keeps the full list for repairing keys');
		assert.match(guest, /⚙ Configure a provider…/, 'the menu keeps one setup entry');
	});

	test('a chat panel resyncs from the session when it is shown again', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const opened = panel.slice(panel.indexOf('const openPanel ='), panel.indexOf('// The chat view lives'));
		assert.match(opened, /onDidChangeViewState/);
		assert.match(opened, /created\.visible === shown/, 'an active change in a visible tab does not replay');
		assert.match(opened, /resyncClient\(created\.webview\)/);
		const view = panel.slice(panel.indexOf('onDidChangeVisibility'), panel.indexOf('attach(webviewView.webview)'));
		assert.match(view, /resyncClient\(webviewView\.webview\)/, 'one resync path for view and panel');
	});

	test('a stop the host could not perform clears the guest turn instead of wedging it', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const ack = guest.slice(guest.indexOf("case 'stop-ack':"), guest.indexOf("case 'turn-end':"));
		assert.match(ack, /message\.running/);
		assert.match(ack, /runningSession = null/);
		assert.match(ack, /setRunning\(false\)/);
		assert.match(ack, /requestResync\(true\)/);
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /type: 'stop-ack', ok, running: sessionRunning\(active\?\.id\)/);
		assert.match(panel, /run\.stopped = true/, 'a second Stop cannot un-stop a stopped turn');
	});

	test('a waiting question survives a closed panel and notifies once', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /if \(request\.signal\.aborted\) \{\s*return \[\];/);
		assert.ok(!/!clients\.size \|\| request\.signal\.aborted/.test(panel), 'a closed panel does not answer');
		assert.match(panel, /if \(!clients\.size\) \{\s*notifyQuestion\(pending\);/);
		assert.match(panel, /notifyQuestion\(question\)/, 'detach notifies instead of resolving');
		assert.ok(!/question\.resolve\(\[\]\)/.test(panel), 'a pending question is not discarded');
		assert.ok(!/questions\.clear\(\)/.test(panel), 'the pending map survives a detach');
		assert.match(panel, /approval\.resolve\('deny'\)/, 'approvals still fail closed');
		assert.match(panel, /pending\.notified/);
		assert.match(panel, /questionNotification/);
		assert.match(panel, /showInformationMessage\([\s\S]*?'Open Chat'/);
		assert.match(panel, /sessions\.setActive\(pending\.sessionId\)/);
		assert.match(panel, /executeCommand\('comonad\.openChat'\)/);
	});

	test('the source keeps running state per chat instead of panel-global', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /const runs = new Map<string, PanelRun>\(\)/);
		assert.match(panel, /const sessionRunning = \(sessionId: string \| undefined\)/);
		assert.match(panel, /runs\.has\(sessionId\) \|\| ctx\.agent\.isRunning\(sessionId\)/);
		assert.doesNotMatch(panel, /let running = false/);
		assert.doesNotMatch(panel, /runningSessionId = session\.id/);

		const send = panel.slice(panel.indexOf('const send = async'), panel.indexOf('const generate = async'));
		assert.match(send, /if \(active && sessionRunning\(active\.id\)\)/, 'send checks only the active chat');
		assert.match(send, /runs\.set\(session\.id, run\)/, 'send registers its own run');
		const stop = panel.slice(panel.indexOf("case 'stop':"), panel.indexOf("case 'stopTasks':"));
		assert.match(stop, /const target =[\s\S]*?message\.sessionId/, 'Stop follows the card that sent it');
		assert.match(stop, /const run = target \? runs\.get\(target\)/, 'Stop aborts the matching run');
		assert.doesNotMatch(stop, /runningSessionId/, 'Stop has no panel-global target');
		assert.match(panel, /running: activeRunning/, 'state projects the active session');
		assert.match(panel, /running: session !== undefined && sessionRunning\(session\.id\)/, 'publishTurns projects its own session');
	});

	test('a first turn names the chat it runs in before the panel draws it', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const start = panel.indexOf('const send = async');
		const end = panel.indexOf('const generate = async');
		assert.ok(start >= 0 && end > start, 'send() sits before generate()');
		const body = panel.slice(start, end);
		const ensure = body.indexOf('ensureActive(ctx.agent.policyFor())');
		const assign = body.indexOf('runs.set(session.id, run)');
		const draw = body.indexOf("type: 'turn-start'");
		assert.ok(ensure >= 0, 'send resolves the chat a first prompt runs in');
		assert.ok(assign > ensure && draw > assign, 'the drawn turn carries that chat id');
		assert.match(body, /sessionId: session\.id/, 'the turn runs in the chat it announced');
	});

	test('the webview re-links tool cards after a redraw and reuses a re-attached call', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(guest, /function mapToolCards\(turn/);
		const resume = guest.slice(guest.indexOf('function resumeLive('), guest.indexOf('subagent overlay'));
		assert.match(resume, /mapToolCards\(turn\)/, 'a resumed turn maps its cards');
		const end = guest.slice(guest.indexOf('function endTurn('), guest.indexOf('approvals */'));
		assert.match(end, /mapToolCards\(turn\)/, 'a settled redraw maps its cards');
		const start = guest.slice(guest.indexOf('function toolStart('), guest.indexOf('function toolResult('));
		assert.match(start, /step\.id === message\.id/);
		assert.match(start, /step\.result === undefined/);
		assert.match(start, /toolCards\.set\(message\.id, known\)/, 'a re-attached call keeps its card');
	});
});

suite('Idle chat panel', () => {
	test('a replay re-attaches only when the host says the chat is running', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const render = guest.slice(guest.indexOf('function renderTurns('), guest.indexOf('/** Registers a drawn turn'));
		assert.match(render, /function renderTurns\(list/);
		assert.match(render, /if \(runningHere && lastTurn && lastTurn\.live\) \{\s*resumeLive\(lastTurn\);/);
		assert.ok(!/\brunningSession\b/.test(render), 'the guest cannot re-arm a drawn turn from stale memory');
		const turns = guest.slice(guest.indexOf("case 'turns':"), guest.indexOf("case 'summary':"));
		assert.match(turns, /message\.running === true/);
		const state = guest.slice(guest.indexOf('function renderState()'), guest.indexOf('/** The pending or reviewed changes'));
		assert.match(state, /renderTurns\(turns, state && state\.sessionId, summaryInfo, pageInfo, false\)/);
		assert.match(state, /runningSession = state\.running \? state\.runningSessionId \|\| runningSession : null;/);
		const end = guest.slice(guest.indexOf("case 'turn-end':"), guest.indexOf("case 'addReference':"));
		assert.match(end, /!live\.turn\.sessionId/);

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const published = panel.slice(panel.indexOf('const publishTurns ='), panel.indexOf('/** A subagent'));
		assert.match(published, /running: session !== undefined && sessionRunning\(session\.id\)/);
		const history = panel.slice(panel.indexOf('const history = '), panel.indexOf('/** The turn that just finished'));
		assert.match(history, /sessionId: session\.id/);
	});

	test('a mid-turn summary cannot fold the live turn', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		// A live turn has no transcript boundary; inventing one let updateSummaryDetails treat it
		// as covered and hide it (with its approval/question cards) under "Show original messages".
		const begin = guest.slice(guest.indexOf('function beginTurn('), guest.indexOf('function paint('));
		assert.doesNotMatch(begin, /at: 0\b/, 'a live turn has no transcript boundary to be covered');

		const details = guest.slice(guest.indexOf('function updateSummaryDetails('), guest.indexOf('function renderLoadOlder('));
		assert.match(details, /if \(summary && Number\.isFinite\(turn\.at\) && turn\.at <= covers\)\s*\{/);

		// The boundary the host reports at turn-end is what lets a later summary fold a settled turn.
		const end = guest.slice(guest.indexOf('function endTurn('), guest.indexOf('approvals */'));
		assert.match(end, /if \(belongs && Number\.isFinite\(message\.at\)\) \{\s*turn\.at = message\.at;/);

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const settled = panel.slice(panel.indexOf('const settledTurn ='), panel.indexOf('/** The transcript each panel'));
		assert.match(settled, /at\?: number/);
		assert.match(settled, /at: last\.at/, 'turn-end carries the settled transcript boundary');
	});

	test('streaming events stay in the chat that owns the turn', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');

		// A new chat must not receive the tool output of a turn still running in another chat.
		const token = panel.slice(panel.indexOf("ctx.on('agent/token'"), panel.indexOf("ctx.on('agent/reasoning'"));
		assert.match(token, /queueStream\(ref\.sessionId, 'text', text\)/);
		const reasoning = panel.slice(panel.indexOf("ctx.on('agent/reasoning'"), panel.indexOf("// A new turn may rewrite"));
		assert.match(reasoning, /queueStream\(ref\.sessionId, 'reasoning', text\)/);
		assert.match(panel, /postForSession\(sessionId, \{ type: 'text', text: pending\.text \}\)/);
		assert.match(panel, /postForSession\(sessionId, \{ type: 'reasoning', text: pending\.reasoning \}\)/);
		const toolStart = panel.slice(panel.indexOf("ctx.on('agent/tool-start'"), panel.indexOf("ctx.on('agent/tool-result'"));
		assert.match(toolStart, /postForSession\(ref\.sessionId, \{[\s\S]*?type: 'tool-start'/);
		const toolResult = panel.slice(panel.indexOf("ctx.on('agent/tool-result'"), panel.indexOf("ctx.on('agent/attachments'"));
		assert.match(toolResult, /postForSession\(ref\.sessionId, \{[\s\S]*?type: 'tool-result'/);
		assert.match(toolResult, /ctx\.sessions\.isActive\(ref\.sessionId\)/);
		const attachments = panel.slice(panel.indexOf("ctx.on('agent/attachments'"), panel.indexOf("ctx.on('agent/notice'"));
		assert.match(attachments, /postForSession\(ref\.sessionId, \{[\s\S]*?type: 'attachments'/);
		const notice = panel.slice(panel.indexOf("ctx.on('agent/notice'"), panel.indexOf("ctx.on('agent/estimate'"));
		assert.match(notice, /postForSession\(ref\.sessionId, \{ type: 'notice'/);
		const subagent = panel.slice(panel.indexOf("ctx.on('agent/subagent-start'"), panel.indexOf('// A turn this surface'));
		assert.match(subagent, /postForSession\(ref\.sessionId, \{ type: 'subagent-start'/);
		assert.match(panel, /type: 'summary', sessionId: session\.id/);

		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		assert.match(guest, /function foreignSession\(message/);
		assert.match(guest, /message\.sessionId !== state\.sessionId/);
		const result = guest.slice(guest.indexOf('function toolResult('), guest.indexOf('function endTurn('));
		assert.match(result, /if \(foreignSession\(message\)\) \{\s*return;/);
		assert.ok(
			result.indexOf('foreignSession(message)') < result.indexOf('addNotice(message.output'),
			'a foreign tool result never becomes a notice in the new chat',
		);
		assert.match(guest, /case 'turn-start':[\s\S]*?if \(foreignSession\(message\)\)/);
		assert.match(guest, /case 'turn-end':[\s\S]*?if \(foreignSession\(message\)\) \{\s*return;/);
		assert.match(guest, /case 'turns':[\s\S]*?if \(foreignSession\(message\)\)/);
	});

	test('the todo footer offers a new list and does not hide items after six', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(guest, /todos-new/);
		assert.match(guest, /type: 'resetTodos'/);
		assert.doesNotMatch(guest, /list\s*\.slice\(0,\s*6\)/, 'expanded todos are not capped at six');
		assert.match(css, /#todos-list\s*\{[\s\S]*?max-height/);
		assert.match(panel, /id="todos-new"/);
		assert.match(panel, /case 'resetTodos'/);
	});

	test('a quiet reply is a card that outlives the redraws', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		// The reply is nowhere in the transcript, so it must be remembered per chat and drawn again
		// after every repaint of #messages — the redraw is what used to erase it.
		assert.ok(guest.includes('const quietReplies = new Map()'), 'each chat keeps its quiet history');
		assert.match(guest, /function renderQuietReplies\(sessionId/);
		const render = guest.slice(guest.indexOf('function renderTurns('), guest.indexOf('/** Registers a drawn turn'));
		assert.match(render, /renderQuietReplies\(sessionId\)/, 'a transcript redraw draws the quiet history again');
		assert.match(guest, /case 'quiet-reply':/);
		// The quiet turn's bubble was never a turn of the chat: it is dropped, and no resync follows.
		const end = guest.slice(guest.indexOf("case 'turn-end':"), guest.indexOf("case 'addReference':"));
		assert.match(end, /message\.quiet === true/);
		assert.match(end, /dropQuietTurn\(\)/);
		const drop = guest.slice(guest.indexOf('function dropQuietTurn('), guest.indexOf('function endTurn('));
		assert.doesNotMatch(drop, /requestResync/);
		assert.match(drop, /turns = turns\.filter\(/, 'the quiet bubble leaves no seat in the guest transcript');

		// The bubble showed the process behind the answer — its thoughts and the tools it ran — but the
		// transcript never holds either. They are harvested before it goes, and the card draws them.
		assert.ok(guest.includes('const pendingQuiet = new Map()'), 'the steps of the dropped bubble wait for their reply');
		assert.match(guest, /function keptQuietSteps\(/, 'a quiet turn keeps its thoughts and the calls it made');
		assert.match(drop, /pendingQuiet\.set\(/, 'the bubble is harvested before it is dropped');
		const card = guest.slice(guest.indexOf('function quietCard('), guest.indexOf('function renderQuietReplies('));
		assert.match(card, /stepEl\(step, false\)/, 'the card draws its steps with the turn renderer');
		assert.match(card, /paintTimer\(step, false, now\)/, 'and settles their timers, since a card is a snapshot');
		const quiet = guest.slice(guest.indexOf("case 'quiet-reply':"), guest.indexOf("case 'addReference':"));
		assert.match(quiet, /pendingQuiet\.get\(id\)/, 'the reply is drawn with the steps that produced it');

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const deliver = panel.slice(panel.indexOf('const deliver ='), panel.indexOf('const refreshState ='));
		assert.match(deliver, /trigger === 'quiet'[\s\S]*?type: 'quiet-reply'/);
		const rewrote = panel.slice(panel.indexOf('const rewrote ='), panel.indexOf('const deliver ='));
		assert.match(rewrote, /!== 'quiet'/, 'a quiet turn writes nothing, so it repaints nothing');
		const history = panel.slice(panel.indexOf('const history = '), panel.indexOf('const settledTurn ='));
		assert.match(history, /run\.trigger !== 'quiet'/, 'a redraw cannot re-arm a transcript turn for quiet');
		assert.ok(
			(panel.match(/quiet: true/g) || []).length >= 2,
			'both runners tell the guest the turn-end belongs to a quiet turn',
		);

		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.msg.quiet-reply'), 'the card has a style of its own');
		assert.ok(css.includes('.msg.quiet-reply .quiet-steps'), 'and its steps are spaced like a turn');
	});

	test('quiet replies are stored as a history on the session and rehydrated after a reload', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		// The host's session holds the authoritative history; `turns` hands it back to a reloaded guest.
		const turns = guest.slice(guest.indexOf("case 'turns':"), guest.indexOf("case 'summary':"));
		assert.match(turns, /message\.quietReplies/, 'the transcript payload carries the persisted history');
		assert.match(turns, /quietReplies\.set\(id, Array\.isArray\(message\.quietReplies\)/, 'a reload draws it, empty history included');
		const quiet = guest.slice(guest.indexOf("case 'quiet-reply':"), guest.indexOf("case 'quiet-dismissed':"));
		assert.match(quiet, /Array\.isArray\(message\.steps\)/, 'the host trace wins over the live harvest');
		assert.match(quiet, /pendingQuiet\.get\(id\)/, 'and the bubble harvest stays as the fallback');
		assert.match(quiet, /entry\.id !== replyId/, 'a card already carried by `turns` is replaced, not duplicated');
		assert.match(quiet, /anchor: Number\(message\.anchor\)/, 'the live reply brings its place into the history');
		assert.match(quiet, /renderQuietReplies\(id\)/, 'the whole history is redrawn');
		assert.match(guest, /type: 'quiet-dismiss', sessionId: id, id: entry\.id/, 'Dismiss asks the host to forget one stored card');
		const dismissed = guest.slice(guest.indexOf("case 'quiet-dismissed':"), guest.indexOf("case 'compaction':"));
		assert.match(dismissed, /message\.id/, 'the broadcast names the card it removed');
		assert.match(dismissed, /renderQuietReplies\(id\)/);

		// The card is drawn where the quiet turn happened: before the first turn past its anchor, or
		// inside the folded originals when a summary covers that boundary.
		const place = guest.slice(guest.indexOf('function placeQuietCard('), guest.indexOf('function renderQuietReplies('));
		assert.match(place, /child\._turn && child\._turn\.at\) > anchor/, 'the first turn past the anchor is the boundary');
		assert.match(place, /holder\.insertBefore\(el, next \|\| null\)/, 'the card is inserted there, not appended to #messages');
		assert.match(place, /\.summary-originals/, 'a covered card goes into the folded originals');
		assert.match(place, /anchor > 0 && anchor <= covers/, 'with the same coverage test the turns use');
		const draw = guest.slice(guest.indexOf('function renderQuietReplies('), guest.indexOf('/* ------------------------------------------------------------------ turns */'));
		assert.match(draw, /placeQuietCard\(el, entry\)/, 'every redraw puts each card back at its boundary');
		assert.match(draw, /classList\.add\('no-anim'\)/, 'a rebuild is not an arrival');
		const fold = guest.slice(guest.indexOf('function updateSummaryDetails('), guest.indexOf('function renderLoadOlder('));
		assert.match(fold, /renderQuietReplies\(state && state\.sessionId\)/, 'a fold takes the covered cards with its turns');
		const summary = guest.slice(guest.indexOf('function updateSummary('), guest.indexOf('function prependTurns('));
		assert.match(summary, /renderQuietReplies\(state && state\.sessionId\)/, 'dropping a summary draws back the cards it took');
		const prepend = guest.slice(guest.indexOf('function prependTurns('), guest.indexOf('function renderTurns('));
		assert.match(prepend, /renderQuietReplies\(state && state\.sessionId\)/, 'a loaded page re-places the cards it moved');

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /quietTrace: QuietTrace \| null/);
		assert.match(panel, /const quietTraceFor = /);
		assert.match(panel, /const finishQuietTrace = /);
		assert.match(panel, /quietReplies: quietRepliesPayload\(session\)/, 'publishTurns rehydrates the history');
		assert.match(panel, /addQuietReply\(turnSession/, 'the send runner appends its reply');
		assert.match(panel, /addQuietReply\(session\.id/, 'the generate runner appends its reply');
		assert.match(panel, /steps: quietSteps\?\.map/, 'the live reply carries the host trace too');
		assert.match(panel, /case 'quiet-dismiss':/, 'a dismiss deletes one stored card');
		assert.match(panel, /dismissQuietReply\(id, replyId\)/);
		assert.match(panel, /type: 'quiet-dismissed', sessionId: id, id: replyId/, 'the broadcast names the card');
		assert.match(panel, /anchor: reply\.anchor/, 'publishTurns hands the place back with the history');
		assert.match(panel, /id: stored\.id, anchor: stored\.anchor/, 'a live reply carries the stored anchor too');
	});

	test('the todo head folds the chips without losing its own state', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'src', 'webview', 'chat.ts'), 'utf8');
		const render = guest.slice(guest.indexOf('function renderTodos()'), guest.indexOf('/* ------------------------------------------------------------------ inbound messages */'));
		assert.match(render, /todosTitle\.textContent = 'Todos ' \+ done \+ '\/' \+ list\.length/);
		assert.match(render, /todosList\.hidden = !todosOpen/, 'the chips fold under the head');
		assert.match(render, /todosToggle\.setAttribute\('aria-expanded', String\(todosOpen\)\)/);
		assert.match(render, /oneLine\(todo\.text, 120\)/, 'a long todo cannot stretch the footer');
		assert.doesNotMatch(render, /todosEl\.innerHTML|node\.innerHTML/, 'the toggle node survives a repaint');
		assert.match(guest, /todosToggle\.addEventListener\('click', \(\) => \{\s*todosOpen = !todosOpen;/);
		assert.match(guest, /localStorage\.setItem\(TODOS_FOLDED_KEY/);

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /<button id="todos-toggle" type="button" aria-expanded="true"/);
		assert.match(panel, /<button id="todos-new"/);
		assert.match(panel, /<div id="todos-list"><\/div>/);

		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(css, /#todos-list \{[\s\S]*?display: flex;/);
		assert.match(css, /#todos-list \{[\s\S]*?max-height/);
	});

	test('a wake turn repaints the chat it wrote, without waiting for a reload', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		// A wake turn runs with `surface: 'system'`: the guest never sees its events, and the transcript
		// only grew — which the repaint heuristic reads as "this guest watched it". It can also end
		// while the user's next prompt is preempting it, after `send()` has already set `running`, so a
		// `running` check at turn-end would silence the only path that draws its card and steps.
		const handler = panel.slice(
			panel.indexOf("ctx.on('agent/turn-end'"),
			panel.indexOf('// The task board belongs to the root chat'),
		);
		assert.ok(handler.length > 0, 'the panel listens for the end of a turn it did not start');
		assert.match(handler, /repaintsAfterForeignTurn\(\{/, 'the decision is the surface and the chat, never the runner');
		assert.match(handler, /ownSurface: SURFACE/, 'its own turn was streamed: no replay');
		assert.match(handler, /resyncEveryone\(\)/, 'the settle of a foreign turn hands the chat back');
		assert.doesNotMatch(handler, /running && runningSessionId/, 'a preempting user turn must not swallow the wake turn');
		assert.match(panel, /const resyncEveryone = \(\): void => \{\s*published\.clear\(\);\s*refresh\(\);/, 'every guest takes the chat again');
		// The preemption window: `send()` marks its turn running before `runTurn` preempts the wake turn,
		// so a `running` guard at turn-end sees the panel's own turn and skips the replay.
		assert.ok(
			panel.indexOf('runs.set(session.id, run)') < panel.indexOf('ctx.agent.runTurn'),
			'the run is registered before runTurn preempts a notification turn',
		);
		assert.ok(
			panel.indexOf('run.pendingPrompt = {') < panel.indexOf('ctx.agent.runTurn'),
			'the pending prompt rides the repaint as the live turn',
		);
	});
});
