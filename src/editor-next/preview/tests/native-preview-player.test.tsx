import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAudioMix } from "@/editor-core/audio-mix";
import type { AudioMix, ReadyMediaAsset, Selection } from "@/editor-core/model";
import { PreviewAudioMonitoringProvider } from "../../audio/engine/preview-audio-monitoring-provider";
import { PreviewMeteringProvider } from "../../audio/meters/preview-metering-provider";
import { AudioPanel } from "../../audio/panel/audio-panel";
/* @vitest-environment jsdom */
import { createPreviewAudioProviderStub } from "../../audio/tests/preview-audio-test-fixtures";
import type {
	PreviewAudioEngineMeterSnapshot,
	PreviewAudioPlaybackState,
} from "../../audio/types/preview-audio-engine.types";

const adapterMockState = vi.hoisted(() => ({
	previewAudioEngineCreate: vi.fn(),
	previewAudioEngines: [] as Array<{
		destroy: ReturnType<typeof vi.fn>;
		getCurrentTime: ReturnType<typeof vi.fn>;
		getPlaybackState: () => PreviewAudioPlaybackState;
		pause: ReturnType<typeof vi.fn>;
		play: ReturnType<typeof vi.fn<() => Promise<void>>>;
		getStatus: ReturnType<typeof vi.fn>;
		retryTrack: ReturnType<typeof vi.fn>;
		subscribe: ReturnType<typeof vi.fn>;
		readMeterSnapshot: ReturnType<typeof vi.fn>;
		setOutputGain: ReturnType<typeof vi.fn>;
		setPlaybackRate: ReturnType<typeof vi.fn>;
		setCurrentTimeSeconds: (nextCurrentTimeSeconds: number) => void;
		setPlaybackState: (state: PreviewAudioPlaybackState) => void;
		setTime: ReturnType<typeof vi.fn>;
		setTrackChannelMode: ReturnType<typeof vi.fn>;
		setTrackGain: ReturnType<typeof vi.fn>;
	}>,
}));

const scrubPreviewMockState = vi.hoisted(() => ({
	providers: [] as Array<{
		dispose: ReturnType<typeof vi.fn>;
		onFrame: (frame: {
			actualTimestampUs: number;
			canvas: HTMLCanvasElement;
			requestId: number;
			requestedAtMs: number;
			timestampUs: number;
		}) => void;
		requestFrame: ReturnType<typeof vi.fn>;
		warm: ReturnType<typeof vi.fn>;
	}>,
}));

vi.mock("../scrub/mediabunny-scrub-frame-provider", () => ({
	createMediabunnyScrubFrameProvider: (options: {
		onFrame: (frame: {
			actualTimestampUs: number;
			canvas: HTMLCanvasElement;
			requestId: number;
			requestedAtMs: number;
			timestampUs: number;
		}) => void;
	}) => {
		let requestId = 0;
		const provider = {
			dispose: vi.fn(),
			onFrame: options.onFrame,
			requestFrame: vi.fn(() => {
				requestId += 1;
				return requestId;
			}),
			warm: vi.fn(),
		};
		scrubPreviewMockState.providers.push(provider);
		return provider;
	},
}));

vi.mock("../../audio/engine/preview-audio-engine", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("../../audio/engine/preview-audio-engine")
		>();

	return {
		...actual,
		canUsePreviewAudioEngine: () => true,
		createPreviewAudioEngine: adapterMockState.previewAudioEngineCreate,
	};
});

vi.mock(
	"../../audio/engine/preview-audio-resources",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("../../audio/engine/preview-audio-resources")
			>();

		return {
			...actual,
			preparePreviewAudioResources: vi.fn(),
		};
	},
);

import {
	type PreviewAudioResourcesResult,
	preparePreviewAudioResources,
} from "../../audio/engine/preview-audio-resources";
import type { PreviewAudioResource } from "../../audio/types/preview-audio-resources.types";
import { NativePreviewPlayer } from "../player/native-preview-player";
import { stubNativeMediaPlayback } from "./native-media-playback-fixture";

const createObjectURL = vi.fn(() => "blob:preview-source");
const revokeObjectURL = vi.fn();
const play = vi.fn().mockResolvedValue(undefined);
const pause = vi.fn();
const preparePreviewAudioResourcesMock = vi.mocked(
	preparePreviewAudioResources,
);
type PreparePreviewAudioResourcesRequest = Parameters<
	typeof preparePreviewAudioResources
>[0];

beforeEach(() => {
	vi.stubGlobal("URL", {
		createObjectURL,
		revokeObjectURL,
	});
	adapterMockState.previewAudioEngines.length = 0;
	scrubPreviewMockState.providers.length = 0;
	adapterMockState.previewAudioEngineCreate.mockReset();
	adapterMockState.previewAudioEngineCreate.mockImplementation(async () => {
		let currentTimeSeconds = 0;
		let playbackState: PreviewAudioPlaybackState = "paused";
		const listeners = new Set<() => void>();
		const setPlaybackState = (state: PreviewAudioPlaybackState) => {
			playbackState = state;
			for (const listener of listeners) listener();
		};
		const previewAudioEngine = {
			destroy: vi.fn(),
			getCurrentTime: vi.fn(() => currentTimeSeconds),
			getStatus: vi.fn(() => "ready"),
			getPlaybackState: vi.fn(() => playbackState),
			retryTrack: vi.fn(async () => {}),
			setPlaybackEnd: vi.fn(),
			subscribe: vi.fn((listener: () => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			}),
			pause: vi.fn(() => setPlaybackState("paused")),
			play: vi.fn(async () => setPlaybackState("playing")),
			readMeterSnapshot: vi.fn(() => emptyMeterSnapshot),
			setPlaybackRate: vi.fn(),
			setCurrentTimeSeconds(nextCurrentTimeSeconds: number) {
				currentTimeSeconds = nextCurrentTimeSeconds;
			},
			setPlaybackState,
			setOutputGain: vi.fn(),
			setTime: vi.fn(),
			setTrackChannelMode: vi.fn(),
			setTrackGain: vi.fn(),
		};
		adapterMockState.previewAudioEngines.push(previewAudioEngine);

		return previewAudioEngine;
	});
	stubNativeMediaPlayback(play, pause);
	createObjectURL.mockClear();
	revokeObjectURL.mockClear();
	play.mockReset().mockResolvedValue(undefined);
	pause.mockClear();
	preparePreviewAudioResourcesMock.mockReset();
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("NativePreviewPlayer", () => {
	it.each(["native video", "audio master"])(
		"keeps the latest Play through old video events and start promises in %s mode",
		async (mode) => {
			const first = createDeferredPlayback();
			const second = createDeferredPlayback();
			play
				.mockReturnValueOnce(first.promise)
				.mockReturnValueOnce(second.promise);
			if (mode === "audio master") {
				vi.stubGlobal("AudioContext", class AudioContext {});
				preparePreviewAudioResourcesMock.mockImplementation(async (request) =>
					createPreparedPreviewAudioResourcesForRequest(request),
				);
				render(<AudioMasterPlayerProbe />);
				await waitFor(() =>
					expect(adapterMockState.previewAudioEngines).toHaveLength(1),
				);
			} else {
				renderPlayer();
			}

			const video = screen.getByLabelText(
				"Preview for clip.mp4",
			) as HTMLVideoElement;
			const header = screen.getByLabelText("Preview viewer header");
			expect(screen.queryByRole("button", { name: "Play preview" })).toBeNull();
			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			expect(play).toHaveBeenCalledOnce();
			expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
			expect(header.querySelector(".text-workbench-progress")).toBeNull();

			fireEvent.click(screen.getByRole("button", { name: "Pause" }));
			expect(video.paused).toBe(true);
			fireEvent.play(video);
			fireEvent.playing(video);
			expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();

			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			expect(play).toHaveBeenCalledTimes(2);
			fireEvent.pause(video);
			fireEvent.playing(video);
			await act(async () => first.resolve());
			expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
			expect(
				screen.queryByRole("button", { name: "Pause preview" }),
			).toBeNull();
			expect(header.querySelector(".text-workbench-progress")).toBeNull();
			expect(video.paused).toBe(false);

			await act(async () => second.resolve());
			expect(header.querySelector(".text-workbench-progress")).toBeTruthy();
			expect(video.paused).toBe(false);
		},
	);

	it.each(["seek", "frame step"])(
		"cancels a pending audio start when a %s takes over Preview",
		async (action) => {
			vi.stubGlobal("AudioContext", class AudioContext {});
			preparePreviewAudioResourcesMock.mockImplementation(async (request) =>
				createPreparedPreviewAudioResourcesForRequest(request),
			);
			render(<AudioMasterPlayerProbe />);
			await waitFor(() =>
				expect(adapterMockState.previewAudioEngines).toHaveLength(1),
			);
			const [engine] = adapterMockState.previewAudioEngines;
			const start = createDeferredPlayback();
			engine.play.mockImplementationOnce(async () => {
				engine.setPlaybackState("buffering");
				await start.promise;
				engine.setPlaybackState("playing");
			});

			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			expect(play).not.toHaveBeenCalled();
			if (action === "seek") {
				fireEvent.keyDown(
					screen.getByRole("slider", { name: "Seek preview" }),
					{
						key: "ArrowRight",
						code: "ArrowRight",
					},
				);
			} else {
				fireEvent.click(
					screen.getByRole("button", { name: "Step forward one frame" }),
				);
			}
			expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
			await act(async () => start.resolve());
			expect(engine.getPlaybackState()).toBe("paused");
			expect(play).not.toHaveBeenCalled();
			expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
		},
	);

	it("shows recovery phases and retires a pending muted follower when Pause wins", async () => {
		vi.stubGlobal("AudioContext", class AudioContext {});
		preparePreviewAudioResourcesMock.mockImplementation(async (request) =>
			createPreparedPreviewAudioResourcesForRequest(request),
		);
		render(<AudioMasterPlayerProbe />);
		await waitFor(() =>
			expect(adapterMockState.previewAudioEngines).toHaveLength(1),
		);
		const [engine] = adapterMockState.previewAudioEngines;
		const video = screen.getByLabelText(
			"Preview for clip.mp4",
		) as HTMLVideoElement;
		fireEvent.click(screen.getByRole("button", { name: "Play" }));
		await waitFor(() =>
			expect(
				screen
					.getByLabelText("Preview viewer header")
					.querySelector(".text-workbench-progress"),
			).toBeTruthy(),
		);

		act(() => {
			engine.setCurrentTimeSeconds(0.5);
			engine.setPlaybackState("interrupted");
		});
		expect(video.paused).toBe(true);
		expect(video.muted).toBe(true);
		expect(screen.getByLabelText("Preview playhead time").textContent).toBe(
			"00:00:00.500",
		);
		act(() => engine.setPlaybackState("resuming"));
		expect(screen.getByText("Resuming Preview audio…")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Resume audio" })).toBeTruthy();
		act(() => engine.setPlaybackState("recovery-required"));
		expect(
			screen.getByText("Preview audio needs a manual resume."),
		).toBeTruthy();

		fireEvent.click(
			screen.getByRole("button", { name: "Seek forward 1 second" }),
		);
		expect(engine.setTime).toHaveBeenLastCalledWith(1.5);
		fireEvent.change(screen.getByLabelText("Playback speed"), {
			target: { value: "1.5" },
		});
		expect(engine.setPlaybackRate).toHaveBeenLastCalledWith(1.5);
		engine.play.mockImplementationOnce(() => {
			engine.setPlaybackState("buffering");
			return Promise.resolve();
		});
		fireEvent.click(screen.getByRole("button", { name: "Resume audio" }));
		expect(screen.getByText("Preparing Preview audio…")).toBeTruthy();
		expect(play).toHaveBeenCalledOnce();

		const follower = createDeferredPlayback();
		play.mockReturnValueOnce(follower.promise);
		act(() => {
			engine.setCurrentTimeSeconds(1.5);
			engine.setPlaybackState("playing");
		});
		expect(play).toHaveBeenCalledTimes(2);
		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		await act(async () => follower.resolve());
		expect(video.paused).toBe(true);
		expect(engine.getPlaybackState()).toBe("paused");
		expect(screen.queryByRole("button", { name: "Resume audio" })).toBeNull();
	});

	it("keeps a closed context terminal even if track preparation never established readiness", async () => {
		vi.stubGlobal("AudioContext", class AudioContext {});
		preparePreviewAudioResourcesMock.mockImplementation(async (request) =>
			createPreparedPreviewAudioResourcesForRequest(request),
		);
		const createEngine =
			adapterMockState.previewAudioEngineCreate.getMockImplementation();
		if (!createEngine)
			throw new Error("Expected a Preview audio engine fixture.");
		adapterMockState.previewAudioEngineCreate.mockImplementationOnce(
			async () => {
				const engine = await createEngine();
				engine.getStatus.mockReturnValue("preparing");
				engine.setPlaybackState("closed");
				return engine;
			},
		);
		render(<AudioMasterPlayerProbe />);
		await screen.findByText(
			"Preview audio is unavailable. Close and reopen the file to restore audio.",
		);
		const transport = screen.getByRole<HTMLButtonElement>("button", {
			name: "Play",
		});
		expect(screen.queryByRole("button", { name: "Play preview" })).toBeNull();
		expect(transport.disabled).toBe(true);
		fireEvent.keyDown(document, { key: "k", code: "KeyK" });
		expect(play).not.toHaveBeenCalled();
		expect(
			adapterMockState.previewAudioEngines[0]?.play,
		).not.toHaveBeenCalled();
	});

	it("does not expose a play button or click-to-play gesture inside the video player", () => {
		renderPlayer();
		const video = screen.getByLabelText(
			"Preview for clip.mp4",
		) as HTMLVideoElement;
		expect(video.tabIndex).toBe(-1);
		expect(screen.queryByRole("button", { name: "Play preview" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Pause preview" })).toBeNull();

		fireEvent.pointerDown(video, { pointerId: 1, pointerType: "mouse" });
		fireEvent.pointerUp(video, { pointerId: 1, pointerType: "mouse" });
		fireEvent.click(video);
		expect(play).not.toHaveBeenCalled();
	});

	it("routes viewer seek and transport play/pause through the audio-master transport", async () => {
		vi.stubGlobal("AudioContext", class AudioContext {});
		preparePreviewAudioResourcesMock.mockImplementation(async (request) =>
			createPreparedPreviewAudioResourcesForRequest(request),
		);
		render(<AudioMasterPlayerProbe />);
		await waitFor(() =>
			expect(adapterMockState.previewAudioEngines).toHaveLength(1),
		);
		const video = screen.getByLabelText(
			"Preview for clip.mp4",
		) as HTMLVideoElement;
		const seek = screen.getByRole("slider", { name: "Seek preview" });
		fireEvent.keyDown(seek, { key: "ArrowRight", code: "ArrowRight" });
		expect(
			scrubPreviewMockState.providers[0]?.requestFrame,
		).toHaveBeenCalledWith(1_000_000, { priority: "final" });
		expect(video.currentTime).toBe(0);
		fireEvent.click(screen.getByRole("button", { name: "Play" }));
		await waitFor(() => {
			expect(
				adapterMockState.previewAudioEngines[0]?.play,
			).toHaveBeenCalledOnce();
			expect(
				adapterMockState.previewAudioEngines[0]?.setTime,
			).toHaveBeenCalledWith(1);
		});
		expect(video.muted).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		expect(adapterMockState.previewAudioEngines[0]?.pause).toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
	});

	it("requests the start frame when replaying from the end, even if paused before playback", async () => {
		const playback = createDeferredPlayback();
		play.mockReturnValueOnce(playback.promise);
		renderPlayer();
		fireEvent.keyDown(screen.getByRole("slider", { name: "Seek preview" }), {
			key: "End",
			code: "End",
		});
		fireEvent.click(screen.getByRole("button", { name: "Play" }));
		expect(
			scrubPreviewMockState.providers[0]?.requestFrame,
		).toHaveBeenLastCalledWith(0, { priority: "final" });
		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		await act(async () => playback.resolve());
		await waitFor(() => expect(play).toHaveBeenCalledOnce());
		expect(
			(screen.getByLabelText("Preview for clip.mp4") as HTMLVideoElement)
				.currentTime,
		).toBe(0);
	});

	it("measures the preview aperture after Workspace mounts its panel portal", async () => {
		const originalMeasure = HTMLElement.prototype.getBoundingClientRect;
		const measure = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(function (this: HTMLElement) {
				return this.getAttribute("aria-label") === "Preview viewer surface"
					? createTestDomRect({ width: 800, height: 200 })
					: originalMeasure.call(this);
			});
		const observe = vi.spyOn(ResizeObserver.prototype, "observe");
		try {
			renderPlayer();
			await waitFor(() => {
				expect(screen.getByLabelText("Preview aperture").style.height).toBe(
					"200px",
				);
			});
			expect(observe).toHaveBeenCalledWith(
				screen.getByLabelText("Preview viewer surface"),
			);
		} finally {
			measure.mockRestore();
			observe.mockRestore();
		}
	});

	it("keeps paused seek commands on the scrub preview and synchronizes native video on play", async () => {
		renderPlayer();

		const video = screen.getByLabelText(
			"Preview for clip.mp4",
		) as HTMLVideoElement;

		fireEvent.click(screen.getByRole("button", { name: "Play" }));
		await waitFor(() => {
			expect(play).toHaveBeenCalledTimes(1);
		});

		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		expect(pause).toHaveBeenCalledTimes(1);

		fireEvent.click(
			screen.getByRole("button", { name: "Seek forward 10 seconds" }),
		);
		expect(video.currentTime).toBe(0);
		expect(
			scrubPreviewMockState.providers[0]?.requestFrame,
		).toHaveBeenCalledWith(10_000_000, { priority: "final" });

		fireEvent.click(
			screen.getByRole("button", { name: "Step forward one frame" }),
		);
		expect(video.currentTime).toBe(0);
		expect(
			scrubPreviewMockState.providers[0]?.requestFrame,
		).toHaveBeenCalledWith(10_033_333, { priority: "final" });

		fireEvent.click(
			screen.getByRole("button", { name: "Seek backward 1 second" }),
		);
		expect(video.currentTime).toBe(0);

		fireEvent.click(screen.getByRole("button", { name: "Play" }));
		expect(video.currentTime).toBeCloseTo(9.033333, 5);
		await waitFor(() => {
			expect(play).toHaveBeenCalledTimes(2);
		});

		fireEvent.change(screen.getByLabelText("Playback speed"), {
			target: { value: "1.5" },
		});
		expect(video.playbackRate).toBe(1.5);

		fireEvent.change(screen.getByLabelText("Preview volume"), {
			target: { value: "25" },
		});
		expect(video.volume).toBe(0.25);

		fireEvent.click(screen.getByRole("button", { name: "Mute preview audio" }));
		expect(video.muted).toBe(true);
	});

	it("retains the displayed scrub frame until the requested native seek settles", async () => {
		const playback = createDeferredPlayback();
		play.mockReturnValueOnce(playback.promise);
		const context = {
			clearRect: vi.fn(),
			drawImage: vi.fn(),
		};
		const getContext = vi
			.spyOn(HTMLCanvasElement.prototype, "getContext")
			.mockReturnValue(context as unknown as CanvasRenderingContext2D);

		try {
			renderPlayer();
			const video = screen.getByLabelText(
				"Preview for clip.mp4",
			) as HTMLVideoElement;
			const overlay = screen.getByTestId("scrub-preview-canvas");

			fireEvent.click(
				screen.getByRole("button", { name: "Seek forward 10 seconds" }),
			);
			expect(video.currentTime).toBe(0);
			const provider = scrubPreviewMockState.providers[0];
			const decodedCanvas = document.createElement("canvas");
			decodedCanvas.width = 640;
			decodedCanvas.height = 360;

			act(() => {
				provider?.onFrame({
					actualTimestampUs: 10_000_000,
					canvas: decodedCanvas,
					requestId: 1,
					requestedAtMs: 0,
					timestampUs: 10_000_000,
				});
			});

			await waitFor(() => {
				expect(overlay.className).toContain("block");
				expect(overlay.className).not.toContain("hidden");
			});
			expect(context.drawImage).toHaveBeenCalled();
			context.drawImage.mockClear();
			context.clearRect.mockClear();

			fireEvent.click(
				screen.getByRole("button", { name: "Seek backward 1 second" }),
			);
			expect(provider?.requestFrame).toHaveBeenLastCalledWith(9_000_000, {
				priority: "final",
			});
			expect(video.currentTime).toBe(0);
			expect(overlay.className).toContain("block");
			expect(context.drawImage).not.toHaveBeenCalled();
			expect(context.clearRect).not.toHaveBeenCalled();

			const nextCanvas = document.createElement("canvas");
			nextCanvas.width = 640;
			nextCanvas.height = 360;
			act(() => {
				provider?.onFrame({
					actualTimestampUs: 9_000_000,
					canvas: nextCanvas,
					requestId: 2,
					requestedAtMs: 0,
					timestampUs: 9_000_000,
				});
			});
			expect(context.drawImage).toHaveBeenLastCalledWith(
				nextCanvas,
				0,
				0,
				640,
				360,
			);
			expect(overlay.className).toContain("block");

			const nativeSeek = vi
				.spyOn(video, "seeking", "get")
				.mockReturnValue(false);
			const nativeReadyState = vi
				.spyOn(video, "readyState", "get")
				.mockReturnValue(video.HAVE_CURRENT_DATA);
			video.currentTime = 9;
			fireEvent.seeked(video);
			expect(overlay.className).toContain("block");
			video.currentTime = 0;

			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			expect(video.currentTime).toBe(9);
			expect(overlay.className).toContain("block");

			video.currentTime = 9.033333;
			fireEvent.seeked(video);
			expect(screen.getByLabelText("Preview playhead time").textContent).toBe(
				"00:00:09.000",
			);
			expect(overlay.className).toContain("block");
			fireEvent.playing(video);
			expect(overlay.className).toContain("block");

			video.currentTime = 9;
			nativeSeek.mockReturnValue(true);
			fireEvent.seeked(video);
			expect(overlay.className).toContain("block");
			nativeSeek.mockReturnValue(false);
			nativeReadyState.mockReturnValue(video.HAVE_METADATA);
			fireEvent.seeked(video);
			expect(overlay.className).toContain("block");
			nativeReadyState.mockReturnValue(video.HAVE_CURRENT_DATA);
			fireEvent.seeked(video);
			await waitFor(() => {
				expect(overlay.className).toContain("hidden");
			});
			context.drawImage.mockClear();
			act(() => {
				provider?.onFrame({
					actualTimestampUs: 9_000_000,
					canvas: nextCanvas,
					requestId: 2,
					requestedAtMs: 0,
					timestampUs: 9_000_000,
				});
			});
			expect(context.drawImage).not.toHaveBeenCalled();
			expect(overlay.className).toContain("hidden");
			nativeSeek.mockRestore();
			nativeReadyState.mockRestore();
			await act(async () => playback.resolve());
		} finally {
			getContext.mockRestore();
		}
	});

	it("hands off to confirmed playback only for the target that started it", async () => {
		const stalePlayback = createDeferredPlayback();
		const currentPlayback = createDeferredPlayback();
		play
			.mockReturnValueOnce(stalePlayback.promise)
			.mockReturnValueOnce(currentPlayback.promise);
		const drawImage = vi.fn();
		const getContext = vi
			.spyOn(HTMLCanvasElement.prototype, "getContext")
			.mockReturnValue({
				clearRect: vi.fn(),
				drawImage,
			} as unknown as CanvasRenderingContext2D);

		try {
			renderPlayer();
			const overlay = screen.getByTestId("scrub-preview-canvas");
			const provider = scrubPreviewMockState.providers[0];
			function deliverFrame(requestId: number, timestampUs: number) {
				const canvas = document.createElement("canvas");
				act(() => {
					provider?.onFrame({
						actualTimestampUs: timestampUs,
						canvas,
						requestId,
						requestedAtMs: 0,
						timestampUs,
					});
				});
			}

			fireEvent.click(
				screen.getByRole("button", { name: "Seek forward 10 seconds" }),
			);
			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			fireEvent.click(
				screen.getByRole("button", { name: "Step forward one frame" }),
			);
			deliverFrame(2, 10_033_333);
			expect(overlay.className).toContain("block");
			drawImage.mockClear();
			deliverFrame(1, 10_000_000);
			expect(drawImage).not.toHaveBeenCalled();

			await act(async () => stalePlayback.resolve());
			expect(overlay.className).toContain("block");

			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			await act(async () => currentPlayback.resolve());
			expect(overlay.className).toContain("hidden");

			deliverFrame(2, 10_033_333);
			expect(overlay.className).toContain("hidden");
			expect(drawImage).not.toHaveBeenCalled();
		} finally {
			getContext.mockRestore();
		}
	});

	it("retries a failed track through the existing engine without recreating asset resources", async () => {
		vi.stubGlobal("AudioContext", class AudioContext {});
		preparePreviewAudioResourcesMock.mockImplementation(async (request) =>
			createPreparedPreviewAudioResourcesForRequest(request),
		);

		render(<AudioMasterPlayerProbe showAudioPanel />);

		await waitFor(() => {
			expect(adapterMockState.previewAudioEngines).toHaveLength(1);
		});
		adapterMockState.previewAudioEngines[0]?.readMeterSnapshot.mockReturnValue({
			combinedState: {
				channels: [],
				partial: true,
				reason: "Desktop source failed",
				status: "ready",
			},
			trackStates: {
				"audio-1": {
					channels: [],
					status: "ready",
					trackId: "audio-1",
				},
				"audio-2": {
					reason: "Desktop source failed",
					retryStatus: "available",
					status: "unavailable",
					trackId: "audio-2",
				},
			},
		});
		act(() => {
			adapterMockState.previewAudioEngines[0]?.setPlaybackState("paused");
		});

		fireEvent.click(
			await screen.findByRole("button", {
				name: "Retry Desktop preview meter",
			}),
		);

		await waitFor(() => {
			expect(
				adapterMockState.previewAudioEngines[0]?.retryTrack,
			).toHaveBeenCalledWith("audio-2");
		});
		expect(preparePreviewAudioResourcesMock).toHaveBeenCalledTimes(1);
		expect(adapterMockState.previewAudioEngines).toHaveLength(1);
	});

	it("keeps paused timeline edits off native video until playback resumes", async () => {
		const onSelectionEndRequested = vi.fn();
		const onSelectionRangeMoveRequested = vi.fn();
		const onSelectionStartRequested = vi.fn();
		const getBoundingClientRect = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(function getElementRect(this: HTMLElement) {
				if (this.dataset.testid === "selection-timeline-track") {
					return createTestDomRect({ height: 80, width: 1200 });
				}

				return createTestDomRect({ height: 0, width: 0 });
			});

		try {
			renderPlayer({
				onSelectionEndRequested,
				onSelectionRangeMoveRequested,
				onSelectionStartRequested,
				selection: {
					endUs: 8_000_000,
					startUs: 2_000_000,
				},
			});

			const video = screen.getByLabelText(
				"Preview for clip.mp4",
			) as HTMLVideoElement;

			fireEvent.pointerDown(screen.getByLabelText("Seek timeline ruler"), {
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
				clientX: 600,
			});
			expect(video.currentTime).toBe(0);
			expect(onSelectionStartRequested).not.toHaveBeenCalled();
			expect(onSelectionEndRequested).not.toHaveBeenCalled();
			expect(onSelectionRangeMoveRequested).not.toHaveBeenCalled();

			fireEvent.pointerDown(screen.getByLabelText("Playhead handle"), {
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
				clientX: 600,
			});
			fireEvent.pointerMove(window, {
				pointerId: 1,
				pointerType: "mouse",
				clientX: 700,
			});
			await waitFor(() => {
				expect(
					scrubPreviewMockState.providers[0]?.requestFrame,
				).toHaveBeenLastCalledWith(7_000_000, {
					priority: "interactive",
				});
			});
			expect(video.currentTime).toBe(0);
			expect(screen.getByLabelText("Preview playhead time").textContent).toBe(
				"00:00:07.000",
			);
			fireEvent.pointerMove(window, {
				pointerId: 1,
				pointerType: "mouse",
				clientX: 701,
			});
			await waitFor(() => {
				expect(
					scrubPreviewMockState.providers[0]?.requestFrame,
				).toHaveBeenLastCalledWith(7_010_000, {
					priority: "interactive",
				});
			});
			fireEvent.pointerUp(window, {
				pointerId: 1,
				pointerType: "mouse",
				clientX: 800,
			});
			expect(video.currentTime).toBe(0);
			expect(
				scrubPreviewMockState.providers[0]?.requestFrame,
			).toHaveBeenLastCalledWith(8_000_000, { priority: "final" });

			fireEvent.pointerDown(screen.getByLabelText("Selection start handle"), {
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
				clientX: 205,
			});
			fireEvent.pointerUp(window, {
				pointerId: 1,
				pointerType: "mouse",
				clientX: 305,
			});
			expect(video.currentTime).toBe(0);
			expect(onSelectionStartRequested).toHaveBeenCalledWith(3_000_000);
			expect(onSelectionEndRequested).not.toHaveBeenCalled();
			expect(onSelectionRangeMoveRequested).not.toHaveBeenCalled();

			fireEvent.pointerDown(screen.getByLabelText("Selection end handle"), {
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
				clientX: 795,
			});
			fireEvent.pointerUp(window, {
				pointerId: 1,
				pointerType: "mouse",
				clientX: 895,
			});
			expect(video.currentTime).toBe(0);
			expect(onSelectionEndRequested).toHaveBeenCalledWith(9_000_000);
			expect(onSelectionRangeMoveRequested).not.toHaveBeenCalled();

			fireEvent.pointerDown(screen.getByLabelText("Move selection range"), {
				isPrimary: true,
				pointerId: 1,
				pointerType: "mouse",
				clientX: 200,
			});
			fireEvent.pointerUp(window, {
				pointerId: 1,
				pointerType: "mouse",
				clientX: 500,
			});
			expect(onSelectionRangeMoveRequested).toHaveBeenCalledWith(3_000_000);

			fireEvent.click(screen.getByRole("button", { name: "Play" }));
			expect(video.currentTime).toBe(9);
		} finally {
			getBoundingClientRect.mockRestore();
		}
	});

	it("re-evaluates loop entry when the selection changes", async () => {
		const { frameCallbacks, requestAnimationFrame } =
			stubPreviewAnimationFrames();
		const view = renderPlayer({
			selection: {
				endUs: 8_000_000,
				startUs: 4_000_000,
			},
		});

		const video = screen.getByLabelText(
			"Preview for clip.mp4",
		) as HTMLVideoElement;

		fireEvent.click(screen.getByRole("button", { name: "Loop selection" }));
		video.currentTime = 4.5;
		fireEvent.click(screen.getByRole("button", { name: "Play" }));

		await waitFor(() => {
			expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
		});
		runNextPreviewFrame(frameCallbacks);
		expect(video.currentTime).toBe(4.5);

		view.rerender(
			createPlayerElement({
				selection: {
					endUs: 11_000_000,
					startUs: 9_000_000,
				},
			}),
		);
		expect(
			screen
				.getByRole("button", { name: "Loop selection" })
				.getAttribute("aria-pressed"),
		).toBe("true");

		video.currentTime = 8.5;
		runNextPreviewFrame(frameCallbacks);
		expect(video.currentTime).toBe(8.5);

		video.currentTime = 11.2;
		runNextPreviewFrame(frameCallbacks);
		expect(video.currentTime).toBe(9);
	});

	it("resets selection loop for each preview source", async () => {
		const nextSource = new File(["next video"], "next.mp4", {
			type: "video/mp4",
		});
		const view = renderPlayer();

		fireEvent.click(screen.getByRole("button", { name: "Loop selection" }));
		expect(
			screen
				.getByRole("button", { name: "Loop selection" })
				.getAttribute("aria-pressed"),
		).toBe("true");

		view.rerender(createPlayerElement({ source: nextSource }));

		await waitFor(() => {
			expect(
				screen
					.getByRole("button", { name: "Loop selection" })
					.getAttribute("aria-pressed"),
			).toBe("false");
		});
		expect(createObjectURL).toHaveBeenCalledWith(nextSource);
	});
});

const previewSource = new File(["video"], "clip.mp4", { type: "video/mp4" });

function createDeferredPlayback() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

function renderPlayer(
	props: Partial<React.ComponentProps<typeof NativePreviewPlayer>> = {},
) {
	return render(createPlayerElement(props));
}

function createPlayerElement(
	props: Partial<React.ComponentProps<typeof NativePreviewPlayer>> = {},
) {
	const asset = props.asset ?? readyAsset;
	const audioMix = props.audioMix ?? createDefaultAudioMix(asset);

	return (
		<PreviewAudioMonitoringProvider assetId={asset.id}>
			<PreviewMeteringProvider asset={asset}>
				<NativePreviewPlayer
					asset={asset}
					audioMix={audioMix}
					onSelectionEndRequested={() => {}}
					onSelectionRangeMoveRequested={() => {}}
					onSelectionResetRequested={() => {}}
					onSelectionStartRequested={() => {}}
					selection={selection}
					source={previewSource}
					{...props}
				/>
			</PreviewMeteringProvider>
		</PreviewAudioMonitoringProvider>
	);
}

function AudioMasterPlayerProbe({
	asset = readyAssetWithTwoAudioTracks,
	selection: playerSelection = selection,
	showAudioPanel = false,
	source = previewSource,
}: {
	asset?: ReadyMediaAsset;
	selection?: Selection;
	showAudioPanel?: boolean;
	source?: Blob;
} = {}) {
	const [audioMix, setAudioMix] = useState(() => createDefaultAudioMix(asset));

	return (
		<PreviewAudioMonitoringProvider assetId={asset.id}>
			<PreviewMeteringProvider asset={asset}>
				<NativePreviewPlayer
					asset={asset}
					audioMix={audioMix}
					onAudioTrackIncludedChange={(trackId, include) => {
						setAudioMix((currentAudioMix) =>
							updateAudioMixTrack(currentAudioMix, trackId, { include }),
						);
					}}
					onSelectionEndRequested={() => {}}
					onSelectionRangeMoveRequested={() => {}}
					onSelectionResetRequested={() => {}}
					onSelectionStartRequested={() => {}}
					selection={playerSelection}
					source={source}
				/>
				<button
					onClick={() => {
						setAudioMix((currentAudioMix) =>
							updateAudioMixTrack(currentAudioMix, "audio-1", {
								volumePercent: 50,
							}),
						);
					}}
					type="button"
				>
					Set Voice track volume to 50%
				</button>
				<button
					onClick={() => {
						setAudioMix((currentAudioMix) =>
							updateAudioMixTrack(currentAudioMix, "audio-1", {
								channelMode: "use-left-as-mono",
							}),
						);
					}}
					type="button"
				>
					Set Voice channel handling to left mono
				</button>
				<output aria-label="audio mix snapshot">
					{formatAudioMixSnapshot(audioMix)}
				</output>
				{showAudioPanel ? (
					<AudioPanel asset={asset} audioMix={audioMix} />
				) : null}
			</PreviewMeteringProvider>
		</PreviewAudioMonitoringProvider>
	);
}

function updateAudioMixTrack(
	audioMix: AudioMix,
	trackId: string,
	patch: Partial<AudioMix["tracks"][string]>,
): AudioMix {
	const currentDecision = audioMix.tracks[trackId];

	if (!currentDecision) {
		return audioMix;
	}

	return {
		...audioMix,
		tracks: {
			...audioMix.tracks,
			[trackId]: {
				...currentDecision,
				...patch,
			},
		},
	};
}

function formatAudioMixSnapshot(audioMix: AudioMix) {
	return Object.values(audioMix.tracks)
		.map(
			(decision) =>
				`${decision.trackId}:${decision.include}:${decision.channelMode}:${decision.volumePercent}`,
		)
		.join("|");
}

const emptyMeterSnapshot: PreviewAudioEngineMeterSnapshot = {
	combinedState: {
		channels: [],
		partial: false,
		status: "ready",
	},
	trackStates: {},
};

function stubPreviewAnimationFrames() {
	const frameCallbacks: FrameRequestCallback[] = [];
	const meterFrameCallbacks: FrameRequestCallback[] = [];
	const timelineFrameCallbacks: FrameRequestCallback[] = [];
	const requestPreviewAnimationFrame = vi.fn(
		(callback: FrameRequestCallback) => {
			frameCallbacks.push(callback);
			return frameCallbacks.length;
		},
	);
	const requestAnimationFrame = (callback: FrameRequestCallback) => {
		if (callback.name === "updateLivePlayheadHandle") {
			timelineFrameCallbacks.push(callback);
			return 10_000 + timelineFrameCallbacks.length;
		}
		if (callback.name === "animateLiveMeters") {
			meterFrameCallbacks.push(callback);
			return 20_000 + meterFrameCallbacks.length;
		}

		return requestPreviewAnimationFrame(callback);
	};
	const cancelAnimationFrame = vi.fn();
	vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);
	vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame);

	return {
		cancelAnimationFrame,
		frameCallbacks,
		meterFrameCallbacks,
		requestAnimationFrame: requestPreviewAnimationFrame,
	};
}

function runNextPreviewFrame(frameCallbacks: FrameRequestCallback[]) {
	act(() => {
		frameCallbacks.shift()?.(16);
	});
}

function createTestDomRect({
	height,
	width,
}: {
	height: number;
	width: number;
}): DOMRect {
	return {
		bottom: height,
		height,
		left: 0,
		right: width,
		toJSON: () => ({}),
		top: 0,
		width,
		x: 0,
		y: 0,
	} as DOMRect;
}

function createPreparedPreviewAudioResourcesForRequest(
	request: PreparePreviewAudioResourcesRequest,
): PreviewAudioResourcesResult {
	const requestedTrackIds = request.asset.tracks.audio.map((track) => track.id);

	return {
		provider: createPreviewAudioProviderStub(),
		resources: requestedTrackIds.map(
			(trackId) =>
				({
					numberOfChannels: 2,
					trackId,
				}) satisfies PreviewAudioResource,
		),
	};
}

const readyAsset = {
	durationUs: 12_000_000,
	frameTiming: {
		analysis: {
			averageFrameRate: 30,
			frameRateIsConstant: true,
			maxFrameRate: 30,
			medianFrameRate: 30,
			minFrameRate: 30,
			probedPacketCount: 256,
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
		audio: [],
		video: [
			{
				id: "video-1",
				kind: "video",
			},
		],
	},
} satisfies ReadyMediaAsset;

const readyAssetWithTwoAudioTracks = {
	...readyAsset,
	tracks: {
		...readyAsset.tracks,
		audio: [
			{
				codec: "aac",
				id: "audio-1",
				kind: "audio",
				label: "Voice",
			},
			{
				codec: "aac",
				id: "audio-2",
				kind: "audio",
				label: "Desktop",
			},
		],
	},
} satisfies ReadyMediaAsset;

const selection = {
	endUs: 12_000_000,
	startUs: 0,
} satisfies Selection;
