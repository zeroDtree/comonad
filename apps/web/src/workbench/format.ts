// SPDX-License-Identifier: AGPL-3.0-only
import type { SkillRow } from './types';

export function relativeTime(ts: number): string {
	const diff = Math.max(0, Date.now() - ts);
	const mins = Math.floor(diff / 60_000);
	if (mins < 1) { return 'just now'; }
	if (mins < 60) { return `${mins}m ago`; }
	const hours = Math.floor(mins / 60);
	if (hours < 24) { return `${hours}h ago`; }
	return `${Math.floor(hours / 24)}d ago`;
}

export function skillBadge(skill: SkillRow): string | null {
	if (skill.disableModelInvocation && !skill.userInvocable) { return 'disabled'; }
	if (!skill.userInvocable) { return 'model-only'; }
	if (skill.disableModelInvocation) { return 'user-only'; }
	return null;
}

export function downloadMarkdown(filename: string, content: string): void {
	if (window.comonadDesktop?.saveFile) {
		void window.comonadDesktop.saveFile(filename, content);
		return;
	}
	const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}
