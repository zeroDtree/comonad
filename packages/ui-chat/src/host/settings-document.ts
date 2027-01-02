// SPDX-License-Identifier: AGPL-3.0-only

function escapeAttribute(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll("'", '&#39;');
}

/** A pane names its own tab and titles it, and that text lands in the host's markup: it is escaped. */
function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const tabIcon = (body: string): string => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;

const TAB_ICONS = {
	agent: tabIcon(
		'<rect x="3" y="5" width="10" height="7" rx="2"/><path d="M8 2.3v2.7M5.7 8.1h.01M10.3 8.1h.01M6.2 11.9v1.6M9.8 11.9v1.6"/>',
	),
	models: tabIcon(
		'<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v4c0 1.1 2.2 2 5 2s5-.9 5-2V4"/><path d="M3 8v4c0 1.1 2.2 2 5 2s5-.9 5-2V8"/>',
	),
	policies: tabIcon('<path d="M8 2.2 12.5 4v3.2c0 2.8-1.8 5-4.5 5.6-2.7-.6-4.5-2.8-4.5-5.6V4z"/><path d="M5.8 7.6 7.3 9l3-3"/>'),
	ui: tabIcon(
		'<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11M6 6v7"/>',
	),
	subagents: tabIcon(
		'<rect x="2.5" y="4" width="4.2" height="4.2" rx="1"/><rect x="9.3" y="4" width="4.2" height="4.2" rx="1"/><rect x="2.5" y="9.8" width="4.2" height="4.2" rx="1"/><path d="M9.4 10.1h4M11.4 8.1v4"/>',
	),
	mcp: tabIcon(
		'<path d="M6 2.4v3M10 2.4v3"/><path d="M4.4 5.4h7.2v2.2a3.6 3.6 0 0 1-7.2 0z"/><path d="M8 11.2v2.4"/>',
	),
	tools: tabIcon(
		'<path d="M10.7 2.7a3.1 3.1 0 0 0-3.9 3.9l-4 4a1.4 1.4 0 0 0 2 2l4-4a3.1 3.1 0 0 0 3.9-3.9L10.7 6 9.3 4.6z"/>',
	),
	prompts: tabIcon('<path d="M3 4h10M3 8h7M3 12h5"/><path d="M12.2 9.8l.5 1.2 1.3.5-1.3.5-.5 1.2-.5-1.2-1.3-.5 1.3-.5z"/>'),
	plugins: tabIcon(
		'<path d="M6.1 3.2a1.2 1.2 0 0 1 2.4 0V4h2.1v2.1h.8a1.2 1.2 0 0 1 0 2.4h-.8V12H8.5v-.8a1.2 1.2 0 0 0-2.4 0v.8H3V9.5h.8a1.2 1.2 0 0 0 0-2.4H3V4h3.1z"/>',
	),
} as const;

const SCOPE_ICONS = {
	scope: tabIcon('<path d="M2.6 8a5.4 5.4 0 1 0 10.8 0A5.4 5.4 0 0 0 2.6 8z"/><path d="M8 5.2v3.2l2.1 1.2"/>'),
	user: tabIcon('<circle cx="8" cy="5" r="2.4"/><path d="M3.6 13c.5-2.2 2.1-3.4 4.4-3.4s3.9 1.2 4.4 3.4"/>'),
	workspace: tabIcon('<path d="M2.5 4.2h4l1.2 1.4h5.8v6.2h-11z"/><path d="M2.5 6.2h11"/>'),
	session: tabIcon('<path d="M3 3.5h10v7H7l-2.6 2.2v-2.2H3z"/><path d="M5.4 6.2h5.2M5.4 8.4h3.4"/>'),
	file: tabIcon('<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>'),
} as const;

const tabButton = (id: string, label: string, title: string, icon: string): string =>
	`        <button class="tab" type="button" role="tab" id="tab-${escapeHtml(id)}" aria-controls="pane-${escapeHtml(id)}" data-tab="${escapeHtml(id)}" title="${escapeHtml(title)}"><span class="tab-icon">${icon}</span><span class="tab-label">${escapeHtml(label)}</span></button>`;

export interface SettingsDocumentScope {
	defaultScope: 'user' | 'workspace' | 'session';
	folderOpen: boolean;
	trusted: boolean;
	userFile: string;
	workspaceFile: string;
	sessionAvailable?: boolean;
	sessionTitle?: string;
}

export interface SettingsDocumentOptions {
	nonce: string;
	cspSource: string;
	cspExtra?: string;
	style: string;
	assetStyles?: readonly string[];
	script: string;
	assetScripts?: readonly string[];
	scope: SettingsDocumentScope;
}

export function settingsDocument(options: SettingsDocumentOptions): string {
	const { nonce, scope } = options;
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
${assetStyles}
<link rel="stylesheet" href="${escapeAttribute(options.style)}" />
</head>
<body>
  <aside id="side">
    <button id="open-search" type="button" title="Search settings" aria-label="Search settings" aria-controls="compact-search" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="6.6" cy="6.6" r="4.7"/><path d="M10 10l4.2 4.2"/></svg></button>
    <input id="search" class="control" type="search" size="16" placeholder="Search settings" aria-label="Search settings" aria-controls="search-results" spellcheck="false" autocomplete="off" />
    <nav id="tabs" role="tablist" aria-orientation="vertical" aria-label="Comonad settings">
      <div class="tab-group">Setup</div>
${tabButton('models', 'Models', 'Models — providers, default model, reasoning and context window', TAB_ICONS.models)}
${tabButton('policies', 'Policies', 'Policies — the runtime policy pipeline', TAB_ICONS.policies)}
      <div class="tab-group">Chat</div>
${tabButton('agent', 'Agent', 'Agent — workspace and conversation', TAB_ICONS.agent)}
${tabButton('ui', 'UI', 'UI — how the conversation is displayed', TAB_ICONS.ui)}
${tabButton('prompts', 'Prompts', 'Prompts — Comonad blocks and the assembled messages', TAB_ICONS.prompts)}
      <div class="tab-group">Extend</div>
${tabButton('mcp', 'MCP', 'MCP — servers and their status', TAB_ICONS.mcp)}
${tabButton('plugins', 'Plugins', 'Plugins — every plugin in the tree, and what became of it', TAB_ICONS.plugins)}
${tabButton('subagents', 'Subagents', 'Subagents — step budget and per-agent capability grants', TAB_ICONS.subagents)}
${tabButton('tools', 'Tools', 'Tools — registered tools, switches and definitions', TAB_ICONS.tools)}
    </nav>
    <div id="side-foot">
      <div class="row">
        <button class="secondary" id="close" type="button" title="Close" aria-label="Close settings"><span class="btn-icon" aria-hidden="true">✕</span><span class="btn-label">Close</span></button>
      </div>
    </div>
  </aside>
  <div id="side-resizer" role="separator" aria-orientation="vertical" aria-label="Resize the settings sidebar" tabindex="0"></div>

  <main id="content">
  <div id="scope-bar" class="scope-bar">
    <div id="compact-search" hidden>
      <button class="secondary" type="button" id="close-search" aria-label="Close search" title="Close search">✕</button>
    </div>
    <div class="scope-row">
      <span class="scope-title"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.scope}</span> Scope</span>
      <div id="scope-tabs" class="scope-tabs" role="radiogroup" aria-label="Where settings are saved">
        <button class="scope-tab" type="button" role="radio" data-scope="user" aria-checked="${scope.defaultScope === 'user'}" title="User — global defaults for every workspace"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.user}</span><span>User</span></button>
        <button class="scope-tab" type="button" role="radio" data-scope="workspace" aria-checked="${scope.defaultScope === 'workspace'}" title="Workspace — this workspace only"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.workspace}</span><span>Workspace</span></button>
        <button class="scope-tab" type="button" role="radio" data-scope="session" aria-checked="${scope.defaultScope === 'session'}" title="Session — this chat only"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.session}</span><span>Session</span></button>
      </div>
      <span id="save-status" class="scope-status" role="status" aria-live="polite" aria-atomic="true" hidden></span>
      <button id="scope-path" class="link scope-icon-button" type="button" aria-label="Open the settings file" title="Open the settings file"><span aria-hidden="true">${SCOPE_ICONS.file}</span></button>
    </div>
  </div>
  <details id="scope-info" hidden>
    <summary><span id="scope-target"></span><span id="session-overrides" hidden></span><span id="scope-compare-label">Compare values</span></summary>
    <p id="scope-legend" class="hint"></p>
    <div id="layer-values"></div>
    <button id="session-reset" class="secondary scope-reset" type="button" hidden>Clear this chat’s settings overrides…</button>
  </details>
  <div id="search-results" class="search-results" hidden>
    <h1 class="page-title">Search results <span id="search-count" role="status" aria-live="polite"></span></h1>
    <div id="search-results-list"></div>
  </div>
  <section data-pane="agent">
    <h1 class="page-title">Agent</h1>
    <p class="group-note">Set where the agent works and how much context it sends. <button type="button" class="link" data-jump="policies" data-field="mode" data-session-readable>Work mode and policies</button></p>
    <h2 class="group-title">Workspace</h2>
    <div class="group">
      <div class="field">
        <label for="wd">Working directory</label>
        <p class="hint">Where the agent works. Empty uses the first workspace folder.</p>
        <div class="combo">
          <input id="wd" class="control" type="text" data-key="workingDirectory" spellcheck="false" autocomplete="off" placeholder="Empty uses the first workspace folder" />
          <div id="dirs" hidden></div>
        </div>
      </div>
      <div class="field">
        <label for="timeout">Command timeout</label>
        <p class="hint">Seconds before a foreground command stops. Used when the model omits a timeout.</p>
        <input id="timeout" class="control" type="number" min="1" data-key="commandTimeout" />
      </div>
      <div class="field">
        <label for="timeout-override">Always use the command timeout</label>
        <p class="hint">Override the model’s timeout for foreground commands. Otherwise it can request 1–300 seconds. <code>start_shell</code> background tasks have no timeout.</p>
        <label class="check"><input type="checkbox" id="timeout-override" data-key="commandTimeoutOverride" /></label>
      </div>
      <div class="field">
        <label for="plans">Plan directory</label>
        <p class="hint">Workspace-relative folder for plan files.</p>
        <input id="plans" class="control" type="text" data-key="planDirectory" spellcheck="false" placeholder=".comonad/plans" />
      </div>
    </div>
    <h2 class="group-title">Conversation</h2>
    <div class="group">
      <div class="field">
        <label for="context">Context · What the model receives</label>
        <p class="hint">Rendered includes tool results. Token keeps assistant text only. <button type="button" class="link" data-jump="ui" data-field="display" data-session-readable>Change what you see</button></p>
        <select id="context" class="control" data-key="contextForm"></select>
      </div>
      <div class="field">
        <label for="compaction-headroom">Summarize headroom</label>
        <p class="hint">Reserve this many tokens before summarizing, up to half the window. <code>0</code> leaves only hard-limit trimming.</p>
        <input id="compaction-headroom" class="control" type="number" min="0" max="2000000" step="1000" data-key="compactionHeadroom" />
      </div>
      <div class="field">
        <label for="compaction-retain">Keep after summarizing</label>
        <p class="hint">Keep 5–80% of the window verbatim, including the newest turn. <code>/summarize</code> folds all earlier turns.</p>
        <input id="compaction-retain" class="control" type="number" min="5" max="80" step="1" data-key="compactionRetainPercent" />
      </div>
    </div>
    <h2 class="group-title">Run budgets</h2>
    <div class="group">
      <p class="hint">The first limit reached stops the run and keeps the partial transcript. Each <code>0</code> is unlimited. Tokens include input and output. Time is elapsed milliseconds.</p>
      <div class="grid budget-grid" data-session-key="budget">
        <div class="field">
          <label for="budget-turns">Turns</label>
          <input id="budget-turns" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-tools">Tool calls</label>
          <input id="budget-tools" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-tokens">Tokens</label>
          <input id="budget-tokens" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-milliseconds">Time (ms)</label>
          <input id="budget-milliseconds" class="control" type="number" min="0" step="1" />
        </div>
      </div>
    </div>
  </section>

  <section data-pane="models" hidden>
    <h1 class="page-title">Models</h1>
    <div class="settings-overview" id="model-summary">
      <div class="overview-copy">
        <strong id="model-summary-name"></strong>
        <span id="model-summary-route"></span>
        <span id="model-summary-status" role="status"></span>
      </div>
      <button id="model-summary-action" class="secondary" type="button" data-session-readable hidden></button>
    </div>
    <h2 class="group-title">Model selection</h2>
    <div class="group">
      <div class="field">
        <label for="model">Default model</label>
        <p class="hint">Choose a provider, then a model. The selected scope determines where this pick is saved.</p>
        <div class="row">
          <select id="model-provider" class="control" title="Provider"></select>
          <select id="model" class="control" data-key="model" title="Model"></select>
          <button class="secondary" id="model-refresh" type="button">Refresh</button>
        </div>
      </div>
      <div class="field">
        <label for="reasoning-effort">Reasoning</label>
        <p class="hint" id="effort-hint">Auto follows the provider default.</p>
        <select id="reasoning-effort" class="control" data-key="reasoningEffort" aria-describedby="effort-hint">
          <option value="auto">Auto</option>
        </select>
      </div>
      <div class="field">
        <label for="context-window">Context window</label>
        <p class="hint" id="window-hint">0 uses the model window. Values are tokens.</p>
        <input id="context-window" class="control" type="number" min="0" step="1" data-key="contextWindow" />
      </div>
    </div>
    <h2 class="group-title">Providers</h2>
    <div class="group">
      <div class="field">
        <label>Added providers</label>
        <p class="hint">Click a row to edit it or manage its key. Use Advanced for JSON and catalog results.</p>
        <div id="provider-list" class="provider-list"></div>
        <div class="row">
          <button class="secondary" id="providers-add" type="button">Add provider…</button>
        </div>
        <div id="provider-editor" class="provider-editor" hidden>
          <div class="provider-editor-head">
            <h3 id="provider-editor-title">Edit provider</h3>
            <span id="provider-editor-dirty" class="hint" hidden>Unsaved changes</span>
          </div>
          <div id="provider-editor-errors" class="provider-issues" hidden></div>
          <div class="row">
            <div class="field">
              <label for="pe-id">Provider ID</label>
              <input id="pe-id" class="control" type="text" spellcheck="false" />
            </div>
            <div class="field">
              <label for="pe-definition">Definition</label>
              <select id="pe-definition" class="control"></select>
            </div>
          </div>
          <div class="field">
            <label for="pe-base">Base URL</label>
            <input id="pe-base" class="control" type="text" spellcheck="false" />
          </div>
          <div class="row">
            <div class="field">
              <label for="pe-wire">Wire</label>
              <select id="pe-wire" class="control"></select>
            </div>
            <div class="field">
              <label for="pe-model">Default model</label>
              <input id="pe-model" class="control" type="text" spellcheck="false" />
            </div>
          </div>
          <div class="row">
            <div class="field">
              <label for="pe-key-source">Key source</label>
              <select id="pe-key-source" class="control">
                <option value="keychain">Keychain</option>
                <option value="env">Environment variable</option>
              </select>
            </div>
            <div class="field">
              <label for="pe-key-env">Environment variable names</label>
              <input id="pe-key-env" class="control" type="text" spellcheck="false" placeholder="OPENAI_API_KEY" />
            </div>
          </div>
          <div class="row">
            <button class="secondary" id="pe-set-key" type="button">Set key</button>
            <button class="secondary" id="pe-forget-key" type="button">Forget key</button>
          </div>
          <details class="help-fold">
            <summary>Advanced fields</summary>
            <div class="row">
              <div class="field">
                <label for="pe-chat-path">Chat path</label>
                <input id="pe-chat-path" class="control" type="text" spellcheck="false" />
              </div>
              <div class="field">
                <label for="pe-models-path">Models path</label>
                <input id="pe-models-path" class="control" type="text" spellcheck="false" />
              </div>
            </div>
            <div class="field"><label for="pe-headers">Headers</label><textarea id="pe-headers" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-options">Options</label><textarea id="pe-options" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-retry">Retry</label><textarea id="pe-retry" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-timeouts">Timeouts</label><textarea id="pe-timeouts" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-fallback">Fallback provider IDs</label><textarea id="pe-fallback" class="control" spellcheck="false" rows="2"></textarea></div>
            <div class="field"><label for="pe-models">Model overrides</label><textarea id="pe-models" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-model-rules">Model rules</label><textarea id="pe-model-rules" class="control" spellcheck="false" rows="2"></textarea></div>
            <div class="field"><label for="pe-auth">Auth scheme</label><textarea id="pe-auth" class="control" spellcheck="false" rows="2"></textarea></div>
          </details>
          <div class="row">
            <button class="primary" id="pe-save" type="button">Save provider</button>
            <button class="secondary" id="pe-cancel" type="button">Close</button>
            <button class="secondary" id="pe-delete" type="button">Delete</button>
          </div>
        </div>
      </div>
    </div>
    <h2 class="group-title">Local providers</h2>
    <div class="group">
      <div class="field">
        <label>Local providers (this computer)</label>
        <p class="hint">Requests for these models run on this computer. Open a row to manage its endpoint and key in Comonad Local.</p>
        <p class="hint" id="local-provider-status"></p>
        <div id="local-provider-list" class="provider-list"></div>
        <p class="hint" id="local-provider-empty" hidden>No local providers configured. Open Local Model Settings to add one on this computer.</p>
        <div class="row">
          <button class="secondary" id="local-reconnect" type="button">Reconnect</button>
          <button class="secondary" id="open-local-models" type="button">Open Local Model Settings</button>
        </div>
      </div>
    </div>
    <details class="settings-fold">
      <summary class="group-title">Routing</summary>
      <div class="group">
        <div class="field">
          <label>Per-purpose models</label>
          <p class="hint">Background tasks may run on their own model. Pick the provider first, then one of its models; empty uses the chat's own model.</p>
          <div class="row">
            <label class="route-label" for="route-compaction-provider">Compaction (summaries)</label>
            <select id="route-compaction-provider" class="control"></select>
            <select id="route-compaction" class="control"></select>
          </div>
          <div class="row">
            <label class="route-label" for="route-softRoute-provider">Soft routes (graph choices)</label>
            <select id="route-softRoute-provider" class="control"></select>
            <select id="route-softRoute" class="control"></select>
          </div>
          <div class="row">
            <label class="route-label" for="route-hook-provider">Prompt hooks</label>
            <select id="route-hook-provider" class="control"></select>
            <select id="route-hook" class="control"></select>
          </div>
          <div class="row">
            <label class="route-label" for="route-dangerReview-provider">Danger review (LLM)</label>
            <select id="route-dangerReview-provider" class="control"></select>
            <select id="route-dangerReview" class="control"></select>
          </div>
          <div class="row">
            <button class="primary" id="routes-save" type="button" disabled>Save routing</button>
            <button class="secondary" id="routes-reset" type="button">Discard</button>
          </div>
        </div>
      </div>
    </details>
    <details class="settings-fold">
      <summary class="group-title">Advanced · Provider JSON and status</summary>
      <div class="group">
        <div class="field">
          <label for="providers">Providers JSON</label>
          <p class="hint">Edits the <strong>selected scope's raw provider layer</strong>, not the effective list. <code>{}</code> means no overrides; <code>null</code> disables a provider here.</p>
          <details class="help-fold"><summary>Details</summary><p class="group-note">One provider per entry: <code>{ "deepseek": { "base": "https://api.deepseek.com", "model": "deepseek-flash" } }</code>. The key names the provider unless <code>"provider"</code> says otherwise. Keys are stored in the keychain, never in this file. Per-model facts (<code>models</code>), paths, headers, options, retry and the <code>fallback</code> chain ride on the same entries.</p></details>
          <textarea id="providers" class="control" spellcheck="false" style="min-height:200px"></textarea>
          <div class="row">
            <button class="primary" id="providers-save" type="button" disabled>Save providers</button>
            <button class="secondary" id="providers-reset" type="button">Discard</button>
            <button class="secondary" id="providers-probe" type="button">List models</button>
          </div>
        </div>
        <div class="field">
          <label>Status</label>
          <p class="hint">What each effective provider resolves to, and what its endpoint lists. Key: <code>keychain</code> = saved for this endpoint, <code>env NAME</code> = read from <code>keyEnv</code>, <code>missing</code> = none set. Hover a row for its definition, base URL, model rules and fallback chain.</p>
          <div class="table-scroll"><table id="provider-status"></table></div>
        </div>
      </div>
    </details>
  </section>

  <section data-pane="policies" hidden>
    <h1 class="page-title">Policies</h1>
    <p class="group-note" id="policy-target"></p>
    <nav class="policy-summary" aria-label="Policy checks in execution order" id="policy-summary">
      <button type="button" data-field="mode" data-session-readable>1 · Capability<strong></strong></button>
      <button type="button" data-field="network" data-session-readable>2 · Network<strong></strong></button>
      <button type="button" data-field="rules-deny" data-session-readable>3 · Rules<strong></strong></button>
      <button type="button" data-field="approval" data-session-readable>4 · Approval<strong></strong></button>
      <button type="button" data-field="approval-response" data-session-readable>5 · Response<strong></strong></button>
      <button type="button" data-field="sandbox-mode" data-session-readable>6 · Sandbox<strong></strong></button>
    </nav>
    <p id="policy-warning" class="settings-warning" role="status" hidden></p>
    <h2 class="group-title">1 · Capability</h2>
    <div class="group">
      <div class="field">
        <label for="mode">Work mode</label>
        <p class="hint">Sets which tools a turn may use. A blocked capability cannot be approved later.</p>
        <select id="mode" class="control" data-key="mode"></select>
      </div>
    </div>
    <h2 class="group-title">2 · Network</h2>
    <div class="group">
      <div class="field">
        <label for="network">Network access policy</label>
        <p class="hint">Controls network tools and shell traffic. Local test servers can use loopback inside the sandbox even when network access is off.</p>
        <label class="check"><input type="checkbox" id="network" data-key="network" /></label>
      </div>
    </div>
    <h2 class="group-title">3 · User rules</h2>
    <div class="group" data-session-key="permissions">
      <div class="field">
        <label for="rules-deny">Deny</label>
        <p class="hint">Deny matches first. Each line blocks a tool or a matching call.</p>
        <textarea id="rules-deny" class="control" data-key="deny" spellcheck="false" rows="3" placeholder="run_shell(rm:*)"></textarea>
      </div>
      <div class="field">
        <label for="rules-ask">Ask</label>
        <p class="hint">Ask matches second. It requires confirmation even under an accept policy.</p>
        <textarea id="rules-ask" class="control" data-key="ask" spellcheck="false" rows="3" placeholder="run_shell(git push:*)"></textarea>
      </div>
      <div class="field">
        <label for="rules-allow">Allow</label>
        <p class="hint">Checked after Deny and Ask. Enter one <code>tool</code> or <code>tool(pattern)</code> per line, such as <code>run_shell(npm run test:*)</code> or <code>fetch_url(domain:example.com)</code>. To remove a rule remembered during approval, select Session and delete its line here.</p>
        <textarea id="rules-allow" class="control" data-key="allow" spellcheck="false" rows="3" placeholder="run_shell(npm run test:*)"></textarea>
      </div>
    </div>
    <h2 class="group-title">4 · Tool approval</h2>
    <div class="group">
      <div class="field">
        <label for="approval">Tool approval policy</label>
        <p class="hint">Decides which unmatched calls run, ask for approval or stop.</p>
        <select id="approval" class="control" data-key="approval"></select>
      </div>
      <div class="field">
        <label for="dangerous-commands">Dangerous commands</label>
        <p class="hint">When approval flags a command as dangerous, choose whether to ask you, allow it or request model review.</p>
        <details class="help-fold"><summary>What model review sends</summary><p class="group-note">The review model sees the command and selected policy details. It defaults to the chat model. User rules, denials and sandbox limits still apply. <button type="button" class="link" data-jump="models" data-field="route-dangerReview" data-session-readable>Review model routing</button></p></details>
        <select id="dangerous-commands" class="control" data-key="dangerousCommands"></select>
      </div>
    </div>
    <h2 class="group-title">5 · Approval response</h2>
    <div class="group">
      <div class="field">
        <label for="approval-response">Approval response policy</label>
        <p class="hint"><strong>Ask</strong> sends requests to chat and denies an unanswered request. <strong>Never</strong> denies every request without prompting.</p>
        <select id="approval-response" class="control" data-key="approvalResponse"></select>
      </div>
    </div>
    <h2 class="group-title">6 · Sandbox</h2>
    <div class="group">
      <div class="field">
        <label for="sandbox-mode">Sandbox mode</label>
        <p class="hint">Limits reads and writes even after approval. With network on, No sandbox runs writable shells unconfined.</p>
        <details class="help-fold"><summary>How the limits work</summary><p class="group-note">File tools enforce the range directly. Confined modes, narrowed writes and network isolation use <code>sandbox-exec</code> or <code>bwrap</code>. A call can only narrow its range. Hosts without an OS sandbox offer only No sandbox.</p></details>
        <select id="sandbox-mode" class="control" data-key="sandboxMode"></select>
      </div>
      <div class="field">
        <label for="scratch-cleanup">Scratch cleanup</label>
        <p class="hint">When old session scratch trees are swept. <code>on-open</code> sweeps once when the extension starts; <code>manual</code> leaves it to <code>/clean</code> or the button below.</p>
        <select id="scratch-cleanup" class="control" data-key="scratchCleanup"></select>
      </div>
      <div class="field">
        <label for="scratch-retain-days">Retain days</label>
        <p class="hint">A scratch tree unused for this many days is swept; <code>0</code> removes every stale tree.</p>
        <input id="scratch-retain-days" class="control" type="number" min="0" max="365" step="1" data-key="scratchRetainDays" />
      </div>
      <div class="field">
        <label>Clean now</label>
        <p class="hint">Removes every scratch tree past the retain window.</p>
        <button id="scratch-clean" class="secondary" type="button">Clean now</button>
      </div>
      <div class="field">
        <label for="allow-full-access">Offer unrestricted preset</label>
        <p class="hint">When off, the No sandbox preset is hidden from the composer.</p>
        <label class="check"><input type="checkbox" id="allow-full-access" data-key="allowFullAccess" /></label>
      </div>
      <div class="field">
        <label for="budget-usd">Session cost alert</label>
        <p class="hint">US dollars. <code>0</code> means no alert.</p>
        <input id="budget-usd" class="control" type="number" min="0" step="0.01" data-key="budgetUsd" />
      </div>
      <div class="field">
        <label for="deny">Deny read paths</label>
        <p class="hint">One workspace-relative path or basename per line — file and shell tools refuse to read or write them.</p>
        <textarea id="deny" class="control" data-key="denyReadPaths" spellcheck="false" rows="3"></textarea>
      </div>
      <details class="help-fold">
        <summary>Scratch and hidden files</summary>
        <p class="group-note">Workspace-write and test shells share the session scratch folder. <code>TMPDIR</code> points to <code>&lt;scratch&gt;/tmp</code> and <code>$COMONAD_SCRATCH</code> exposes the private tree. Use <code>/clean</code> for manual cleanup. Workspace read also hides user files such as <code>~/.gitconfig</code> and <code>~/.npmrc</code>.</p>
      </details>
      <p class="group-note" id="environment-note"></p>
    </div>
  </section>

  <section data-pane="ui" hidden>
    <h1 class="page-title">UI</h1>
    <h2 class="group-title">Conversation</h2>
    <div class="group">
      <div class="field">
        <label for="display">Display · What you see</label>
        <p class="hint">Changes the transcript without sending a request or changing the model’s input. <button type="button" class="link" data-jump="agent" data-field="context" data-session-readable>Model context</button></p>
        <p class="hint" id="display-example"></p>
        <select id="display" class="control" data-key="displayForm"></select>
      </div>
      <div class="field">
        <label for="toolCard">Tool cards</label>
        <p class="hint">Show the header alone, a short preview or the full command and output.</p>
        <select id="toolCard" class="control" data-key="toolCard"></select>
      </div>
      <div class="field">
        <label for="auto-collapse-process">Auto-collapse thinking &amp; tool calls</label>
        <p class="hint">When a reply finishes, hide its thought blocks and tool cards behind a <strong>Show process</strong> action in the turn footer.</p>
        <label class="check"><input type="checkbox" id="auto-collapse-process" data-key="autoCollapseProcess" /></label>
      </div>
      <div class="field">
        <label for="prompt-fold-lines">Long prompt height</label>
        <p class="hint">Show 3–40 lines of long prompts, including Build plan. <strong>Show more</strong> expands the rest.</p>
        <input id="prompt-fold-lines" class="control" type="number" min="3" max="40" step="1" data-key="promptFoldLines" />
      </div>
    </div>
    <h2 class="group-title">Context search</h2>
    <div class="group">
      <div class="field">
        <label for="exclude-gitignored">Skip files ignored by <code>.gitignore</code> in <code>@</code> search</label>
        <p class="hint">Leave files and folders matched by the workspace's <code>.gitignore</code> out of the <code>@</code> picker and folder overview. An explicit <code>@path</code> still resolves.</p>
        <label class="check"><input type="checkbox" id="exclude-gitignored" data-key="excludeGitignoredFromReferences" /></label>
      </div>
      <div class="field">
        <label for="exclude-comonad-refs">Skip <code>.comonad</code> in <code>@</code> search</label>
        <p class="hint">Leave the workspace's <code>.comonad</code> folder — plans, scratch and Comonad's own bookkeeping — out of the <code>@</code> picker and folder overview. This wins over <code>.gitignore</code>.</p>
        <label class="check"><input type="checkbox" id="exclude-comonad-refs" data-key="excludeComonadFromReferences" /></label>
      </div>
      <div class="field">
        <label for="grep-max-hits">Search hit limit</label>
        <p class="hint">Default maximum matches returned by <code>grep_files</code>. A call may pass <code>max</code> to override this for one search. 50–5000.</p>
        <input id="grep-max-hits" class="control" type="number" min="50" max="5000" step="1" data-key="grepMaxHits" />
      </div>
    </div>
    <h2 class="group-title">Notifications</h2>
    <div class="group">
      <div class="field">
        <label for="question-notification">Question notification</label>
        <p class="hint">Show a notification when a question waits for an answer and the chat panel is closed.</p>
        <label class="check"><input type="checkbox" id="question-notification" data-key="questionNotification" /></label>
      </div>
      <div class="field">
        <label for="chat-window">Open chat in its own window</label>
        <p class="hint">When on, Open Chat uses a floating window instead of the side bar.</p>
        <label class="check"><input type="checkbox" id="chat-window" data-key="chatWindow" /></label>
      </div>
    </div>
    <h2 class="group-title">Review</h2>
    <div class="group">
      <div class="field">
        <label for="exclude-comonad">Hide <code>.comonad</code> files from review</label>
        <p class="hint">Leave files under the workspace's <code>.comonad</code> folder — plans, scratch and Comonad's own bookkeeping — out of the pending list and the Review tab, and out of Keep All / Undo All. They stay pending and come back when this is off; <strong>Review Changed File</strong> still opens one explicitly.</p>
        <label class="check"><input type="checkbox" id="exclude-comonad" data-key="excludeComonadFromReview" /></label>
      </div>
    </div>
  </section>

  <section data-pane="subagents" hidden>
    <h1 class="page-title">Subagents</h1>
    <p class="group-note" id="subagent-summary"></p>
    <h2 class="group-title">Default budget</h2>
    <div class="group">
      <div class="field">
        <label for="subagent-budget-mode">Budget source</label>
        <p class="hint">Choose inherited or custom limits for each child. Role and task budgets can lower them.</p>
        <select id="subagent-budget-mode" class="control" data-key="subagentBudgetMode">
          <option value="inherit">Inherit from parent</option>
          <option value="custom">Custom — the budget below</option>
        </select>
      </div>
      <p class="hint" id="subagent-budget-note"></p>
      <p class="hint">Each custom limit is independent. <code>0</code> means unlimited.</p>
      <div class="grid budget-grid">
        <div class="field">
          <label for="subagent-budget-turns">Turns</label>
          <input id="subagent-budget-turns" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-tools">Tool calls</label>
          <input id="subagent-budget-tools" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-tokens">Tokens</label>
          <input id="subagent-budget-tokens" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-milliseconds">Time (ms)</label>
          <input id="subagent-budget-milliseconds" class="control" type="number" min="0" step="1" />
        </div>
      </div>
    </div>
    <h2 class="group-title">Execution</h2>
    <div class="group">
      <div class="field">
        <label for="subagent-concurrency">Max concurrent subagents</label>
        <p class="hint">Workers and verifiers share 1–32 slots across chats. Extra work queues. Default 4.</p>
        <input id="subagent-concurrency" class="control" type="number" min="1" max="32" step="1" data-key="subagentConcurrency" />
      </div>
      <div class="field">
        <label for="orchestration-mode">Scheduling</label>
        <p class="hint">Auto mode follows the task graph's dependencies and starts nodes as soon as their dependencies are accepted. Model mode keeps delegation explicit.</p>
        <select id="orchestration-mode" class="control" data-key="orchestrationMode">
          <option value="model">Model delegates each batch</option>
          <option value="auto">Runtime auto-starts ready nodes</option>
        </select>
      </div>
      <div class="field">
        <label for="background-notifications">Wake for background task updates</label>
        <p class="hint">When a task finishes or pauses, let an idle agent respond. Turn this off to keep the update in the inbox until your next turn.</p>
        <label class="check"><input type="checkbox" id="background-notifications" data-key="backgroundNotifications" /></label>
      </div>
    </div>
    <h2 class="group-title">Agents</h2>
    <p class="group-note">Grants set the maximum for the next spawn. The role’s tools and parent policy can narrow it. A child cannot ask for approval, so calls requiring confirmation are denied.</p>
    <div class="filter-row">
      <label for="subagent-filter">Find a role</label>
      <input class="control" type="search" id="subagent-filter" placeholder="Name or description" data-session-readable />
      <span class="hint" id="subagent-count" role="status"></span>
    </div>
    <div id="subagent-rows"></div>
    <details class="help-fold">
      <summary>How permissions work</summary>
      <p class="group-note">Read-only access is the baseline. Plan readers need <code>ro_plan</code> from the parent. <b>Write files</b> grants tracked edits through <code>write_file</code>, <code>edit_text</code> and <code>edit_ranges</code>. <b>Run tests</b> grants <code>run_shell_test</code>, which can write only in scratch. Subagents cannot use full shell or write plans.</p>
    </details>
  </section>

  <section data-pane="prompts" hidden>
    <h1 class="page-title">Prompts</h1>
    <h2 class="group-title">Edit templates</h2>
    <div class="group">
      <p class="hint" id="prompts-note"></p>
      <div id="pr-wrap">
        <div class="field">
          <label>Comonad blocks</label>
          <p class="hint">Edit each block’s static prefix. Comonad rebuilds its body every turn. The Tools block controls whether any tool definitions are sent. Drag or use the arrows to reorder.</p>
          <div id="pr-list"></div>
        </div>
      </div>
      <div class="row">
        <button class="primary" id="pr-save" type="button" title="Write this layout to settings">Save</button>
        <button class="secondary" id="pr-reset" type="button" title="Reset prefixes; block order returns to the shipped order">Reset to defaults</button>
        <button class="secondary" id="pr-refresh" type="button" title="Read the prompts again">Refresh</button>
      </div>
    </div>
    <h2 class="group-title">Preview this chat</h2>
    <div class="group">
      <div class="field">
        <label>Messages</label>
        <div class="inspect-prompts-pane">
          <p class="hint">Read-only preview of saved settings in send order. Saving a template refreshes this preview. Use Refresh after the chat changes. Compaction and tool-output trimming may shorten the final request. Attachments show metadata only.</p>
          <div id="inspect-prompts-meta" class="inspect-prompts-meta"></div>
          <div id="inspect-prompts-list" class="inspect-message-list" role="list" aria-label="Assembled messages"></div>
          <div class="row">
            <button class="secondary" id="inspect-prompts-refresh" type="button" aria-label="Refresh chat preview" title="Rebuild the message sequence from the current chat">Refresh</button>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section data-pane="mcp" hidden>
    <h1 class="page-title">MCP</h1>
    <div class="group">
      <div class="field">
        <label>Servers</label>
        <p class="hint">Open a server to edit it. Advanced JSON includes extra tool permissions. Saving reloads the active list.</p>
        <div id="mcp-list" class="provider-list"></div>
        <div class="row">
          <button class="secondary" id="mcp-add" type="button">Add server…</button>
        </div>
        <div id="mcp-editor" class="provider-editor" hidden>
          <div class="field">
            <label for="mcp-id">Server name</label>
            <input id="mcp-id" class="control" type="text" spellcheck="false" />
          </div>
          <div class="field">
            <label for="mcp-kind">Transport</label>
            <select id="mcp-kind" class="control">
              <option value="stdio">stdio</option>
              <option value="http">HTTP</option>
            </select>
          </div>
          <div class="field" id="mcp-stdio-fields">
            <label for="mcp-command">Command</label>
            <input id="mcp-command" class="control" type="text" spellcheck="false" />
            <label for="mcp-args">Arguments (one per line)</label>
            <textarea id="mcp-args" class="control" spellcheck="false" rows="3"></textarea>
            <label for="mcp-env">Environment (KEY=value, one per line)</label>
            <textarea id="mcp-env" class="control" spellcheck="false" rows="3"></textarea>
          </div>
          <div class="field" id="mcp-http-fields" hidden>
            <label for="mcp-url">URL</label>
            <input id="mcp-url" class="control" type="text" spellcheck="false" />
            <label for="mcp-headers">Headers (JSON)</label>
            <textarea id="mcp-headers" class="control" spellcheck="false" rows="3"></textarea>
          </div>
          <div class="row">
            <div class="field">
              <label for="mcp-capability">Capability</label>
              <input id="mcp-capability" class="control" type="text" spellcheck="false" placeholder="ro" />
            </div>
            <div class="field">
              <label for="mcp-timeout">Timeout (ms)</label>
              <input id="mcp-timeout" class="control" type="number" min="0" step="1" />
            </div>
          </div>
          <label class="check"><input type="checkbox" id="mcp-enabled" checked /> Enabled</label>
          <div class="row">
            <button class="primary" id="mcp-editor-save" type="button">Save server</button>
            <button class="secondary" id="mcp-editor-cancel" type="button">Close</button>
            <button class="secondary" id="mcp-editor-delete" type="button">Delete</button>
          </div>
        </div>
      </div>
      <details class="help-fold">
        <summary>Advanced JSON</summary>
        <div class="field">
          <label for="mcp">Servers JSON</label>
          <p class="hint">JSON object keyed by server name: { "name": { "command": "npx", "args": ["-y", "server"], "capability": "ro" } }</p>
          <textarea id="mcp" class="control" spellcheck="false" style="min-height:160px"></textarea>
          <div class="row">
            <button class="primary" id="mcp-save" type="button" disabled>Save and reload</button>
            <button class="secondary" id="mcp-reset" type="button">Discard</button>
          </div>
        </div>
      </details>
      <div class="field">
        <label>Running servers</label>
        <p class="hint">Reload retries the saved active servers. Unsaved form changes stay here.</p>
        <div class="table-scroll"><table id="mcp-status"></table></div>
        <div class="row">
          <button class="secondary" id="mcp-reload" type="button">Reload</button>
        </div>
      </div>
    </div>
  </section>

  <section data-pane="plugins" hidden>
    <h1 class="page-title">Plugins</h1>
    <div class="group">
      <div class="field">
        <label>Plugin list</label>
        <p class="hint">Plugin actions use <code>cordis.yml</code> independently of the scope selector. Enable and Disable update the file that declares the plugin. Install updates the User file.</p>
        <div class="plugin-config">
          <div class="plugin-config-head">
            <span class="plugin-config-title">Config files</span>
            <button class="secondary" id="plugins-reload" type="button" title="Re-read the config files and apply only the rows that changed; plugins that did not change keep running">Refresh from config</button>
          </div>
          <dl class="plugin-config-rows">
            <dt>default for built-ins</dt>
            <dd class="mono" id="plugins-target"></dd>
            <dt>user</dt>
            <dd class="mono" id="plugins-user"></dd>
            <dt>workspace</dt>
            <dd class="mono" id="plugins-project"></dd>
          </dl>
        </div>
        <div class="row">
          <button class="secondary" id="plugins-install" type="button" title="Install — copy a plugin into your library and add its entry">Install…</button>
          <span class="hint" id="plugins-note"></span>
        </div>
        <div class="field">
          <label for="skills-index">Skill index in the system prompt</label>
          <p class="hint">Gates the skill metadata index only. <code>$name</code> mentions and the skill tool keep working with it off.</p>
          <label class="check"><input type="checkbox" id="skills-index" data-key="skills" /></label>
        </div>
        <div class="field">
          <label for="load-instructions">Project instructions</label>
          <p class="hint">Load <code>COMONAD.md</code>, <code>AGENTS.md</code> and <code>.comonad/instructions.md</code>.</p>
          <label class="check"><input type="checkbox" id="load-instructions" data-key="instructions" /></label>
        </div>
        <div class="field">
          <label for="load-memory">Agent memory</label>
          <p class="hint">Load agent-owned <code>MEMORY.md</code> into the prompt.</p>
          <label class="check"><input type="checkbox" id="load-memory" data-key="memory" /></label>
        </div>
        <div class="field">
          <label for="checkpoints-on">Checkpoints</label>
          <p class="hint">Journal every file the agent writes. Turning the checkpoints plugin off removes the journal and review commands.</p>
          <label class="check"><input type="checkbox" id="checkpoints-on" data-key="checkpoints" /></label>
        </div>
        <p id="plugin-impact" class="hint"></p>
        <div class="table-scroll"><table id="plugins"></table></div>
        <div class="field" id="pg-detail-wrap" hidden>
          <label id="pg-detail-title">Dependency tree</label>
          <pre id="pg-detail" class="pr-view"></pre>
        </div>
      </div>
    </div>
  </section>

  <section data-pane="tools" hidden>
    <h1 class="page-title">Tools</h1>
    <div class="group">
      <p class="hint" id="tools-note"></p>
      <div id="tl-wrap">
        <div class="field">
          <label>Registered tools</label>
          <p class="hint">Switches edit the selected scope. Availability reflects the current chat’s saved policy. Choose All to reorder the full list.</p>
          <div class="filter-row">
            <label for="tl-filter">Availability</label>
            <select class="control" id="tl-filter" data-session-readable>
              <option value="all">All</option>
              <option value="offered">Offered</option>
              <option value="unavailable">Not offered</option>
            </select>
            <span class="hint" id="tl-count" role="status"></span>
          </div>
          <p class="hint" id="tl-chat"></p>
          <div id="tl-list"></div>
        </div>
      </div>
      <div class="row">
        <button class="primary" id="tl-save" type="button" title="Write this tool layout to settings">Save</button>
        <button class="secondary" id="tl-reset" type="button" title="Turn every tool on and restore alphabetical order">Reset to defaults</button>
        <button class="secondary" id="tl-refresh" type="button" title="Read the tools again">Refresh</button>
      </div>
    </div>
  </section>
  </main>
${assetScripts}
<script nonce="${nonce}" src="${escapeAttribute(options.script)}" data-scope="${scope.defaultScope}" data-folder-open="${scope.folderOpen}" data-trusted="${scope.trusted}" data-user-file="${escapeHtml(scope.userFile)}" data-workspace-file="${escapeHtml(scope.workspaceFile)}" data-session-available="${scope.sessionAvailable ? 'true' : 'false'}" data-session-title="${escapeHtml(scope.sessionTitle ?? '')}"></script>
</body>
</html>`;
}
