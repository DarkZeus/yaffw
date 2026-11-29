import type { MediaTimeUs } from "@/editor-core/model";
import {
	type ScrubFrameImage,
	closeScrubFrameImage,
	createScrubCanvas,
} from "./scrub-canvas";

const DEFAULT_CACHE_BUDGET_BYTES = 96 * 1024 * 1024;

type CachedScrubFrame = {
	byteSize: number;
	durationUs: MediaTimeUs;
	image: ScrubFrameImage;
};

export type CachedScrubFrameMatch = {
	actualTimestampUs: MediaTimeUs;
	durationUs: MediaTimeUs;
	image: ScrubFrameImage;
};

export type ScrubFrameCanvasContext =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D;

export type ScrubFrameCache = {
	clear: () => void;
	get: (timestampUs: MediaTimeUs) => ScrubFrameImage | null;
	getContaining: (timestampUs: MediaTimeUs) => CachedScrubFrameMatch | null;
	getEntry: (timestampUs: MediaTimeUs) => CachedScrubFrameMatch | null;
	setDrawn: (
		timestampUs: MediaTimeUs,
		width: number,
		height: number,
		draw: (context: ScrubFrameCanvasContext) => void,
		durationUs?: MediaTimeUs,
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

	function touchEntry(
		timestampUs: MediaTimeUs,
		entry: CachedScrubFrame,
	): CachedScrubFrameMatch {
		entries.delete(timestampUs);
		entries.set(timestampUs, entry);
		return {
			actualTimestampUs: timestampUs,
			durationUs: entry.durationUs,
			image: entry.image,
		};
	}

	return {
		clear,
		get(timestampUs) {
			const entry = entries.get(timestampUs);
			if (!entry) {
				return null;
			}
			return touchEntry(timestampUs, entry).image;
		},
		getContaining(timestampUs) {
			const exact = entries.get(timestampUs);
			if (exact) {
				return touchEntry(timestampUs, exact);
			}
			let matchedTimestampUs: MediaTimeUs | null = null;
			let matchedEntry: CachedScrubFrame | null = null;
			for (const [entryTimestampUs, entry] of entries) {
				if (
					entry.durationUs > 0 &&
					entryTimestampUs <= timestampUs &&
					timestampUs < entryTimestampUs + entry.durationUs &&
					(matchedTimestampUs === null || entryTimestampUs > matchedTimestampUs)
				) {
					matchedTimestampUs = entryTimestampUs;
					matchedEntry = entry;
				}
			}
			if (matchedTimestampUs === null || !matchedEntry) {
				return null;
			}
			return touchEntry(matchedTimestampUs, matchedEntry);
		},
		getEntry(timestampUs) {
			const entry = entries.get(timestampUs);
			if (!entry) {
				return null;
			}
			return touchEntry(timestampUs, entry);
		},
		setDrawn(timestampUs, width, height, draw, durationUs = 0) {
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

			const safeDurationUs =
				typeof durationUs === "number" &&
				Number.isFinite(durationUs) &&
				durationUs > 0
					? Math.round(durationUs)
					: 0;
			entries.set(timestampUs, { byteSize, durationUs: safeDurationUs, image });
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
