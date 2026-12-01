import { describe, expect, it, vi } from "vitest";
import type { Selection } from "@/editor-core/model";
import type {
	PreviewAudioEngine,
	PreviewAudioEngineMeterSnapshot,
	PreviewAudioPlaybackState,
} from "../../audio/types/preview-audio-engine.types";
import type { PreviewClockMode } from "../transport/preview-clock-mode";
import {
	type PreviewMediaTransportHandle,
	type PreviewSyncBindings,
	createPreviewSyncController,
} from "../transport/preview-sync-controller";

const DURATION_US = 12_000_000;
const FRAME_30FPS_US = 33_333;
const FULL_SELECTION: Selection = { endUs: DURATION_US, startUs: 0 };

describe("createPreviewSyncController", () => {
	describe("playback serialization and deferred startup", () => {
		it.each(["native-video", "audio-master"] as const)(
			"keeps the latest play generation across stale video events and start promises in %s mode",
			async (mode) => {
				const first = createDeferred<void>();
				const second = createDeferred<void>();
				const video = createFakeVideo();
				video.play
					.mockImplementationOnce(() => {
						video.setPaused(false);
						return first.promise;
					})
					.mockImplementationOnce(() => {
						video.setPaused(false);
						return second.promise;
					});
				const engine = createFakeAudioEngine({
					setTimeUpdatesCurrentTime: true,
				});
				const { controller } = setupController({
					engine,
					previewClockMode: mode,
					video,
				});

				const firstPlay = controller.togglePlayback();
				expect(controller.getSnapshot().playbackRequested).toBe(true);
				expect(controller.getSnapshot().isPlaying).toBe(false);
				expect(video.play).toHaveBeenCalledTimes(1);

				await controller.togglePlayback();
				expect(video.paused).toBe(true);
				controller.handleNativePlay();
				controller.handleNativePlaying();
				expect(controller.getSnapshot().playbackRequested).toBe(false);

				const secondPlay = controller.togglePlayback();
				expect(video.play).toHaveBeenCalledTimes(2);
				controller.handleNativePause();
				controller.handleNativePlaying();

				first.resolve();
				await flushMicrotasks();
				expect(controller.getSnapshot().playbackRequested).toBe(true);
				expect(controller.getSnapshot().isPlaying).toBe(false);
				expect(video.paused).toBe(false);

				second.resolve();
				await Promise.all([firstPlay, secondPlay, flushMicrotasks()]);
				expect(controller.getSnapshot().isPlaying).toBe(true);
				expect(video.paused).toBe(false);
			},
		);

		it.each(["seek", "frame step"] as const)(
			"cancels a pending audio start when a %s takes over via scrub preview",
			async (action) => {
				const start = createDeferred<void>();
				const video = createFakeVideo();
				const engine = createFakeAudioEngine({
					setTimeUpdatesCurrentTime: true,
				});
				engine.play.mockImplementationOnce(async () => {
					engine.setPlaybackState("buffering");
					await start.promise;
					engine.setPlaybackState("playing");
				});
				const { controller } = setupController({
					engine,
					previewClockMode: "audio-master",
					video,
				});

				const pending = controller.togglePlayback();
				expect(video.play).not.toHaveBeenCalled();

				if (action === "seek") {
					controller.seekWithScrubPreview(1_000_000);
				} else {
					controller.seekWithScrubPreview(FRAME_30FPS_US);
				}

				expect(controller.getSnapshot().playbackRequested).toBe(false);
				start.resolve();
				await Promise.all([pending, flushMicrotasks()]);
				expect(engine.getPlaybackState()).toBe("paused");
				expect(video.play).not.toHaveBeenCalled();
				expect(controller.getSnapshot().playbackRequested).toBe(false);
			},
		);

		it("starts deferred playback when audio-master becomes ready, unless paused first", async () => {
			const engine = createFakeAudioEngine();
			const video = createFakeVideo();
			const { controller, updateClockMode } = setupController({
				engine,
				previewClockMode: "audio-master-pending",
				video,
			});

			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(true);
			expect(engine.play).not.toHaveBeenCalled();

			updateClockMode("audio-master");
			controller.attachAudioEngine();
			controller.flushDeferredPlayback();
			await flushMicrotasks();
			expect(engine.play).toHaveBeenCalledTimes(1);
			expect(controller.getSnapshot().isPlaying).toBe(true);

			// Cancel deferred play before ready.
			await controller.togglePlayback();
			engine.play.mockClear();
			updateClockMode("audio-master-pending");
			controller.attachAudioEngine();
			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(true);
			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(false);

			updateClockMode("audio-master");
			controller.attachAudioEngine();
			controller.flushDeferredPlayback();
			await flushMicrotasks();
			expect(engine.play).not.toHaveBeenCalled();
			expect(controller.getSnapshot().isPlaying).toBe(false);
		});
	});

	describe("audio-master recovery and interruption handling", () => {
		it("tracks recovery phases, allows seek/rate edits, and cancels a pending follower when Pause wins", async () => {
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo();
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				video,
			});

			await controller.togglePlayback();
			await flushMicrotasks();
			expect(controller.getSnapshot().isPlaying).toBe(true);

			engine.setCurrentTimeSeconds(0.5);
			engine.setPlaybackState("interrupted");
			expect(video.paused).toBe(true);
			expect(video.muted).toBe(true);
			expect(controller.getPlayheadUs()).toBe(500_000);
			expect(controller.getSnapshot().playbackPhase).toBe("resuming");

			engine.setPlaybackState("resuming");
			expect(controller.getSnapshot().audioPlaybackState).toBe("resuming");
			engine.setPlaybackState("recovery-required");
			expect(controller.getSnapshot().audioPlaybackState).toBe(
				"recovery-required",
			);

			// Seek & rate changes during recovery stay in resuming phase.
			controller.seekWithScrubPreview(1_500_000);
			expect(engine.setTime).toHaveBeenLastCalledWith(1.5);
			controller.setPreviewPlaybackRate(1.5);
			expect(engine.setPlaybackRate).toHaveBeenLastCalledWith(1.5);

			engine.play.mockImplementationOnce(async () => {
				engine.setPlaybackState("buffering");
			});
			await controller.recoverAudio();
			expect(controller.getSnapshot().audioPlaybackState).toBe("buffering");
			expect(video.play).toHaveBeenCalledTimes(1);

			// Pending muted follower play resolves after Pause wins — must stay paused.
			const followerPlay = createDeferred<void>();
			video.play.mockImplementationOnce(() => {
				video.setPaused(false);
				return followerPlay.promise;
			});
			engine.setCurrentTimeSeconds(1.5);
			engine.setPlaybackState("playing");
			expect(video.play).toHaveBeenCalledTimes(2);

			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(false);
			followerPlay.resolve();
			await flushMicrotasks();
			expect(video.paused).toBe(true);
			expect(engine.getPlaybackState()).toBe("paused");
			expect(controller.getSnapshot().isPlaying).toBe(false);
		});

		it("cancels interruption intent on Pause while initial follower play is still pending", async () => {
			const engine = createFakeAudioEngine();
			const video = createFakeVideo();
			const started = createDeferred<void>();
			video.play.mockImplementationOnce(() => {
				video.setPaused(false);
				return started.promise;
			});
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				video,
			});

			await controller.togglePlayback();
			expect(video.play).toHaveBeenCalledTimes(1);

			engine.setPlaybackState("recovery-required");
			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(false);
			expect(engine.pause).toHaveBeenCalled();

			started.resolve();
			await flushMicrotasks();
			expect(controller.getSnapshot().isPlaying).toBe(false);
			engine.setPlaybackState("paused");
			expect(video.play).toHaveBeenCalledTimes(1);
		});
	});

	describe("audio-master vs native-video transitions and follower tracking", () => {
		it("resumes the paused audio window when follower drifted slightly, but tracks visible frame if diverged", async () => {
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo();
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				video,
			});

			await controller.togglePlayback();
			await flushMicrotasks();
			engine.setCurrentTimeSeconds(1.2);
			await controller.togglePlayback();

			// Minor drift (30ms <= 50ms tolerance): resumes engine window without setTime.
			video.currentTime = 1.17;
			engine.setTime.mockClear();
			await controller.togglePlayback();
			await flushMicrotasks();
			expect(engine.getCurrentTime()).toBe(1.2);
			expect(engine.setTime).not.toHaveBeenCalled();

			// Pause again and diverge visible frame materially (80ms > 50ms tolerance).
			engine.setCurrentTimeSeconds(5);
			video.currentTime = 5;
			controller.syncPlayheadWithNativeVideo({ timestampMs: 250 });
			await controller.togglePlayback();

			video.clearCurrentTimeWrites();
			video.setRawCurrentTime(5.08);
			controller.syncPlayheadWithNativeVideo();
			expect(video.currentTimeWrites()).toEqual([]);
			expect(controller.getCommittedPlayheadUs()).toBe(5_080_000);
		});

		it("does not let a stale visible frame override an explicit paused seek or frame step", async () => {
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo({ applyCurrentTimeWrites: false });
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				video,
			});

			video.setRawCurrentTime(2);
			controller.seekToUs(10_000_000);
			expect(video.currentTimeWrites()).toEqual([10]);
			expect(controller.getCommittedPlayheadUs()).toBe(10_000_000);
			engine.setTime.mockClear();

			await controller.togglePlayback();
			await flushMicrotasks();
			expect(engine.setTime).toHaveBeenCalledWith(10);
			expect(engine.getCurrentTime()).toBe(10);

			// Paused frame step holds target across follower seeked event.
			await controller.togglePlayback();
			const video2 = createFakeVideo();
			const engine2 = createFakeAudioEngine();
			const { controller: stepController } = setupController({
				engine: engine2,
				previewClockMode: "audio-master",
				video: video2,
			});
			stepController.seekToUs(FRAME_30FPS_US);
			expect(video2.currentTime).toBeCloseTo(0.033333, 5);
			expect(engine2.setTime).toHaveBeenCalledWith(0.033333);
			stepController.syncPlayheadWithNativeVideo();
			expect(stepController.getCommittedPlayheadUs()).toBe(FRAME_30FPS_US);
		});

		it("ignores native video events while audio-master owns state, and recovers on external follower pause", async () => {
			const engine = createFakeAudioEngine({ currentTimeSeconds: 3 });
			const video = createFakeVideo();
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				video,
			});

			// Native play while paused is rejected.
			video.setPaused(false);
			controller.handleNativePlay();
			expect(video.paused).toBe(true);
			expect(controller.getSnapshot().isPlaying).toBe(false);

			await controller.togglePlayback();
			await flushMicrotasks();
			expect(controller.getSnapshot().isPlaying).toBe(true);
			expect(video.play).toHaveBeenCalledTimes(1);
			engine.pause.mockClear();

			// Strayed seeked / ended do not override audio clock.
			video.currentTime = 9;
			controller.syncPlayheadWithNativeVideo();
			expect(video.currentTime).toBe(3);
			expect(controller.getCommittedPlayheadUs()).toBe(3_000_000);

			video.setEnded(true);
			controller.handleEnded();
			expect(controller.getSnapshot().isPlaying).toBe(true);
			video.setEnded(false);

			// External follower pause during active audio-master playback restarts the muted follower.
			video.setPaused(true);
			controller.handleNativePause();
			await flushMicrotasks();
			expect(video.play).toHaveBeenCalledTimes(2);
			expect(engine.pause).not.toHaveBeenCalled();
			expect(video.paused).toBe(false);
			expect(controller.getSnapshot().isPlaying).toBe(true);
		});

		it("ties native-video mode to native play, pause, playing, and ended events", async () => {
			const playStarted = createDeferred<void>();
			const engine = createFakeAudioEngine();
			const video = createFakeVideo();
			video.play.mockImplementationOnce(() => {
				video.setPaused(false);
				return playStarted.promise;
			});
			const { controller } = setupController({
				engine,
				previewClockMode: "native-video",
				video,
			});

			const pending = controller.togglePlayback();
			expect(video.play).toHaveBeenCalledTimes(1);
			expect(engine.play).not.toHaveBeenCalled();
			expect(controller.getSnapshot().isPlaying).toBe(false);

			playStarted.resolve();
			await pending;
			expect(controller.getSnapshot().isPlaying).toBe(true);

			video.setPaused(true);
			controller.handleNativePause();
			expect(controller.getSnapshot().isPlaying).toBe(false);

			video.setPaused(false);
			controller.handleNativePlay();
			expect(controller.getSnapshot().playbackRequested).toBe(true);
			expect(controller.getSnapshot().isPlaying).toBe(false);
			controller.handleNativePlaying();
			expect(controller.getSnapshot().isPlaying).toBe(true);

			video.currentTime = 12;
			video.setEnded(true);
			controller.handleEnded();
			expect(controller.getSnapshot().isPlaying).toBe(false);
			expect(controller.getCommittedPlayheadUs()).toBe(DURATION_US);
		});
	});

	describe("waiting stall hold and previewUrl fallback", () => {
		it.each([
			{ canResyncTo: () => false, label: "MSE" },
			{ canResyncTo: undefined, label: "non-MSE" },
		])(
			"holds audio on $label waiting stall and resumes at the video position on playing",
			async ({ canResyncTo }) => {
				const engine = createFakeAudioEngine({
					setTimeUpdatesCurrentTime: true,
				});
				const video = createFakeVideo();
				const { controller } = setupController({
					canResyncTo,
					engine,
					previewClockMode: "audio-master",
					video,
				});

				await controller.togglePlayback();
				await flushMicrotasks();
				expect(controller.getSnapshot().isPlaying).toBe(true);

				video.currentTime = 2;
				engine.setCurrentTimeSeconds(3);
				if (canResyncTo) {
					controller.syncPlayheadWithNativeVideo();
					expect(video.currentTime).toBe(2);
				}

				controller.handleNativeWaiting();
				expect(engine.getPlaybackState()).toBe("paused");
				expect(controller.getCommittedPlayheadUs()).toBe(2_000_000);
				expect(video.paused).toBe(false);
				expect(controller.getSnapshot().playbackRequested).toBe(true);

				video.currentTime = 2.1;
				controller.handleNativePlaying();
				await flushMicrotasks();
				expect(engine.getPlaybackState()).toBe("playing");
				expect(engine.getCurrentTime()).toBe(2.1);
				expect(video.currentTime).toBe(2.1);
				expect(video.play).toHaveBeenCalledTimes(1);
			},
		);

		it("holds audio if an MSE follower enters waiting while playback is still starting", async () => {
			const followerPlay = createDeferred<void>();
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo();
			video.play.mockImplementationOnce(() => {
				video.setPaused(false);
				return followerPlay.promise;
			});
			const { controller } = setupController({
				canResyncTo: () => false,
				engine,
				previewClockMode: "audio-master",
				video,
			});

			await controller.togglePlayback();
			expect(video.play).toHaveBeenCalledTimes(1);
			expect(controller.getSnapshot().isPlaying).toBe(false);

			video.currentTime = 1.5;
			controller.handleNativeWaiting();
			expect(engine.getPlaybackState()).toBe("paused");

			followerPlay.resolve();
			await flushMicrotasks();
			expect(video.paused).toBe(false);

			video.currentTime = 1.6;
			controller.handleNativePlaying();
			await flushMicrotasks();
			expect(engine.getPlaybackState()).toBe("playing");
			expect(controller.getSnapshot().isPlaying).toBe(true);
		});

		it("restarts the muted follower with preserved rate on previewUrl fallback mid-playback and during buffering", async () => {
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo();
			const { controller, updateCanResyncTo } = setupController({
				canResyncTo: () => true,
				engine,
				previewClockMode: "audio-master",
				video,
			});

			controller.setPreviewPlaybackRate(1.5);
			await controller.togglePlayback();
			await flushMicrotasks();
			expect(video.play).toHaveBeenCalledTimes(1);

			// Mid-playback fallback: video resets to paused at 0 and 1x rate.
			engine.setCurrentTimeSeconds(5.4);
			video.setPaused(true);
			video.currentTime = 0;
			video.playbackRate = 1;
			updateCanResyncTo(undefined);
			controller.handlePreviewUrlChanged();
			await flushMicrotasks();

			expect(video.play).toHaveBeenCalledTimes(2);
			expect(engine.pause).not.toHaveBeenCalled();
			expect(video.paused).toBe(false);
			expect(video.currentTime).toBeCloseTo(5.4, 3);
			expect(video.playbackRate).toBe(1.5);
			expect(controller.getSnapshot().isPlaying).toBe(true);

			// Fallback while audio was held for MSE buffering resumes both audio and video.
			updateCanResyncTo(() => false);
			video.currentTime = 3.2;
			controller.handleNativeWaiting();
			expect(engine.getPlaybackState()).toBe("paused");

			video.setPaused(true);
			video.currentTime = 0;
			updateCanResyncTo(undefined);
			controller.handlePreviewUrlChanged();
			await flushMicrotasks();

			expect(engine.getPlaybackState()).toBe("playing");
			expect(video.play).toHaveBeenCalledTimes(3);
			expect(video.paused).toBe(false);
		});
	});

	describe("Selection loop and near-end recovery", () => {
		it.each([true, false])(
			"recovers near the media end with Selection looping=%s",
			async (loop) => {
				const engine = createFakeAudioEngine({
					setTimeUpdatesCurrentTime: true,
				});
				const video = createFakeVideo();
				const { controller } = setupController({
					engine,
					previewClockMode: "audio-master",
					selection: { endUs: DURATION_US, startUs: 4_000_000 },
					video,
				});

				if (loop) controller.toggleSelectionLoop();
				await controller.togglePlayback();
				await flushMicrotasks();
				expect(controller.getSnapshot().isPlaying).toBe(true);

				// Enter Selection near end, interrupt, and recover.
				engine.setCurrentTimeSeconds(11.9);
				controller.syncPlayheadWithNativeVideo();
				engine.setPlaybackState("interrupted");
				expect(controller.getSnapshot().isPlaying).toBe(false);
				engine.setPlaybackState("buffering");
				engine.setPlaybackState("playing");
				await flushMicrotasks();
				expect(controller.getSnapshot().isPlaying).toBe(true);

				engine.setCurrentTimeSeconds(12);
				controller.syncPlayheadWithNativeVideo();

				if (loop) {
					expect(engine.setTime).toHaveBeenLastCalledWith(4);
					expect(controller.getSnapshot().playbackRequested).toBe(true);
					engine.setPlaybackState("buffering");
					engine.setPlaybackState("playing");
					await flushMicrotasks();
					expect(controller.getSnapshot().isPlaying).toBe(true);
					engine.setTime.mockClear();
					controller.syncPlayheadWithNativeVideo();
					expect(engine.setTime).not.toHaveBeenCalled();
				} else {
					expect(controller.getSnapshot().playbackRequested).toBe(false);
					expect(controller.getSnapshot().isPlaying).toBe(false);
					expect(engine.getCurrentTime()).toBe(12);
					expect(controller.getCommittedPlayheadUs()).toBe(DURATION_US);
				}
			},
		);

		it("wraps a terminal Selection on native ended without double-restarting", async () => {
			const video = createFakeVideo({ currentTime: 11.5 });
			const { controller } = setupController({
				previewClockMode: "native-video",
				selection: { endUs: DURATION_US, startUs: 11_900_000 },
				video,
			});

			await controller.togglePlayback();
			expect(controller.getSnapshot().isPlaying).toBe(true);
			controller.toggleSelectionLoop();
			controller.syncPlayheadWithNativeVideo();
			expect(video.currentTime).toBe(11.5);

			video.currentTime = 12;
			video.setPaused(true);
			video.setEnded(true);
			controller.handleNativePause();
			controller.handleEnded();

			expect(video.currentTime).toBe(11.9);
			expect(controller.getSnapshot().playbackRequested).toBe(true);
			expect(controller.getCommittedPlayheadUs()).toBe(11_900_000);
			await flushMicrotasks();
			expect(video.play).toHaveBeenCalledTimes(2);

			// A duplicate ended event while already wrapped does not restart again.
			video.setEnded(false);
			controller.handleEnded();
			expect(video.play).toHaveBeenCalledTimes(2);
		});

		it("wraps from the audio clock while the follower is starting and via audio notifications when rAF is suspended", async () => {
			const followerPlay = createDeferred<void>();
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo({ currentTime: 11.5 });
			video.play.mockImplementationOnce(() => {
				video.setPaused(false);
				return followerPlay.promise;
			});
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				selection: { endUs: DURATION_US, startUs: 11_900_000 },
				video,
			});

			controller.toggleSelectionLoop();
			await controller.togglePlayback();
			expect(video.play).toHaveBeenCalledTimes(1);
			expect(controller.getSnapshot().isPlaying).toBe(false);
			expect(engine.setPlaybackEnd).toHaveBeenLastCalledWith(12);

			engine.setCurrentTimeSeconds(12);
			controller.syncPlayheadWithNativeVideo();
			expect(engine.setTime).toHaveBeenLastCalledWith(11.9);
			expect(controller.getSnapshot().playbackRequested).toBe(true);
			followerPlay.resolve();
			await flushMicrotasks();

			// Background-tab wrap driven purely by audio engine subscriber notification.
			controller.syncSelection({ endUs: 6_000_000, startUs: 2_000_000 });
			engine.setCurrentTimeSeconds(3);
			engine.setPlaybackState("playing");
			engine.setCurrentTimeSeconds(6);
			engine.setPlaybackState("playing");
			expect(engine.setTime).toHaveBeenLastCalledWith(2);
			expect(controller.getCommittedPlayheadUs()).toBe(2_000_000);
		});
	});

	describe("rate, volume, mute, closed audio context, and lifecycle", () => {
		it("applies rate, volume, mute, and blocks playback when the audio context is closed", async () => {
			const engine = createFakeAudioEngine();
			const video = createFakeVideo();
			const { controller, updateClockMode } = setupController({
				engine,
				previewClockMode: "native-video",
				video,
			});

			controller.setPreviewPlaybackRate(1.5);
			expect(video.playbackRate).toBe(1.5);
			expect(controller.getPlaybackRate()).toBe(1.5);

			controller.setPreviewVolume(0.25);
			expect(video.volume).toBe(0.25);
			expect(controller.getSnapshot().volume).toBe(0.25);

			controller.toggleMuted();
			expect(video.muted).toBe(true);
			expect(controller.getSnapshot().muted).toBe(true);

			// Switching to audio-master forces muted video regardless of user mute flag.
			controller.toggleMuted();
			expect(video.muted).toBe(false);
			updateClockMode("audio-master");
			controller.syncVideoMuted();
			expect(video.muted).toBe(true);

			// Closed audio context rejects play commands and leaves transport paused.
			controller.attachAudioEngine();
			engine.setPlaybackState("closed");
			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(false);
			expect(engine.play).not.toHaveBeenCalled();
			expect(engine.setTime).not.toHaveBeenCalled();
		});

		it("resets playhead, loop, and playback state on resetForSource and cleans up on dispose", async () => {
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const video = createFakeVideo();
			const { controller } = setupController({
				engine,
				previewClockMode: "audio-master",
				video,
			});

			controller.seekToUs(4_000_000);
			controller.toggleSelectionLoop();
			await controller.togglePlayback();
			await flushMicrotasks();

			const playheadListener = vi.fn();
			controller.subscribePlayheadUs(playheadListener);
			controller.resetForSource();
			expect(controller.getPlayheadUs()).toBe(0);
			expect(controller.getCommittedPlayheadUs()).toBe(0);
			expect(controller.getSnapshot().selectionLoopEnabled).toBe(false);
			expect(controller.getSnapshot().playbackRequested).toBe(false);
			expect(playheadListener).toHaveBeenCalledTimes(1);

			controller.dispose();
			expect(engine.pause).toHaveBeenCalled();
		});
	});

	describe("audio-only playback without a video element", () => {
		it("plays, pauses, advances playhead, seeks, changes speed, loops selection, and stops at end with getVideo() === null", async () => {
			const engine = createFakeAudioEngine({
				setTimeUpdatesCurrentTime: true,
			});
			const { controller, updateClockMode } = setupController({
				engine,
				previewClockMode: "audio-master-pending",
				selection: { startUs: 2_000_000, endUs: 5_000_000 },
				video: null,
			});

			// Deferred playback starts once audio-master becomes ready even without a <video>.
			await controller.togglePlayback();
			expect(controller.getSnapshot().playbackRequested).toBe(true);
			expect(controller.getSnapshot().isPlaying).toBe(false);

			updateClockMode("audio-master");
			controller.attachAudioEngine();
			controller.flushDeferredPlayback();
			await flushMicrotasks();

			expect(engine.play).toHaveBeenCalledTimes(1);
			expect(controller.getSnapshot().isPlaying).toBe(true);

			// Playhead advances from PreviewAudioEngine clock.
			engine.setCurrentTimeSeconds(1.5);
			controller.syncPlayheadWithNativeVideo({ timestampMs: 100 });
			expect(controller.getPlayheadUs()).toBe(1_500_000);
			expect(controller.getCommittedPlayheadUs()).toBe(1_500_000);

			// Playback speed updates forward to audio engine.
			controller.setPreviewPlaybackRate(1.5);
			expect(engine.setPlaybackRate).toHaveBeenCalledWith(1.5);
			expect(controller.getSnapshot().playbackRate).toBe(1.5);

			// Committed seek during audio-only playback updates engine time directly without pausing.
			controller.seekWithScrubPreview(3_000_000);
			expect(controller.getPlayheadUs()).toBe(3_000_000);
			expect(engine.setTime).toHaveBeenLastCalledWith(3);
			expect(controller.getSnapshot().isPlaying).toBe(true);

			// Selection loop wraps back to selection.startUs when passing selection.endUs.
			controller.toggleSelectionLoop();
			expect(controller.getSnapshot().selectionLoopEnabled).toBe(true);
			engine.setCurrentTimeSeconds(5.05);
			controller.syncPlayheadWithNativeVideo({ timestampMs: 200 });
			expect(controller.getPlayheadUs()).toBe(2_000_000);
			expect(engine.setTime).toHaveBeenLastCalledWith(2);

			// Disable loop and verify stopping cleanly at media end.
			controller.toggleSelectionLoop();
			engine.setCurrentTimeSeconds(DURATION_US / 1_000_000);
			controller.syncPlayheadWithNativeVideo({ timestampMs: 300 });
			expect(controller.getPlayheadUs()).toBe(DURATION_US);
			expect(controller.getSnapshot().isPlaying).toBe(false);
			expect(controller.getSnapshot().playbackRequested).toBe(false);
			expect(engine.pause).toHaveBeenCalled();

			// Seek while paused and resume from the new playhead.
			controller.seekWithScrubPreview(4_000_000);
			expect(controller.getPlayheadUs()).toBe(4_000_000);
			await controller.togglePlayback();
			await flushMicrotasks();
			expect(controller.getSnapshot().isPlaying).toBe(true);
			expect(engine.setTime).toHaveBeenLastCalledWith(4);

			await controller.togglePlayback();
			expect(controller.getSnapshot().isPlaying).toBe(false);
		});
	});
});

function setupController({
	canResyncTo,
	engine = createFakeAudioEngine(),
	previewClockMode = "audio-master",
	selection = FULL_SELECTION,
	video = createFakeVideo(),
}: {
	canResyncTo?: (timeSeconds: number) => boolean;
	engine?: ReturnType<typeof createFakeAudioEngine>;
	previewClockMode?: PreviewClockMode;
	selection?: Selection;
	video?: ReturnType<typeof createFakeVideo> | null;
}) {
	let clockMode = previewClockMode;
	let currentCanResyncTo = canResyncTo;
	let currentSelection = selection;

	function currentBindings(): PreviewSyncBindings {
		return {
			canResyncTo: currentCanResyncTo,
			durationUs: DURATION_US,
			frameDurationUs: FRAME_30FPS_US,
			getAudioEngine: () => engine as unknown as PreviewAudioEngine,
			getVideo: () => video,
			previewClockMode: clockMode,
			selection: currentSelection,
		};
	}

	const controller = createPreviewSyncController(currentBindings());
	controller.syncVideoMuted();
	controller.attachAudioEngine();

	return {
		controller,
		updateCanResyncTo(next: ((timeSeconds: number) => boolean) | undefined) {
			currentCanResyncTo = next;
			controller.updateBindings(currentBindings());
		},
		updateClockMode(next: PreviewClockMode) {
			clockMode = next;
			controller.updateBindings(currentBindings());
		},
		updateSelection(next: Selection) {
			currentSelection = next;
			controller.updateBindings(currentBindings());
			controller.syncSelection(next);
		},
	};
}

function createFakeVideo({
	applyCurrentTimeWrites = true,
	currentTime = 0,
}: {
	applyCurrentTimeWrites?: boolean;
	currentTime?: number;
} = {}) {
	let currentTimeValue = currentTime;
	let paused = true;
	let ended = false;
	let seeking = false;
	const writes: number[] = [];

	const play = vi.fn(async () => {
		paused = false;
	});
	const pause = vi.fn(() => {
		paused = true;
	});

	const handle: PreviewMediaTransportHandle & {
		clearCurrentTimeWrites: () => void;
		currentTimeWrites: () => number[];
		pause: ReturnType<typeof vi.fn>;
		play: ReturnType<typeof vi.fn<() => Promise<void>>>;
		setEnded: (next: boolean) => void;
		setPaused: (next: boolean) => void;
		setRawCurrentTime: (next: number) => void;
		setSeeking: (next: boolean) => void;
	} = {
		get currentTime() {
			return currentTimeValue;
		},
		set currentTime(next: number) {
			if (applyCurrentTimeWrites) currentTimeValue = next;
			writes.push(next);
		},
		get ended() {
			return ended;
		},
		muted: false,
		pause,
		get paused() {
			return paused;
		},
		play,
		playbackRate: 1,
		get seeking() {
			return seeking;
		},
		volume: 1,
		clearCurrentTimeWrites() {
			writes.length = 0;
		},
		currentTimeWrites() {
			return [...writes];
		},
		setEnded(next: boolean) {
			ended = next;
		},
		setPaused(next: boolean) {
			paused = next;
		},
		setRawCurrentTime(next: number) {
			currentTimeValue = next;
		},
		setSeeking(next: boolean) {
			seeking = next;
		},
	};

	return handle;
}

function createFakeAudioEngine({
	currentTimeSeconds = 0,
	setTimeUpdatesCurrentTime = false,
}: {
	currentTimeSeconds?: number;
	setTimeUpdatesCurrentTime?: boolean;
} = {}) {
	let currentTime = currentTimeSeconds;
	let state: PreviewAudioPlaybackState = "paused";
	const listeners = new Set<() => void>();
	const setPlaybackState = (next: PreviewAudioPlaybackState) => {
		state = next;
		for (const listener of listeners) listener();
	};
	return {
		destroy: vi.fn(),
		getCurrentTime: vi.fn(() => currentTime),
		getPlaybackState: () => state,
		getStatus: vi.fn(() => "ready" as const),
		pause: vi.fn(() => setPlaybackState("paused")),
		play: vi.fn(async () => setPlaybackState("playing")),
		readMeterSnapshot: vi.fn(() => emptyMeterSnapshot),
		retryTrack: vi.fn(async () => {}),
		setCurrentTimeSeconds(next: number) {
			currentTime = next;
		},
		setOutputGain: vi.fn(),
		setPlaybackEnd: vi.fn(),
		setPlaybackRate: vi.fn(),
		setPlaybackState,
		setTime: vi.fn((next: number) => {
			if (setTimeUpdatesCurrentTime) currentTime = next;
		}),
		setTrackChannelMode: vi.fn(),
		setTrackGain: vi.fn(),
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

const emptyMeterSnapshot: PreviewAudioEngineMeterSnapshot = {
	combinedState: {
		channels: [],
		partial: false,
		status: "ready",
	},
	trackStates: {},
};

function createDeferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

async function flushMicrotasks() {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}
