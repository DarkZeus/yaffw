import type { MediaTimeUs } from "@/editor-core/model";
import { clamp } from "@/lib/clamp";

/** Drift within ±25 ms stays inside human audiovisual perception without rate wobble. */
export const FOLLOWER_DRIFT_DEADBAND_SECONDS = 0.025;
/** Proportional gain mapping drift (seconds) to relative playbackRate adjustment. */
export const FOLLOWER_PROPORTIONAL_GAIN = 0.5;
/** Maximum smooth rate nudge (±6%) so muted video catches up without decoder flushes. */
export const FOLLOWER_MAX_RATE_CORRECTION = 0.06;
/** Relative write guard avoiding noisy playbackRate writes on tiny drift changes. */
export const FOLLOWER_RATE_WRITE_RELATIVE_EPSILON = 0.005;
/** Minimum hard-resync ceiling for direct-file `<video>` followers. */
export const FOLLOWER_NON_MSE_HARD_RESYNC_MIN_SECONDS = 0.35;
/** Hard-resync ceiling for buffered MSE followers before snapping `currentTime`. */
export const FOLLOWER_MSE_HARD_RESYNC_SECONDS = 0.5;
/** Minimum frame-multiple tolerance for very low frame-rate media. */
export const FOLLOWER_HARD_RESYNC_FRAME_TOLERANCE = 2;
/** Cooldown between consecutive hard seeks to prevent decoder stall death-spirals. */
export const FOLLOWER_HARD_RESYNC_COOLDOWN_MS = 350;
/** Tolerance for considering an explicit follower seek settled. */
export const FOLLOWER_SEEK_SETTLED_MIN_SECONDS = 0.02;

export type VideoFollowerSyncInput = {
	audioTimeSeconds: number;
	canResyncTo?: (timeSeconds: number) => boolean;
	currentVideoPlaybackRate: number;
	frameDurationUs: MediaTimeUs;
	lastHardResyncMs: number | null;
	nominalPlaybackRate: number;
	nowMs: number;
	pendingSeekSeconds: number | null;
	videoSeeking: boolean;
	videoTimeSeconds: number;
};

export type VideoFollowerSyncPlan =
	| { action: "none" }
	| { action: "rate"; playbackRate: number }
	| { action: "hard-resync"; playbackRate: number; targetSeconds: number };

export function hardResyncThresholdSeconds({
	canResyncTo,
	frameDurationUs,
}: {
	canResyncTo?: (timeSeconds: number) => boolean;
	frameDurationUs: MediaTimeUs;
}) {
	const frameDurationSeconds = Math.max(0, frameDurationUs) / 1_000_000;
	const minimum = canResyncTo
		? FOLLOWER_MSE_HARD_RESYNC_SECONDS
		: FOLLOWER_NON_MSE_HARD_RESYNC_MIN_SECONDS;
	return Math.max(
		minimum,
		frameDurationSeconds * FOLLOWER_HARD_RESYNC_FRAME_TOLERANCE,
	);
}

export function followerSeekHasSettled({
	frameDurationUs,
	pendingSeekSeconds,
	videoTimeSeconds,
}: {
	frameDurationUs: MediaTimeUs;
	pendingSeekSeconds: number;
	videoTimeSeconds: number;
}) {
	const tolerance = Math.max(
		FOLLOWER_SEEK_SETTLED_MIN_SECONDS,
		Math.max(0, frameDurationUs) / 1_000_000,
	);
	return Math.abs(videoTimeSeconds - pendingSeekSeconds) <= tolerance;
}

function shouldDeferHardResyncForPendingSeek({
	hardThresholdSeconds,
	pendingSeekSeconds,
	audioTimeSeconds,
	videoSeeking,
}: {
	hardThresholdSeconds: number;
	pendingSeekSeconds: number | null;
	audioTimeSeconds: number;
	videoSeeking: boolean;
}) {
	if (pendingSeekSeconds === null) {
		return false;
	}
	if (videoSeeking) {
		return true;
	}
	return (
		Math.abs(audioTimeSeconds - pendingSeekSeconds) <= hardThresholdSeconds
	);
}

/**
 * Pure drift-correction planner shared across MSE and direct-file `<video>` followers.
 * Uses smooth proportional rate control for small-to-moderate drift (25 ms–350/500 ms)
 * and cooldown-guarded hard resyncs only when drift exceeds the ceiling.
 */
export function planVideoFollowerSync({
	audioTimeSeconds,
	canResyncTo,
	currentVideoPlaybackRate,
	frameDurationUs,
	lastHardResyncMs,
	nominalPlaybackRate,
	nowMs,
	pendingSeekSeconds,
	videoSeeking,
	videoTimeSeconds,
}: VideoFollowerSyncInput): VideoFollowerSyncPlan {
	if (
		!Number.isFinite(audioTimeSeconds) ||
		!Number.isFinite(videoTimeSeconds) ||
		!Number.isFinite(nominalPlaybackRate) ||
		nominalPlaybackRate <= 0
	) {
		return { action: "none" };
	}

	const drift = audioTimeSeconds - videoTimeSeconds;
	const hardThreshold = hardResyncThresholdSeconds({
		canResyncTo,
		frameDurationUs,
	});
	const deferredBySeek = shouldDeferHardResyncForPendingSeek({
		audioTimeSeconds,
		hardThresholdSeconds: hardThreshold,
		pendingSeekSeconds,
		videoSeeking,
	});
	const cooldownElapsed =
		lastHardResyncMs === null ||
		nowMs - lastHardResyncMs >= FOLLOWER_HARD_RESYNC_COOLDOWN_MS;

	if (
		Math.abs(drift) > hardThreshold &&
		!deferredBySeek &&
		cooldownElapsed &&
		(!canResyncTo || canResyncTo(audioTimeSeconds))
	) {
		return {
			action: "hard-resync",
			playbackRate: nominalPlaybackRate,
			targetSeconds: audioTimeSeconds,
		};
	}

	if (videoSeeking) {
		return { action: "none" };
	}

	if (Math.abs(drift) <= FOLLOWER_DRIFT_DEADBAND_SECONDS) {
		if (Math.abs(currentVideoPlaybackRate - nominalPlaybackRate) > 1e-4) {
			return { action: "rate", playbackRate: nominalPlaybackRate };
		}
		return { action: "none" };
	}

	const adjustment = clamp(
		drift * FOLLOWER_PROPORTIONAL_GAIN,
		-FOLLOWER_MAX_RATE_CORRECTION,
		FOLLOWER_MAX_RATE_CORRECTION,
	);
	const targetRate = nominalPlaybackRate * (1 + adjustment);
	const relativeThreshold =
		nominalPlaybackRate * FOLLOWER_RATE_WRITE_RELATIVE_EPSILON;
	if (Math.abs(currentVideoPlaybackRate - targetRate) > relativeThreshold) {
		return { action: "rate", playbackRate: targetRate };
	}

	return { action: "none" };
}
