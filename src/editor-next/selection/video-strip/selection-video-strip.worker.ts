import { errorMessage } from "@/lib/error-message";
import { createWorkerInputCache } from "../../media-work/workers/worker-input-cache";
import {
	type WorkerJobScope,
	bindWorkerJobHandler,
} from "../../media-work/workers/worker-job";
import type {
	VideoStripThumbnailProgress,
	VideoStripThumbnailResult,
	VideoStripWorkerRequest,
} from "../types/selection-video-strip.types";
import {
	isAbortError,
	loadVideoStripThumbnailsFromPreparedTrack,
	prepareVideoStripTrack,
} from "./selection-video-strip-loader";

const workerScope = self as unknown as WorkerJobScope<
	VideoStripWorkerRequest,
	VideoStripThumbnailResult,
	VideoStripThumbnailProgress
>;

const inputCache = createWorkerInputCache({
	prepare: prepareVideoStripTrack,
});

bindWorkerJobHandler({
	isAbortError,
	onReleaseSource: (sourceId) => {
		inputCache.release(sourceId);
	},
	run: async ({ postProgress, request, signal, sourceId }) => {
		try {
			return await inputCache.withInput({
				run: ({ prepared }) =>
					loadVideoStripThumbnailsFromPreparedTrack(prepared, {
						assetDurationUs: request.assetDurationUs,
						devicePixelRatio: request.devicePixelRatio,
						onFrame: postProgress,
						signal,
						thumbnailHeightPx: request.thumbnailHeightPx,
						timestampsUs: request.timestampsUs,
					}),
				signal,
				source: request.source,
				sourceId,
			});
		} catch (error) {
			if (signal.aborted || isAbortError(error)) {
				throw error;
			}
			return {
				reason: errorMessage(error),
				status: "unavailable" as const,
			};
		}
	},
	scope: workerScope,
});
