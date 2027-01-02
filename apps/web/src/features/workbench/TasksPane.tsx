// SPDX-License-Identifier: AGPL-3.0-only
import React from 'react';
import { RefreshCw, Square } from 'lucide-react';
import type { TaskRow } from '../../workbench/types';

interface TasksPaneProps {
	tasks: TaskRow[];
	onRefresh: () => void;
	onStopAllSubagents: () => void;
	onOpenOutput: (task: TaskRow) => void;
	onStopTask: (id: string) => void;
}

export function TasksPane({ tasks, onRefresh, onStopAllSubagents, onOpenOutput, onStopTask }: TasksPaneProps) {
	return (
		<>
			<div className="sidebar-header">
				<span className="sidebar-view-title">Tasks</span>
				<div className="header-actions">
					<button type="button" className="icon-btn-sm" title="Stop All Subagents" onClick={onStopAllSubagents}><Square size={12} /></button>
					<button type="button" className="icon-btn-sm" title="Refresh" onClick={onRefresh}><RefreshCw size={13} /></button>
				</div>
			</div>
			<div className="session-list">
				{tasks.length === 0 && <div className="muted" style={{ padding: 12 }}>No background tasks.</div>}
				{tasks.map(task => (
					<div
						key={task.id}
						className="session-row"
						title={`${task.title}\ncwd: ${task.cwd}`}
						onClick={() => onOpenOutput(task)}
					>
						<span className="session-title mono" style={{ fontSize: 12 }}>{task.title}</span>
						<span className={`badge ${task.status === 'running' ? 'badge-accent' : task.status === 'error' ? 'badge-danger' : 'badge-ok'}`}>
							{task.status === 'running' ? 'running' : `exit ${task.exitCode}`}
						</span>
						{task.status === 'running' && (
							<button
								type="button"
								className="icon-btn-sm"
								title="Stop"
								onClick={(e) => { e.stopPropagation(); onStopTask(task.id); }}
							>
								<Square size={11} />
							</button>
						)}
					</div>
				))}
			</div>
		</>
	);
}
