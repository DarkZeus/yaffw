import {
	ALL_FORMATS,
	type AudioCodec,
	AudioSampleSink,
	BlobSource,
	EncodedPacketSink,
	Input,
	type InputAudioTrack,
	type Quality,
	canEncodeAudio,
} from "mediabunny";
import { DEFAULT_AUDIO_MIX_FINAL_PEAK_GUARD_DB } from "@/editor-core/audio-mix";
import {
	type AudioMixPlanTrack,
	audioMixPlanTrackIsIncluded,
	audioMixPlanTrackOutputChannelCount,
	createAudioMixPlan,
} from "@/editor-core/audio-mix-plan";
import type {
	AudioMix,
	AudioTrackChannelMode,
	ResolvedOutputPlan,
	Selection,
} from "@/editor-core/model";
import {
	ensureAudioCodecRegistered,
	isNonTimestampedAudioContainer,
} from "../../export/adapters/mediabunny-audio-encoders";
import {
	type MediabunnyAudioFormat,
	type MediabunnyAudioTrackRangeReader,
	createBrowserAudioBuffer,
	createMediabunnyAudioTrackRangeReader,
} from "../../media-work/adapters/mediabunny-audio-buffer";
import { withDisposableMediaWorkScope } from "../../media-work/scopes/disposable-media-work-scope";
import {
	type ResolvedChannelTransform,
	createChannelActivityAccumulator,
	resolveOneSidedChannelCompensationGain,
} from "./audio-channel-analysis";

const DEFAULT_MIX_WINDOW_SECONDS = 4;
const FALLBACK_AUDIO_SAMPLE_RATE = 48_000;
const PEAK_LIMITER_RELEASE_SECONDS = 0.05;
const NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS = 0.005;
const MAX_NON_TIMESTAMPED_COPY_PACKETS = 20_000;
const OPUS_SUPPORTED_SAMPLE_RATES = new Set([
	8_000, 12_000, 16_000, 24_000, 48_000,
]);

export type BrowserAudioMixRequest = {
	audioCodec?: AudioCodec;
	audioMix: AudioMix;
	audioQuality?: Quality;
	selection: Selection;
	signal: AbortSignal;
	source: Blob;
};

export type OpenBrowserAudioMixStreamOptions = {
	audioCodec?: AudioCodec;
	audioMix: AudioMix;
	audioQuality?: Quality;
	input: Input;
	selection: Selection;
	signal: AbortSignal;
	windowSeconds?: number;
};

export type BrowserAudioMixWindow = {
	audioBuffer: AudioBuffer;
	endOutputSeconds: number;
	startOutputSeconds: number;
};

export type BrowserAudioMixStream = {
	dispose: () => Promise<void>;
	readonly durationSeconds: number;
	readonly outputChannels: number;
	readNextWindow: () => Promise<BrowserAudioMixWindow | null>;
	readonly sampleRate: number;
	readonly windowCount: number;
};

type SelectedTrack = {
	planTrack: AudioMixPlanTrack;
	track: InputAudioTrack;
};

type PreparedMixTrack = {
	compensationGain: number;
	format: MediabunnyAudioFormat;
	planTrack: AudioMixPlanTrack;
	reader: MediabunnyAudioTrackRangeReader;
	resolvedChannelMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">;
	track: InputAudioTrack;
};

export async function renderBrowserAudioMix({
	audioCodec,
	audioMix,
	audioQuality,
	selection,
	signal,
	source,
}: BrowserAudioMixRequest): Promise<AudioBuffer | null> {
	return withDisposableMediaWorkScope(async (scope) => {
		throwIfAborted(signal);
		const input = scope.registerDisposable(
			new Input({
				formats: ALL_FORMATS,
				source: new BlobSource(source, {
					handleUnhandledError: scope.handleUnhandledSourceError,
				}),
			}),
		);
		const durationSeconds = Math.max(
			0,
			(selection.endUs - selection.startUs) / 1_000_000,
		);
		const stream = await openBrowserAudioMixStream({
			audioCodec,
			audioMix,
			audioQuality,
			input,
			selection,
			signal,
			windowSeconds: Math.max(DEFAULT_MIX_WINDOW_SECONDS, durationSeconds),
		});
		if (!stream) {
			return null;
		}
		scope.registerCleanup(() => stream.dispose());
		const window = await stream.readNextWindow();
		return window?.audioBuffer ?? null;
	});
}

export async function canStreamCopySingleAudioTrack({
	audioMix,
	input,
	resolvedOutput,
	selection,
	signal,
}: {
	audioMix: AudioMix;
	input: Input;
	resolvedOutput: ResolvedOutputPlan;
	selection: Selection;
	signal: AbortSignal;
}): Promise<InputAudioTrack | null> {
	throwIfAborted(signal);
	if (
		!resolvedOutput.audioCodec ||
		resolvedOutput.audioQuality.kind !== "preserve-source"
	) {
		return null;
	}

	const inputTracks = await input.getAudioTracks();
	const { mixPlan, selectedTracks } = selectIncludedAudioTracks(
		inputTracks,
		audioMix,
	);
	if (selectedTracks.length !== 1) {
		return null;
	}

	const { planTrack, track } = selectedTracks[0];
	if (planTrack.volumePercent !== 100 || planTrack.channelMode !== "preserve") {
		return null;
	}

	const [sourceCodec, numberOfChannels] = await Promise.all([
		track.getCodec(),
		track.getNumberOfChannels(),
	]);
	throwIfAborted(signal);

	if (
		sourceCodec !== resolvedOutput.audioCodec ||
		numberOfChannels !== mixPlan.outputChannels
	) {
		return null;
	}

	const startSeconds = selection.startUs / 1_000_000;
	const endSeconds = selection.endUs / 1_000_000;
	if (isNonTimestampedAudioContainer(resolvedOutput.container.id)) {
		const isContinuous = await trackHasContinuousPacketsForNonTimestampedCopy({
			endSeconds,
			signal,
			startSeconds,
			track,
		});
		return isContinuous ? track : null;
	}

	const hasAudioPackets = await trackHasEncodedPacketsInSelection({
		endSeconds,
		signal,
		startSeconds,
		track,
	});
	return hasAudioPackets ? track : null;
}

export async function openBrowserAudioMixStream({
	audioCodec,
	audioMix,
	audioQuality,
	input,
	selection,
	signal,
	windowSeconds = DEFAULT_MIX_WINDOW_SECONDS,
}: OpenBrowserAudioMixStreamOptions): Promise<BrowserAudioMixStream | null> {
	throwIfAborted(signal);
	const inputTracks = await input.getAudioTracks();
	const { mixPlan, selectedTracks } = selectIncludedAudioTracks(
		inputTracks,
		audioMix,
	);
	if (selectedTracks.length === 0) {
		return null;
	}

	const startSeconds = selection.startUs / 1_000_000;
	const endSeconds = selection.endUs / 1_000_000;
	const durationSeconds = Math.max(0, endSeconds - startSeconds);
	throwIfAborted(signal);

	const preparedTracks: PreparedMixTrack[] = [];
	try {
		const prepared = await Promise.all(
			selectedTracks.map(async ({ planTrack, track }) => {
				throwIfAborted(signal);
				const [numberOfChannels, sampleRate] = await Promise.all([
					track.getNumberOfChannels(),
					track.getSampleRate(),
				]);
				const format: MediabunnyAudioFormat = { numberOfChannels, sampleRate };
				const channelTransform = await resolveTrackChannelTransform({
					channelMode: planTrack.channelMode,
					endSeconds,
					format,
					signal,
					startSeconds,
					track,
				});
				const reader = await createMediabunnyAudioTrackRangeReader({
					endSeconds,
					format,
					signal,
					startSeconds,
					track,
				});
				const outputChannelCount = outputChannelCountForMode(
					numberOfChannels,
					channelTransform.resolvedMode,
				);
				return {
					compensationGain: resolveOneSidedChannelCompensationGain({
						channelTransform,
						inputChannelCount: numberOfChannels,
						outputChannelCount,
					}),
					format,
					planTrack,
					reader,
					resolvedChannelMode: channelTransform.resolvedMode,
					track,
				} satisfies PreparedMixTrack;
			}),
		);
		preparedTracks.push(...prepared);
	} catch (error) {
		await Promise.allSettled(
			preparedTracks.map((prepared) => prepared.reader.dispose()),
		);
		throw error;
	}

	throwIfAborted(signal);
	const outputChannels = mixPlan.outputChannels;
	const targetSampleRate = await resolveExportAudioSampleRate({
		audioCodec,
		audioQuality,
		outputChannels,
		trackSampleRates: preparedTracks.map((item) => item.format.sampleRate),
	});
	throwIfAborted(signal);

	const totalOutputFrames = Math.max(
		1,
		Math.ceil(durationSeconds * targetSampleRate),
	);
	const effectiveWindowSeconds =
		Number.isFinite(windowSeconds) && windowSeconds > 0
			? windowSeconds
			: DEFAULT_MIX_WINDOW_SECONDS;
	const maxWindowOutputFrames = Math.max(
		1,
		Math.min(
			totalOutputFrames,
			Math.ceil(effectiveWindowSeconds * targetSampleRate),
		),
	);
	const windowCount = Math.max(
		1,
		Math.ceil(totalOutputFrames / maxWindowOutputFrames),
	);
	const limiter = createStreamingPeakLimiter(
		mixPlan.finalPeakGuardDb,
		targetSampleRate,
	);
	let nextOutputFrame = 0;
	let disposed = false;

	async function dispose() {
		if (disposed) {
			return;
		}
		disposed = true;
		await Promise.allSettled(
			preparedTracks.map((prepared) => prepared.reader.dispose()),
		);
	}

	async function readNextWindow(): Promise<BrowserAudioMixWindow | null> {
		throwIfAborted(signal);
		if (disposed || nextOutputFrame >= totalOutputFrames) {
			return null;
		}

		const windowStartOutputFrame = nextOutputFrame;
		const windowEndOutputFrame = Math.min(
			totalOutputFrames,
			windowStartOutputFrame + maxWindowOutputFrames,
		);
		const windowOutputFrames = windowEndOutputFrame - windowStartOutputFrame;
		const isFinalWindow = windowEndOutputFrame >= totalOutputFrames;
		const startOutputSeconds = windowStartOutputFrame / targetSampleRate;
		const endOutputSeconds = isFinalWindow
			? durationSeconds
			: windowEndOutputFrame / targetSampleRate;

		const trackBuffers = await Promise.all(
			preparedTracks.map(async (prepared) => {
				throwIfAborted(signal);
				const trackStartFrame =
					prepared.format.sampleRate === targetSampleRate
						? windowStartOutputFrame
						: Math.min(
								prepared.reader.totalFrames - 1,
								Math.round(startOutputSeconds * prepared.format.sampleRate),
							);
				const trackEndFrame = isFinalWindow
					? prepared.reader.totalFrames
					: prepared.format.sampleRate === targetSampleRate
						? Math.min(prepared.reader.totalFrames, windowEndOutputFrame)
						: Math.min(
								prepared.reader.totalFrames,
								Math.round(endOutputSeconds * prepared.format.sampleRate),
							);
				const trackFrameCount = Math.max(1, trackEndFrame - trackStartFrame);
				const decoded = await prepared.reader.readWindow(
					trackStartFrame,
					trackFrameCount,
				);
				return { decoded, prepared };
			}),
		);
		throwIfAborted(signal);

		const context = new OfflineAudioContext(
			outputChannels,
			windowOutputFrames,
			targetSampleRate,
		);

		for (const { decoded, prepared } of trackBuffers) {
			throwIfAborted(signal);
			const transformed = createTransformedAudioBuffer(decoded, {
				channelMode: prepared.resolvedChannelMode,
				outputChannels: outputChannelCountForMode(
					decoded.numberOfChannels,
					prepared.resolvedChannelMode,
				),
			});
			const gain =
				prepared.planTrack.trackVolumeGain * prepared.compensationGain;
			const volumeAdjusted = scaleAudioBufferInPlace(transformed, gain);
			const sourceNode = context.createBufferSource();
			sourceNode.buffer = volumeAdjusted;
			sourceNode.connect(context.destination);
			sourceNode.start(0);
		}

		const rendered = await context.startRendering();
		throwIfAborted(signal);
		limiter.processInPlace(rendered);
		nextOutputFrame = windowEndOutputFrame;

		return {
			audioBuffer: rendered,
			endOutputSeconds,
			startOutputSeconds,
		};
	}

	return {
		dispose,
		durationSeconds,
		outputChannels,
		readNextWindow,
		sampleRate: targetSampleRate,
		windowCount,
	};
}

function selectIncludedAudioTracks(
	inputTracks: InputAudioTrack[],
	audioMix: AudioMix,
) {
	const trackIdsWithDecisions = inputTracks
		.map((track) => String(track.id))
		.filter((trackId) => Boolean(audioMix.tracks[trackId]));
	const mixPlan = createAudioMixPlan({
		audioMix,
		trackIds: trackIdsWithDecisions,
	});
	const selectedTracks = inputTracks
		.map((track) => ({
			planTrack: mixPlan.tracksById[String(track.id)],
			track,
		}))
		.filter(
			(candidate): candidate is SelectedTrack =>
				Boolean(candidate.planTrack) &&
				audioMixPlanTrackIsIncluded(candidate.planTrack),
		);

	return { mixPlan, selectedTracks };
}

async function trackHasEncodedPacketsInSelection({
	endSeconds,
	signal,
	startSeconds,
	track,
}: {
	endSeconds: number;
	signal: AbortSignal;
	startSeconds: number;
	track: InputAudioTrack;
}): Promise<boolean> {
	const sink = new EncodedPacketSink(track);
	if (
		typeof sink.getKeyPacket !== "function" ||
		typeof sink.getNextPacket !== "function"
	) {
		return false;
	}

	const options = { metadataOnly: true as const };
	const packet =
		(await sink.getKeyPacket(startSeconds, options)) ??
		(await sink.getFirstKeyPacket(options));
	throwIfAborted(signal);
	if (!packet) {
		return false;
	}

	if (packet.timestamp >= startSeconds && packet.timestamp < endSeconds) {
		return true;
	}

	if (
		packet.duration > 0 &&
		packet.timestamp < endSeconds &&
		packet.timestamp + packet.duration > startSeconds
	) {
		return true;
	}

	const next = await sink.getNextPacket(packet, options);
	throwIfAborted(signal);
	return Boolean(next && next.timestamp < endSeconds);
}

async function trackHasContinuousPacketsForNonTimestampedCopy({
	endSeconds,
	signal,
	startSeconds,
	track,
}: {
	endSeconds: number;
	signal: AbortSignal;
	startSeconds: number;
	track: InputAudioTrack;
}): Promise<boolean> {
	const sink = new EncodedPacketSink(track);
	if (
		typeof sink.getKeyPacket !== "function" ||
		typeof sink.getNextPacket !== "function"
	) {
		return false;
	}

	const options = { metadataOnly: true as const };
	let packet =
		(await sink.getKeyPacket(startSeconds, options)) ??
		(await sink.getFirstKeyPacket(options));
	throwIfAborted(signal);
	if (!packet) {
		return false;
	}

	// If getKeyPacket returned a packet ending at or before startSeconds, advance once.
	if (
		packet.duration > 0 &&
		packet.timestamp + packet.duration <=
			startSeconds + NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS &&
		packet.timestamp <
			startSeconds - NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS
	) {
		const following = await sink.getNextPacket(packet, options);
		throwIfAborted(signal);
		if (!following) {
			return false;
		}
		packet = following;
	}

	// Non-timestamped containers (WAV, MP3, FLAC, ADTS) write packets starting at 0 with
	// implicit sequential timing. Any source offset or non-aligned trim start requires
	// continuous rendered PCM instead of packet stream-copy.
	if (
		Math.abs(packet.timestamp - startSeconds) >
		NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS
	) {
		return false;
	}

	let expectedNextTimestamp = packet.timestamp;
	let checkedPackets = 0;

	while (packet && packet.timestamp < endSeconds) {
		throwIfAborted(signal);
		checkedPackets += 1;
		if (checkedPackets > MAX_NON_TIMESTAMPED_COPY_PACKETS) {
			return false;
		}
		if (!Number.isFinite(packet.duration) || packet.duration <= 0) {
			return false;
		}
		if (
			Math.abs(packet.timestamp - expectedNextTimestamp) >
			NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS
		) {
			return false;
		}
		expectedNextTimestamp = packet.timestamp + packet.duration;
		if (
			expectedNextTimestamp >=
			endSeconds - NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS
		) {
			return true;
		}
		packet = await sink.getNextPacket(packet, options);
	}

	return (
		expectedNextTimestamp >=
		endSeconds - NON_TIMESTAMPED_PACKET_GAP_TOLERANCE_SECONDS
	);
}

export async function resolveExportAudioSampleRate({
	audioCodec,
	audioQuality,
	outputChannels,
	trackSampleRates,
}: {
	audioCodec?: AudioCodec;
	audioQuality?: Quality;
	outputChannels: number;
	trackSampleRates: readonly number[];
}): Promise<number> {
	const validRates = trackSampleRates.filter(
		(rate) => Number.isFinite(rate) && rate > 0,
	);
	const preferred =
		validRates.length > 0
			? Math.max(...validRates)
			: FALLBACK_AUDIO_SAMPLE_RATE;

	if (!audioCodec) {
		return preferred;
	}

	if (audioCodec === "opus" && !OPUS_SUPPORTED_SAMPLE_RATES.has(preferred)) {
		return FALLBACK_AUDIO_SAMPLE_RATE;
	}

	if (
		preferred !== FALLBACK_AUDIO_SAMPLE_RATE &&
		typeof canEncodeAudio === "function"
	) {
		try {
			await ensureAudioCodecRegistered(audioCodec);
			const supportedAtPreferred = await canEncodeAudio(audioCodec, {
				numberOfChannels: outputChannels,
				quality: audioQuality,
				sampleRate: preferred,
			});
			if (!supportedAtPreferred) {
				const supportedAtFallback = await canEncodeAudio(audioCodec, {
					numberOfChannels: outputChannels,
					quality: audioQuality,
					sampleRate: FALLBACK_AUDIO_SAMPLE_RATE,
				});
				if (supportedAtFallback) {
					return FALLBACK_AUDIO_SAMPLE_RATE;
				}
			}
		} catch {
			// Fall back to preferred rate and let the actual encoder report failures.
		}
	}

	return preferred;
}

async function resolveTrackChannelTransform({
	channelMode,
	endSeconds,
	format,
	signal,
	startSeconds,
	track,
}: {
	channelMode: AudioTrackChannelMode;
	endSeconds: number;
	format: MediabunnyAudioFormat;
	signal: AbortSignal;
	startSeconds: number;
	track: InputAudioTrack;
}): Promise<ResolvedChannelTransform> {
	if (channelMode === "preserve" || channelMode === "average-to-mono") {
		return {
			analysis: null,
			resolvedMode: channelMode,
		};
	}

	// Stream through decoded samples in O(1) memory, updating peak/RMS only.
	const accumulator = createChannelActivityAccumulator(format.numberOfChannels);
	const sink = new AudioSampleSink(track);
	let scratch = new Float32Array(0);

	for await (const sample of sink.samples(startSeconds, endSeconds)) {
		try {
			throwIfAborted(signal);
			const sampleEnd =
				sample.timestamp + sample.numberOfFrames / sample.sampleRate;
			if (sampleEnd <= startSeconds || sample.timestamp >= endSeconds) {
				continue;
			}
			const frameOffset = Math.max(
				0,
				Math.round((startSeconds - sample.timestamp) * sample.sampleRate),
			);
			const endFrame = Math.min(
				sample.numberOfFrames,
				Math.round((endSeconds - sample.timestamp) * sample.sampleRate),
			);
			const frameCount = Math.max(0, endFrame - frameOffset);
			if (frameCount === 0) {
				continue;
			}
			if (scratch.length < frameCount) {
				scratch = new Float32Array(frameCount);
			}
			const slice = scratch.subarray(0, frameCount);
			const channels = Math.min(
				format.numberOfChannels,
				sample.numberOfChannels,
			);
			for (let channel = 0; channel < channels; channel += 1) {
				sample.copyTo(slice, {
					format: "f32-planar",
					frameCount,
					frameOffset,
					planeIndex: channel,
				});
				accumulator.addChannelData(channel, slice);
			}
		} finally {
			sample.close();
		}
	}

	throwIfAborted(signal);
	return accumulator.finalize(channelMode);
}

function createStreamingPeakLimiter(
	finalPeakGuardDb: number,
	sampleRate: number,
) {
	const ceiling = dbToLinear(
		Number.isFinite(finalPeakGuardDb)
			? finalPeakGuardDb
			: DEFAULT_AUDIO_MIX_FINAL_PEAK_GUARD_DB,
	);
	const releaseCoeff = Math.exp(
		-1 / Math.max(1, PEAK_LIMITER_RELEASE_SECONDS * sampleRate),
	);
	let currentGain = 1;

	return {
		processInPlace(audioBuffer: AudioBuffer): AudioBuffer {
			const channelCount = audioBuffer.numberOfChannels;
			const channelData = Array.from({ length: channelCount }, (_, channel) =>
				audioBuffer.getChannelData(channel),
			);
			const frameCount = audioBuffer.length;

			for (let frame = 0; frame < frameCount; frame += 1) {
				let peak = 0;
				for (let channel = 0; channel < channelCount; channel += 1) {
					const abs = Math.abs(channelData[channel][frame]);
					if (abs > peak) {
						peak = abs;
					}
				}

				const targetGain = peak > ceiling ? ceiling / peak : 1;
				if (targetGain < currentGain) {
					currentGain = targetGain;
				} else if (currentGain < 1) {
					currentGain = 1 - (1 - currentGain) * releaseCoeff;
					if (1 - currentGain < 1e-5) {
						currentGain = 1;
					}
				}

				if (currentGain !== 1) {
					for (let channel = 0; channel < channelCount; channel += 1) {
						channelData[channel][frame] *= currentGain;
					}
				}
			}

			return audioBuffer;
		},
	};
}

function createTransformedAudioBuffer(
	audioBuffer: AudioBuffer,
	{
		channelMode,
		outputChannels,
	}: {
		channelMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">;
		outputChannels: number;
	},
): AudioBuffer {
	if (
		channelMode === "preserve" &&
		outputChannels === audioBuffer.numberOfChannels
	) {
		return audioBuffer;
	}

	const transformed = createBrowserAudioBuffer({
		length: audioBuffer.length,
		numberOfChannels: outputChannels,
		sampleRate: audioBuffer.sampleRate,
	});

	if (channelMode === "preserve") {
		if (outputChannels === 1) {
			const mono = averageChannels(audioBuffer);
			transformed.copyToChannel(mono, 0);
			return transformed;
		}

		for (let channel = 0; channel < outputChannels; channel += 1) {
			const sourceChannel = Math.min(channel, audioBuffer.numberOfChannels - 1);
			transformed.copyToChannel(
				audioBuffer.getChannelData(sourceChannel),
				channel,
			);
		}
		return transformed;
	}

	if (
		channelMode === "use-left-as-mono" ||
		channelMode === "duplicate-left-to-stereo"
	) {
		copySourceChannelToAllOutputs(audioBuffer, transformed, 0);
		return transformed;
	}

	if (
		channelMode === "use-right-as-mono" ||
		channelMode === "duplicate-right-to-stereo"
	) {
		copySourceChannelToAllOutputs(
			audioBuffer,
			transformed,
			Math.min(1, audioBuffer.numberOfChannels - 1),
		);
		return transformed;
	}

	if (channelMode === "average-to-mono") {
		const mono = averageChannels(audioBuffer);
		for (let channel = 0; channel < outputChannels; channel += 1) {
			transformed.copyToChannel(mono, channel);
		}
		return transformed;
	}

	return audioBuffer;
}

function outputChannelCountForMode(
	inputChannelCount: number,
	channelMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">,
): number {
	return audioMixPlanTrackOutputChannelCount({
		inputChannelCount,
		resolvedChannelMode: channelMode,
	});
}

function copySourceChannelToAllOutputs(
	audioBuffer: AudioBuffer,
	transformed: AudioBuffer,
	sourceChannel: number,
) {
	const sourceData = audioBuffer.getChannelData(sourceChannel);

	for (let channel = 0; channel < transformed.numberOfChannels; channel += 1) {
		transformed.copyToChannel(sourceData, channel);
	}
}

function averageChannels(audioBuffer: AudioBuffer): Float32Array<ArrayBuffer> {
	const mono = new Float32Array(audioBuffer.length);

	for (let channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) {
		const data = audioBuffer.getChannelData(channel);

		for (let index = 0; index < data.length; index += 1) {
			mono[index] += data[index] / audioBuffer.numberOfChannels;
		}
	}

	return mono;
}

function scaleAudioBufferInPlace(
	audioBuffer: AudioBuffer,
	gain: number,
): AudioBuffer {
	if (gain === 1) {
		return audioBuffer;
	}

	for (let channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) {
		const channelData = audioBuffer.getChannelData(channel);

		for (let index = 0; index < channelData.length; index += 1) {
			channelData[index] *= gain;
		}
	}

	return audioBuffer;
}

function dbToLinear(db: number): number {
	return 10 ** (db / 20);
}

function throwIfAborted(signal: AbortSignal) {
	if (!signal.aborted) {
		return;
	}

	const error = new Error("Audio mix rendering was aborted.");
	error.name = "AbortError";
	throw error;
}
