import {
	ALL_FORMATS,
	type AudioSample,
	AudioSampleSink,
	BlobSource,
	EncodedPacketSink,
	Input,
	type InputAudioTrack,
} from "mediabunny";
import { errorMessage } from "@/lib/error-message";
import {
	AudioPacketTimeline,
	DecodedAudioTimestampProjector,
	audioPacketDurationsMaySpanGaps,
} from "../../media-work/adapters/audio-packet-timeline";
import { createMediaSourceFailureBoundary } from "../../media-work/scopes/media-source-failure-boundary";
import type {
	WaveformLaneRequest,
	WaveformLaneResult,
} from "../types/selection-waveform-lanes.types";

export const WAVEFORM_SAMPLE_COUNT = 8192;

type MutableWaveformBuckets = Float32Array | number[];
type WaveformLaneLoadRequest = Omit<WaveformLaneRequest, "track">;

export async function loadDecodedWaveformLane({
	assetDurationUs,
	signal,
	source,
	trackIndex,
}: WaveformLaneLoadRequest): Promise<WaveformLaneResult> {
	throwIfAborted(signal);

	const sourceFailure = createMediaSourceFailureBoundary();
	const input = new Input({
		formats: ALL_FORMATS,
		source: new BlobSource(source, {
			handleUnhandledError: sourceFailure.handleUnhandledError,
		}),
	});
	let disposed = false;
	function disposeInput() {
		if (disposed) return;
		disposed = true;
		input.dispose();
	}
	signal?.addEventListener("abort", disposeInput, { once: true });

	try {
		return await sourceFailure.run(
			(async () => {
				const tracks = await prepareWaveformTracks(input);
				return decodeWaveformLaneFromTracks({
					assetDurationUs,
					signal,
					trackIndex,
					tracks,
				});
			})(),
		);
	} catch (error) {
		if (signal?.aborted || isWaveformAbortError(error)) {
			throw createWaveformAbortError();
		}

		return {
			reason: errorMessage(error),
			status: "unavailable",
		};
	} finally {
		signal?.removeEventListener("abort", disposeInput);
		disposeInput();
	}
}

export function prepareWaveformTracks(
	input: Input,
): Promise<InputAudioTrack[]> {
	return input.getAudioTracks();
}

export async function decodeWaveformLaneFromTracks({
	assetDurationUs,
	signal,
	trackIndex,
	tracks,
}: Pick<
	WaveformLaneLoadRequest,
	"assetDurationUs" | "signal" | "trackIndex"
> & {
	tracks: InputAudioTrack[];
}): Promise<WaveformLaneResult> {
	throwIfAborted(signal);

	const track = tracks[trackIndex];

	if (!track) {
		return {
			reason: "The analyzed audio track is no longer available.",
			status: "unavailable",
		};
	}

	if (!(await track.canDecode())) {
		return {
			reason: "This browser cannot decode the audio track for waveform use.",
			status: "unavailable",
		};
	}
	throwIfAborted(signal);

	const assetDurationSeconds = assetDurationUs / 1_000_000;
	const trackEndTimestamp = await track.computeDuration();
	throwIfAborted(signal);

	if (
		!Number.isFinite(assetDurationSeconds) ||
		assetDurationSeconds <= 0 ||
		!Number.isFinite(trackEndTimestamp) ||
		trackEndTimestamp <= 0
	) {
		return {
			reason: "The audio track duration could not be measured.",
			status: "unavailable",
		};
	}

	// PCM decoders preserve input timestamps and derive duration from frame
	// bytes. Unknown metadata duration must never turn those frames into gaps.
	const [codec, trackSampleRate, timeResolution] = await Promise.all([
		track.getCodec(),
		track.getSampleRate(),
		typeof track.getTimeResolution === "function"
			? track.getTimeResolution()
			: undefined,
	]);
	const needsTimestampProjection = audioPacketDurationsMaySpanGaps(codec);
	const packetTimeline = new AudioPacketTimeline({
		packetDurationsMaySpanGaps: needsTimestampProjection,
		sampleRate: trackSampleRate,
		timeResolution,
	});
	const timestampProjector = new DecodedAudioTimestampProjector(0);
	const packetIterator = needsTimestampProjection
		? new EncodedPacketSink(track)
				.packets(undefined, undefined, { metadataOnly: true })
				[Symbol.asyncIterator]()
		: null;
	let packetLookaheadSeconds = Number.NEGATIVE_INFINITY;
	let packetsEnded = false;
	let projectedThroughSeconds = 0;
	const sink = new AudioSampleSink(track);
	const buckets = new Float32Array(WAVEFORM_SAMPLE_COUNT);
	const scratch: WaveformSampleScratch = {
		channelData: new Float32Array(0),
		frameAmplitudes: new Float32Array(0),
	};
	let framesRead = 0;
	let sampleRate = 0;
	const iterator = sink
		.samples(0, Math.min(assetDurationSeconds, trackEndTimestamp))
		[Symbol.asyncIterator]();

	try {
		while (true) {
			throwIfAborted(signal);

			const { done, value } = await iterator.next();
			if (done) {
				break;
			}

			const sample = value;
			try {
				throwIfAborted(signal);
				const durationSeconds = sample.numberOfFrames / sample.sampleRate;
				// Read metadata only through this sample's media-time horizon plus
				// one packet. That lookahead exposes a gap after the preceding packet;
				// prune consumed ranges so long recordings never retain a full index.
				const horizon =
					Math.max(projectedThroughSeconds, sample.timestamp) + durationSeconds;
				while (
					packetIterator &&
					!packetsEnded &&
					packetLookaheadSeconds <= horizon
				) {
					throwIfAborted(signal);
					const packetResult = await packetIterator.next();
					throwIfAborted(signal);
					if (packetResult.done) {
						packetsEnded = true;
						break;
					}
					const packet = packetResult.value;
					if (
						!Number.isFinite(packet.timestamp) ||
						!Number.isFinite(packet.duration) ||
						packet.duration < 0
					)
						continue;
					packetLookaheadSeconds = packet.timestamp;
					packetTimeline.add({
						startSeconds: packet.timestamp,
						endSeconds: packet.timestamp + packet.duration,
					});
				}
				const timestampSeconds = needsTimestampProjection
					? timestampProjector.project(
							sample.timestamp,
							durationSeconds,
							packetTimeline,
						)
					: sample.timestamp;
				projectedThroughSeconds = timestampSeconds + durationSeconds;
				sampleRate = sample.sampleRate;
				addAudioSampleToBuckets({
					buckets,
					mediaDurationSeconds: assetDurationSeconds,
					sample,
					scratch,
					timestampSeconds,
				});
				packetTimeline.prune(timestampSeconds);
				framesRead += sample.numberOfFrames;
			} finally {
				sample.close();
			}
		}
	} finally {
		try {
			await iterator.return?.();
		} finally {
			await packetIterator?.return?.();
		}
	}

	throwIfAborted(signal);
	if (framesRead === 0 || sampleRate === 0) {
		return {
			reason: "No audio samples were decoded for this track.",
			status: "unavailable",
		};
	}

	return {
		samples: normalizeBuckets(buckets),
		status: "ready",
	};
}

type WaveformSampleScratch = {
	channelData: Float32Array;
	frameAmplitudes: Float32Array;
};

export function addAudioSampleToBuckets({
	buckets,
	mediaDurationSeconds,
	sample,
	scratch,
	timestampSeconds = sample.timestamp,
}: {
	buckets: MutableWaveformBuckets;
	mediaDurationSeconds: number;
	scratch?: WaveformSampleScratch;
	timestampSeconds?: number;
	sample: Pick<
		AudioSample,
		| "copyTo"
		| "numberOfChannels"
		| "numberOfFrames"
		| "sampleRate"
		| "timestamp"
	>;
}) {
	const frameCount = sample.numberOfFrames;
	const channelCount = sample.numberOfChannels;
	if (frameCount <= 0 || channelCount <= 0 || buckets.length === 0) {
		return;
	}

	let frameAmplitudes: Float32Array;
	let channelData: Float32Array;
	if (scratch) {
		if (scratch.frameAmplitudes.length < frameCount) {
			scratch.frameAmplitudes = new Float32Array(frameCount);
			scratch.channelData = new Float32Array(frameCount);
		}
		frameAmplitudes = scratch.frameAmplitudes.subarray(0, frameCount);
		channelData = scratch.channelData.subarray(0, frameCount);
	} else {
		frameAmplitudes = new Float32Array(frameCount);
		channelData = new Float32Array(frameCount);
	}

	for (let channelIndex = 0; channelIndex < channelCount; channelIndex += 1) {
		sample.copyTo(channelData, {
			format: "f32-planar",
			planeIndex: channelIndex,
		});

		if (channelIndex === 0) {
			for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
				frameAmplitudes[frameIndex] = Math.abs(channelData[frameIndex] ?? 0);
			}
		} else {
			for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
				frameAmplitudes[frameIndex] += Math.abs(channelData[frameIndex] ?? 0);
			}
		}
	}

	const invSampleRate = 1 / sample.sampleRate;
	const invSecondsPerBucket = buckets.length / mediaDurationSeconds;
	const invChannels = 1 / channelCount;
	const lastBucketIndex = buckets.length - 1;

	for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
		const sampleTimestampSeconds =
			timestampSeconds + frameIndex * invSampleRate;

		if (
			sampleTimestampSeconds < 0 ||
			sampleTimestampSeconds >= mediaDurationSeconds
		) {
			continue;
		}

		const bucketIndex = Math.min(
			lastBucketIndex,
			Math.floor(sampleTimestampSeconds * invSecondsPerBucket),
		);
		const amplitude = frameAmplitudes[frameIndex] * invChannels;
		if (amplitude > (buckets[bucketIndex] ?? 0)) {
			buckets[bucketIndex] = amplitude;
		}
	}
}

export function createWaveformAbortError() {
	if (typeof DOMException !== "undefined") {
		return new DOMException("Waveform generation was cancelled.", "AbortError");
	}

	const error = new Error("Waveform generation was cancelled.");
	error.name = "AbortError";
	return error;
}

export function isWaveformAbortError(error: unknown) {
	return error instanceof Error && error.name === "AbortError";
}

function normalizeBuckets(buckets: Float32Array): Float32Array {
	let maximumAmplitude = 0.01;

	for (const bucket of buckets) {
		maximumAmplitude = Math.max(maximumAmplitude, bucket);
	}

	for (let index = 0; index < buckets.length; index += 1) {
		buckets[index] = (buckets[index] ?? 0) / maximumAmplitude;
	}

	return buckets;
}

function throwIfAborted(signal: AbortSignal | undefined) {
	if (signal?.aborted) {
		throw createWaveformAbortError();
	}
}
