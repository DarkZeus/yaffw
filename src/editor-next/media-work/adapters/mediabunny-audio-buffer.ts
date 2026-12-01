import {
	type AudioSample,
	AudioSampleSink,
	EncodedPacketSink,
} from "mediabunny";
import {
	AudioPacketTimeline,
	DecodedAudioTimestampProjector,
	audioPacketDurationsMaySpanGaps,
} from "./audio-packet-timeline";

export type MediabunnyAudioFormat = {
	numberOfChannels: number;
	sampleRate: number;
};

export type DecodeMediabunnyAudioTrackRangeOptions = {
	endSeconds: number;
	format: MediabunnyAudioFormat;
	signal: AbortSignal;
	startSeconds: number;
	track: ConstructorParameters<typeof AudioSampleSink>[0];
};

export type MediabunnyAudioTrackRangeReader = {
	dispose: () => Promise<void>;
	readonly format: MediabunnyAudioFormat;
	readWindow: (
		windowStartFrame: number,
		windowFrameCount: number,
	) => Promise<AudioBuffer>;
	readonly totalFrames: number;
};

type PendingSample = {
	projectedStartFrame: number;
	sample: AudioSample;
};

export async function createMediabunnyAudioTrackRangeReader({
	endSeconds,
	format,
	signal,
	startSeconds,
	track,
}: DecodeMediabunnyAudioTrackRangeOptions): Promise<MediabunnyAudioTrackRangeReader> {
	throwIfAborted(signal);
	validateRange(startSeconds, endSeconds);
	validateFormat(format);

	const totalFrames = Math.ceil(
		(endSeconds - startSeconds) * format.sampleRate,
	);
	if (!Number.isSafeInteger(totalFrames) || totalFrames <= 0) {
		throw new Error(
			`Decoded audio range requires an invalid frame count: ${totalFrames}.`,
		);
	}

	const preRollSeconds = (await track.getPreRollDuration()) ?? 0;
	const {
		timeline: packetTimeline,
		silenceProven,
		silentTailStart,
	} = await readAudioPacketTimeline({
		endSeconds,
		selectionStartSeconds: startSeconds,
		sampleRate: format.sampleRate,
		signal,
		startSeconds: startSeconds - preRollSeconds,
		track,
	});
	throwIfAborted(signal);

	const decodeStartSeconds =
		silentTailStart ??
		packetTimeline.decodeStartFor(startSeconds, preRollSeconds);
	const timestampProjector = new DecodedAudioTimestampProjector(
		decodeStartSeconds,
	);
	const sink = new AudioSampleSink(track);
	const iterator = sink
		.samples(decodeStartSeconds, endSeconds)
		[Symbol.asyncIterator]();

	let pendingSample: PendingSample | null = null;
	let exhausted = false;
	let disposed = false;
	let totalCopiedFrames = 0;
	let decodedTailEndedBeforeSelection = false;

	function copySampleIntoWindow(
		sample: AudioSample,
		projectedStartFrame: number,
		windowBuffer: AudioBuffer,
		windowStartFrame: number,
	): number {
		const relativeStartFrame = projectedStartFrame - windowStartFrame;
		const sourceStartFrame = Math.max(0, -relativeStartFrame);
		const targetStartFrame = Math.max(0, relativeStartFrame);
		const frameCount = Math.max(
			0,
			Math.min(
				sample.numberOfFrames - sourceStartFrame,
				windowBuffer.length - targetStartFrame,
			),
		);
		if (frameCount === 0) {
			return 0;
		}

		for (let channel = 0; channel < format.numberOfChannels; channel += 1) {
			const destination = windowBuffer
				.getChannelData(channel)
				.subarray(targetStartFrame, targetStartFrame + frameCount);
			sample.copyTo(destination, {
				format: "f32-planar",
				frameCount,
				frameOffset: sourceStartFrame,
				planeIndex: channel,
			});
		}

		return frameCount;
	}

	async function dispose() {
		if (disposed) {
			return;
		}
		disposed = true;
		if (pendingSample) {
			pendingSample.sample.close();
			pendingSample = null;
		}
		exhausted = true;
		try {
			await iterator.return?.();
		} catch {
			// Best-effort iterator shutdown on disposal.
		}
	}

	async function readWindow(
		windowStartFrame: number,
		windowFrameCount: number,
	): Promise<AudioBuffer> {
		throwIfAborted(signal);
		if (
			!Number.isSafeInteger(windowStartFrame) ||
			windowStartFrame < 0 ||
			!Number.isSafeInteger(windowFrameCount) ||
			windowFrameCount <= 0
		) {
			throw new Error(
				`Expected a valid audio window, got start=${windowStartFrame}, frames=${windowFrameCount}.`,
			);
		}

		const windowBuffer = createBrowserAudioBuffer({
			length: windowFrameCount,
			numberOfChannels: format.numberOfChannels,
			sampleRate: format.sampleRate,
		});
		const windowEndFrame = windowStartFrame + windowFrameCount;
		const isFinalWindow = windowEndFrame >= totalFrames;

		if (pendingSample) {
			const { sample, projectedStartFrame } = pendingSample;
			const sampleEndFrame = projectedStartFrame + sample.numberOfFrames;
			try {
				throwIfAborted(signal);
				totalCopiedFrames += copySampleIntoWindow(
					sample,
					projectedStartFrame,
					windowBuffer,
					windowStartFrame,
				);
				throwIfAborted(signal);
			} catch (error) {
				sample.close();
				pendingSample = null;
				throw error;
			}

			if (sampleEndFrame > windowEndFrame && !isFinalWindow) {
				return windowBuffer;
			}

			sample.close();
			pendingSample = null;
			if (sampleEndFrame >= windowEndFrame && !isFinalWindow) {
				return windowBuffer;
			}
		}

		while (!exhausted) {
			throwIfAborted(signal);
			const next = await iterator.next();
			if (next.done) {
				exhausted = true;
				break;
			}

			const sample = next.value;
			let retainedForNextWindow = false;
			try {
				throwIfAborted(signal);
				if (
					sample.sampleRate !== format.sampleRate ||
					sample.numberOfChannels !== format.numberOfChannels
				) {
					throw new Error(
						`Decoded audio format changed from ${format.sampleRate}Hz/${format.numberOfChannels} channels to ${sample.sampleRate}Hz/${sample.numberOfChannels} channels.`,
					);
				}

				const projectedTimestamp = timestampProjector.project(
					sample.timestamp,
					sample.numberOfFrames / sample.sampleRate,
					packetTimeline,
				);
				if (
					silentTailStart !== null &&
					sample.numberOfFrames > 0 &&
					projectedTimestamp + sample.numberOfFrames / sample.sampleRate >
						silentTailStart &&
					projectedTimestamp + sample.numberOfFrames / sample.sampleRate <=
						startSeconds
				) {
					decodedTailEndedBeforeSelection = true;
				}

				const projectedStartFrame = Math.round(
					(projectedTimestamp - startSeconds) * format.sampleRate,
				);
				const sampleEndFrame = projectedStartFrame + sample.numberOfFrames;

				if (sampleEndFrame <= windowStartFrame) {
					continue;
				}

				const copied = copySampleIntoWindow(
					sample,
					projectedStartFrame,
					windowBuffer,
					windowStartFrame,
				);
				totalCopiedFrames += copied;
				throwIfAborted(signal);

				if (sampleEndFrame > windowEndFrame && !isFinalWindow) {
					pendingSample = { projectedStartFrame, sample };
					retainedForNextWindow = true;
					break;
				}

				if (sampleEndFrame >= windowEndFrame && !isFinalWindow) {
					break;
				}
			} finally {
				if (!retainedForNextWindow) {
					sample.close();
				}
			}
		}

		throwIfAborted(signal);
		if (
			isFinalWindow &&
			totalCopiedFrames === 0 &&
			!silenceProven &&
			!decodedTailEndedBeforeSelection
		) {
			throw new Error("The audio track decoded no presentable samples.");
		}

		return windowBuffer;
	}

	return {
		dispose,
		format,
		readWindow,
		totalFrames,
	};
}

export async function decodeMediabunnyAudioTrackRange(
	options: DecodeMediabunnyAudioTrackRangeOptions,
): Promise<AudioBuffer> {
	const reader = await createMediabunnyAudioTrackRangeReader(options);
	try {
		return await reader.readWindow(0, reader.totalFrames);
	} finally {
		await reader.dispose();
	}
}

export async function readAudioPacketTimeline({
	endSeconds,
	selectionStartSeconds,
	sampleRate,
	signal,
	startSeconds,
	track,
}: {
	endSeconds: number;
	selectionStartSeconds: number;
	sampleRate: number;
	signal: AbortSignal;
	startSeconds: number;
	track: ConstructorParameters<typeof EncodedPacketSink>[0];
}): Promise<{
	timeline: AudioPacketTimeline;
	silenceProven: boolean;
	silentTailStart: number | null;
}> {
	const [codec, timeResolution] = await Promise.all([
		track.getCodec(),
		typeof track.getTimeResolution === "function"
			? track.getTimeResolution()
			: undefined,
	]);
	const timeline = new AudioPacketTimeline({
		packetDurationsMaySpanGaps: audioPacketDurationsMaySpanGaps(codec),
		sampleRate,
		timeResolution,
	});
	const sink = new EncodedPacketSink(track);
	let sawPacket = false;
	let uncertainTiming = false;
	let overlapsSelection = false;
	let unknownEnd = false;
	let previousTimestamp = Number.NEGATIVE_INFINITY;
	let predecessorTimestamp: number | null = null;
	let packetStartsInSelection = false;
	let precedingUnknownPacket: { timestamp: number } | null = null;
	let precedingKnownRange: { startSeconds: number; endSeconds: number } | null =
		null;

	for await (const packet of sink.packets(undefined, undefined, {
		metadataOnly: true,
	})) {
		throwIfAborted(signal);
		if (
			!Number.isFinite(packet.timestamp) ||
			!Number.isFinite(packet.duration) ||
			packet.duration < 0
		) {
			uncertainTiming = true;
			continue;
		}
		sawPacket = true;
		if (packet.timestamp < previousTimestamp) uncertainTiming = true;
		previousTimestamp = packet.timestamp;
		if (packet.timestamp < selectionStartSeconds)
			predecessorTimestamp = packet.timestamp;
		else if (packet.timestamp < endSeconds) packetStartsInSelection = true;
		// Unknown duration may extend up to the next packet. At EOF it has no
		// proven endpoint. Do not use typical compressed-frame durations to prove
		// silence: those are a projection heuristic, not an absence guarantee.
		if (unknownEnd && packet.timestamp > selectionStartSeconds) {
			overlapsSelection = true;
		}
		unknownEnd = packet.duration === 0 && packet.timestamp < endSeconds;
		if (
			packet.timestamp < endSeconds &&
			packet.timestamp + packet.duration > selectionStartSeconds
		) {
			overlapsSelection = true;
		}
		// A zero duration means unknown, so it can overlap the requested start.
		// Keep only the immediate predecessor until its next timestamp is known.
		if (precedingUnknownPacket) {
			if (packet.timestamp > startSeconds) {
				if (precedingKnownRange) timeline.add(precedingKnownRange);
				timeline.add({
					startSeconds: precedingUnknownPacket.timestamp,
					endSeconds: precedingUnknownPacket.timestamp,
				});
			}
			precedingUnknownPacket = null;
		}
		if (packet.duration === 0 && packet.timestamp <= startSeconds) {
			precedingUnknownPacket = packet;
			continue;
		}
		if (packet.timestamp + packet.duration <= startSeconds) {
			precedingKnownRange = {
				startSeconds: packet.timestamp,
				endSeconds: packet.timestamp + packet.duration,
			};
			continue;
		}

		timeline.add({
			endSeconds: packet.timestamp + packet.duration,
			startSeconds: packet.timestamp,
		});
		// One packet past the range bounds a trailing gap.
		if (packet.timestamp >= endSeconds) {
			break;
		}
	}
	if (precedingUnknownPacket) {
		if (precedingKnownRange) timeline.add(precedingKnownRange);
		timeline.add({
			startSeconds: precedingUnknownPacket.timestamp,
			endSeconds: precedingUnknownPacket.timestamp,
		});
	}

	timeline.sort();
	return {
		timeline,
		silenceProven:
			sawPacket && !uncertainTiming && !overlapsSelection && !unknownEnd,
		// Resolve an unknown or gap-spanning predecessor by decoding its actual
		// tail. Packet duration heuristics alone cannot establish that it ended.
		silentTailStart:
			sawPacket &&
			!uncertainTiming &&
			!packetStartsInSelection &&
			(overlapsSelection || unknownEnd)
				? predecessorTimestamp
				: null,
	};
}

export function createBrowserAudioBuffer({
	length,
	numberOfChannels,
	sampleRate,
}: {
	length: number;
	numberOfChannels: number;
	sampleRate: number;
}): AudioBuffer {
	if (typeof AudioBuffer !== "undefined") {
		return new AudioBuffer({ length, numberOfChannels, sampleRate });
	}

	return new OfflineAudioContext(
		numberOfChannels,
		length,
		sampleRate,
	).createBuffer(numberOfChannels, length, sampleRate);
}

function validateRange(startSeconds: number, endSeconds: number) {
	if (
		!Number.isFinite(startSeconds) ||
		!Number.isFinite(endSeconds) ||
		startSeconds < 0 ||
		endSeconds <= startSeconds
	) {
		throw new Error(
			`Expected a positive decoded audio range, got [${startSeconds}, ${endSeconds}).`,
		);
	}
}

function validateFormat(format: MediabunnyAudioFormat) {
	if (
		!Number.isSafeInteger(format.numberOfChannels) ||
		format.numberOfChannels <= 0 ||
		!Number.isSafeInteger(format.sampleRate) ||
		format.sampleRate <= 0
	) {
		throw new Error(
			`Expected a valid decoded audio format, got ${format.sampleRate}Hz/${format.numberOfChannels} channels.`,
		);
	}
}

function throwIfAborted(signal: AbortSignal) {
	if (signal.aborted) {
		throw new DOMException(
			"Decoded audio preparation was cancelled.",
			"AbortError",
		);
	}
}
