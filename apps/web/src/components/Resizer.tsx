// SPDX-License-Identifier: AGPL-3.0-only
import React, { useRef } from 'react';

interface ResizerProps {
	direction: 'left' | 'right';
	onResize: (delta: number) => void;
}

export function Resizer({ direction, onResize }: ResizerProps) {
	const lastX = useRef<number | null>(null);

	const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		e.currentTarget.setPointerCapture(e.pointerId);
		lastX.current = e.clientX;
	};

	const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (lastX.current === null) { return; }
		const delta = e.clientX - lastX.current;
		lastX.current = e.clientX;
		onResize(direction === 'left' ? delta : -delta);
	};

	const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		lastX.current = null;
	};

	return (
		<div
			className="resizer"
			role="separator"
			aria-orientation="vertical"
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
		/>
	);
}
