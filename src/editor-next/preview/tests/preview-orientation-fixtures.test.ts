import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { MediaAssetDraft } from "@/editor-core/model";
import { inspectBrowserLocalMediaAssetDraft } from "../../media-asset/adapters/browser-local-asset-analyzer";
import { getPreviewDisplayAspectRatio } from "../layout/preview-aperture-layout";

const PREVIEW_ORIENTATION_FIXTURES = [
	{
		displayDimensions: { height: 160, width: 90 },
		fileName: "rotation-0.mp4",
		id: "preview-rotation-0",
		rotationDegrees: 0,
	},
	{
		displayDimensions: { height: 160, width: 90 },
		fileName: "rotation-90.mp4",
		id: "preview-rotation-90",
		rotationDegrees: 90,
	},
	{
		displayDimensions: { height: 160, width: 90 },
		fileName: "rotation-180.mp4",
		id: "preview-rotation-180",
		rotationDegrees: 180,
	},
	{
		displayDimensions: { height: 160, width: 90 },
		fileName: "rotation-270.mp4",
		id: "preview-rotation-270",
		rotationDegrees: 270,
	},
] as const;

describe("Preview orientation fixtures", () => {
	it("preserves container rotation as analyzed display dimensions", async () => {
		for (const fixture of PREVIEW_ORIENTATION_FIXTURES) {
			const fixtureUrl = new URL(
				`./fixtures/${fixture.fileName}`,
				import.meta.url,
			);
			const bytes = await readFile(fixtureUrl);
			const source = new File([bytes], `${fixture.id}.mp4`, {
				type: "video/mp4",
			});
			const draft = {
				id: fixture.id,
				kind: "local-file",
				label: source.name,
				provenance: {
					fileName: source.name,
					mimeType: source.type,
					sizeBytes: source.size,
				},
				source,
			} satisfies MediaAssetDraft;

			const inspection = await inspectBrowserLocalMediaAssetDraft(draft, {});
			const primaryVideoTrack = inspection.videoTracks[0];

			expect(primaryVideoTrack, fixture.id).toMatchObject(
				fixture.displayDimensions,
			);
			expect(
				getPreviewDisplayAspectRatio({
					tracks: {
						audio: [],
						video: primaryVideoTrack
							? [{ ...primaryVideoTrack, kind: "video" }]
							: [],
					},
				}),
				fixture.id,
			).toBe(
				fixture.displayDimensions.width / fixture.displayDimensions.height,
			);
		}
	});
});
