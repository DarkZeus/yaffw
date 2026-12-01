/* @vitest-environment jsdom */

import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAudioMix } from "@/editor-core/audio-mix";
import { PreviewAudioMonitoringProvider } from "../engine/preview-audio-monitoring-provider";
import type { LivePreviewMeteringClock } from "../meters/preview-metering-live";
import {
	PreviewMeteringProvider,
	type PreviewMeteringSource,
	usePreviewMeteringSource,
} from "../meters/preview-metering-provider";
import { AudioPanel } from "../panel/audio-panel";
import type { PreviewAudioEngineMeterSnapshot } from "../types/preview-audio-engine.types";
import { createReadyAudioAsset } from "./preview-audio-test-fixtures";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("AudioPanel live metering", () => {
	it("updates live meter aria-valuenow on metering timer ticks", () => {
		let voicePeak = 0.25;
		const audioMix = createDefaultAudioMix(readyAsset);
		const clock = createMeteringClock(() =>
			createMeterSnapshot({
				combinedPeaks: [voicePeak, voicePeak],
				trackPeaks: {
					"audio-desktop": [0.1, 0.1],
					"audio-voice": [voicePeak, voicePeak],
				},
			}),
		);

		render(
			<PreviewAudioMonitoringProvider assetId={readyAsset.id}>
				<PreviewMeteringProvider asset={readyAsset}>
					<PreviewMeteringSourceProbe
						source={{ ...clock, retryTrack: () => undefined }}
					/>
					<AudioPanel
						asset={readyAsset}
						audioMix={audioMix}
						onAudioTrackIncludedChange={() => {}}
						onAudioTrackVolumePercentChange={() => {}}
					/>
				</PreviewMeteringProvider>
			</PreviewAudioMonitoringProvider>,
		);

		const voiceMeter = screen.getByLabelText("Voice preview meter");

		expect(
			Number(
				within(voiceMeter)
					.getByRole("meter", { name: "Left level" })
					.getAttribute("aria-valuenow"),
			),
		).toBeCloseTo(-12.04, 2);

		voicePeak = 1;
		act(() => {
			vi.advanceTimersByTime(50);
		});
		act(() => {
			vi.advanceTimersByTime(16);
		});

		const updatedLeftPeakDb = Number(
			within(voiceMeter)
				.getByRole("meter", { name: "Left level" })
				.getAttribute("aria-valuenow"),
		);
		expect(updatedLeftPeakDb).toBeGreaterThan(-8);
		expect(updatedLeftPeakDb).not.toBeCloseTo(-12.04, 2);
	});

	it("does not sample meters while no AudioPanel consumer is mounted", () => {
		const readMeterSnapshot = vi.fn(() =>
			createMeterSnapshot({
				combinedPeaks: [0.5, 0.5],
				trackPeaks: {
					"audio-desktop": [0.1, 0.1],
					"audio-voice": [0.5, 0.5],
				},
			}),
		);
		const clock = createMeteringClock(readMeterSnapshot);
		const audioMix = createDefaultAudioMix(readyAsset);

		const { rerender } = render(
			<PreviewAudioMonitoringProvider assetId={readyAsset.id}>
				<PreviewMeteringProvider asset={readyAsset}>
					<PreviewMeteringSourceProbe
						source={{ ...clock, retryTrack: () => undefined }}
					/>
				</PreviewMeteringProvider>
			</PreviewAudioMonitoringProvider>,
		);

		act(() => {
			vi.advanceTimersByTime(500);
		});
		expect(readMeterSnapshot).not.toHaveBeenCalled();

		rerender(
			<PreviewAudioMonitoringProvider assetId={readyAsset.id}>
				<PreviewMeteringProvider asset={readyAsset}>
					<PreviewMeteringSourceProbe
						source={{ ...clock, retryTrack: () => undefined }}
					/>
					<AudioPanel asset={readyAsset} audioMix={audioMix} />
				</PreviewMeteringProvider>
			</PreviewAudioMonitoringProvider>,
		);
		expect(readMeterSnapshot).toHaveBeenCalled();
	});

	it("renders unavailable meters instead of fake static levels when uncontrolled", () => {
		const audioMix = createDefaultAudioMix(readyAsset);
		render(
			<PreviewAudioMonitoringProvider assetId={readyAsset.id}>
				<AudioPanel asset={readyAsset} audioMix={audioMix} />
			</PreviewAudioMonitoringProvider>,
		);

		expect(
			screen.getByLabelText("Voice preview meter").getAttribute("data-state"),
		).toBe("unavailable");
		expect(
			screen.getByLabelText("Master output meter").getAttribute("data-state"),
		).toBe("unavailable");
		expect(screen.queryByRole("meter")).toBeNull();
	});

	it("supports 0–200% track volume fader with 100% unity detent and double-click/click unity reset", () => {
		const audioMix = createDefaultAudioMix(readyAsset);
		audioMix.tracks["audio-voice"] = {
			...audioMix.tracks["audio-voice"]!,
			volumePercent: 150,
		};
		const onVolumeChange = vi.fn();

		render(
			<PreviewAudioMonitoringProvider assetId={readyAsset.id}>
				<AudioPanel
					asset={readyAsset}
					audioMix={audioMix}
					onAudioTrackVolumePercentChange={onVolumeChange}
				/>
			</PreviewAudioMonitoringProvider>,
		);

		const voiceStrip = screen.getByLabelText("Audio track strip Voice");
		const slider = within(voiceStrip).getByRole("slider", {
			name: "Voice track volume",
		}) as HTMLInputElement;
		expect(slider.min).toBe("0");
		expect(slider.max).toBe("200");
		expect(slider.value).toBe("150");
		expect(slider.getAttribute("aria-valuetext")).toBe("150%");
		expect(
			within(voiceStrip).getByTestId("track-volume-unity-detent"),
		).toBeTruthy();
		expect(
			within(voiceStrip).getByRole("button", {
				name: "Voice track volume value",
			}).textContent,
		).toBe("150%");

		fireEvent.change(slider, { target: { value: "200" } });
		expect(onVolumeChange).toHaveBeenCalledWith("audio-voice", 200);

		fireEvent.doubleClick(slider);
		expect(onVolumeChange).toHaveBeenLastCalledWith("audio-voice", 100);

		onVolumeChange.mockClear();
		fireEvent.click(
			within(voiceStrip).getByRole("button", {
				name: "Reset Voice track volume to 100%",
			}),
		);
		expect(onVolumeChange).toHaveBeenCalledWith("audio-voice", 100);
	});
});

const readyAsset = createReadyAudioAsset({
	audioTracks: [
		{
			channels: 2,
			codec: "aac",
			id: "audio-voice",
			kind: "audio",
			label: "Voice",
			language: "eng",
			sampleRate: 48_000,
		},
		{
			channels: 2,
			codec: "aac",
			id: "audio-desktop",
			kind: "audio",
			label: "Desktop",
			language: "und",
			sampleRate: 48_000,
		},
	],
	id: "asset-with-audio",
	label: "with-audio.mp4",
});

function createMeteringClock(
	readMeterSnapshot: () => PreviewAudioEngineMeterSnapshot,
): LivePreviewMeteringClock {
	return {
		getIsPlaying: () => true,
		getMeteringStatus: () => "ready",
		readMeterSnapshot,
		subscribeToPlaybackStateChange: () => () => undefined,
	};
}

function PreviewMeteringSourceProbe({
	source,
}: {
	source: PreviewMeteringSource;
}) {
	usePreviewMeteringSource(source);
	return null;
}

function createMeterSnapshot({
	combinedPeaks,
	trackPeaks,
}: {
	combinedPeaks: [number, number];
	trackPeaks: Record<"audio-desktop" | "audio-voice", [number, number]>;
}): PreviewAudioEngineMeterSnapshot {
	return {
		combinedState: {
			channels: createMeterChannels(combinedPeaks),
			partial: false,
			status: "ready",
		},
		trackStates: Object.fromEntries(
			Object.entries(trackPeaks).map(([trackId, peaks]) => [
				trackId,
				{
					channels: createMeterChannels(peaks),
					status: "ready",
					trackId,
				},
			]),
		),
	};
}

function createMeterChannels(peaks: [number, number]) {
	return [
		{ label: "Left", peak: peaks[0] },
		{ label: "Right", peak: peaks[1] },
	];
}
