import { describe, expect, it } from "vitest";
import {
	applyStereoPanSample,
	evaluateCrossfadeGains,
	evaluateFadeGain,
} from "./audio-envelope";
import {
	dbToLinear,
	formatBytes,
	formatDb,
	formatDurationCompact,
	formatPan,
	formatTimecode,
} from "./format";

describe("audio-envelope", () => {
	it("computes constant-power equal-power crossfade gains", () => {
		const mid = evaluateCrossfadeGains(0.5, "equal-power");
		expect(mid.outGain ** 2 + mid.inGain ** 2).toBeCloseTo(1, 6);
		expect(mid.outGain).toBeCloseTo(Math.SQRT1_2, 6);
		expect(mid.inGain).toBeCloseTo(Math.SQRT1_2, 6);
	});

	it("computes linear crossfade gains summing to 1", () => {
		const mid = evaluateCrossfadeGains(0.25, "linear");
		expect(mid.outGain).toBeCloseTo(0.75, 6);
		expect(mid.inGain).toBeCloseTo(0.25, 6);
	});

	it("dips to exact silence at midpoint for dip-to-silence without overlap", () => {
		const q1 = evaluateCrossfadeGains(0.25, "dip-to-silence");
		expect(q1.outGain).toBeGreaterThan(0);
		expect(q1.inGain).toBe(0);

		const mid = evaluateCrossfadeGains(0.5, "dip-to-silence");
		expect(mid.outGain).toBeCloseTo(0, 6);
		expect(mid.inGain).toBe(0);

		const q3 = evaluateCrossfadeGains(0.75, "dip-to-silence");
		expect(q3.outGain).toBe(0);
		expect(q3.inGain).toBeGreaterThan(0);
	});

	it("evaluates fade gains and stereo pan law", () => {
		expect(evaluateFadeGain(0, "equal-power")).toBe(0);
		expect(evaluateFadeGain(1, "equal-power")).toBeCloseTo(1, 6);
		expect(evaluateFadeGain(0.5, "linear")).toBeCloseTo(0.5, 6);

		expect(applyStereoPanSample(0.5, 0.5, 0)).toEqual([0.5, 0.5]);
		const [hardL_L, hardL_R] = applyStereoPanSample(0.5, 0.5, -1);
		expect(hardL_L).toBeCloseTo(1, 6);
		expect(hardL_R).toBeCloseTo(0, 6);
		const [hardR_L, hardR_R] = applyStereoPanSample(0.5, 0.5, 1);
		expect(hardR_L).toBeCloseTo(0, 6);
		expect(hardR_R).toBeCloseTo(1, 6);
	});
});

describe("format helpers", () => {
	it("formats timecodes, dB, pan, durations, and bytes", () => {
		expect(formatTimecode(0)).toBe("00:00:00.000");
		expect(formatTimecode(3_661_500_000)).toBe("01:01:01.500");
		expect(formatDb(0)).toBe("0.0");
		expect(formatDb(6)).toBe("+6.0");
		expect(formatDb(-16)).toBe("−16.0");
		expect(formatDb(Number.NEGATIVE_INFINITY)).toBe("−∞");
		expect(formatPan(0)).toBe("C");
		expect(formatPan(-0.5)).toBe("L50");
		expect(formatPan(1)).toBe("R100");
		expect(formatDurationCompact(250_000)).toBe("250 ms");
		expect(formatDurationCompact(1_500_000)).toBe("1.50 s");
		expect(formatBytes(2048)).toBe("2.0 KB");
		expect(dbToLinear(-60)).toBe(0);
		expect(dbToLinear(0)).toBeCloseTo(1, 6);
	});
});
