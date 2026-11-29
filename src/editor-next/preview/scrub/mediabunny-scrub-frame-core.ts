import {
	ALL_FORMATS,
	BlobSource,
	type EncodedPacket,
	EncodedPacketSink,
	Input,
	type VideoSample,
	VideoSampleSink,
} from "mediabunny";
import type { MediaTimeUs } from "@/editor-core/model";
import { browserNowMs } from "@/lib/browser-animation-frame";
import { errorMessage } from "@/lib/error-message";
import { createMediaSourceFailureBoundary } from "../../media-work/scopes/media-source-failure-boundary";
import type { ScrubFrameImage } from "./scrub-canvas";
import { createScrubFrameCache } from "./scrub-frame-cache";

const DEFAULT_MAX_OUTPUT_DIMENSION_PX = 1280;
const EXACT_SETTLE_DELAY_MS = 120;
const EXACT_PRE_TARGET_CACHE_WINDOW_US = 100_000;
const EXACT_PREFETCH_SAMPLE_COUNT = 8;

export type ScrubFrame = {
	actualTimestampUs: MediaTimeUs;
	canvas: ScrubFrameImage;
	/** True when the receiver exclusively owns a transferred ImageBitmap and must close it. */
	owned?: boolean;
	requestId: number;
	requestedAtMs: number;
	timestampUs: MediaTimeUs;
};

export type ScrubFrameRequestOptions = {
	priority?: "final" | "interactive";
	requestId?: number;
	requestedAtMs?: number;
};

export type ScrubFrameProvider = {
	dispose: () => void;
	requestFrame: (
		timestampUs: MediaTimeUs,
		options?: ScrubFrameRequestOptions,
	) => number;
	warm: () => void;
};

export type ScrubFrameProviderRequest = {
	cacheByteBudget?: number;
	displayHeight?: number;
	displayWidth?: number;
	onFrame: (frame: ScrubFrame) => void;
	onUnavailable?: (reason: string) => void;
	source: Blob;
};

type PendingScrubFrameRequest = {
	id: number;
	phase: "cached" | "exact";
	requestedAtMs: number;
	timestampSeconds: number;
	timestampUs: MediaTimeUs;
};

export function createMediabunnyScrubFrameCore({
	cacheByteBudget = 64 * 1024 * 1024,
	displayHeight,
	displayWidth,
	onFrame,
	onUnavailable,
	source,
}: ScrubFrameProviderRequest): ScrubFrameProvider {
	const requestSource = new LatestScrubFrameRequestSource();
	const sourceFailure = createMediaSourceFailureBoundary();
	const decodedFrames = createScrubFrameCache({
		byteBudget: cacheByteBudget,
	});
	const dimensions = resolveScrubFrameDimensions({
		displayHeight,
		displayWidth,
	});
	// One forward sample iterator is the scrub session decoder: requests within
	// the same GOP keep pulling from it, and a GOP jump or reversal reseeds it.
	let activeKeySequenceNumber: number | null = null;
	let disposed = false;
	let input: { dispose: () => void } | null = null;
	let lastDecodedTimestampUs: MediaTimeUs | null = null;
	let latestRequestId = 0;
	let packetSink: EncodedPacketSink | null = null;
	let running: Promise<void> | null = null;
	let sampleIterator: AsyncGenerator<VideoSample, void, unknown> | null = null;
	let sampleSink: VideoSampleSink | null = null;
	let settleTimer: ReturnType<typeof setTimeout> | null = null;

	function reportUnavailable(error: unknown) {
		if (!disposed) {
			onUnavailable?.(errorMessage(error));
		}
	}

	function cacheDecodedSample(sample: VideoSample, shouldCache: boolean) {
		try {
			lastDecodedTimestampUs = sample.microsecondTimestamp;
			if (!shouldCache || disposed) {
				return;
			}

			decodedFrames.setDrawn(
				sample.microsecondTimestamp,
				dimensions.width,
				dimensions.height,
				(context) => {
					// The sample carries the track's rotation and flip metadata.
					sample.drawWithFit(context, { fit: "fill" });
				},
			);
		} finally {
			sample.close();
		}
	}

	function emitDecodedFrame(
		request: PendingScrubFrameRequest,
		actualTimestampUs: MediaTimeUs,
	) {
		if (request.id !== latestRequestId || disposed) {
			return false;
		}

		const canvas = decodedFrames.get(actualTimestampUs);
		if (!canvas) {
			return false;
		}

		onFrame({
			actualTimestampUs,
			canvas,
			requestId: request.id,
			requestedAtMs: request.requestedAtMs,
			timestampUs: request.timestampUs,
		});
		return true;
	}

	async function resolveKeyPacket(timestampSeconds: number) {
		if (!packetSink) {
			return null;
		}
		return packetSink.getKeyPacket(timestampSeconds);
	}

	async function closeSampleIterator() {
		const iterator = sampleIterator;
		sampleIterator = null;
		activeKeySequenceNumber = null;
		lastDecodedTimestampUs = null;
		await iterator?.return();
	}

	async function seedAtKeyPacket(keyPacket: EncodedPacket) {
		await closeSampleIterator();
		sampleIterator = sampleSink?.samples(keyPacket.timestamp) ?? null;
		activeKeySequenceNumber = keyPacket.sequenceNumber;
	}

	async function showCachedExact(request: PendingScrubFrameRequest) {
		if (!packetSink || request.id !== latestRequestId || disposed) {
			return false;
		}
		const targetPacket = await packetSink.getPacket(request.timestampSeconds, {
			metadataOnly: true,
		});
		return targetPacket
			? emitDecodedFrame(request, targetPacket.microsecondTimestamp)
			: false;
	}

	async function showExact(request: PendingScrubFrameRequest) {
		if (!packetSink || request.id !== latestRequestId || disposed) {
			return;
		}
		const targetPacket = await packetSink.getPacket(request.timestampSeconds, {
			metadataOnly: true,
		});
		if (!targetPacket || request.id !== latestRequestId || disposed) {
			return;
		}

		const actualTimestampUs = targetPacket.microsecondTimestamp;
		if (emitDecodedFrame(request, actualTimestampUs)) {
			return;
		}

		const keyPacket = await resolveKeyPacket(request.timestampSeconds);
		if (!keyPacket || request.id !== latestRequestId || disposed) {
			return;
		}
		const canReuseIterator =
			sampleIterator !== null &&
			activeKeySequenceNumber === keyPacket.sequenceNumber &&
			lastDecodedTimestampUs !== null &&
			lastDecodedTimestampUs < actualTimestampUs;
		if (!canReuseIterator) {
			await seedAtKeyPacket(keyPacket);
		}

		const cacheWindowStartUs =
			actualTimestampUs - EXACT_PRE_TARGET_CACHE_WINDOW_US;
		let emitted = false;
		let samplesAfterTarget = 0;
		while (
			sampleIterator &&
			request.id === latestRequestId &&
			!disposed &&
			samplesAfterTarget < EXACT_PREFETCH_SAMPLE_COUNT
		) {
			const next = await sampleIterator.next();
			if (next.done) {
				await closeSampleIterator();
				break;
			}
			const timestampUs = next.value.microsecondTimestamp;
			const shouldCache =
				timestampUs >= cacheWindowStartUs || timestampUs === actualTimestampUs;
			cacheDecodedSample(next.value, shouldCache);
			if (timestampUs >= actualTimestampUs) {
				samplesAfterTarget += 1;
			}
			if (!emitted && timestampUs === actualTimestampUs) {
				emitted = emitDecodedFrame(request, actualTimestampUs);
			}
		}
	}

	async function consumeFrames() {
		if (disposed) {
			return;
		}

		const mediaInput = new Input({
			formats: ALL_FORMATS,
			source: new BlobSource(source, {
				handleUnhandledError: sourceFailure.handleUnhandledError,
			}),
		});
		input = mediaInput;
		try {
			const videoTrack = await mediaInput.getPrimaryVideoTrack();
			if (!videoTrack) {
				throw new Error("The active media asset has no video track to scrub.");
			}
			if (!(await videoTrack.canDecode())) {
				throw new Error(
					"This browser cannot decode the primary video track for scrubbing.",
				);
			}

			packetSink = new EncodedPacketSink(videoTrack);
			sampleSink = new VideoSampleSink(videoTrack, {
				optimizeForLatency: true,
			});

			while (!disposed) {
				const request = await requestSource.next();
				if (!request) {
					break;
				}
				if (request.phase === "cached") {
					// Retain the displayed image on a miss; decoding keyframes is
					// preparation for the exact target, never a presentation fallback.
					await showCachedExact(request);
				} else {
					await showExact(request);
				}
			}
		} finally {
			await closeSampleIterator();
			mediaInput.dispose();
			if (input === mediaInput) {
				input = null;
			}
		}
	}

	function warm() {
		if (!disposed) {
			running ??= sourceFailure.run(consumeFrames()).catch(reportUnavailable);
		}
	}

	function clearSettleTimer() {
		if (settleTimer !== null) {
			clearTimeout(settleTimer);
			settleTimer = null;
		}
	}

	return {
		dispose() {
			if (disposed) {
				return;
			}
			disposed = true;
			clearSettleTimer();
			requestSource.close();
			decodedFrames.clear();
			input?.dispose();
			input = null;
		},
		requestFrame(timestampUs, options) {
			if (disposed) {
				return latestRequestId;
			}
			latestRequestId =
				options?.requestId !== undefined
					? Math.max(latestRequestId + 1, options.requestId)
					: latestRequestId + 1;
			clearSettleTimer();
			const priority = options?.priority ?? "final";
			const request: PendingScrubFrameRequest = {
				id: latestRequestId,
				phase: priority === "interactive" ? "cached" : "exact",
				requestedAtMs: options?.requestedAtMs ?? browserNowMs(),
				timestampSeconds: Math.max(0, timestampUs / 1_000_000),
				timestampUs,
			};
			requestSource.request(request);
			if (priority === "interactive") {
				settleTimer = setTimeout(() => {
					settleTimer = null;
					if (request.id === latestRequestId && !disposed) {
						requestSource.request({ ...request, phase: "exact" });
					}
				}, EXACT_SETTLE_DELAY_MS);
			}
			warm();
			return latestRequestId;
		},
		warm,
	};
}

function resolveScrubFrameDimensions({
	displayHeight,
	displayWidth,
	maxOutputDimensionPx = DEFAULT_MAX_OUTPUT_DIMENSION_PX,
}: {
	displayHeight?: number;
	displayWidth?: number;
	maxOutputDimensionPx?: number;
}) {
	const width = usableDimension(displayWidth) ?? 16;
	const height = usableDimension(displayHeight) ?? 9;
	const maxDimension = Math.max(1, Math.round(maxOutputDimensionPx));
	const scale = Math.min(1, maxDimension / Math.max(width, height));

	return {
		height: Math.max(1, Math.round(height * scale)),
		width: Math.max(1, Math.round(width * scale)),
	};
}

class LatestScrubFrameRequestSource {
	private closed = false;
	private pending: PendingScrubFrameRequest | null = null;
	private wake: (() => void) | null = null;

	close() {
		this.closed = true;
		this.pending = null;
		this.wake?.();
		this.wake = null;
	}

	request(request: PendingScrubFrameRequest) {
		if (this.closed) {
			return;
		}
		this.pending = request;
		this.wake?.();
		this.wake = null;
	}

	async next(): Promise<PendingScrubFrameRequest | null> {
		while (!this.closed && !this.pending) {
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
		if (this.closed) {
			return null;
		}
		const request = this.pending;
		this.pending = null;
		return request;
	}
}

function usableDimension(value: number | undefined) {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: undefined;
}
