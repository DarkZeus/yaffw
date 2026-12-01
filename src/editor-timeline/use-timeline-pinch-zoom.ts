import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

export type UseTimelinePinchZoomOptions = {
	active: boolean;
	scrollContainerRef: RefObject<HTMLElement | null>;
	headerWidthPx: number;
	zoom: number;
	minZoom: number;
	maxZoom: number;
	/** Current timeline pixels-per-second (or any linear px/unit scale). */
	pxPerUnit: number;
	/** Current playhead position in the same units as `pxPerUnit`. */
	playheadUnit: number;
	onZoomChange: (nextZoom: number | ((currentZoom: number) => number)) => void;
};

/**
 * Intercepts whole-page pinch-to-zoom (`Ctrl/Cmd + wheel` and macOS Safari
 * `gesturestart`/`gesturechange`) while a timeline is active, transferring zoom
 * smoothly into the timeline while keeping the point under the cursor (or
 * playhead) stationary.
 */
export function useTimelinePinchZoom({
	active,
	scrollContainerRef,
	headerWidthPx,
	zoom,
	minZoom,
	maxZoom,
	pxPerUnit,
	playheadUnit,
	onZoomChange,
}: UseTimelinePinchZoomOptions): void {
	const pendingAnchorRef = useRef<{
		anchorUnit: number;
		viewportOffsetPx: number;
	} | null>(null);
	const zoomRef = useRef(zoom);
	zoomRef.current = zoom;
	const pxPerUnitRef = useRef(pxPerUnit);
	pxPerUnitRef.current = pxPerUnit;
	const playheadUnitRef = useRef(playheadUnit);
	playheadUnitRef.current = playheadUnit;

	useLayoutEffect(() => {
		const anchor = pendingAnchorRef.current;
		const el = scrollContainerRef.current;
		if (!anchor || !el || pxPerUnit <= 0) return;
		pendingAnchorRef.current = null;
		const nextX = anchor.anchorUnit * pxPerUnit;
		el.scrollLeft = Math.max(0, nextX - anchor.viewportOffsetPx);
	}, [pxPerUnit, scrollContainerRef]);

	useEffect(() => {
		if (!active || typeof window === "undefined") return;

		const captureZoomAnchor = (clientX?: number) => {
			const el = scrollContainerRef.current;
			const currentPpu = pxPerUnitRef.current;
			if (!el || currentPpu <= 0) return;
			const rect = el.getBoundingClientRect();
			const visibleLaneWidth = Math.max(1, el.clientWidth - headerWidthPx);
			if (
				clientX !== undefined &&
				clientX >= rect.left + headerWidthPx &&
				clientX <= rect.right
			) {
				const viewportOffsetPx = clientX - (rect.left + headerWidthPx);
				const anchorUnit = Math.max(
					0,
					(el.scrollLeft + viewportOffsetPx) / currentPpu,
				);
				pendingAnchorRef.current = { anchorUnit, viewportOffsetPx };
			} else {
				const playheadPx = playheadUnitRef.current * currentPpu;
				const offset = playheadPx - el.scrollLeft;
				const viewportOffsetPx =
					offset >= 0 && offset <= visibleLaneWidth
						? offset
						: visibleLaneWidth / 2;
				pendingAnchorRef.current = {
					anchorUnit: playheadUnitRef.current,
					viewportOffsetPx,
				};
			}
		};

		const clampZoom = (value: number) =>
			Math.max(minZoom, Math.min(maxZoom, value));

		const handleWindowWheel = (event: WheelEvent) => {
			if (!event.ctrlKey && !event.metaKey) return;
			event.preventDefault();
			captureZoomAnchor(event.clientX);
			const clampedDelta = Math.max(-120, Math.min(120, event.deltaY));
			const factor = Math.exp(-clampedDelta * 0.0085);
			onZoomChange((prev) => clampZoom(prev * factor));
		};

		let gestureStartZoom = zoomRef.current;
		const handleGestureStart = (event: Event) => {
			event.preventDefault();
			gestureStartZoom = zoomRef.current;
		};
		const handleGestureChange = (event: Event) => {
			event.preventDefault();
			const scale = (event as Event & { scale?: number; clientX?: number })
				.scale;
			if (typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0) {
				return;
			}
			captureZoomAnchor((event as Event & { clientX?: number }).clientX);
			onZoomChange(clampZoom(gestureStartZoom * scale));
		};
		const handleGestureEnd = (event: Event) => {
			event.preventDefault();
		};

		window.addEventListener("wheel", handleWindowWheel, { passive: false });
		window.addEventListener("gesturestart", handleGestureStart, {
			passive: false,
		});
		window.addEventListener("gesturechange", handleGestureChange, {
			passive: false,
		});
		window.addEventListener("gestureend", handleGestureEnd, { passive: false });

		return () => {
			window.removeEventListener("wheel", handleWindowWheel);
			window.removeEventListener("gesturestart", handleGestureStart);
			window.removeEventListener("gesturechange", handleGestureChange);
			window.removeEventListener("gestureend", handleGestureEnd);
		};
	}, [
		active,
		headerWidthPx,
		maxZoom,
		minZoom,
		onZoomChange,
		scrollContainerRef,
	]);
}
