import {
	ALL_FORMATS,
	AudioSampleSink,
	BlobSource,
	Input,
	type InputAudioTrack,
} from "mediabunny";
import { createEditorId } from "@/editor-core/identity";
import type { AudioMediaTrack } from "@/editor-core/model";
import type {
	WaveformLaneLoader,
	WaveformSamples,
} from "@/editor-next/selection/types/selection-waveform-lanes.types";
import {
	loadBrowserWaveformLane,
	releaseWaveformSource,
} from "@/editor-next/selection/waveform/selection-waveform-lanes";
import { errorMessage } from "@/lib/error-message";
import { MICROSECONDS_PER_SECOND } from "./format";

export type AudioSourceStream = {
	streamId: string;
	trackIndex: number;
	name: string;
	codec: string;
	sampleRate: number;
	channels: number;
	durationUs: number;
};

export type AudioSourceRecord = {
	id: string;
	name: string;
	file: File;
	fileSizeBytes: number;
	hasVideo: boolean;
	durationUs: number;
	streams: readonly AudioSourceStream[];
};

export type WaveformCacheEntry =
	| { status: "loading" }
	| { status: "ready"; samples: WaveformSamples }
	| { status: "unavailable"; reason: string };

export type StereoPcmWindow = {
	left: Float32Array;
	right: Float32Array;
	sampleRate: number;
	frameCount: number;
	startUs: number;
	endUs: number;
};

export type MediaSourcePoolOptions = {
	waveformLoader?: WaveformLaneLoader;
	inspectFile?: (file: File) => Promise<{
		hasVideo: boolean;
		durationUs: number;
		streams: AudioSourceStream[];
	}>;
	readWindow?: (request: {
		source: AudioSourceRecord;
		stream: AudioSourceStream;
		startUs: number;
		endUs: number;
		targetSampleRate?: number;
		signal?: AbortSignal;
	}) => Promise<StereoPcmWindow>;
};

const PREROLL_SECONDS = 0.06;

export function streamCacheKey(sourceId: string, streamId: string): string {
	return `${sourceId}:${streamId}`;
}

/**
 * Inspects a dropped/picked audio or video File via Mediabunny `ALL_FORMATS`.
 * Extracts every decodable audio stream without decoding the full file into RAM.
 */
export async function inspectMediaFileWithMediabunny(file: File): Promise<{
	hasVideo: boolean;
	durationUs: number;
	streams: AudioSourceStream[];
}> {
	const input = new Input({
		formats: ALL_FORMATS,
		source: new BlobSource(file),
	});
	try {
		const [audioTracks, videoTracks, containerDurationSec] = await Promise.all([
			input.getAudioTracks(),
			input.getVideoTracks(),
			input.computeDuration().catch(() => 0),
		]);

		if (audioTracks.length === 0) {
			throw new Error(`"${file.name}" does not contain any audio streams.`);
		}

		const streams: AudioSourceStream[] = [];
		let maxDurationUs = Math.max(
			0,
			Math.round(
				(Number.isFinite(containerDurationSec) ? containerDurationSec : 0) *
					MICROSECONDS_PER_SECOND,
			),
		);

		for (let index = 0; index < audioTracks.length; index += 1) {
			const track = audioTracks[index];
			if (!track) continue;
			const [canDecode, codec, sampleRate, channels, trackDurationSec] =
				await Promise.all([
					track.canDecode().catch(() => false),
					track.getCodec().catch(() => null),
					track.getSampleRate().catch(() => 48_000),
					track.getNumberOfChannels().catch(() => 2),
					track.computeDuration().catch(() => containerDurationSec),
				]);

			if (!canDecode) {
				continue;
			}

			const effectiveSec =
				Number.isFinite(trackDurationSec) && trackDurationSec > 0
					? trackDurationSec
					: Number.isFinite(containerDurationSec) && containerDurationSec > 0
						? containerDurationSec
						: 0;
			const durationUs = Math.max(
				1,
				Math.round(effectiveSec * MICROSECONDS_PER_SECOND),
			);
			maxDurationUs = Math.max(maxDurationUs, durationUs);

			const rawName =
				typeof track.name === "string" && track.name.trim().length > 0
					? track.name.trim()
					: audioTracks.length > 1
						? `Stream ${index + 1}`
						: file.name;

			streams.push({
				streamId: String(track.id ?? index + 1),
				trackIndex: index,
				name: rawName,
				codec: codec ?? "audio",
				sampleRate:
					Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48_000,
				channels: Number.isFinite(channels) && channels > 0 ? channels : 2,
				durationUs,
			});
		}

		if (streams.length === 0) {
			throw new Error(
				`"${file.name}" has audio streams, but none can be decoded in this browser.`,
			);
		}

		return {
			hasVideo: videoTracks.length > 0,
			durationUs: maxDurationUs,
			streams,
		};
	} finally {
		input.dispose();
	}
}

/**
 * Reads a bounded PCM window `[startUs, endUs)` from a specific audio stream via
 * Mediabunny `AudioSampleSink`. Never decodes the full file into memory.
 */
async function readBoundedStereoPcmWindow(
	input: Input,
	stream: AudioSourceStream,
	startUs: number,
	endUs: number,
	targetSampleRate?: number,
	signal?: AbortSignal,
): Promise<StereoPcmWindow> {
	if (signal?.aborted) {
		throw new DOMException("PCM read aborted.", "AbortError");
	}
	const clampedStartUs = Math.max(0, Math.round(startUs));
	const clampedEndUs = Math.max(clampedStartUs, Math.round(endUs));
	const nativeSampleRate = stream.sampleRate || 48_000;
	const outSampleRate = targetSampleRate ?? nativeSampleRate;
	const outFrameCount = Math.max(
		0,
		Math.round(
			((clampedEndUs - clampedStartUs) / MICROSECONDS_PER_SECOND) *
				outSampleRate,
		),
	);

	if (outFrameCount === 0) {
		return {
			left: new Float32Array(0),
			right: new Float32Array(0),
			sampleRate: outSampleRate,
			frameCount: 0,
			startUs: clampedStartUs,
			endUs: clampedEndUs,
		};
	}

	const tracks = await input.getAudioTracks();
	const track: InputAudioTrack | undefined = tracks[stream.trackIndex];
	if (!track) {
		return {
			left: new Float32Array(outFrameCount),
			right: new Float32Array(outFrameCount),
			sampleRate: outSampleRate,
			frameCount: outFrameCount,
			startUs: clampedStartUs,
			endUs: clampedEndUs,
		};
	}

	const startSec = clampedStartUs / MICROSECONDS_PER_SECOND;
	const endSec = clampedEndUs / MICROSECONDS_PER_SECOND;
	const nativeFrameCount = Math.max(
		1,
		Math.round((endSec - startSec) * nativeSampleRate),
	);
	const nativeLeft = new Float32Array(nativeFrameCount);
	const nativeRight = new Float32Array(nativeFrameCount);

	const sink = new AudioSampleSink(track);
	const readStartSec = Math.max(0, startSec - PREROLL_SECONDS);
	const iterator = sink
		.samples(readStartSec, endSec + 0.02)
		[Symbol.asyncIterator]();
	let scratch = new Float32Array(0);
	let decodedSampleRate = nativeSampleRate;

	try {
		while (true) {
			if (signal?.aborted) {
				throw new DOMException("PCM read aborted.", "AbortError");
			}
			const { done, value: sample } = await iterator.next();
			if (done) break;
			try {
				const sr = sample.sampleRate || nativeSampleRate;
				decodedSampleRate = sr;
				const frames = sample.numberOfFrames;
				const channels = sample.numberOfChannels;
				if (frames <= 0 || channels <= 0) continue;

				const sampleStartSec = sample.timestamp;
				const sampleEndSec = sampleStartSec + frames / sr;
				if (sampleEndSec <= startSec) continue;
				if (sampleStartSec >= endSec) break;

				if (scratch.length < frames) {
					scratch = new Float32Array(frames);
				}

				const overlapStartSec = Math.max(startSec, sampleStartSec);
				const overlapEndSec = Math.min(endSec, sampleEndSec);
				const srcOffset = Math.max(
					0,
					Math.floor((overlapStartSec - sampleStartSec) * sr),
				);
				const copyFrames = Math.max(
					0,
					Math.min(
						frames - srcOffset,
						Math.ceil((overlapEndSec - overlapStartSec) * sr),
					),
				);
				const dstOffset = Math.max(
					0,
					Math.round((overlapStartSec - startSec) * sr),
				);
				const usableFrames = Math.min(copyFrames, nativeFrameCount - dstOffset);
				if (usableFrames <= 0) continue;

				const plane = scratch.subarray(0, frames);
				if (channels === 1) {
					sample.copyTo(plane, { format: "f32-planar", planeIndex: 0 });
					for (let i = 0; i < usableFrames; i += 1) {
						const v = plane[srcOffset + i] ?? 0;
						nativeLeft[dstOffset + i] = v;
						nativeRight[dstOffset + i] = v;
					}
				} else {
					// Channel 0 -> Left, Channel 1 -> Right; extra channels folded gently if surround
					sample.copyTo(plane, { format: "f32-planar", planeIndex: 0 });
					for (let i = 0; i < usableFrames; i += 1) {
						nativeLeft[dstOffset + i] = plane[srcOffset + i] ?? 0;
					}
					sample.copyTo(plane, { format: "f32-planar", planeIndex: 1 });
					for (let i = 0; i < usableFrames; i += 1) {
						nativeRight[dstOffset + i] = plane[srcOffset + i] ?? 0;
					}
					if (channels >= 3) {
						// Fold center channel (index 2) at -3 dB into L/R for 5.1/surround sources
						sample.copyTo(plane, { format: "f32-planar", planeIndex: 2 });
						const centerGain = Math.SQRT1_2;
						for (let i = 0; i < usableFrames; i += 1) {
							const c = (plane[srcOffset + i] ?? 0) * centerGain;
							nativeLeft[dstOffset + i] += c;
							nativeRight[dstOffset + i] += c;
						}
					}
				}
			} finally {
				sample.close();
			}
		}
	} finally {
		await iterator.return?.().catch(() => undefined);
	}

	if (
		decodedSampleRate === outSampleRate &&
		nativeFrameCount === outFrameCount
	) {
		return {
			left: nativeLeft,
			right: nativeRight,
			sampleRate: outSampleRate,
			frameCount: outFrameCount,
			startUs: clampedStartUs,
			endUs: clampedEndUs,
		};
	}

	const resampled = resampleStereoLinear(
		nativeLeft,
		nativeRight,
		outFrameCount,
	);
	return {
		left: resampled.left,
		right: resampled.right,
		sampleRate: outSampleRate,
		frameCount: outFrameCount,
		startUs: clampedStartUs,
		endUs: clampedEndUs,
	};
}

export function resampleStereoLinear(
	srcLeft: Float32Array,
	srcRight: Float32Array,
	targetFrames: number,
): { left: Float32Array; right: Float32Array } {
	if (targetFrames <= 0) {
		return { left: new Float32Array(0), right: new Float32Array(0) };
	}
	if (srcLeft.length === targetFrames) {
		return { left: srcLeft, right: srcRight };
	}
	const outLeft = new Float32Array(targetFrames);
	const outRight = new Float32Array(targetFrames);
	if (srcLeft.length === 0) {
		return { left: outLeft, right: outRight };
	}
	const lastSrc = srcLeft.length - 1;
	const scale = lastSrc / Math.max(1, targetFrames - 1);
	for (let i = 0; i < targetFrames; i += 1) {
		const pos = i * scale;
		const idx = Math.floor(pos);
		const frac = pos - idx;
		const nextIdx = Math.min(lastSrc, idx + 1);
		outLeft[i] =
			(srcLeft[idx] ?? 0) * (1 - frac) + (srcLeft[nextIdx] ?? 0) * frac;
		outRight[i] =
			(srcRight[idx] ?? 0) * (1 - frac) + (srcRight[nextIdx] ?? 0) * frac;
	}
	return { left: outLeft, right: outRight };
}

/**
 * Manages imported media sources, pooled Mediabunny inputs for bounded window reads,
 * and progressive worker-backed waveform peak caches.
 */
export class AudioMediaSourcePool {
	private readonly sources = new Map<string, AudioSourceRecord>();
	private readonly inputs = new Map<string, Input>();
	private readonly fileToSourceId = new WeakMap<File, string>();
	private readonly waveforms = new Map<string, WaveformCacheEntry>();
	private readonly waveformAborts = new Map<string, AbortController>();
	private readonly listeners = new Set<() => void>();
	private readonly waveformLoader: WaveformLaneLoader;
	private readonly inspectFileImpl: NonNullable<
		MediaSourcePoolOptions["inspectFile"]
	>;
	private readonly readWindowImpl?: MediaSourcePoolOptions["readWindow"];
	private version = 0;

	constructor(options: MediaSourcePoolOptions = {}) {
		this.waveformLoader = options.waveformLoader ?? loadBrowserWaveformLane;
		this.inspectFileImpl =
			options.inspectFile ?? inspectMediaFileWithMediabunny;
		this.readWindowImpl = options.readWindow;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	getVersion(): number {
		return this.version;
	}

	private notify() {
		this.version += 1;
		for (const listener of this.listeners) {
			listener();
		}
	}

	listSources(): AudioSourceRecord[] {
		return [...this.sources.values()];
	}

	getSource(sourceId: string): AudioSourceRecord | undefined {
		return this.sources.get(sourceId);
	}

	getStream(
		sourceId: string,
		streamId: string,
	): { source: AudioSourceRecord; stream: AudioSourceStream } | undefined {
		const source = this.sources.get(sourceId);
		if (!source) return undefined;
		const stream =
			source.streams.find((s) => s.streamId === streamId) ?? source.streams[0];
		if (!stream) return undefined;
		return { source, stream };
	}

	getWaveform(
		sourceId: string,
		streamId: string,
	): WaveformCacheEntry | undefined {
		return this.waveforms.get(streamCacheKey(sourceId, streamId));
	}

	/**
	 * Imports a File (audio or video), deduplicating by File instance when already pooled.
	 * Kicks off progressive worker-backed waveform extraction non-blockingly.
	 */
	async importFile(file: File): Promise<AudioSourceRecord> {
		const existingId = this.fileToSourceId.get(file);
		if (existingId) {
			const existing = this.sources.get(existingId);
			if (existing) return existing;
		}

		const inspected = await this.inspectFileImpl(file);
		const record: AudioSourceRecord = {
			id: createEditorId("audio-src"),
			name: file.name,
			file,
			fileSizeBytes: file.size,
			hasVideo: inspected.hasVideo,
			durationUs: inspected.durationUs,
			streams: inspected.streams,
		};

		this.sources.set(record.id, record);
		this.fileToSourceId.set(file, record.id);
		this.notify();

		// Kick off worker-backed waveform generation for every audio stream (non-blocking).
		for (const stream of record.streams) {
			this.ensureWaveform(record.id, stream.streamId);
		}

		return record;
	}

	/**
	 * Registers a pre-built source record (useful for tests or Cut selection handoff with known metadata).
	 */
	registerSource(
		record: AudioSourceRecord,
		loadWaveforms = true,
	): AudioSourceRecord {
		this.sources.set(record.id, record);
		this.fileToSourceId.set(record.file, record.id);
		this.notify();
		if (loadWaveforms) {
			for (const stream of record.streams) {
				this.ensureWaveform(record.id, stream.streamId);
			}
		}
		return record;
	}

	ensureWaveform(sourceId: string, streamId: string): void {
		const key = streamCacheKey(sourceId, streamId);
		if (this.waveforms.has(key)) return;
		const resolved = this.getStream(sourceId, streamId);
		if (!resolved) return;

		const { source, stream } = resolved;
		this.waveforms.set(key, { status: "loading" });
		const controller = new AbortController();
		this.waveformAborts.set(key, controller);

		const trackDescriptor: AudioMediaTrack = {
			id: stream.streamId,
			kind: "audio",
			codec: stream.codec,
			sampleRate: stream.sampleRate,
			channels: stream.channels,
			label: stream.name,
		};

		void this.waveformLoader({
			assetDurationUs: stream.durationUs,
			signal: controller.signal,
			source: source.file,
			track: trackDescriptor,
			trackIndex: stream.trackIndex,
		})
			.then((result) => {
				if (controller.signal.aborted) return;
				this.waveformAborts.delete(key);
				if (result.status === "ready") {
					this.waveforms.set(key, { status: "ready", samples: result.samples });
				} else {
					this.waveforms.set(key, {
						status: "unavailable",
						reason: result.reason,
					});
				}
				this.notify();
			})
			.catch((error: unknown) => {
				if (controller.signal.aborted) return;
				this.waveformAborts.delete(key);
				this.waveforms.set(key, {
					status: "unavailable",
					reason: errorMessage(error),
				});
				this.notify();
			});
	}

	/**
	 * Reads a bounded stereo PCM window `[startUs, endUs)` for a source stream.
	 * Uses a pooled Mediabunny `Input` so repeated sequential window reads are fast.
	 */
	async readPcmWindow(request: {
		sourceId: string;
		streamId: string;
		startUs: number;
		endUs: number;
		targetSampleRate?: number;
		signal?: AbortSignal;
	}): Promise<StereoPcmWindow> {
		const resolved = this.getStream(request.sourceId, request.streamId);
		if (!resolved) {
			const sr = request.targetSampleRate ?? 48_000;
			const frames = Math.max(
				0,
				Math.round(
					((request.endUs - request.startUs) / MICROSECONDS_PER_SECOND) * sr,
				),
			);
			return {
				left: new Float32Array(frames),
				right: new Float32Array(frames),
				sampleRate: sr,
				frameCount: frames,
				startUs: request.startUs,
				endUs: request.endUs,
			};
		}

		if (this.readWindowImpl) {
			return this.readWindowImpl({
				source: resolved.source,
				stream: resolved.stream,
				startUs: request.startUs,
				endUs: request.endUs,
				targetSampleRate: request.targetSampleRate,
				signal: request.signal,
			});
		}

		let input = this.inputs.get(resolved.source.id);
		if (!input) {
			input = new Input({
				formats: ALL_FORMATS,
				source: new BlobSource(resolved.source.file),
			});
			this.inputs.set(resolved.source.id, input);
		}

		return readBoundedStereoPcmWindow(
			input,
			resolved.stream,
			request.startUs,
			request.endUs,
			request.targetSampleRate,
			request.signal,
		);
	}

	dispose(): void {
		for (const controller of this.waveformAborts.values()) {
			controller.abort();
		}
		this.waveformAborts.clear();
		for (const input of this.inputs.values()) {
			input.dispose();
		}
		this.inputs.clear();
		for (const source of this.sources.values()) {
			releaseWaveformSource(source.file);
		}
		this.sources.clear();
		this.waveforms.clear();
		this.listeners.clear();
	}
}
