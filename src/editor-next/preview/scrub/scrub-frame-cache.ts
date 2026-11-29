import type { MediaTimeUs } from "@/editor-core/model";
import { type ScrubCanvas, createScrubCanvas } from "./scrub-canvas";

const DEFAULT_CACHE_BUDGET_BYTES = 48 * 1024 * 1024;

type CachedScrubFrame = {
	byteSize: number;
	canvas: ScrubCanvas;
};

export type ScrubFrameCanvasContext =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D;

export type ScrubFrameCache = {
	clear: () => void;
	get: (timestampUs: MediaTimeUs) => ScrubCanvas | null;
	setDrawn: (
		timestampUs: MediaTimeUs,
		width: number,
		height: number,
		draw: (context: ScrubFrameCanvasContext) => void,
	) => boolean;
};

export function createScrubFrameCache({
	byteBudget = DEFAULT_CACHE_BUDGET_BYTES,
}: {
	byteBudget?: number;
} = {}): ScrubFrameCache {
	const entries = new Map<MediaTimeUs, CachedScrubFrame>();
	const maximumBytes = Math.max(0, Math.floor(byteBudget));
	let retainedBytes = 0;

	function clear() {
		for (const entry of entries.values()) {
			releaseCanvas(entry.canvas);
		}
		entries.clear();
		retainedBytes = 0;
	}

	return {
		clear,
		get(timestampUs) {
			const entry = entries.get(timestampUs);
			if (!entry) {
				return null;
			}

			entries.delete(timestampUs);
			entries.set(timestampUs, entry);
			return entry.canvas;
		},
		setDrawn(timestampUs, width, height, draw) {
			if (maximumBytes === 0) {
				return false;
			}

			const safeWidth = Math.max(0, Math.floor(width));
			const safeHeight = Math.max(0, Math.floor(height));
			const byteSize = safeWidth * safeHeight * 4;
			if (safeWidth <= 0 || safeHeight <= 0 || byteSize > maximumBytes) {
				return false;
			}

			const canvas = createScrubCanvas(safeWidth, safeHeight);
			const context = canvas.getContext("2d") as ScrubFrameCanvasContext | null;
			if (!context) {
				releaseCanvas(canvas);
				return false;
			}
			draw(context);

			const previous = entries.get(timestampUs);
			if (previous) {
				entries.delete(timestampUs);
				retainedBytes -= previous.byteSize;
				releaseCanvas(previous.canvas);
			}

			entries.set(timestampUs, { byteSize, canvas });
			retainedBytes += byteSize;

			while (retainedBytes > maximumBytes) {
				const oldest = entries.entries().next().value as
					| [number, CachedScrubFrame]
					| undefined;
				if (!oldest) {
					break;
				}

				entries.delete(oldest[0]);
				retainedBytes -= oldest[1].byteSize;
				releaseCanvas(oldest[1].canvas);
			}

			return true;
		},
	};
}

function releaseCanvas(canvas: ScrubCanvas) {
	canvas.width = 0;
	canvas.height = 0;
}
