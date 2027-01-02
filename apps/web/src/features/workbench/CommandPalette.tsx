// SPDX-License-Identifier: AGPL-3.0-only
import React, { useEffect, useRef, useState } from 'react';
import type { PaletteAction } from '../../workbench/types';

interface CommandPaletteProps {
	open: boolean;
	actions: PaletteAction[];
	onClose: () => void;
}

export function CommandPalette({ open, actions, onClose }: CommandPaletteProps) {
	const [query, setQuery] = useState('');
	const [activeIndex, setActiveIndex] = useState(0);
	const listRef = useRef<HTMLDivElement | null>(null);

	const filtered = actions.filter(a =>
		!query.trim() || a.label.toLowerCase().includes(query.trim().toLowerCase()),
	);

	useEffect(() => {
		setActiveIndex(0);
	}, [query, open]);

	useEffect(() => {
		if (!open) {
			setQuery('');
			return;
		}
		const activeEl = listRef.current?.querySelector<HTMLButtonElement>(`[data-idx="${activeIndex}"]`);
		activeEl?.scrollIntoView({ block: 'nearest' });
	}, [activeIndex, open]);

	if (!open) {
		return null;
	}

	const runItem = (index: number) => {
		const target = filtered[index];
		if (!target) { return; }
		onClose();
		target.run();
	};

	return (
		<div className="modal-backdrop palette-backdrop" role="dialog" aria-modal="true" aria-label="Command palette" onClick={onClose}>
			<div className="modal-card" style={{ maxWidth: 540, maxHeight: 480 }} onClick={(e) => e.stopPropagation()}>
				<div style={{ padding: 12, borderBottom: '1px solid var(--cm-border)' }}>
					<input
						className="input"
						style={{ width: '100%' }}
						autoFocus
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder="Type a command…"
						aria-label="Search commands"
						onKeyDown={(e) => {
							if (e.key === 'Escape') {
								e.preventDefault();
								onClose();
							} else if (e.key === 'ArrowDown') {
								e.preventDefault();
								setActiveIndex(i => filtered.length ? (i + 1) % filtered.length : 0);
							} else if (e.key === 'ArrowUp') {
								e.preventDefault();
								setActiveIndex(i => filtered.length ? (i - 1 + filtered.length) % filtered.length : 0);
							} else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
								e.preventDefault();
								runItem(activeIndex);
							}
						}}
					/>
				</div>
				<div ref={listRef} className="modal-body" style={{ padding: 6, gap: 2 }}>
					{filtered.length === 0 && <div className="muted" style={{ padding: 14, textAlign: 'center' }}>No matching commands</div>}
					{filtered.map((action, idx) => (
						<button
							key={action.id}
							data-idx={idx}
							type="button"
							className={`popup-item ${idx === activeIndex ? 'active' : ''}`}
							onMouseEnter={() => setActiveIndex(idx)}
							onClick={() => runItem(idx)}
						>
							<span>{action.label}</span>
						</button>
					))}
				</div>
			</div>
		</div>
	);
}
