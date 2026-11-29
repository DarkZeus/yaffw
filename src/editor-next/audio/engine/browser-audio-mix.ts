import { ALL_FORMATS, BlobSource, Input } from "mediabunny";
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
	Selection,
} from "@/editor-core/model";
import {
	createBrowserAudioBuffer,
	decodeMediabunnyAudioTrackRange,
} from "../../media-work/adapters/mediabunny-audio-buffer";
import { withDisposableMediaWorkScope } from "../../media-work/scopes/disposable-media-work-scope";
import {
	type ResolvedChannelTransform,
	isChannelActive,
	resolveChannelTransform,
} from "./audio-channel-analysis";

export type BrowserAudioMixRequest = {
	audioMix: AudioMix;
	selection: Selection;
	signal: AbortSignal;
	source: Blob;
};

export async function renderBrowserAudioMix({
	audioMix,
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
		const inputTracks = await input.getAudioTracks();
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
				(
					candidate,
				): candidate is typeof candidate & {
					planTrack: AudioMixPlanTrack;
				} =>
					Boolean(candidate.planTrack) &&
					audioMixPlanTrackIsIncluded(candidate.planTrack),
			);

		if (selectedTracks.length === 0) {
			return null;
		}

		const startSeconds = selection.startUs / 1_000_000;
		const endSeconds = selection.endUs / 1_000_000;
		throwIfAborted(signal);
		const decodedTracks = await Promise.all(
			selectedTracks.map(async ({ planTrack, track }) => {
				throwIfAborted(signal);
				const [numberOfChannels, sampleRate] = await Promise.all([
					track.getNumberOfChannels(),
					track.getSampleRate(),
				]);
				const decoded = await decodeMediabunnyAudioTrackRange({
					endSeconds,
					format: { numberOfChannels, sampleRate },
					signal,
					startSeconds,
					track,
				});

				return {
					decoded,
					planTrack,
				};
			}),
		);
		throwIfAborted(signal);

		const sampleRate = decodedTracks[0].decoded.sampleRate;
		const outputChannels = mixPlan.outputChannels;
		const durationSeconds = Math.max(0, endSeconds - startSeconds);
		const frameCount = Math.max(1, Math.ceil(durationSeconds * sampleRate));
		const context = new OfflineAudioContext(
			outputChannels,
			frameCount,
			sampleRate,
		);

		for (const { planTrack, decoded } of decodedTracks) {
			throwIfAborted(signal);

			const channelTransform = resolveChannelTransform(
				decoded,
				planTrack.channelMode,
			);
			const transformed = createTransformedAudioBuffer(decoded, {
				channelMode: channelTransform.resolvedMode,
				outputChannels: outputChannelCountForMode(
					decoded,
					channelTransform.resolvedMode,
				),
			});
			const channelCompensated = createChannelCompensatedAudioBuffer({
				channelTransform,
				inputBuffer: decoded,
				outputBuffer: transformed,
			});
			const volumeAdjusted = scaleAudioBufferInPlace(
				channelCompensated,
				planTrack.trackVolumeGain,
			);
			const sourceNode = context.createBufferSource();
			sourceNode.buffer = volumeAdjusted;
			sourceNode.connect(context.destination);
			sourceNode.start(0);
		}

		const rendered = await context.startRendering();
		throwIfAborted(signal);
		const peakSafe = createPeakSafeAudioBuffer(
			rendered,
			mixPlan.finalPeakGuardDb,
		);

		return peakSafe;
	});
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
	audioBuffer: AudioBuffer,
	channelMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">,
): number {
	return audioMixPlanTrackOutputChannelCount({
		inputChannelCount: audioBuffer.numberOfChannels,
		resolvedChannelMode: channelMode,
	});
}

function createChannelCompensatedAudioBuffer({
	channelTransform,
	inputBuffer,
	outputBuffer,
}: {
	channelTransform: ResolvedChannelTransform;
	inputBuffer: AudioBuffer;
	outputBuffer: AudioBuffer;
}): AudioBuffer {
	if (channelTransform.analysis === null) {
		return outputBuffer;
	}

	const sourceChannel = sourceChannelForChannelMode(
		channelTransform.resolvedMode,
		inputBuffer,
	);
	const activeInputChannelCount = channelTransform.analysis.channels.filter(
		(channel) => isChannelActive(channel),
	).length;
	const effectiveOutputChannelCount = effectivePlaybackChannelCountForBuffer({
		channelMode: channelTransform.resolvedMode,
		outputBuffer,
	});
	const shouldCompensate =
		sourceChannel !== null &&
		channelTransform.analysis.oneSidedStereo !== null &&
		activeInputChannelCount === 1 &&
		effectiveOutputChannelCount > activeInputChannelCount;

	if (!shouldCompensate) {
		return outputBuffer;
	}

	return scaleAudioBufferInPlace(
		outputBuffer,
		Math.sqrt(activeInputChannelCount / effectiveOutputChannelCount),
	);
}

function createPeakSafeAudioBuffer(
	audioBuffer: AudioBuffer,
	finalPeakGuardDb: number,
): AudioBuffer {
	const peak = measureAudioBufferPeak(audioBuffer);
	const peakSafetyTarget = dbToLinear(
		Number.isFinite(finalPeakGuardDb)
			? finalPeakGuardDb
			: DEFAULT_AUDIO_MIX_FINAL_PEAK_GUARD_DB,
	);

	if (peak <= peakSafetyTarget) {
		return audioBuffer;
	}

	return scaleAudioBufferInPlace(audioBuffer, peakSafetyTarget / peak);
}

function sourceChannelForChannelMode(
	channelMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">,
	inputBuffer: AudioBuffer,
): number | null {
	if (
		channelMode === "use-left-as-mono" ||
		channelMode === "duplicate-left-to-stereo"
	) {
		return 0;
	}

	if (
		channelMode === "use-right-as-mono" ||
		channelMode === "duplicate-right-to-stereo"
	) {
		return Math.min(1, inputBuffer.numberOfChannels - 1);
	}

	return null;
}

function effectivePlaybackChannelCountForBuffer({
	channelMode,
	outputBuffer,
}: {
	channelMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">;
	outputBuffer: AudioBuffer;
}): number {
	if (
		channelMode === "use-left-as-mono" ||
		channelMode === "use-right-as-mono" ||
		channelMode === "duplicate-left-to-stereo" ||
		channelMode === "duplicate-right-to-stereo"
	) {
		return Math.max(2, outputBuffer.numberOfChannels);
	}

	return outputBuffer.numberOfChannels;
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

function measureAudioBufferPeak(audioBuffer: AudioBuffer): number {
	let peak = 0;

	for (let channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) {
		const channelData = audioBuffer.getChannelData(channel);

		for (const sample of channelData) {
			peak = Math.max(peak, Math.abs(sample));
		}
	}

	return peak;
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
