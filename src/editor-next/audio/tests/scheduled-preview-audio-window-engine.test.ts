import { describe, expect, it } from "vitest";
import { createScheduledWindowEngine } from "../engine/scheduled-window-engine";
import {
	FakeAudioBuffer,
	createAudioContextSpy,
} from "./preview-audio-test-fixtures";

describe("createScheduledWindowEngine", () => {
	it("counts playable PCM, established silence, and explicit failure before allowing degraded playback", async () => {
		const context = createAudioContextSpy();
		const engine = createScheduledWindowEngine({
			createAudioContext: () => context,
			durationSeconds: 30,
			horizonSeconds: 2,
			lowWaterSeconds: 1.5,
			trackDestination: () => context.destination,
			trackIds: ["pcm", "silent", "failed"],
		});
		engine.beginGeneration({ generationId: 1, startSeconds: 0 });
		engine.applyTrackStates({
			generationId: 1,
			tracks: [
				playableTrack("pcm", 0, 2, [chunk(0, 2)]),
				{ kind: "silence", trackId: "silent", startSeconds: 0, endSeconds: 2 },
			],
		});
		expect(engine.getTrackReadiness("pcm")).toEqual({ kind: "playable" });
		expect(engine.getTrackReadiness("silent")).toEqual({ kind: "silence" });
		expect(engine.getTrackReadiness("failed")).toEqual({ kind: "preparing" });
		expect(engine.getStatus()).toBe("preparing");
		expect(() => engine.play()).toThrow("still preparing");
		engine.applyTrackStates({
			generationId: 1,
			tracks: [
				{
					kind: "failure",
					trackId: "failed",
					startSeconds: 0,
					endSeconds: 2,
					reason: "Decoder failed",
				},
			],
		});
		expect(engine.getTrackReadiness("failed")).toEqual({
			kind: "failure",
			reason: "Decoder failed",
		});
		expect(engine.getStatus()).toBe("degraded");
		engine.play();
		expect(context.createdSources).toHaveLength(1);
		await engine.destroy();
	});

	it("invalidates scheduled nodes across pause, speed, and generation changes", async () => {
		const context = createAudioContextSpy();
		const engine = createScheduledWindowEngine({
			createAudioContext: () => context,
			durationSeconds: 30,
			horizonSeconds: 3,
			lowWaterSeconds: 1,
			trackDestination: () => context.destination,
			trackIds: ["audio-1"],
		});
		engine.beginGeneration({ generationId: 1, startSeconds: 4 });
		engine.applyTrackStates({
			generationId: 1,
			tracks: [playableTrack("audio-1", 4, 7, [chunk(4, 7)])],
		});
		engine.play();
		const firstSource = context.createdSources[0];

		context.currentTime = 0.5;
		engine.pause();
		expect(engine.getCurrentTime()).toBe(4.5);
		expect(firstSource?.stop).toHaveBeenCalledOnce();
		expect(firstSource?.buffer).toBeNull();

		engine.setPlaybackRate(2);
		engine.play();
		expect(context.createdSources[1]?.start).toHaveBeenCalledWith(0.5, 0.5);
		expect(context.createdSources[1]?.playbackRate.value).toBe(2);

		engine.beginGeneration({ generationId: 2, startSeconds: 12 });
		expect(context.createdSources[1]?.stop).toHaveBeenCalledOnce();
		expect(engine.applyTrackStates({ generationId: 1, tracks: [] })).toBe(
			false,
		);
		expect(engine.getStatus()).toBe("preparing");
		expect(engine.getCurrentTime()).toBe(12);
	});

	it("requests lookahead below low-water and releases scheduled sources on teardown", async () => {
		const context = createAudioContextSpy();
		const engine = createScheduledWindowEngine({
			createAudioContext: () => context,
			durationSeconds: 30,
			horizonSeconds: 1,
			lowWaterSeconds: 0.25,
			trackDestination: () => context.destination,
			trackIds: ["audio-1"],
		});
		engine.beginGeneration({ generationId: 1, startSeconds: 0 });
		engine.applyTrackStates({
			generationId: 1,
			tracks: [playableTrack("audio-1", 0, 1, [chunk(0, 1)])],
		});
		engine.play();

		context.currentTime = 0.4;
		expect(engine.tick().needsLookahead).toBe(false);
		context.currentTime = 0.8;
		expect(engine.tick()).toEqual({
			needsLookahead: true,
			reachedEnd: false,
			throughSeconds: 1.8,
		});
		context.createdSources[0]?.emitEnded();
		expect(context.createdSources[0]?.buffer).toBeNull();
		expect(context.createdSources[0]?.disconnect).toHaveBeenCalledOnce();

		await engine.destroy();
		await engine.destroy();
		expect(context.close).toHaveBeenCalledOnce();
	});

	it("scales lookahead with playbackRate, seeks in-window, and reports reachedEnd", async () => {
		const context = createAudioContextSpy();
		const engine = createScheduledWindowEngine({
			createAudioContext: () => context,
			durationSeconds: 30,
			horizonSeconds: 2,
			lowWaterSeconds: 1.5,
			trackDestination: () => context.destination,
			trackIds: ["audio-1"],
		});
		engine.beginGeneration({ generationId: 1, startSeconds: 0 });
		engine.applyTrackStates({
			generationId: 1,
			tracks: [playableTrack("audio-1", 0, 2, [chunk(0, 2)])],
		});
		engine.setPlaybackRate(2);
		engine.play();

		// At 2x, low-water scales to 3s and horizon scales to 4s media time.
		expect(engine.tick()).toEqual({
			needsLookahead: true,
			reachedEnd: false,
			throughSeconds: 4,
		});
		expect(engine.seekInWindow(1.2)).toBe(true);
		expect(engine.getCurrentTime()).toBeCloseTo(1.2);
		// Seeking outside the retained coverage returns false so caller re-primes.
		expect(engine.seekInWindow(5)).toBe(false);

		engine.setPlaybackEnd(1.5);
		context.currentTime = 0.2; // 1.2 + 0.2 * 2 = 1.6 >= 1.5
		expect(engine.tick().reachedEnd).toBe(true);
		await engine.destroy();
	});

	it("clips scheduled sources at the playback end boundary and omits chunks past it", async () => {
		const context = createAudioContextSpy();
		const engine = createScheduledWindowEngine({
			createAudioContext: () => context,
			durationSeconds: 10,
			horizonSeconds: 2,
			lowWaterSeconds: 1,
			trackDestination: () => context.destination,
			trackIds: ["audio-1"],
		});
		engine.beginGeneration({ generationId: 1, startSeconds: 0 });
		engine.applyTrackStates({
			generationId: 1,
			tracks: [
				playableTrack("audio-1", 0, 0.6, [
					chunk(0, 0.2),
					chunk(0.2, 0.4),
					chunk(0.4, 0.6),
				]),
			],
		});
		engine.setPlaybackEnd(0.35);
		engine.play();

		expect(context.createdSources).toHaveLength(2);
		expect(context.createdSources[0]?.start).toHaveBeenCalledExactlyOnceWith(
			0,
			0,
		);
		expect(context.createdSources[1]?.start).toHaveBeenCalledExactlyOnceWith(
			0.2,
			0,
			expect.closeTo(0.15, 6),
		);

		// Starting inside the clipped boundary chunk computes both offset and clipped duration.
		engine.pause();
		expect(engine.seekInWindow(0.25)).toBe(true);
		const sourcesBeforeResume = context.createdSources.length;
		engine.play();
		const resumedSources = context.createdSources.slice(sourcesBeforeResume);
		expect(resumedSources).toHaveLength(1);
		expect(resumedSources[0]?.start).toHaveBeenCalledExactlyOnceWith(
			0,
			expect.closeTo(0.05, 6),
			expect.closeTo(0.1, 6),
		);

		await engine.destroy();
	});

	it("appends adjacent publications without stopping prior sources, and replaces overlapping ranges", async () => {
		const context = createAudioContextSpy();
		const engine = createScheduledWindowEngine({
			createAudioContext: () => context,
			durationSeconds: 10,
			horizonSeconds: 2,
			lowWaterSeconds: 1,
			trackDestination: () => context.destination,
			trackIds: ["audio-1"],
		});
		engine.beginGeneration({ generationId: 1, startSeconds: 0 });
		engine.applyTrackStates({
			generationId: 1,
			tracks: [playableTrack("audio-1", 0, 1, [chunk(0, 1.001)])],
		});
		engine.play();
		const firstSource = context.createdSources[0];

		// Adjacent publication (startSeconds === coverageEndSeconds) appends even if the
		// previous chunk's sample-rounded PCM edge slightly extends past 1.0s.
		engine.applyTrackStates({
			generationId: 1,
			tracks: [playableTrack("audio-1", 1, 2, [chunk(1, 2)])],
		});
		expect(firstSource?.stop).not.toHaveBeenCalled();
		expect(context.createdSources).toHaveLength(2);
		const secondSource = context.createdSources[1];

		// Overlapping publication (startSeconds < coverageEndSeconds) stops and replaces only
		// the overlapping chunk while leaving earlier non-overlapping chunks untouched.
		engine.applyTrackStates({
			generationId: 1,
			tracks: [playableTrack("audio-1", 1.2, 2.2, [chunk(1.2, 2.2)])],
		});
		expect(firstSource?.stop).not.toHaveBeenCalled();
		expect(secondSource?.stop).toHaveBeenCalledOnce();
		expect(secondSource?.buffer).toBeNull();
		expect(context.createdSources).toHaveLength(3);
		expect(context.createdSources[2]?.start).toHaveBeenCalledWith(1.2, 0);

		await engine.destroy();
	});
});

function playableTrack(
	trackId: string,
	startSeconds: number,
	endSeconds: number,
	chunks: ReturnType<typeof chunk>[],
) {
	return {
		chunks,
		endSeconds,
		kind: "playable" as const,
		startSeconds,
		trackId,
	};
}

function chunk(startSeconds: number, endSeconds: number) {
	return {
		audioBuffer: new FakeAudioBuffer({
			length: Math.round((endSeconds - startSeconds) * 48_000),
			numberOfChannels: 2,
			sampleRate: 48_000,
		}) as unknown as AudioBuffer,
		endSeconds,
		startSeconds,
	};
}
