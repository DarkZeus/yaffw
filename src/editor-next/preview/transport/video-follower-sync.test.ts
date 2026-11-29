import { describe, expect, it } from "vitest";
import {
	FOLLOWER_MAX_RATE_CORRECTION,
	FOLLOWER_SEEK_SETTLED_MIN_SECONDS,
	followerSeekHasSettled,
	planVideoFollowerSync,
} from "./video-follower-sync";

const FRAME_30FPS_US = 33_333;

describe("planVideoFollowerSync", () => {
	it("holds nominal playbackRate inside the 25 ms deadband and restores drifted rates cleanly", () => {
		expect(
			planVideoFollowerSync({
				audioTimeSeconds: 5.02,
				currentVideoPlaybackRate: 1,
				frameDurationUs: FRAME_30FPS_US,
				lastHardResyncMs: null,
				nominalPlaybackRate: 1,
				nowMs: 1000,
				pendingSeekSeconds: null,
				videoSeeking: false,
				videoTimeSeconds: 5,
			}),
		).toEqual({ action: "none" });

		// Even at 0.25x speed, returning inside deadband snaps back to exact nominal rate.
		expect(
			planVideoFollowerSync({
				audioTimeSeconds: 5.01,
				currentVideoPlaybackRate: 0.254,
				frameDurationUs: FRAME_30FPS_US,
				lastHardResyncMs: null,
				nominalPlaybackRate: 0.25,
				nowMs: 1000,
				pendingSeekSeconds: null,
				videoSeeking: false,
				videoTimeSeconds: 5,
			}),
		).toEqual({ action: "rate", playbackRate: 0.25 });
	});

	it("applies proportional rate nudges for both non-MSE and MSE followers outside 25 ms", () => {
		const nonMseLag = planVideoFollowerSync({
			audioTimeSeconds: 5.08,
			currentVideoPlaybackRate: 1,
			frameDurationUs: FRAME_30FPS_US,
			lastHardResyncMs: null,
			nominalPlaybackRate: 1,
			nowMs: 1000,
			pendingSeekSeconds: null,
			videoSeeking: false,
			videoTimeSeconds: 5,
		});
		expect(nonMseLag.action).toBe("rate");
		if (nonMseLag.action === "rate") {
			expect(nonMseLag.playbackRate).toBeCloseTo(1.04, 5);
		}

		// Capped at ±6% for larger drifts below hard-resync threshold.
		const nonMseLead = planVideoFollowerSync({
			audioTimeSeconds: 4.8,
			currentVideoPlaybackRate: 1,
			frameDurationUs: FRAME_30FPS_US,
			lastHardResyncMs: null,
			nominalPlaybackRate: 1,
			nowMs: 1000,
			pendingSeekSeconds: null,
			videoSeeking: false,
			videoTimeSeconds: 5,
		});
		expect(nonMseLead).toEqual({
			action: "rate",
			playbackRate: 1 - FOLLOWER_MAX_RATE_CORRECTION,
		});
	});

	it("hard-resyncs beyond threshold with cooldown and respects MSE buffer availability", () => {
		const nonMseHard = planVideoFollowerSync({
			audioTimeSeconds: 5.4,
			currentVideoPlaybackRate: 1.06,
			frameDurationUs: FRAME_30FPS_US,
			lastHardResyncMs: null,
			nominalPlaybackRate: 1,
			nowMs: 1000,
			pendingSeekSeconds: null,
			videoSeeking: false,
			videoTimeSeconds: 5,
		});
		expect(nonMseHard).toEqual({
			action: "hard-resync",
			playbackRate: 1,
			targetSeconds: 5.4,
		});

		// Inside cooldown window, falls back to smooth rate correction instead of thrashing seeks.
		const duringCooldown = planVideoFollowerSync({
			audioTimeSeconds: 5.4,
			currentVideoPlaybackRate: 1,
			frameDurationUs: FRAME_30FPS_US,
			lastHardResyncMs: 800,
			nominalPlaybackRate: 1,
			nowMs: 1000,
			pendingSeekSeconds: null,
			videoSeeking: false,
			videoTimeSeconds: 5,
		});
		expect(duringCooldown.action).toBe("rate");

		// Unbuffered MSE target never hard-resyncs into a hole.
		const unbufferedMse = planVideoFollowerSync({
			audioTimeSeconds: 6,
			canResyncTo: () => false,
			currentVideoPlaybackRate: 1,
			frameDurationUs: FRAME_30FPS_US,
			lastHardResyncMs: null,
			nominalPlaybackRate: 1,
			nowMs: 1000,
			pendingSeekSeconds: null,
			videoSeeking: false,
			videoTimeSeconds: 5,
		});
		expect(unbufferedMse.action).toBe("rate");
	});

	it("defers resync and rate nudges while the follower is actively seeking", () => {
		expect(
			planVideoFollowerSync({
				audioTimeSeconds: 10.6,
				currentVideoPlaybackRate: 1,
				frameDurationUs: FRAME_30FPS_US,
				lastHardResyncMs: null,
				nominalPlaybackRate: 1,
				nowMs: 1000,
				pendingSeekSeconds: 10,
				videoSeeking: true,
				videoTimeSeconds: 2,
			}),
		).toEqual({ action: "none" });
	});
});

describe("followerSeekHasSettled", () => {
	it("uses the 20 ms minimum tolerance when frame duration is shorter (e.g. 60 fps)", () => {
		const frame60fpsUs = 16_667;
		expect(
			followerSeekHasSettled({
				frameDurationUs: frame60fpsUs,
				pendingSeekSeconds: 4,
				videoTimeSeconds: 4 + FOLLOWER_SEEK_SETTLED_MIN_SECONDS,
			}),
		).toBe(true);
		expect(
			followerSeekHasSettled({
				frameDurationUs: frame60fpsUs,
				pendingSeekSeconds: 4,
				videoTimeSeconds: 4 - FOLLOWER_SEEK_SETTLED_MIN_SECONDS - 0.001,
			}),
		).toBe(false);
	});

	it("expands tolerance to one frame duration for slower frame rates", () => {
		const frame10fpsUs = 100_000;
		expect(
			followerSeekHasSettled({
				frameDurationUs: frame10fpsUs,
				pendingSeekSeconds: 5,
				videoTimeSeconds: 5.095,
			}),
		).toBe(true);
		expect(
			followerSeekHasSettled({
				frameDurationUs: frame10fpsUs,
				pendingSeekSeconds: 5,
				videoTimeSeconds: 5.105,
			}),
		).toBe(false);
	});

	it("falls back to the minimum tolerance when frameDurationUs is zero or negative", () => {
		expect(
			followerSeekHasSettled({
				frameDurationUs: 0,
				pendingSeekSeconds: 2,
				videoTimeSeconds: 2.019,
			}),
		).toBe(true);
		expect(
			followerSeekHasSettled({
				frameDurationUs: -10_000,
				pendingSeekSeconds: 2,
				videoTimeSeconds: 2.025,
			}),
		).toBe(false);
	});
});
