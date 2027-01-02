// SPDX-License-Identifier: AGPL-3.0-only
import React, { useRef, useState } from 'react';
import { FolderOpen, GitFork, Pencil, Plus, Search, Settings, Trash2 } from 'lucide-react';
import { relativeTime } from '../../workbench/format';
import type { BootstrapPayload, SearchHit, SessionRow } from '../../workbench/types';

interface SessionsPaneProps {
	sessions: SessionRow[];
	searchHits: SearchHit[] | null;
	sessionScope: 'workspace' | 'all';
	sessionQuery: string;
	bootstrap: BootstrapPayload | null;
	onQueryChange: (q: string) => void;
	onScopeChange: (scope: 'workspace' | 'all') => void;
	onNewSession: () => void;
	onOpenSettings: () => void;
	onOpenWorkspace?: () => void;
	onSwitchSession: (id: string) => void;
	onRenameSession: (id: string, title: string) => void;
	onForkSession: (id: string) => void;
	onDeleteSession: (id: string) => void;
}

export function SessionsPane({
	sessions,
	searchHits,
	sessionScope,
	sessionQuery,
	bootstrap,
	onQueryChange,
	onScopeChange,
	onNewSession,
	onOpenSettings,
	onOpenWorkspace,
	onSwitchSession,
	onRenameSession,
	onForkSession,
	onDeleteSession,
}: SessionsPaneProps) {
	const [editingId, setEditingId] = useState<string | null>(null);
	const [draftTitle, setDraftTitle] = useState('');
	const renameDoneRef = useRef(false);

	const startRename = (item: SessionRow) => {
		renameDoneRef.current = false;
		setEditingId(item.id);
		setDraftTitle(item.title);
	};

	const commitRename = (id: string) => {
		if (renameDoneRef.current) {
			return;
		}
		renameDoneRef.current = true;
		const trimmed = draftTitle.trim();
		setEditingId(null);
		if (trimmed) {
			onRenameSession(id, trimmed);
		}
	};

	const cancelRename = () => {
		renameDoneRef.current = true;
		setEditingId(null);
	};

	const rows = searchHits
		? searchHits.map(hit => {
			const base = sessions.find(s => s.id === hit.sessionId);
			return base ? { ...base, snippet: hit.snippet } : {
				id: hit.sessionId,
				title: hit.title,
				updatedAt: 0,
				mode: 'edit',
				messageCount: 0,
				active: false,
				suspended: false,
				running: false,
				waitingApprovals: 0,
				waitingQuestions: 0,
				snippet: hit.snippet,
			};
		})
		: sessions.map(s => ({ ...s, snippet: '' }));

	return (
		<>
			<div className="sidebar-header">
				<span className="sidebar-view-title">Sessions</span>
				<div className="header-actions">
					<button type="button" className="icon-btn-sm" title="New Session" onClick={onNewSession}><Plus size={14} /></button>
					<button type="button" className="icon-btn-sm" title="Settings" onClick={onOpenSettings}><Settings size={13} /></button>
					{onOpenWorkspace && (
						<button type="button" className="icon-btn-sm" title="Open Workspace Folder…" onClick={onOpenWorkspace}><FolderOpen size={13} /></button>
					)}
				</div>
			</div>
			<div className="sidebar-actions">
				<div className="sidebar-search">
					<Search size={13} color="var(--cm-text-tertiary)" />
					<input value={sessionQuery} onChange={(e) => onQueryChange(e.target.value)} placeholder="Search history…" aria-label="Search session history" />
				</div>
			</div>
			<div className="scope-tabs">
				<button type="button" className={`scope-tab ${sessionScope === 'workspace' ? 'active' : ''}`} onClick={() => onScopeChange('workspace')}>Workspace</button>
				<button type="button" className={`scope-tab ${sessionScope === 'all' ? 'active' : ''}`} onClick={() => onScopeChange('all')}>All</button>
			</div>
			<div className="session-list">
				{rows.map(item => {
					const wait = item.waitingApprovals + item.waitingQuestions;
					const isEditing = editingId === item.id;
					return (
						<div
							key={item.id}
							className={`session-row ${item.active ? 'active' : ''}`}
							style={{ flexDirection: 'column', alignItems: 'stretch', gap: 2 }}
							title={`${item.id}\n${item.messageCount} messages`}
							onClick={() => {
								if (!isEditing) {
									onSwitchSession(item.id);
								}
							}}
						>
							<div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
								{isEditing ? (
									<input
										className="input"
										style={{ flex: 1, padding: '2px 6px', fontSize: 12 }}
										value={draftTitle}
										autoFocus
										onClick={(e) => e.stopPropagation()}
										onChange={(e) => setDraftTitle(e.target.value)}
										onBlur={() => commitRename(item.id)}
										onKeyDown={(e) => {
											if (e.key === 'Enter') {
												e.preventDefault();
												commitRename(item.id);
											} else if (e.key === 'Escape') {
												e.preventDefault();
												cancelRename();
											}
										}}
									/>
								) : (
									<span className="session-title">{item.title}</span>
								)}
								{item.running && <span className="badge badge-accent">Live</span>}
								{wait > 0 && <span className="badge badge-warn">{wait}</span>}
								<div className="session-row-actions" onClick={(e) => e.stopPropagation()}>
									<button type="button" className="icon-btn-sm" title="Rename" onClick={() => startRename(item)}><Pencil size={12} /></button>
									<button type="button" className="icon-btn-sm" title="Fork" onClick={() => onForkSession(item.id)}><GitFork size={12} /></button>
									<button type="button" className="icon-btn-sm" title="Delete" onClick={() => onDeleteSession(item.id)}><Trash2 size={12} /></button>
								</div>
							</div>
							<div className="muted" style={{ fontSize: 11, display: 'flex', gap: 6 }}>
								<span>{item.mode}</span>
								{item.updatedAt > 0 && <span>· {relativeTime(item.updatedAt)}</span>}
								{item.suspended && <span>· paused</span>}
							</div>
							{item.snippet && <div className="muted" style={{ fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.snippet}</div>}
						</div>
					);
				})}
				{rows.length === 0 && <div className="muted" style={{ padding: 14, textAlign: 'center' }}>No sessions found</div>}
			</div>
			{bootstrap?.workspace && (
				<div className="sidebar-footer">
					<div className="workspace-path" title={bootstrap.workspace}>
						<span className={`badge ${bootstrap.trusted ? 'badge-ok' : 'badge-warn'}`} style={{ marginRight: 6 }}>{bootstrap.trusted ? 'Trusted' : 'RO'}</span>
						{bootstrap.workspace}
					</div>
				</div>
			)}
		</>
	);
}
