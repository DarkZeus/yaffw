import { useEffect, useRef } from "react";
import { clamp } from "@/lib/clamp";
import { trackPointerDrag } from "./pointer-drag";

export type TrackResizeHandleProps = {
	ariaLabel: string;
	className?: string;
	defaultHeight: number;
	height: number;
	maxHeight: number;
	minHeight: number;
	onHeightChange: (height: number) => void;
	onReset?: () => void;
	title?: string;
};

/**
 * Shared header-scoped vertical track height resize handle (originated in Audio,
 * shared across Audio and Edit). Supports pointer drag, Escape-to-cancel,
 * double-click reset, and Up/Down/Home/End keyboard nudging.
 */
export function TrackResizeHandle({
	ariaLabel,
	className,
	defaultHeight,
	height,
	maxHeight,
	minHeight,
	onHeightChange,
	onReset,
	title = "Drag vertically to resize track height · double-click to reset",
}: TrackResizeHandleProps) {
	const dragStartHeightRef = useRef<number | null>(null);

	const applyHeight = (next: number) => {
		onHeightChange(clamp(Math.round(next), minHeight, maxHeight));
	};

	useEffect(() => {
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || dragStartHeightRef.current === null) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const original = dragStartHeightRef.current;
			dragStartHeightRef.current = null;
			onHeightChange(clamp(Math.round(original), minHeight, maxHeight));
		};
		window.addEventListener("keydown", handleEscape, true);
		return () => window.removeEventListener("keydown", handleEscape, true);
	}, [maxHeight, minHeight, onHeightChange]);

	return (
		<button
			type="button"
			aria-label={ariaLabel}
			data-track-height={height}
			title={title}
			className={className ?? "audio-track-resize-handle"}
			onPointerDown={(event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				event.stopPropagation();
				const startHeight = height;
				dragStartHeightRef.current = startHeight;
				trackPointerDrag(
					event,
					(_dx, dy) => {
						if (dragStartHeightRef.current === null) return;
						applyHeight(startHeight + dy);
					},
					() => {
						dragStartHeightRef.current = null;
					},
				);
			}}
			onDoubleClick={(event) => {
				event.stopPropagation();
				if (onReset) onReset();
				else applyHeight(defaultHeight);
			}}
			onKeyDown={(event) => {
				if (event.key === "ArrowDown") {
					event.preventDefault();
					event.stopPropagation();
					applyHeight(height + (event.shiftKey ? 20 : 8));
				} else if (event.key === "ArrowUp") {
					event.preventDefault();
					event.stopPropagation();
					applyHeight(height - (event.shiftKey ? 20 : 8));
				} else if (event.key === "Home") {
					event.preventDefault();
					event.stopPropagation();
					applyHeight(minHeight);
				} else if (event.key === "End") {
					event.preventDefault();
					event.stopPropagation();
					applyHeight(maxHeight);
				}
			}}
		/>
	);
}
