// SPDX-License-Identifier: AGPL-3.0-only
// Shared browser shim for @comonad/ui-chat guest iframes inside Comonad Desktop & Web.

interface BridgeMeta {
	kind: string;
	clientId: string;
	theme?: 'light' | 'dark';
	path?: string;
}

function readMeta(): BridgeMeta {
	const params = new URLSearchParams(window.location.search);
	const script = document.querySelector('script[data-guest-kind]') as HTMLScriptElement | null;
	return {
		kind: script?.dataset.guestKind || params.get('kind') || 'chat',
		clientId: script?.dataset.clientId || params.get('clientId') || `c-${Math.random().toString(36).slice(2, 10)}`,
		theme: (params.get('theme') === 'dark' ? 'dark' : params.get('theme') === 'light' ? 'light' : undefined),
		path: params.get('path') || undefined,
	};
}

function applyTheme(theme: 'light' | 'dark'): void {
	document.documentElement.dataset.theme = theme;
	const applyBody = () => {
		if (!document.body) {
			return;
		}
		document.body.classList.toggle('vscode-dark', theme === 'dark');
		document.body.classList.toggle('vscode-light', theme === 'light');
	};
	if (document.body) {
		applyBody();
	} else {
		document.addEventListener('DOMContentLoaded', applyBody, { once: true });
	}
}

const meta = readMeta();
const initialTheme: 'light' | 'dark' = meta.theme
	?? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
applyTheme(initialTheme);

const stateKey = `comonad.guest.${meta.kind}.${meta.path ?? 'main'}`;

function readStoredState(): unknown {
	try {
		const raw = window.sessionStorage.getItem(stateKey);
		return raw ? JSON.parse(raw) : undefined;
	} catch {
		return undefined;
	}
}

function writeStoredState(value: unknown): void {
	try {
		if (value === undefined) {
			window.sessionStorage.removeItem(stateKey);
		} else {
			window.sessionStorage.setItem(stateKey, JSON.stringify(value));
		}
	} catch {
		// Ignore quota errors inside iframe storage.
	}
}

let inFlightChain: Promise<void> = Promise.resolve();

function postToHost(message: unknown): void {
	const envelope = {
		clientId: meta.clientId,
		path: meta.path,
		message,
	};
	if (window.parent && window.parent !== window) {
		window.parent.postMessage({
			__comonadGuestPost: true,
			kind: meta.kind,
			clientId: meta.clientId,
			path: meta.path,
			message,
		}, window.location.origin);
		return;
	}
	inFlightChain = inFlightChain.then(async () => {
		await fetch(`/api/guest/${encodeURIComponent(meta.kind)}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ args: envelope }),
		});
	}).catch(() => {});
}

// Intercept theme sync and keyboard shortcuts bubbling to the Desktop shell.
window.addEventListener('message', (event: MessageEvent) => {
	if (event.origin !== window.location.origin) {
		return;
	}
	const data = event.data as Record<string, unknown> | null;
	if (!data || typeof data !== 'object') {
		return;
	}
	if (data.__comonadTheme === 'dark' || data.__comonadTheme === 'light') {
		applyTheme(data.__comonadTheme);
		event.stopImmediatePropagation();
		return;
	}
	if (data.__comonadHostPush === true && 'message' in data) {
		event.stopImmediatePropagation();
		window.dispatchEvent(new MessageEvent('message', {
			data: data.message,
			origin: window.location.origin,
		}));
	}
}, true);

// Forward global workbench shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+B, Cmd/Ctrl+Alt+B, Cmd/Ctrl+,) up to the parent shell.
window.addEventListener('keydown', (event: KeyboardEvent) => {
	if (window.parent === window || event.isComposing) {
		return;
	}
	const mod = event.metaKey || event.ctrlKey;
	const lower = event.key.toLowerCase();
	const code = event.code;
	if (
		(mod && !event.altKey && (lower === 'k' || lower === 'b' || event.key === ','))
		|| (mod && event.altKey && (event.key === '.' || code === 'KeyB' || code === 'KeyD' || code === 'KeyN' || lower === 'b' || lower === 'd' || lower === 'n'))
	) {
		event.preventDefault();
		window.parent.postMessage({
			__comonadShortcut: true,
			key: event.key,
			code,
			metaKey: event.metaKey,
			ctrlKey: event.ctrlKey,
			altKey: event.altKey,
			shiftKey: event.shiftKey,
		}, window.location.origin);
	}
});

// Expose acquireVsCodeApi compatible with all @comonad/ui-chat guest scripts.
(window as unknown as Record<string, unknown>).acquireVsCodeApi = () => ({
	postMessage: postToHost,
	getState: readStoredState,
	setState: (value: unknown) => {
		writeStoredState(value);
		return value;
	},
});

// Announce readiness to the parent shell so buffered events or theme updates can attach immediately.
if (window.parent && window.parent !== window) {
	window.parent.postMessage({
		__comonadGuestReady: true,
		kind: meta.kind,
		clientId: meta.clientId,
		path: meta.path,
	}, window.location.origin);
}
