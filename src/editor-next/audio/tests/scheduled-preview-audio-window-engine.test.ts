import { describe, expect, it, vi } from "vitest";
import {
	type ScheduledWindowAudioContextLike,
	createScheduledWindowEngine,
} from "../engine/scheduled-window-engine";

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
		audioBuffer: createAudioBuffer(endSeconds - startSeconds),
		endSeconds,
		startSeconds,
	};
}

function createAudioBuffer(duration: number): AudioBuffer {
	const sampleRate = 48_000;
	const numberOfChannels = 2;
	return {
		duration,
		length: duration * sampleRate,
		numberOfChannels,
		sampleRate,
	} as AudioBuffer;
}

function createAudioContextSpy() {
	const context = {
		close: vi.fn(),
		createBufferSource: vi.fn(() => {
			const source = {
				buffer: null as AudioBuffer | null,
				connect: vi.fn(),
				disconnect: vi.fn(),
				emitEnded() {
					source.onended?.();
				},
				onended: null as (() => void) | null,
				playbackRate: { value: 1 },
				start: vi.fn(),
				stop: vi.fn(),
			};
			context.createdSources.push(source);
			return source;
		}),
		createdSources: [] as Array<{
			buffer: AudioBuffer | null;
			connect: ReturnType<typeof vi.fn>;
			disconnect: ReturnType<typeof vi.fn>;
			emitEnded: () => void;
			onended: (() => void) | null;
			playbackRate: { value: number };
			start: ReturnType<typeof vi.fn>;
			stop: ReturnType<typeof vi.fn>;
		}>,
		currentTime: 0,
		destination: { connect: vi.fn(), disconnect: vi.fn() },
		resume: vi.fn(),
	};

	return context satisfies ScheduledWindowAudioContextLike & typeof context;
}
