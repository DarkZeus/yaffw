// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultAudioMix } from "@/editor-core/audio-mix";
import type { ReadyMediaAsset } from "@/editor-core/model";
import { PreviewAudioMonitoringProvider } from "./audio/engine/preview-audio-monitoring-provider";
import { PreviewMeteringProvider } from "./audio/meters/preview-metering-provider";
import { AudioPanel } from "./audio/panel/audio-panel";
import { MediaAssetContextPanel } from "./media-asset/panel/media-asset-context";
import { PreviewViewerRegion } from "./preview/regions/preview-viewer-region";
import { SelectionTimeline } from "./selection/timeline/selection-timeline";
import type { VideoStripThumbnailLoader } from "./selection/types/selection-video-strip.types";
import type { WaveformLaneLoader } from "./selection/types/selection-waveform-lanes.types";

afterEach(cleanup);

function createTestAsset(): ReadyMediaAsset {
	return {
		durationUs: 10_000_000,
		frameTiming: {
			analysis: null,
			fps: 30,
			frameDurationUs: 33_333,
			reason: "test",
			source: "estimated",
		},
		id: "asset-inline-test",
		label: "clip.mp4",
		provenance: {
			fileName: "clip.mp4",
			mimeType: "video/mp4",
			sizeBytes: 1024,
		},
		tracks: {
			audio: [
				{
					channels: 2,
					codec: "aac",
					id: "audio-1",
					kind: "audio",
					label: "Main Audio",
					sampleRate: 48_000,
				},
			],
			video: [
				{
					codec: "avc1",
					height: 1080,
					id: "video-1",
					kind: "video",
					label: "Video 1",
					width: 1920,
				},
			],
		},
	};
}

describe("Cut workbench inline editable inputs", () => {
	it("edits per-track audio volume percent inline in AudioPanel", () => {
		const asset = createTestAsset();
		const onVolumeChange = vi.fn();

		render(
			<PreviewAudioMonitoringProvider assetId={asset.id}>
				<PreviewMeteringProvider asset={asset}>
					<AudioPanel
						asset={asset}
						audioMix={createDefaultAudioMix(asset)}
						onAudioTrackVolumePercentChange={onVolumeChange}
					/>
				</PreviewMeteringProvider>
			</PreviewAudioMonitoringProvider>,
		);

		const volumeReadout = screen.getByRole("button", {
			name: "Main Audio track volume value",
		});
		expect(volumeReadout.textContent).toBe("100%");

		fireEvent.click(volumeReadout);
		const input = screen.getByRole("textbox", {
			name: "Main Audio track volume value",
		});
		fireEvent.change(input, { target: { value: "42%" } });
		fireEvent.keyDown(input, { key: "Enter" });

		expect(onVolumeChange).toHaveBeenCalledWith("audio-1", 42);

		// Out-of-range values clamp cleanly via normalizeAudioTrackVolumePercent.
		fireEvent.click(
			screen.getByRole("button", { name: "Main Audio track volume value" }),
		);
		const clampedInput = screen.getByRole("textbox", {
			name: "Main Audio track volume value",
		});
		fireEvent.change(clampedInput, { target: { value: "150" } });
		fireEvent.keyDown(clampedInput, { key: "Enter" });
		expect(onVolumeChange).toHaveBeenLastCalledWith("audio-1", 100);
	});

	it("edits Playhead timecode inline in both PreviewViewerRegion header and PreviewVideoSkin", () => {
		const asset = createTestAsset();
		const onSeek = vi.fn();
		const fullscreenRef = createRef<HTMLDivElement>();

		render(
			<PreviewViewerRegion
				asset={asset}
				canFullscreen={false}
				fullscreenRef={fullscreenRef}
				getPlayheadUs={() => 2_000_000}
				isPlaying={false}
				mediaMuted
				onEnded={vi.fn()}
				onNativePause={vi.fn()}
				onNativePlay={vi.fn()}
				onNativePlaying={vi.fn()}
				onNativeSeeked={vi.fn()}
				onNativeWaiting={vi.fn()}
				onPlayheadSeekRequested={onSeek}
				onRequestFullscreen={vi.fn()}
				onSyncPlayhead={vi.fn()}
				playbackRate={1}
				previewUrl=""
				scrubCanvasRef={createRef<HTMLCanvasElement>()}
				scrubFrameVisible={false}
				subscribePlayheadUs={() => () => {}}
				videoRef={createRef<HTMLVideoElement>()}
			/>,
		);

		fireEvent.click(
			screen.getByRole("button", { name: "Preview playhead time" }),
		);
		const headerInput = screen.getByRole("textbox", {
			name: "Preview playhead time",
		});
		fireEvent.change(headerInput, { target: { value: "00:00:06.500" } });
		fireEvent.keyDown(headerInput, { key: "Enter" });
		expect(onSeek).toHaveBeenNthCalledWith(1, 6_500_000);

		fireEvent.click(screen.getByRole("button", { name: "Seek preview time" }));
		const skinInput = screen.getByRole("textbox", {
			name: "Seek preview time",
		});
		fireEvent.change(skinInput, { target: { value: "15" } });
		fireEvent.keyDown(skinInput, { key: "Enter" });
		expect(onSeek).toHaveBeenNthCalledWith(2, 10_000_000);
	});

	it("edits Selection Start, End, and Duration inline in MediaAssetContextPanel", () => {
		const asset = createTestAsset();
		const onStart = vi.fn();
		const onEnd = vi.fn();
		const onReplace = vi.fn();

		render(
			<MediaAssetContextPanel
				asset={asset}
				onSelectionEndCommitRequested={onEnd}
				onSelectionReplaceRequested={onReplace}
				onSelectionStartCommitRequested={onStart}
				selection={{ startUs: 2_000_000, endUs: 6_000_000 }}
			/>,
		);

		fireEvent.click(
			screen.getByRole("button", { name: "Selection start time" }),
		);
		fireEvent.change(
			screen.getByRole("textbox", { name: "Selection start time" }),
			{ target: { value: "1.5" } },
		);
		fireEvent.keyDown(
			screen.getByRole("textbox", { name: "Selection start time" }),
			{ key: "Enter" },
		);
		expect(onStart).toHaveBeenCalledWith(1_500_000);

		fireEvent.click(screen.getByRole("button", { name: "Selection end time" }));
		fireEvent.change(
			screen.getByRole("textbox", { name: "Selection end time" }),
			{ target: { value: "0:08" } },
		);
		fireEvent.keyDown(
			screen.getByRole("textbox", { name: "Selection end time" }),
			{ key: "Enter" },
		);
		expect(onEnd).toHaveBeenCalledWith(8_000_000);

		fireEvent.click(
			screen.getByRole("button", { name: "Selection duration time" }),
		);
		fireEvent.change(
			screen.getByRole("textbox", { name: "Selection duration time" }),
			{ target: { value: "5" } },
		);
		fireEvent.keyDown(
			screen.getByRole("textbox", { name: "Selection duration time" }),
			{ key: "Enter" },
		);
		expect(onReplace).toHaveBeenCalledWith({
			startUs: 2_000_000,
			endUs: 7_000_000,
		});
	});

	it("edits Selection duration inline in SelectionTimeline header", () => {
		const asset = createTestAsset();
		const onReplace = vi.fn();

		render(
			<PreviewAudioMonitoringProvider assetId={asset.id}>
				<SelectionTimeline
					asset={asset}
					onPlayheadPreviewRequested={vi.fn()}
					onPlayheadSeekRequested={vi.fn()}
					onSelectionEndCommitRequested={vi.fn()}
					onSelectionRangeMoveRequested={vi.fn()}
					onSelectionReplaceRequested={onReplace}
					onSelectionResetRequested={vi.fn()}
					onSelectionStartCommitRequested={vi.fn()}
					selection={{ startUs: 7_000_000, endUs: 9_000_000 }}
					source={new Blob()}
					videoStripThumbnailLoader={vi.fn<VideoStripThumbnailLoader>(
						() => new Promise(() => {}),
					)}
					waveformLaneLoader={vi.fn<WaveformLaneLoader>(
						() => new Promise(() => {}),
					)}
				/>
			</PreviewAudioMonitoringProvider>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Selection duration" }));
		const input = screen.getByRole("textbox", { name: "Selection duration" });
		fireEvent.change(input, { target: { value: "4" } });
		fireEvent.keyDown(input, { key: "Enter" });

		expect(onReplace).toHaveBeenCalledWith({
			startUs: 6_000_000,
			endUs: 10_000_000,
		});
	});

	it("scrubs Playhead live via onPreviewSeek during drag and commits on pointerup", () => {
		const asset = createTestAsset();
		const onPreviewSeek = vi.fn();
		const onSeek = vi.fn();

		render(
			<PreviewViewerRegion
				asset={asset}
				canFullscreen={false}
				fullscreenRef={createRef<HTMLDivElement>()}
				getPlayheadUs={() => 2_000_000}
				isPlaying={false}
				mediaMuted
				onEnded={vi.fn()}
				onNativePause={vi.fn()}
				onNativePlay={vi.fn()}
				onNativePlaying={vi.fn()}
				onNativeSeeked={vi.fn()}
				onNativeWaiting={vi.fn()}
				onPlayheadPreviewRequested={onPreviewSeek}
				onPlayheadSeekRequested={onSeek}
				onRequestFullscreen={vi.fn()}
				onSyncPlayhead={vi.fn()}
				playbackRate={1}
				previewUrl=""
				scrubCanvasRef={createRef<HTMLCanvasElement>()}
				scrubFrameVisible={false}
				subscribePlayheadUs={() => () => {}}
				videoRef={createRef<HTMLVideoElement>()}
			/>,
		);

		const playheadButton = screen.getByRole("button", {
			name: "Preview playhead time",
		});
		fireEvent.pointerDown(playheadButton, {
			button: 0,
			clientX: 200,
			pointerId: 1,
		});
		// 4px threshold + 4px = +100_000us (normal step)
		fireEvent.pointerMove(playheadButton, { clientX: 208, pointerId: 1 });
		expect(onPreviewSeek).toHaveBeenLastCalledWith(2_100_000);
		expect(onSeek).not.toHaveBeenCalled();

		// Shift +4px = +1_000_000us -> 3_100_000us
		fireEvent.pointerMove(playheadButton, {
			clientX: 212,
			pointerId: 1,
			shiftKey: true,
		});
		expect(onPreviewSeek).toHaveBeenLastCalledWith(3_100_000);

		fireEvent.pointerUp(playheadButton, { clientX: 212, pointerId: 1 });
		expect(onSeek).toHaveBeenCalledWith(3_100_000);
	});
});
