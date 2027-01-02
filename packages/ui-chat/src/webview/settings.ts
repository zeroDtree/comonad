// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Comonad settings webview. Tabs over Comonad settings, saved to the scope the selector names.
 */
import { clearFieldError, clearFormErrors, FieldError, readJson, showFieldError } from './settings-validation';
import type { SettingsGuestMessage, SettingsHostMessage } from '../shared/settings-protocol';
import { effortLabel, effortOptions, effortValue } from '../shared/reasoning-options';

declare function acquireVsCodeApi(): {
	postMessage(message: SettingsGuestMessage): void;
	getState(): any;
	setState(state: unknown): void;
};

(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const $ = (id: string): any => document.getElementById(id);

	let state: any = null;
	// The Models tab's probe rows: kept beside state so a wholesale state push never wipes them.
	let providerStatus = [];
	let ready = false;
	const remembered = vscode.getState() || {};
	const migrateTab = (name?: any) => {
		if (name !== 'inspect') {
			return name || 'agent';
		}
		if (remembered.inspect === 'plugins') {
			return 'plugins';
		}
		if (remembered.inspect === 'prompts') {
			return 'prompts';
		}
		return 'policies';
	};
	let activeTab = migrateTab(remembered.tab);
	let inspectPromptsData: any = null;
	let inspectPromptsLoading = false;
	let inspectPromptsRequest = 0;
	let inspectMessageDialog: any = null;
	let inspectMessageDialogOpener: any = null;
	let dirs = { path: '', parent: '', entries: [], error: '' };
	let dirFilter = '';
	let dirsTimer = 0;

	/** The small per-document preference bag: the remembered tab, scope and sidebar width. */
	const store = {
		get: () => vscode.getState() || {},
		set: (patch?: any) => vscode.setState({ ...(vscode.getState() || {}), ...patch }),
	};

	const status = (text?: any, isError?: any) => {
		const node = $('save-status');
		if (!node) {
			return;
		}
		node.textContent = text || '';
		node.hidden = !text;
		node.title = text || '';
		node.dataset.tip = text || '';
		node.classList.toggle('error', Boolean(isError));
	};
	for (const event of ['input', 'change']) {
		document.addEventListener(event, (e) => {
			if (e.target instanceof HTMLElement) {
				clearFieldError(e.target);
			}
		});
	}
	function reportInputError(error: unknown) {
		afterSave = undefined;
		if (error instanceof FieldError) {
			showFieldError(error);
		}
		status(error instanceof Error ? error.message : 'Check this setting and try again.', true);
	}
	// Only the reply to a particular edit may mark it as saved.
	const dirtyEditors = new Set<string>();
	const versions = new Map<string, number>();
	const SAVE_BUTTONS = {
		providers: 'providers-save', provider: 'pe-save', mcp: 'mcp-save', server: 'mcp-editor-save',
		routes: 'routes-save', prompts: 'pr-save', tools: 'tl-save',
	};
	const EDITOR_NAMES = {
		providers: 'Provider JSON', provider: 'Provider', mcp: 'MCP JSON', server: 'MCP server',
		routes: 'Model routes', prompts: 'Prompts', tools: 'Tools',
	};
	const requests = new Map<number, { key?: string; scope: string; revision: number; action: SettingsGuestMessage }>();
	const saving = new Map<string, number>();
	let sequence = 0;
	let lastStatus = 0;
	let sessionRequest = 0;
	let scopeRequest = 0;
	let promptsRequest = 0;
	let promptToolsFocusRequest = 0;
	let promptDirty = false;
	let toolsDirty = false;
	let afterSave: (() => void) | undefined;
	const editorDirty = (key: string) => dirtyEditors.has(key);
	const hasDirtyEditors = () => dirtyEditors.size > 0;
	function markDirty(key: string, dirty = true) {
		if (dirty) {
			afterSave = undefined;
			dirtyEditors.add(key);
		} else {
			dirtyEditors.delete(key);
			if (key === 'providers' || key === 'mcp') {
				clearFieldError($(key));
			}
		}
		versions.set(key, (versions.get(key) || 0) + 1);
		if (key === 'prompts') {
			promptDirty = dirty;
		} else if (key === 'tools') {
			toolsDirty = dirty;
		}
		const button = $(SAVE_BUTTONS[key]);
		if (button) {
			button.disabled = !dirty || saving.has(key);
			button.classList.toggle('is-dirty', dirty);
		}
		if (dirty) {
			status('Unsaved · ' + EDITOR_NAMES[key] + ' · ' + activeScope);
		}
	}

	/** Capture the write scope and the displayed chat identity at the time of the gesture. */
	function post(action: SettingsGuestMessage, key?: string) {
		if (key && saving.has(key)) {
			return;
		}
		if (key === 'mcp' || key === 'providers') {
			try {
				readJson(key, $(key).value);
			} catch (error) {
				reportInputError(error);
				return;
			}
		}
		const scope = ('scope' in action && action.scope) || activeScope;
		const requestId = ++sequence;
		if (action.type === 'selectScope') {
			scopeRequest = requestId;
			sessionRequest = scope === 'session' ? requestId : 0;
		}
		if (action.type === 'inspectPrompts') {
			inspectPromptsRequest = requestId;
		}
		if (action.type === 'prompts') {
			action.scope = scope;
			promptsRequest = requestId;
		}
		if (action.type === 'resetSession' || (scope === 'session' && (action.type === 'saveAgent' || action.type === 'resetSetting'))) {
			if (sessionRequest || !state?.session || state.selectedScope !== 'session') {
				status('Checking which chat is active. Please try again in a moment.', true);
				return;
			}
			action.sessionId = state.session.id;
			action.revision = state.session.revision;
		}
		if (key || ['saveAgent', 'saveSubagents', 'resetSetting', 'resetSession'].includes(action.type)) {
			requests.set(requestId, { key, scope, revision: versions.get(key) || 0, action });
			if (key) {
				saving.set(key, requestId);
				$(SAVE_BUTTONS[key]).disabled = true;
				const reset = $(key + '-reset');
				if (reset) {
					reset.disabled = true;
				}
			}
			lastStatus = requestId;
			status('Saving · ' + scope + '…');
		}
		vscode.postMessage({ ...action, requestId });
	}

	function settleRequest(message: SettingsHostMessage): string | undefined {
		const id = Number(message.requestId);
		const operation = requests.get(id);
		const failed = message.type === 'error';
		if (!operation) {
			if (message.message && (!id || id >= lastStatus)) {
				status(message.message, failed || message.reloadFailed);
			}
			return;
		}
		requests.delete(id);
		const { key, scope, revision, action } = operation;
		const matches = scope === activeScope && (!key || saving.get(key) === id);
		if (key && saving.get(key) === id) {
			saving.delete(key);
			const reset = $(key + '-reset');
			if (reset) {
				reset.disabled = false;
			}
		}
		if (!matches) {
			return;
		}
		const deleted = key === 'server' && serverDraft?.deleting;
		if (key === 'server') {
			$('mcp-editor').inert = false;
			if (failed && serverDraft) {
				$('mcp-id').disabled = Boolean(serverDraft.id);
				serverDraft.sent = undefined;
				serverDraft.deleting = false;
			}
		}
		if (!failed && action.type === 'saveMcp') {
			// A connection error follows a successful file write. Retry from the new disk version.
			acceptMcpWrite(action.json, key);
		}
		if (!failed && (action.type === 'saveProvider' || action.type === 'saveProviders')) {
			acceptProviderWrite(action);
		}
		// A committed delete must stay deleted even if reloading other servers failed.
		// The Reload action is available separately from Save.
		if (failed || (message.reloadFailed && !deleted) || (key && revision !== versions.get(key))) {
			const navigating = Boolean(afterSave);
			afterSave = undefined;
			if (failed && key === 'provider' && revision === versions.get(key) && message.field) {
				const name = String(message.field).replace(/[A-Z]/g, char => '-' + char.toLowerCase());
				const field = name === 'provider' ? 'pe-definition' : 'pe-' + name;
				if ($('provider-editor').contains($(field))) {
					const focus = navigating || document.activeElement === $('pe-save');
					showFieldError(new FieldError(field, String(message.message).split('\n')[0]), focus);
				}
			}
			if (key) {
				$(SAVE_BUTTONS[key]).disabled = !editorDirty(key);
			}
			if (id >= lastStatus) {
				status(failed || message.reloadFailed ? message.message : 'Earlier changes saved. New edits are unsaved.', failed || message.reloadFailed);
			}
			return;
		}
		if (key) {
			markDirty(key, false);
			if (key === 'provider') {
				setProviderEditorDirty(false);
			}
			if (key === 'server' || key === 'mcp') {
				closeMcpEditor();
				renderReadOnly();
			}
			if (key === 'providers' || key === 'provider') {
				renderModels();
			}
		}
		if (id >= lastStatus) {
			status(hasDirtyEditors() ? 'Other changes are unsaved.' : message.message || 'Saved · ' + scope, message.reloadFailed);
		}
		if (key && afterSave) {
			queueMicrotask(saveNextEditor);
		}
		return key;
	}

	/** Native dialogs trap focus, restore the opener and make Escape the safe choice. */
	function ask(title: string, detail: string, choices: [string, () => void][], cancel = 'Cancel') {
		if (document.querySelector('dialog.settings-decision[open]')) {
			return;
		}
		const dialog = document.createElement('dialog');
		dialog.className = 'settings-decision';
		dialog.setAttribute('aria-labelledby', 'decision-title');
		dialog.setAttribute('aria-describedby', 'decision-detail');
		const heading = document.createElement('h3');
		heading.id = 'decision-title';
		heading.textContent = title;
		const copy = document.createElement('p');
		copy.id = 'decision-detail';
		copy.textContent = detail;
		const actions = document.createElement('div');
		actions.className = 'actions';
		const stay = document.createElement('button');
		stay.type = 'button';
		stay.className = 'secondary';
		stay.textContent = cancel;
		stay.autofocus = true;
		const cancelDecision = () => {
			// Cancelling a second confirmation during Save and continue should
			// keep the next manual save on this page.
			afterSave = undefined;
		};
		dialog.oncancel = cancelDecision;
		stay.onclick = () => {
			cancelDecision();
			dialog.close();
		};
		choices.forEach(([label, run], index) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = index ? 'secondary' : 'primary';
			button.textContent = label;
			button.onclick = () => {
				dialog.close();
				run();
			};
			actions.append(button);
		});
		actions.append(stay);
		dialog.append(heading, copy, actions);
		document.body.append(dialog);
		dialog.onclose = () => dialog.remove();
		dialog.showModal();
	}

	function saveNextEditor() {
		if (!afterSave) {
			return;
		}
		const key = dirtyEditors.values().next().value;
		if (!key) {
			const next = afterSave;
			afterSave = undefined;
			next();
		} else if (!saving.has(key)) {
			$(SAVE_BUTTONS[key]).click();
		}
	}

	function guardNavigation(next: () => void) {
		if (!hasDirtyEditors()) {
			next();
			return;
		}
		const labels = [...dirtyEditors].map((key) => EDITOR_NAMES[key]).join(', ');
		const choices: [string, () => void][] = [['Save and continue', () => {
			afterSave = next;
			saveNextEditor();
		}]];
		if (!saving.size) {
			choices.push(['Discard changes', () => {
				afterSave = undefined;
				for (const key of [...dirtyEditors]) {
					markDirty(key, false);
				}
				closeProviderEditor();
				closeMcpEditor();
				closePromptDialog();
				if (promptsData) {
					acceptPrompts(promptsData);
				}
				renderActive();
				status('Changes discarded.');
				next();
			}]);
		}
		ask('Unsaved changes', labels + ' · ' + SCOPE_TITLES[activeScope], choices, 'Keep editing');
	}

	// The scope selector names where a write lands.
	const SCOPE_HINTS = {
		user: 'Changes apply globally and become the default for every workspace.',
		workspace: 'Applies only to this workspace. Provider entries override matching ids; other user providers remain visible.',
		session: 'Applies only to this chat. New chats start from User/Workspace.',
	};
	const SCOPE_TITLES = {
		user: 'User — global defaults for every workspace',
		workspace: 'Workspace — this workspace only',
		session: 'Session — this chat only',
	};
	const SESSION_TABS = new Set(['agent', 'policies', 'models']);
	const scopeLocks: Array<() => void> = [];
	const SESSION_MODEL_CONTROLS = new Set(['model-provider', 'model', 'model-refresh', 'reasoning-effort', 'context-window']);
	// The extension's first-paint answers: a fresh panel starts where the extension says, while a live
	// webview's remembered pick still wins. The paths let the first paint name the right file before
	// the state push arrives.
	const askedScope = document.querySelector('script[data-scope]');
	const askedFiles = {
		user: (askedScope && askedScope.dataset.userFile) || '',
		workspace: (askedScope && askedScope.dataset.workspaceFile) || '',
	};
	let activeScope = (vscode.getState() || {}).settingsScope || (askedScope && askedScope.dataset.scope) || 'user';
	let scopeInfo = {
		folderOpen: Boolean(askedScope && askedScope.dataset.folderOpen === 'true'),
		trusted: Boolean(askedScope && askedScope.dataset.trusted === 'true'),
		sessionAvailable: Boolean(askedScope && askedScope.dataset.sessionAvailable === 'true'),
		sessionTitle: (askedScope && askedScope.dataset.sessionTitle) || '',
	};
	const scopeAvailable = (scope?: any) =>
		scope === 'user' ||
		(scope === 'workspace' && Boolean(scopeInfo.folderOpen && scopeInfo.trusted)) ||
		(scope === 'session' && Boolean(scopeInfo.sessionAvailable));
	const scopeFile = (scope?: any) => {
		if (scope === 'session') {
			return '';
		}
		const files = (state && state.settingsFiles) || askedFiles;
		return scope === 'user' ? files.user || '~/.comonad/settings.json' : files.workspace || '';
	};

	/* ------------------------------------------------------------- scope selector */

	/**
	 * Redraws the scope controls for the current `activeScope` and `activeTab`. This has no scope
	 * side effects; `showTab()` calls it after every tab change so the Session button stays in sync.
	 */
	function syncScopeControls() {
		for (const button of document.querySelectorAll('#scope-tabs .scope-tab')) {
			const name = button.dataset.scope;
			const on = name === activeScope;
			const available = scopeAvailable(name);
			button.classList.toggle('is-on', on);
			button.setAttribute('aria-checked', String(on));
			button.tabIndex = on ? 0 : -1;
			button.disabled = !available;
			let tip = SCOPE_TITLES[name] + ' — ' + SCOPE_HINTS[name];
			if (!available) {
				tip =
					name === 'session'
						? scopeInfo.sessionAvailable
							? 'Session scope can edit Agent, Policies, and the model defaults on Models.'
							: 'Open a chat to use Session settings.'
						: scopeInfo.folderOpen
							? 'Trust this workspace to use workspace settings.'
							: 'Open a folder to use workspace settings.';
			}
			button.title = tip;
			button.dataset.tip = tip;
		}
		// Session can open every tab. Shared pages stay visible and read-only.
		for (const tab of document.querySelectorAll('#tabs .tab')) {
			if (!tab.dataset.baseTitle) {
				tab.dataset.baseTitle = tab.title;
			}
			tab.disabled = false;
			tab.classList.remove('is-scope-disabled');
			tab.title =
				activeScope === 'session' && !SESSION_TABS.has(tab.dataset.tab)
					? 'Shared across chats — this page is read-only in Session scope.'
					: tab.dataset.baseTitle;
		}
		const path = $('scope-path');
		const file = scopeFile(activeScope);
		path.title = file ? 'Open ' + file + ' in the editor' : 'Session settings are stored in this chat — no settings file.';
		path.dataset.tip = path.title;
		path.disabled = !file;
		path.setAttribute('aria-label', file ? 'Open ' + file + ' in the editor' : 'No settings file for this session');
		const reset = $('session-reset');
		if (reset) {
			reset.hidden = activeScope !== 'session' || !state?.session?.overrides?.length;
		}
		const overrides = $('session-overrides');
		if (overrides) {
			const keys = (state && state.session && state.session.overrides) || [];
			overrides.hidden = activeScope !== 'session' || !keys.length;
			overrides.textContent = keys.length + (keys.length === 1 ? ' override' : ' overrides');
		}
	}

	/**
	 * Draws the selector for one scope and remembers it. `validate` is what a state push uses: a
	 * persisted workspace scope falls back to User when the window has no trusted folder.
	 */
	function showScope(scope?: any, validate?: any, render = true) {
		if (scope !== 'user' && scope !== 'workspace' && scope !== 'session') {
			scope = 'user';
		}
		const fallback = scopeInfo.folderOpen && scopeInfo.trusted ? 'workspace' : 'user';
		if (validate && !scopeAvailable(scope)) {
			scope = fallback;
		}
		if (scope !== activeScope && hasDirtyEditors()) {
			guardNavigation(() => showScope(scope, validate));
			return;
		}
		const previous = activeScope;
		if (previous !== scope) {
			releaseScopeLocks();
			dismissModelMenus();
		}
		activeScope = scope;
		store.set({ settingsScope: scope });
		if (previous !== scope || (state && !ready && state.selectedScope !== scope && !scopeRequest)) {
			post({ type: 'selectScope', scope });
		}
		if (state && previous !== scope) {
			closeProviderEditor();
			closeMcpEditor();
			closePromptDialog();
			promptLayout = null;
			promptsData = null;
			if (activeTab === 'prompts' || activeTab === 'tools') {
				post({ type: 'prompts', scope });
			}
			status('');
		}
		// Keep scope navigation usable even if an extension host takes a long time to reply.
		for (const element of document.querySelectorAll<HTMLElement>('#scope-info, section[data-pane]')) {
			element.inert = Boolean(sessionRequest);
		}
		$('content').setAttribute('aria-busy', String(Boolean(sessionRequest)));
		if (sessionRequest) {
			status('Checking active chat…');
		}
		syncScopeControls();
		if (render && state && previous !== scope) {
			renderActive();
			decorateFields();
		}
	}

	const scopeButtons = [...document.querySelectorAll('#scope-tabs .scope-tab')];
	for (const [index, button] of scopeButtons.entries()) {
		button.addEventListener('click', () => showScope(button.dataset.scope, true));
		button.addEventListener('keydown', (event?: any) => {
			let direction = 0;
			if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
				direction = 1;
			} else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
				direction = -1;
			} else {
				return;
			}
			event.preventDefault();
			for (let offset = 1; offset < scopeButtons.length; offset++) {
				const next = scopeButtons[(index + direction * offset + scopeButtons.length) % scopeButtons.length];
				if (!next.disabled) {
					next.focus();
					next.click();
					break;
				}
			}
		});
	}
	$('scope-path').addEventListener('click', () => {
		if (activeScope === 'session') {
			return;
		}
		post({ type: 'openConfig', scope: activeScope });
	});
	const sessionReset = $('session-reset');
	if (sessionReset) {
		sessionReset.addEventListener('click', () => {
			const chat = state?.session;
			if (!chat?.overrides?.length || sessionRequest) {
				return;
			}
			ask('Clear settings overrides for “' + chat.title + '”?',
				chat.overrides.join(', ') + '. The chat and its files will be kept.',
				[['Clear overrides', () => {
					if (state?.session?.id === chat.id && state.session.revision === chat.revision) {
						post({ type: 'resetSession' });
					} else {
						status('The chat changed. Review its settings before clearing overrides.', true);
					}
				}]]);
		});
	}
	showScope(activeScope, false);

	/* ------------------------------------------------------------------ tabs */

	const paneScroll = new Map<string, number>();
	function rememberPaneScroll() {
		if (ready && searchResults?.hidden) {
			paneScroll.set(activeTab, $('content').scrollTop);
		}
	}

	function showTab(name?: any, initial = false) {
		name = migrateTab(name);
		if (!document.querySelector('.tab[data-tab="' + name + '"]')) {
			name = 'agent';
		}
		if (name !== activeTab && hasDirtyEditors()) {
			guardNavigation(() => showTab(name));
			return;
		}
		rememberPaneScroll();
		dismissModelMenus();
		// A row's sheet belongs to the Prompts or Tools tab; leaving the tab puts it away. The
		// assembled message sheet belongs to Prompts → Messages and must not survive a page switch.
		closePromptDialog();
		closeInspectMessageDialog();
		activeTab = name;
		vscode.setState({ ...(vscode.getState() || {}), tab: name });
		if (activeScope === 'session' && !SESSION_TABS.has(name)) {
			status('This page is shared across chats — Session scope is read-only here.', false);
		}
		syncScopeControls();
		for (const tab of document.querySelectorAll('.tab')) {
			const on = tab.dataset.tab === name;
			tab.classList.toggle('is-on', on);
			tab.setAttribute('aria-selected', String(on));
			tab.tabIndex = on ? 0 : -1;
		}
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			pane.setAttribute('role', 'tabpanel');
			pane.id = 'pane-' + pane.dataset.pane;
			pane.setAttribute('aria-labelledby', 'tab-' + pane.dataset.pane);
			pane.hidden = pane.dataset.pane !== name;
		}
		if (name === 'prompts') {
			post({ type: 'prompts' });
			requestInspectPrompts();
		}
		if (name === 'tools') {
			post({ type: 'prompts' });
		}
		if (name === 'models' && !initial) {
			// The host already started a probe in response to ready.
			post({ type: 'probeProviders' });
		}
		// Only the tab on screen is drawn — the pushes that landed while it was hidden are cached, and
		// this is where the cache is spent.
		renderActive();
		decorateFields();
		// A query keeps its results view across tab clicks; clearing it is handled by the tab listener.
		applySearch();
		if (searchResults?.hidden) {
			$('content').scrollTop = paneScroll.get(activeTab) || 0;
		}
	}

	const tabButtons = [...document.querySelectorAll('.tab')];
	for (const tab of tabButtons) {
		tab.setAttribute('aria-label', tab.querySelector('.tab-label')?.textContent || tab.dataset.tab);
		tab.addEventListener('click', () => {
			const open = () => {
				resetSearch();
				showTab(tab.dataset.tab);
				tab.focus();
			};
			if (tab.dataset.tab !== activeTab) {
				guardNavigation(open);
			} else {
				open();
			}
		});
		tab.addEventListener('keydown', (event?: any) => {
			const current = tabButtons.indexOf(tab);
			let next = current;
			if (event.key === 'ArrowDown') {
				next = (current + 1) % tabButtons.length;
			} else if (event.key === 'ArrowUp') {
				next = (current - 1 + tabButtons.length) % tabButtons.length;
			} else if (event.key === 'Home') {
				next = 0;
			} else if (event.key === 'End') {
				next = tabButtons.length - 1;
			} else {
				return;
			}
			event.preventDefault();
			tabButtons[next].focus();
			tabButtons[next].click();
		});
	}

	/* ------------------------------------------------------------------ sidebar width */

	// The sidebar fits its longest tab label by default (CSS `#side` max-content); dragging the
	// sash records a manual width over that, and past the minimum it becomes an icon rail.
	// Double-click (or Home/End on the focused sash) toggles the rail. `sideWidth === null` means
	// auto; the choice lives in the webview state beside the active tab, so it survives a reload.
	// Older state saved a fixed `sideWidth` before `sideMode` existed, so it starts auto again.
	const SIDE_RAIL = 52;
	const SIDE_MIN = 132;
	const SIDE_MAX = 380;
	if (typeof ResizeObserver !== 'undefined') {
		new ResizeObserver(() => {
			const height = $('scope-bar').getBoundingClientRect().height;
			$('content').style.setProperty('--scope-height', height + 12 + 'px');
		}).observe($('scope-bar'));
	}
	const side = $('side');
	const resizer = $('side-resizer');
	const search = $('search');
	const compactSearch = $('compact-search');
	const searchOpener = $('open-search');
	const searchCloser = $('close-search');
	const narrowSide = () => window.innerWidth <= 600;
	const clampSide = (value?: any) => Math.max(SIDE_MIN, Math.min(SIDE_MAX, value));
	const savedSide = vscode.getState() || {};
	let sideWidth =
		savedSide.sideMode === 'manual' && Number.isFinite(Number(savedSide.sideWidth))
			? clampSide(Number(savedSide.sideWidth))
			: null;
	let sideCompact = Boolean(savedSide.sideCompact);
	function setCompactSearch(open: boolean) {
		if (!compactSearch || !search) {
			return;
		}
		compactSearch.hidden = !open;
		searchOpener.setAttribute('aria-expanded', String(open));
		if (open && search.parentNode !== compactSearch) {
			compactSearch.insertBefore(search, searchCloser);
		} else if (!open && search.parentNode === compactSearch) {
			side.insertBefore(search, $('tabs'));
		}
	}
	const applySide = (persist?: any) => {
		if (!side || !resizer) {
			return;
		}
		const compact = sideCompact || narrowSide();
		side.classList.toggle('compact', compact);
		side.style.width = compact ? SIDE_RAIL + 'px' : sideWidth === null ? '' : sideWidth + 'px';
		const focused = document.activeElement === search;
		setCompactSearch(compact && (focused || Boolean(search?.value.trim())));
		if (focused) {
			search.focus({ preventScroll: true });
		}
		resizer.hidden = narrowSide();
		resizer.setAttribute('aria-valuenow', String(compact ? SIDE_RAIL : Math.round(side.getBoundingClientRect().width) || SIDE_MIN));
		resizer.setAttribute('aria-valuemin', String(SIDE_RAIL));
		resizer.setAttribute('aria-valuemax', String(SIDE_MAX));
		if (persist) {
			store.set({ sideWidth, sideMode: sideWidth === null ? 'auto' : 'manual', sideCompact });
		}
	};
	applySide(false);
	window.addEventListener('resize', () => applySide(false));
	if (side && resizer) {
		let drag: any = null;
		const end = (event?: any) => {
			if (drag === null) {
				return;
			}
			drag = null;
			document.body.classList.remove('resizing');
			if (resizer.hasPointerCapture?.(event.pointerId)) {
				resizer.releasePointerCapture(event.pointerId);
			}
			applySide(true);
		};
		resizer.addEventListener('pointerdown', (event?: any) => {
			if (event.button !== 0) {
				return;
			}
			drag = event.pointerId;
			resizer.setPointerCapture?.(event.pointerId);
			document.body.classList.add('resizing');
			event.preventDefault();
		});
		resizer.addEventListener('pointermove', (event?: any) => {
			if (drag === null) {
				return;
			}
			const width = event.clientX - side.getBoundingClientRect().left;
			if (width < SIDE_MIN - 12) {
				sideCompact = true;
			} else {
				sideCompact = false;
				sideWidth = clampSide(width);
			}
			applySide(false);
		});
		resizer.addEventListener('pointerup', end);
		resizer.addEventListener('pointercancel', end);
		resizer.addEventListener('dblclick', () => {
			sideCompact = !sideCompact;
			applySide(true);
		});
		resizer.addEventListener('keydown', (event?: any) => {
			const current = () =>
				sideWidth === null ? Math.round(side.getBoundingClientRect().width) || SIDE_MIN : sideWidth;
			if (event.key === 'ArrowLeft') {
				if (sideCompact) {
					return;
				}
				if (current() <= SIDE_MIN) {
					sideCompact = true;
				} else {
					sideWidth = clampSide(current() - 12);
				}
			} else if (event.key === 'ArrowRight') {
				if (sideCompact) {
					sideCompact = false;
				} else {
					sideWidth = clampSide(current() + 12);
				}
			} else if (event.key === 'Home') {
				sideCompact = true;
			} else if (event.key === 'End') {
				sideCompact = false;
				sideWidth = SIDE_MAX;
			} else {
				return;
			}
			event.preventDefault();
			applySide(true);
		});
	}

	/* ------------------------------------------------------------------ search */

	// The sidebar search is a real settings search: it indexes every pane, then swaps the page for a
	// grouped result list. A blank query restores the remembered tab.
	const searchResults = $('search-results');
	const searchResultsList = $('search-results-list');
	let searchIndex = [];

	const plainText = (value?: any) => String(value ?? '').replace(/\s+/g, ' ').trim();

	function tabLabelOf(pane?: any) {
		const tab = document.querySelector('.tab[data-tab="' + pane + '"]');
		const label = tab && tab.querySelector('.tab-label');
		return label ? plainText(label.textContent) : pane;
	}

	function groupTitleOf(field?: any) {
		const group = field.closest('.group');
		const title = group && group.previousElementSibling;
		return title && title.classList.contains('group-title') ? plainText(title.textContent) : '';
	}

	// Index labels and help copy, never rendered previews, credentials or input values.
	const paneAliases = {
		models: '模型 服务商 提供商', policies: '策略 权限', agent: '代理 智能体', ui: '界面',
		prompts: '提示词 系统提示', plugins: '插件', tools: '工具', subagents: '子代理 子智能体', mcp: '服务器',
	};
	const fieldAliases = {
		timeout: '超时 命令超时', wd: '目录 工作目录', model: '默认模型', 'context-window': '上下文窗口',
		'reasoning-effort': '推理强度', context: '模型收到的内容', display: '聊天显示 消息显示',
		'pe-id': '服务商标识', 'pe-base': '端点 地址', 'pe-key-source': '密钥 API key',
		'pe-key-env': '环境变量 密钥', 'sandbox-mode': '沙箱', approval: '审批 确认', mode: '工作模式',
		network: '网络访问', 'rules-deny': '拒绝 禁止', 'rules-allow': '允许', 'rules-ask': '询问',
	};
	function buildSearchIndex() {
		searchIndex = [];
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			const paneName = pane.dataset.pane || '';
			const tab = tabLabelOf(paneName);
			for (const field of pane.querySelectorAll('.field')) {
				const labels = field.querySelectorAll(':scope > label:not(.check), :scope > .row > .route-label');
				const group = groupTitleOf(field);
				const hint = plainText(field.querySelector(':scope > .hint')?.textContent);
				for (const title of labels) {
					const label = plainText(title.textContent);
					if (!label) {
						continue;
					}
					const id = (title.getAttribute('for') || '').replace(/-search$/, '');
					const key = id && $(id)?.dataset.key;
					searchIndex.push({
						pane: paneName,
						tab,
						group,
						label,
						id,
						element: field,
						text: [label, id, key, tab, group, hint, paneAliases[paneName], fieldAliases[id]].filter(Boolean).join(' ').toLowerCase(),
					});
				}
			}
			// Agent grant cards are repeated settings rows, not `.field` blocks.
			for (const card of pane.querySelectorAll('#subagent-rows .subagent-card')) {
				const name = card.querySelector('.subagent-name');
				const label = name ? plainText(name.textContent) : '';
				if (!label) {
					continue;
				}
				searchIndex.push({
					pane: paneName,
					tab,
					group: 'Agents',
					label,
					element: card,
					text: plainText(card.textContent).toLowerCase(),
				});
			}
		}
	}

	function setPanesVisible(name?: any) {
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			pane.hidden = pane.dataset.pane !== name;
		}
	}

	function searchResultButton(item?: any) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'search-result';
		const title = document.createElement('span');
		title.className = 'search-result-title';
		title.textContent = item.label;
		const meta = document.createElement('span');
		meta.className = 'search-result-meta';
		meta.textContent = [item.tab, item.group].filter(Boolean).join(' · ');
		button.append(title, meta);
		const hint = item.element.querySelector(':scope > .hint');
		if (hint && hint.textContent.trim()) {
			const line = document.createElement('span');
			line.className = 'search-result-hint';
			line.textContent = plainText(hint.textContent);
			button.append(line);
		}
		button.addEventListener('click', () => openSearchResult(item));
		return button;
	}

	function renderSearchResults(query?: any) {
		buildSearchIndex();
		searchResultsList.innerHTML = '';
		const terms = query.split(/\s+/);
		const matches = searchIndex.filter((item?: any) => terms.every((term) => item.text.includes(term)));
		$('search-count').textContent = String(matches.length);
		if (!matches.length) {
			const empty = document.createElement('p');
			empty.className = 'hint search-empty';
			empty.textContent = 'No settings match.';
			searchResultsList.append(empty);
			return;
		}
		let groupKey = '';
		for (const item of matches) {
			const nextKey = item.tab + '\u0000' + item.group;
			if (nextKey !== groupKey) {
				groupKey = nextKey;
				const heading = document.createElement('h2');
				heading.className = 'group-title search-result-group';
				heading.textContent = [item.tab, item.group].filter(Boolean).join(' · ');
				searchResultsList.append(heading);
			}
			searchResultsList.append(searchResultButton(item));
		}
	}

	function resetSearch() {
		if (search) {
			search.value = '';
		}
		setCompactSearch(false);
	}

	function closeSearch() {
		resetSearch();
		applySearch();
		if (side.classList.contains('compact')) {
			searchOpener.focus();
		} else {
			$('tab-' + activeTab)?.focus();
		}
	}

	function focusSearch() {
		if (side.classList.contains('compact')) {
			setCompactSearch(true);
		}
		dismissModelMenus();
		search.focus();
		search.select();
	}

	function locateSearchResult(item: any) {
		if (item.pane !== activeTab || !searchResults.hidden) {
			return;
		}
		let target = item.element.isConnected
			? item.element
			: [...document.querySelectorAll('#subagent-rows .subagent-card')].find(
					(card?: any) => plainText(card.querySelector('.subagent-name')?.textContent) === item.label,
				);
		if (!target) {
			return;
		}
		if (target.classList.contains('subagent-card') && target.hidden) {
			$('subagent-filter').value = '';
			filterRoles();
		}
		let control = item.id && $(item.id);
		// Some fields belong to an instance editor. Only open it when the resource is unambiguous.
		if (target.closest('#provider-editor[hidden]')) {
			const providers = scopedProviders();
			if (activeScope !== 'session' && providers.length === 1) {
				openProviderEditor(providers[0].id);
			} else {
				target = $('provider-list').closest('.field');
				control = $('provider-list').querySelector('.provider-list-row[role="button"]') || $('providers-add');
				status(activeScope === 'session' ? 'Choose User or Workspace to edit providers.' :
					'Choose a provider to view ' + item.label + '.');
			}
		}
		if (target.closest('#mcp-editor[hidden]')) {
			const servers = Object.keys(mcpServersOf());
			if (activeScope !== 'session' && servers.length === 1) {
				openMcpEditor(servers[0]);
			} else {
				target = $('mcp-list').closest('.field');
				control = $('mcp-list').querySelector('button.provider-list-row') || $('mcp-add');
				status(activeScope === 'session' ? 'Choose User or Workspace to edit MCP servers.' :
					'Choose a server to view ' + item.label + '.');
			}
		}
		if (target.closest('#mcp-http-fields[hidden], #mcp-stdio-fields[hidden]')) {
			control = $('mcp-kind');
			target = control.closest('.field');
			status('This field depends on the server transport. Review it before making changes.');
		}
		if (target.closest('[hidden]')) {
			target = $('pane-' + item.pane);
			control = null;
		}
		for (let fold = target.closest('details'); fold; fold = fold.parentElement?.closest('details')) {
			fold.open = true;
		}
		control = control?._combo?.input || control || target.querySelector('input, select, textarea, button');
		target.scrollIntoView({ block: 'center' });
		target.classList.add('is-search-hit');
		setTimeout(() => target.classList.remove('is-search-hit'), 1600);
		if (control && !control.disabled && control.getClientRects().length) {
			control.focus({ preventScroll: true });
		} else {
			target.tabIndex = -1;
			target.focus({ preventScroll: true });
		}
	}

	function openSearchResult(item?: any) {
		guardNavigation(() => {
			resetSearch();
			showTab(item.pane);
			requestAnimationFrame(() => locateSearchResult(item));
		});
	}

	function applySearch() {
		if (!search || !searchResults || !searchResultsList) {
			return;
		}
		const query = search.value.trim().toLowerCase();
		if (!query) {
			const restore = !searchResults.hidden;
			searchResults.hidden = true;
			setPanesVisible(activeTab);
			if (restore) {
				$('content').scrollTop = paneScroll.get(activeTab) || 0;
			}
			return;
		}
		rememberPaneScroll();
		searchResults.hidden = false;
		setPanesVisible('');
		renderSearchResults(query);
	}

	/**
	 * The form's visual template: classify direct short controls for the two-column row, and connect
	 * each visible hint with its control for assistive technology. Textareas stay vertical.
	 */
	let fieldSeq = 0;
	function decorateFields() {
		for (const field of document.querySelectorAll('#content section[data-pane]:not([hidden]) .field')) {
			if (!field.closest('.budget-grid')) {
				const rows = [...field.querySelectorAll(':scope > .row')];
				const structural = Boolean(
					field.querySelector(
						':scope > #pr-wrap, :scope > #tl-wrap, :scope > .provider-list, :scope > .table-scroll, :scope > table, :scope > .plugin-config, :scope > dl',
					),
				);
				const actionOnlyRow = rows.find(
					(row?: any) => row.querySelector('button') && !row.querySelector('input, select, textarea'),
				);
				const directControl = field.querySelector(
					':scope > select.control, :scope > input.control, :scope > label.check, :scope > button',
				);
				const stack =
					Boolean(field.querySelector(':scope > textarea.control')) ||
					structural ||
					rows.some((row?: any) => row.querySelector('input, select, textarea'));
				field.classList.toggle('field--stack', stack);
				field.classList.toggle('field--row', !stack && Boolean(directControl || actionOnlyRow));
				field.classList.toggle('field--actions', Boolean(actionOnlyRow));
			}
			const hint = field.querySelector(':scope > .hint');
			if (hint) {
				if (!hint.id) {
					hint.id = 'field-hint-' + ++fieldSeq;
				}
				for (const control of field.querySelectorAll('input, select, textarea')) {
					if (!control.getAttribute('aria-describedby')) {
						control.setAttribute('aria-describedby', hint.id);
					}
				}
			}
		}
	}

	if (search) {
		searchOpener.addEventListener('click', () => compactSearch.hidden ? focusSearch() : closeSearch());
		searchCloser.addEventListener('click', closeSearch);
		search.addEventListener('input', () => {
			applySearch();
			if (!searchResults.hidden) {
				$('content').scrollTop = 0;
			}
		});
		search.addEventListener('keydown', (event?: any) => {
			if (event.isComposing || event.keyCode === 229) {
				return;
			}
			if ((event.key === 'ArrowDown' || event.key === 'Enter') && !searchResults.hidden) {
				event.preventDefault();
				searchResultsList.querySelector('button')?.focus();
			}
		});
		document.addEventListener('keydown', (event?: any) => {
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector('dialog[open]')) {
				return;
			}
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
				event.preventDefault();
				focusSearch();
			} else if (event.key === 'Escape' && (!searchResults.hidden || document.activeElement === search)) {
				event.preventDefault();
				closeSearch();
			}
		});
	}
	/* ------------------------------------------------------------------ form */

	/** The short display name of a settings choice: the part before " — ". */
	function choiceName(label?: any) {
		const text = String(label ?? '');
		const [name] = text.split(' — ');
		return (name || text).trim();
	}

	// `label — detail` pairs stay complete in `option.title`; callers that need the short form
	// choose it explicitly, so model/provider labels are never truncated.
	function option(items?: any, current?: any) {
		const option = document.createElement('option');
		option.value = items[0];
		option.textContent = items[1];
		option.selected = items[0] === current;
		return option;
	}

	/** A field the user is in is left alone: a state push can land in the middle of a keystroke. */
	function put(node?: any, value?: any) {
		const wanted = String(value ?? '');
		if (node && document.activeElement !== node && node.value !== wanted) {
			node.value = wanted;
		}
	}

	function fillSelect(node?: any, items?: any, current?: any) {
		if (!node || document.activeElement === node) {
			return;
		}
		if (!node.options) {
			return;
		}
		const signature = JSON.stringify(items);
		if (node._items === signature && node.value === current) {
			return;
		}
		node._items = signature;
		node.innerHTML = '';
		for (const entry of Object.entries(items || {})) {
			const optionNode = option(entry, current);
			optionNode.textContent = choiceName(entry[1]);
			optionNode.title = String(entry[1] ?? '');
			node.append(optionNode);
		}
		if (current !== undefined && node.value !== current) {
			node.append(option([current, current], current));
		}
		// The closed control names only the short value; the full text stays in its tooltip.
		const selected = node.options ? node.options[node.selectedIndex] : undefined;
		node.title = selected ? String(selected.title || selected.textContent || '') : '';
	}

	/** On a host with no OS sandbox the confined modes stay visible but cannot be chosen. */
	function lockSandboxSelect(node?: any, locked?: any) {
		if (!node || !node.options) {
			return;
		}
		for (const optionNode of Array.from(node.options) as Array<{ value: string; disabled: boolean; title: string }>) {
			const confined = optionNode.value !== 'no-sandbox';
			optionNode.disabled = Boolean(locked && confined);
			if (optionNode.disabled) {
				optionNode.title = 'This host has no OS sandbox, so only No sandbox can be used.';
			} else {
				optionNode.title = state.labels.sandboxes?.[optionNode.value] ?? optionNode.value;
			}
		}
		if (locked && node.value !== 'no-sandbox') {
			node.value = 'no-sandbox';
		}
	}

	/** Unique providers behind the model choices, in first-appearance order. */
	function providersIn(models?: any) {
		const rows = [];
		const seen = new Set();
		for (const m of models || []) {
			if (!m || !m.id || m.id === 'auto') {
				continue;
			}
			const entryId = m.id.split(':')[0];
			if (!entryId || seen.has(entryId)) {
				continue;
			}
			seen.add(entryId);
			const name = m.providerLabel || entryId;
			rows.push({ id: entryId, label: m.definitionId && entryId !== m.definitionId ? name + ' (' + entryId + ')' : name });
		}
		return rows;
	}

	/** The model id behind a choice: `modelId` when present, else the part after the provider. */
	function modelIdOf(m?: any) {
		if (!m) {
			return '';
		}
		if (typeof m.modelId === 'string' && m.modelId) {
			return m.modelId;
		}
		const ref = String(m.id || '');
		const colon = ref.indexOf(':');
		return colon >= 0 ? ref.slice(colon + 1) : ref;
	}

	/** A model option's text: its display name, the id when they differ, then the key/base hint. */
	function modelOptionText(m?: any) {
		const entryId = String(m.id || '').split(':')[0] || '';
		const id = modelIdOf(m);
		let text = String(m.description || '').replace(/https?:\/\/\S+/g, '');
		if (entryId) {
			text = text.replace(new RegExp('^' + entryId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' · '), '');
		}
		if (id && text.indexOf(id + ' · ') === 0) {
			text = text.slice(id.length + 3);
		} else if (id && text === id) {
			text = '';
		}
		text = text.replace(/\s*·\s*·\s*/g, ' · ').replace(/^\s*·\s*/, '').replace(/\s+$/, '');
		const label = String(m.label || '').trim() || id || String(m.id || '');
		const head = label && id && label !== id ? label + ' — ' + id : label || id;
		return text ? head + ' · ' + text : head;
	}

	let modelComboSeq = 0;
	function dismissModelMenus(except?: HTMLSelectElement) {
		for (const select of document.querySelectorAll('.model-combo-native')) {
			if (select !== except) {
				closeModelCombo(select);
			}
		}
	}
	function positionModelMenu(combo: any) {
		const rect = combo.wrap.getBoundingClientRect();
		const below = window.innerHeight - rect.bottom - 8;
		const above = rect.top - $('scope-bar').getBoundingClientRect().bottom - 8;
		const up = below < 200 && above > below;
		combo.menu.classList.toggle('opens-up', up);
		combo.menu.style.maxHeight = Math.max(52, Math.min(260, up ? above : below)) + 'px';
	}

	/** The text a closed combobox shows: the selected option's display name. */
	function selectedModelText(select?: any) {
		if (!select || !select.options || select.selectedIndex < 0) {
			return '';
		}
		const selected = select.options[select.selectedIndex];
		return selected ? String(selected.textContent || selected.value || '') : '';
	}

	/** The structured rows behind a model select, falling back to its options for older pushes. */
	function modelComboRows(select?: any) {
		if (Array.isArray(select._modelChoices) && select._modelChoices.length) {
			return select._modelChoices;
		}
		return Array.from((select && select.options) || []).map((row?: any) => ({
			id: String(row.value || ''),
			modelId: modelIdOf({ id: String(row.value || '') }),
			label: String(row.textContent || row.value || ''),
		}));
	}

	/** Every whitespace token must appear in the label, id or hint: "deepseek flash" works. */
	function modelComboMatches(row?: any, query?: any) {
		if (!query) {
			return true;
		}
		const haystack = [row.label, row.modelId, row.providerLabel, row.description, row.id]
			.filter(Boolean)
			.join(' ')
			.toLowerCase();
		return query
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean)
			.every((token?: any) => haystack.includes(token));
	}

	function setModelComboActive(select?: any, index?: any, scroll: any = true) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		const options = combo.menu.querySelectorAll('.model-combo-option');
		if (!options.length) {
			combo.active = -1;
			return;
		}
		const next = Math.max(0, Math.min(index, options.length - 1));
		combo.active = next;
		combo.input.setAttribute('aria-activedescendant', options[next].id);
		for (let i = 0; i < options.length; i++) {
			const on = i === next;
			options[i].classList.toggle('is-active', on);
			options[i].setAttribute('aria-selected', String(on));
		}
		if (scroll && typeof options[next].scrollIntoView === 'function') {
			options[next].scrollIntoView({ block: 'nearest' });
		}
	}

	function renderModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		const query = combo.open ? String(combo.input.value || '').trim() : '';
		const rows = modelComboRows(select).filter((row?: any) => modelComboMatches(row, query));
		combo.rows = rows;
		combo.menu.innerHTML = '';
		if (!rows.length) {
			const empty = document.createElement('div');
			combo.input.removeAttribute('aria-activedescendant');
			empty.className = 'model-combo-empty';
			empty.setAttribute('role', 'status');
			empty.textContent = 'No models match';
			combo.menu.append(empty);
			combo.active = -1;
		} else {
			const current = rows.findIndex((row?: any) => String(row.id) === String(select.value));
			rows.forEach((row?: any, index?: any) => {
				const button = document.createElement('button');
				button.type = 'button';
				button.className = 'model-combo-option';
				button.id = combo.menu.id + '-option-' + index;
				button.title = modelOptionText(row);
				button.setAttribute('role', 'option');
				button.tabIndex = -1;
				const label = document.createElement('span');
				label.className = 'model-combo-label';
				label.textContent = String(row.label || row.modelId || row.id || '');
				button.append(label);
				const id = modelIdOf(row);
				if (id && id !== label.textContent) {
					const note = document.createElement('span');
					note.className = 'model-combo-id';
					note.textContent = id;
					button.append(note);
				}
				button.addEventListener('mousedown', (event?: any) => event.preventDefault());
				button.addEventListener('mouseenter', () => setModelComboActive(select, index, false));
				button.addEventListener('click', () => pickModelCombo(select, row));
				combo.menu.append(button);
			});
			setModelComboActive(select, current >= 0 ? current : 0, false);
		}
		combo.menu.hidden = !combo.open;
		if (combo.open) {
			positionModelMenu(combo);
			if (combo.active >= 0) {
				const option = combo.menu.children[combo.active];
				combo.menu.scrollTop = option.offsetTop - (combo.menu.clientHeight - option.offsetHeight) / 2;
			}
		}
		combo.input.setAttribute('aria-expanded', String(Boolean(combo.open)));
	}

	function syncModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		combo.input.disabled = select.disabled;
		const row = modelComboRows(select).find((item?: any) => String(item.id) === String(select.value));
		combo.input.value = row ? String(row.label || row.modelId || row.id || '') : selectedModelText(select);
	}

	function openModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo || select.disabled || combo.input.disabled) {
			return;
		}
		dismissModelMenus(select);
		combo.open = true;
		combo.input.value = '';
		renderModelCombo(select);
		combo.input.select();
	}

	function closeModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		combo.open = false;
		combo.menu.hidden = true;
		combo.input.setAttribute('aria-expanded', 'false');
		combo.input.removeAttribute('aria-activedescendant');
		syncModelCombo(select);
	}

	function pickModelCombo(select?: any, row?: any) {
		const combo = select && select._combo;
		if (!combo || select.disabled || combo.input.disabled || !combo.open) {
			return;
		}
		closeModelCombo(select);
		select.value = String(row.id ?? '');
		select.dispatchEvent(new Event('change', { bubbles: true }));
		syncModelCombo(select);
		combo.input.select();
	}

	/** A native select plus a type-to-filter combobox: the select stays the value and change source. */
	function enhanceModelSelect(select?: any) {
		if (!select || select._combo || !select.parentNode || typeof select.parentNode.insertBefore !== 'function') {
			return;
		}
		const wrap = document.createElement('div');
		wrap.className = 'model-combo';
		const input = document.createElement('input');
		input.className = 'control model-combo-input';
		input.id = select.id + '-search';
		const label = document.querySelector('label[for="' + select.id + '"]') as HTMLLabelElement;
		if (label) {
			label.htmlFor = input.id;
		} else {
			const purpose = select.closest('.row')?.querySelector('.route-label')?.textContent;
			input.setAttribute('aria-label', purpose ? purpose + ' model' : 'Model');
		}
		input.type = 'text';
		input.autocomplete = 'off';
		input.spellcheck = false;
		input.placeholder = 'Search models — name or id';
		input.setAttribute('role', 'combobox');
		input.setAttribute('aria-autocomplete', 'list');
		input.setAttribute('aria-expanded', 'false');
		const menu = document.createElement('div');
		menu.className = 'model-combo-menu';
		menu.hidden = true;
		menu.setAttribute('role', 'listbox');
		const menuId = 'model-combo-' + (++modelComboSeq);
		menu.id = menuId;
		input.setAttribute('aria-controls', menuId);
		select.parentNode.insertBefore(wrap, select);
		wrap.append(input, menu, select);
		select.classList.add('model-combo-native');
		select.tabIndex = -1;
		select.setAttribute('aria-hidden', 'true');
		select._combo = { wrap, input, menu, rows: [], active: -1, open: false };
		select.addEventListener('change', () => {
			if (!select._combo || !select._combo.open) {
				syncModelCombo(select);
			}
		});
		input.addEventListener('focus', () => input.select());
		input.addEventListener('click', () => {
			if (!select._combo.open) {
				openModelCombo(select);
			}
		});
		input.addEventListener('input', () => {
			select._combo.open = true;
			renderModelCombo(select);
		});
		input.addEventListener('keydown', (event?: any) => {
			const combo = select._combo;
			if (event.isComposing || event.keyCode === 229) {
				return;
			}
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				if (!combo.open) {
					openModelCombo(select);
					return;
				}
				setModelComboActive(select, combo.active + (event.key === 'ArrowDown' ? 1 : -1));
			} else if (event.key === 'Enter') {
				if (!combo.open) {
					openModelCombo(select);
					return;
				}
				event.preventDefault();
				if (combo.active >= 0 && combo.rows[combo.active]) {
					pickModelCombo(select, combo.rows[combo.active]);
				}
			} else if (event.key === 'Escape') {
				event.preventDefault();
				closeModelCombo(select);
			} else if (event.key === 'Tab') {
				closeModelCombo(select);
			}
		});
		input.addEventListener('blur', () => {
			setTimeout(() => {
				if (select._combo && !select._combo.wrap.contains(document.activeElement)) {
					closeModelCombo(select);
				}
			}, 120);
		});
		syncModelCombo(select);
	}

	function refreshModelCombo(select?: any) {
		if (!select) {
			return;
		}
		if (!select._combo) {
			enhanceModelSelect(select);
		}
		if (!select._combo) {
			return;
		}
		if (select.disabled && select._combo.open) {
			closeModelCombo(select);
		} else if (!select._combo.open) {
			syncModelCombo(select);
		}
	}

	/** The model half of a pair: the models one provider lists, keeping a stored ref visible. */
	function fillModelOptions(node?: any, models?: any, entryId?: any, currentRef?: any) {
		if (!node) {
			return;
		}
		if (document.activeElement === node || (node._combo?.open && node._combo.wrap.contains(document.activeElement))) {
			return;
		}
		const last = node._listing;
		if (last && last.models === models && last.entryId === entryId && last.currentRef === currentRef && last.value === node.value) {
			refreshModelCombo(node);
			return;
		}
		node._listing = undefined;
		node.innerHTML = '';
		if (entryId === 'auto') {
			const auto = (models || []).find((m?: any) => m.id === 'auto');
			node.append(option(['auto', auto && auto.description ? 'Auto — ' + auto.description : 'Auto'], ''));
			node.value = 'auto';
			node._modelChoices = [{ id: 'auto', modelId: 'auto', label: 'Auto' }];
			refreshModelCombo(node);
			return;
		}
		if (entryId === '') {
			node.append(option(['', "Chat's own model"], ''));
			node.value = '';
			node._modelChoices = [{ id: '', modelId: '', label: "Chat's own model" }];
			refreshModelCombo(node);
			return;
		}
		const rows = (models || []).filter((m?: any) => m && m.id && m.id !== 'auto' && m.id.split(':')[0] === entryId);
		for (const m of rows) {
			node.append(option([m.id, modelOptionText(m)], ''));
		}
		const owned = Boolean(currentRef) && currentRef.split(':')[0] === entryId;
		const desired = owned ? currentRef : rows.length ? rows[0].id : '';
		const choices = rows.slice();
		if (desired && !rows.some((m?: any) => m.id === desired)) {
			node.append(option([desired, desired], ''));
			choices.push({ id: desired, modelId: modelIdOf({ id: desired }), label: desired });
		}
		node.value = desired;
		node._modelChoices = choices;
		node._listing = { models, entryId, currentRef, value: node.value };
		refreshModelCombo(node);
	}

	function fillModels(models?: any, current?: any, prefix?: any) {
		prefix = prefix || '';
		const provNode = $(prefix + 'model-provider');
		const node = $(prefix + 'model');
		if (!node) {
			return;
		}
		// The pair moves together: a push never rewrites either half mid-interaction.
		if ((provNode && document.activeElement === provNode) || document.activeElement === node) {
			return;
		}
		const ref = String(current || 'auto');
		const entryId = ref.split(':')[0] || 'auto';
		const providers = providersIn(models);
		if (!providers.length) {
			// The list is empty (a disconnected local host, or no provider at all). A stored ref still
			// belongs on screen: hiding it and leaving the stale combo text was the contradiction the
			// user saw as "No providers configured" above a named model.
			if (provNode) {
				provNode.innerHTML = '';
				if (ref && ref !== 'auto' && entryId) {
					provNode.append(option([entryId, entryId], ''));
					provNode.value = entryId;
					provNode.disabled = false;
				} else {
					provNode.append(option(['', 'No providers configured'], ''));
					provNode.value = '';
					provNode.disabled = true;
				}
			}
			node._listing = undefined;
			node.innerHTML = '';
			if (ref && ref !== 'auto') {
				const label = ref + '  (unavailable)';
				node.append(option([ref, label], ''));
				node.value = ref;
				node.disabled = false;
				node._modelChoices = [{ id: ref, modelId: modelIdOf({ id: ref }), label }];
			} else {
				node.append(option(['', 'Add a provider…'], ''));
				node.value = '';
				node.disabled = true;
				node._modelChoices = [];
			}
			refreshModelCombo(node);
			return;
		}
		if (provNode) {
			provNode.disabled = false;
			provNode.innerHTML = '';
			provNode.append(option(['auto', 'Auto'], ''));
			for (const p of providers) {
				provNode.append(option([p.id, p.label], ''));
			}
			provNode.value = entryId;
			if (provNode.value !== entryId) {
				provNode.append(option([entryId, entryId], entryId));
			}
		}
		node.disabled = false;
		fillModelOptions(node, models, entryId, ref);
	}

	/** The routing pair: provider first, then its models; "Chat's own model" is the empty first. */
	function fillRoutes() {
		if (editorDirty('routes')) {
			return;
		}
		const models = (state && state.models) || [];
		const providers = providersIn(models);
		const routes = configOf()?.modelRoutes || {};
		for (const key of ['compaction', 'softRoute', 'hook', 'dangerReview']) {
			const provNode = $('route-' + key + '-provider');
			const node = $('route-' + key);
			if (!node) {
				continue;
			}
			if ((provNode && document.activeElement === provNode) || document.activeElement === node) {
				continue;
			}
			const current = routes[key] || '';
			const entryId = current ? current.split(':')[0] : '';
			if (provNode) {
				provNode.innerHTML = '';
				provNode.append(option(['', "Chat's own model"], ''));
				provNode.append(option(['auto', 'Auto'], ''));
				for (const p of providers) {
					provNode.append(option([p.id, p.label], ''));
				}
				provNode.value = entryId;
				if (provNode.value !== entryId) {
					provNode.append(option([entryId, entryId], entryId));
				}
			}
			fillModelOptions(node, models, entryId, current);
		}
	}

	/** A provider select drives its model select; the model half persists when it owns a data-key. */
	function wirePair(provId?: any, modelId?: any, persist?: any) {
		const prov = $(provId);
		const node = $(modelId);
		if (!prov || !node) {
			return;
		}
		prov.addEventListener('change', () => {
			const models = (state && state.models) || [];
			const entryId = prov.value;
			const keep = node.value && node.value.split(':')[0] === entryId ? node.value : '';
			fillModelOptions(node, models, entryId, keep);
			if (persist) {
				node.dispatchEvent(new Event('change'));
			}
		});
	}

	/** The live tabs (Agent, UI) save themselves, so they are redrawn on every state push. */
	// Four independent native budgets. The inputs are not `data-key` controls: they are sent as one
	// object so an unset dimension keeps its stored value.
	const BUDGET_FIELDS = ['turns', 'tools', 'tokens', 'milliseconds'];

	function renderBudget(prefix?: any, budget?: any) {
		const value = budget || {};
		for (const dimension of BUDGET_FIELDS) {
			put($(prefix + 'budget-' + dimension), String(value[dimension] || 0));
		}
	}

	function readBudget(prefix?: any) {
		const budget = {};
		for (const dimension of BUDGET_FIELDS) {
			const node = $(prefix + 'budget-' + dimension);
			budget[dimension] = Math.max(0, Math.floor(Number(node && node.value) || 0));
		}
		return budget;
	}

	function saveBudget(key?: any, prefix?: any) {
		post({ type: 'saveAgent', config: { [key]: readBudget(prefix) }, scope: activeScope });
	}

	function configOf() {
		if (activeScope === 'session') {
			return state?.sessionConfig || state?.config;
		}
		return state?.layerConfigs?.[activeScope] || state?.config;
	}

	const labelsFor = {
		mode: 'modes', approval: 'approvals', dangerousCommands: 'dangerous', sandboxMode: 'sandboxes',
		approvalResponse: 'approvalResponses', contextForm: 'contexts', displayForm: 'displays',
		toolCard: 'toolCards', scratchCleanup: 'scratchCleanups',
	};
	function valueLabel(key: string, value: any) {
		const label = state.labels?.[labelsFor[key]]?.[value];
		if (typeof label === 'string') {
			return label.split(' — ')[0];
		}
		if (typeof value === 'boolean') {
			return value ? 'On' : 'Off';
		}
		if (key === 'permissions') {
			return ['allow', 'ask', 'deny'].map((kind) => kind + ' ' + (value?.[kind]?.length || 0)).join(', ');
		}
		if (Array.isArray(value)) {
			return value.length + ' entries';
		}
		if (value && typeof value === 'object') {
			return Object.entries(value)
				.filter(([, v]) => typeof v === 'number' || typeof v === 'string')
				.map(([k, v]) => k + ' ' + v).join(', ') || 'Default';
		}
		if (key === 'commandTimeout') {
			return value + ' s';
		}
		if (key === 'contextWindow' && value === 0) {
			return 'Auto';
		}
		return value === '' || value === undefined || value === null ? 'Default' : String(value);
	}

	/** Scope comparisons are limited to visible settings. Provider JSON, credentials and draft
	 * text never enter the summary. Always include every override affected by Clear this chat. */
	function renderScopeDetails() {
		const info = $('scope-info');
		const layer = state?.layerConfigs;
		const pane = document.querySelector('section[data-pane="' + activeTab + '"]');
		if (!info || !pane || !layer || !state.layerKeys) {
			return;
		}
		const session = state.session;
		const inChat = activeScope === 'session';
		const available = scopeInfo.folderOpen && scopeInfo.trusted;
		const shared = inChat && !SESSION_TABS.has(activeTab);
		const scopeName = inChat ? 'Chat · ' + (session?.title || 'No active chat')
			: (activeScope === 'workspace' ? 'Workspace' : 'User') + ' · ' + scopeFile(activeScope);
		$('scope-target').textContent = shared ? 'Shared settings · Read only in Session' : 'Editing ' + scopeName;
		$('scope-target').title = scopeName;
		const keys = new Set<string>(inChat ? session?.overrides || [] : []);
		const controls = pane.querySelectorAll('[data-key],[data-session-key]');
		for (const node of controls) {
			const name = node.dataset.key || node.dataset.sessionKey;
			const key = ['allow', 'ask', 'deny'].includes(name) ? 'permissions' : name;
			if (!key || !Object.hasOwn(layer.user, key) || (inChat && !state.sessionKeys?.includes(key))) {
				continue;
			}
			keys.add(key);
		}
		if (activeTab === 'models' && !inChat) {
			keys.add('modelRoutes');
		}
		const overrides = session?.overrides || [];
		info.hidden = false;
		$('scope-compare-label').textContent = keys.size ? 'Compare values' : 'Scope details';
		$('scope-legend').textContent = shared
			? 'Choose User or Workspace to edit this shared page. Chat overrides are listed below.'
			: (inChat ? 'Changes apply to the next turn of this chat. ' : SCOPE_HINTS[activeScope] + ' ') +
				(session ? 'Next turn · ' + session.title : 'There is no active chat.');
		const group = $('layer-values');
		const focused = group.contains(document.activeElement) ? (document.activeElement as HTMLElement)?.dataset.resetKey : '';
		group.replaceChildren();
		const selectedScope = activeScope;
		for (const key of keys) {
			if (!Object.hasOwn(layer.user, key) || ['providers', 'subagents'].includes(key)) {
				continue;
			}
			const user = state.layerKeys.user.includes(key);
			const workspace = available && state.layerKeys.workspace.includes(key);
			const overridden = overrides.includes(key);
			const owns = inChat ? overridden : activeScope === 'workspace' ? workspace : user;
			const source = overridden ? 'Chat' : workspace ? 'Workspace' : user ? 'User' : 'Default';
			const next = valueLabel(key, (state.sessionConfig || state.config)[key]);
			const values = [(user ? 'User ' : 'Default ') + valueLabel(key, layer.user[key])];
			if (available) {
				values.push(workspace ? 'Workspace ' + valueLabel(key, layer.workspace[key]) : 'Workspace inherits');
			}
			if (session && state.sessionKeys?.includes(key)) {
				values.push(overridden ? 'Chat ' + next : 'Chat inherits');
			}
			const row = document.createElement('div');
			row.className = 'layer-item';
			const label = document.createElement('strong');
			const name = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (first) => first.toUpperCase());
			label.textContent = name;
			const choices = document.createElement('span');
			choices.textContent = values.join(' → ');
			const selected = document.createElement('span');
			selected.className = 'layer-effective';
			selected.textContent = (session ? 'Next turn' : 'Effective') + ' · ' + next + ' (' + source + ')';
			row.append(label, choices, selected);
			if (owns) {
				const reset = document.createElement('button');
				reset.type = 'button';
				reset.className = 'secondary';
				reset.textContent = 'Inherit';
				reset.dataset.resetKey = key;
				reset.setAttribute('aria-label', 'Restore inheritance for ' + name);
				reset.onclick = () => guardNavigation(() => {
					ask('Restore inheritance for ' + name + '?', 'Remove this override from ' + scopeName + '.', [
						['Restore inheritance', () => {
							if (selectedScope !== activeScope || (inChat && (state.session?.id !== session.id ||
								state.session.revision !== session.revision))) {
								status('The target changed. Review the selected scope and try again.', true);
								return;
							}
							post({ type: 'resetSetting', key, scope: selectedScope });
						}],
					]);
				});
				row.append(reset);
			}
			group.append(row);
		}
		if (focused) {
			(group.querySelector('[data-reset-key="' + focused + '"]') || info.querySelector('summary')).focus({ preventScroll: true });
		}
	}

	function renderModelPreferences(config: any) {
		const { levels, canDisable, hint, provider } = effortOptions(config.thinking);
		const pick = config.reasoningEffort || 'auto';
		const choices = ['auto', ...(canDisable ? ['none'] : []), ...levels];
		const select = $('reasoning-effort');
		const resolved = config.reasoningEffortResolved;
		const display = effortValue(pick, resolved);
		if (select && document.activeElement !== select) {
			select.innerHTML = '';
			if (!choices.includes(pick)) {
				const saved = option([pick, display + ' (saved preference)'], pick);
				saved.disabled = true;
				select.append(saved);
			}
			for (const id of choices) {
				select.append(option([id, id === pick ? display : effortLabel(id)], pick));
			}
		}
		const explanation = $('effort-hint');
		if (explanation) {
			explanation.textContent = hint + ' ' + provider;
		}
		const windowHint = $('window-hint');
		const declared = Number(config.modelWindow);
		if (windowHint) {
			const exceeds = declared > 0 && Number(config.contextWindow) > declared;
			windowHint.textContent = (exceeds ? 'Above the declared limit. ' : '') + '0 uses ' +
				(declared ? 'the model window of ' + declared.toLocaleString() + ' tokens.' : 'the model window or the fallback if unknown.');
			windowHint.classList.toggle('is-warning', Boolean(exceeds));
		}
	}

	function renderLiveForm() {
		const config = configOf() || {};
		const checked = (id?: any, value?: any) => {
			const node = $(id);
			if (node && document.activeElement !== node) {
				node.checked = Boolean(value);
			}
		};
		if (activeTab === 'agent') {
			fillSelect($('context'), state.labels.contexts, config.contextForm);
			put($('compaction-headroom'), String(config.compactionHeadroom));
			put($('compaction-retain'), String(config.compactionRetainPercent));
			put($('wd'), config.workingDirectory);
			put($('timeout'), String(config.commandTimeout));
			checked('timeout-override', config.commandTimeoutOverride);
			put($('plans'), config.planDirectory);
			renderBudget('', config.budget);
		} else if (activeTab === 'models') {
			fillModels(state.models, config.model);
			renderModelPreferences(config);
			put($('context-window'), String(config.contextWindow ?? 0));
		} else if (activeTab === 'ui') {
			fillSelect($('display'), state.labels.displays, config.displayForm);
			fillSelect($('toolCard'), state.labels.toolCards, config.toolCard);
			put($('prompt-fold-lines'), String(config.promptFoldLines));
			checked('auto-collapse-process', config.autoCollapseProcess);
			checked('question-notification', config.questionNotification);
			checked('exclude-comonad', config.excludeComonadFromReview);
			checked('exclude-gitignored', config.excludeGitignoredFromReferences);
			checked('exclude-comonad-refs', config.excludeComonadFromReferences);
			checked('chat-window', config.chatWindow);
			put($('grep-max-hits'), String(config.grepMaxHits));
		} else if (activeTab === 'plugins') {
			checked('skills-index', config.skills);
			checked('load-instructions', config.instructions);
			checked('load-memory', config.memory);
			checked('checkpoints-on', config.checkpoints);
		} else if (activeTab === 'policies') {
			renderRules();
			fillSelect($('mode'), state.labels.modes, config.mode);
			fillSelect($('approval'), state.labels.approvals, config.approval);
			fillSelect($('dangerous-commands'), state.labels.dangerous, config.dangerousCommands);
			fillSelect($('approval-response'), state.labels.approvalResponses, config.approvalResponse);
			fillSelect($('sandbox-mode'), state.labels.sandboxes, config.sandboxMode);
			lockSandboxSelect($('sandbox-mode'), state.environment && state.environment.sandbox === 'none');
			fillSelect($('scratch-cleanup'), state.labels.scratchCleanups || {}, config.scratchCleanup);
			put($('scratch-retain-days'), String(config.scratchRetainDays));
			checked('network', config.network);
			checked('allow-full-access', config.allowFullAccess);
			put($('budget-usd'), String(config.budgetUsd ?? 0));
			put($('deny'), (config.denyReadPaths || []).join('\n'));
			const environment = state.environment || {};
			const note = $('environment-note');
			if (note) {
				const where = environment.remote ? `Remote window (${environment.remote})` : 'Local window';
				const sandbox = environment.sandbox === 'none' ? 'no OS sandbox' : `sandbox: ${environment.sandbox}`;
				const shortName = (id?: any) => ((state.labels.sandboxes && state.labels.sandboxes[id]) || id).split(' — ')[0];
				const mode = config.sandboxMode ? ` · mode: ${shortName(config.sandboxMode)}` : '';
				note.textContent =
					environment.sandbox === 'none'
						? `${where} · ${sandbox}${mode} — only No sandbox can be used; shell commands still need network access on.`
						: `${where} · ${sandbox}${mode}`;
			}
		}
	}

	/** A scope restriction overlays a control's business state. Release it before rendering
	 * a new layer so disabled actions (e.g. an untrusted folder) keep their own rules. */
	function releaseScopeLocks() {
		for (const undo of scopeLocks) {
			undo();
		}
		scopeLocks.length = 0;
	}

	function syncScopeFields() {
		releaseScopeLocks();
		const pane = document.querySelector('section[data-pane="' + activeTab + '"]');
		if (!pane || activeScope !== 'session') {
			return;
		}
		const keys = new Set(state?.sessionKeys || []);
		for (const node of pane.querySelectorAll('input, select, textarea, button, [role="button"], .provider-key')) {
			// The visible combobox input and all of its choices follow the underlying model key.
			const source = node.closest('.model-combo')?.querySelector('select') || node;
			const key = source.getAttribute('data-key') || source.closest('[data-session-key]')?.getAttribute('data-session-key');
			const shared = !SESSION_TABS.has(activeTab);
			const readable = node.matches('.pr-name, .inspect-message, .subagent-tools-toggle, #inspect-prompts-refresh, #pr-refresh, #tl-refresh, [data-session-readable]');
			const locked = shared
				? !readable
				: activeTab === 'models'
					? !readable && !SESSION_MODEL_CONTROLS.has(source.id)
					: key && !keys.has(key) && !(keys.has('permissions') && ['allow', 'ask', 'deny'].includes(key));
			if (!locked) {
				continue;
			}
			const title = node.title;
			node.title = 'Shared across chats — switch to User or Workspace.';
			node.classList.add('is-scope-disabled');
			scopeLocks.push(() => {
				node.title = title;
				node.classList.remove('is-scope-disabled');
			});
			if (node instanceof HTMLTextAreaElement || (node instanceof HTMLInputElement &&
				!node.classList.contains('model-combo-input') && ['text', 'number', 'search'].includes(node.type))) {
				const old = node.readOnly;
				node.readOnly = true;
				scopeLocks.push(() => { node.readOnly = old; });
			} else if (node.matches('input, select, button')) {
				const old = node.disabled;
				node.disabled = true;
				scopeLocks.push(() => { node.disabled = old; });
			} else {
				const old = node.getAttribute('tabindex');
				node.setAttribute('aria-disabled', 'true');
				node.setAttribute('tabindex', '-1');
				scopeLocks.push(() => {
					node.removeAttribute('aria-disabled');
					if (old === null) {
						node.removeAttribute('tabindex');
					} else {
						node.setAttribute('tabindex', old);
					}
				});
			}
		}
	}

	// Custom rows and key chips are not native controls. A drag or keyboard click must honor
	// the same read-only scope as the buttons and inputs inside the row.
	document.addEventListener('click', (event: any) => {
		if (activeScope === 'session' && event.target.closest('.is-scope-disabled[aria-disabled="true"]')) {
			event.preventDefault();
			event.stopPropagation();
		}
	}, true);

	function filterRoles() {
		const text = String($('subagent-filter')?.value || '').trim().toLowerCase();
		const roles = [...document.querySelectorAll('#subagent-rows .subagent-card')];
		let shown = 0;
		for (const card of roles) {
			const searchable = [card.querySelector('.subagent-name')?.textContent, card.dataset.title, card.querySelector('.subagent-note')?.textContent]
				.join(' ').toLowerCase();
			card.hidden = !searchable.includes(text);
			if (!card.hidden) {
				shown++;
			}
		}
		$('subagent-count').textContent = shown + ' of ' + roles.length + ' roles';
	}
	$('subagent-filter')?.addEventListener('input', filterRoles);

	/** The Subagents tab: its budget source/default and one card per catalog agent, with the grant
	 *  each capability needs. The tools live behind an expander so the list stays scannable. */
	function renderSubagents() {
		const config = configOf();
		const live = state.sessionConfig || state.config;
		const limits = live.subagentBudgetMode === 'custom' ? 'Children start with the custom budget.' : 'Children inherit the main agent’s limits.';
		$('subagent-summary').textContent = 'Next spawn · ' + limits + ' Up to ' + (live.subagentConcurrency || 4) + ' workers and verifiers run across all chats.';
		put($('subagent-budget-mode'), config.subagentBudgetMode || 'inherit');
		renderBudget('subagent-', config.subagentBudget);
		put($('subagent-concurrency'), String(config.subagentConcurrency || 4));
		put($('orchestration-mode'), config.orchestrationMode || 'model');
		const notifications = $('background-notifications');
		if (notifications) {
			notifications.checked = config.backgroundNotifications !== false;
		}
		syncSubagentBudget();
		const data = state.subagents;
		const grantLabel = (role: { files?: boolean; test?: boolean }) =>
			role.files && role.test ? 'Write + Test' : role.files ? 'Write' : role.test ? 'Test' : 'Read-only';
		const list = $('subagent-rows');
		if (!data || !list) {
			return;
		}
		list.innerHTML = '';
		for (const record of data.agents || []) {
			const agent = { ...record, ...record.defaultGrant, ...config.subagents?.[record.name.toLowerCase()] };
			const card = document.createElement('div');
			card.className = 'subagent-card';
			card.dataset.title = agent.title || '';

			const head = document.createElement('div');
			head.className = 'subagent-head';
			const name = document.createElement('span');
			name.className = 'subagent-name';
			name.textContent = agent.name;
			name.title = agent.title || agent.name;
			const source = document.createElement('span');
			source.className = 'subagent-src';
			source.textContent = agent.builtin ? 'built-in' : 'custom';
			// The role's own ceiling: the task filter can narrow it further, never widen it.
			const mode = document.createElement('span');
			mode.className = 'subagent-src';
			mode.textContent = [
				(agent.capabilities || []).join(', '),
				agent.risk === 'write' ? 'write' : 'read',
				agent.network ? 'network' : '',
				agent.budget && (agent.budget.turns || agent.budget.tools)
					? `${agent.budget.turns || '∞'} turns / ${agent.budget.tools || '∞'} tools`
					: '',
			]
				.filter(Boolean)
				.join(' · ');
			// The editable grant is a ceiling. The current parent can still exclude the tool.
			const caps = document.createElement('span');
			caps.className = 'subagent-caps';
			const cap = grantLabel(agent);
			caps.textContent = 'Grant · ' + cap;
			head.append(name, source, mode, caps);
			card.append(head);

			const description = document.createElement('p');
			description.className = 'subagent-note';
			description.textContent = agent.description || 'No description.';
			card.append(description);

			const notes = [];
			const parent = state.sessionConfig || state.config;
			// The catalog carries the grant that applies after Workspace overrides. The
			// checkboxes are scoped to the file currently being edited.
			if (activeScope === 'user' && grantLabel(record) !== cap) {
				notes.push('Workspace grant · ' + grantLabel(record) + '.');
			}
			if (parent?.mode === 'chat') {
				notes.push('The parent is in Chat mode, which offers no tools.');
			} else if (parent && (record.files || record.test) && !['aw', 'sw'].includes(parent.mode)) {
				notes.push('Parent mode ' + valueLabel('mode', parent.mode) + ' excludes tracked writes and tests.');
			} else if (parent && record.files && ['workspace-read', 'read-only'].includes(parent.sandboxMode)) {
				notes.push('Parent sandbox excludes file writes.');
			}
			if (parent && agent.network && !parent.network) {
				notes.push('Parent network access is off.');
			}
			if (agent.files && !agent.canFiles) {
				notes.push('Files is granted, but no tracked write tool is available.');
			}
			if (agent.test && !agent.canTest) {
				notes.push('Test is granted, but run_shell_test is not available.');
			}
			if (!agent.files && agent.canFiles) {
				notes.push('Write tools are listed but not granted.');
			}
			if (!agent.test && agent.canTest) {
				notes.push('run_shell_test is listed but not granted.');
			}
			if (notes.length) {
				const note = document.createElement('p');
				note.className = 'subagent-note subagent-warn';
				note.textContent = notes.join(' ');
				card.append(note);
			}

			const grants = document.createElement('div');
			grants.className = 'row subagent-grants';
			for (const [key, allowed, label] of [
				['files', agent.canFiles, 'Write files'],
				['test', agent.canTest, 'Run tests'],
			]) {
				const wrap = document.createElement('label');
				wrap.className = 'check';
				const box = document.createElement('input');
				box.type = 'checkbox';
				box.checked = Boolean(agent[key]);
				box.setAttribute('aria-label', label + ' · ' + agent.name);
				// A grant that has no matching tool can still be turned off; only turning one on is
				// blocked until the definition names the tool.
				box.disabled = !allowed && !agent[key];
				box.title = allowed ? '' : key === 'files' ? 'No tracked write tool is available to this agent.' : 'run_shell_test is not available to this agent.';
				box.addEventListener('change', () => saveSubagent(agent, key, box.checked));
				wrap.append(box, document.createTextNode(' ' + label));
				grants.append(wrap);
			}
			// The tool list is a wrapped flow of chips behind a toggle: the row stays one line, and
			// opened, the chips take a full-width second line (`flex-basis: 100%`). Both the toggle
			// and the list are direct flex items of the grant row — a `details` dissolved into the
			// row with `display: contents` cannot work here, because its UA slot stops the list's
			// percentage basis from resolving against the row, leaving the chips inline beside the
			// checkboxes instead of on their own line.
			const toolNames = agent.tools || [];
			const count = toolNames.length + (toolNames.length === 1 ? ' tool' : ' tools');
			const toggle = document.createElement('button');
			toggle.type = 'button';
			toggle.className = 'subagent-tools-toggle';
			toggle.setAttribute('aria-label', count + ' · ' + agent.name);
			toggle.setAttribute('aria-expanded', 'false');
			toggle.textContent = '▸ ' + count;
			const flow = document.createElement('div');
			flow.className = 'subagent-tool-list';
			flow.hidden = true;
			if (!toolNames.length) {
				flow.textContent = '—';
			}
			for (const tool of toolNames) {
				const chip = document.createElement('code');
				chip.textContent = tool;
				flow.append(chip);
			}
			toggle.addEventListener('click', () => {
				const open = flow.hidden;
				flow.hidden = !open;
				toggle.setAttribute('aria-expanded', String(open));
				toggle.textContent = (open ? '▾ ' : '▸ ') + count;
			});
			grants.append(toggle, flow);
			card.append(grants);
			list.append(card);
		}
		filterRoles();
	}

	/** Writes one agent's grant; the whole override map is sent so unknown entries survive. */
	function saveSubagent(agent?: any, key?: any, value?: any) {
		if (!state.subagents) {
			return;
		}
		const grants = { ...(configOf()?.subagents || {}) };
		const name = agent.name.toLowerCase();
		const current = { files: agent.files, test: agent.test, ...(grants[name] || {}) };
		current[key] = value;
		grants[name] = current;
		// Optimistic local copy: a second click before the state push must build on this one.
		configOf().subagents = grants;
		post({ type: 'saveSubagents', subagents: grants, scope: activeScope });
	}

	function formatBudget(budget?: any) {
		return BUDGET_FIELDS.map((dimension?: any) => {
			const unit = dimension === 'milliseconds' ? 'ms' : dimension;
			return `${Number(budget[dimension]) || 0} ${unit}`;
		}).join(', ');
	}

	// The source select decides whether the four child inputs are active. Inherit copies the main
	// agent's limits, so the numbers below are ignored and the note shows what is actually in force.
	function syncSubagentBudget() {
		const mode = $('subagent-budget-mode');
		const inherit =
			(mode ? mode.value : state && state.config ? configOf().subagentBudgetMode : 'inherit') === 'inherit';
		for (const dimension of BUDGET_FIELDS) {
			const node = $('subagent-budget-' + dimension);
			if (node) {
				node.disabled = inherit;
			}
		}
		const note = $('subagent-budget-note');
		if (!note || !state || !state.config) {
			return;
		}
		note.textContent = inherit
			? 'Inherited from Agent → Run budgets · ' + formatBudget(configOf().budget || {}) + '.'
			: 'Each child starts with the four limits below.';
	}

	// Each budget input saves the whole four-dimensional object, so a change to one field never
	// resets the others. The host normalizes and writes the object under one key.
	for (const dimension of BUDGET_FIELDS) {
		const root = $('budget-' + dimension);
		root && root.addEventListener('change', () => saveBudget('budget', ''));
		const child = $('subagent-budget-' + dimension);
		child && child.addEventListener('change', () => saveBudget('subagentBudget', 'subagent-'));
	}
	const budgetMode = $('subagent-budget-mode');
	budgetMode && budgetMode.addEventListener('change', syncSubagentBudget);

	/** The Policies tab's user rules: rendered from the state like any other control. */
	function renderRules() {
		const config = configOf() || {};
		const rules = config.permissions || {};
		put($('rules-allow'), (rules.allow || []).join('\n'));
		put($('rules-ask'), (rules.ask || []).join('\n'));
		put($('rules-deny'), (rules.deny || []).join('\n'));
	}

	/** One control, one key: every `data-key` control is live. */
	function saveAgent(key?: any, value?: any) {
		post({ type: 'saveAgent', config: { [key]: value }, scope: activeScope });
	}

	for (const node of document.querySelectorAll('[data-key]')) {
		node.addEventListener('change', () => {
			saveAgent(node.dataset.key, node.type === 'checkbox' ? node.checked : node.value);
		});
	}

	$('model-refresh').addEventListener('click', () => guardNavigation(() => post({ type: 'refresh' })));
	const scratchClean = $('scratch-clean');
	if (scratchClean) {
		scratchClean.addEventListener('click', () => post({ type: 'cleanScratch' }));
	}
	wirePair('model-provider', 'model', true);
	for (const routeKey of ['compaction', 'softRoute', 'hook', 'dangerReview']) {
		wirePair('route-' + routeKey + '-provider', 'route-' + routeKey, false);
	}
	$('pr-refresh').addEventListener('click', () => guardNavigation(() => post({ type: 'prompts' })));
	$('pr-save').addEventListener('click', savePrompts);
	$('pr-reset').addEventListener('click', resetPrompts);
	$('tl-refresh').addEventListener('click', () => guardNavigation(() => post({ type: 'prompts' })));
	$('tl-save').addEventListener('click', saveTools);
	$('tl-reset').addEventListener('click', resetTools);

	$('close').addEventListener('click', () => guardNavigation(() => post({ type: 'close' })));

	/* ------------------------------------------------- working directory picker */

	const wdInput = $('wd');
	const dirsEl = $('dirs');

	function closeDirs() {
		dirsEl.hidden = true;
		dirsEl.innerHTML = '';
	}

	function askDirs(path?: any) {
		post({ type: 'listDirs', path });
	}

	function openDirs() {
		if (dirsEl.hidden) {
			dirsEl.hidden = false;
			askDirs(wdInput.value.trim());
		}
	}

	function entry(label?: any, title?: any, pick?: any) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'entry';
		button.textContent = label;
		button.title = title;
		button.addEventListener('click', pick);
		return button;
	}

	function renderDirs() {
		if (dirsEl.hidden) {
			return;
		}
		dirsEl.innerHTML = '';
		const path = document.createElement('div');
		path.className = 'path';
		path.textContent = dirs.path + (dirs.error ? ' — ' + dirs.error : '');
		dirsEl.append(path);

		const filter = document.createElement('input');
		filter.className = 'filter';
		filter.placeholder = 'Directory name';
		filter.value = dirFilter;
		filter.spellcheck = false;
		filter.addEventListener('input', () => {
			dirFilter = filter.value;
			renderDirs();
			dirsEl.querySelector('.filter')?.focus();
		});
		filter.addEventListener('keydown', (event?: any) => {
			if (event.key === 'Escape') {
				event.stopPropagation();
				closeDirs();
			}
		});
		dirsEl.append(filter);

		if (dirs.parent) {
			dirsEl.append(entry('↑  ..', dirs.parent, () => askDirs(dirs.parent)));
		}
		const needle = dirFilter.trim().toLowerCase();
		let shown = 0;
		for (const item of dirs.entries) {
			if (needle && !item.name.toLowerCase().includes(needle)) {
				continue;
			}
			shown += 1;
			dirsEl.append(
				entry(item.name, item.path, () => {
					wdInput.value = item.path;
					saveAgent('workingDirectory', item.path);
					askDirs(item.path);
				}),
			);
		}
		if (!shown) {
			const empty = document.createElement('div');
			empty.className = 'path';
			empty.textContent = dirs.error ? '(no access)' : '(no subdirectories)';
			dirsEl.append(empty);
		}

		const use = document.createElement('button');
		use.type = 'button';
		use.className = 'use';
		use.textContent = 'Use this directory';
		use.addEventListener('click', () => {
			wdInput.value = dirs.path || wdInput.value;
			saveAgent('workingDirectory', wdInput.value);
			closeDirs();
		});
		dirsEl.append(use);
	}

	wdInput.addEventListener('focus', openDirs);
	wdInput.addEventListener('click', openDirs);
	wdInput.addEventListener('input', () => {
		openDirs();
		clearTimeout(dirsTimer);
		dirsTimer = setTimeout(() => askDirs(wdInput.value.trim()), 250);
	});
	wdInput.addEventListener('keydown', (event?: any) => {
		if (event.key === 'Escape') {
			event.stopPropagation();
			closeDirs();
		}
	});
	document.addEventListener('mousedown', (event?: any) => {
		if (!event.target.closest?.('.combo')) {
			closeDirs();
		}
	});


	/* ------------------------------------------------------ assembled message sequence */

	function requestInspectPrompts() {
		inspectPromptsData = null;
		inspectPromptsLoading = true;
		renderInspectPrompts();
		post({ type: 'inspectPrompts' });
	}

	/** One-line preview of a message: its text, else its tool calls, else its tool result. */
	function messagePreviewText(message?: any) {
		const content = String(message.content || '').replace(/\s+/g, ' ').trim();
		if (content) {
			return content.length > 220 ? content.slice(0, 220) + '…' : content;
		}
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
		if (calls.length) {
			const text = calls.map((call?: any) => call.name + '(' + (call.arguments || '') + ')').join(' · ');
			return text.length > 220 ? text.slice(0, 220) + '…' : text;
		}
		if (message.toolCallId) {
			return 'tool result · ' + message.toolCallId;
		}
		return '(empty)';
	}

	/** The small right-hand note on a message row. */
	function messageNote(message?: any) {
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls.length : 0;
		if (calls) {
			return calls + ' tool' + (calls === 1 ? '' : 's');
		}
		const length = String(message.content || '').length;
		return length ? length.toLocaleString() + ' chars' : '';
	}

	/** A hint paragraph used inside the message list for loading and empty states. */
	function messageListHint(text?: any) {
		const hint = document.createElement('p');
		hint.className = 'hint';
		hint.textContent = text;
		return hint;
	}

	function appendInspectMeta(meta?: any, text?: any, className?: any) {
		const span = document.createElement('span');
		span.className = 'inspect-prompts-meta-item' + (className ? ' ' + className : '');
		span.textContent = text;
		meta.append(span);
	}

	function inspectMessageRow(message?: any, index?: any) {
		const roleName = String(message.role || 'unknown');
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'inspect-message inspect-message-' + roleName;
		row.title = 'Message #' + (index + 1) + ' · ' + roleName;

		const number = document.createElement('span');
		number.className = 'inspect-message-index';
		number.textContent = '#' + (index + 1);

		const role = document.createElement('span');
		role.className = 'inspect-message-role';
		role.textContent = roleName.toUpperCase();

		const preview = document.createElement('span');
		preview.className = 'inspect-message-preview';
		preview.textContent = messagePreviewText(message);

		const note = document.createElement('span');
		note.className = 'inspect-message-note';
		note.textContent = messageNote(message);

		row.append(number, role, preview, note);
		row.addEventListener('click', () => openInspectMessageDialog(message, index, row));
		return row;
	}

	function renderInspectPrompts() {
		const list = $('inspect-prompts-list');
		const meta = $('inspect-prompts-meta');
		if (!list || !meta) {
			return;
		}
		list.innerHTML = '';
		meta.textContent = '';
		const preview = inspectPromptsData;
		if (!preview) {
			list.append(messageListHint(inspectPromptsLoading ? 'Reading the assembled messages…' : 'Refresh to read messages for the current chat.'));
			return;
		}
		if (!preview.sessionId) {
			list.append(messageListHint('No active chat.'));
			return;
		}
		const messages = Array.isArray(preview.messages) ? preview.messages : [];
		appendInspectMeta(meta, 'Chat: ' + (preview.title || preview.sessionId), 'inspect-prompts-meta-chat');
		if (Number.isFinite(preview.refreshedAt)) {
			appendInspectMeta(meta, 'Refreshed ' + new Date(preview.refreshedAt).toLocaleString());
		}
		appendInspectMeta(meta, 'model: ' + (preview.model || '—'));
		appendInspectMeta(meta, 'context: ' + (preview.contextForm || '—'));
		appendInspectMeta(meta, messages.length + ' messages');
		appendInspectMeta(meta, '~' + Number(preview.tokens || 0).toLocaleString() + ' tokens');
		if (!messages.length) {
			list.append(messageListHint('This chat has no messages yet.'));
			return;
		}
		for (let index = 0; index < messages.length; index += 1) {
			list.append(inspectMessageRow(messages[index], index));
		}
	}

	function closeInspectMessageDialog() {
		if (!inspectMessageDialog) {
			return;
		}
		inspectMessageDialog.close();
		inspectMessageDialog.remove();
		inspectMessageDialog = null;
		const opener = inspectMessageDialogOpener;
		inspectMessageDialogOpener = null;
		if (opener && opener.isConnected) {
			opener.focus();
		}
	}

	function prettyToolArguments(value?: any) {
		if (typeof value !== 'string') {
			return JSON.stringify(value, null, 2);
		}
		try {
			return JSON.stringify(JSON.parse(value), null, 2);
		} catch {
			return value;
		}
	}

	function inspectDialogLabel(text?: any) {
		const label = document.createElement('label');
		label.textContent = text;
		return label;
	}

	function inspectDialogView(text?: any) {
		const view = document.createElement('pre');
		view.className = 'pr-view';
		view.textContent = text;
		return view;
	}

	function openInspectMessageDialog(message?: any, index?: any, opener?: any) {
		closeInspectMessageDialog();
		inspectMessageDialogOpener = opener || null;

		const overlay = document.createElement('dialog');
		overlay.className = 'pr-dialog';
		overlay.addEventListener('click', (event?: any) => {
			if (event.target === overlay) {
				closeInspectMessageDialog();
			}
		});
		overlay.addEventListener('cancel', (event) => {
			event.preventDefault();
			closeInspectMessageDialog();
		});

		const card = document.createElement('div');
		card.className = 'pr-dialog-card';
		const head = document.createElement('div');
		head.className = 'pr-dialog-head';
		const title = document.createElement('span');
		title.className = 'pr-dialog-title';
		title.textContent = 'Message #' + (index + 1) + ' · ' + (message.role || 'unknown');
		overlay.setAttribute('aria-label', title.textContent);
		const closeIcon = document.createElement('button');
		closeIcon.type = 'button';
		closeIcon.className = 'icon';
		closeIcon.textContent = '×';
		closeIcon.title = 'Close';
		closeIcon.setAttribute('aria-label', 'Close');
		closeIcon.addEventListener('click', () => closeInspectMessageDialog());
		head.append(title, closeIcon);

		const meta = document.createElement('p');
		meta.className = 'hint';
		const contentLength = String(message.content || '').length;
		const metaParts = ['role: ' + (message.role || 'unknown'), contentLength + ' chars'];
		if (typeof message.at === 'number') {
			metaParts.push('at: ' + new Date(message.at).toLocaleString());
		}
		if (message.toolCallId) {
			metaParts.push('tool call: ' + message.toolCallId);
		}
		meta.textContent = metaParts.join(' · ');

		const body = document.createElement('div');
		body.className = 'pr-dialog-body';
		body.append(inspectDialogLabel('Content'), inspectDialogView(message.content || '(empty)'));

		if (message.reasoning) {
			body.append(inspectDialogLabel('Reasoning'), inspectDialogView(message.reasoning));
		}
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
		if (calls.length) {
			body.append(inspectDialogLabel('Tool calls'));
			for (const call of calls) {
				body.append(inspectDialogView(call.name + '\n' + prettyToolArguments(call.arguments)));
			}
		}
		if (Array.isArray(message.attachments) && message.attachments.length) {
			body.append(inspectDialogLabel('Attachments'), inspectDialogView(JSON.stringify(message.attachments, null, 2)));
		}
		const raw = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = 'Raw message JSON';
		const rawView = document.createElement('pre');
		rawView.className = 'pr-view';
		rawView.textContent = JSON.stringify(message, null, 2);
		raw.append(summary, rawView);
		body.append(raw);

		const foot = document.createElement('div');
		foot.className = 'pr-dialog-foot';
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'secondary';
		close.textContent = 'Close';
		close.addEventListener('click', () => closeInspectMessageDialog());
		foot.append(close);

		card.append(head, body, foot);
		overlay.append(card);
		inspectMessageDialog = overlay;
		document.body.append(overlay);
		overlay.showModal();
		closeIcon.focus();
	}

	const inspectPromptsRefresh = $('inspect-prompts-refresh');
	if (inspectPromptsRefresh) {
		inspectPromptsRefresh.addEventListener('click', requestInspectPrompts);
	}

	/* ------------------------------------------------------------------ mcp & tools */

	const mcp = $('mcp');
	if (mcp) {
		mcp.addEventListener('input', () => {
			if (!editorDirty('mcp')) {
				closeMcpEditor();
				mcpJsonBase = mcpServersOf();
			}
			markDirty('mcp');
		});
	}
	const providersEditor = $('providers');
	if (providersEditor) {
		providersEditor.addEventListener('input', () => {
			if (!editorDirty('providers')) {
				closeProviderEditor();
				providerJsonBase = JSON.stringify(state.providerLayers?.[activeScope] || {});
			}
			markDirty('providers');
		});
	}
	for (const node of document.querySelectorAll('[id^="route-"]')) {
		node.addEventListener('change', () => markDirty('routes', true));
	}
	$('mcp-save').addEventListener('click', () => {
		post({ type: 'saveMcp', json: $('mcp').value, baseJson: JSON.stringify(mcpJsonBase || mcpServersOf()), scope: activeScope }, 'mcp');
	});
	$('mcp-reset').addEventListener('click', () => {
		markDirty('mcp', false);
		renderReadOnly();
		status('MCP edits discarded.');
	});
	$('mcp-reload').addEventListener('click', () => post({ type: 'reloadMcp' }));
	$('providers-save').addEventListener('click', () => {
		post({ type: 'saveProviders', json: $('providers').value, baseJson: providerJsonBase, scope: activeScope }, 'providers');
	});
	$('providers-reset').addEventListener('click', () => {
		markDirty('providers', false);
		renderModels();
		status('Provider edits discarded.');
	});
	$('providers-add').addEventListener('click', () => guardNavigation(() => post({ type: 'configureModel', scope: activeScope })));
	$('open-local-models').addEventListener('click', () => post({ type: 'openLocalModels' }));
	const localReconnect = $('local-reconnect');
	if (localReconnect) {
		localReconnect.addEventListener('click', () => post({ type: 'reconnectLocal' }));
	}
	$('providers-probe').addEventListener('click', () => post({ type: 'probeProviders' }));
	$('routes-save').addEventListener('click', () => {
		post({
			type: 'saveRoutes',
			routes: {
				compaction: $('route-compaction').value,
				softRoute: $('route-softRoute').value,
				hook: $('route-hook').value,
				dangerReview: $('route-dangerReview').value,
			},
			scope: activeScope,
		}, 'routes');
	});
	$('routes-reset').addEventListener('click', () => {
		markDirty('routes', false);
		fillRoutes();
		status('Routing edits discarded.');
	});
	$('plugins-reload').addEventListener('click', () => post({ type: 'plugins', action: 'reload' }));
	$('plugins-install').addEventListener('click', () => post({ type: 'plugins', action: 'install' }));

	/**
	 * The hover note a table row can carry. `title` is not enough for it: the native tooltip waits
	 * close to a second and is only raised by the element that carries the attribute, so the cells
	 * under the pointer stay blank. This one is a fixed, pointer-transparent card that opens from
	 * any point over the row — fast enough to feel immediate, delayed enough not to flash when the
	 * pointer merely passes through.
	 */
	const rowTip = (() => {
		const DELAY = 120;
		const GAP = 12;
		let node: any = null;
		let timer = 0;
		const place = (x?: any, y?: any) => {
			const rect = node.getBoundingClientRect();
			const left = x + GAP + rect.width > innerWidth - 8 ? x - GAP - rect.width : x + GAP;
			const top = y + GAP + rect.height > innerHeight - 8 ? y - GAP - rect.height : y + GAP;
			node.style.left = `${Math.max(8, left)}px`;
			node.style.top = `${Math.max(8, top)}px`;
		};
		return {
			show(text?: any, x?: any, y?: any) {
				if (!node) {
					node = document.createElement('div');
					node.className = 'row-tip';
					node.setAttribute('role', 'tooltip');
					node.hidden = true;
					document.body.append(node);
				}
				clearTimeout(timer);
				timer = setTimeout(() => {
					node.textContent = text;
					node.hidden = false;
					place(x, y);
				}, DELAY);
			},
			move(x?: any, y?: any) {
				if (node && !node.hidden) {
					place(x, y);
				}
			},
			hide() {
				clearTimeout(timer);
				if (node) {
					node.hidden = true;
				}
			},
		};
	})();

	// The note floats free of its table, so a scroll would strand it over other content: put it away
	// on any scroll. Capture, because the pages scroll inside their own container, not the window.
	document.addEventListener('scroll', rowTip.hide, true);

	/** One tooltip helper for the compact scope bar and any other data-tip control. */
	function bindDataTips() {
		for (const node of document.querySelectorAll('[data-tip]')) {
			if (node.dataset.tipBound) {
				continue;
			}
			node.dataset.tipBound = '1';
			node.addEventListener('pointerenter', (event?: any) => {
				const text = node.dataset.tip || node.title || '';
				if (text) {
					rowTip.show(text, event.clientX, event.clientY);
				}
			});
			node.addEventListener('pointermove', (event?: any) => rowTip.move(event.clientX, event.clientY));
			node.addEventListener('pointerleave', () => rowTip.hide());
			node.addEventListener('focus', () => {
				const text = node.dataset.tip || node.title || '';
				if (!text) {
					return;
				}
				const rect = node.getBoundingClientRect();
				rowTip.show(text, rect.left, rect.bottom);
			});
			node.addEventListener('blur', () => rowTip.hide());
		}
	}

	/**
	 * A read-only table. A row is its cell array, or `{ title, cells }` when the row carries a hover
	 * note. The Tools tab puts a tool's description there — too long to sit in a column of its own.
	 */
	function table(node?: any, headers?: any, rows?: any) {
		rowTip.hide();
		node.innerHTML = '';
		const thead = document.createElement('thead');
		const head = document.createElement('tr');
		for (const header of headers) {
			const th = document.createElement('th');
			th.scope = 'col';
			th.textContent = header;
			head.append(th);
		}
		thead.append(head);
		const tbody = document.createElement('tbody');
		for (const row of rows) {
			const tr = document.createElement('tr');
			if (row.title) {
				// The note is visual first; aria-description keeps it in the accessibility tree for
				// anyone who cannot hover, without replacing the row's own name the way aria-label would.
				tr.setAttribute('aria-description', row.title);
				tr.addEventListener('pointerenter', (event?: any) => rowTip.show(row.title, event.clientX, event.clientY));
				tr.addEventListener('pointermove', (event?: any) => rowTip.move(event.clientX, event.clientY));
				tr.addEventListener('pointerleave', () => rowTip.hide());
			}
			for (const cell of row.cells ?? row) {
				const td = document.createElement('td');
				td.textContent = cell.text;
				if (cell.mono) {
					td.className = 'mono';
				}
				if (cell.num) {
					td.className = 'num';
				}
				tr.append(td);
			}
			tbody.append(tr);
		}
		node.append(thead, tbody);
	}

	/** Show the actual declaration file and direct dependencies alongside each action. */
	function renderPlugins() {
		const plugins = state.plugins || { rows: [], project: '', user: '', writable: '', trusted: true };
		$('plugins-target').textContent = plugins.writable || 'No writable plugin file';
		$('plugin-impact').textContent = plugins.writable
			? 'Default toggle file · ' + plugins.writable + '. Other targets appear by plugin name. Uninstall removes entries from every trusted list.'
			: 'No writable plugin file. You can still inspect dependencies.';
		$('plugins-project').textContent = plugins.project || '(no workspace folder)';
		$('plugins-user').textContent = plugins.user || '(no home)';
		$('plugins-reload').disabled = !plugins.project && !plugins.user;
		$('plugins-note').textContent = [
			plugins.user ? 'Install writes to ' + plugins.user + '.' : '',
			plugins.trusted ? '' : 'Workspace untrusted. Only the User file is active.',
		].filter(Boolean).join(' ');
		const node = $('plugins');
		node.innerHTML = '';
		const head = document.createElement('tr');
		for (const header of ['plugin', 'from', 'resolves to', 'state', '']) {
			const th = document.createElement('th');
			th.textContent = header;
			head.append(th);
		}
		node.append(head);
		for (const row of plugins.rows || []) {
			const tr = document.createElement('tr');
			// PluginHost.fileOf prefers the declaring file. patchFile is only the fallback
			// for a built-in without a project or user entry.
			const configFile = row.source === 'user' ? plugins.user
				: row.source === 'project' ? plugins.trusted && plugins.project : plugins.writable;
			tr.className = 'pg-row';
			tr.title = 'Click for the dependency tree';
			const name = document.createElement('td');
			const tree = document.createElement('button');
			tree.type = 'button';
			tree.className = 'link plugin-tree mono';
			tree.textContent = row.id;
			tree.dataset.sessionReadable = '';
			tree.setAttribute('aria-label', 'View dependencies of ' + row.id);
			tree.addEventListener('click', () => post({ type: 'pluginTree', id: row.id }));
			name.append(tree);
			if (configFile && configFile !== plugins.writable) {
				const target = document.createElement('span');
				target.className = 'plugin-write-target';
				target.textContent = 'Writes to ' + configFile;
				name.append(target);
			}
			const dependents = (row.usedBy || []).join(', ');
			if (dependents) {
				const impact = document.createElement('span');
				impact.className = 'plugin-dependents';
				impact.textContent = 'Used by ' + dependents;
				name.append(impact);
			}
			name.title = row.error || 'View dependencies';
			tr.append(name);
			const from = document.createElement('td');
			from.textContent = row.source;
			tr.append(from);
			const target = document.createElement('td');
			if (row.target === 'built-in') {
				target.textContent = 'built-in';
				target.className = 'mono';
			} else {
				// The resolved path is often longer than the column: a Path button keeps the row
				// one line, and the hover tip carries the full value.
				const pathButton = document.createElement('button');
				pathButton.type = 'button';
				pathButton.className = 'secondary plugin-path';
				pathButton.textContent = 'Path';
				pathButton.dataset.sessionReadable = '';
				pathButton.dataset.tip = row.target;
				pathButton.setAttribute('aria-label', 'Path: ' + row.target);
				target.append(pathButton);
			}
			tr.append(target);
			const status = document.createElement('td');
			status.textContent = row.loaded ? 'loaded' : row.enabled ? 'not loaded' : 'off';
			if (row.error) {
				status.title = row.error;
				status.className = 'plugin-error';
			}
			tr.append(status);
			const actions = document.createElement('td');
			const button = document.createElement('button');
			button.className = 'secondary';
			button.type = 'button';
			button.textContent = row.enabled ? 'Disable' : 'Enable';
			button.disabled = !configFile;
			button.title = configFile
				? button.textContent + ' in ' + configFile + (dependents ? ' · Used by ' + dependents : '')
				: 'No writable plugin file';
			button.addEventListener('click', () => post({ type: 'plugins', action: 'toggle', id: row.id, disabled: row.enabled }));
			actions.append(button);
			// A built-in plugin ships with Comonad and cannot be uninstalled, only turned off;
			// anything else is something the user put there — an installed copy in the library, or a
			// plugin of their own — and can be taken away again (the host asks before it deletes
			// anything).
			if (row.target !== 'built-in') {
				const remove = document.createElement('button');
				remove.className = 'secondary';
				remove.type = 'button';
				remove.textContent = 'Uninstall';
				remove.disabled = !configFile;
				remove.title = 'Remove this plugin — and the copy in your library, when there is one';
				remove.addEventListener('click', () => post({ type: 'plugins', action: 'uninstall', id: row.id }));
				actions.append(remove);
			}
			tr.append(actions);
			tr.addEventListener('click', (event?: any) => {
				if (event.target.closest('button')) {
					return;
				}
				post({ type: 'pluginTree', id: row.id });
			});
			node.append(tr);
		}
		bindDataTips();
	}

	/** The Providers section: definition-grouped rows over the entry list, with a status dot each. */
	function scopedProviders() {
		const layer = state?.layerConfigs?.[activeScope]?.providers;
		if (!layer) {
			return state?.endpoints || [];
		}
		return Object.values(layer).map((entry: any) => {
			const definitionId = entry.provider || entry.id;
			const def = state.definitions?.find((item: any) => item.id === definitionId);
			return { ...entry, definitionId, providerLabel: def?.label || definitionId };
		});
	}

	function providerAction(action: SettingsGuestMessage) {
		guardNavigation(() => {
			if (action.type === 'resetProvider' && action.expected !== null) {
				ask('Remove provider override?', action.id + ' will be removed from ' + action.scope + '. Any lower layer becomes visible.',
					[['Remove override', () => post(action)]]);
			} else {
				post(action);
			}
		});
	}

	function renderProviderList() {
		const node = $('provider-list');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		const endpoints = scopedProviders();
		const statusById = new Map((providerStatus || []).map((row?: any) => [row.id, row]));
		const groups = new Map();
		for (const entry of endpoints) {
			const list = groups.get(entry.definitionId) || { label: entry.providerLabel || entry.definitionId, items: [] };
			list.items.push(entry);
			groups.set(entry.definitionId, list);
		}
		for (const group of groups.values()) {
			const header = document.createElement('div');
			header.className = 'provider-list-group';
			header.textContent = group.label + (group.items.length > 1 ? ` · ${group.items.length}` : '');
			node.append(header);
			for (const entry of group.items) {
				const effective: any = statusById.get(entry.id);
				const shadowed = activeScope === 'user' && state.providerLayers?.workspace?.[entry.id] !== undefined;
				const status = !shadowed && (!effective?.base || effective.base === entry.base) ? effective : undefined;
				// No row yet: the credential read has not landed. Calling that "unknown" painted a
				// fresh provider green and grey at once, so it read as neither working nor broken.
				const pending = !status || status.probing === true;
				const key = shadowed ? 'Workspace overrides' : status ? String(status.key || 'missing') : 'checking…';
				const keyMissing = key === 'missing';
				const row = document.createElement('div');
				row.className = 'provider-list-row';
				row.setAttribute('role', 'button');
				row.tabIndex = 0;
				const dot = document.createElement('span');
				dot.className =
					'provider-dot ' + (status && status.error ? 'is-error' : pending ? 'is-pending' : keyMissing ? 'is-warn' : 'is-ok');
				dot.title = status && status.error
					? status.error
					: !status
						? 'Reading the API key for this endpoint…'
						: status.probing
							? 'Probing the endpoint…'
							: keyMissing
								? 'no key'
								: key;
				row.append(dot);
				const text = document.createElement('span');
				text.className = 'provider-list-text';
				text.textContent = [entry.id, safeHost(entry.base), entry.model].filter(Boolean).join(' · ');
				row.append(text);
				const origin = document.createElement('span');
				origin.className = 'provider-origin';
				origin.textContent = entry.origin || 'user';
				row.append(origin);
				// Where the key comes from. When both a keychain key and an env var exist, the
				// endpoint records which one wins — the row lets the user pick right there.
				const bothAvailable = Boolean(status && status.keyStored && status.keyEnvName);
				if (bothAvailable) {
					const chooser = document.createElement('select');
					chooser.className = 'provider-key provider-key-choose';
					chooser.title = 'Both a keychain key and an environment variable are set — choose which one this endpoint uses';
					chooser.append(
						option(['keychain', 'keychain'], 'keychain'),
						option(['env', `env ${status.keyEnvName}`], 'env'),
					);
					chooser.value = status.keyPreferred === 'env' ? 'env' : 'keychain';
					chooser.addEventListener('click', (event?: any) => event.stopPropagation());
					chooser.addEventListener('change', () =>
						providerAction({ type: 'setKeySource', id: entry.id, base: entry.base, source: chooser.value, scope: activeScope }),
					);
					row.append(chooser);
				} else {
					const keyChip = document.createElement('span');
					const kind = keyMissing ? 'is-missing' : key.startsWith('env ') ? 'is-env' : key.startsWith('keychain') ? 'is-stored' : 'is-unknown';
					keyChip.className = 'provider-key ' + kind;
					keyChip.textContent = key;
					keyChip.title = !status
						? 'Reading the API key for this endpoint…'
						: (keyMissing
							? 'No API key: run "Comonad: Configure Model Provider"'
							: key.startsWith('keychain')
								? `Saved in the VS Code keychain for this endpoint (${key.includes('workspace') ? 'workspace' : 'user'} scope)`
								: key.startsWith('env ')
									? `Read from the ${key.slice(4)} environment variable`
									: (status.error || 'The endpoint could not be resolved')) + ' — click to set the environment variable name';
					keyChip.addEventListener('click', (event?: any) => {
						event.stopPropagation();
						providerAction({ type: 'editKeyEnv', id: entry.id, base: entry.base, scope: activeScope });
					});
					row.append(keyChip);
				}
				const action = (label?: any, type?: any) => {
					const button = document.createElement('button');
					button.type = 'button';
					button.className = 'provider-action';
					button.textContent = label;
					button.addEventListener('click', (event?: any) => {
						event.stopPropagation();
						providerAction(type === 'resetProvider'
							? { type: 'resetProvider', id: entry.id, scope: activeScope, expected: raw }
							: { type, id: entry.id, base: entry.base, scope: activeScope });
					});
					row.append(button);
				};
				const raw = state.providerLayers && state.providerLayers[activeScope]
					? state.providerLayers[activeScope][entry.id]
					: undefined;
				action(raw !== undefined ? 'Reset' : 'Disable', raw !== undefined ? 'resetProvider' : 'disableProvider');
				if (status && status.keyStored && status.storedScope === activeScope) {
					action('Forget key', 'forgetKey');
				}
				row.title = 'Edit this provider';
				row.addEventListener('click', () => {
					if (activeScope !== 'session') {
						guardNavigation(() => openProviderEditor(entry.id));
					}
				});
				row.addEventListener('keydown', (event?: any) => {
					if (event.target !== row) {
						return;
					}
					if (event.key === 'Enter' || event.key === ' ') {
						event.preventDefault();
						row.click();
					}
				});
				node.append(row);
			}
		}
		const layer = (state && state.providerLayers && state.providerLayers[activeScope]) || {};
		let disabled = 0;
		for (const [id, value] of Object.entries(layer)) {
			if (value !== null || endpoints.some((entry?: any) => entry.id === id)) {
				continue;
			}
			disabled += 1;
			const row = document.createElement('div');
			row.className = 'provider-list-row is-disabled';
			const text = document.createElement('span');
			text.className = 'provider-list-text';
			text.textContent = `${id} · disabled in this scope`;
			row.append(text);
			const action = document.createElement('button');
			action.type = 'button';
			action.className = 'provider-action';
			action.textContent = 'Enable';
			action.addEventListener('click', () => providerAction({ type: 'resetProvider', id, scope: activeScope, expected: null }));
			row.append(action);
			node.append(row);
		}
		if (!endpoints.length && !disabled) {
			const empty = document.createElement('p');
			empty.className = 'hint';
			empty.textContent = 'No providers yet — add one to run a model.';
			node.append(empty);
		}
		const issues = (state && state.providerIssues) || [];
		if (issues.length) {
			const problem = document.createElement('div');
			problem.className = 'provider-issues';
			problem.textContent = issues.join('\n');
			node.append(problem);
		}
	}

	/** Read-only local provider rows: they live on the VS Code UI machine. */
	function renderLocalProviders() {
		const node = $('local-provider-list');
		const empty = $('local-provider-empty');
		const status = $('local-provider-status');
		const reconnect = $('local-reconnect');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		const host = (state && state.localModelHost) || {};
		const hostState = host.state || 'idle';
		const rows = (state && state.localProviders) || [];
		const error = host.error || host.catalogError || '';
		const stale = Boolean(host.stale);
		if (status) {
			status.textContent = localStatusText(host, rows.length, error);
			status.dataset.state = hostState;
			status.classList.toggle('is-error', hostState === 'missing' || hostState === 'incompatible' || hostState === 'degraded');
		}
		if (reconnect) {
			reconnect.disabled = hostState === 'connecting' || hostState === 'missing';
		}
		if (empty) {
			empty.hidden = rows.length > 0;
			empty.textContent = !rows.length && hostState === 'missing'
				? 'Comonad Local is not installed. Install the local model host extension to use local providers.'
				: !rows.length && hostState === 'incompatible'
					? 'Comonad Local has an incompatible version. Update both extensions.'
					: !rows.length && hostState === 'degraded'
						? 'Comonad Local is disconnected — press Reconnect.'
						: !rows.length && hostState === 'connecting'
							? 'Connecting to Comonad Local…'
							: 'No local providers configured.';
		}
		for (const row of rows) {
			const item = document.createElement('div');
			item.className = 'provider-list-row';
			const dot = document.createElement('span');
			dot.className = 'provider-dot ' + (row.needsKey || stale ? 'is-warn' : 'is-ok');
			dot.title = stale
				? 'local host disconnected — showing the last known catalog'
				: row.needsKey ? 'no local key' : 'local provider';
			const text = document.createElement('span');
			text.className = 'provider-list-text';
			text.textContent = [row.id, row.base, row.model, row.models > 1 ? row.models + ' models' : ''].filter(Boolean).join(' · ');
			const badge = document.createElement('span');
			badge.className = 'provider-origin';
			badge.textContent = 'local';
			const key = document.createElement('span');
			key.className = 'provider-key ' + (stale || row.needsKey ? 'is-missing' : 'is-stored');
			key.textContent = stale ? 'stale' : row.needsKey ? 'missing key' : 'key ready';
			key.title = stale
				? 'The local host could not be asked; this row is the last known state'
				: row.needsKey
					? 'No key on the local host — open Comonad Local Model Settings to add one'
					: 'The local host holds a key for this provider';
			item.append(dot, text, badge, key);
			item.tabIndex = 0;
			item.setAttribute('role', 'button');
			item.title = 'Open Local Model Settings';
			item.addEventListener('click', () => post({ type: 'openLocalModels', id: row.id }));
			item.addEventListener('keydown', (event?: any) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					post({ type: 'openLocalModels', id: row.id });
				}
			});
			node.append(item);
		}
	}

	/** The one-line bridge state above the local rows: Connected, Connecting, or why it is not. */
	function localStatusText(host?: any, count?: any, error?: any) {
		const version = host && host.localVersion ? 'v' + host.localVersion : '';
		const state = (host && host.state) || 'idle';
		if (state === 'ready') {
			const providers = count ? count + ' provider' + (count === 1 ? '' : 's') : 'no providers';
			return ['Connected', version, providers, host.stale ? 'catalog stale' : '', host.lastOkAt ? 'last ok ' + ago(host.lastOkAt) : '']
				.filter(Boolean)
				.join(' · ');
		}
		if (state === 'connecting') {
			return ['Connecting…', version].filter(Boolean).join(' · ');
		}
		if (state === 'degraded') {
			return ['Disconnected', error, 'press Reconnect'].filter(Boolean).join(' · ');
		}
		if (state === 'missing') {
			return 'Not installed — install the Comonad Local extension on this machine.';
		}
		if (state === 'incompatible') {
			return ['Incompatible version', version, 'update both extensions'].filter(Boolean).join(' · ');
		}
		return 'Not available — install the Comonad Local extension on this machine.';
	}

	function ago(at?: any) {
		const seconds = Math.max(0, Math.round((Date.now() - Number(at)) / 1000));
		if (seconds < 60) {
			return seconds + 's ago';
		}
		return Math.round(seconds / 60) + 'm ago';
	}

	let editingProvider = '';
	let providerEditorDirty = false;
	let providerJsonBase: string | undefined;
	let providerDraft: {
		id: string;
		scope: string;
		baseJson: string;
		entry: Record<string, any>;
		fields: Record<string, any>;
		sent?: Record<string, any>;
	} | undefined;

	function acceptProviderWrite(action: SettingsGuestMessage) {
		const baseline = JSON.stringify(state.providerLayers?.[activeScope] || {});
		if (action.type === 'saveProviders') {
			providerJsonBase = baseline;
		} else if (action.type === 'saveProvider' && providerDraft) {
			providerDraft.baseJson = baseline;
			providerDraft.entry = action.entry as Record<string, any>;
			providerDraft.fields = providerDraft.sent || providerDraft.fields;
		}
	}

	function providerPatch() {
		if (!providerDraft || providerDraft.scope !== activeScope) {
			throw new Error('Choose the provider again in the current scope.');
		}
		const fields = readProviderEditor();
		const original = providerDraft.fields;
		const entry = { ...providerDraft.entry };
		delete entry.origin;
		for (const name of new Set([...Object.keys(original), ...Object.keys(fields)])) {
			if (JSON.stringify(fields[name]) === JSON.stringify(original[name])) {
				continue;
			}
			if (Object.hasOwn(fields, name)) {
				entry[name] = fields[name];
			} else {
				delete entry[name];
			}
		}
		providerDraft.sent = fields;
		return entry;
	}


	function jsonField(id?: any, fallback?: any) {
		const node = $(id);
		const text = node ? String(node.value || '').trim() : '';
		if (!text) {
			return fallback;
		}
		return readJson(id, text);
	}

	function setProviderEditorDirty(dirty?: any) {
		providerEditorDirty = Boolean(dirty);
		markDirty('provider', providerEditorDirty);
		$('providers').readOnly = providerEditorDirty;
		$('providers').title = providerEditorDirty ? 'Save or discard the provider form to edit JSON.' : '';
		for (const id of ['pe-set-key', 'pe-forget-key']) {
			$(id).disabled = providerEditorDirty;
			$(id).title = providerEditorDirty
				? 'Save or discard provider changes before managing this key.'
				: activeScope + ' · ' + safeHost(providerDraft?.entry.base);
		}
		const badge = $('provider-editor-dirty');
		if (badge) {
			badge.hidden = !providerEditorDirty;
		}
	}

	function fillDefinitionSelect(current?: any) {
		const node = $('pe-definition');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		for (const def of (state && state.definitions) || []) {
			node.append(option([def.id, def.label || def.id], ''));
		}
		if (current) {
			node.value = current;
		}
	}

	function fillWireSelect(definitionId?: any, current?: any) {
		const node = $('pe-wire');
		if (!node) {
			return;
		}
		const def = ((state && state.definitions) || []).find((row?: any) => row.id === definitionId);
		node.innerHTML = '';
		node.append(option(['', 'Default (catalog family)'], ''));
		for (const wire of (def && def.wires) || []) {
			node.append(option([wire, wire], ''));
		}
		node.value = current || '';
	}

	function openProviderEditor(id?: any, refresh = false) {
		const editor = $('provider-editor');
		const entry = state?.layerConfigs?.[activeScope]?.providers?.[id];
		if (!editor || !entry || activeScope === 'session') {
			if (editor && !providerEditorDirty) {
				closeProviderEditor();
			}
			return;
		}
		editingProvider = entry.id;
		editor.hidden = false;
		const owns = !!state.providerLayers?.[activeScope]?.[id];
		$('provider-editor-title').textContent = (owns ? 'Edit ' : 'Override ') + entry.id + ' · ' + activeScope;
		$('pe-save').textContent = owns ? 'Save provider' : 'Create override';
		$('pe-id').value = entry.id;
		$('pe-id').disabled = true;
		fillDefinitionSelect(entry.provider || entry.id);
		$('pe-base').value = entry.base || '';
		fillWireSelect(entry.provider || entry.id, entry.wire || '');
		$('pe-model').value = entry.model || '';
		$('pe-key-source').value = entry.keySource === 'env' ? 'env' : 'keychain';
		$('pe-key-env').value = Array.isArray(entry.keyEnv) ? entry.keyEnv.join(', ') : entry.keyEnv || '';
		$('pe-chat-path').value = entry.chatPath || '';
		$('pe-models-path').value = entry.modelsPath || '';
		const dump = (value?: any) => (value === undefined ? '' : JSON.stringify(value, null, 2));
		$('pe-headers').value = dump(entry.headers);
		$('pe-options').value = dump(entry.options);
		$('pe-retry').value = dump(entry.retry);
		$('pe-timeouts').value = dump(entry.timeouts);
		$('pe-fallback').value = dump(entry.fallback);
		$('pe-models').value = dump(entry.models);
		$('pe-model-rules').value = dump(entry.modelRules);
		$('pe-auth').value = dump(entry.auth);
		$('provider-editor-errors').hidden = true;
		providerDraft = {
			id, scope: activeScope, entry, fields: readProviderEditor(),
			baseJson: JSON.stringify(state.providerLayers?.[activeScope] || {}),
		};
		setProviderEditorDirty(false);
		if (!refresh) {
			editor.scrollIntoView({ block: 'nearest' });
			$('pe-base').focus();
		}
	}

	function closeProviderEditor() {
		clearFormErrors($('provider-editor'));
		editingProvider = '';
		providerDraft = undefined;
		setProviderEditorDirty(false);
		const editor = $('provider-editor');
		if (editor) {
			editor.hidden = true;
		}
	}

	function readProviderEditor() {
		const id = String($('pe-id').value || editingProvider).trim().toLowerCase();
		const definition = String($('pe-definition').value || id);
		const keyEnv = String($('pe-key-env').value || '')
			.split(',')
			.map((name?: any) => name.trim())
			.filter(Boolean);
		const entry: any = {
			id,
			base: String($('pe-base').value || '').trim(),
			model: String($('pe-model').value || '').trim(),
			keySource: $('pe-key-source').value === 'env' ? 'env' : 'keychain',
		};
		if (definition && definition !== id) {
			entry.provider = definition;
		}
		if ($('pe-wire').value) {
			entry.wire = $('pe-wire').value;
		}
		if (keyEnv.length) {
			entry.keyEnv = keyEnv.length === 1 ? keyEnv[0] : keyEnv;
		}
		if ($('pe-chat-path').value.trim()) {
			entry.chatPath = $('pe-chat-path').value.trim();
		}
		if ($('pe-models-path').value.trim()) {
			entry.modelsPath = $('pe-models-path').value.trim();
		}
		const optional = [
			['headers', 'pe-headers'],
			['options', 'pe-options'],
			['retry', 'pe-retry'],
			['timeouts', 'pe-timeouts'],
			['fallback', 'pe-fallback'],
			['models', 'pe-models'],
			['modelRules', 'pe-model-rules'],
			['auth', 'pe-auth'],
		];
		for (const [key, field] of optional) {
			const value = jsonField(field, undefined);
			if (value !== undefined) {
				entry[key] = value;
			}
		}
		return entry;
	}

	function bindProviderEditor() {
		const editor = $('provider-editor');
		if (!editor) {
			return;
		}
		editor.addEventListener('input', () => setProviderEditorDirty(true));
		editor.addEventListener('change', () => setProviderEditorDirty(true));
		$('pe-definition').addEventListener('change', () => fillWireSelect($('pe-definition').value, $('pe-wire').value));
		$('pe-save').addEventListener('click', () => {
			try {
				const entry = providerPatch();
				$('provider-editor-errors').hidden = true;
				post({ type: 'saveProvider', entry, baseJson: providerDraft.baseJson, scope: providerDraft.scope }, 'provider');
			} catch (error: any) {
				reportInputError(error);
				if (!(error instanceof FieldError)) {
					const box = $('provider-editor-errors');
					box.hidden = false;
					box.textContent = error.message;
				}
			}
		});
		$('pe-cancel').addEventListener('click', () => guardNavigation(closeProviderEditor));
		$('pe-delete').addEventListener('click', () => {
			if (providerDraft) {
				const { id, scope, entry } = providerDraft;
				guardNavigation(() => post({ type: 'deleteProvider', id, scope, base: entry.base }));
			}
		});
		for (const [button, type] of [['pe-set-key', 'setProviderKey'], ['pe-forget-key', 'forgetKey']] as const) {
			$(button).addEventListener('click', () => {
				if (providerDraft && !providerEditorDirty && activeScope === providerDraft.scope) {
					post({ type, id: providerDraft.id, scope: providerDraft.scope, base: providerDraft.entry.base });
				}
			});
		}
	}

	/** A summary follows the saved, chat-effective model. The editable pick can belong to a
	 * different scope. Catalog and credential reads describe setup only, never a model call. */
	function renderModelSummary() {
		const current = state?.sessionConfig || state?.config;
		const action = $('model-summary-action');
		if (!current || !action) {
			return;
		}
		const ref = current.model || 'auto';
		const source = state.session?.overrides?.includes('model') ? 'Session'
			: state.layerKeys?.workspace?.includes('model') ? 'Workspace'
				: state.layerKeys?.user?.includes('model') ? 'User' : 'Default';
		const automatic = /^(?:(?:local|remote)\/)?auto$/.test(ref);
		const models = state.models || [];
		// Auto prefers the first keyed local choice, then the first local choice, then
		// the first runtime provider. A named remote provider must never silently fall back.
		const locals = models.filter((item) => item.id.startsWith('local/') && item.id !== 'local/auto');
		const localAuto = locals.find((item) => !item.needsKey) || locals[0];
		const local = ref.startsWith('local/') || (ref === 'auto' && Boolean(localAuto || models.find((item) => item.id === 'auto')?.scope === 'local'));
		const providers = local ? state.localProviders || [] : state.endpoints || [];
		const qualified = automatic && local ? localAuto?.id || ref : ref;
		const id = qualified.replace(/^(local|remote)\//, '').split(':')[0];
		const entry = id === 'auto' ? providers[0] : providers.find((item) => item.id === id);
		const choice = models.find((item) => item.id.replace(/^remote\//, '') === qualified.replace(/^remote\//, ''));
		const pick = automatic && local && localAuto ? localAuto.id
			: entry && (automatic || !ref.includes(':')) ? (local ? 'local/' : '') + [entry.id, entry.model].filter(Boolean).join(':') : ref;
		const route = local ? 'Comonad Local' : automatic && !entry ? 'No provider selected' : 'Workspace host';
		const scope = state.folderOpen && state.trusted ? 'workspace' : 'user';
		const available = state.localModelHost || {};
		const host = safeHost(entry?.base);
		const origin = entry?.origin === 'workspace' ? 'workspace' : 'user';
		const status = !local && entry && providerStatus.find((row) => row.id === entry.id && row.base === entry.base);
		const setAction = (text: string, run: () => void) => {
			action.hidden = false;
			action.textContent = text;
			action.onclick = run;
		};
		const chooseAnother = () => navigate({
			type: 'navigate', tab: 'models', field: 'model', scope: state.session ? 'session' : scope, sessionId: state.session?.id,
		});
		const refreshCatalog = () => guardNavigation(() => {
			if (!local) {
				post({ type: 'probeProviders' });
			}
			post({ type: 'refresh' });
		});
		const label = automatic ? (entry ? 'Auto → ' + pick : 'Auto') : pick;
		$('model-summary-name').textContent = (state.session ? 'Next turn' : 'New chats') + ' · ' + label;
		$('model-summary-route').textContent = [source, route, host].filter(Boolean).join(' · ');
		action.hidden = true;
		action.onclick = null;
		let note = '';
		if (local && (available.stale || available.state !== 'ready')) {
			if (available.state === 'missing' || available.state === 'incompatible') {
				note = available.state === 'missing' ? 'Install Comonad Local on this computer.' : 'Update Comonad Local on this computer.';
				setAction('Choose another model', chooseAnother);
			} else if (available.state === 'connecting') {
				note = 'Connecting to Comonad Local…';
			} else {
				note = 'Local host unavailable. Cached models may be stale.';
				setAction('Reconnect', () => post({ type: 'reconnectLocal' }));
			}
		} else if (automatic && !entry) {
			note = 'Choose where requests should run.';
			setAction('Configure model…', () => guardNavigation(() => post({ type: 'configureModel', scope: activeScope === 'session' ? scope : activeScope })));
		} else if (!entry) {
			note = 'The selected provider is unavailable. Your saved pick is unchanged.';
			setAction('Choose model', chooseAnother);
		} else if (status?.key === 'unknown' && status.error) {
			note = 'Cannot resolve this provider. Check its configuration.';
			setAction('Review provider…', () => navigate({
				type: 'navigate', tab: 'models', field: 'pe-base', scope: origin, providerId: entry.id,
			}));
		} else if (status?.key === 'missing' || (local && (choice?.needsKey || entry.needsKey))) {
			note = 'Missing API key · ' + entry.id;
			setAction(local ? 'Set local key…' : 'Set key…', () => {
				if (local) {
					post({ type: 'openLocalModels', id: entry.id });
				} else {
					navigate({ type: 'navigate', tab: 'models', field: 'pe-set-key', scope: origin, providerId: entry.id });
				}
			});
		} else if (status?.error || (local && available.catalogError)) {
			note = 'Catalog unavailable. The saved model is unchanged.';
			setAction('Retry catalog', refreshCatalog);
		} else if (!local && (!status || status.probing || !status.key || status.key === 'unknown')) {
			note = 'Checking provider…';
		} else if (!automatic && ref.includes(':') && !choice) {
			note = 'Not in the current catalog. Manually entered model IDs are kept.';
			setAction('Refresh catalog', refreshCatalog);
		} else {
			const listed = (local ? entry.models : status.listed) || 0;
			note = (local ? 'Local host connected · ' : '') + 'Key available · ' + listed + (listed === 1 ? ' model listed' : ' models listed');
		}
		$('model-summary-status').textContent = note;
	}

	function renderPolicySummary() {
		const current = state.sessionConfig || state.config;
		if (!$('policy-summary') || !current) {
			return;
		}
		$('policy-target').textContent = (state.session ? 'Next turn · ' + (state.session.title || 'Untitled chat') : 'New chats') +
			'. Select a check to edit the current scope. Running turns keep their existing policy.';
		const rules = current.permissions || {};
		const sandbox = state.environment?.sandbox === 'none' ? 'no-sandbox' : current.sandboxMode;
		const values = {
			mode: valueLabel('mode', current.mode),
			network: current.network ? 'On' : 'Off',
			'rules-deny': ['deny', 'ask', 'allow'].map((key) => (rules[key]?.length || 0) + ' ' + key).join(' · '),
			approval: valueLabel('approval', current.approval),
			'approval-response': valueLabel('approvalResponse', current.approvalResponse),
			'sandbox-mode': valueLabel('sandboxMode', sandbox),
		};
		for (const button of $('policy-summary').querySelectorAll('button')) {
			const field = button.dataset.field;
			button.querySelector('strong').textContent = values[field];
			button.onclick = () => {
				const control = $(field);
				control.scrollIntoView({ block: 'center' });
				control.focus({ preventScroll: true });
			};
		}
		const warnings = [];
		if (sandbox === 'no-sandbox' && current.network && current.mode === 'aw') {
			warnings.push('Writable shells can run unconfined with network access.');
		} else if (sandbox === 'no-sandbox' && ['sw', 'aw', 'plan'].includes(current.mode)) {
			warnings.push('No sandbox permits file access outside the workspace.');
		}
		if (current.mode === 'aw' && ['universal_accept', 'blacklist_reject'].includes(current.approval) && current.dangerousCommands === 'allow') {
			warnings.push('Dangerous commands can run without confirmation.');
		}
		if (current.approvalResponse === 'never' && (current.approval === 'manual' || rules.ask?.length)) {
			warnings.push('A call requiring approval will be denied without prompting.');
		}
		const warning = $('policy-warning');
		warning.hidden = !warnings.length;
		warning.textContent = warnings.length ? 'Policy warning · ' + warnings.join(' ') : '';
	}

	function renderDisplayExample() {
		const examples = {
			rendered: 'Example · A folded file-read card, then the reply.',
			token: 'Example · Just the assistant’s reply after the file read.',
			raw: 'Example · The full file-read record alongside the reply.',
		};
		$('display-example').textContent = examples[$('display').value] || '';
	}

	function sharedScope() {
		return activeScope === 'session' ? (state.folderOpen && state.trusted ? 'workspace' : 'user') : activeScope;
	}

	// Jump links move focus only. They never flip policy switches or submit a draft.
	for (const link of document.querySelectorAll('button[data-jump]')) {
		link.addEventListener('click', () => navigate({
			type: 'navigate', tab: link.dataset.jump, field: link.dataset.field,
			scope: ['ui', 'models'].includes(link.dataset.jump) ? sharedScope() : activeScope,
			sessionId: state?.session?.id,
		}));
	}
	$('display')?.addEventListener('change', renderDisplayExample);

	/** The Models tab: the provider list, the JSON map, its status, and the routes. */
	function renderModels() {
		renderProviderStatus();
		renderLocalProviders();
		if (editingProvider && !providerEditorDirty) {
			openProviderEditor(editingProvider, true);
		}
		const providers = $('providers');
		if (providers && !editorDirty('providers') && document.activeElement !== providers) {
			const layer = (state && state.providerLayers && state.providerLayers[activeScope]) || {};
			const text = JSON.stringify(layer, null, 2);
			if (providers.value !== text) {
				providers.value = text;
			}
		}
		fillRoutes();
	}

	// As each endpoint responds, keep the editor and all four route pickers intact.
	function renderProviderStatus() {
		renderModelSummary();
		renderProviderList();
		const status = $('provider-status');
		if (status) {
			status.innerHTML = '';
			// Five fixed columns; what a fixed width cannot hold — the definition, the endpoint
			// URL, the prefix/skip rules, the fallback chain — rides in the row's hover note.
			table(
				status,
				['provider', 'model', 'key', 'listed', 'error'],
				providerStatus.map((row?: any) => ({
					title: [
						row.definitionId !== row.id ? `provider: ${row.definitionId}` : '',
						row.base,
						row.rules ? `rules: ${row.rules}` : '',
						row.fallback ? `fallback: ${row.fallback}` : '',
					]
						.filter(Boolean)
						.join('\n'),
					cells: [
						{ text: row.id, mono: true },
						{ text: row.model, mono: true },
						{ text: row.key, mono: row.key.startsWith('env ') },
						{ text: String(row.listed), num: true },
						{ text: row.error || '' },
					],
				})),
			);
		}
	}

	type McpMap = Record<string, Record<string, any>>;
	interface ServerDraft {
		scope: string;
		id: string;
		base: McpMap;
		initial: Record<string, any>;
		sent?: Record<string, any>;
		deleting?: boolean;
	}
	let serverDraft: ServerDraft | undefined;
	let mcpJsonBase: McpMap | undefined;

	function mcpServersOf(): McpMap {
		if (activeScope === 'session') {
			return state?.mcpServers || {};
		}
		return state?.mcpLayers?.[activeScope] || {};
	}

	/** Running servers belong to the effective list. A User entry with the same ID as a
	 * Workspace entry must never borrow that connection's status. */
	function mcpAvailability(id: string, row: any, shadowed: boolean) {
		if (shadowed) {
			return 'Overridden by Workspace';
		}
		if (row?.enabled === false) {
			return 'Disabled';
		}
		const running = state.mcp?.find((server) => server.name === id);
		if (running?.error) {
			return 'Connection error';
		}
		if (running?.connected) {
			return 'Connected · ' + running.tools + (running.tools === 1 ? ' tool' : ' tools');
		}
		return running ? 'Disconnected' : 'Not running';
	}

	function renderMcpList() {
		const node = $('mcp-list');
		if (!node) {
			return;
		}
		node.replaceChildren();
		const servers = mcpServersOf();
		const own = state.layerKeys?.[activeScope]?.includes('mcpServers');
		const inherited = activeScope === 'workspace' && !own ? state.mcpLayers?.user || {} : {};
		const note = document.createElement('p');
		note.className = 'hint';
		note.textContent = activeScope === 'session'
			? 'MCP servers are shared. Choose User or Workspace to edit them.'
			: activeScope === 'workspace'
				? own
					? 'Workspace replaces the User server list. Remove the override to inherit it again.'
					: 'Workspace inherits the User list. Saving a workspace list replaces the entire inherited list.'
				: state.layerKeys?.workspace?.includes('mcpServers')
					? 'This workspace uses its own server list. Changes here update the User list only.'
					: 'User servers apply in workspaces without a server list.';
		node.append(note);
		if (activeScope === 'workspace' && own) {
			const reset = document.createElement('button');
			reset.type = 'button';
			reset.className = 'secondary';
			reset.textContent = 'Use User server list';
			reset.onclick = () => guardNavigation(() => ask('Remove the Workspace server list?',
				'Workspace servers will be replaced by the User list.', [['Use User list', () => {
					closeMcpEditor();
					post({ type: 'resetSetting', scope: 'workspace', key: 'mcpServers' });
				}]]));
			node.append(reset);
		}
		const workspaceList = state.layerKeys?.workspace?.includes('mcpServers');
		const source = activeScope === 'workspace' || (activeScope === 'session' && workspaceList) ? 'Workspace' : 'User';
		for (const [id, row] of Object.entries(servers)) {
			const item = document.createElement('button');
			item.type = 'button';
			item.className = 'provider-list-row';
			item.disabled = activeScope === 'session';
			const text = document.createElement('span');
			text.className = 'provider-list-text';
			text.textContent = [id, row?.command || safeHost(row?.url)].filter(Boolean).join(' · ');
			const detail = document.createElement('span');
			detail.className = 'mcp-availability';
			detail.textContent = source + ' · ' + mcpAvailability(id, row, activeScope === 'user' && workspaceList);
			item.append(text, detail);
			item.addEventListener('click', () => guardNavigation(() => openMcpEditor(id)));
			node.append(item);
		}
		if (Object.keys(inherited).length) {
			const inheritedList = document.createElement('p');
			inheritedList.className = 'hint';
			inheritedList.textContent = 'Inherited from User · ' + Object.entries(inherited)
				.map(([id, row]) => id + ' (' + mcpAvailability(id, row, false) + ')').join(', ');
			const copy = document.createElement('button');
			copy.type = 'button';
			copy.className = 'secondary';
			copy.textContent = 'Copy User list to Workspace…';
			copy.onclick = () => guardNavigation(() => ask('Create a Workspace override?',
				'The copy can include environment values or HTTP headers. Review the draft before saving it to the workspace file.',
				[['Create draft', () => {
					closeMcpEditor();
					mcpJsonBase = mcpServersOf();
					$('mcp').value = JSON.stringify(inherited, null, 2);
					$('mcp').closest('details').open = true;
					markDirty('mcp');
					$('mcp').focus();
				}]]));
			node.append(inheritedList, copy);
		} else if (!Object.keys(servers).length) {
			const empty = document.createElement('p');
			empty.className = 'hint';
			empty.textContent = 'No MCP servers in this list.';
			node.append(empty);
		}
	}

	function safeHost(value?: string) {
		try {
			return value ? new URL(value).host : '';
		} catch {
			return '';
		}
	}

	function syncMcpKind() {
		const http = $('mcp-kind') && $('mcp-kind').value === 'http';
		if ($('mcp-stdio-fields')) {
			$('mcp-stdio-fields').hidden = http;
		}
		if ($('mcp-http-fields')) {
			$('mcp-http-fields').hidden = !http;
		}
	}

	function openMcpEditor(id?: any) {
		const editor = $('mcp-editor');
		if (!editor) {
			return;
		}
		const servers = mcpServersOf();
		const row = id ? servers[id] || {} : {};
		editor.hidden = false;
		$('mcp-id').value = id || '';
		$('mcp-id').disabled = Boolean(id);
		$('mcp-kind').value = row.url ? 'http' : 'stdio';
		$('mcp-command').value = row.command || '';
		$('mcp-args').value = Array.isArray(row.args) ? row.args.join('\n') : '';
		$('mcp-env').value = row.env
			? Object.keys(row.env)
					.map((key) => key + '=' + row.env[key])
					.join('\n')
			: '';
		$('mcp-url').value = row.url || '';
		$('mcp-headers').value = row.headers ? JSON.stringify(row.headers, null, 2) : '';
		$('mcp-capability').value = row.capability || '';
		$('mcp-timeout').value = String(row.timeoutMs ?? '');
		$('mcp-enabled').checked = row.enabled !== false;
		syncMcpKind();
		serverDraft = { id: id || '', scope: activeScope, base: servers, initial: mcpInputs() };
		$('mcp-editor-save').disabled = true;
		$('mcp-editor-delete').hidden = !id;
		$('mcp-editor-save').textContent = 'Save server · ' + activeScope;
		$(id ? 'mcp-kind' : 'mcp-id').focus();
	}

	/** Only update changed controls. Some values such as multiline arguments can't round-trip
	 * through the form, and extra settings may only be visible in the JSON editor. */
	function mcpInputs() {
		return Object.fromEntries(
			[...$('mcp-editor').querySelectorAll('input,select,textarea')].map((field: any) =>
				[field.id.slice(4), field.type === 'checkbox' ? field.checked : field.value]),
		);
	}

	function readMcpEditor(draft: ServerDraft) {
		const fields = mcpInputs();
		const id = String(fields.id || '').trim();
		if (!id || ['__proto__', 'prototype', 'constructor'].includes(id)) {
			throw new FieldError('mcp-id', 'Enter a valid server name.');
		}
		if (id !== draft.id && Object.hasOwn(draft.base, id)) {
			throw new FieldError('mcp-id', 'A server with that name already exists. Edit that row or choose another name.');
		}
		const row = { ...draft.base[draft.id] };
		const changed = (name: string) => !draft.id || fields[name] !== draft.initial[name];
		const http = fields.kind === 'http';
		const removed = http ? ['command', 'args', 'env'] : ['url', 'headers'];
		const switched = Boolean(draft.id && changed('kind'));
		if (switched) {
			for (const field of removed) {
				delete row[field];
			}
		}
		function update(key: string, value: unknown) {
			if (value === undefined || value === '') {
				delete row[key];
			} else {
				row[key] = value;
			}
		}
		const address = http ? 'url' : 'command';
		if (changed(address) || switched) {
			row[address] = fields[address].trim();
		}
		if (!row[address]) {
			throw new FieldError('mcp-' + address, http ? 'Enter an HTTP server URL.' : 'Enter a server command.');
		}
		if (http) {
			if (changed('headers') || switched) {
				const headers = jsonField('mcp-headers', undefined);
				if (headers !== undefined && (!headers || typeof headers !== 'object' || Array.isArray(headers) ||
					Object.values(headers).some((value) => typeof value !== 'string'))) {
					throw new FieldError('mcp-headers', 'Headers must be a JSON object with string values.');
				}
				update('headers', headers);
			}
		} else {
			if (changed('args') || switched) {
				const args = fields.args.split('\n').filter((line: string) => line.length);
				update('args', args.length ? args : undefined);
			}
			if (changed('env') || switched) {
				const env: Record<string, string> = Object.create(null);
				for (const line of fields.env.split('\n')) {
					if (!line.trim()) {
						continue;
					}
					const at = line.indexOf('=');
					const name = line.slice(0, at).trim();
					if (at <= 0 || !name || Object.hasOwn(env, name)) {
						throw new FieldError('mcp-env', 'Enter one unique NAME=value per line.');
					}
					env[name] = line.slice(at + 1);
				}
				update('env', Object.keys(env).length ? env : undefined);
			}
		}
		if (changed('capability')) {
			update('capability', fields.capability.trim());
		}
		if (changed('timeout')) {
			if (!$('mcp-timeout').checkValidity()) {
				throw new FieldError('mcp-timeout', 'Timeout must be a non-negative whole number of milliseconds.');
			}
			update('timeoutMs', fields.timeout === '' ? undefined : Number(fields.timeout));
		}
		if (changed('enabled')) {
			row.enabled = fields.enabled;
		}
		return { id, row, removed: switched ? removed.filter((key) => Object.hasOwn(draft.base[draft.id], key)) : [] };
	}

	function acceptMcpWrite(json: string, key: string) {
		const servers = JSON.parse(json);
		if (state.mcpLayers) {
			state.mcpLayers[activeScope] = servers;
		}
		if (key === 'server' && serverDraft) {
			serverDraft.base = servers;
			const fields = serverDraft.sent || serverDraft.initial;
			serverDraft.initial = fields;
			serverDraft.sent = undefined;
			serverDraft.id = fields.id.trim();
			$('mcp-id').disabled = true;
		} else {
			mcpJsonBase = servers;
		}
	}
	function closeMcpEditor() {
		clearFormErrors($('mcp-editor'));
		serverDraft = undefined;
		mcpJsonBase = undefined;
		$('mcp-editor').hidden = true;
		$('mcp').readOnly = false;
		$('mcp').title = '';
	}
	function saveMcpServers(servers: McpMap, base: McpMap, scope: string) {
		if (!serverDraft || saving.has('server')) {
			return;
		}
		serverDraft.sent = mcpInputs();
		serverDraft.deleting = !Object.hasOwn(servers, serverDraft.sent.id.trim());
		$('mcp-id').disabled = true;
		// A delete has no next row on which to apply newer edits.
		$('mcp-editor').inert = serverDraft.deleting;
		const json = JSON.stringify(servers, null, 2);
		$('mcp').value = json;
		post({ type: 'saveMcp', json, scope, baseJson: JSON.stringify(base) }, 'server');
	}

	function bindMcpEditor() {
		if (!$('mcp-add')) {
			return;
		}
		$('mcp-add').addEventListener('click', () => guardNavigation(() => openMcpEditor('')));
		$('mcp-kind').addEventListener('change', syncMcpKind);
		const changed = () => {
			if (!serverDraft) {
				return;
			}
			markDirty('server');
			$('mcp').readOnly = true;
			$('mcp').title = 'Save or discard the server form to edit JSON.';
			try {
				const { id, row } = readMcpEditor(serverDraft);
				$('mcp').value = JSON.stringify({ ...serverDraft.base, [id]: row }, null, 2);
			} catch {
				// Keep the last valid preview while typing. Report errors on Save.
			}
		};
		$('mcp-editor').addEventListener('input', changed);
		$('mcp-editor').addEventListener('change', changed);
		$('mcp-editor-cancel').addEventListener('click', () => guardNavigation(closeMcpEditor));
		$('mcp-editor-save').addEventListener('click', () => {
			const current = serverDraft;
			if (!current || activeScope !== current.scope) {
				return;
			}
			try {
				const { id, row, removed } = readMcpEditor(current);
				const save = () => saveMcpServers({ ...current.base, [id]: row }, current.base, current.scope);
				if (removed.length) {
					ask('Change transport for “' + id + '”?', 'Saving removes ' + removed.join(', ') + '.', [['Change and save', save]]);
				} else {
					save();
				}
			} catch (error: any) {
				reportInputError(error);
			}
		});
		$('mcp-editor-delete').addEventListener('click', () => {
			const current = serverDraft;
			if (!current?.id || activeScope !== current.scope || saving.has('server')) {
				return;
			}
			ask('Delete server “' + current.id + '”?', 'This removes the entry and unsaved changes from ' + current.scope + '.',
				[['Delete server', () => {
					const next = { ...current.base };
					delete next[current.id];
					markDirty('server');
					saveMcpServers(next, current.base, current.scope);
				}]]);
		});
	}

	function renderReadOnly() {
		renderMcpList();
		const mcp = $('mcp');
		if (mcp && !editorDirty('mcp') && !editorDirty('server') && document.activeElement !== mcp) {
			const text = JSON.stringify(mcpServersOf(), null, 2);
			if (mcp.value !== text) {
				mcp.value = text;
			}
		}
		$('mcp-status').innerHTML = '';
		table($('mcp-status'), ['server', 'connected', 'tools', 'error'], (state.mcp || []).map((item?: any) => [
			{ text: item.name, mono: true },
			{ text: item.connected ? 'yes' : 'no' },
			{ text: String(item.tools), num: true },
			{ text: item.error || '' },
		]));
	}

	/* ------------------------------------------------------------------ prompts */

	// The Prompts tab edits Comonad's blocks; the Tools tab orders and switches tool definitions.
	// The host reads the slice on demand.
	let promptsData: any = null;
	/** The editable copy: arrays whose order is the send order. */
	let promptLayout: any = null;
	/** The row being dragged: { group, index }, or null. */
	let promptDrag: any = null;
	/** The open per-row sheet, or null. One at a time; the row it was opened from gets the focus back. */
	let promptDialog: any = null;
	let promptDialogOpener: any = null;
	let promptDialogSave: any = null;
	let promptDialogGroup: any = null;

	const promptKey = (group?: any, row?: any) => group + ':' + (group === 'comonad' ? row.id : row.name);

	function acceptPrompts(data?: any, saved?: any) {
		if (!data) {
			return;
		}
		promptsData = data;
		const nextComonad = (data.comonad || []).map((row?: any) => ({ ...row }));
		const nextTools = (data.tools || []).map((row?: any) => ({ ...row }));
		// A push can land while the user is editing. Only a save response (or a clean form) replaces
		// the local copy; a dirty one keeps its edits and merely refreshes the banner.
		if (!promptLayout) {
			promptLayout = { comonad: nextComonad, tools: nextTools };
			promptDirty = false;
			toolsDirty = false;
		} else {
			if (saved === 'prompts' || !promptDirty) {
				if (promptDialogGroup === 'comonad') {
					closePromptDialog();
				}
				promptLayout.comonad = nextComonad;
				if (saved === 'prompts') {
					promptDirty = false;
				}
			} else {
				const live = new Map<string, any>(nextComonad.map((row) => [row.id, row]));
				for (const row of promptLayout.comonad) {
					const block = live.get(row.id);
					row.body = block?.body || '';
					row.text = block?.text || '';
					row.tokens = block?.tokens || 0;
				}
			}
			if (saved === 'tools' || !toolsDirty) {
				if (promptDialogGroup === 'tools') {
					closePromptDialog();
				}
				promptLayout.tools = nextTools;
				if (saved === 'tools') {
					toolsDirty = false;
				}
			} else {
				// Preserve draft order and switches when a new chat changes availability.
				const live = new Map<string, any>(nextTools.map((row) => [row.name, row]));
				for (const row of promptLayout.tools) {
					row.visible = live.get(row.name)?.visible === true;
					row.reason = live.get(row.name)?.reason;
				}
			}
		}
		renderPrompts();
		renderTools();
	}

	function renderPromptNotice() {
		$('prompts-note').textContent = promptDirty ? 'Unsaved template edits are excluded from the preview.' : '';
	}

	function promptMarkDirty() {
		markDirty('prompts');
		renderPromptNotice();
		updatePromptSave();
	}

	function toolsMarkDirty() {
		markDirty('tools');
		updatePromptSave();
	}

	function markLayoutDirty(group?: any) {
		if (group === 'tools') {
			toolsMarkDirty();
		} else {
			promptMarkDirty();
		}
	}

	function movePromptRow(group?: any, from?: any, to?: any) {
		const rows = promptLayout && promptLayout[group];
		if (!rows || from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) {
			return;
		}
		const moved = rows.splice(from, 1)[0];
		rows.splice(to, 0, moved);
		markLayoutDirty(group);
		renderPrompts();
		renderTools();
	}

	function promptRowElement(group?: any, row?: any, index?: any) {
		const item = document.createElement('div');
		item.className = 'pr-item' + (row.enabled === false ? ' is-off' : '');
		const reorder = activeScope !== 'session' && (group !== 'tools' || $('tl-filter').value === 'all');
		item.draggable = reorder;
		item.addEventListener('dragstart', (event?: any) => {
			promptDrag = { group, index };
			item.classList.add('is-dragging');
			event.dataTransfer.effectAllowed = 'move';
			// Firefox needs some data on the transfer before it starts a drag.
			event.dataTransfer.setData('text/plain', promptKey(group, row));
		});
		item.addEventListener('dragend', () => {
			promptDrag = null;
			item.classList.remove('is-dragging');
			document.querySelectorAll('#pr-list .is-drop-target, #tl-list .is-drop-target').forEach((node?: any) => node.classList.remove('is-drop-target'));
		});
		item.addEventListener('dragover', (event?: any) => {
			if (!promptDrag || promptDrag.group !== group) {
				return;
			}
			event.preventDefault();
			item.classList.add('is-drop-target');
		});
		item.addEventListener('dragleave', () => item.classList.remove('is-drop-target'));
		item.addEventListener('drop', (event?: any) => {
			if (!promptDrag || promptDrag.group !== group) {
				return;
			}
			event.preventDefault();
			const from = promptDrag.index;
			promptDrag = null;
			movePromptRow(group, from, index);
		});
		const line = document.createElement('div');
		line.className = 'pr-row';

		const toggle = document.createElement('label');
		toggle.className = 'switch';
		toggle.title =
			group === 'tools'
				? row.enabled === false
					? 'Offer this tool'
					: 'Stop offering this tool'
				: row.enabled === false
					? 'Send this block'
					: 'Stop sending this block';
		const input = document.createElement('input');
		input.type = 'checkbox';
		input.setAttribute('aria-label', 'Include ' + row.name);
		if (group === 'comonad' && row.id === 'comonad-tools') {
			input.id = 'prompt-tools-switch';
		}
		input.checked = row.enabled !== false;
		input.addEventListener('change', () => {
			row.enabled = input.checked;
			markLayoutDirty(group);
			renderPrompts();
			renderTools();
		});
		toggle.append(input, Object.assign(document.createElement('span'), { className: 'knob' }));

		const name = document.createElement('button');
		name.type = 'button';
		name.className = 'pr-name';
		name.textContent = row.name;
		name.title =
			group === 'comonad'
				? row.placement === 'runtime'
					? 'Sent as a model-only message before the user prompt, not in the system prompt'
					: 'View or edit the static prefix'
				: 'View this tool definition';
		// The whole card opens the row's sheet; the switch and the move buttons keep their own jobs.
		line.addEventListener('click', (event?: any) => {
			if (event.target.closest('.switch, .pr-controls')) {
				return;
			}
			openPromptDialog(group, row, name);
		});

		const note = document.createElement('span');
		note.className = 'pr-note';
		note.textContent =
			group === 'comonad'
				? (row.placement === 'runtime' ? 'runtime · ' : '') + (row.tokens || 0) + ' tokens'
				: [
						row.capability,
						row.network ? 'network' : '',
						row.workspace ? 'workspace' : '',
						row.enabled === false ? 'off in this scope' : '',
						row.visible ? 'offered' : row.reason || 'not offered',
						(row.tokens || 0) + ' tokens',
					]
						.filter(Boolean)
						.join(' · ');

		const controls = document.createElement('div');
		controls.className = 'pr-controls';
		const control = (glyph?: any, tip?: any, onClick?: any, disabled?: any) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'icon';
			button.textContent = glyph;
			button.title = tip;
			button.setAttribute('aria-label', tip + ' · ' + row.name);
			button.disabled = disabled || !reorder;
			button.addEventListener('click', onClick);
			controls.append(button);
		};
		control('↑', 'Move up', () => movePromptRow(group, index, index - 1), index === 0);
		control('↓', 'Move down', () => movePromptRow(group, index, index + 1), index === promptLayout[group].length - 1);

		line.append(toggle, name, note, controls);
		item.append(line);
		return item;
	}

	/** Puts the row's sheet away and hands the focus back to the row it was opened from. */
	function closePromptDialog() {
		if (!promptDialog) {
			return;
		}
		promptDialog.close();
		promptDialog.remove();
		promptDialog = null;
		promptDialogSave = null;
		promptDialogGroup = null;
		const opener = promptDialogOpener;
		promptDialogOpener = null;
		if (opener && opener.isConnected) {
			opener.focus();
		}
	}

	/** One row's sheet over the tab: a Comonad block edits its static prefix and shows the text the
	 *  next turn would carry; a tool shows its registered definition read-only. Edits land in the
	 *  layout copy, so Save writes them like any other change on the page. */
	function openPromptDialog(group?: any, row?: any, opener?: any) {
		closePromptDialog();
		promptDialogOpener = opener || null;
		promptDialogGroup = group;

		const overlay = document.createElement('dialog');
		overlay.className = 'pr-dialog';
		overlay.addEventListener('click', (event?: any) => {
			if (event.target === overlay) {
				closePromptDialog();
			}
		});
		overlay.addEventListener('cancel', (event) => {
			event.preventDefault();
			closePromptDialog();
		});

		const card = document.createElement('div');
		card.className = 'pr-dialog-card';
		const head = document.createElement('div');
		head.className = 'pr-dialog-head';
		const title = document.createElement('span');
		title.className = 'pr-dialog-title';
		const closeIcon = document.createElement('button');
		closeIcon.type = 'button';
		closeIcon.className = 'icon';
		closeIcon.textContent = '×';
		closeIcon.title = 'Close';
		closeIcon.setAttribute('aria-label', 'Close');
		closeIcon.addEventListener('click', () => closePromptDialog());
		head.append(title, closeIcon);

		const meta = document.createElement('p');
		meta.className = 'hint';
		const body = document.createElement('div');
		body.className = 'pr-dialog-body';

		let focusTarget: any = closeIcon;
		if (group === 'comonad') {
			title.textContent = 'Comonad — ' + row.name;
			overlay.setAttribute('aria-label', title.textContent);
			meta.textContent =
				(row.enabled === false ? 'off' : 'on') +
				' · ' +
				row.tokens +
				' tokens';
			const label = document.createElement('label');
			label.textContent = 'Static prefix';
			label.htmlFor = 'pr-prefix';
			const hint = document.createElement('p');
			hint.className = 'hint';
			hint.textContent =
				row.id === 'comonad-tools'
					? 'This guidance is sent when at least one tool is available. A turn with no tools uses the built-in no-tools sentence; the dynamic lines below are always appended.'
					: 'Only this static opening is editable. The generated content below it is rebuilt every turn and is shown read-only.';
			const area = document.createElement('textarea');
			area.id = 'pr-prefix';
			area.readOnly = activeScope === 'session';
			area.className = 'control';
			area.rows = 4;
			area.spellcheck = false;
			area.value = row.prefix;
			area.addEventListener('input', () => {
				row.prefix = area.value;
				promptMarkDirty();
			});
			const generated = document.createElement('label');
			generated.textContent = 'Generated this turn';
			const view = document.createElement('pre');
			view.className = 'pr-view';
			view.textContent = row.text || '(not sent this turn)';
			body.append(meta, label, hint, area, generated, view);
			focusTarget = area;
		} else {
			title.textContent = 'Tool — ' + row.name;
			overlay.setAttribute('aria-label', title.textContent);
			meta.textContent = [
				row.enabled === false ? 'off' : 'on',
				row.visible ? 'offered' : row.reason || 'not offered',
				row.capability,
				row.network ? 'network' : '',
				row.workspace ? 'workspace' : '',
				row.tokens + ' tokens',
			]
				.filter(Boolean)
				.join(' · ');
			const view = document.createElement('pre');
			view.className = 'pr-view';
			view.textContent = (row.description || '') + '\n\n' + JSON.stringify(row.parameters || {}, null, 2);
			body.append(meta, view);
			focusTarget = closeIcon;
		}

		const foot = document.createElement('div');
		foot.className = 'pr-dialog-foot';
		if (group === 'comonad' && activeScope !== 'session') {
			const reset = document.createElement('button');
			reset.type = 'button';
			reset.className = 'secondary';
			reset.textContent = 'Reset prefix';
			reset.addEventListener('click', () => {
				row.prefix = row.defaultPrefix;
				body.querySelector('textarea').value = row.defaultPrefix;
				promptMarkDirty();
			});
			foot.append(reset);
		}
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'secondary';
		close.textContent = 'Close';
		close.addEventListener('click', () => closePromptDialog());
		const save = document.createElement('button');
		save.type = 'button';
		save.className = 'primary';
		save.textContent = 'Save';
		save.disabled = group === 'tools' ? !toolsDirty : !promptDirty;
		save.title = 'Write this layout to settings';
		save.addEventListener('click', () => {
			if (group === 'tools') {
				saveTools();
			} else {
				savePrompts();
			}
			closePromptDialog();
		});
		promptDialogSave = save;
		foot.append(close);
		if (activeScope !== 'session') {
			foot.append(save);
		}

		card.append(head, body, foot);
		overlay.append(card);
		promptDialog = overlay;
		document.body.append(overlay);
		overlay.showModal();
		focusTarget.focus();
	}

	function renderLayoutList(list?: any, group?: any, emptyText?: any) {
		if (!list) {
			return;
		}
		list.innerHTML = '';
		if (!promptLayout || !promptLayout[group]) {
			list.innerHTML = '<p class="hint">' + emptyText + '</p>';
			return;
		}
		const entries = promptLayout[group];
		if (!entries.length) {
			list.innerHTML = '<p class="hint">Nothing to show yet.</p>';
			return;
		}
		const filter = group === 'tools' ? $('tl-filter').value : 'all';
		entries.forEach((row?: any, index?: any) => {
			if (filter === 'all' || (filter === 'offered') === Boolean(row.visible)) {
				// Retain the original index. Filtering must never reorder or drop hidden tools on save.
				list.append(promptRowElement(group, row, index));
			}
		});
		if (!list.childElementCount) {
			const hint = document.createElement('p');
			hint.className = 'hint';
			hint.textContent = 'No tools match this availability filter.';
			list.append(hint);
		}
	}

	function renderPrompts() {
		renderLayoutList($('pr-list'), 'comonad', 'Reading the prompts…');
		renderPromptNotice();
		updatePromptSave();
	}

	$('tl-filter')?.addEventListener('change', () => {
		releaseScopeLocks();
		renderTools();
		syncScopeFields();
	});

	/** Review the settings that explain missing tools. Links never enable a tool or alter policy. */
	function renderToolLinks(note: HTMLElement, tools: any[]) {
		note.replaceChildren();
		const reasons = tools.map((tool) => tool.reason).filter(Boolean);
		const review = (label: string, tab: string, field: string) => {
			const link = document.createElement('button');
			link.type = 'button';
			link.className = 'link';
			link.textContent = label;
			link.dataset.sessionReadable = '';
			link.onclick = () => {
				const key = $(field)?.dataset.key;
				const scope = tab === 'prompts'
					? state.layerKeys?.workspace?.includes('prompts') ? 'workspace' : 'user'
					: state.session && state.sessionKeys?.includes(key) ? 'session' : sharedScope();
				navigate({ type: 'navigate', tab, field, scope, sessionId: state.session?.id });
			};
			note.append(link);
		};
		if (promptsData?.toolsBlockEnabled === false) {
			note.append('The Tools block is off for this chat. ');
			review('Review Tools block', 'prompts', 'prompt-tools-switch');
			return;
		}
		if (reasons.includes('network is off')) {
			review('Review network', 'policies', 'network');
		}
		if (reasons.some((reason) => reason.startsWith('not in '))) {
			review('Review work mode', 'policies', 'mode');
		}
		if (reasons.some((reason) => reason.startsWith('not available under '))) {
			review('Review sandbox', 'policies', 'sandbox-mode');
		}
		if (reasons.includes('no workspace')) {
			review('Review working directory', 'agent', 'wd');
		}
	}

	function renderTools() {
		renderLayoutList($('tl-list'), 'tools', 'Reading the tools…');
		const tools = promptLayout?.tools || [];
		const offered = tools.filter((tool) => tool.visible).length;
		$('tl-count').textContent = promptsData ? offered + ' offered · ' + (tools.length - offered) + ' not offered' : '';
		renderToolLinks($('tools-note'), tools);
		const chat = promptsData?.chat;
		const short = (detail: string) => (detail || '').split(' — ')[0];
		$('tl-chat').textContent = chat
			? [chat.title || 'Current chat', short(chat.mode), short(chat.approval), short(chat.approvalResponse), short(chat.sandbox)].filter(Boolean).join(' · ')
			: promptsData ? 'No active chat. No tools are offered.' : 'Checking the current chat…';
		updatePromptSave();
	}

	function updatePromptSave() {
		const save = $('pr-save');
		if (save) {
			save.disabled = !promptDirty;
		}
		const toolsSave = $('tl-save');
		if (toolsSave) {
			toolsSave.disabled = !toolsDirty;
		}
		if (promptDialogSave) {
			promptDialogSave.disabled = promptDialogGroup === 'tools' ? !toolsDirty : !promptDirty;
		}
	}

	function savePrompts() {
		if (!promptLayout || !promptLayout.comonad) {
			return;
		}
		post({
			type: 'savePrompts',
			prompts: promptLayout.comonad.map((row?: any) => ({ id: row.id, enabled: row.enabled !== false, prefix: row.prefix })),
			scope: activeScope,
		}, 'prompts');
	}

	function saveTools() {
		if (!promptLayout || !promptLayout.tools) {
			return;
		}
		post({
			type: 'saveTools',
			toolPrompts: promptLayout.tools.map((row?: any) => ({ name: row.name, enabled: row.enabled !== false })),
			scope: activeScope,
		}, 'tools');
	}

	function resetPrompts() {
		if (!promptsData || !promptLayout) {
			return;
		}
		const current = new Map((promptLayout.comonad || []).map((row?: any) => [row.id, row]));
		const defaults = (promptsData.defaults && promptsData.defaults.comonad) || [];
		promptLayout.comonad = defaults.map((row?: any, index?: any) => {
			const live: any = current.get(row.id) || {};
			return {
				...live,
				...row,
				order: index,
				enabled: true,
				prefix: row.prefix,
				body: live.body || '',
				text: live.text || '',
				tokens: live.tokens || 0,
			};
		});
		promptMarkDirty();
		renderPrompts();
	}

	function resetTools() {
		if (!promptLayout || !promptLayout.tools) {
			return;
		}
		promptLayout.tools = promptLayout.tools
			.slice()
			.sort((left?: any, right?: any) => left.name.localeCompare(right.name))
			.map((row?: any) => ({ ...row, enabled: true }));
		toolsMarkDirty();
		renderTools();
	}

	/* ------------------------------------------------------------------ inbound */

	/** Draws the tab on screen from the state the panel last pushed. Hidden tabs are not drawn at
	 *  all: their widgets are rebuilt when they are next shown, from this same cache. */
	function renderActive() {
		if (!state) {
			return;
		}
		releaseScopeLocks();
		renderLiveForm();
		switch (activeTab) {
			case 'policies':
				renderPolicySummary();
				break;
			case 'ui':
				renderDisplayExample();
				break;
			case 'subagents':
				renderSubagents();
				break;
			case 'mcp':
				renderReadOnly();
				break;
			case 'tools':
				renderTools();
				break;
			case 'prompts':
				renderPrompts();
				renderInspectPrompts();
				break;
			case 'models':
				// Rendering must stay pure: a probe here would round-trip inside the render path
				// of the very state push its completion schedules.
				renderModels();
				break;
			case 'plugins':
				renderPlugins();
				break;
			default:
				break;
		}
		syncScopeFields();
		renderScopeDetails();
	}

	// Deep links use the same unsaved-edit guard as clicks in the settings panel. Wait for the
	// Session handshake before focusing a field, including when the panel was already open.
	let landing: SettingsHostMessage | undefined;
	function revealLanding() {
		if (!landing || sessionRequest) {
			return;
		}
		const target = landing;
		landing = undefined;
		if (target.sessionId && target.sessionId !== state?.session?.id) {
			status('The chat changed. Return to the original chat to edit these settings.', true);
			return;
		}
		if (target.tab && tabButtons.some((button) => button.dataset.tab === target.tab)) {
			resetSearch();
			showTab(target.tab);
		}
		if (target.providerId && activeTab === 'models') {
			openProviderEditor(target.providerId);
			if (editingProvider !== target.providerId) {
				status('This provider is no longer available in this scope. Choose a model or provider.', true);
				return;
			}
		}
		if (!target.field) {
			return;
		}
		// A cross-scope link must wait for the refreshed list to create the switch.
		if (target.field === 'prompt-tools-switch' && activeTab === 'prompts') {
			promptToolsFocusRequest = promptsRequest;
			return;
		}
		requestAnimationFrame(() => {
			const node = $(target.field);
			if (!node || node.closest('section[data-pane]')?.dataset.pane !== activeTab) {
				return;
			}
			for (let parent = node.parentElement; parent; parent = parent.parentElement) {
				if (parent.tagName === 'DETAILS') {
					parent.open = true;
				}
			}
			const control = node.closest('.model-combo')?.querySelector('.model-combo-input') || node;
			control.scrollIntoView({ block: 'center' });
			control.focus({ preventScroll: true });
		});
	}

	function navigate(target: SettingsHostMessage) {
		guardNavigation(() => {
			if (target.sessionId && target.sessionId !== state?.session?.id) {
				status('The requested chat is no longer active. Reopen settings from that chat.', true);
				return;
			}
			if (target.scope) {
				showScope(target.scope, true);
			}
			landing = target;
			revealLanding();
		});
	}

	window.addEventListener('message', (event?: any) => {
		const message = event.data as SettingsHostMessage;
		switch (message.type) {
			case 'providerStatus':
				providerStatus = message.rows;
				if (activeTab === 'models') {
					releaseScopeLocks();
					renderProviderStatus();
					syncScopeFields();
				}
				break;
			case 'pluginTree': {
				const wrap = $('pg-detail-wrap');
				$('pg-detail-title').textContent = 'Dependency tree — ' + message.id;
				$('pg-detail').textContent = message.text;
				wrap.hidden = false;
				wrap.scrollIntoView({ block: 'nearest' });
				break;
			}
			case 'state': {
				if (message.requestId && scopeRequest && Number(message.requestId) < scopeRequest) {
					break;
				}
				if (sessionRequest && message.requestId === sessionRequest) {
					sessionRequest = 0;
					status('');
				}
				const changedChat = state?.session?.id !== message.session?.id;
				if (changedChat) {
					inspectPromptsRequest = 0;
					inspectPromptsLoading = false;
					inspectPromptsData = null;
					promptsRequest = 0;
					promptToolsFocusRequest = 0;
					promptsData = null;
					// Keep only the editable template fields. Generated text belongs to the previous chat.
					closePromptDialog();
					if (!promptDirty && !toolsDirty) {
						promptLayout = null;
					}
					for (const row of promptLayout?.comonad || []) {
						row.body = '';
						row.text = '';
						row.tokens = 0;
					}
					for (const row of promptLayout?.tools || []) {
						row.visible = false;
						row.reason = 'checking availability';
					}
					closeInspectMessageDialog();
					if (activeScope === 'session' && document.activeElement instanceof HTMLElement && $('content').contains(document.activeElement)) {
						document.activeElement.blur();
					}
				}
				state = { ...message, models: message.models ?? state?.models ?? [] };
				// The host keeps the last status snapshot and sends it with the rows it describes, so an
				// unrelated settings write cannot make an already-read key flash back to "checking…".
				if (Array.isArray(message.providerStatus)) {
					providerStatus = message.providerStatus;
				}
				scopeInfo = {
					folderOpen: Boolean(message.folderOpen),
					trusted: Boolean(message.trusted),
					sessionAvailable: Boolean(message.sessionAvailable ?? (message.session && message.session.id)),
					sessionTitle: message.sessionTitle || (message.session && message.session.title) || '',
				};
				// showTab draws the initial form. Later pushes already have a selected tab.
				showScope(activeScope, true, false);
				if (!ready) {
					ready = true;
					showTab(activeTab, true);
				} else {
					renderActive();
					decorateFields();
					if (search && search.value.trim()) {
						applySearch();
					}
					if (changedChat && (activeTab === 'prompts' || activeTab === 'tools')) {
						post({ type: 'prompts' });
						if (activeTab === 'prompts') {
							requestInspectPrompts();
						}
					}
				}
				revealLanding();
				break;
			}
			case 'prompts': {
				const saved = message.saved ? settleRequest(message) : undefined;
				if (message.scope !== activeScope || (!message.saved && message.requestId !== promptsRequest)) {
					break;
				}
				// A completed file save still settles its editor, but generated prompt
				// bodies and tool availability are private to the chat that produced them.
				if (message.prompts && Object.hasOwn(message.prompts, 'sessionId') &&
					message.prompts.sessionId !== (state?.session?.id ?? null)) {
					if (activeTab === 'tools' || activeTab === 'prompts') {
						post({ type: 'prompts', scope: activeScope });
					}
					break;
				}
				releaseScopeLocks();
				acceptPrompts(message.prompts, saved);
				if (message.saved && activeTab === 'prompts') {
					requestInspectPrompts();
				}
				syncScopeFields();
				if (promptToolsFocusRequest && message.requestId === promptToolsFocusRequest && activeTab === 'prompts') {
					promptToolsFocusRequest = 0;
					const toolsBlock = $('prompt-tools-switch');
					if (toolsBlock) {
						toolsBlock.scrollIntoView({ block: 'center' });
						toolsBlock.focus({ preventScroll: true });
					}
				}
				break;
			}
			case 'inspectPrompts':
				// A previous chat or an earlier refresh can finish after the current request.
				if (!inspectPromptsRequest || message.requestId !== inspectPromptsRequest) {
					break;
				}
				inspectPromptsRequest = 0;
				inspectPromptsData = message.preview && (message.preview.sessionId || '') === (state?.session?.id || '')
					? { ...message.preview, refreshedAt: message.refreshedAt } : null;
				inspectPromptsLoading = false;
				if (activeTab === 'prompts') {
					renderInspectPrompts();
				}
				break;
			case 'models': {
				state.models = Array.isArray(message.models) ? message.models : state.models;
				// Hidden pickers can contain thousands of options. The Models tab fills them
				// from state when first shown, including listings received on another tab.
				if (activeTab !== 'models') {
					break;
				}
				const config = configOf() || (state && state.config) || {};
				releaseScopeLocks();
				fillModels(message.models, config.model);
				fillRoutes();
				renderModelSummary();
				syncScopeFields();
				break;
			}
			case 'dirs':
				dirs = message as any;
				renderDirs();
				break;
			case 'editProvider':
				if (typeof message.id === 'string' && message.id) {
					guardNavigation(() => {
						showTab('models');
						openProviderEditor(message.id);
					});
				}
				break;
			case 'ok':
				settleRequest(message);
				break;
			case 'navigate':
				navigate(message);
				break;
			case 'scope':
				if (typeof message.scope === 'string') {
					showScope(message.scope, true);
				}
				break;
			case 'error':
				if (sessionRequest && message.requestId === sessionRequest) {
					sessionRequest = 0;
					landing = undefined;
					showScope(state?.selectedScope === 'workspace' ? 'workspace' : 'user', true);
					status(message.message || 'Could not verify the active chat. Please try again.', true);
					break;
				}
				if (inspectPromptsRequest && message.requestId === inspectPromptsRequest) {
					inspectPromptsRequest = 0;
					inspectPromptsLoading = false;
					renderInspectPrompts();
				}
				settleRequest(message);
				break;
		}
	});

	// Decorations that do not depend on host state can land before the first state push.
	decorateFields();
	bindDataTips();
	bindProviderEditor();
	bindMcpEditor();
	for (const pane of document.querySelectorAll('section[data-pane]')) {
		pane.setAttribute('role', 'tabpanel');
		pane.id = 'pane-' + pane.dataset.pane;
		pane.setAttribute('aria-labelledby', 'tab-' + pane.dataset.pane);
	}

	// The panel is pushed its first state on open; this also covers a reload.
	post({ type: 'ready' });
})();
