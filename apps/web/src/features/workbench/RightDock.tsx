// SPDX-License-Identifier: AGPL-3.0-only
import React, { useEffect, useRef } from 'react';
import { RefreshCw, Save, X } from 'lucide-react';
import { GuestFrame, type GuestKind } from '../../guests/GuestFrame';
import type { LogRow, RightTabItem, TraceRow } from '../../workbench/types';

interface RightDockProps {
	width: number;
	tabs: RightTabItem[];
	activeTab: RightTabItem;
	dirtyPaths: string[];
	resolvedTheme: 'light' | 'dark';
	traces: TraceRow[];
	logs: LogRow[];
	viewerDrafts: Record<string, string>;
	reviewClientId: string;
	onSelectTab: (id: string) => void;
	onCloseTab: (tab: RightTabItem) => void;
	onDraftChange: (tabId: string, text: string) => void;
	onSaveViewer: (tab: Extract<RightTabItem, { kind: 'viewer' }>, content: string) => void;
	onViewerPrompt: (text: string) => void;
	onAddReference: (path: string, startLine?: number, endLine?: number) => void;
	onRefreshTraces: () => void;
	onOpenAudit: (id: string) => void;
	onRefreshLogs: () => void;
	onGuestPost: (kind: GuestKind, clientId: string, path: string | undefined, message: unknown) => void;
	registerGuest: (kind: GuestKind) => (clientId: string, post: (msg: unknown) => void) => void;
	onShortcut: (event: { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }) => void;
}

function ViewerBody({
	tab,
	draft,
	onDraftChange,
	onSave,
	onPrompt,
	onAddReference,
}: {
	tab: Extract<RightTabItem, { kind: 'viewer' }>;
	draft: string;
	onDraftChange: (text: string) => void;
	onSave: (content: string) => void;
	onPrompt: (text: string) => void;
	onAddReference: (path: string, startLine?: number, endLine?: number) => void;
}) {
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const isPdf = tab.path?.toLowerCase().endsWith('.pdf');

	// Scroll editable textarea to the requested line when opened from a reference.
	useEffect(() => {
		const el = textareaRef.current;
		if (!el || !tab.line || tab.line <= 1) {
			return;
		}
		const lineHeight = 19;
		el.scrollTop = Math.max(0, (tab.line - 4) * lineHeight);
	}, [tab.id, tab.line]);

	const readSelection = (): { text: string; startLine?: number; endLine?: number } => {
		const el = textareaRef.current;
		if (el && el.selectionEnd > el.selectionStart) {
			const startLine = el.value.slice(0, el.selectionStart).split('\n').length;
			const endLine = el.value.slice(0, el.selectionEnd).split('\n').length;
			return { text: el.value.slice(el.selectionStart, el.selectionEnd), startLine, endLine };
		}
		const browserSel = window.getSelection()?.toString().trim();
		return {
			text: browserSel || draft.slice(0, 2000),
			startLine: tab.line,
			endLine: tab.line,
		};
	};

	const sendSelection = (prefix: string) => {
		const sel = readSelection();
		const loc = tab.path
			? (sel.startLine && sel.endLine ? ` \`${tab.path}:${sel.startLine}-${sel.endLine}\`` : ` \`${tab.path}\``)
			: '';
		onPrompt(`${prefix}${loc}:\n\`\`\`\n${sel.text}\n\`\`\``);
	};

	return (
		<div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 10, gap: 8 }}>
			<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
				<span className="mono" style={{ fontSize: 11.5, fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
					{tab.path || tab.title}
				</span>
				<div style={{ display: 'flex', gap: 4 }}>
					{tab.editable && tab.path && (
						<button type="button" className="btn btn-primary" onClick={() => onSave(draft)}>
							<Save size={12} /> Save
						</button>
					)}
					{!tab.binary && tab.path && (
						<>
							<button type="button" className="btn" onClick={() => sendSelection('Explain this code from')}>Explain</button>
							<button type="button" className="btn" onClick={() => sendSelection('Fix or improve this code from')}>Fix</button>
							<button
								type="button"
								className="btn"
								title="Add selection reference to chat (Cmd/Ctrl+L)"
								onClick={() => {
									const sel = readSelection();
									onAddReference(tab.path!, sel.startLine, sel.endLine);
								}}
							>
								@ Add
							</button>
						</>
					)}
				</div>
			</div>
			{tab.binary && tab.url ? (
				isPdf
					? <iframe src={tab.url} title={tab.title} style={{ flex: 1, border: '1px solid var(--cm-border)', borderRadius: 8 }} />
					: <img src={tab.url} alt={tab.title} style={{ maxWidth: '100%', borderRadius: 8 }} />
			) : tab.editable ? (
				<textarea
					ref={textareaRef}
					className="input mono"
					style={{ flex: 1, resize: 'none', lineHeight: 1.5 }}
					value={draft}
					onChange={(e) => onDraftChange(e.target.value)}
					onKeyDown={(e) => {
						if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l' && tab.path) {
							e.preventDefault();
							const sel = readSelection();
							onAddReference(tab.path, sel.startLine, sel.endLine);
						} else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && tab.editable && tab.path) {
							e.preventDefault();
							onSave(draft);
						}
					}}
				/>
			) : (
				<pre className="tool-pre" style={{ flex: 1, maxHeight: 'none', overflow: 'auto' }}>{tab.content}</pre>
			)}
		</div>
	);
}

export function RightDock({
	width,
	tabs,
	activeTab,
	dirtyPaths,
	resolvedTheme,
	traces,
	logs,
	viewerDrafts,
	reviewClientId,
	onSelectTab,
	onCloseTab,
	onDraftChange,
	onSaveViewer,
	onViewerPrompt,
	onAddReference,
	onRefreshTraces,
	onOpenAudit,
	onRefreshLogs,
	onGuestPost,
	registerGuest,
	onShortcut,
}: RightDockProps) {
	const renderBody = () => {
		if (activeTab.kind === 'review') {
			return (
				<GuestFrame
					kind="review"
					clientId={reviewClientId}
					theme={resolvedTheme}
					title="Review Changes"
					onPostMessage={onGuestPost}
					onReady={registerGuest('review')}
					onShortcut={onShortcut}
				/>
			);
		}
		if (activeTab.kind === 'fileReview') {
			return (
				<GuestFrame
					kind="fileReview"
					clientId={`fr-${activeTab.path}`}
					path={activeTab.path}
					theme={resolvedTheme}
					title={`Review ${activeTab.path}`}
					onPostMessage={onGuestPost}
					onReady={registerGuest('fileReview')}
					onShortcut={onShortcut}
				/>
			);
		}
		if (activeTab.kind === 'gitDiff') {
			return (
				<div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 10, gap: 8 }}>
					<div className="muted mono" style={{ fontSize: 11.5 }}>{activeTab.leftLabel} ↔ {activeTab.rightLabel} · {activeTab.path}</div>
					<pre className="tool-pre" style={{ flex: 1, maxHeight: 'none', overflow: 'auto' }}>
						{activeTab.diff.split('\n').map((line, i) => (
							<div
								key={i}
								style={{
									background: line.startsWith('+') && !line.startsWith('+++') ? 'var(--cm-diff-add-bg)'
										: line.startsWith('-') && !line.startsWith('---') ? 'var(--cm-diff-del-bg)'
											: line.startsWith('@@') ? 'var(--cm-accent-soft)' : undefined,
									color: line.startsWith('+') && !line.startsWith('+++') ? 'var(--cm-diff-add-text)'
										: line.startsWith('-') && !line.startsWith('---') ? 'var(--cm-diff-del-text)' : undefined,
								}}
							>
								{line || ' '}
							</div>
						))}
					</pre>
				</div>
			);
		}
		if (activeTab.kind === 'trace') {
			return (
				<div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 10, gap: 8, overflowY: 'auto' }}>
					<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
						<span className="muted">Decision traces ({traces.length})</span>
						<button type="button" className="icon-btn" onClick={onRefreshTraces} aria-label="Refresh traces"><RefreshCw size={13} /></button>
					</div>
					{traces.length === 0 && <div className="muted">No decisions recorded yet.</div>}
					{traces.map((t, i) => (
						<button
							key={i}
							type="button"
							className="list-card"
							style={{ padding: 10, textAlign: 'left', display: 'flex', flexDirection: 'column', gap: 2 }}
							onClick={() => {
								const id = String(t.callId ?? t.id ?? '');
								if (id) { onOpenAudit(id); }
							}}
						>
							<strong>{t.tool ?? t.name ?? 'call'} · {t.decision ?? t.terminal ?? ''}</strong>
							<span className="muted" style={{ fontSize: 12 }}>{t.reason ?? ''}</span>
						</button>
					))}
				</div>
			);
		}
		if (activeTab.kind === 'logs') {
			return (
				<div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 10, gap: 8 }}>
					<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
						<span className="muted">System logs</span>
						<button type="button" className="icon-btn" onClick={onRefreshLogs} aria-label="Refresh logs"><RefreshCw size={13} /></button>
					</div>
					<pre className="tool-pre" style={{ flex: 1, maxHeight: 'none', overflow: 'auto' }}>
						{logs.map(l => `[${new Date(l.at).toLocaleTimeString()}] [${l.level}] ${l.message}`).join('\n') || 'No logs yet.'}
					</pre>
				</div>
			);
		}
		return (
			<ViewerBody
				tab={activeTab}
				draft={viewerDrafts[activeTab.id] ?? activeTab.content}
				onDraftChange={(text) => onDraftChange(activeTab.id, text)}
				onSave={(content) => onSaveViewer(activeTab, content)}
				onPrompt={onViewerPrompt}
				onAddReference={onAddReference}
			/>
		);
	};

	return (
		<aside className="right-dock" style={{ width }}>
			<div className="dock-tabs">
				{tabs.map(tab => {
					const isDirty = (tab.kind === 'fileReview' && dirtyPaths.includes(tab.path))
						|| (tab.kind === 'viewer' && tab.editable && viewerDrafts[tab.id] !== undefined && viewerDrafts[tab.id] !== tab.content);
					return (
						<div
							key={tab.id}
							className={`dock-tab ${tab.id === activeTab.id ? 'active' : ''}`}
							style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
							onClick={() => onSelectTab(tab.id)}
						>
							<span>{isDirty ? '● ' : ''}{tab.title}</span>
							<button
								type="button"
								className="icon-btn-sm"
								style={{ flexShrink: 0 }}
								aria-label={`Close ${tab.title}`}
								onClick={(e) => { e.stopPropagation(); onCloseTab(tab); }}
							>
								<X size={11} />
							</button>
						</div>
					);
				})}
			</div>
			<div className="dock-body" style={{ padding: 0, overflow: 'hidden', flex: 1, minHeight: 0 }}>
				{renderBody()}
			</div>
		</aside>
	);
}
