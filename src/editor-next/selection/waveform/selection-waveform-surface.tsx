import { memo, useEffect, useRef } from "react";
import type { WaveformSamples } from "../types/selection-waveform-lanes.types";

const WAVEFORM_COLOR_FALLBACK = "oklch(0.728857 0.092883 191.748299)";
const WAVEFORM_GUIDE_COLOR_FALLBACK = "oklch(0.554391 0.040717 257.416619)";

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

export const WaveformCanvas = memo(function WaveformCanvas({
	samples,
}: {
	samples: WaveformSamples;
}) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	useEffect(() => {
		const canvas = canvasRef.current;

		if (!canvas) {
			return;
		}

		const currentCanvas = canvas;
		let guideColor = WAVEFORM_GUIDE_COLOR_FALLBACK;
		let waveColor = WAVEFORM_COLOR_FALLBACK;

		function refreshColors() {
			const style = getComputedStyle(currentCanvas);
			guideColor =
				style.getPropertyValue("--workbench-waveform-guide").trim() ||
				WAVEFORM_GUIDE_COLOR_FALLBACK;
			waveColor =
				style.getPropertyValue("--workbench-waveform").trim() ||
				WAVEFORM_COLOR_FALLBACK;
		}

		function drawWaveform() {
			const context = currentCanvas.getContext("2d");

			if (!context) {
				return;
			}

			const rect = currentCanvas.getBoundingClientRect();
			const pixelRatio = window.devicePixelRatio || 1;
			const width = Math.max(1, Math.round(rect.width * pixelRatio));
			const height = Math.max(1, Math.round(rect.height * pixelRatio));
			const centerY = height / 2;

			currentCanvas.width = width;
			currentCanvas.height = height;
			context.clearRect(0, 0, width, height);
			context.fillStyle = guideColor;
			context.fillRect(0, centerY - 1, width, 2);

			if (samples.length === 0) {
				return;
			}

			context.fillStyle = waveColor;

			for (let x = 0; x < width; x += 1) {
				const sampleIndex = Math.min(
					samples.length - 1,
					Math.floor((x / width) * samples.length),
				);
				const nextSampleIndex = Math.min(
					samples.length - 1,
					Math.ceil(((x + 1) / width) * samples.length),
				);
				let peak = 0;

				for (let index = sampleIndex; index <= nextSampleIndex; index += 1) {
					peak = Math.max(peak, samples[index] ?? 0);
				}

				const barHeight = Math.max(1, peak * (height - 8));
				context.fillRect(x, centerY - barHeight / 2, 1, barHeight);
			}
		}

		refreshColors();
		drawWaveform();
		const stopObservingTheme = observeWorkbenchTheme(() => {
			refreshColors();
			drawWaveform();
		});

		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", drawWaveform);
			return () => {
				window.removeEventListener("resize", drawWaveform);
				stopObservingTheme();
			};
		}

		const observer = new ResizeObserver(drawWaveform);
		observer.observe(currentCanvas);

		return () => {
			observer.disconnect();
			stopObservingTheme();
		};
	}, [samples]);

	return <canvas className="absolute inset-0 h-full w-full" ref={canvasRef} />;
});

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
