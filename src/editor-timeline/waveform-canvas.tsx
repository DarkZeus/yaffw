import { memo, useEffect, useRef } from "react";
import { dbToLinear } from "@/editor-core/audio-session";
import type { WaveformSamples } from "@/editor-next/selection/types/selection-waveform-lanes.types";
import {
	cancelBrowserFrame,
	requestBrowserFrame,
} from "@/lib/browser-animation-frame";

const WAVEFORM_COLOR_FALLBACK = "oklch(0.728857 0.092883 191.748299)";
const WAVEFORM_GUIDE_COLOR_FALLBACK = "oklch(0.554391 0.040717 257.416619)";
const VIEWPORT_OVERSCAN_PX = 128;
const MAX_CANVAS_BACKING_WIDTH_PX = 8192;

export type WaveformCanvasProps = {
	samples: WaveformSamples | null;
	sourceDurationUs?: number;
	sourceStartUs?: number;
	sourceEndUs?: number;
	/** Optional linear gain scaling in dB (used by Audio clips). */
	gainDb?: number;
	/** Optional bottom inset in CSS px reserved for Fairlight bottom-left clip labels. */
	bottomInsetPx?: number;
	/** Shows a subtle center axis line while waveform peaks are still decoding. */
	loading?: boolean;
	/**
	 * Color source:
	 * - `"workbench-token"` (default): reads `--workbench-waveform` and `--workbench-waveform-guide`
	 * - `"currentColor"`: inherits CSS `color` (used by Fairlight high-contrast clips)
	 */
	colorSource?: "workbench-token" | "currentColor";
	className?: string;
};

type PaintedWindow = {
	fullWidthPx: number;
	heightPx: number;
	leftPx: number;
	pixelRatio: number;
	rightPx: number;
};

/**
 * Shared viewport-virtualized DPR-scaled waveform canvas used by Cut, Edit, and Audio.
 * Overscans the horizontal scroll container and caps backing width at 8192px so 16x zoomed
 * long recordings remain crisp without hitting browser canvas size limits.
 */
export const WaveformCanvas = memo(function WaveformCanvas({
	samples,
	sourceDurationUs,
	sourceStartUs = 0,
	sourceEndUs = sourceDurationUs,
	gainDb = 0,
	bottomInsetPx = 0,
	loading = false,
	colorSource = "workbench-token",
	className,
}: WaveformCanvasProps) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	useEffect(() => {
		const host = hostRef.current;
		const canvas = canvasRef.current;
		if (!host || !canvas) return;

		const currentHost = host;
		const currentCanvas = canvas;
		let guideColor = WAVEFORM_GUIDE_COLOR_FALLBACK;
		let waveColor = WAVEFORM_COLOR_FALLBACK;
		let painted: PaintedWindow | null = null;
		let scrollParent: HTMLElement | null = null;
		let scrollFrameId: number | null = null;

		function refreshColors() {
			const style = getComputedStyle(currentCanvas);
			if (colorSource === "currentColor") {
				const inherited = style.color || "currentColor";
				waveColor = inherited;
				guideColor = inherited;
				return;
			}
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
			if (scrollFrameId !== null) return;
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

			const gainLinear =
				gainDb === 0 ? 1 : gainDb <= -36 ? 0 : dbToLinear(gainDb);

			// Fallback for zero-layout test environments (e.g. jsdom).
			if (fullWidthPx <= 0 || heightPx <= 0) {
				currentCanvas.style.left = "0px";
				currentCanvas.style.width = "100%";
				paintSlice({
					backingHeight: Math.max(1, Math.round(heightPx * pixelRatio)),
					backingWidth: Math.max(1, Math.round(fullWidthPx * pixelRatio)),
					bottomInsetBackingPx: Math.round(bottomInsetPx * pixelRatio),
					canvas: currentCanvas,
					colorSource,
					gainLinear,
					guideColor,
					loading,
					pixelRatio,
					samples,
					sliceSpan: sourceDurationUs
						? ((sourceEndUs ?? sourceDurationUs) - sourceStartUs) /
							sourceDurationUs
						: 1,
					sliceStart: sourceDurationUs ? sourceStartUs / sourceDurationUs : 0,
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
			const baseStart = sourceDurationUs ? sourceStartUs / sourceDurationUs : 0;
			const baseSpan = sourceDurationUs
				? ((sourceEndUs ?? sourceDurationUs) - sourceStartUs) / sourceDurationUs
				: 1;
			const sliceStart = baseStart + (visibleLeftPx / fullWidthPx) * baseSpan;
			const sliceSpan = (visibleWidthPx / fullWidthPx) * baseSpan;

			currentCanvas.style.left = `${visibleLeftPx}px`;
			currentCanvas.style.width = `${visibleWidthPx}px`;

			paintSlice({
				backingHeight,
				backingWidth,
				bottomInsetBackingPx: Math.round(bottomInsetPx * pixelRatio),
				canvas: currentCanvas,
				colorSource,
				gainLinear,
				guideColor,
				loading,
				pixelRatio,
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
	}, [
		samples,
		sourceDurationUs,
		sourceStartUs,
		sourceEndUs,
		gainDb,
		bottomInsetPx,
		loading,
		colorSource,
	]);

	return (
		<div
			className={
				className
					? `relative h-full w-full overflow-hidden ${className}`
					: "absolute inset-0 overflow-hidden"
			}
			ref={hostRef}
		>
			<canvas
				className="absolute top-0 bottom-0 h-full"
				ref={canvasRef}
				aria-hidden="true"
			/>
		</div>
	);
});

function paintSlice({
	backingHeight,
	backingWidth,
	bottomInsetBackingPx,
	canvas,
	colorSource,
	gainLinear,
	guideColor,
	loading,
	pixelRatio,
	samples,
	sliceSpan,
	sliceStart,
	waveColor,
}: {
	backingHeight: number;
	backingWidth: number;
	bottomInsetBackingPx: number;
	canvas: HTMLCanvasElement;
	colorSource: "workbench-token" | "currentColor";
	gainLinear: number;
	guideColor: string;
	loading: boolean;
	pixelRatio: number;
	samples: WaveformSamples | null;
	sliceSpan: number;
	sliceStart: number;
	waveColor: string;
}) {
	const context = canvas.getContext("2d");
	if (!context) return;

	if (canvas.width !== backingWidth) {
		canvas.width = backingWidth;
	}
	if (canvas.height !== backingHeight) {
		canvas.height = backingHeight;
	}
	context.clearRect(0, 0, backingWidth, backingHeight);

	const activeHeight = Math.max(12, backingHeight - bottomInsetBackingPx);
	const centerY = activeHeight / 2;

	context.fillStyle = guideColor;
	if (colorSource === "currentColor") {
		context.globalAlpha = loading ? 0.25 : 0.35;
		const lineH = Math.max(1, Math.round(pixelRatio));
		context.fillRect(0, Math.round(centerY - lineH / 2), backingWidth, lineH);
	} else {
		context.fillRect(0, centerY - 1, backingWidth, 2);
	}

	const sampleCount = samples?.length ?? 0;
	if (!samples || sampleCount === 0 || sliceSpan <= 0) {
		context.globalAlpha = 1;
		return;
	}

	const usableHalf = Math.max(2, centerY - Math.round(3 * pixelRatio));
	const invWidth = 1 / backingWidth;
	const maxSampleIndex = sampleCount - 1;

	context.globalAlpha = colorSource === "currentColor" ? 0.94 : 1;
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
			if (amplitude > peak) peak = amplitude;
		}
		const scaledHalf = Math.min(usableHalf, peak * gainLinear * usableHalf);
		const barHeight =
			colorSource === "currentColor"
				? scaledHalf > 0.6
					? scaledHalf * 2
					: 0
				: Math.max(1, scaledHalf * 2);
		if (barHeight > 0) {
			context.rect(x, centerY - barHeight / 2, 1, barHeight);
		}
	}
	context.fill();
	context.globalAlpha = 1;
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
