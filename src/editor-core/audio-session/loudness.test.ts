import { describe, expect, it } from "vitest";
import {
	LOUDNESS_PRESETS,
	StreamingBs1770Meter,
	calculateLoudnessNormalization,
	computeKWeightingCoefficients,
	dbToLinear,
} from "./index";

function generateStereoSine(
	sampleRate: number,
	durationSec: number,
	frequencyHz: number,
	peakAmplitude: number,
): [Float32Array, Float32Array] {
	const frames = Math.round(sampleRate * durationSec);
	const left = new Float32Array(frames);
	const right = new Float32Array(frames);
	const omega = (2 * Math.PI * frequencyHz) / sampleRate;
	for (let i = 0; i < frames; i++) {
		const sample = peakAmplitude * Math.sin(omega * i);
		left[i] = sample;
		right[i] = sample;
	}
	return [left, right];
}

describe("StreamingBs1770Meter", () => {
	it("measures a 1 kHz 0 dBFS stereo sine wave near 0.0 LUFS at 48 kHz and 44.1 kHz regardless of chunking", () => {
		for (const sampleRate of [48_000, 44_100]) {
			const [left, right] = generateStereoSine(sampleRate, 3, 1_000, 1.0);

			// Single chunk
			const single = new StreamingBs1770Meter(sampleRate, 2);
			single.push([left, right]);
			const singleResult = single.finalize();

			// Streamed in irregular chunk sizes (e.g. 1024, 5555, 777)
			const streamed = new StreamingBs1770Meter(sampleRate, 2);
			const chunkSizes = [1024, 5555, 777, 16384];
			let offset = 0;
			let ci = 0;
			while (offset < left.length) {
				const size = Math.min(
					chunkSizes[ci++ % chunkSizes.length],
					left.length - offset,
				);
				streamed.push([
					left.subarray(offset, offset + size),
					right.subarray(offset, offset + size),
				]);
				offset += size;
			}
			const streamedResult = streamed.finalize();

			// ITU-R BS.1770-4 stereo 1 kHz 0 dBFS sine is ~0.0 LUFS (within ±0.15 LU)
			expect(singleResult.integratedLufs).toBeGreaterThan(-0.15);
			expect(singleResult.integratedLufs).toBeLessThan(0.15);
			expect(singleResult.samplePeakDbfs).toBeCloseTo(0, 2);
			expect(streamedResult.integratedLufs).toBeCloseTo(
				singleResult.integratedLufs,
				6,
			);
			expect(streamedResult.samplePeakDbfs).toBeCloseTo(
				singleResult.samplePeakDbfs,
				6,
			);
		}
	});

	it("applies -70 LUFS absolute gate and -10 LU relative gate accurately", () => {
		const sampleRate = 48_000;
		const meter = new StreamingBs1770Meter(sampleRate, 2);

		// 2 seconds of -20 dBFS stereo 1 kHz sine (~ -20 LUFS)
		const ampLoud = dbToLinear(-20);
		const [l1, r1] = generateStereoSine(sampleRate, 2, 1_000, ampLoud);
		// 4 seconds of complete silence (gated out by -70 LUFS abs gate)
		const silence = new Float32Array(sampleRate * 4);
		// 2 seconds of -35 dBFS sine (gated out by -10 LU relative gate)
		const ampQuiet = dbToLinear(-35);
		const [l2, r2] = generateStereoSine(sampleRate, 2, 1_000, ampQuiet);

		meter.push([l1, r1]);
		meter.push([silence, silence]);
		meter.push([l2, r2]);
		const result = meter.finalize();

		// Gated loudness should stay close to -20 LUFS despite 6s of silence/quiet passages.
		expect(result.integratedLufs).toBeGreaterThan(-20.6);
		expect(result.integratedLufs).toBeLessThan(-19.4);
		expect(result.samplePeakDbfs).toBeCloseTo(-20, 1);
	});

	it("produces -Infinity LUFS and -Infinity dBFS for digital silence", () => {
		const meter = new StreamingBs1770Meter(48_000, 2);
		const silence = new Float32Array(48_000);
		meter.push([silence, silence]);
		const result = meter.finalize();
		expect(result.integratedLufs).toBe(-Infinity);
		expect(result.samplePeakDbfs).toBe(-Infinity);
	});

	it("computes valid K-weighting coefficients across arbitrary sample rates", () => {
		for (const sr of [22_050, 32_000, 44_100, 48_000, 96_000]) {
			const coeffs = computeKWeightingCoefficients(sr);
			expect(Number.isFinite(coeffs.preFilter.b0)).toBe(true);
			expect(Number.isFinite(coeffs.highPass.a2)).toBe(true);
		}
	});
});

describe("calculateLoudnessNormalization", () => {
	it("exposes all 5 canonical loudness presets", () => {
		expect(LOUDNESS_PRESETS.map((p) => p.id)).toEqual([
			"off",
			"peak-1",
			"podcast-16",
			"streaming-14",
			"broadcast-23",
		]);
	});

	it("hits exact LUFS target when headroom allows without ceiling clamping", () => {
		const plan = calculateLoudnessNormalization(
			{ integratedLufs: -24, samplePeakDbfs: -12 },
			"podcast-16",
		);
		expect(plan.clampedByCeiling).toBe(false);
		expect(plan.appliedGainDb).toBeCloseTo(8, 6);
		expect(plan.achievedLufs).toBeCloseTo(-16, 6);
		expect(plan.achievedPeakDbfs).toBeCloseTo(-4, 6);
	});

	it("clamps linear gain at -1 dBFS ceiling and honestly reports achieved LUFS below target", () => {
		const plan = calculateLoudnessNormalization(
			{ integratedLufs: -24, samplePeakDbfs: -3 },
			"podcast-16",
		);
		expect(plan.clampedByCeiling).toBe(true);
		expect(plan.requestedGainDb).toBeCloseTo(8, 6);
		expect(plan.appliedGainDb).toBeCloseTo(2, 6);
		expect(plan.achievedLufs).toBeCloseTo(-22, 6);
		expect(plan.achievedPeakDbfs).toBeCloseTo(-1, 6);
	});

	it("attenuates loud audio down to Broadcast -23 LUFS cleanly", () => {
		const plan = calculateLoudnessNormalization(
			{ integratedLufs: -12, samplePeakDbfs: -0.5 },
			"broadcast-23",
		);
		expect(plan.clampedByCeiling).toBe(false);
		expect(plan.appliedGainDb).toBeCloseTo(-11, 6);
		expect(plan.achievedLufs).toBeCloseTo(-23, 6);
		expect(plan.achievedPeakDbfs).toBeCloseTo(-11.5, 6);
	});

	it("normalizes peak-1 to -1 dBFS and leaves off/silence untouched", () => {
		const peakPlan = calculateLoudnessNormalization(
			{ integratedLufs: -20, samplePeakDbfs: -6 },
			"peak-1",
		);
		expect(peakPlan.clampedByCeiling).toBe(false);
		expect(peakPlan.appliedGainDb).toBeCloseTo(5, 6);
		expect(peakPlan.achievedPeakDbfs).toBeCloseTo(-1, 6);
		expect(peakPlan.achievedLufs).toBeCloseTo(-15, 6);

		const offPlan = calculateLoudnessNormalization(
			{ integratedLufs: -20, samplePeakDbfs: -6 },
			"off",
		);
		expect(offPlan.appliedGainDb).toBe(0);
		expect(offPlan.appliedGainLinear).toBe(1);

		const silentPlan = calculateLoudnessNormalization(
			{ integratedLufs: -Infinity, samplePeakDbfs: -Infinity },
			"streaming-14",
		);
		expect(silentPlan.appliedGainDb).toBe(0);
		expect(silentPlan.appliedGainLinear).toBe(1);
		expect(silentPlan.clampedByCeiling).toBe(false);
	});
});
