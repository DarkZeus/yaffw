import { describe, expect, it } from "vitest";
import {
	hasUnbufferedPlaybackHole,
	planMseVideoEviction,
} from "../mse/mse-buffer-policy";

describe("planMseVideoEviction", () => {
	it("stops strictly before a quantized 29.97 fps next-GOP start so eviction never deletes the active GOP", () => {
		const quantizedGop1Start = Math.floor(2.002 * 57600) / 57600;
		const plan = planMseVideoEviction({
			appended: [
				{ position: 0, bytes: 7_500_000, startTime: 0, endTime: 2.002 },
				{
					position: 1,
					bytes: 7_500_000,
					startTime: quantizedGop1Start,
					endTime: 4.004,
				},
			],
			nextIndex: 2,
			currentTime: 2.068,
			guardSeconds: 0.045,
		});

		expect(plan).not.toBeNull();
		expect(plan?.evictedPositions).toEqual([0]);
		expect(plan?.bytesRemoved).toBe(7_500_000);
		expect(plan?.removeEnd).toBeGreaterThan(0);
		expect(plan?.removeEnd).toBeLessThan(quantizedGop1Start);
	});

	it("stays strictly before an open-GOP fragment whose earliest B-frame precedes the keyframe timestamp", () => {
		const plan = planMseVideoEviction({
			appended: [
				{ position: 0, bytes: 4_000_000, startTime: 0, endTime: 2.067 },
				{ position: 1, bytes: 4_000_000, startTime: 2.0, endTime: 4.067 },
			],
			nextIndex: 2,
			currentTime: 2.2,
			guardSeconds: 0.045,
		});

		expect(plan).not.toBeNull();
		expect(plan?.evictedPositions).toEqual([0]);
		expect(plan?.removeEnd).toBeLessThan(2.0);
		expect(plan?.removeEnd).toBeGreaterThan(0);
	});

	it("refuses to evict a degenerate fragment that has no safe margin before the retained GOP", () => {
		const plan = planMseVideoEviction({
			appended: [
				{ position: 0, bytes: 1_000_000, startTime: 2.0, endTime: 2.0 },
				{ position: 1, bytes: 1_000_000, startTime: 2.0, endTime: 4.0 },
			],
			nextIndex: 2,
			currentTime: 2.5,
			guardSeconds: 0.045,
		});

		expect(plan).toBeNull();
	});
});

describe("hasUnbufferedPlaybackHole", () => {
	const ranges = (pairs: [number, number][]) => ({
		length: pairs.length,
		start: (index: number) => pairs[index][0],
		end: (index: number) => pairs[index][1],
	});

	it("detects an unbuffered hole behind nextIndex", () => {
		expect(
			hasUnbufferedPlaybackHole({
				buffered: ranges([[6.006, 10.01]]),
				currentFragmentIndex: 2,
				currentTime: 4.5,
				duration: 12,
				nextIndex: 5,
			}),
		).toBe(true);
	});

	it("does not report a hole when currentTime is buffered or not yet reached by nextIndex", () => {
		expect(
			hasUnbufferedPlaybackHole({
				buffered: ranges([[2.002, 6.006]]),
				currentFragmentIndex: 1,
				currentTime: 2.5,
				duration: 12,
				nextIndex: 3,
			}),
		).toBe(false);

		expect(
			hasUnbufferedPlaybackHole({
				buffered: ranges([[0, 2.002]]),
				currentFragmentIndex: 2,
				currentTime: 4.5,
				duration: 12,
				nextIndex: 2,
			}),
		).toBe(false);
	});
});
