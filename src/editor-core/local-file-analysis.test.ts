import { describe, expect, it } from "vitest";
import { analyzeLocalMediaAssetDraft } from "./local-file-analysis";
import { createLocalMediaAssetDraft } from "./local-file-import";

const baseDraft = createLocalMediaAssetDraft(
	{
		name: "voice.wav",
		size: 4096,
		type: "audio/wav",
	},
	{ createDraftId: () => "draft-1" },
);

describe("analyzeLocalMediaAssetDraft", () => {
	it("accepts audio-only files with positive duration as Ready media assets", async () => {
		const result = await analyzeLocalMediaAssetDraft(baseDraft, {
			createAssetId: () => "asset-audio-1",
			inspect: () => ({
				audioTracks: [
					{
						channels: 2,
						codec: "pcm-s16",
						id: "audio-1",
						sampleRate: 48_000,
					},
				],
				durationUs: 5_000_000,
				videoTracks: [],
			}),
		});

		expect(result.status).toBe("ready");
		if (result.status === "ready") {
			expect(result.asset.id).toBe("asset-audio-1");
			expect(result.asset.tracks.video).toEqual([]);
			expect(result.asset.tracks.audio).toHaveLength(1);
			expect(result.selection).toEqual({ endUs: 5_000_000, startUs: 0 });
		}
	});

	it("rejects files with neither video nor audio tracks", async () => {
		const result = await analyzeLocalMediaAssetDraft(baseDraft, {
			inspect: () => ({
				audioTracks: [],
				durationUs: 5_000_000,
				videoTracks: [],
			}),
		});

		expect(result).toEqual({
			failure: {
				message: "This file does not contain a supported video or audio track.",
				technicalDetails: "Analysis did not find any video or audio tracks.",
			},
			status: "unsupported",
		});
	});

	it("rejects unreadable files and non-positive durations", async () => {
		const unreadable = await analyzeLocalMediaAssetDraft(baseDraft, {
			inspect: () => {
				throw new Error("Unsupported container header");
			},
		});
		expect(unreadable).toEqual({
			failure: {
				message: "The media asset could not be read.",
				technicalDetails: "Unsupported container header",
			},
			status: "unsupported",
		});

		const zeroDuration = await analyzeLocalMediaAssetDraft(baseDraft, {
			inspect: () => ({
				audioTracks: [{ id: "audio-1" }],
				durationUs: 0,
				videoTracks: [],
			}),
		});
		expect(zeroDuration.status).toBe("unsupported");
	});
});
