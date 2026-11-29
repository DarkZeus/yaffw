import { errorMessage } from "@/lib/error-message";
import { createWorkerInputCache } from "../../media-work/workers/worker-input-cache";
import {
	type WorkerJobScope,
	bindWorkerJobHandler,
} from "../../media-work/workers/worker-job";
import type {
	WaveformLaneResult,
	WaveformWorkerRequest,
} from "../types/selection-waveform-lanes.types";
import {
	decodeWaveformLaneFromTracks,
	isWaveformAbortError,
	prepareWaveformTracks,
} from "./selection-waveform-lanes-loader";

const workerScope = self as unknown as WorkerJobScope<
	WaveformWorkerRequest,
	WaveformLaneResult
>;

const inputCache = createWorkerInputCache({
	prepare: prepareWaveformTracks,
});

bindWorkerJobHandler({
	getTransferables: (result) =>
		result.status === "ready" && result.samples instanceof Float32Array
			? [result.samples.buffer as ArrayBuffer]
			: undefined,
	isAbortError: isWaveformAbortError,
	onReleaseSource: (sourceId) => {
		inputCache.release(sourceId);
	},
	run: async ({ request, signal, sourceId }) => {
		try {
			return await inputCache.withInput({
				run: ({ prepared }) =>
					decodeWaveformLaneFromTracks({
						assetDurationUs: request.assetDurationUs,
						signal,
						trackIndex: request.trackIndex,
						tracks: prepared,
					}),
				signal,
				source: request.source,
				sourceId,
			});
		} catch (error) {
			if (signal.aborted || isWaveformAbortError(error)) {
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
