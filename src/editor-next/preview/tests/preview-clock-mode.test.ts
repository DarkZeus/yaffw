import { describe, expect, it, vi } from "vitest";
import { type ReadyMediaAsset, isAudioOnlyAsset } from "@/editor-core/model";
import type { PreviewAudioResourcesState } from "../../audio/engine/use-preview-audio-resources";
import { resolvePreviewClockMode } from "../transport/preview-clock-mode";

const assetWithAudio: ReadyMediaAsset = {
	durationUs: 12_000_000,
	frameTiming: {
		analysis: {
			averageFrameRate: 30,
			frameRateIsConstant: true,
			maxFrameRate: 30,
			medianFrameRate: 30,
			minFrameRate: 30,
			probedPacketCount: 120,
			underlyingFrameRate: 30,
		},
		fps: 30,
		frameDurationUs: 33_333,
		source: "known",
	},
	id: "asset-1",
	label: "clip.mp4",
	provenance: {
		fileName: "clip.mp4",
		mimeType: "video/mp4",
		sizeBytes: 1_024,
	},
	tracks: {
		audio: [{ codec: "aac", id: "audio-1", kind: "audio", label: "Voice" }],
		video: [{ id: "video-1", kind: "video" }],
	},
};

const videoOnlyAsset: ReadyMediaAsset = {
	...assetWithAudio,
	tracks: {
		...assetWithAudio.tracks,
		audio: [],
	},
};

const audioOnlyAsset: ReadyMediaAsset = {
	...assetWithAudio,
	label: "voice.wav",
	provenance: {
		fileName: "voice.wav",
		mimeType: "audio/wav",
		sizeBytes: 1_024,
	},
	tracks: {
		audio: assetWithAudio.tracks.audio,
		video: [],
	},
};

const readyResources: PreviewAudioResourcesState = {
	provider: {
		dispose: vi.fn(async () => {}),
		durationSeconds: 12,
		getTrackMetadata: () => ({ numberOfChannels: 2 }),
		openGeneration: vi.fn(),
		trackIds: ["audio-1"],
	},
	resources: [{ numberOfChannels: 2, trackId: "audio-1" }],
	status: "ready",
};

describe("resolvePreviewClockMode", () => {
	it.each([
		{
			input: {
				asset: videoOnlyAsset,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			},
			label: "asset has no audio tracks",
		},
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: false,
				previewAudioResources: readyResources,
			},
			label: "audio preview transport is unsupported",
		},
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: { status: "failed" } as const,
			},
			label: "preview audio resources failed",
		},
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioMonitoringFailed: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			},
			label: "audio monitoring failed",
		},
	])("returns native-video when $label", ({ input }) => {
		expect(resolvePreviewClockMode(input)).toBe("native-video");
	});

	it("returns audio-master only when resources are ready with tracks and monitoring is established", () => {
		expect(
			resolvePreviewClockMode({
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			}),
		).toBe("audio-master");
	});

	it.each([
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: false,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			},
			label: "monitoring is not yet established",
		},
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: {
					preparingTrackIds: new Set(["audio-1"]),
					status: "loading",
				} as const,
			},
			label: "resources are still loading",
		},
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: { status: "disabled" } as const,
			},
			label: "resources are disabled",
		},
		{
			input: {
				asset: assetWithAudio,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: {
					...readyResources,
					resources: [],
				},
			},
			label: "ready resources list is empty",
		},
	])("returns audio-master-pending when $label", ({ input }) => {
		expect(resolvePreviewClockMode(input)).toBe("audio-master-pending");
	});

	it("identifies audio-only assets and never falls back to native-video", () => {
		expect(isAudioOnlyAsset(audioOnlyAsset)).toBe(true);
		expect(isAudioOnlyAsset(assetWithAudio)).toBe(false);
		expect(isAudioOnlyAsset(videoOnlyAsset)).toBe(false);

		expect(
			resolvePreviewClockMode({
				asset: audioOnlyAsset,
				audioMonitoringEstablished: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			}),
		).toBe("audio-master");

		expect(
			resolvePreviewClockMode({
				asset: audioOnlyAsset,
				audioMonitoringEstablished: false,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			}),
		).toBe("audio-master-pending");

		expect(
			resolvePreviewClockMode({
				asset: audioOnlyAsset,
				audioMonitoringEstablished: false,
				audioMonitoringFailed: true,
				audioPreviewTransportSupported: true,
				previewAudioResources: readyResources,
			}),
		).toBe("audio-master");

		expect(
			resolvePreviewClockMode({
				asset: audioOnlyAsset,
				audioMonitoringEstablished: false,
				audioPreviewTransportSupported: true,
				previewAudioResources: { status: "failed" },
			}),
		).toBe("audio-master");
	});
});
