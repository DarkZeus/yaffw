import { describe, expect, it } from "vitest";
import {
	DEFAULT_AUDIO_TRACK_VOLUME_PERCENT,
	MAX_AUDIO_TRACK_VOLUME_PERCENT,
	audioTrackVolumePercentToGain,
	normalizeAudioTrackVolumePercent,
} from "./audio-mix";

describe("Cut audio track volume (0–200%)", () => {
	it("preserves quadratic taper on 0–100% and applies linear boost from 1.0 to 2.0 on 100–200%", () => {
		expect(DEFAULT_AUDIO_TRACK_VOLUME_PERCENT).toBe(100);
		expect(MAX_AUDIO_TRACK_VOLUME_PERCENT).toBe(200);

		expect(audioTrackVolumePercentToGain(0)).toBe(0);
		expect(audioTrackVolumePercentToGain(50)).toBeCloseTo(0.25, 6);
		expect(audioTrackVolumePercentToGain(75)).toBeCloseTo(0.5625, 6);
		expect(audioTrackVolumePercentToGain(100)).toBe(1);
		expect(audioTrackVolumePercentToGain(125)).toBeCloseTo(1.25, 6);
		expect(audioTrackVolumePercentToGain(150)).toBeCloseTo(1.5, 6);
		expect(audioTrackVolumePercentToGain(200)).toBe(2);

		// Clamps out-of-range and non-finite inputs safely.
		expect(audioTrackVolumePercentToGain(-20)).toBe(0);
		expect(audioTrackVolumePercentToGain(350)).toBe(2);
		expect(audioTrackVolumePercentToGain(Number.NaN)).toBe(1);
		expect(audioTrackVolumePercentToGain(Infinity)).toBe(1);
	});

	it("normalizes track volume percentages into integer [0, 200]", () => {
		expect(normalizeAudioTrackVolumePercent(-5)).toBe(0);
		expect(normalizeAudioTrackVolumePercent(0)).toBe(0);
		expect(normalizeAudioTrackVolumePercent(99.6)).toBe(100);
		expect(normalizeAudioTrackVolumePercent(149.4)).toBe(149);
		expect(normalizeAudioTrackVolumePercent(200)).toBe(200);
		expect(normalizeAudioTrackVolumePercent(240)).toBe(200);
		expect(normalizeAudioTrackVolumePercent(Number.NaN)).toBe(100);
	});
});
