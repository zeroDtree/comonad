// SPDX-License-Identifier: AGPL-3.0-only
import React, { useMemo } from 'react';
import { BookOpen, Copy, FolderOpen, RefreshCw } from 'lucide-react';
import { skillBadge } from '../../workbench/format';
import type { SkillIssueRow, SkillRow } from '../../workbench/types';

interface SkillsPaneProps {
	skills: SkillRow[];
	issues: SkillIssueRow[];
	onRefresh: () => void;
	onOpenSkill: (path: string) => void;
	onCopyMention: (id: string) => void;
}

export function SkillsPane({ skills, issues, onRefresh, onOpenSkill, onCopyMention }: SkillsPaneProps) {
	const tree = useMemo(() => {
		const map = new Map<string, Map<string, SkillRow[]>>();
		for (const s of skills) {
			const scope = s.scope === 'user' ? 'User' : 'Workspace';
			let bySource = map.get(scope);
			if (!bySource) { bySource = new Map(); map.set(scope, bySource); }
			const list = bySource.get(s.source) ?? [];
			list.push(s);
			bySource.set(s.source, list);
		}
		return map;
	}, [skills]);

	return (
		<>
			<div className="sidebar-header">
				<span className="sidebar-view-title">Skills</span>
				<div className="header-actions">
					<button type="button" className="icon-btn-sm" title="Refresh" onClick={onRefresh}><RefreshCw size={13} /></button>
				</div>
			</div>
			<div className="session-list">
				{[...tree.entries()].map(([scope, sources]) => (
					<details key={scope} open style={{ marginBottom: 6 }}>
						<summary className="sidebar-section-label" style={{ cursor: 'pointer' }}>{scope}</summary>
						{[...sources.entries()].map(([source, items]) => (
							<details key={`${scope}-${source}`} open style={{ paddingLeft: 8 }}>
								<summary className="muted" style={{ fontSize: 11.5, padding: '3px 8px', cursor: 'pointer' }}>{source} ({items.length})</summary>
								{items.map(skill => {
									const badge = skillBadge(skill);
									return (
										<div
											key={skill.id}
											className="session-row"
											title={`${skill.id}\n${skill.path}\n${skill.description}`}
											onClick={() => onOpenSkill(skill.path)}
										>
											<BookOpen size={12} />
											<span className="session-title">{skill.name}</span>
											{badge && <span className="badge badge-warn">{badge}</span>}
											<div className="session-row-actions" onClick={(e) => e.stopPropagation()}>
												<button type="button" className="icon-btn-sm" title="Copy $ mention" onClick={() => onCopyMention(skill.id)}><Copy size={12} /></button>
												{window.comonadDesktop?.revealInFolder && (
													<button type="button" className="icon-btn-sm" title="Reveal in folder" onClick={() => window.comonadDesktop?.revealInFolder?.(skill.root || skill.path)}><FolderOpen size={12} /></button>
												)}
											</div>
										</div>
									);
								})}
							</details>
						))}
					</details>
				))}
				{skills.length === 0 && (
					<div className="muted" style={{ padding: 12 }}>
						No skills found. Add a SKILL.md under .comonad/skills or ~/.comonad/skills.
					</div>
				)}
				{issues.length > 0 && (
					<details open style={{ marginTop: 8 }}>
						<summary className="sidebar-section-label" style={{ cursor: 'pointer', color: 'var(--cm-warning)' }}>Issues ({issues.length})</summary>
						{issues.map((issue, idx) => (
							<div
								key={idx}
								className="list-card"
								style={{ margin: '4px 6px', padding: 8, cursor: 'pointer', borderColor: 'var(--cm-warning)' }}
								onClick={() => { if (issue.path) { onOpenSkill(issue.path); } }}
							>
								<div className="muted mono" style={{ fontSize: 11 }}>{issue.path}</div>
								<div style={{ fontSize: 12 }}>{issue.message}</div>
							</div>
						))}
					</details>
				)}
			</div>
		</>
	);
}
