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
import {
	type CachedScrubFrameMatch,
	createScrubFrameCache,
} from "./scrub-frame-cache";
import type { ScrubFrameRotation } from "./scrub-gpu-renderer";

const DEFAULT_MAX_OUTPUT_DIMENSION_PX = 1280;
const DEFAULT_CACHE_BYTE_BUDGET = 96 * 1024 * 1024;
const EXACT_PRE_TARGET_CACHE_WINDOW_US = 1_500_000;
const MAX_PRE_TARGET_CACHED_FRAMES = 45;
const EXACT_PREFETCH_SAMPLE_COUNT = 8;

export type ScrubFrame = {
	actualDurationUs?: MediaTimeUs;
	actualTimestampUs: MediaTimeUs;
	canvas: ScrubFrameImage | VideoFrame;
	flip?: boolean;
	height?: number;
	/** True when the receiver exclusively owns a transferred ImageBitmap or VideoFrame and must close it. */
	owned?: boolean;
	requestId: number;
	requestedAtMs: number;
	rotation?: ScrubFrameRotation;
	timestampUs: MediaTimeUs;
	width?: number;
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
	setMaxOutputDimensionPx?: (maxOutputDimensionPx: number) => void;
	warm: () => void;
};

export type ScrubFrameProviderRequest = {
	cacheByteBudget?: number;
	displayHeight?: number;
	displayWidth?: number;
	maxOutputDimensionPx?: number;
	onFrame: (frame: ScrubFrame) => void;
	onUnavailable?: (reason: string) => void;
	source: Blob;
};

type PendingScrubFrameRequest = {
	id: number;
	requestedAtMs: number;
	timestampSeconds: number;
	timestampUs: MediaTimeUs;
};

export function createMediabunnyScrubFrameCore({
	cacheByteBudget = DEFAULT_CACHE_BYTE_BUDGET,
	displayHeight,
	displayWidth,
	maxOutputDimensionPx = DEFAULT_MAX_OUTPUT_DIMENSION_PX,
	onFrame,
	onUnavailable,
	source,
}: ScrubFrameProviderRequest): ScrubFrameProvider {
	const requestSource = new LatestScrubFrameRequestSource();
	const sourceFailure = createMediaSourceFailureBoundary();
	const decodedFrames = createScrubFrameCache({
		byteBudget: cacheByteBudget,
	});
	let dimensions = resolveScrubFrameDimensions({
		displayHeight,
		displayWidth,
		maxOutputDimensionPx,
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
				normalizeDurationUs(sample.microsecondDuration),
			);
		} finally {
			sample.close();
		}
	}

	function emitCachedMatch(
		request: PendingScrubFrameRequest,
		match: CachedScrubFrameMatch,
		fallbackDurationUs?: MediaTimeUs,
	) {
		if (request.id !== latestRequestId || disposed) {
			return false;
		}
		const durationUs =
			match.durationUs > 0
				? match.durationUs
				: normalizeDurationUs(fallbackDurationUs);
		onFrame({
			...(durationUs > 0 ? { actualDurationUs: durationUs } : {}),
			actualTimestampUs: match.actualTimestampUs,
			canvas: match.image,
			requestId: request.id,
			requestedAtMs: request.requestedAtMs,
			timestampUs: request.timestampUs,
		});
		return true;
	}

	function emitDirectVideoFrame(
		request: PendingScrubFrameRequest,
		sample: VideoSample,
		fallbackDurationUs?: MediaTimeUs,
	) {
		if (
			request.id !== latestRequestId ||
			disposed ||
			typeof VideoFrame === "undefined" ||
			typeof sample.toVideoFrame !== "function"
		) {
			return false;
		}
		let videoFrame: VideoFrame;
		try {
			videoFrame = sample.toVideoFrame();
		} catch {
			return false;
		}
		const durationUs =
			normalizeDurationUs(sample.microsecondDuration) ||
			normalizeDurationUs(fallbackDurationUs);
		const rotation = normalizeRotation(sample.rotation);
		const flip = Boolean(sample.flip);
		try {
			onFrame({
				...(durationUs > 0 ? { actualDurationUs: durationUs } : {}),
				actualTimestampUs: sample.microsecondTimestamp,
				canvas: videoFrame,
				flip,
				height: dimensions.height,
				owned: true,
				requestId: request.id,
				requestedAtMs: request.requestedAtMs,
				rotation,
				timestampUs: request.timestampUs,
				width: dimensions.width,
			});
			return true;
		} catch (error) {
			videoFrame.close();
			throw error;
		}
	}

	function emitDecodedFrame(
		request: PendingScrubFrameRequest,
		actualTimestampUs: MediaTimeUs,
		fallbackDurationUs?: MediaTimeUs,
	) {
		if (request.id !== latestRequestId || disposed) {
			return false;
		}

		const match = decodedFrames.getEntry(actualTimestampUs);
		if (!match) {
			return false;
		}

		return emitCachedMatch(request, match, fallbackDurationUs);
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

	async function showExact(request: PendingScrubFrameRequest) {
		if (!packetSink || request.id !== latestRequestId || disposed) {
			return;
		}
		const cachedContaining = decodedFrames.getContaining(request.timestampUs);
		if (cachedContaining && emitCachedMatch(request, cachedContaining)) {
			return;
		}

		const targetPacket = await packetSink.getPacket(request.timestampSeconds, {
			metadataOnly: true,
		});
		if (!targetPacket || request.id !== latestRequestId || disposed) {
			return;
		}

		const actualTimestampUs = targetPacket.microsecondTimestamp;
		const targetDurationUs = normalizeDurationUs(
			targetPacket.microsecondDuration,
		);
		if (emitDecodedFrame(request, actualTimestampUs, targetDurationUs)) {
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

		const frameByteSize = Math.max(1, dimensions.width * dimensions.height * 4);
		const maxCacheableFrames = Math.floor(cacheByteBudget / frameByteSize);
		const maxPreTargetFrames = Math.max(
			4,
			Math.min(
				MAX_PRE_TARGET_CACHED_FRAMES,
				maxCacheableFrames - EXACT_PREFETCH_SAMPLE_COUNT - 2,
			),
		);
		const keyTimestampUs = keyPacket.microsecondTimestamp;
		let inferredFrameDurationUs = targetDurationUs;
		let previousSampleTimestampUs: MediaTimeUs | null = lastDecodedTimestampUs;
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
			const sampleDurationUs = normalizeDurationUs(
				next.value.microsecondDuration,
			);
			if (sampleDurationUs > 0) {
				inferredFrameDurationUs = sampleDurationUs;
			} else if (
				inferredFrameDurationUs === 0 &&
				previousSampleTimestampUs !== null &&
				timestampUs > previousSampleTimestampUs
			) {
				inferredFrameDurationUs = timestampUs - previousSampleTimestampUs;
			}
			previousSampleTimestampUs = timestampUs;

			const preTargetWindowUs =
				inferredFrameDurationUs > 0
					? Math.min(
							EXACT_PRE_TARGET_CACHE_WINDOW_US,
							inferredFrameDurationUs * maxPreTargetFrames,
						)
					: EXACT_PRE_TARGET_CACHE_WINDOW_US;
			const cacheWindowStartUs = actualTimestampUs - preTargetWindowUs;
			const isTarget = !emitted && timestampUs === actualTimestampUs;
			let emittedDirectly = false;
			if (isTarget) {
				emittedDirectly = emitDirectVideoFrame(
					request,
					next.value,
					targetDurationUs || inferredFrameDurationUs,
				);
				if (emittedDirectly) {
					emitted = true;
				}
			}
			const shouldCache =
				!emittedDirectly &&
				(timestampUs >= cacheWindowStartUs ||
					timestampUs === actualTimestampUs ||
					timestampUs === keyTimestampUs);
			cacheDecodedSample(next.value, shouldCache);
			if (timestampUs >= actualTimestampUs) {
				samplesAfterTarget += 1;
			}
			if (!emitted && timestampUs === actualTimestampUs) {
				emitted = emitDecodedFrame(
					request,
					actualTimestampUs,
					targetDurationUs || inferredFrameDurationUs,
				);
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
				await showExact(request);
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

	return {
		dispose() {
			if (disposed) {
				return;
			}
			disposed = true;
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
			const request: PendingScrubFrameRequest = {
				id: latestRequestId,
				requestedAtMs: options?.requestedAtMs ?? browserNowMs(),
				timestampSeconds: Math.max(0, timestampUs / 1_000_000),
				timestampUs,
			};
			requestSource.request(request);
			warm();
			return latestRequestId;
		},
		setMaxOutputDimensionPx(nextMaxOutputDimensionPx) {
			if (disposed) {
				return;
			}
			const nextDimensions = resolveScrubFrameDimensions({
				displayHeight,
				displayWidth,
				maxOutputDimensionPx: nextMaxOutputDimensionPx,
			});
			if (
				nextDimensions.width === dimensions.width &&
				nextDimensions.height === dimensions.height
			) {
				return;
			}
			dimensions = nextDimensions;
			decodedFrames.clear();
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

function normalizeDurationUs(value: number | undefined): MediaTimeUs {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.round(value)
		: 0;
}

function normalizeRotation(value: unknown): ScrubFrameRotation {
	return value === 90 || value === 180 || value === 270 ? value : 0;
}
