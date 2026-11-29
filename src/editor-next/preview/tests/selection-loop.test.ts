import { describe, expect, it } from "vitest";
import { createSelectionLoop } from "../transport/selection-loop";

describe("createSelectionLoop", () => {
	it("starts disabled and never wraps until enabled", () => {
		const loop = createSelectionLoop({ endUs: 8_000_000, startUs: 2_000_000 });

		expect(loop.enabled).toBe(false);
		expect(loop.getPlaybackEndUs()).toBeNull();
		expect(loop.advancePlayback(5_000_000)).toBeNull();
		expect(loop.advancePlayback(8_000_000)).toBeNull();
	});

	it("wraps immediately at selection end when enabled inside the Selection", () => {
		const loop = createSelectionLoop({ endUs: 8_000_000, startUs: 2_000_000 });
		loop.setEnabled(true, 4_000_000);

		expect(loop.enabled).toBe(true);
		expect(loop.getPlaybackEndUs()).toBe(8_000_000);
		expect(loop.advancePlayback(7_999_999)).toBeNull();
		expect(loop.advancePlayback(8_000_000)).toBe(2_000_000);

		// After wrapping to startUs, remains entered and wraps again on the next pass.
		expect(loop.advancePlayback(8_100_000)).toBe(2_000_000);
	});

	it("awaits entry when enabled before the Selection and handles samples that straddle it", () => {
		const loop = createSelectionLoop({ endUs: 6_000_000, startUs: 4_000_000 });
		loop.setEnabled(true, 1_000_000);

		expect(loop.getPlaybackEndUs()).toBe(6_000_000);
		expect(loop.advancePlayback(3_500_000)).toBeNull();

		// A single playback jump from before startUs to >= endUs straddles and wraps.
		expect(loop.advancePlayback(6_200_000)).toBe(4_000_000);
	});

	it("does not wrap when enabled or repositioned at or after selection end", () => {
		const loop = createSelectionLoop({ endUs: 8_000_000, startUs: 2_000_000 });
		loop.setEnabled(true, 8_000_000);

		expect(loop.getPlaybackEndUs()).toBeNull();
		expect(loop.advancePlayback(9_000_000)).toBeNull();

		loop.reposition(3_000_000);
		expect(loop.getPlaybackEndUs()).toBe(8_000_000);
		loop.reposition(8_500_000);
		expect(loop.getPlaybackEndUs()).toBeNull();
		expect(loop.advancePlayback(10_000_000)).toBeNull();
	});

	it("re-evaluates entry phase when the Selection changes and ignores identical updates", () => {
		const loop = createSelectionLoop({ endUs: 8_000_000, startUs: 4_000_000 });
		loop.setEnabled(true, 4_500_000);

		// Identical boundaries are a no-op and preserve current phase.
		loop.setSelection({ endUs: 8_000_000, startUs: 4_000_000 }, 9_000_000);
		expect(loop.getPlaybackEndUs()).toBe(8_000_000);

		// Moving selection ahead puts playhead into awaiting-entry until it crosses startUs.
		loop.setSelection({ endUs: 11_000_000, startUs: 9_000_000 }, 4_500_000);
		expect(loop.getPlaybackEndUs()).toBe(11_000_000);
		expect(loop.advancePlayback(8_500_000)).toBeNull();
		expect(loop.advancePlayback(11_200_000)).toBe(9_000_000);
	});

	it("ignores non-finite playback timestamps", () => {
		const loop = createSelectionLoop({ endUs: 8_000_000, startUs: 2_000_000 });
		loop.setEnabled(true, 3_000_000);

		expect(loop.advancePlayback(Number.NaN)).toBeNull();
		expect(loop.advancePlayback(Number.POSITIVE_INFINITY)).toBeNull();
		expect(loop.advancePlayback(8_000_000)).toBe(2_000_000);
	});
});
