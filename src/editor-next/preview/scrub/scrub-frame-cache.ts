import type { MediaTimeUs } from "@/editor-core/model";
import {
	type ScrubFrameImage,
	closeScrubFrameImage,
	createScrubCanvas,
} from "./scrub-canvas";

const DEFAULT_CACHE_BUDGET_BYTES = 48 * 1024 * 1024;

type CachedScrubFrame = {
	byteSize: number;
	image: ScrubFrameImage;
};

export type ScrubFrameCanvasContext =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D;

export type ScrubFrameCache = {
	clear: () => void;
	get: (timestampUs: MediaTimeUs) => ScrubFrameImage | null;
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
	let scratchCanvas: OffscreenCanvas | null = null;
	let scratchContext: OffscreenCanvasRenderingContext2D | null = null;

	function acquireScratchCanvas(width: number, height: number) {
		if (
			typeof OffscreenCanvas === "undefined" ||
			typeof OffscreenCanvas.prototype.transferToImageBitmap !== "function"
		) {
			return null;
		}
		if (!scratchCanvas) {
			scratchCanvas = new OffscreenCanvas(width, height);
			scratchContext = scratchCanvas.getContext("2d");
		}
		if (!scratchContext) {
			return null;
		}
		if (scratchCanvas.width !== width) {
			scratchCanvas.width = width;
		}
		if (scratchCanvas.height !== height) {
			scratchCanvas.height = height;
		}
		scratchContext.clearRect(0, 0, width, height);
		return { canvas: scratchCanvas, context: scratchContext };
	}

	function clear() {
		for (const entry of entries.values()) {
			closeScrubFrameImage(entry.image);
		}
		entries.clear();
		retainedBytes = 0;
		if (scratchCanvas) {
			scratchCanvas.width = 0;
			scratchCanvas.height = 0;
			scratchCanvas = null;
			scratchContext = null;
		}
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
			return entry.image;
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

			let image: ScrubFrameImage;
			const scratch = acquireScratchCanvas(safeWidth, safeHeight);
			if (scratch) {
				draw(scratch.context);
				image = scratch.canvas.transferToImageBitmap();
			} else {
				const canvas = createScrubCanvas(safeWidth, safeHeight);
				const context = canvas.getContext(
					"2d",
				) as ScrubFrameCanvasContext | null;
				if (!context) {
					closeScrubFrameImage(canvas);
					return false;
				}
				draw(context);
				image = canvas;
			}

			const previous = entries.get(timestampUs);
			if (previous) {
				entries.delete(timestampUs);
				retainedBytes -= previous.byteSize;
				closeScrubFrameImage(previous.image);
			}

			entries.set(timestampUs, { byteSize, image });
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
				closeScrubFrameImage(oldest[1].image);
			}

			return true;
		},
	};
}
