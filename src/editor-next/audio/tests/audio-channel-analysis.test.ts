import { describe, expect, it } from "vitest";
import {
	isChannelActive,
	resolveChannelTransform,
} from "../engine/audio-channel-analysis";
import { createAudioBufferFromChannels } from "./preview-audio-test-fixtures";

describe("resolveChannelTransform", () => {
	it.each(["preserve", "average-to-mono"] as const)(
		"skips channel analysis for %s mode",
		(mode) => {
			const buffer = createAudioBufferFromChannels([
				[0.5, 0.5, 0.5, 0.5],
				[0, 0, 0, 0],
			]);
			expect(resolveChannelTransform(buffer, mode)).toEqual({
				analysis: null,
				resolvedMode: mode,
			});
		},
	);

	it.each([
		"use-left-as-mono",
		"use-right-as-mono",
		"duplicate-left-to-stereo",
		"duplicate-right-to-stereo",
	] as const)(
		"analyzes channel activity while preserving explicit %s mode",
		(mode) => {
			const buffer = createAudioBufferFromChannels([
				[0.5, 0.5],
				[0, 0],
			]);
			const result = resolveChannelTransform(buffer, mode);
			expect(result.resolvedMode).toBe(mode);
			expect(result.analysis?.oneSidedStereo).toBe("left-active");
		},
	);

	it("detects left-active and right-active one-sided stereo in auto mode", () => {
		const leftOnly = createAudioBufferFromChannels([
			[0.5, -0.5, 0.5, -0.5],
			[0, 0, 0, 0],
		]);
		const rightOnly = createAudioBufferFromChannels([
			[0, 0, 0, 0],
			[0.4, -0.4, 0.4, -0.4],
		]);

		expect(resolveChannelTransform(leftOnly, "auto-one-sided-stereo")).toEqual({
			analysis: {
				channels: [
					{ peak: 0.5, rms: 0.5 },
					{ peak: 0, rms: 0 },
				],
				oneSidedStereo: "left-active",
			},
			resolvedMode: "use-left-as-mono",
		});

		expect(resolveChannelTransform(rightOnly, "auto-one-sided-stereo")).toEqual(
			{
				analysis: {
					channels: [
						{ peak: 0, rms: 0 },
						{ peak: expect.closeTo(0.4, 6), rms: expect.closeTo(0.4, 6) },
					],
					oneSidedStereo: "right-active",
				},
				resolvedMode: "use-right-as-mono",
			},
		);
	});

	it("applies the 1% relative silence threshold for one-sided stereo detection", () => {
		// Quiet channel at <= 1% of the active channel (0.007 / 0.8 = 0.875%) counts as one-sided.
		const withinRelativeFloor = createAudioBufferFromChannels([
			[0.8, 0.8, 0.8, 0.8],
			[0.007, 0.007, 0.007, 0.007],
		]);
		expect(
			resolveChannelTransform(withinRelativeFloor, "auto-one-sided-stereo")
				.resolvedMode,
		).toBe("use-left-as-mono");

		// Quiet channel above 1% of the active channel preserves stereo.
		const aboveRelativeFloor = createAudioBufferFromChannels([
			[0.8, 0.8, 0.8, 0.8],
			[0.02, 0.02, 0.02, 0.02],
		]);
		expect(
			resolveChannelTransform(aboveRelativeFloor, "auto-one-sided-stereo"),
		).toMatchObject({
			analysis: { oneSidedStereo: null },
			resolvedMode: "preserve",
		});
	});

	it("preserves mono, near-silent noise floors, balanced stereo, and alternating one-sided passages", () => {
		const mono = createAudioBufferFromChannels([[0.5, -0.5, 0.25, -0.25]]);
		expect(resolveChannelTransform(mono, "auto-one-sided-stereo")).toEqual({
			analysis: {
				channels: [{ peak: 0.5, rms: expect.closeTo(0.395285, 5) }],
				oneSidedStereo: null,
			},
			resolvedMode: "preserve",
		});

		// Below both active peak (0.001) and RMS (0.0001) thresholds.
		const nearSilent = createAudioBufferFromChannels([
			[0.00005, -0.00005, 0.00005, -0.00005],
			[0, 0, 0, 0],
		]);
		expect(
			resolveChannelTransform(nearSilent, "auto-one-sided-stereo"),
		).toMatchObject({
			analysis: { oneSidedStereo: null },
			resolvedMode: "preserve",
		});

		const balancedStereo = createAudioBufferFromChannels([
			[0.5, -0.5, 0.5, -0.5],
			[0.4, -0.4, 0.4, -0.4],
		]);
		expect(
			resolveChannelTransform(balancedStereo, "auto-one-sided-stereo"),
		).toMatchObject({
			analysis: { oneSidedStereo: null },
			resolvedMode: "preserve",
		});

		// Alternating left-only then right-only across the whole buffer keeps stereo.
		const alternating = createAudioBufferFromChannels([
			[0.5, 0.5, 0, 0],
			[0, 0, 0.5, 0.5],
		]);
		expect(
			resolveChannelTransform(alternating, "auto-one-sided-stereo"),
		).toMatchObject({
			analysis: { oneSidedStereo: null },
			resolvedMode: "preserve",
		});
	});
});

describe("isChannelActive", () => {
	it("treats channels at or above peak 0.001 or RMS 0.0001 as active", () => {
		expect(isChannelActive({ peak: 0.0009, rms: 0.00009 })).toBe(false);
		expect(isChannelActive({ peak: 0.001, rms: 0 })).toBe(true);
		expect(isChannelActive({ peak: 0, rms: 0.0001 })).toBe(true);
	});
});
