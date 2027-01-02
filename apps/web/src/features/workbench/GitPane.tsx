// SPDX-License-Identifier: AGPL-3.0-only
import React from 'react';
import { FileCode, Minus, Plus, RefreshCw, Undo2 } from 'lucide-react';
import type { GitEntry, GitState } from '../../workbench/types';

interface GitPaneProps {
	git: GitState;
	onRefresh: () => void;
	onStageAll: () => void;
	onUnstageAll: () => void;
	onStage: (entry: GitEntry) => void;
	onUnstage: (entry: GitEntry) => void;
	onDiscard: (entry: GitEntry) => void;
	onOpenDiff: (entry: GitEntry) => void;
	onOpenFile: (path: string) => void;
}

const GROUPS: { key: GitEntry['group']; label: string }[] = [
	{ key: 'merge', label: 'Merge' },
	{ key: 'staged', label: 'Staged' },
	{ key: 'changes', label: 'Changes' },
	{ key: 'untracked', label: 'Untracked' },
];

export function GitPane({
	git,
	onRefresh,
	onStageAll,
	onUnstageAll,
	onStage,
	onUnstage,
	onDiscard,
	onOpenDiff,
	onOpenFile,
}: GitPaneProps) {
	return (
		<>
			<div className="sidebar-header">
				<span className="sidebar-view-title">Git Changes</span>
				<div className="header-actions">
					<button type="button" className="icon-btn-sm" title="Refresh" onClick={onRefresh}><RefreshCw size={13} /></button>
					<button type="button" className="icon-btn-sm" title="Stage All" onClick={onStageAll}><Plus size={14} /></button>
					<button type="button" className="icon-btn-sm" title="Unstage All" onClick={onUnstageAll}><Minus size={14} /></button>
				</div>
			</div>
			<div className="session-list">
				{!git.isRepo && <div className="muted" style={{ padding: 12 }}>No Git repository in this workspace.</div>}
				{git.repos.map(repo => (
					<div key={repo.root} style={{ marginBottom: 10 }}>
						{(git.repos.length > 1 || repo.branch) && (
							<div className="muted mono" style={{ padding: '4px 10px 6px', fontSize: 11.5 }}>
								{git.repos.length > 1 ? `${repo.name} · ` : ''}branch: {repo.branch || 'detached'}
							</div>
						)}
						{GROUPS.map(group => {
							const items = repo.changes.filter(c => c.group === group.key);
							if (!items.length) { return null; }
							return (
								<div key={group.key} style={{ marginBottom: 6 }}>
									<div className="sidebar-section-label">{group.label} ({items.length})</div>
									{items.map(item => (
										<div key={`${item.repoRoot}-${group.key}-${item.path}`} className="session-row" style={{ gap: 4 }}>
											<button
												type="button"
												className="session-title mono"
												style={{ textAlign: 'left', fontSize: 12 }}
												onClick={() => onOpenDiff(item)}
											>
												{item.path}
											</button>
											<span className="muted mono" style={{ fontSize: 11 }}>{item.code}</span>
											<div className="session-row-actions">
												<button type="button" className="icon-btn-sm" title="Open File" onClick={() => onOpenFile(item.path)}><FileCode size={12} /></button>
												{group.key === 'staged' ? (
													<button type="button" className="icon-btn-sm" title="Unstage" onClick={() => onUnstage(item)}><Minus size={12} /></button>
												) : (
													<>
														<button type="button" className="icon-btn-sm" title="Stage" onClick={() => onStage(item)}><Plus size={12} /></button>
														<button type="button" className="icon-btn-sm" title="Discard" onClick={() => onDiscard(item)}><Undo2 size={12} /></button>
													</>
												)}
											</div>
										</div>
									))}
								</div>
							);
						})}
					</div>
				))}
				{git.isRepo && git.changes.length === 0 && <div className="muted" style={{ padding: 12 }}>Working tree clean.</div>}
			</div>
		</>
	);
}
