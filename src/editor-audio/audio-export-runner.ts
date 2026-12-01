import type { AudioCodec } from "mediabunny";
import {
	type AudioRenderSegment,
	type AudioSession,
	type AudibleTrackMix,
	type LoudnessNormalizationPlan,
	type LoudnessPresetId,
	StreamingBs1770Meter,
	audibleAudioTracks,
	calculateLoudnessNormalization,
	evaluateFadeGain,
	resolveAudioRenderPlan,
	sessionDurationUs,
} from "@/editor-core/audio-session";
import {
	type AudioOnlyFormatId,
	type EncodeAudioStreamOptions,
	type EncodeAudioStreamResult,
	encodeAudioStream,
	getAudioOnlyFormat,
} from "@/editor-next/export/adapters/mediabunny-audio-encoders";
import { applyStereoPanSample } from "./audio-envelope";
import { MICROSECONDS_PER_SECOND, stripExtension } from "./format";
import type { AudioMediaSourcePool } from "./media-source-pool";

export const EXPORT_STREAM_WINDOW_US = 5_000_000;

export const EXPORT_SAMPLE_RATES = [44_100, 48_000] as const;
export type ExportSampleRate = (typeof EXPORT_SAMPLE_RATES)[number];

export type AudioExportPhase = "analyzing" | "encoding" | "finalizing";

export type AudioExportProgress = {
	phase: AudioExportPhase;
	/** Overall completion ratio in [0, 1]. */
	progress: number;
	label: string;
};

export type AudioExportOptions = {
	session: AudioSession;
	pool: AudioMediaSourcePool;
	formatId: AudioOnlyFormatId;
	codec?: AudioCodec;
	sampleRate: number;
	bitrateKbps?: number;
	loudnessPresetId: LoudnessPresetId;
	fileNameStem?: string;
	signal?: AbortSignal;
	onProgress?: (progress: AudioExportProgress) => void;
	/** Injectable for unit tests without a browser WebCodecs runtime. */
	encodeStream?: (
		options: EncodeAudioStreamOptions,
	) => Promise<EncodeAudioStreamResult>;
	/** Injectable for unit tests without global AudioBuffer constructor. */
	createAudioBuffer?: (
		left: Float32Array,
		right: Float32Array,
		sampleRate: number,
	) => AudioBuffer;
};

export type AudioExportResult = {
	blob: Blob;
	fileName: string;
	mimeType: string;
	formatId: AudioOnlyFormatId;
	codec: AudioCodec;
	sampleRate: number;
	durationUs: number;
	bytes: number;
	loudness: LoudnessNormalizationPlan;
};

function createExportAbortError(): Error {
	if (typeof DOMException !== "undefined") {
		return new DOMException("Audio export cancelled.", "AbortError");
	}
	const error = new Error("Audio export cancelled.");
	error.name = "AbortError";
	return error;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw createExportAbortError();
	}
}

function defaultCreateStereoAudioBuffer(
	left: Float32Array,
	right: Float32Array,
	sampleRate: number,
): AudioBuffer {
	const length = Math.min(left.length, right.length);
	const buffer = new AudioBuffer({
		length,
		numberOfChannels: 2,
		sampleRate,
	});
	buffer.getChannelData(0).set(left.subarray(0, length));
	buffer.getChannelData(1).set(right.subarray(0, length));
	return buffer;
}

/**
 * Renders one bounded `[windowStartUs, windowEndUs)` multitrack window into stereo float32 PCM.
 * Respects track level (dB), stereo pan, mute/solo, clip gain (dB), head/tail fades, and seam crossfades.
 */
export async function renderMixWindowStereoPcm({
	segments,
	trackMixById,
	pool,
	windowStartUs,
	windowEndUs,
	sampleRate,
	gainScale = 1,
	signal,
}: {
	segments: readonly AudioRenderSegment[];
	trackMixById: ReadonlyMap<string, AudibleTrackMix>;
	pool: AudioMediaSourcePool;
	windowStartUs: number;
	windowEndUs: number;
	sampleRate: number;
	gainScale?: number;
	signal?: AbortSignal;
}): Promise<{ left: Float32Array; right: Float32Array; frameCount: number }> {
	throwIfAborted(signal);
	const durationUs = Math.max(0, windowEndUs - windowStartUs);
	const frameCount = Math.max(
		1,
		Math.round((durationUs / MICROSECONDS_PER_SECOND) * sampleRate),
	);
	const outLeft = new Float32Array(frameCount);
	const outRight = new Float32Array(frameCount);
	const usPerFrame = MICROSECONDS_PER_SECOND / sampleRate;

	for (const segment of segments) {
		throwIfAborted(signal);
		if (segment.durationUs <= 0) continue;
		const trackMix = trackMixById.get(segment.trackId);
		if (!trackMix || !trackMix.audible || trackMix.gainLinear <= 0) continue;

		const segStartUs = segment.startUs;
		const segEndUs = segment.startUs + segment.durationUs;
		if (segStartUs >= windowEndUs || segEndUs <= windowStartUs) continue;

		const sliceStartUs = Math.max(windowStartUs, segStartUs);
		const sliceEndUs = Math.min(windowEndUs, segEndUs);
		if (sliceEndUs <= sliceStartUs) continue;

		const sourceStartUs = segment.sourceInUs + (sliceStartUs - segStartUs);
		const sourceEndUs = sourceStartUs + (sliceEndUs - sliceStartUs);

		const pcm = await pool.readPcmWindow({
			sourceId: segment.sourceId,
			streamId: segment.streamId,
			startUs: sourceStartUs,
			endUs: sourceEndUs,
			targetSampleRate: sampleRate,
			signal,
		});
		if (pcm.frameCount <= 0) continue;

		const dstStartFrame = Math.max(
			0,
			Math.round(
				((sliceStartUs - windowStartUs) / MICROSECONDS_PER_SECOND) * sampleRate,
			),
		);
		const usableFrames = Math.min(pcm.frameCount, frameCount - dstStartFrame);
		if (usableFrames <= 0) continue;

		const baseGain = segment.gainLinear * trackMix.gainLinear;
		const pan = trackMix.pan;
		const fadeInEndUs = segStartUs + segment.fadeInUs;
		const fadeOutStartUs = segEndUs - segment.fadeOutUs;

		for (let i = 0; i < usableFrames; i += 1) {
			const timelineUs = sliceStartUs + i * usPerFrame;
			let env = 1;
			if (segment.fadeInUs > 0 && timelineUs < fadeInEndUs) {
				env *= evaluateFadeGain(
					(timelineUs - segStartUs) / segment.fadeInUs,
					segment.fadeInCurve,
				);
			}
			if (segment.fadeOutUs > 0 && timelineUs > fadeOutStartUs) {
				env *= evaluateFadeGain(
					(segEndUs - timelineUs) / segment.fadeOutUs,
					segment.fadeOutCurve,
				);
			}
			const g = baseGain * env;
			const srcL = (pcm.left[i] ?? 0) * g;
			const srcR = (pcm.right[i] ?? 0) * g;
			const [panL, panR] = applyStereoPanSample(srcL, srcR, pan);
			const dstIdx = dstStartFrame + i;
			outLeft[dstIdx] = (outLeft[dstIdx] ?? 0) + panL;
			outRight[dstIdx] = (outRight[dstIdx] ?? 0) + panR;
		}
	}

	if (gainScale !== 1) {
		for (let i = 0; i < frameCount; i += 1) {
			outLeft[i] = (outLeft[i] ?? 0) * gainScale;
			outRight[i] = (outRight[i] ?? 0) * gainScale;
		}
	}

	return { left: outLeft, right: outRight, frameCount };
}

/**
 * Two-pass streaming 5-second-window multitrack export runner.
 * - Pass 1 (when `loudnessPresetId !== "off"`): measures BS.1770 integrated loudness & sample peak
 *   to compute ceiling-clamped linear gain (no hidden limiter).
 * - Pass 2: streams gain-adjusted 5-second stereo PCM windows into Mediabunny audio encoders
 *   (`m4a`, `wav`, `mp3`, `flac`, `ogg`, `adts`).
 */
export async function runAudioMixExport({
	session,
	pool,
	formatId,
	codec,
	sampleRate,
	bitrateKbps,
	loudnessPresetId,
	fileNameStem = "audio-mix",
	signal,
	onProgress,
	encodeStream = encodeAudioStream,
	createAudioBuffer = defaultCreateStereoAudioBuffer,
}: AudioExportOptions): Promise<AudioExportResult> {
	throwIfAborted(signal);

	const totalUs = sessionDurationUs(session);
	if (totalUs <= 0 || session.clips.length === 0) {
		throw new Error("Add at least one audio clip before exporting.");
	}

	const segments = resolveAudioRenderPlan(session);
	const trackMixes = audibleAudioTracks(session);
	const trackMixById = new Map(trackMixes.map((tm) => [tm.trackId, tm]));
	const descriptor = getAudioOnlyFormat(formatId);
	const twoPass = loudnessPresetId !== "off";

	const totalWindows = Math.max(
		1,
		Math.ceil(totalUs / EXPORT_STREAM_WINDOW_US),
	);

	let loudnessPlan: LoudnessNormalizationPlan | null = null;

	// Pass 1: streaming BS.1770 loudness & peak analysis
	if (twoPass) {
		const meter = new StreamingBs1770Meter(sampleRate, 2);
		for (let windowIndex = 0; windowIndex < totalWindows; windowIndex += 1) {
			throwIfAborted(signal);
			const windowStartUs = windowIndex * EXPORT_STREAM_WINDOW_US;
			const windowEndUs = Math.min(
				totalUs,
				windowStartUs + EXPORT_STREAM_WINDOW_US,
			);
			onProgress?.({
				phase: "analyzing",
				progress: (windowIndex / totalWindows) * 0.45,
				label: `Pass 1 of 2: measuring loudness (${windowIndex + 1}/${totalWindows})…`,
			});

			const windowPcm = await renderMixWindowStereoPcm({
				segments,
				trackMixById,
				pool,
				windowStartUs,
				windowEndUs,
				sampleRate,
				gainScale: 1,
				signal,
			});
			meter.push([windowPcm.left, windowPcm.right], windowPcm.frameCount);
		}
		const measurement = meter.finalize();
		loudnessPlan = calculateLoudnessNormalization(
			measurement,
			loudnessPresetId,
		);
	}

	const appliedGainLinear = loudnessPlan?.appliedGainLinear ?? 1;
	const singlePassMeter = twoPass
		? null
		: new StreamingBs1770Meter(sampleRate, 2);

	// Pass 2: stream gain-adjusted 5-second PCM chunks into Mediabunny encoder
	async function* generateChunks(): AsyncGenerator<AudioBuffer> {
		for (let windowIndex = 0; windowIndex < totalWindows; windowIndex += 1) {
			throwIfAborted(signal);
			const windowStartUs = windowIndex * EXPORT_STREAM_WINDOW_US;
			const windowEndUs = Math.min(
				totalUs,
				windowStartUs + EXPORT_STREAM_WINDOW_US,
			);
			const baseProgress = twoPass ? 0.45 : 0;
			const range = twoPass ? 0.5 : 0.92;
			onProgress?.({
				phase: "encoding",
				progress: baseProgress + (windowIndex / totalWindows) * range,
				label: `${twoPass ? "Pass 2 of 2: encoding" : "Encoding"} ${descriptor.label} (${windowIndex + 1}/${totalWindows})…`,
			});

			const windowPcm = await renderMixWindowStereoPcm({
				segments,
				trackMixById,
				pool,
				windowStartUs,
				windowEndUs,
				sampleRate,
				gainScale: appliedGainLinear,
				signal,
			});
			singlePassMeter?.push(
				[windowPcm.left, windowPcm.right],
				windowPcm.frameCount,
			);
			yield createAudioBuffer(windowPcm.left, windowPcm.right, sampleRate);
		}
		onProgress?.({
			phase: "finalizing",
			progress: 0.96,
			label: `Finalizing ${descriptor.label}…`,
		});
	}

	const encoded = await encodeStream({
		formatId,
		codec,
		bitrateBps:
			descriptor.supportsBitrate && bitrateKbps
				? bitrateKbps * 1_000
				: undefined,
		chunks: generateChunks(),
		signal,
		trackName: stripExtension(fileNameStem),
	});

	const finalLoudness =
		loudnessPlan ??
		calculateLoudnessNormalization(singlePassMeter!.finalize(), "off");

	onProgress?.({
		phase: "finalizing",
		progress: 1,
		label: "Export complete",
	});

	const cleanStem = stripExtension(fileNameStem) || "audio-mix";
	const fileName = `${cleanStem}${encoded.fileExtension}`;

	return {
		blob: encoded.blob,
		fileName,
		mimeType: encoded.mimeType,
		formatId: encoded.formatId,
		codec: encoded.codec,
		sampleRate,
		durationUs: totalUs,
		bytes: encoded.blob.size,
		loudness: finalLoudness,
	};
}
