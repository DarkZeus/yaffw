import type { MediaTimeUs, Selection } from "@/editor-core/model";
import { browserNowMs } from "@/lib/browser-animation-frame";
import { clamp } from "@/lib/clamp";
import type {
	PreviewAudioEngine,
	PreviewAudioPlaybackState,
} from "../../audio/types/preview-audio-engine.types";
import type { ScrubPreviewTransport } from "../scrub/use-scrub-preview";
import type { PreviewClockMode } from "./preview-clock-mode";
import { createSelectionLoop } from "./selection-loop";
import {
	followerSeekHasSettled,
	planVideoFollowerSync,
} from "./video-follower-sync";

const PREVIEW_PLAYHEAD_UI_COMMIT_INTERVAL_MS = 50;
const PREVIEW_PLAYHEAD_UI_COMMIT_JUMP_US = 50_000;
const VIDEO_SEEK_READY_TIMEOUT_MS = 350;
const EXISTING_SEEK_REUSE_TOLERANCE_SECONDS = 0.05;
const PAUSED_FRAME_RESYNC_TOLERANCE_SECONDS = 0.05;
const VIDEO_FRAME_SAMPLE_STALE_MS = 150;

export type PreviewMediaTransportHandle = {
	currentTime: number;
	readonly ended: boolean;
	readonly paused: boolean;
	readonly seeking?: boolean;
	muted: boolean;
	pause: () => Promise<void> | void;
	play: () => Promise<void>;
	playbackRate: number;
	volume: number;
	addEventListener?: (
		type: string,
		listener: () => void,
		options?: AddEventListenerOptions | boolean,
	) => void;
	removeEventListener?: (type: string, listener: () => void) => void;
	requestVideoFrameCallback?: (
		callback: (
			now: number,
			metadata: { mediaTime: number; presentedFrames: number },
		) => void,
	) => number;
	cancelVideoFrameCallback?: (handle: number) => void;
};

type PlayheadCommitOptions =
	| { kind: "force" }
	| { kind: "throttled"; timestampMs: number };

export type PreviewSyncOptions = {
	timestampMs?: number;
};

type PlaybackRequest = { origin: "command" | "native" };

type PreviewPlayback =
	| { phase: "paused"; request: null }
	| {
			phase: "starting" | "playing" | "resuming";
			request: PlaybackRequest;
	  };

export type PreviewSyncSnapshot = {
	audioPlaybackState: PreviewAudioPlaybackState;
	isPlaying: boolean;
	muted: boolean;
	playbackPhase: PreviewPlayback["phase"];
	playbackRate: number;
	playbackRequested: boolean;
	selectionLoopEnabled: boolean;
	volume: number;
};

export type PreviewSyncBindings = {
	canResyncTo?: (timeSeconds: number) => boolean;
	durationUs: MediaTimeUs;
	frameDurationUs: MediaTimeUs;
	getAudioEngine: () => PreviewAudioEngine | null;
	getVideo: () => PreviewMediaTransportHandle | null;
	previewClockMode: PreviewClockMode;
	scrubPreview?: ScrubPreviewTransport;
	selection: Selection;
	waitForFragment?: (
		timeSeconds: number,
		ownsPlayback: () => boolean,
	) => Promise<void>;
};

const PAUSED_PLAYBACK: PreviewPlayback = { phase: "paused", request: null };

/**
 * Plain TypeScript transport and A/V synchronization controller.
 * Owns volatile playback state, Selection loop state, coordinated A/V startup,
 * universal stall holding, and smooth PLL video-follower synchronization.
 */
export function createPreviewSyncController(
	initialBindings: PreviewSyncBindings,
) {
	let bindings = initialBindings;
	const selectionLoop = createSelectionLoop(initialBindings.selection);

	let playheadUs: MediaTimeUs = 0;
	let committedPlayheadUs: MediaTimeUs = 0;
	let playheadCommitTimestampMs: number | null = null;
	let playback: PreviewPlayback = PAUSED_PLAYBACK;
	let audioPlaybackState: PreviewAudioPlaybackState = "paused";
	let playbackRate = 1;
	let muted = false;
	let volume = 1;

	let previewScrubActive = false;
	let pendingVideoFollowerSeekSeconds: number | null = null;
	let lastHardResyncMs: number | null = null;
	let pausedAudioEngine: PreviewAudioEngine | null = null;
	let deferredPlaybackRequest: PlaybackRequest | null = null;
	let videoBufferingRequest: PlaybackRequest | null = null;
	let videoFrameSample: { mediaTime: number; sampledAtMs: number } | null =
		null;

	let boundAudioEngine: PreviewAudioEngine | null = null;
	let boundAudioUnsubscribe: (() => void) | null = null;
	let followerStart: { request: PlaybackRequest } | null = null;

	const playheadListeners = new Set<() => void>();
	const stateListeners = new Set<() => void>();
	let snapshot: PreviewSyncSnapshot = buildSnapshot();

	function buildSnapshot(): PreviewSyncSnapshot {
		return {
			audioPlaybackState,
			isPlaying: playback.phase === "playing",
			muted,
			playbackPhase: playback.phase,
			playbackRate,
			playbackRequested: playback.phase !== "paused",
			selectionLoopEnabled: selectionLoop.enabled,
			volume,
		};
	}

	function emitStateChange() {
		const next = buildSnapshot();
		if (
			next.audioPlaybackState === snapshot.audioPlaybackState &&
			next.isPlaying === snapshot.isPlaying &&
			next.muted === snapshot.muted &&
			next.playbackPhase === snapshot.playbackPhase &&
			next.playbackRate === snapshot.playbackRate &&
			next.playbackRequested === snapshot.playbackRequested &&
			next.selectionLoopEnabled === snapshot.selectionLoopEnabled &&
			next.volume === snapshot.volume
		) {
			return;
		}
		snapshot = next;
		for (const listener of stateListeners) listener();
	}

	function notifyPlayheadListeners() {
		for (const listener of playheadListeners) listener();
	}

	function isAudioMasterActive() {
		return bindings.previewClockMode === "audio-master";
	}

	function isNativeVideoClockActive() {
		return bindings.previewClockMode === "native-video";
	}

	function setPlayback(next: PreviewPlayback) {
		playback = next;
		emitStateChange();
	}

	function setAudioPlaybackState(next: PreviewAudioPlaybackState) {
		if (audioPlaybackState === next) return;
		audioPlaybackState = next;
		emitStateChange();
	}

	function commitPlayheadState(
		nextPlayheadUs: MediaTimeUs,
		options: PlayheadCommitOptions,
	) {
		const previousCommitted = committedPlayheadUs;
		const previousTimestamp = playheadCommitTimestampMs;
		const shouldCommit =
			options.kind === "force" ||
			previousTimestamp === null ||
			Math.abs(nextPlayheadUs - previousCommitted) >=
				PREVIEW_PLAYHEAD_UI_COMMIT_JUMP_US ||
			options.timestampMs - previousTimestamp >=
				PREVIEW_PLAYHEAD_UI_COMMIT_INTERVAL_MS;

		if (!shouldCommit) return;

		const changed = previousCommitted !== nextPlayheadUs;
		committedPlayheadUs = nextPlayheadUs;
		playheadCommitTimestampMs =
			options.kind === "throttled" ? options.timestampMs : browserNowMs();
		if (changed) notifyPlayheadListeners();
	}

	function setPlayheadUs(
		nextPlayheadUs: MediaTimeUs,
		options: PlayheadCommitOptions = { kind: "force" },
	) {
		const clamped = clamp(Math.round(nextPlayheadUs), 0, bindings.durationUs);
		playheadUs = clamped;
		commitPlayheadState(clamped, options);
	}

	function syncAudioLoopEnd() {
		if (!isAudioMasterActive()) return;
		const endUs = selectionLoop.getPlaybackEndUs();
		bindings
			.getAudioEngine()
			?.setPlaybackEnd(endUs === null ? null : endUs / 1_000_000);
	}

	function restoreVideoRate(video: PreviewMediaTransportHandle | null) {
		if (video && video.playbackRate !== playbackRate) {
			video.playbackRate = playbackRate;
		}
	}

	function applyFollowerSyncPlan(
		video: PreviewMediaTransportHandle,
		audioTimeSeconds: number,
		nowMs: number,
	) {
		const videoTimeSeconds = readFollowerVideoTimeSeconds(video, nowMs);
		const plan = planVideoFollowerSync({
			audioTimeSeconds,
			canResyncTo: bindings.canResyncTo,
			currentVideoPlaybackRate: video.playbackRate,
			frameDurationUs: bindings.frameDurationUs,
			lastHardResyncMs,
			nominalPlaybackRate: playbackRate,
			nowMs,
			pendingSeekSeconds: pendingVideoFollowerSeekSeconds,
			videoSeeking: video.seeking === true,
			videoTimeSeconds,
		});

		if (plan.action === "hard-resync") {
			if (video.playbackRate !== plan.playbackRate) {
				video.playbackRate = plan.playbackRate;
			}
			video.currentTime = plan.targetSeconds;
			pendingVideoFollowerSeekSeconds = plan.targetSeconds;
			lastHardResyncMs = nowMs;
			videoFrameSample = null;
			return;
		}

		if (plan.action === "rate") {
			video.playbackRate = plan.playbackRate;
		}
	}

	function readFollowerVideoTimeSeconds(
		video: PreviewMediaTransportHandle,
		nowMs: number,
	) {
		const sample = videoFrameSample;
		if (
			sample !== null &&
			!video.paused &&
			!video.seeking &&
			nowMs >= sample.sampledAtMs &&
			nowMs - sample.sampledAtMs < VIDEO_FRAME_SAMPLE_STALE_MS
		) {
			const projected =
				sample.mediaTime +
				((nowMs - sample.sampledAtMs) / 1000) * video.playbackRate;
			if (
				Number.isFinite(projected) &&
				Math.abs(projected - video.currentTime) <= 0.1
			) {
				return projected;
			}
		}
		return video.currentTime;
	}

	function setPreviewTransportTime(nextPlayheadUs: MediaTimeUs) {
		selectionLoop.reposition(nextPlayheadUs);
		const nextTimeSeconds = nextPlayheadUs / 1_000_000;
		const video = bindings.getVideo();
		videoFrameSample = null;
		lastHardResyncMs = null;

		if (video) {
			bindings.scrubPreview?.onNativeSeekRequested(nextPlayheadUs);
			pendingVideoFollowerSeekSeconds = setVideoFollowerTime(
				video,
				nextPlayheadUs,
			)
				? nextTimeSeconds
				: null;
		} else {
			pendingVideoFollowerSeekSeconds = null;
		}

		if (isAudioMasterActive()) {
			syncAudioLoopEnd();
			void bindings.getAudioEngine()?.setTime(nextTimeSeconds);
		}
	}

	function wrapSelectionLoopAt(playbackTimeUs: MediaTimeUs) {
		const startUs = selectionLoop.advancePlayback(playbackTimeUs);
		if (startUs === null) return false;
		setPreviewTransportTime(startUs);
		setPlayheadUs(startUs);
		return true;
	}

	function stopAtAudioMediaEnd(video: PreviewMediaTransportHandle | null) {
		pendingVideoFollowerSeekSeconds = video
			? bindings.durationUs / 1_000_000
			: null;
		pausePlayback();
		if (video) setVideoFollowerTime(video, bindings.durationUs);
		setPlayheadUs(bindings.durationUs);
	}

	function seekToUs(nextPlayheadUs: MediaTimeUs) {
		const clamped = clamp(Math.round(nextPlayheadUs), 0, bindings.durationUs);
		previewScrubActive = false;
		pausedAudioEngine = null;
		setPreviewTransportTime(clamped);
		setPlayheadUs(clamped);
	}

	function pausePlayback() {
		deferredPlaybackRequest = null;
		videoBufferingRequest = null;
		followerStart = null;
		videoFrameSample = null;
		lastHardResyncMs = null;
		setPlayback(PAUSED_PLAYBACK);
		const video = bindings.getVideo();
		pauseVideo(video);
		restoreVideoRate(video);
		bindings.getAudioEngine()?.pause();
	}

	function previewScrubToUs(nextPlayheadUs: MediaTimeUs) {
		const clamped = clamp(Math.round(nextPlayheadUs), 0, bindings.durationUs);
		if (!previewScrubActive) {
			previewScrubActive = true;
			pausedAudioEngine = null;
			pausePlayback();
		}
		pendingVideoFollowerSeekSeconds = clamped / 1_000_000;
		selectionLoop.reposition(clamped);
		setPlayheadUs(clamped);
	}

	function seekWithScrubPreview(nextPlayheadUs: MediaTimeUs) {
		if (!bindings.getVideo() && !isNativeVideoClockActive()) {
			seekToUs(nextPlayheadUs);
			return;
		}

		if (isAudioMasterActive() && playback.phase === "resuming") {
			seekToUs(nextPlayheadUs);
			return;
		}

		previewScrubToUs(nextPlayheadUs);
		if (bindings.waitForFragment) {
			// A committed seek primes the MSE buffer while the scrub frame is visible.
			const video = bindings.getVideo();
			if (video) setVideoFollowerTime(video, playheadUs);
		}
	}

	async function startPlayback(recover = false) {
		const video = bindings.getVideo();

		if (bindings.previewClockMode === "audio-master-pending") {
			if (!recover && !playback.request) {
				const request: PlaybackRequest = { origin: "command" };
				deferredPlaybackRequest = request;
				setPlayback({ phase: "starting", request });
			}
			return;
		}
		deferredPlaybackRequest = null;

		const engine = bindings.getAudioEngine();
		const audioMaster = isAudioMasterActive();
		if (audioMaster && !engine) return;
		if (!audioMaster && !video) return;

		const audioState = audioMaster ? engine?.getPlaybackState() : undefined;
		if (audioState === "closed") {
			if (playback.request) pausePlayback();
			return;
		}
		if (
			recover &&
			(!playback.request ||
				(audioState !== "interrupted" &&
					audioState !== "resuming" &&
					audioState !== "recovery-required"))
		) {
			return;
		}

		const previouslyPausedAudioEngine = pausedAudioEngine;
		pausedAudioEngine = null;
		const request: PlaybackRequest = { origin: "command" };
		setPlayback({
			phase: recover && playback.phase === "resuming" ? "resuming" : "starting",
			request,
		});

		try {
			if (audioMaster && engine) {
				if (video) {
					video.muted = true;
					restoreVideoRate(video);
				}
				let videoReady: Promise<void> | undefined;

				if (!recover) {
					const pendingSeek = pendingVideoFollowerSeekSeconds;
					const resumingPausedWindow =
						previouslyPausedAudioEngine === engine && pendingSeek === null;
					const start = resolveAudioMasterPlaybackStartSeconds({
						currentTime: resumingPausedWindow
							? engine.getCurrentTime()
							: video
								? video.currentTime
								: playheadUs / 1_000_000,
						durationUs: bindings.durationUs,
						pendingSeekSeconds: pendingSeek,
						playheadUs,
					});
					const startUs = secondsToMicroseconds(start);
					selectionLoop.reposition(startUs);
					syncAudioLoopEnd();

					if (!resumingPausedWindow) {
						void engine.setTime(start);
						if (!video) {
							pendingVideoFollowerSeekSeconds = null;
						} else {
							if (pendingSeek !== null) {
								bindings.scrubPreview?.onNativeSeekRequested(startUs);
								setVideoFollowerTime(video, startUs);
							}
							const waitForFragment =
								pendingSeek !== null ? bindings.waitForFragment : undefined;
							const needsSeekSettle = video.seeking === true;
							if (waitForFragment || needsSeekSettle) {
								const ownsRequest = () => playback.request === request;
								videoReady = (async () => {
									if (waitForFragment) {
										await waitForFragment(start, ownsRequest);
									}
									if (ownsRequest() && video.seeking === true) {
										await waitForVideoSeeked(video);
									}
								})();
							}
						}
					}
				}

				previewScrubActive = false;
				// Call synchronously in the user gesture; engine owns AudioContext resume
				// and bounded window priming.
				await engine.play(videoReady);
				return;
			}

			if (!video) return;

			if (previewScrubActive || bindings.scrubPreview?.hasTarget()) {
				const targetUs = playheadUs;
				bindings.scrubPreview?.onNativeSeekRequested(targetUs);
				setVideoFollowerTime(video, targetUs);
			}
			previewScrubActive = false;
			restoreVideoRate(video);
			selectionLoop.reposition(secondsToMicroseconds(video.currentTime));
			const completeHandoff = bindings.scrubPreview?.capturePlaybackHandoff();
			await video.play();
			if (bindings.getVideo() !== video) return;
			if (playback.request !== request) {
				if (!playback.request) pauseVideo(video);
				return;
			}
			if (video.ended) return;
			if (video.paused) {
				pausePlayback();
				return;
			}
			completeHandoff?.();
			setPlayback({ phase: "playing", request });
		} catch {
			if (playback.request === request && bindings.getVideo() === video) {
				pausePlayback();
			}
		}
	}

	async function togglePlayback() {
		if (playback.request) {
			pausedAudioEngine = isAudioMasterActive()
				? bindings.getAudioEngine()
				: null;
			pausePlayback();
			return;
		}
		await startPlayback();
	}

	function setPreviewPlaybackRate(nextRate: number) {
		playbackRate = nextRate;
		const video = bindings.getVideo();
		if (video) {
			video.playbackRate = nextRate;
		}
		void bindings.getAudioEngine()?.setPlaybackRate(nextRate);
		emitStateChange();
	}

	function setPreviewVolume(nextVolume: number) {
		volume = nextVolume;
		const video = bindings.getVideo();
		if (video) {
			video.volume = nextVolume;
		}
		emitStateChange();
	}

	function toggleMuted() {
		muted = !muted;
		syncVideoMuted();
		emitStateChange();
	}

	function syncVideoMuted() {
		const video = bindings.getVideo();
		if (video) {
			video.muted = !isNativeVideoClockActive() || muted;
		}
	}

	function readLoopPositionUs() {
		if (
			!playback.request ||
			previewScrubActive ||
			bindings.scrubPreview?.hasTarget()
		) {
			return playheadUs;
		}
		const engine = isAudioMasterActive() ? bindings.getAudioEngine() : null;
		if (engine) return secondsToMicroseconds(engine.getCurrentTime());
		const video = bindings.getVideo();
		return video ? finiteVideoPlayheadUs(video, playheadUs) : playheadUs;
	}

	function toggleSelectionLoop() {
		const enabled = !selectionLoop.enabled;
		selectionLoop.setEnabled(enabled, readLoopPositionUs());
		syncAudioLoopEnd();
		emitStateChange();
	}

	function syncAudioPlayback() {
		const engine = boundAudioEngine;
		const video = bindings.getVideo();
		if (!isAudioMasterActive() || !engine) return;

		const state = engine.getPlaybackState();
		setAudioPlaybackState(state);
		const { phase, request } = playback;

		if (!request) {
			followerStart = null;
			pauseVideo(video);
			restoreVideoRate(video);
			if (state === "playing") engine.pause();
			return;
		}

		if (videoBufferingRequest === request) {
			if (state === "paused" || state === "buffering") return;
			videoBufferingRequest = null;
			if (
				state === "playing" &&
				followerStart?.request === request &&
				phase !== "playing" &&
				(!video || !video.paused)
			) {
				setPlayback({ phase: "playing", request });
			}
		}

		if (state !== "playing") {
			const audioHadStarted = followerStart?.request === request;
			followerStart = null;
			pauseVideo(video);
			restoreVideoRate(video);
			if (state === "closed") setPlayback(PAUSED_PLAYBACK);
			else if (phase === "playing" || audioHadStarted)
				setPlayback({ phase: "resuming", request });
			if (
				state !== "paused" &&
				!previewScrubActive &&
				!bindings.scrubPreview?.hasTarget()
			) {
				const time = secondsToMicroseconds(engine.getCurrentTime());
				if (video) setVideoFollowerTime(video, time);
				setPlayheadUs(time);
			}
			return;
		}

		if (followerStart?.request === request) {
			// Background-tab safe boundary check driven by the audio controller's tick().
			const renderingPlayheadUs = secondsToMicroseconds(
				engine.getCurrentTime(),
			);
			if (wrapSelectionLoopAt(renderingPlayheadUs)) return;
			if (renderingPlayheadUs >= bindings.durationUs) {
				stopAtAudioMediaEnd(video);
			}
			return;
		}

		const start = { request };
		followerStart = start;

		if (!video) {
			pendingVideoFollowerSeekSeconds = null;
			setPlayback({ phase: "playing", request });
			return;
		}

		video.muted = true;
		restoreVideoRate(video);

		const followerTimeUs = secondsToMicroseconds(engine.getCurrentTime());
		const followerTimeSeconds = followerTimeUs / 1_000_000;
		const alreadySeekingNearTarget =
			video.seeking === true &&
			pendingVideoFollowerSeekSeconds !== null &&
			Math.abs(pendingVideoFollowerSeekSeconds - followerTimeSeconds) <=
				EXISTING_SEEK_REUSE_TOLERANCE_SECONDS;
		if (!alreadySeekingNearTarget) {
			bindings.scrubPreview?.onNativeSeekRequested(followerTimeUs);
			if (setVideoFollowerTime(video, followerTimeUs)) {
				pendingVideoFollowerSeekSeconds = followerTimeSeconds;
			}
		}

		const completeHandoff = bindings.scrubPreview?.capturePlaybackHandoff();
		const ownsStart = () =>
			boundAudioEngine === engine &&
			bindings.getVideo() === video &&
			playback.request === request &&
			engine.getPlaybackState() === "playing" &&
			followerStart === start;

		void video
			.play()
			.then(() => {
				if (!ownsStart()) {
					if (
						bindings.getVideo() === video &&
						!followerStart &&
						videoBufferingRequest !== request
					) {
						pauseVideo(video);
					}
					return;
				}
				if (video.paused) {
					pausePlayback();
					return;
				}

				const liveTimeSeconds = engine.getCurrentTime();
				if (
					pendingVideoFollowerSeekSeconds !== null &&
					followerSeekHasSettled({
						frameDurationUs: bindings.frameDurationUs,
						pendingSeekSeconds: pendingVideoFollowerSeekSeconds,
						videoTimeSeconds: video.currentTime,
					})
				) {
					pendingVideoFollowerSeekSeconds = null;
				}
				applyFollowerSyncPlan(video, liveTimeSeconds, browserNowMs());
				completeHandoff?.();
				setPlayback({ phase: "playing", request });
			})
			.catch(() => {
				if (ownsStart()) pausePlayback();
			});
	}

	function syncPlayheadWithNativeVideo(options?: PreviewSyncOptions) {
		const video = bindings.getVideo();
		const audioMaster = isAudioMasterActive();
		if (
			previewScrubActive ||
			(!video && !audioMaster) ||
			(video && isNativeVideoClockActive() && video.ended)
		) {
			return;
		}

		const engine = audioMaster ? bindings.getAudioEngine() : null;
		if (!video && !engine) return;
		const isPlaying = playback.phase === "playing";
		const renderingPlaybackActive = Boolean(
			playback.request &&
			(engine ? engine.getPlaybackState() === "playing" : isPlaying),
		);
		const scrubOwnsPlayhead = Boolean(bindings.scrubPreview?.hasTarget());
		if (scrubOwnsPlayhead && !(engine && renderingPlaybackActive)) return;

		if (
			video &&
			audioMaster &&
			!isPlaying &&
			!playback.request &&
			audioPlaybackState !== "closed"
		) {
			const pendingSeek = pendingVideoFollowerSeekSeconds;
			const nextPlayheadUs =
				pendingSeek === null
					? finiteVideoPlayheadUs(video, playheadUs)
					: secondsToMicroseconds(pendingSeek);

			if (
				pendingSeek !== null &&
				followerSeekHasSettled({
					frameDurationUs: bindings.frameDurationUs,
					pendingSeekSeconds: pendingSeek,
					videoTimeSeconds: video.currentTime,
				})
			) {
				pendingVideoFollowerSeekSeconds = null;
			} else if (pendingSeek !== null) {
				setVideoFollowerTime(video, nextPlayheadUs);
			} else if (
				engine &&
				pausedAudioEngine === engine &&
				Math.abs(nextPlayheadUs / 1_000_000 - engine.getCurrentTime()) >
					PAUSED_FRAME_RESYNC_TOLERANCE_SECONDS
			) {
				// Visible frame diverged materially while paused; do not jump back on resume.
				pausedAudioEngine = null;
			}

			selectionLoop.reposition(nextPlayheadUs);
			setPlayheadUs(nextPlayheadUs);
			return;
		}

		if (!video && !renderingPlaybackActive) return;

		const transportTimeSeconds =
			engine?.getCurrentTime() ?? video?.currentTime ?? playheadUs / 1_000_000;
		const renderingPlayheadUs = secondsToMicroseconds(transportTimeSeconds);
		if (renderingPlaybackActive && wrapSelectionLoopAt(renderingPlayheadUs)) {
			return;
		}
		if (
			renderingPlaybackActive &&
			audioMaster &&
			renderingPlayheadUs >= bindings.durationUs
		) {
			stopAtAudioMediaEnd(video);
			return;
		}
		if (scrubOwnsPlayhead || videoBufferingRequest) return;

		if (
			video &&
			pendingVideoFollowerSeekSeconds !== null &&
			followerSeekHasSettled({
				frameDurationUs: bindings.frameDurationUs,
				pendingSeekSeconds: pendingVideoFollowerSeekSeconds,
				videoTimeSeconds: video.currentTime,
			})
		) {
			pendingVideoFollowerSeekSeconds = null;
		}

		const nowMs = options?.timestampMs ?? browserNowMs();
		if (video && audioMaster && engine && renderingPlaybackActive) {
			applyFollowerSyncPlan(video, transportTimeSeconds, nowMs);
		}

		if (!isPlaying) {
			if (!playback.request) selectionLoop.reposition(renderingPlayheadUs);
			setPlayheadUs(renderingPlayheadUs);
			return;
		}

		setPlayheadUs(renderingPlayheadUs, {
			kind: "throttled",
			timestampMs: nowMs,
		});
	}

	function handleEnded() {
		const video = bindings.getVideo();
		if (
			!isNativeVideoClockActive() ||
			!video?.ended ||
			previewScrubActive ||
			bindings.scrubPreview?.hasTarget()
		) {
			return;
		}

		if (playback.request && wrapSelectionLoopAt(bindings.durationUs)) {
			void startPlayback();
			return;
		}

		pausePlayback();
		setPlayheadUs(bindings.durationUs);
	}

	function handleNativePause() {
		const video = bindings.getVideo();
		if (!video?.paused || video.ended) return;
		if (!isNativeVideoClockActive()) {
			if (
				isAudioMasterActive() &&
				!videoBufferingRequest &&
				playback.phase === "playing" &&
				playback.request &&
				bindings.getAudioEngine()?.getPlaybackState() === "playing"
			) {
				followerStart = null;
				syncAudioPlayback();
			}
			return;
		}
		if (
			!playback.request ||
			(playback.phase === "starting" && playback.request.origin === "command")
		) {
			return;
		}
		pausePlayback();
	}

	function handleNativePlay() {
		const video = bindings.getVideo();
		if (!video || video.paused || video.ended) return;
		if (!isNativeVideoClockActive()) {
			if (
				!playback.request ||
				bindings.getAudioEngine()?.getPlaybackState() !== "playing"
			) {
				pauseVideo(video);
			}
			return;
		}
		if (previewScrubActive) {
			pauseVideo(video);
			return;
		}
		if (!playback.request) {
			setPlayback({ phase: "starting", request: { origin: "native" } });
		}
	}

	/**
	 * Pause audio and hold the playhead whenever ANY audio-master video follower
	 * stalls (`waiting`), whether MSE or direct-file, so audio never races ahead
	 * into a hard-seek death spiral.
	 */
	function handleNativeWaiting() {
		const video = bindings.getVideo();
		const engine = bindings.getAudioEngine();
		const { phase, request } = playback;
		if (
			!isAudioMasterActive() ||
			(phase !== "playing" && phase !== "starting") ||
			!request ||
			videoBufferingRequest ||
			!video ||
			video.paused ||
			video.seeking ||
			engine?.getPlaybackState() !== "playing"
		) {
			return;
		}

		videoBufferingRequest = request;
		videoFrameSample = null;
		restoreVideoRate(video);
		const time = video.currentTime;
		engine.pause();
		setPlayheadUs(secondsToMicroseconds(time));
	}

	function handleNativePlaying() {
		const video = bindings.getVideo();
		const { phase, request } = playback;
		if (
			request &&
			videoBufferingRequest === request &&
			!video?.paused &&
			!video?.seeking
		) {
			const engine = bindings.getAudioEngine();
			if (engine?.getPlaybackState() === "paused" && video) {
				const ownsPlayback = () => playback.request === request;
				const time = video.currentTime;
				void engine.setTime(time);
				void engine
					.play()
					.catch(() => {
						if (ownsPlayback()) pausePlayback();
					})
					.finally(() => {
						if (videoBufferingRequest === request) {
							videoBufferingRequest = null;
						}
					});
			}
		}
		if (
			isNativeVideoClockActive() &&
			video &&
			!video.paused &&
			!video.ended &&
			phase === "starting" &&
			request?.origin === "native"
		) {
			setPlayback({ phase: "playing", request });
		}
	}

	function attachAudioEngine() {
		const target = isAudioMasterActive() ? bindings.getAudioEngine() : null;
		if (target === boundAudioEngine) {
			if (!target) setAudioPlaybackState("paused");
			return;
		}

		if (boundAudioUnsubscribe) {
			boundAudioUnsubscribe();
			boundAudioUnsubscribe = null;
		}
		if (boundAudioEngine) {
			boundAudioEngine.pause();
		}
		followerStart = null;
		boundAudioEngine = target;

		if (!target) {
			setAudioPlaybackState("paused");
			return;
		}

		boundAudioUnsubscribe = target.subscribe(syncAudioPlayback);
		syncAudioPlayback();
	}

	function handlePreviewUrlChanged() {
		if (!isAudioMasterActive()) return;
		const { request } = playback;
		if (!request) return;
		const wasVideoBuffering = videoBufferingRequest === request;
		videoBufferingRequest = null;
		videoFrameSample = null;
		const engine = bindings.getAudioEngine();
		if (!engine) return;
		if (engine.getPlaybackState() === "playing") {
			followerStart = null;
			syncAudioPlayback();
		} else if (wasVideoBuffering && engine.getPlaybackState() === "paused") {
			followerStart = null;
			void engine.play().catch(() => {
				if (playback.request === request) pausePlayback();
			});
		}
	}

	function resetForSource() {
		const hadCommittedPlayhead = committedPlayheadUs !== 0;
		playheadUs = 0;
		committedPlayheadUs = 0;
		playheadCommitTimestampMs = null;
		pendingVideoFollowerSeekSeconds = null;
		lastHardResyncMs = null;
		pausedAudioEngine = null;
		deferredPlaybackRequest = null;
		videoBufferingRequest = null;
		videoFrameSample = null;
		previewScrubActive = false;
		followerStart = null;
		selectionLoop.setEnabled(false, 0);
		playback = PAUSED_PLAYBACK;
		emitStateChange();
		if (hadCommittedPlayhead) notifyPlayheadListeners();
	}

	function flushDeferredPlayback() {
		if (bindings.previewClockMode === "audio-master-pending") return;
		const pending = deferredPlaybackRequest;
		if (!pending || playback.request !== pending) {
			deferredPlaybackRequest = null;
			return;
		}
		deferredPlaybackRequest = null;
		void startPlayback();
	}

	return {
		updateBindings(nextBindings: PreviewSyncBindings) {
			bindings = nextBindings;
		},
		attachAudioEngine,
		dispose() {
			deferredPlaybackRequest = null;
			videoBufferingRequest = null;
			followerStart = null;
			videoFrameSample = null;
			playback = PAUSED_PLAYBACK;
			if (boundAudioUnsubscribe) {
				boundAudioUnsubscribe();
				boundAudioUnsubscribe = null;
			}
			boundAudioEngine?.pause();
			boundAudioEngine = null;
			pauseVideo(bindings.getVideo());
		},
		flushDeferredPlayback,
		getCommittedPlayheadUs: () => committedPlayheadUs,
		getPlaybackRate: () => playbackRate,
		getPlayheadUs: () => playheadUs,
		getSnapshot: () => snapshot,
		handleEnded,
		handleNativePause,
		handleNativePlay,
		handleNativePlaying,
		handleNativeWaiting,
		handlePreviewUrlChanged,
		pausePlayback,
		previewScrubToUs,
		recordPresentedVideoFrame(mediaTime: number, sampledAtMs: number) {
			videoFrameSample = { mediaTime, sampledAtMs };
		},
		recoverAudio: () => startPlayback(true),
		resetForSource,
		seekToUs,
		seekWithScrubPreview,
		setPreviewPlaybackRate,
		setPreviewVolume,
		subscribePlayheadUs: (listener: () => void) => {
			playheadListeners.add(listener);
			return () => {
				playheadListeners.delete(listener);
			};
		},
		subscribeState: (listener: () => void) => {
			stateListeners.add(listener);
			return () => {
				stateListeners.delete(listener);
			};
		},
		syncSelection(nextSelection: Selection) {
			selectionLoop.setSelection(nextSelection, readLoopPositionUs());
			syncAudioLoopEnd();
		},
		syncPlayheadWithNativeVideo,
		syncVideoMuted,
		toggleMuted,
		togglePlayback,
		toggleSelectionLoop,
	};
}

function pauseVideo(video: PreviewMediaTransportHandle | null) {
	if (video && !video.paused) void video.pause();
}

function secondsToMicroseconds(seconds: number): MediaTimeUs {
	return Math.round(seconds * 1_000_000);
}

function resolveAudioMasterPlaybackStartSeconds({
	currentTime,
	durationUs,
	pendingSeekSeconds,
	playheadUs,
}: {
	currentTime: number;
	durationUs: MediaTimeUs;
	pendingSeekSeconds: number | null;
	playheadUs: MediaTimeUs;
}) {
	if (pendingSeekSeconds !== null && Number.isFinite(pendingSeekSeconds)) {
		return (
			clamp(secondsToMicroseconds(pendingSeekSeconds), 0, durationUs) /
			1_000_000
		);
	}
	if (Number.isFinite(currentTime)) {
		return clamp(secondsToMicroseconds(currentTime), 0, durationUs) / 1_000_000;
	}
	return clamp(playheadUs, 0, durationUs) / 1_000_000;
}

function finiteVideoPlayheadUs(
	video: { currentTime: number },
	fallbackPlayheadUs: MediaTimeUs,
) {
	return Number.isFinite(video.currentTime)
		? secondsToMicroseconds(video.currentTime)
		: fallbackPlayheadUs;
}

function setVideoFollowerTime(
	video: { currentTime: number },
	playheadUs: MediaTimeUs,
): boolean {
	if (secondsToMicroseconds(video.currentTime) === playheadUs) {
		return false;
	}
	video.currentTime = playheadUs / 1_000_000;
	return true;
}

function waitForVideoSeeked(video: PreviewMediaTransportHandle) {
	if (!video.seeking || typeof video.addEventListener !== "function") {
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			video.removeEventListener?.("seeked", finish);
			video.removeEventListener?.("error", finish);
			resolve();
		};
		video.addEventListener?.("seeked", finish, { once: true });
		video.addEventListener?.("error", finish, { once: true });
		// Bound wait so a stalled/unusual decoder never deadlocks Play.
		timer = setTimeout(finish, VIDEO_SEEK_READY_TIMEOUT_MS);
	});
}
