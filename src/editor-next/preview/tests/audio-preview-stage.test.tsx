/* @vitest-environment jsdom */

import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MediaTimeUs, ReadyMediaAsset } from "@/editor-core/model";
import { PreviewAudioMonitoringProvider } from "../../audio/engine/preview-audio-monitoring-provider";
import type { LivePreviewMeteringClock } from "../../audio/meters/preview-metering-live";
import {
	PreviewMeteringProvider,
	type PreviewMeteringSource,
	usePreviewMeteringSource,
} from "../../audio/meters/preview-metering-provider";
import type { PreviewAudioEngineMeterSnapshot } from "../../audio/types/preview-audio-engine.types";
import { MediaAssetContextPanel } from "../../media-asset/panel/media-asset-context";
import { SelectionTimeline } from "../../selection/timeline/selection-timeline";
import type { VideoStripThumbnailLoader } from "../../selection/types/selection-video-strip.types";
import type { WaveformLaneLoader } from "../../selection/types/selection-waveform-lanes.types";
import { usePreviewVideoSource } from "../mse/use-preview-video-source";
import { PreviewViewerRegion } from "../regions/preview-viewer-region";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const audioOnlyAsset: ReadyMediaAsset = {
	durationUs: 125_500_000,
	frameTiming: {
		analysis: null,
		fps: 30,
		frameDurationUs: 33_333,
		reason: "No video track available",
		source: "estimated",
	},
	id: "asset-audio-only",
	label: "interview-master.wav",
	provenance: {
		fileName: "interview-master.wav",
		mimeType: "audio/wav",
		sizeBytes: 24_576_000,
	},
	tracks: {
		audio: [
			{
				channels: 2,
				codec: "pcm-s16",
				id: "audio-1",
				kind: "audio",
				label: "Stereo Mix",
				sampleRate: 48_000,
			},
		],
		video: [],
	},
};

function PreviewMeteringSourceProbe({
	source,
}: {
	source: PreviewMeteringSource;
}) {
	usePreviewMeteringSource(source);
	return null;
}

describe("Cut audio-only preview stage and guards", () => {
	it("renders AudioPreviewStage with title, specs, live timecode, live Master peak meter, and zero <video> elements", () => {
		let currentPlayheadUs: MediaTimeUs = 4_250_000;
		const playheadListeners = new Set<() => void>();
		const clock: LivePreviewMeteringClock = {
			getIsPlaying: () => true,
			getMeteringStatus: () => "ready",
			readMeterSnapshot: (): PreviewAudioEngineMeterSnapshot => ({
				combinedState: {
					channels: [
						{ label: "Left", peak: 0.5 },
						{ label: "Right", peak: 0.25 },
					],
					partial: false,
					status: "ready",
				},
				trackStates: {
					"audio-1": {
						channels: [
							{ label: "Left", peak: 0.5 },
							{ label: "Right", peak: 0.25 },
						],
						status: "ready",
						trackId: "audio-1",
					},
				},
			}),
			subscribeToPlaybackStateChange: () => () => undefined,
		};

		render(
			<PreviewAudioMonitoringProvider assetId={audioOnlyAsset.id}>
				<PreviewMeteringProvider asset={audioOnlyAsset}>
					<PreviewMeteringSourceProbe
						source={{ ...clock, retryTrack: () => undefined }}
					/>
					<PreviewViewerRegion
						asset={audioOnlyAsset}
						canFullscreen
						fullscreenRef={createRef<HTMLDivElement>()}
						getPlayheadUs={() => currentPlayheadUs}
						isPlaying
						mediaMuted={false}
						onEnded={vi.fn()}
						onNativePause={vi.fn()}
						onNativePlay={vi.fn()}
						onNativePlaying={vi.fn()}
						onNativeSeeked={vi.fn()}
						onNativeWaiting={vi.fn()}
						onPlayheadSeekRequested={vi.fn()}
						onRequestFullscreen={vi.fn()}
						onSyncPlayhead={vi.fn()}
						playbackRate={1}
						previewUrl=""
						scrubCanvasRef={createRef<HTMLCanvasElement>()}
						scrubFrameVisible={false}
						subscribePlayheadUs={(listener) => {
							playheadListeners.add(listener);
							return () => {
								playheadListeners.delete(listener);
							};
						}}
						videoRef={createRef<HTMLVideoElement>()}
					/>
				</PreviewMeteringProvider>
			</PreviewAudioMonitoringProvider>,
		);

		expect(document.querySelector("video")).toBeNull();
		expect(screen.queryByTestId("scrub-preview-canvas")).toBeNull();

		const stage = screen.getByTestId("audio-preview-stage");
		expect(within(stage).getByText("interview-master.wav")).toBeTruthy();
		expect(
			within(stage).getByText(/PCM-S16 · 48 kHz · Stereo · 00:02:05\.500/),
		).toBeTruthy();
		expect(screen.getByTestId("audio-stage-timecode").textContent).toBe(
			"00:00:04.250",
		);
		expect(screen.getByTestId("audio-stage-master-peak").textContent).toMatch(
			/-6\.0 dBFS/,
		);

		const meter = within(stage).getByLabelText("Audio stage master meter");
		expect(meter.getAttribute("data-state")).toBe("ready");
		expect(
			Number(
				within(meter)
					.getByRole("meter", { name: "Left level" })
					.getAttribute("aria-valuenow"),
			),
		).toBeCloseTo(-6.02, 1);

		const fullscreenButton = screen.getByRole("button", {
			name: "Open fullscreen preview",
		}) as HTMLButtonElement;
		expect(fullscreenButton.disabled).toBe(true);

		act(() => {
			currentPlayheadUs = 62_125_000;
			for (const listener of playheadListeners) listener();
		});
		expect(screen.getByTestId("audio-stage-timecode").textContent).toBe(
			"00:01:02.125",
		);
	});

	it("skips object URL and MSE source setup in usePreviewVideoSource for audio-only assets", () => {
		const createObjectURLSpy = vi
			.spyOn(URL, "createObjectURL")
			.mockReturnValue("blob:should-not-create");
		const fakeVideo = document.createElement("video");
		let url = "";

		function Harness() {
			const preview = usePreviewVideoSource({
				asset: audioOnlyAsset,
				file: new Blob(["audio"], { type: "audio/wav" }),
				video: fakeVideo,
			});
			url = preview.url;
			return null;
		}

		render(<Harness />);
		expect(url).toBe("");
		expect(createObjectURLSpy).not.toHaveBeenCalled();
	});

	it("guards MediaAssetContextPanel cleanly when video tracks are empty", () => {
		render(
			<MediaAssetContextPanel
				asset={audioOnlyAsset}
				selection={{ endUs: audioOnlyAsset.durationUs, startUs: 0 }}
			/>,
		);

		expect(screen.getByText("PCM-S16")).toBeTruthy();
		expect(screen.queryByText(/UNKNOWN \/ PCM-S16/i)).toBeNull();
		expect(screen.queryByText("Frames")).toBeNull();
		expect(screen.getByText("Audio")).toBeTruthy();

		const details = screen.getByLabelText(
			"Media analysis",
		) as HTMLDetailsElement;
		details.open = true;
		fireEvent(details, new Event("toggle"));
		expect(screen.queryByLabelText("Video facts")).toBeNull();
		expect(screen.queryByLabelText("Frame timing analysis")).toBeNull();
		expect(screen.getByLabelText("Audio facts")).toBeTruthy();
	});

	it("skips video thumbnail strip rendering and loader calls in SelectionTimeline for audio-only assets", () => {
		const videoStripThumbnailLoader = vi.fn<VideoStripThumbnailLoader>(
			() => new Promise(() => {}),
		);
		const waveformLaneLoader = vi.fn<WaveformLaneLoader>(
			() => new Promise(() => {}),
		);

		render(
			<PreviewAudioMonitoringProvider assetId={audioOnlyAsset.id}>
				<SelectionTimeline
					asset={audioOnlyAsset}
					onPlayheadPreviewRequested={vi.fn()}
					onPlayheadSeekRequested={vi.fn()}
					onSelectionEndCommitRequested={vi.fn()}
					onSelectionRangeMoveRequested={vi.fn()}
					onSelectionResetRequested={vi.fn()}
					onSelectionStartCommitRequested={vi.fn()}
					selection={{ endUs: audioOnlyAsset.durationUs, startUs: 0 }}
					source={new Blob(["audio"])}
					videoStripThumbnailLoader={videoStripThumbnailLoader}
					waveformLaneLoader={waveformLaneLoader}
				/>
			</PreviewAudioMonitoringProvider>,
		);

		expect(screen.queryByLabelText("Seek video thumbnail strip")).toBeNull();
		expect(screen.queryByText("Frames unavailable")).toBeNull();
		expect(videoStripThumbnailLoader).not.toHaveBeenCalled();
	});
});
