import { describe, expect, it, vi } from "vitest";
import {
	createEmptyAudioSession,
	importAudioSources,
	updateAudioTrack,
} from "@/editor-core/audio-session";
import type { EncodeAudioStreamOptions } from "@/editor-next/export/adapters/mediabunny-audio-encoders";
import {
	EXPORT_STREAM_WINDOW_US,
	runAudioMixExport,
} from "./audio-export-runner";
import { toAudioSourceDescriptor } from "./audio-mix-player";
import { AudioMediaSourcePool } from "./media-source-pool";

function makeSinePool(durationUs: number, amplitude: number) {
	const readCalls: Array<{ startUs: number; endUs: number }> = [];
	const pool = new AudioMediaSourcePool({
		waveformLoader: async () => ({
			status: "ready",
			samples: new Float32Array([amplitude]),
		}),
		readWindow: async ({ startUs, endUs, targetSampleRate }) => {
			readCalls.push({ startUs, endUs });
			const sr = targetSampleRate ?? 48_000;
			const frames = Math.round(((endUs - startUs) / 1_000_000) * sr);
			const left = new Float32Array(frames);
			const right = new Float32Array(frames);
			const startFrame = Math.round((startUs / 1_000_000) * sr);
			for (let i = 0; i < frames; i += 1) {
				const sample =
					amplitude * Math.sin((2 * Math.PI * 1000 * (startFrame + i)) / sr);
				left[i] = sample;
				right[i] = sample;
			}
			return {
				left,
				right,
				sampleRate: sr,
				frameCount: frames,
				startUs,
				endUs,
			};
		},
	});

	const source = pool.registerSource(
		{
			id: "src-sine",
			name: "tone.wav",
			file: new File([new Uint8Array(8)], "tone.wav", { type: "audio/wav" }),
			fileSizeBytes: 8,
			hasVideo: false,
			durationUs,
			streams: [
				{
					streamId: "1",
					trackIndex: 0,
					name: "Tone",
					codec: "pcm-s16",
					sampleRate: 48_000,
					channels: 2,
					durationUs,
				},
			],
		},
		false,
	);

	return { pool, source, readCalls };
}

function makeFakeAudioBuffer(
	left: Float32Array,
	right: Float32Array,
	sampleRate: number,
): AudioBuffer {
	const l = new Float32Array(left);
	const r = new Float32Array(right);
	return {
		numberOfChannels: 2,
		length: l.length,
		sampleRate,
		duration: l.length / sampleRate,
		getChannelData: (ch: number) => (ch === 0 ? l : r),
	} as unknown as AudioBuffer;
}

describe("runAudioMixExport", () => {
	it("runs two-pass streaming 5-second windows and normalizes to Podcast -16 LUFS", async () => {
		const durationUs = 7_000_000; // spans two 5-second streaming windows
		const { pool, source, readCalls } = makeSinePool(durationUs, 0.05);
		const { session } = importAudioSources(createEmptyAudioSession(), [
			toAudioSourceDescriptor(source),
		]);

		const capturedChunks: AudioBuffer[] = [];
		const progressPhases: string[] = [];

		const encodeStream = vi.fn(async (opts: EncodeAudioStreamOptions) => {
			for await (const chunk of opts.chunks) {
				capturedChunks.push(chunk);
			}
			return {
				blob: new Blob([new Uint8Array(128)], { type: "audio/mpeg" }),
				codec: "mp3" as const,
				fileExtension: ".mp3",
				formatId: "mp3" as const,
				mimeType: "audio/mpeg",
			};
		});

		const result = await runAudioMixExport({
			session,
			pool,
			formatId: "mp3",
			sampleRate: 48_000,
			bitrateKbps: 192,
			loudnessPresetId: "podcast-16",
			fileNameStem: "episode-12",
			onProgress: (p) => progressPhases.push(p.phase),
			encodeStream,
			createAudioBuffer: makeFakeAudioBuffer,
		});

		// Two 5-second windows in Pass 1 + two 5-second windows in Pass 2 = 4 reads
		expect(readCalls).toEqual([
			{ startUs: 0, endUs: EXPORT_STREAM_WINDOW_US },
			{ startUs: EXPORT_STREAM_WINDOW_US, endUs: durationUs },
			{ startUs: 0, endUs: EXPORT_STREAM_WINDOW_US },
			{ startUs: EXPORT_STREAM_WINDOW_US, endUs: durationUs },
		]);
		expect(capturedChunks).toHaveLength(2);
		expect(progressPhases).toContain("analyzing");
		expect(progressPhases).toContain("encoding");
		expect(progressPhases).toContain("finalizing");

		expect(result.fileName).toBe("episode-12.mp3");
		expect(result.loudness.achievedLufs).toBeCloseTo(-16, 0);
		expect(result.loudness.achievedPeakDbfs).toBeLessThanOrEqual(-1 + 0.01);
		expect(result.loudness.clampedByCeiling).toBe(false);

		// Verify encoded PCM samples actually had gain applied
		const chunk0Peak = capturedChunks[0]!
			.getChannelData(0)
			.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
		expect(chunk0Peak).toBeGreaterThan(0.15);

		pool.dispose();
	});

	it("reports clampedByCeiling honestly when a transient spike hits -1 dBFS before reaching -14 LUFS", async () => {
		const durationUs = 2_000_000;
		const pool = new AudioMediaSourcePool({
			waveformLoader: async () => ({
				status: "ready",
				samples: new Float32Array([1]),
			}),
			readWindow: async ({ startUs, endUs, targetSampleRate }) => {
				const sr = targetSampleRate ?? 48_000;
				const frames = Math.round(((endUs - startUs) / 1_000_000) * sr);
				const left = new Float32Array(frames);
				const right = new Float32Array(frames);
				// Very quiet background (-30 dBFS) plus one loud transient spike (0.8)
				for (let i = 0; i < frames; i += 1) {
					const s = 0.03 * Math.sin((2 * Math.PI * 1000 * i) / sr);
					left[i] = s;
					right[i] = s;
				}
				left[100] = 0.8;
				right[100] = 0.8;
				return {
					left,
					right,
					sampleRate: sr,
					frameCount: frames,
					startUs,
					endUs,
				};
			},
		});

		const source = pool.registerSource(
			{
				id: "src-spiky",
				name: "spiky.wav",
				file: new File([new Uint8Array(8)], "spiky.wav", { type: "audio/wav" }),
				fileSizeBytes: 8,
				hasVideo: false,
				durationUs,
				streams: [
					{
						streamId: "1",
						trackIndex: 0,
						name: "Spiky",
						codec: "pcm-s16",
						sampleRate: 48_000,
						channels: 2,
						durationUs,
					},
				],
			},
			false,
		);

		const { session } = importAudioSources(createEmptyAudioSession(), [
			toAudioSourceDescriptor(source),
		]);

		const encodeStream = vi.fn(async (opts: EncodeAudioStreamOptions) => {
			for await (const _chunk of opts.chunks) {
				// drain
			}
			return {
				blob: new Blob([new Uint8Array(64)], { type: "audio/wav" }),
				codec: "pcm-s16" as const,
				fileExtension: ".wav",
				formatId: "wav" as const,
				mimeType: "audio/wav",
			};
		});

		const result = await runAudioMixExport({
			session,
			pool,
			formatId: "wav",
			sampleRate: 48_000,
			loudnessPresetId: "streaming-14",
			encodeStream,
			createAudioBuffer: makeFakeAudioBuffer,
		});

		expect(result.loudness.clampedByCeiling).toBe(true);
		expect(result.loudness.achievedPeakDbfs).toBeCloseTo(-1, 1);
		expect(result.loudness.achievedLufs).toBeLessThan(-14);

		pool.dispose();
	});

	it("respects track mute and aborts cleanly via AbortSignal", async () => {
		const { pool, source } = makeSinePool(2_000_000, 0.25);
		let { session } = importAudioSources(createEmptyAudioSession(), [
			toAudioSourceDescriptor(source),
		]);
		session = updateAudioTrack(session, session.tracks[0]!.id, { muted: true });

		const encodeStream = vi.fn(async (opts: EncodeAudioStreamOptions) => {
			let maxAbs = 0;
			for await (const chunk of opts.chunks) {
				for (const v of chunk.getChannelData(0)) {
					maxAbs = Math.max(maxAbs, Math.abs(v));
				}
			}
			expect(maxAbs).toBe(0);
			return {
				blob: new Blob([new Uint8Array(16)], { type: "audio/wav" }),
				codec: "pcm-s16" as const,
				fileExtension: ".wav",
				formatId: "wav" as const,
				mimeType: "audio/wav",
			};
		});

		await runAudioMixExport({
			session,
			pool,
			formatId: "wav",
			sampleRate: 48_000,
			loudnessPresetId: "off",
			encodeStream,
			createAudioBuffer: makeFakeAudioBuffer,
		});

		const controller = new AbortController();
		controller.abort();
		await expect(
			runAudioMixExport({
				session,
				pool,
				formatId: "wav",
				sampleRate: 48_000,
				loudnessPresetId: "podcast-16",
				signal: controller.signal,
				encodeStream,
				createAudioBuffer: makeFakeAudioBuffer,
			}),
		).rejects.toMatchObject({ name: "AbortError" });

		pool.dispose();
	});
});
