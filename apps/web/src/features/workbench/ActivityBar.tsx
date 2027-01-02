// SPDX-License-Identifier: AGPL-3.0-only
import React from 'react';
import {
	Activity,
	BookOpen,
	Command,
	FileDiff,
	FolderGit2,
	ListTodo,
	MessageSquare,
	Moon,
	ScrollText,
	Settings,
	Sun,
} from 'lucide-react';
import type { SidebarView } from '../../workbench/types';

interface ActivityBarProps {
	sidebarOpen: boolean;
	sidebarView: SidebarView;
	gitChangesCount: number;
	runningTasksCount: number;
	pendingChangesCount: number;
	resolvedTheme: 'light' | 'dark';
	settingsOpen: boolean;
	onSelectSidebar: (view: SidebarView) => void;
	onOpenReview: () => void;
	onOpenTrace: () => void;
	onOpenLogs: () => void;
	onCycleTheme: () => void;
	onOpenPalette: () => void;
	onOpenSettings: () => void;
}

export function ActivityBar({
	sidebarOpen,
	sidebarView,
	gitChangesCount,
	runningTasksCount,
	pendingChangesCount,
	resolvedTheme,
	settingsOpen,
	onSelectSidebar,
	onOpenReview,
	onOpenTrace,
	onOpenLogs,
	onCycleTheme,
	onOpenPalette,
	onOpenSettings,
}: ActivityBarProps) {
	const items: { id: SidebarView; label: string; icon: React.ReactNode; badge?: number }[] = [
		{ id: 'sessions', label: 'Sessions', icon: <MessageSquare size={18} /> },
		{ id: 'git', label: 'Git Changes', icon: <FolderGit2 size={18} />, badge: gitChangesCount || undefined },
		{ id: 'tasks', label: 'Tasks', icon: <ListTodo size={18} />, badge: runningTasksCount || undefined },
		{ id: 'skills', label: 'Skills', icon: <BookOpen size={18} /> },
	];

	return (
		<nav className="activity-bar" aria-label="Comonad activity bar">
			<div className="activity-group">
				{items.map(item => {
					const active = sidebarOpen && sidebarView === item.id;
					return (
						<button
							key={item.id}
							type="button"
							className={`activity-btn ${active ? 'active' : ''}`}
							title={item.label}
							aria-label={item.label}
							aria-pressed={active}
							onClick={() => onSelectSidebar(item.id)}
						>
							{item.icon}
							{item.badge ? <span className="activity-badge">{item.badge > 99 ? '99+' : item.badge}</span> : null}
						</button>
					);
				})}
				<button
					type="button"
					className="activity-btn"
					title="Review Changes (Cmd/Ctrl+Alt+D)"
					aria-label="Review Changes"
					onClick={onOpenReview}
				>
					<FileDiff size={18} />
					{pendingChangesCount > 0 ? <span className="activity-badge">{pendingChangesCount > 99 ? '99+' : pendingChangesCount}</span> : null}
				</button>
			</div>
			<div className="activity-group">
				<button type="button" className="activity-btn" title="Decision Trace" aria-label="Decision Trace" onClick={onOpenTrace}><Activity size={17} /></button>
				<button type="button" className="activity-btn" title="System Logs" aria-label="System Logs" onClick={onOpenLogs}><ScrollText size={17} /></button>
				<button type="button" className="activity-btn" title="Toggle Theme" aria-label="Toggle Theme" onClick={onCycleTheme}>
					{resolvedTheme === 'dark' ? <Moon size={16} /> : <Sun size={16} />}
				</button>
				<button type="button" className="activity-btn" title="Command Palette (Cmd/Ctrl+K)" aria-label="Command Palette" onClick={onOpenPalette}><Command size={17} /></button>
				<button type="button" className={`activity-btn ${settingsOpen ? 'active' : ''}`} title="Settings (Cmd/Ctrl+,)" aria-label="Settings" onClick={onOpenSettings}><Settings size={17} /></button>
			</div>
		</nav>
	);
}
