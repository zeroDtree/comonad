// SPDX-License-Identifier: AGPL-3.0-only
import React, { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';

export interface UiPromptButton {
	id: string;
	label: string;
	kind?: 'primary' | 'danger' | 'secondary';
}

export interface UiQuickPickItem {
	id: string;
	label: string;
	description?: string;
	detail?: string;
	picked?: boolean;
}

export type UiPromptRequest =
	| {
		id: string;
		kind: 'confirm';
		title: string;
		message: string;
		detail?: string;
		buttons: UiPromptButton[];
	}
	| {
		id: string;
		kind: 'input';
		title?: string;
		prompt?: string;
		value?: string;
		placeholder?: string;
		password?: boolean;
		validateHint?: string;
	}
	| {
		id: string;
		kind: 'quickpick';
		title?: string;
		placeholder?: string;
		items: UiQuickPickItem[];
		canPickMany?: boolean;
	};

interface UiPromptHostProps {
	prompt: UiPromptRequest | null;
	onRespond: (id: string, payload: { cancelled: boolean; value?: string; button?: string; selected?: string[] }) => void;
}

export function UiPromptHost({ prompt, onRespond }: UiPromptHostProps) {
	const [inputValue, setInputValue] = useState('');
	const [filter, setFilter] = useState('');
	const [picked, setPicked] = useState<string[]>([]);
	const [activeIndex, setActiveIndex] = useState(0);
	const listRef = useRef<HTMLDivElement | null>(null);
	const primaryBtnRef = useRef<HTMLButtonElement | null>(null);

	useEffect(() => {
		if (!prompt) {
			return;
		}
		if (prompt.kind === 'input') {
			setInputValue(prompt.value ?? '');
		} else if (prompt.kind === 'quickpick') {
			setFilter('');
			setActiveIndex(0);
			setPicked(prompt.items.filter(item => item.picked).map(item => item.id));
		} else if (prompt.kind === 'confirm') {
			setTimeout(() => primaryBtnRef.current?.focus(), 0);
		}
	}, [prompt?.id]);

	useEffect(() => {
		setActiveIndex(0);
	}, [filter]);

	useEffect(() => {
		if (prompt?.kind !== 'quickpick') {
			return;
		}
		listRef.current?.querySelector<HTMLButtonElement>(`[data-qp-idx="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
	}, [activeIndex, prompt?.kind]);

	useEffect(() => {
		if (!prompt) {
			return;
		}
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				onRespond(prompt.id, { cancelled: true });
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [prompt, onRespond]);

	if (!prompt) {
		return null;
	}

	const cancel = () => onRespond(prompt.id, { cancelled: true });

	if (prompt.kind === 'confirm') {
		const primaryId = prompt.buttons.find(b => b.kind === 'primary')?.id ?? prompt.buttons[0]?.id;
		return (
			<div className="modal-backdrop prompt-backdrop" role="dialog" aria-modal="true" aria-label={prompt.title} onClick={cancel}>
				<div className="modal-card" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
					<div className="modal-head">
						<span>{prompt.title}</span>
						<button type="button" className="icon-btn" aria-label="Close" onClick={cancel}><X size={15} /></button>
					</div>
					<div className="modal-body" style={{ gap: 10 }}>
						<div style={{ fontSize: 13.5, lineHeight: 1.5 }}>{prompt.message}</div>
						{prompt.detail && <pre className="tool-pre" style={{ maxHeight: 200 }}>{prompt.detail}</pre>}
						<div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
							{prompt.buttons.map(btn => (
								<button
									key={btn.id}
									ref={btn.id === primaryId ? primaryBtnRef : undefined}
									type="button"
									className={`btn ${btn.kind === 'danger' ? 'btn-danger' : btn.kind === 'primary' ? 'btn-primary' : ''}`}
									onClick={() => onRespond(prompt.id, { cancelled: false, button: btn.id })}
								>
									{btn.label}
								</button>
							))}
						</div>
					</div>
				</div>
			</div>
		);
	}

	if (prompt.kind === 'input') {
		const submit = () => onRespond(prompt.id, { cancelled: false, value: inputValue });
		return (
			<div className="modal-backdrop prompt-backdrop" role="dialog" aria-modal="true" aria-label={prompt.title || 'Input'} onClick={cancel}>
				<div className="modal-card" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
					<div className="modal-head">
						<span>{prompt.title || 'Input'}</span>
						<button type="button" className="icon-btn" aria-label="Close" onClick={cancel}><X size={15} /></button>
					</div>
					<div className="modal-body" style={{ gap: 8 }}>
						{prompt.prompt && <div className="muted" style={{ fontSize: 12.5 }}>{prompt.prompt}</div>}
						<input
							className="input"
							type={prompt.password ? 'password' : 'text'}
							autoFocus
							value={inputValue}
							placeholder={prompt.placeholder}
							onChange={(e) => setInputValue(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
									e.preventDefault();
									submit();
								}
							}}
						/>
						{prompt.validateHint && <div className="muted mono" style={{ fontSize: 11 }}>{prompt.validateHint}</div>}
						<div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
							<button type="button" className="btn" onClick={cancel}>Cancel</button>
							<button type="button" className="btn btn-primary" onClick={submit}>OK</button>
						</div>
					</div>
				</div>
			</div>
		);
	}

	const filtered = prompt.items.filter(item => {
		const q = filter.trim().toLowerCase();
		if (!q) { return true; }
		return (
			item.label.toLowerCase().includes(q)
			|| (item.description ?? '').toLowerCase().includes(q)
			|| (item.detail ?? '').toLowerCase().includes(q)
		);
	});

	const toggle = (id: string) => {
		setPicked(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
	};

	return (
		<div className="modal-backdrop prompt-backdrop" role="dialog" aria-modal="true" aria-label={prompt.title || 'Select'} onClick={cancel}>
			<div className="modal-card" style={{ maxWidth: 560, maxHeight: 520 }} onClick={(e) => e.stopPropagation()}>
				<div className="modal-head">
					<span>{prompt.title || 'Select'}</span>
					<button type="button" className="icon-btn" aria-label="Close" onClick={cancel}><X size={15} /></button>
				</div>
				<div style={{ padding: '8px 12px', borderBottom: '1px solid var(--cm-border)' }}>
					<div className="sidebar-search" style={{ margin: 0 }}>
						<Search size={13} color="var(--cm-text-tertiary)" />
						<input
							autoFocus
							value={filter}
							placeholder={prompt.placeholder || 'Filter…'}
							onChange={(e) => setFilter(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'ArrowDown') {
									e.preventDefault();
									setActiveIndex(i => filtered.length ? (i + 1) % filtered.length : 0);
								} else if (e.key === 'ArrowUp') {
									e.preventDefault();
									setActiveIndex(i => filtered.length ? (i - 1 + filtered.length) % filtered.length : 0);
								} else if (e.key === ' ' && prompt.canPickMany && filtered[activeIndex] && !filter) {
									e.preventDefault();
									toggle(filtered[activeIndex].id);
								} else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
									e.preventDefault();
									if (prompt.canPickMany) {
										onRespond(prompt.id, { cancelled: false, selected: picked });
									} else if (filtered[activeIndex]) {
										onRespond(prompt.id, { cancelled: false, selected: [filtered[activeIndex].id], value: filtered[activeIndex].id });
									}
								}
							}}
						/>
					</div>
				</div>
				<div ref={listRef} className="modal-body" style={{ padding: 6, gap: 2, overflowY: 'auto' }}>
					{filtered.length === 0 && <div className="muted" style={{ padding: 12, textAlign: 'center' }}>No matches</div>}
					{filtered.map((item, idx) => {
						const isChecked = picked.includes(item.id);
						return (
							<button
								key={item.id}
								data-qp-idx={idx}
								type="button"
								className={`popup-item ${idx === activeIndex ? 'active' : ''}`}
								style={{ width: '100%', textAlign: 'left', justifyContent: 'flex-start', gap: 8 }}
								onMouseEnter={() => setActiveIndex(idx)}
								onClick={() => {
									if (prompt.canPickMany) {
										toggle(item.id);
									} else {
										onRespond(prompt.id, { cancelled: false, selected: [item.id], value: item.id });
									}
								}}
							>
								{prompt.canPickMany && <input type="checkbox" checked={isChecked} readOnly style={{ pointerEvents: 'none' }} />}
								<div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
									<span style={{ fontSize: 13 }}>{item.label}</span>
									{(item.description || item.detail) && (
										<span className="popup-item-desc" style={{ marginLeft: 0 }}>
											{[item.description, item.detail].filter(Boolean).join(' · ')}
										</span>
									)}
								</div>
							</button>
						);
					})}
				</div>
				{prompt.canPickMany && (
					<div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '8px 12px', borderTop: '1px solid var(--cm-border)' }}>
						<button type="button" className="btn" onClick={cancel}>Cancel</button>
						<button type="button" className="btn btn-primary" onClick={() => onRespond(prompt.id, { cancelled: false, selected: picked })}>
							Confirm ({picked.length})
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
