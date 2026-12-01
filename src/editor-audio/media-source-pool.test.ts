import { describe, expect, it, vi } from "vitest";
import {
	AudioMediaSourcePool,
	resampleStereoLinear,
	streamCacheKey,
} from "./media-source-pool";

describe("AudioMediaSourcePool", () => {
	it("extracts multi-stream audio metadata from audio and video files and caches waveforms per stream", async () => {
		const waveformLoader = vi.fn(
			async ({ trackIndex }: { trackIndex: number }) => ({
				status: "ready" as const,
				samples: new Float32Array([0.1 * (trackIndex + 1), 0.5, 0.9]),
			}),
		);

		const inspectFile = vi.fn(async (file: File) => ({
			hasVideo: file.name.endsWith(".mp4"),
			durationUs: 5_000_000,
			streams: [
				{
					streamId: "s1",
					trackIndex: 0,
					name: "Voice",
					codec: "aac",
					sampleRate: 48_000,
					channels: 2,
					durationUs: 5_000_000,
				},
				{
					streamId: "s2",
					trackIndex: 1,
					name: "Game",
					codec: "aac",
					sampleRate: 48_000,
					channels: 2,
					durationUs: 4_500_000,
				},
			],
		}));

		const pool = new AudioMediaSourcePool({ inspectFile, waveformLoader });
		const file = new File([new Uint8Array(16)], "recording.mp4", {
			type: "video/mp4",
		});

		const source = await pool.importFile(file);
		expect(source.hasVideo).toBe(true);
		expect(source.streams).toHaveLength(2);
		expect(source.streams[0]?.streamId).toBe("s1");
		expect(source.streams[1]?.streamId).toBe("s2");

		// Importing the exact same File deduplicates cleanly
		const second = await pool.importFile(file);
		expect(second.id).toBe(source.id);
		expect(inspectFile).toHaveBeenCalledTimes(1);

		// Wait for progressive worker-backed waveform promises to settle
		await vi.waitFor(() => {
			expect(pool.getWaveform(source.id, "s1")?.status).toBe("ready");
			expect(pool.getWaveform(source.id, "s2")?.status).toBe("ready");
		});
		expect(waveformLoader).toHaveBeenCalledTimes(2);
		expect(streamCacheKey(source.id, "s1")).toBe(`${source.id}:s1`);

		pool.dispose();
		expect(pool.listSources()).toHaveLength(0);
	});

	it("resamples stereo PCM windows linearly without dropping endpoints", () => {
		const left = new Float32Array([0, 0.5, 1]);
		const right = new Float32Array([1, 0.5, 0]);
		const resampled = resampleStereoLinear(left, right, 5);
		expect(resampled.left.length).toBe(5);
		expect(resampled.left[0]).toBeCloseTo(0, 5);
		expect(resampled.left[2]).toBeCloseTo(0.5, 5);
		expect(resampled.left[4]).toBeCloseTo(1, 5);
		expect(resampled.right[0]).toBeCloseTo(1, 5);
		expect(resampled.right[4]).toBeCloseTo(0, 5);
	});
});
