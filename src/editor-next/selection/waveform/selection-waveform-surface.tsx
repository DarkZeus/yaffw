import { memo, useEffect, useRef } from "react";
import {
	cancelBrowserFrame,
	requestBrowserFrame,
} from "@/lib/browser-animation-frame";
import type { WaveformSamples } from "../types/selection-waveform-lanes.types";

const WAVEFORM_COLOR_FALLBACK = "oklch(0.728857 0.092883 191.748299)";
const WAVEFORM_GUIDE_COLOR_FALLBACK = "oklch(0.554391 0.040717 257.416619)";
const VIEWPORT_OVERSCAN_PX = 128;
const MAX_CANVAS_BACKING_WIDTH_PX = 8192;

export type WaveformSurfaceProps = {
	label: string;
	samples: WaveformSamples;
};

export const WaveformSurface = memo(function WaveformSurface({
	label,
	samples,
}: WaveformSurfaceProps) {
	return (
		<div
			aria-label={`${label} waveform detail`}
			className="selection-waveform-surface absolute inset-x-0 top-1 bottom-1 h-[calc(100%-0.5rem)] w-full"
			data-renderer="canvas"
			data-sample-count={samples.length}
		>
			<WaveformCanvas samples={samples} />
		</div>
	);
});

type PaintedWindow = {
	fullWidthPx: number;
	heightPx: number;
	leftPx: number;
	pixelRatio: number;
	rightPx: number;
};

export const WaveformCanvas = memo(function WaveformCanvas({
	samples,
}: {
	samples: WaveformSamples;
}) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	useEffect(() => {
		const host = hostRef.current;
		const canvas = canvasRef.current;

		if (!host || !canvas) {
			return;
		}

		const currentHost = host;
		const currentCanvas = canvas;
		let guideColor = WAVEFORM_GUIDE_COLOR_FALLBACK;
		let waveColor = WAVEFORM_COLOR_FALLBACK;
		let painted: PaintedWindow | null = null;
		let scrollParent: HTMLElement | null = null;
		let scrollFrameId: number | null = null;

		function refreshColors() {
			const style = getComputedStyle(currentCanvas);
			guideColor =
				style.getPropertyValue("--workbench-waveform-guide").trim() ||
				WAVEFORM_GUIDE_COLOR_FALLBACK;
			waveColor =
				style.getPropertyValue("--workbench-waveform").trim() ||
				WAVEFORM_COLOR_FALLBACK;
		}

		function ensureScrollParent(hostWidthPx: number) {
			if (hostWidthPx <= 0 || scrollParent) {
				return scrollParent;
			}
			const found = findHorizontalScrollParent(currentHost);
			if (!found) {
				return null;
			}
			scrollParent = found;
			found.addEventListener("scroll", scheduleScrollRedraw, { passive: true });
			resizeObserver?.observe(found);
			return found;
		}

		function scheduleScrollRedraw() {
			if (scrollFrameId !== null) {
				return;
			}
			scrollFrameId = requestBrowserFrame(() => {
				scrollFrameId = null;
				drawWaveform(false);
			});
		}

		function drawWaveform(force: boolean) {
			const rawHostRect = currentHost.getBoundingClientRect();
			const hostRect =
				rawHostRect.width > 0 && rawHostRect.height > 0
					? rawHostRect
					: currentCanvas.getBoundingClientRect();
			const pixelRatio = window.devicePixelRatio || 1;
			const fullWidthPx = hostRect.width;
			const heightPx = hostRect.height;

			// Fallback for zero-layout test environments (e.g. jsdom).
			if (fullWidthPx <= 0 || heightPx <= 0) {
				currentCanvas.style.left = "0px";
				currentCanvas.style.width = "100%";
				paintSlice({
					backingHeight: Math.max(1, Math.round(heightPx * pixelRatio)),
					backingWidth: Math.max(1, Math.round(fullWidthPx * pixelRatio)),
					canvas: currentCanvas,
					guideColor,
					samples,
					sliceSpan: 1,
					sliceStart: 0,
					waveColor,
				});
				painted = null;
				return;
			}

			const container = ensureScrollParent(fullWidthPx);
			const clipRect = container
				? container.getBoundingClientRect()
				: { left: 0, right: window.innerWidth || fullWidthPx };
			const hasClipBounds = clipRect.right > clipRect.left;

			const rawLeftPx = hasClipBounds ? clipRect.left - hostRect.left : 0;
			const rawRightPx = hasClipBounds
				? clipRect.right - hostRect.left
				: fullWidthPx;
			const exactLeftPx = Math.max(0, Math.min(fullWidthPx, rawLeftPx));
			const exactRightPx = Math.max(0, Math.min(fullWidthPx, rawRightPx));

			// Skip redraw when scrolling stays inside the already-painted overscan window.
			if (
				!force &&
				painted &&
				painted.fullWidthPx === fullWidthPx &&
				painted.heightPx === heightPx &&
				painted.pixelRatio === pixelRatio &&
				exactLeftPx >= painted.leftPx &&
				exactRightPx <= painted.rightPx
			) {
				return;
			}

			const visibleLeftPx = hasClipBounds
				? Math.max(
						0,
						Math.min(fullWidthPx, Math.floor(rawLeftPx - VIEWPORT_OVERSCAN_PX)),
					)
				: 0;
			const visibleRightPx = hasClipBounds
				? Math.max(
						0,
						Math.min(fullWidthPx, Math.ceil(rawRightPx + VIEWPORT_OVERSCAN_PX)),
					)
				: fullWidthPx;
			const visibleWidthPx = Math.max(0, visibleRightPx - visibleLeftPx);

			if (visibleWidthPx <= 0) {
				if (currentCanvas.width !== 0 || currentCanvas.height !== 0) {
					currentCanvas.width = 0;
					currentCanvas.height = 0;
				}
				currentCanvas.style.left = "0px";
				currentCanvas.style.width = "0px";
				painted = {
					fullWidthPx,
					heightPx,
					leftPx: 0,
					pixelRatio,
					rightPx: 0,
				};
				return;
			}

			const backingWidth = Math.min(
				MAX_CANVAS_BACKING_WIDTH_PX,
				Math.max(1, Math.round(visibleWidthPx * pixelRatio)),
			);
			const backingHeight = Math.max(1, Math.round(heightPx * pixelRatio));
			const sliceStart = visibleLeftPx / fullWidthPx;
			const sliceSpan = visibleWidthPx / fullWidthPx;

			currentCanvas.style.left = `${visibleLeftPx}px`;
			currentCanvas.style.width = `${visibleWidthPx}px`;

			paintSlice({
				backingHeight,
				backingWidth,
				canvas: currentCanvas,
				guideColor,
				samples,
				sliceSpan,
				sliceStart,
				waveColor,
			});

			painted = {
				fullWidthPx,
				heightPx,
				leftPx: visibleLeftPx,
				pixelRatio,
				rightPx: visibleRightPx,
			};
		}

		const handleResize = () => {
			drawWaveform(true);
		};

		const resizeObserver =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(handleResize)
				: null;

		refreshColors();
		drawWaveform(true);

		const stopObservingTheme = observeWorkbenchTheme(() => {
			refreshColors();
			drawWaveform(true);
		});

		if (resizeObserver) {
			resizeObserver.observe(currentHost);
		} else {
			window.addEventListener("resize", handleResize);
		}

		return () => {
			if (scrollFrameId !== null) {
				cancelBrowserFrame(scrollFrameId);
				scrollFrameId = null;
			}
			scrollParent?.removeEventListener("scroll", scheduleScrollRedraw);
			if (resizeObserver) {
				resizeObserver.disconnect();
			} else {
				window.removeEventListener("resize", handleResize);
			}
			stopObservingTheme();
		};
	}, [samples]);

	return (
		<div className="absolute inset-0 overflow-hidden" ref={hostRef}>
			<canvas className="absolute top-0 bottom-0 h-full" ref={canvasRef} />
		</div>
	);
});

function paintSlice({
	backingHeight,
	backingWidth,
	canvas,
	guideColor,
	samples,
	sliceSpan,
	sliceStart,
	waveColor,
}: {
	backingHeight: number;
	backingWidth: number;
	canvas: HTMLCanvasElement;
	guideColor: string;
	samples: WaveformSamples;
	sliceSpan: number;
	sliceStart: number;
	waveColor: string;
}) {
	const context = canvas.getContext("2d");
	if (!context) {
		return;
	}

	const centerY = backingHeight / 2;
	if (canvas.width !== backingWidth) {
		canvas.width = backingWidth;
	}
	if (canvas.height !== backingHeight) {
		canvas.height = backingHeight;
	}
	context.clearRect(0, 0, backingWidth, backingHeight);
	context.fillStyle = guideColor;
	context.fillRect(0, centerY - 1, backingWidth, 2);

	const sampleCount = samples.length;
	if (sampleCount === 0 || sliceSpan <= 0) {
		return;
	}

	const usableHeight = Math.max(1, backingHeight - 8);
	const invWidth = 1 / backingWidth;
	const maxSampleIndex = sampleCount - 1;

	context.fillStyle = waveColor;
	context.beginPath();
	for (let x = 0; x < backingWidth; x += 1) {
		const sampleIndex = Math.max(
			0,
			Math.min(
				maxSampleIndex,
				Math.floor((sliceStart + x * invWidth * sliceSpan) * sampleCount),
			),
		);
		const nextSampleIndex = Math.max(
			sampleIndex,
			Math.min(
				maxSampleIndex,
				Math.ceil((sliceStart + (x + 1) * invWidth * sliceSpan) * sampleCount),
			),
		);
		let peak = 0;

		for (let index = sampleIndex; index <= nextSampleIndex; index += 1) {
			const amplitude = samples[index] ?? 0;
			if (amplitude > peak) {
				peak = amplitude;
			}
		}

		const barHeight = Math.max(1, peak * usableHeight);
		context.rect(x, centerY - barHeight / 2, 1, barHeight);
	}
	context.fill();
}

function findHorizontalScrollParent(element: HTMLElement): HTMLElement | null {
	let current = element.parentElement;
	while (current && current !== document.body) {
		const overflowX = getComputedStyle(current).overflowX;
		if (
			overflowX === "auto" ||
			overflowX === "scroll" ||
			overflowX === "overlay"
		) {
			return current;
		}
		current = current.parentElement;
	}
	return null;
}

const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

function observeWorkbenchTheme(onChange: () => void): () => void {
	if (typeof MutationObserver === "undefined") return () => {};
	themeListeners.add(onChange);
	if (!themeObserver) {
		themeObserver = new MutationObserver(() => {
			for (const listener of themeListeners) {
				listener();
			}
		});
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class"],
		});
	}
	return () => {
		themeListeners.delete(onChange);
		if (themeListeners.size === 0 && themeObserver) {
			themeObserver.disconnect();
			themeObserver = null;
		}
	};
}
