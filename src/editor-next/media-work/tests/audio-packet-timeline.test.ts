import { describe, expect, it } from "vitest";
import {
	AudioPacketTimeline,
	DecodedAudioTimestampProjector,
	audioPacketDurationsMaySpanGaps,
} from "../adapters/audio-packet-timeline";

describe("AudioPacketTimeline", () => {
	it("uses observed compressed packet cadence for the final unknown packet", () => {
		const timeline = createTimeline(true, [
			[0, 0.02],
			[0.02, 0],
		]);
		expect(timeline.presentedRanges()).toEqual([
			{ startSeconds: 0, endSeconds: 0.02 },
			{ startSeconds: 0.02, endSeconds: 0.04 },
		]);
	});
	it("keeps zero-duration AAC packets at Matroska cluster boundaries occupied", () => {
		const duration = 1024 / 48_000;
		const timeline = createTimeline(
			true,
			Array.from({ length: 470 }, (_, index) => [
				Math.round(index * duration * 1000) / 1000,
				index > 0 && index % 47 === 0
					? 0
					: Math.round((index + 1) * duration * 1000) / 1000 -
						Math.round(index * duration * 1000) / 1000,
			]),
		);
		expect(timeline.gaps()).toEqual([]);
		const projector = new DecodedAudioTimestampProjector(0);
		for (let index = 0; index < 470; index++) {
			const timestamp = index * duration;
			expect(projector.project(timestamp, duration, timeline)).toBe(timestamp);
		}
	});

	it("ignores sub-tick rounding jitter from Matroska DefaultDuration at cluster boundaries", () => {
		const exactDuration = 1024 / 48_000;
		const defaultDurationSeconds = 21_333_333 / 1_000_000_000;
		const makeMatroskaTrack = (clusterOffset: number) =>
			createTimeline(
				true,
				Array.from({ length: 470 }, (_, index) => {
					const start = Math.floor(index * exactDuration * 1000) / 1000;
					const next = Math.floor((index + 1) * exactDuration * 1000) / 1000;
					const isClusterEnd = index > 0 && (index + clusterOffset) % 47 === 0;
					return [
						start,
						isClusterEnd ? defaultDurationSeconds : next - start,
					] as [number, number];
				}),
				1000,
			);

		const track0 = makeMatroskaTrack(0);
		const track1 = makeMatroskaTrack(1);
		expect(track0.gaps()).toEqual([]);
		expect(track1.gaps()).toEqual([]);

		// Both tracks must project identical timestamps despite staggered cluster boundaries.
		const projector0 = new DecodedAudioTimestampProjector(2);
		const projector1 = new DecodedAudioTimestampProjector(2);
		for (let index = 93; index < 380; index++) {
			const decodedTs = 1.941 + (index - 91) * exactDuration;
			expect(projector0.project(decodedTs, exactDuration, track0)).toBeCloseTo(
				projector1.project(decodedTs, exactDuration, track1),
				9,
			);
		}
	});

	it("still detects real gaps on coarse-timescale Matroska tracks", () => {
		const timeline = createTimeline(
			true,
			[
				[0, 0.021],
				[0.021, 21_333_333 / 1_000_000_000],
				[0.142, 0.021],
			],
			1000,
		);
		expect(timeline.gaps()).toEqual([
			{
				startSeconds: expect.closeTo(0.021 + 21_333_333 / 1_000_000_000, 9),
				endSeconds: 0.142,
			},
		]);
	});

	it("still detects a real gap after a zero-duration compressed packet", () => {
		const timeline = createTimeline(true, [
			[0, 0.02],
			[0.02, 0],
			[1.04, 0.02],
		]);
		expect(timeline.gaps()).toEqual([
			{ startSeconds: expect.closeTo(0.04, 9), endSeconds: 1.04 },
		]);
	});

	it("does not infer variable-length PCM data from an unknown packet duration", () => {
		const timeline = createTimeline(false, [
			[0, 0.02],
			[0.02, 0],
			[1.04, 0.02],
		]);
		expect(timeline.presentedRanges()[1]).toEqual({
			startSeconds: 0.02,
			endSeconds: 0.02,
		});
	});
	it("splits a compressed-audio packet whose inferred duration spans a gap", () => {
		const timeline = createTimeline(true, [
			[0, 0.02],
			[0.02, 0.02],
			[0.04, 1.02],
			[1.06, 0.02],
		]);

		expect(timeline.gaps()).toEqual([{ endSeconds: 1.06, startSeconds: 0.06 }]);
	});

	it("finds the gap from a gap-spanning packet and the one after it", () => {
		const timeline = createTimeline(true, [
			[2.014, 1.022],
			[3.036, 0.02],
		]);

		expect(timeline.gaps()).toEqual([
			{ endSeconds: 3.036, startSeconds: expect.closeTo(2.034, 9) },
		]);
	});

	it("keeps Vorbis-style long and short blocks contiguous", () => {
		const long = 2048 / 44_100;
		const short = 256 / 44_100;
		const transition = 1152 / 44_100;
		const durations = [long, long, transition, short, short, transition, long];
		let startSeconds = 0;
		const timeline = createTimeline(
			true,
			durations.map((duration) => {
				const range: [number, number] = [startSeconds, duration];
				startSeconds += duration;
				return range;
			}),
		);

		expect(timeline.gaps()).toEqual([]);
	});

	it.each([
		{ expected: 0.04, label: "inside the gap", preRoll: 0, start: 0.5 },
		{
			expected: 0.04,
			label: "after it within pre-roll",
			preRoll: 0.4,
			start: 1.2,
		},
		{
			expected: 1.5,
			label: "after it beyond pre-roll",
			preRoll: 0.4,
			start: 1.5,
		},
		{ expected: 0.03, label: "before it", preRoll: 0.4, start: 0.03 },
	])(
		"starts decoding before a gap the pre-roll would cross when starting $label",
		({ expected, preRoll, start }) => {
			const timeline = createTimeline(true, [
				[0, 0.02],
				[0.02, 0.02],
				[0.04, 1.02],
				[1.06, 0.02],
				[1.08, 0.02],
			]);

			expect(timeline.decodeStartFor(start, preRoll)).toBe(expected);
		},
	);

	it("leaves only PCM codecs and unknown codecs at their declared durations", () => {
		expect(audioPacketDurationsMaySpanGaps("aac")).toBe(true);
		expect(audioPacketDurationsMaySpanGaps("opus")).toBe(true);
		expect(audioPacketDurationsMaySpanGaps("pcm-s16")).toBe(false);
		expect(audioPacketDurationsMaySpanGaps("ulaw")).toBe(false);
		expect(audioPacketDurationsMaySpanGaps(null)).toBe(false);
	});

	it("trusts declared durations for PCM-style packets", () => {
		const timeline = createTimeline(false, [
			[0, 0.02],
			[0.02, 1.02],
			[1.04, 0.02],
		]);

		expect(timeline.gaps()).toEqual([]);
		expect(timeline.presentedRanges()).toEqual(timeline.declaredRanges());
	});

	it("sorts out-of-order packets and evicts old durations past the 64-packet ring buffer", () => {
		const timeline = new AudioPacketTimeline({
			packetDurationsMaySpanGaps: true,
			sampleRate: 48_000,
		});
		// Seed 40 short packets followed by 64 longer packets so the 64-slot ring
		// buffer only retains the newer 0.04s cadence.
		let cursor = 0;
		for (let i = 0; i < 40; i += 1) {
			timeline.add({ startSeconds: cursor, endSeconds: cursor + 0.02 });
			cursor += 0.02;
		}
		for (let i = 0; i < 64; i += 1) {
			timeline.add({ startSeconds: cursor, endSeconds: cursor + 0.04 });
			cursor += 0.04;
		}
		// Add an out-of-order packet and a gap-spanning packet using the new 0.04s median.
		timeline.add({ startSeconds: cursor + 1, endSeconds: cursor + 1.04 });
		timeline.add({ startSeconds: cursor, endSeconds: cursor + 1 });
		timeline.sort();

		expect(timeline.gaps()).toEqual([
			{
				startSeconds: expect.closeTo(cursor + 0.04, 9),
				endSeconds: expect.closeTo(cursor + 1, 9),
			},
		]);
	});
});

function createTimeline(
	packetDurationsMaySpanGaps: boolean,
	packets: Array<[startSeconds: number, durationSeconds: number]>,
	timeResolution?: number,
) {
	const timeline = new AudioPacketTimeline({
		packetDurationsMaySpanGaps,
		sampleRate: 48_000,
		timeResolution,
	});
	for (const [startSeconds, durationSeconds] of packets) {
		timeline.add({ endSeconds: startSeconds + durationSeconds, startSeconds });
	}
	timeline.sort();
	return timeline;
}
