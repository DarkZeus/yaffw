import { describe, expect, it } from "vitest";
import { selectionRangeForDuration } from "@/editor-core/selection";
import {
	formatMediaTime,
	parseMediaTimeInput,
} from "./media-time-presentation";

describe("parseMediaTimeInput", () => {
	it("parses plain seconds, decimals, comma decimals, and trailing s", () => {
		expect(parseMediaTimeInput("0")).toBe(0);
		expect(parseMediaTimeInput("45")).toBe(45_000_000);
		expect(parseMediaTimeInput("12.5")).toBe(12_500_000);
		expect(parseMediaTimeInput("12.5s")).toBe(12_500_000);
		expect(parseMediaTimeInput("12,250")).toBe(12_250_000);
		expect(parseMediaTimeInput(".5")).toBe(500_000);
		expect(parseMediaTimeInput("  3.75 S  ")).toBe(3_750_000);
	});

	it("parses MM:SS(.mmm) and HH:MM:SS(.mmm) timecodes", () => {
		expect(parseMediaTimeInput("1:23")).toBe(83_000_000);
		expect(parseMediaTimeInput("01:23.450")).toBe(83_450_000);
		expect(parseMediaTimeInput("00:01:23.450")).toBe(83_450_000);
		expect(parseMediaTimeInput("1:02:03.004")).toBe(3_723_004_000);
		expect(parseMediaTimeInput(formatMediaTime(9_876_000))).toBe(9_876_000);
	});

	it("rejects empty, negative, and malformed strings", () => {
		expect(parseMediaTimeInput("")).toBeNull();
		expect(parseMediaTimeInput("   ")).toBeNull();
		expect(parseMediaTimeInput("-5")).toBeNull();
		expect(parseMediaTimeInput("-00:00:05")).toBeNull();
		expect(parseMediaTimeInput("abc")).toBeNull();
		expect(parseMediaTimeInput("1:2:3:4")).toBeNull();
		expect(parseMediaTimeInput("1.5:00")).toBeNull();
		expect(parseMediaTimeInput("01:ab")).toBeNull();
		expect(parseMediaTimeInput(":30")).toBeNull();
	});
});

describe("selectionRangeForDuration", () => {
	it("keeps start anchored when start + targetDuration fits within asset duration", () => {
		expect(
			selectionRangeForDuration(
				{ startUs: 2_000_000, endUs: 5_000_000 },
				4_000_000,
				10_000_000,
			),
		).toEqual({
			startUs: 2_000_000,
			endUs: 6_000_000,
		});
	});

	it("anchors end at asset duration and pulls start back when targetDuration overflows end", () => {
		expect(
			selectionRangeForDuration(
				{ startUs: 8_000_000, endUs: 9_000_000 },
				5_000_000,
				10_000_000,
			),
		).toEqual({
			startUs: 5_000_000,
			endUs: 10_000_000,
		});
	});

	it("clamps targetDuration to asset duration", () => {
		expect(
			selectionRangeForDuration(
				{ startUs: 3_000_000, endUs: 4_000_000 },
				25_000_000,
				10_000_000,
			),
		).toEqual({
			startUs: 0,
			endUs: 10_000_000,
		});
	});
});
