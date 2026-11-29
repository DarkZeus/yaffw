import { describe, expect, it } from "vitest";
import {
	centeredTimelineScrollLeft,
	clampTimelineZoom,
	clientXToMediaDelta,
	clientXToMediaTime,
	createSelectionTimelineMarkers,
	MAXIMUM_TIMELINE_ZOOM,
	MINIMUM_TIMELINE_ZOOM,
	mediaTimeToPercent,
	selectionBoundaryTrackStyle,
} from "../timeline/selection-timeline-geometry";

describe("createSelectionTimelineMarkers", () => {
	it("builds evenly spaced markers with start, middle, and end placements", () => {
		expect(createSelectionTimelineMarkers(10_000_000, 1)).toEqual([
			{ percent: 0, placement: "start", timeUs: 0 },
			{ percent: 25, placement: "middle", timeUs: 2_500_000 },
			{ percent: 50, placement: "middle", timeUs: 5_000_000 },
			{ percent: 75, placement: "middle", timeUs: 7_500_000 },
			{ percent: 100, placement: "end", timeUs: 10_000_000 },
		]);
	});

	it("scales marker count with zoom and clamps between 5 and 17", () => {
		expect(createSelectionTimelineMarkers(12_000_000, 0)).toHaveLength(5);
		expect(createSelectionTimelineMarkers(12_000_000, 2)).toHaveLength(8);
		expect(createSelectionTimelineMarkers(12_000_000, 4)).toHaveLength(14);
		expect(createSelectionTimelineMarkers(12_000_000, 10)).toHaveLength(17);
	});

	it("handles zero duration and rounds non-integer marker timestamps", () => {
		const zeroMarkers = createSelectionTimelineMarkers(0, 1);
		expect(zeroMarkers.map((marker) => marker.timeUs)).toEqual([0, 0, 0, 0, 0]);

		const roundedMarkers = createSelectionTimelineMarkers(10, 1);
		expect(roundedMarkers.map((marker) => marker.timeUs)).toEqual([
			0, 3, 5, 8, 10,
		]);
	});
});

describe("clientXToMediaTime", () => {
	const trackGeometry = { leftPx: 100, widthPx: 400 };

	it("maps pointer x-positions proportionally and clamps to track bounds", () => {
		expect(
			clientXToMediaTime({ clientX: 100, durationUs: 10_000, trackGeometry }),
		).toBe(0);
		expect(
			clientXToMediaTime({ clientX: 300, durationUs: 10_000, trackGeometry }),
		).toBe(5_000);
		expect(
			clientXToMediaTime({ clientX: 500, durationUs: 10_000, trackGeometry }),
		).toBe(10_000);
		expect(
			clientXToMediaTime({ clientX: 25, durationUs: 10_000, trackGeometry }),
		).toBe(0);
		expect(
			clientXToMediaTime({ clientX: 900, durationUs: 10_000, trackGeometry }),
		).toBe(10_000);
	});

	it("rounds fractional microseconds and returns 0 for invalid inputs", () => {
		expect(
			clientXToMediaTime({
				clientX: 101,
				durationUs: 1_000,
				trackGeometry: { leftPx: 100, widthPx: 3 },
			}),
		).toBe(333);
		expect(
			clientXToMediaTime({
				clientX: 250,
				durationUs: 10_000,
				trackGeometry: null,
			}),
		).toBe(0);
		expect(
			clientXToMediaTime({
				clientX: 250,
				durationUs: 10_000,
				trackGeometry: { leftPx: 100, widthPx: 0 },
			}),
		).toBe(0);
		expect(
			clientXToMediaTime({
				clientX: 250,
				durationUs: 10_000,
				trackGeometry: { leftPx: 100, widthPx: -50 },
			}),
		).toBe(0);
		expect(
			clientXToMediaTime({
				clientX: Number.NaN,
				durationUs: 10_000,
				trackGeometry,
			}),
		).toBe(0);
		expect(
			clientXToMediaTime({
				clientX: Number.POSITIVE_INFINITY,
				durationUs: 10_000,
				trackGeometry,
			}),
		).toBe(0);
		expect(
			clientXToMediaTime({ clientX: 300, durationUs: 0, trackGeometry }),
		).toBe(0);
	});
});

describe("clientXToMediaDelta", () => {
	const trackGeometry = { leftPx: 50, widthPx: 400 };

	it("converts signed horizontal pointer movement to rounded media deltas", () => {
		expect(
			clientXToMediaDelta({
				clientX: 250,
				durationUs: 8_000,
				startClientX: 150,
				trackGeometry,
			}),
		).toBe(2_000);
		expect(
			clientXToMediaDelta({
				clientX: 50,
				durationUs: 8_000,
				startClientX: 150,
				trackGeometry,
			}),
		).toBe(-2_000);
		expect(
			clientXToMediaDelta({
				clientX: 101,
				durationUs: 1_000,
				startClientX: 100,
				trackGeometry: { leftPx: 0, widthPx: 3 },
			}),
		).toBe(333);
	});

	it("returns 0 when geometry is missing, width is non-positive, or coordinates are non-finite", () => {
		expect(
			clientXToMediaDelta({
				clientX: 200,
				durationUs: 8_000,
				startClientX: 100,
				trackGeometry: null,
			}),
		).toBe(0);
		expect(
			clientXToMediaDelta({
				clientX: 200,
				durationUs: 8_000,
				startClientX: 100,
				trackGeometry: { leftPx: 0, widthPx: 0 },
			}),
		).toBe(0);
		expect(
			clientXToMediaDelta({
				clientX: Number.NaN,
				durationUs: 8_000,
				startClientX: 100,
				trackGeometry,
			}),
		).toBe(0);
		expect(
			clientXToMediaDelta({
				clientX: 200,
				durationUs: 8_000,
				startClientX: Number.NEGATIVE_INFINITY,
				trackGeometry,
			}),
		).toBe(0);
		expect(
			clientXToMediaDelta({
				clientX: 200,
				durationUs: 0,
				startClientX: 100,
				trackGeometry,
			}),
		).toBe(0);
	});
});

describe("mediaTimeToPercent", () => {
	it("converts media time to percentage and clamps within 0..100", () => {
		expect(mediaTimeToPercent(0, 10_000)).toBe(0);
		expect(mediaTimeToPercent(2_500, 10_000)).toBe(25);
		expect(mediaTimeToPercent(10_000, 10_000)).toBe(100);
		expect(mediaTimeToPercent(-500, 10_000)).toBe(0);
		expect(mediaTimeToPercent(15_000, 10_000)).toBe(100);
	});

	it("returns 0 when duration is zero or negative", () => {
		expect(mediaTimeToPercent(5_000, 0)).toBe(0);
		expect(mediaTimeToPercent(5_000, -100)).toBe(0);
	});
});

describe("centeredTimelineScrollLeft", () => {
	it("centers the playhead in the viewport and clamps at 0 and maxScrollLeft", () => {
		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 0,
				maxScrollLeft: 1_200,
				playheadPercent: 50,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBe(600);

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 200,
				maxScrollLeft: 1_200,
				playheadPercent: 5,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBe(0);

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 200,
				maxScrollLeft: 1_200,
				playheadPercent: 98,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBe(1_200);

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 500,
				maxScrollLeft: 1_200,
				playheadPercent: -10,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBe(0);

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 500,
				maxScrollLeft: 1_200,
				playheadPercent: 140,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBe(1_200);
	});

	it("returns null when scroll delta is below tolerance and scrolls when at or above tolerance", () => {
		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 599.6,
				maxScrollLeft: 1_200,
				playheadPercent: 50,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBeNull();

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 599.5,
				maxScrollLeft: 1_200,
				playheadPercent: 50,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBe(600);

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 595,
				maxScrollLeft: 1_200,
				playheadPercent: 50,
				tolerancePx: 10,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBeNull();
	});

	it("returns null when scrollable range, track width, or viewport width is non-positive", () => {
		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 0,
				maxScrollLeft: 0,
				playheadPercent: 50,
				trackWidthPx: 1_600,
				viewportWidthPx: 400,
			}),
		).toBeNull();

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 0,
				maxScrollLeft: 1_200,
				playheadPercent: 50,
				trackWidthPx: 0,
				viewportWidthPx: 400,
			}),
		).toBeNull();

		expect(
			centeredTimelineScrollLeft({
				currentScrollLeft: 0,
				maxScrollLeft: 1_200,
				playheadPercent: 50,
				trackWidthPx: 1_600,
				viewportWidthPx: 0,
			}),
		).toBeNull();
	});
});

describe("clampTimelineZoom and selectionBoundaryTrackStyle", () => {
	it("clamps timeline zoom to the supported range", () => {
		expect(clampTimelineZoom(0.25)).toBe(MINIMUM_TIMELINE_ZOOM);
		expect(clampTimelineZoom(2.5)).toBe(2.5);
		expect(clampTimelineZoom(9)).toBe(MAXIMUM_TIMELINE_ZOOM);
	});

	it("formats selection boundary percentages as cqw CSS custom properties", () => {
		expect(selectionBoundaryTrackStyle(12.5, 87.5)).toEqual({
			"--selection-start-position": "12.5cqw",
			"--selection-end-position": "87.5cqw",
		});
	});
});
