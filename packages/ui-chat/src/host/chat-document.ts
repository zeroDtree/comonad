// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The chat document template shared by editor webviews and the local web client.
 * The caller supplies its own script and style URLs and its content-security source.
 */
export interface ChatDocumentOptions {
	/** Per-load script nonce; every script tag carries it. */
	nonce: string;
	/** What this container calls its own resources in CSP: a webview's cspSource, or 'self' on the web. */
	cspSource: string;
	/** Extra CSP directives appended to the policy, for example a WebSocket origin. */
	cspExtra?: string;
	style: string;
	assetStyles?: readonly string[];
	script: string;
	markdown: string;
	composer: string;
	assetScripts?: readonly string[];
}

export function chatDocument(options: ChatDocumentOptions): string {
	const nonce = options.nonce;
	const assetStyles = (options.assetStyles ?? [])
		.map((src) => `<link rel="stylesheet" href="${escapeAttribute(src)}" />`).join('\n');
	const assetScripts = (options.assetScripts ?? [])
		.map((src) => `<script nonce="${nonce}" src="${escapeAttribute(src)}"></script>`).join('\n');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${options.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${options.cspSource} data:; font-src ${options.cspSource};${options.cspExtra ? ' ' + options.cspExtra : ''}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${escapeAttribute(options.style)}" />
${assetStyles}
</head>
<body>
<!-- The bar is the recent-chats list's frame and nothing else: born folded, it opens with the list.
     Left up by default it reads as a black band under the title until the first state push — which
     waits on model discovery — i.e. as a shadow while the extension is still loading. -->
<header id="bar" hidden>
	<div id="chats" hidden>
		<div id="chats-card">
			<div id="chats-search">
				<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4"/><path d="M10 10l3.4 3.4"/></svg>
				<input id="search" type="search" placeholder="Search recent chats" spellcheck="false" autocomplete="off" />
				<button id="chats-scope" type="button" aria-pressed="false">This workspace</button>
			</div>
			<div id="chats-list"></div>
		</div>
	</div>
</header>
<main id="messages"></main>
<!-- A subagent's own conversation: the parent chat stays underneath, untouched. -->
<div id="subagent-view" hidden role="dialog" aria-modal="true" aria-label="Subagent session">
	<div id="subagent-head">
		<button id="subagent-close" type="button" class="ghost" data-tip="Back to the chat">← Back</button>
		<span id="subagent-title"></span>
		<span id="subagent-status" aria-live="polite"></span>
		<button id="subagent-stop" type="button" class="ghost" data-tip="Stop this task — its transcript is kept so it can be resumed" hidden>Stop</button>
	</div>
	<div id="subagent-children" hidden role="group" aria-label="Task sessions"></div>
	<div id="subagent-messages"></div>
</div>
<!-- The whole task graph: a root card and one card per task, with every child session. -->
<div id="task-graph-view" hidden role="dialog" aria-modal="true" aria-label="Task graph">
	<div id="task-graph-panel">
		<div id="task-graph-head">
			<div id="task-graph-heading">
				<span id="task-graph-title">Task Graph</span>
				<span id="task-graph-subtitle"></span>
			</div>
			<button id="task-graph-stop" type="button" class="ghost" data-tip="Stop every queued, running or verifying task — each one stays resumable" hidden>Stop all</button>
			<button id="task-graph-close" type="button" class="ghost" aria-label="Close the task graph" data-tip="Close the task graph">✕</button>
		</div>
		<div id="task-graph-body">
			<div id="task-graph-root"></div>
			<div id="task-graph-tasks"></div>
		</div>
	</div>
</div>
<footer>
	<!-- Floats at the bottom of the transcript, above every footer row, whenever the reader has
	     scrolled away from the newest message. -->
	<button id="jump-latest" type="button" hidden data-tip="Jump to the newest message">↓ Latest</button>
	<span id="decision-status" role="status" aria-live="polite" aria-atomic="true"></span>
	<div id="delete-bar" hidden role="region" aria-label="Delete messages" aria-describedby="delete-hint">
		<span id="delete-hint" aria-live="polite"></span>
		<span id="delete-count" aria-live="polite"></span>
		<span id="delete-actions">
			<button id="delete-cancel" type="button" class="ghost">Cancel</button>
			<button id="delete-confirm" type="button" class="primary" disabled>Delete…</button>
		</span>
	</div>
	<div id="composer-shell">
		<div id="composer-context">
			<div id="todos" hidden>
				<button id="todos-toggle" type="button" aria-expanded="true" aria-controls="todos-list" data-tip="Collapse the todo list">
					<span id="todos-chevron" aria-hidden="true">▾</span>
					<span id="todos-title" class="todo-head"></span>
				</button>
				<button id="todos-new" type="button" class="ghost" data-tip="Start a new todo list">New list</button>
				<div id="todos-list"></div>
			</div>
			<button id="attachments-toggle" class="ghost" type="button" aria-expanded="true" aria-controls="composer-pastes composer-images" hidden></button>
			<div id="composer-pastes" class="composer-pastes" hidden></div>
			<div id="composer-images" class="composer-images" hidden></div>
			<div id="changes-panel" hidden>
				<div id="changes-head">
					<button id="changes-toggle" type="button" class="ghost" data-tip="Collapse the changed files" aria-expanded="true" aria-controls="changes-list" aria-label="Collapse the changed files">▾</button>
					<span id="changes-title"></span>
					<span id="changes-actions">
						<button id="changes-undo" type="button" class="ghost">Undo</button>
						<button id="changes-keep" type="button" class="ghost">Keep</button>
						<button id="changes-review" type="button" class="primary">Review</button>
					</span>
				</div>
				<div id="changes-list"></div>
			</div>
		</div>
		<div id="editor">
		<!-- The editor is the composer bundle's mount: it draws CodeMirror inside this div, so a pick
		     is an inline pill in the prompt rather than a chip in a row of its own. -->
		<div id="input" class="composer-input" role="textbox" aria-multiline="true" aria-label="Message Comonad" spellcheck="false" autocorrect="off" autocapitalize="off" data-placeholder="Ask Comonad…  @ to reference context · / for commands · $ for skills"></div>
		<div id="mention" class="mention-menu" role="listbox" aria-label="Composer suggestions" hidden>
			<div id="mention-head" class="mention-head" hidden></div>
			<div id="mention-list"></div>
		</div>
		<div id="context-card" class="context-card" role="dialog" aria-labelledby="context-card-title" hidden></div>
		<div id="controls">
			<div class="pill" data-control="model">
				<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Model"><span class="pill-label"></span><span class="chev">▾</span></button>
				<div class="pill-menu" hidden></div>
			</div>
			<div class="pill" id="task-graph-wrap" data-control="tasks" hidden>
				<button id="task-graph-pill" class="pill-trigger" type="button" data-tip="Open the Task Graph">
					<span class="tg-pill-icon"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.5"/><circle cx="13" cy="3.5" r="1.5"/><circle cx="13" cy="8" r="1.5"/><circle cx="13" cy="12.5" r="1.5"/><path d="M4.5 8h3.5M8 8l3.5-4.5M8 8h3.5M8 8l3.5 4.5"/></svg></span>
					<span class="pill-label">Task Graph</span>
					<span id="task-graph-count" class="tg-pill-count"></span>
					<span id="task-graph-dot" class="tg-pill-dot"></span>
				</button>
			</div>
			<div class="pill" id="goal-wrap" data-control="goal" hidden>
				<button id="goal-pill" class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" data-tip="Manage active goal">
					<span class="pill-label" id="goal-pill-label">Goal</span>
					<span id="goal-pill-dot" class="tg-pill-dot"></span>
				</button>
				<div class="pill-menu" id="goal-menu" hidden></div>
			</div>
			<!-- What belongs at the right edge of the box: the chips, the generation menu and Send. -->
			<div id="sendbar">
				<button id="context-ring" class="context-ring" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="context-card" data-tip="Show context usage" hidden>
					<svg viewBox="0 0 18 18" aria-hidden="true" focusable="false">
						<circle class="context-ring-track" cx="9" cy="9" r="7" pathLength="100"></circle>
						<circle class="context-ring-value" cx="9" cy="9" r="7" pathLength="100" stroke-dasharray="0 100"></circle>
					</svg>
				</button>
				<div class="pill pill-caret" data-control="generate">
					<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="More generation types" data-tip="More — Continue, Impersonate, Swipe, Regenerate, Quiet"><span class="pill-label">More</span><span class="chev">▾</span></button>
					<div class="pill-menu" hidden></div>
				</div>
				<button id="stop" class="ghost" data-tip="Stop the running turn — background tasks keep running; stop them in the Task Graph" hidden>Stop</button>
				<button id="send" class="primary" data-tip="Send — Enter">Send</button>
			</div>
		</div>
	</div>
	</div>
	<div id="pills">
		<div class="pill" data-control="mode">
			<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Work mode"><span class="pill-label"></span><span class="chev">▾</span></button>
			<div class="pill-menu" hidden></div>
		</div>
		<div class="pill" data-control="approval">
			<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Tool approval"><span class="pill-label"></span><span class="chev">▾</span></button>
			<div class="pill-menu" hidden></div>
		</div>
		<div class="pill" data-control="sandbox">
			<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Sandbox mode"><span class="pill-label"></span><span class="chev">▾</span></button>
			<div class="pill-menu" hidden></div>
		</div>
		<span id="environment" hidden></span>
	</div>
	<div id="chat-notice" class="chat-notice" hidden></div>
</footer>
<div id="tip" hidden></div>
${assetScripts}
<script nonce="${nonce}" src="${escapeAttribute(options.composer)}"></script>
<script nonce="${nonce}" src="${escapeAttribute(options.markdown)}"></script>
<script nonce="${nonce}" src="${escapeAttribute(options.script)}"></script>
</body>
</html>`;
}

/** A URL written into an HTML attribute; URLs can contain characters that would close it. */
export function escapeAttribute(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll("'", '&#39;');
}
