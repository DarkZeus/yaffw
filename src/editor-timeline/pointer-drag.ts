import type React from "react";

/**
 * Tracks a pointer drag gesture with pointer capture and cleans up reliably on release/cancel.
 */
export function trackPointerDrag(
	event: React.PointerEvent,
	onMove: (dx: number, dy: number, moveEvent: PointerEvent) => void,
	onEnd?: (moved: boolean) => void,
): void {
	const target = event.currentTarget as HTMLElement;
	const startX = event.clientX;
	const startY = event.clientY;
	const pointerId = event.pointerId;
	let moved = false;

	try {
		target.setPointerCapture(pointerId);
	} catch {
		// Synthetic events in tests may not have an active pointerId.
	}

	const handleMove = (moveEvent: PointerEvent) => {
		const dx = moveEvent.clientX - startX;
		const dy = moveEvent.clientY - startY;
		if (!moved && Math.hypot(dx, dy) > 2) {
			moved = true;
		}
		if (moved) {
			onMove(dx, dy, moveEvent);
		}
	};

	const finish = () => {
		window.removeEventListener("pointermove", handleMove);
		window.removeEventListener("pointerup", finish);
		window.removeEventListener("pointercancel", finish);
		try {
			if (target.hasPointerCapture?.(pointerId)) {
				target.releasePointerCapture(pointerId);
			}
		} catch {
			// Ignore capture release failures on detached nodes.
		}
		onEnd?.(moved);
	};

	window.addEventListener("pointermove", handleMove);
	window.addEventListener("pointerup", finish);
	window.addEventListener("pointercancel", finish);
}
