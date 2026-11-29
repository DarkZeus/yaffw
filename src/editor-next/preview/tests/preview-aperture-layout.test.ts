import { describe, expect, it } from "vitest";
import { getPreviewDisplayAspectRatio } from "../layout/preview-aperture-layout";

describe("getPreviewDisplayAspectRatio", () => {
	it("computes width / height from the primary video track", () => {
		expect(
			getPreviewDisplayAspectRatio({
				tracks: {
					audio: [],
					video: [
						{ height: 1080, id: "v1", kind: "video", width: 1920 },
						{ height: 480, id: "v2", kind: "video", width: 640 },
					],
				},
			}),
		).toBeCloseTo(16 / 9, 6);

		expect(
			getPreviewDisplayAspectRatio({
				tracks: {
					audio: [],
					video: [{ height: 1920, id: "v1", kind: "video", width: 1080 }],
				},
			}),
		).toBeCloseTo(9 / 16, 6);

		expect(
			getPreviewDisplayAspectRatio({
				tracks: {
					audio: [],
					video: [{ height: 1080, id: "v1", kind: "video", width: 1080 }],
				},
			}),
		).toBe(1);
	});

	it.each([
		{ label: "no video tracks", video: [] },
		{
			label: "missing dimensions",
			video: [{ id: "v1", kind: "video" as const }],
		},
		{
			label: "zero width",
			video: [{ height: 1080, id: "v1", kind: "video" as const, width: 0 }],
		},
		{
			label: "negative height",
			video: [{ height: -1080, id: "v1", kind: "video" as const, width: 1920 }],
		},
		{
			label: "NaN width",
			video: [
				{ height: 1080, id: "v1", kind: "video" as const, width: Number.NaN },
			],
		},
		{
			label: "infinite height",
			video: [
				{
					height: Number.POSITIVE_INFINITY,
					id: "v1",
					kind: "video" as const,
					width: 1920,
				},
			],
		},
	])("falls back to 16:9 when primary video has $label", ({ video }) => {
		expect(
			getPreviewDisplayAspectRatio({
				tracks: {
					audio: [],
					video,
				},
			}),
		).toBe(16 / 9);
	});
});
