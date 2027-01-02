// SPDX-License-Identifier: AGPL-3.0-only
import React, { useEffect, useMemo, useRef } from 'react';

export type GuestKind = 'chat' | 'settings' | 'review' | 'fileReview';

const GUEST_ROUTE: Record<GuestKind, string> = {
	chat: '/guests/chat',
	settings: '/guests/settings',
	review: '/guests/review',
	fileReview: '/guests/file-review',
};

interface GuestFrameProps {
	kind: GuestKind;
	clientId: string;
	theme: 'light' | 'dark';
	path?: string;
	title: string;
	className?: string;
	onPostMessage: (kind: GuestKind, clientId: string, path: string | undefined, message: unknown) => void;
	onReady?: (clientId: string, post: (message: unknown) => void) => void | (() => void);
	onShortcut?: (event: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }) => void;
}

export function GuestFrame({
	kind,
	clientId,
	theme,
	path,
	title,
	className,
	onPostMessage,
	onReady,
	onShortcut,
}: GuestFrameProps) {
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const readyRef = useRef(false);
	const queueRef = useRef<unknown[]>([]);
	const initialThemeRef = useRef(theme);
	const callbacksRef = useRef({ onPostMessage, onReady, onShortcut, theme });
	callbacksRef.current = { onPostMessage, onReady, onShortcut, theme };

	// Keep src stable across theme switches so iframes never reload on light/dark toggle.
	const src = useMemo(() => {
		const params = new URLSearchParams({
			kind,
			clientId,
			theme: initialThemeRef.current,
		});
		if (path) {
			params.set('path', path);
		}
		return `${GUEST_ROUTE[kind]}?${params.toString()}`;
	}, [kind, clientId, path]);

	useEffect(() => {
		const post = (message: unknown) => {
			const target = iframeRef.current?.contentWindow;
			if (!target || !readyRef.current) {
				queueRef.current.push(message);
				return;
			}
			target.postMessage({ __comonadHostPush: true, message }, window.location.origin);
		};

		// Register sink immediately so early WebSocket events buffer until guest-bridge signals ready.
		const unregister = callbacksRef.current.onReady?.(clientId, post);

		const onWindowMessage = (event: MessageEvent) => {
			if (event.origin !== window.location.origin) {
				return;
			}
			const data = event.data as Record<string, unknown> | null;
			if (!data || typeof data !== 'object') {
				return;
			}
			if (event.source !== iframeRef.current?.contentWindow) {
				return;
			}
			if (data.__comonadGuestReady === true && data.clientId === clientId) {
				readyRef.current = true;
				const queued = queueRef.current.splice(0);
				for (const item of queued) {
					iframeRef.current?.contentWindow?.postMessage(
						{ __comonadHostPush: true, message: item },
						window.location.origin,
					);
				}
				iframeRef.current?.contentWindow?.postMessage(
					{ __comonadTheme: callbacksRef.current.theme },
					window.location.origin,
				);
				return;
			}
			if (data.__comonadGuestPost === true && data.clientId === clientId) {
				callbacksRef.current.onPostMessage(kind, clientId, path, data.message);
				return;
			}
			if (data.__comonadShortcut === true) {
				callbacksRef.current.onShortcut?.({
					key: String(data.key ?? ''),
					code: typeof data.code === 'string' ? data.code : undefined,
					metaKey: Boolean(data.metaKey),
					ctrlKey: Boolean(data.ctrlKey),
					altKey: Boolean(data.altKey),
					shiftKey: Boolean(data.shiftKey),
				});
			}
		};

		window.addEventListener('message', onWindowMessage);
		return () => {
			readyRef.current = false;
			unregister?.();
			window.removeEventListener('message', onWindowMessage);
		};
	}, [kind, clientId, path]);

	useEffect(() => {
		if (!readyRef.current) {
			return;
		}
		iframeRef.current?.contentWindow?.postMessage({ __comonadTheme: theme }, window.location.origin);
	}, [theme]);

	return (
		<iframe
			ref={iframeRef}
			src={src}
			title={title}
			className={className ?? 'guest-iframe'}
			style={{ width: '100%', height: '100%', border: 0, display: 'block', background: 'transparent' }}
		/>
	);
}
