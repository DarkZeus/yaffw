import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultAudioMix } from "@/editor-core/audio-mix";
import type {
	MediaWindowProvider,
	MediaWindowTrackState,
	OpenMediaWindowGenerationOptions,
} from "../engine/media-window-provider";
import {
	applyPreviewAudioEngineMix,
	createPreviewAudioEngine,
} from "../engine/preview-audio-engine";
import type { PreviewAudioEngine } from "../types/preview-audio-engine.types";
import type { PreviewAudioResource } from "../types/preview-audio-resources.types";
import {
	FakeAudioBuffer,
	createAudioContextSpy,
	createLifecycleAudioContextSpy,
	createReadyAudioAsset,
	deferred,
} from "./preview-audio-test-fixtures";

const engines: PreviewAudioEngine[] = [];
afterEach(() => {
	for (const engine of engines) engine.destroy();
	engines.length = 0;
	vi.useRealTimers();
});

async function setup(
	provider = createProvider(),
	options: Partial<Parameters<typeof createPreviewAudioEngine>[0]> = {},
) {
	const context = createAudioContextSpy();
	const engine = await createPreviewAudioEngine({
		createAudioContext: () => context,
		provider,
		resources: provider.trackIds.map(createResource),
		outputChannels: 2,
		...options,
	});
	engines.push(engine);
	return { engine, context, provider };
}

describe("Preview audio with a pending video fragment", () => {
	it("keeps the audio clock at the seek target until the fragment is ready", async () => {
		const { context, engine } = await setup();
		const fragment = deferred<void>();
		await engine.setTime(5);
		const playing = engine.play(fragment.promise);
		await flushMicrotasks();

		context.currentTime = 1;
		expect(engine.getPlaybackState()).toBe("buffering");
		expect(engine.getCurrentTime()).toBe(5);

		fragment.resolve();
		await playing;
		context.currentTime = 1.25;
		expect(engine.getPlaybackState()).toBe("playing");
		expect(engine.getCurrentTime()).toBeCloseTo(5.25);
	});

	it("ignores a finished fragment after Pause cancels playback", async () => {
		vi.useFakeTimers();
		const { context, engine } = await setup();
		const fragment = deferred<void>();
		const playing = engine.play(fragment.promise);
		await flushMicrotasks();

		engine.pause();
		fragment.resolve();
		await playing;

		expect(engine.getPlaybackState()).toBe("paused");
		expect(context.createdSources).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("Preview audio context interruptions", () => {
	it.each(["promise-first", "event-first"])(
		"re-primes once at the latest position and rate with %s recovery",
		async (order) => {
			const context = createLifecycleAudioContextSpy();
			const { engine, provider } = await setup(undefined, {
				createAudioContext: () => context,
			});
			await engine.play();
			context.currentTime = 0.4;
			const pending = deferred<void>();
			context.resume.mockReturnValue(pending.promise);
			context.changeState("suspended");
			context.changeState("interrupted");
			expect(context.resume).toHaveBeenCalledOnce();
			expect(engine.getPlaybackState()).toBe("resuming");
			expect(engine.getCurrentTime()).toBe(0.4);
			expect(
				context.createdSources.every((source) => source.buffer === null),
			).toBe(true);

			const generations = provider.openGeneration.mock.calls.length;
			await engine.setTime(6);
			await engine.setPlaybackRate(1.5);
			expect(engine.getCurrentTime()).toBe(6);
			expect(engine.getStatus()).toBe("ready");
			expect(provider.openGeneration).toHaveBeenCalledTimes(generations);

			if (order === "promise-first") {
				context.state = "running";
				pending.resolve();
			} else {
				context.changeState("running");
			}
			await vi.waitFor(() => expect(engine.getPlaybackState()).toBe("playing"));
			const sources = context.createdSources.length;
			expect(provider.openGeneration).toHaveBeenCalledTimes(generations + 1);
			expect(provider.openGeneration).toHaveBeenLastCalledWith(
				expect.objectContaining({ startSeconds: 6 }),
			);
			expect(context.createdSources.at(-1)?.playbackRate.value).toBe(1.5);

			if (order === "promise-first") context.changeState("running");
			else pending.reject(new Error("Obsolete resume rejection"));
			await flushMicrotasks();
			expect(engine.getPlaybackState()).toBe("playing");
			expect(provider.openGeneration).toHaveBeenCalledTimes(generations + 1);
			expect(context.createdSources).toHaveLength(sources);
		},
	);

	it("keeps duplicate Play idempotent while running", async () => {
		vi.useFakeTimers();
		const context = createLifecycleAudioContextSpy();
		const { engine } = await setup(undefined, {
			createAudioContext: () => context,
		});
		await engine.play();
		const created = context.createdSources.length;
		await Promise.all([engine.play(), engine.play()]);
		expect(engine.getPlaybackState()).toBe("playing");
		expect(context.createdSources).toHaveLength(created);
		expect(vi.getTimerCount()).toBe(1);
	});

	it("allows a gesture retry to supersede a resume that never settles, applying the latest seek and rate", async () => {
		const context = createLifecycleAudioContextSpy();
		const { engine, provider } = await setup(undefined, {
			createAudioContext: () => context,
		});
		await engine.play();
		const pending = deferred<void>();
		context.resume.mockImplementation(() => pending.promise);
		context.changeState("suspended");
		expect(engine.getPlaybackState()).toBe("resuming");
		await engine.setTime(7);
		await engine.setPlaybackRate(2);
		context.resume.mockImplementation(async () =>
			context.changeState("running"),
		);
		await engine.play();
		expect(engine.getPlaybackState()).toBe("playing");
		expect(provider.openGeneration).toHaveBeenLastCalledWith(
			expect.objectContaining({ startSeconds: 7 }),
		);
		expect(context.createdSources.at(-1)?.playbackRate.value).toBe(2);
		const created = context.createdSources.length;
		pending.resolve();
		await flushMicrotasks();
		expect(context.createdSources).toHaveLength(created);
		context.currentTime = 0.5;
		expect(engine.getCurrentTime()).toBe(8);
	});

	it("publishes a closed context terminal state and never attempts to resume it", async () => {
		vi.useFakeTimers();
		const context = createLifecycleAudioContextSpy();
		const { engine, provider } = await setup(undefined, {
			createAudioContext: () => context,
		});
		const observed: string[] = [];
		engine.subscribe(() => observed.push(engine.getPlaybackState()));
		await engine.play();
		context.changeState("closed");
		const generationCount = provider.openGeneration.mock.calls.length;
		await engine.play();
		await engine.setTime(4);
		await engine.setPlaybackRate(2);
		engine.pause();
		expect(engine.getPlaybackState()).toBe("closed");
		expect(engine.getStatus()).toBe("ready");
		expect(context.resume).not.toHaveBeenCalled();
		expect(observed).toContain("closed");
		expect(vi.getTimerCount()).toBe(0);
		expect(provider.openGeneration).toHaveBeenCalledTimes(generationCount);
	});

	it("publishes context closure even while the initial decode is pending", async () => {
		const first = deferred<MediaWindowTrackState[]>();
		const provider = createProvider(() => first.promise);
		const context = createLifecycleAudioContextSpy();
		const preparation = setup(provider, { createAudioContext: () => context });
		await vi.waitFor(() => expect(provider.pulls).toHaveLength(1));
		context.changeState("closed");
		const { engine } = await preparation;
		expect(engine.getPlaybackState()).toBe("closed");
		expect(engine.getStatus()).toBe("preparing");

		first.resolve(states(0, 2, provider.trackIds));
		await flushMicrotasks();
		await engine.play();
		expect(engine.getPlaybackState()).toBe("closed");
		expect(context.resume).not.toHaveBeenCalled();
		expect(context.createdSources).toHaveLength(0);
	});
});

describe("bounded production Preview audio engine", () => {
	it("ramps and retargets combined track gain live without mutating mix decisions or restarting sources", async () => {
		const { engine, context, provider } = await setup();
		const { trackGains } = findGraphGains(context);
		const track = trackGains[0].gain;
		const audioMix = createDefaultAudioMix(readyAssetWithAudio);
		const resources = provider.trackIds.map(createResource);
		const apply = (soloedAudioTrackId: string | null = null) =>
			applyPreviewAudioEngineMix({
				audioMix,
				resources,
				previewAudioEngine: engine,
				muted: false,
				volume: 1,
				soloedAudioTrackId,
			});

		apply();
		expect(track.value).toBe(1);
		expect(track.linearRampToValueAtTime).not.toHaveBeenCalled();

		await engine.play();
		const sources = context.createdSources.slice();

		// Changing volume and include together schedules a single combined ramp to 0.
		context.currentTime = 0.1;
		audioMix.tracks["audio-1"].volumePercent = 50;
		audioMix.tracks["audio-1"].include = false;
		apply();
		expect(track.linearRampToValueAtTime).toHaveBeenCalledExactlyOnceWith(
			0,
			expect.closeTo(0.108, 8),
		);

		// Soloing mid-ramp retargets from the interpolated value to the track's volume gain (0.25)
		// without mutating the underlying audioMix include decision.
		context.currentTime = 0.104;
		apply("audio-1");
		expect(track.setValueAtTime.mock.calls.at(-1)?.[0]).toBeCloseTo(0.5);
		expect(track.linearRampToValueAtTime.mock.calls.at(-1)?.[0]).toBe(0.25);
		expect(audioMix.tracks["audio-1"]).toMatchObject({
			include: false,
			volumePercent: 50,
		});

		// Re-applying identical state is a no-op and never restarts sources or decoder generations.
		const ramps = track.linearRampToValueAtTime.mock.calls.length;
		apply("audio-1");
		expect(track.linearRampToValueAtTime).toHaveBeenCalledTimes(ramps);
		expect(provider.openGeneration).toHaveBeenCalledTimes(1);
		expect(context.createdSources).toEqual(sources);
		expect(sources.every((source) => source.stop.mock.calls.length === 0)).toBe(
			true,
		);
	});

	it("applies 100-200% track volume linear boost in preview without clamping at 1.0", async () => {
		const { engine, context, provider } = await setup();
		const { trackGains } = findGraphGains(context);
		const track = trackGains[0].gain;
		const audioMix = createDefaultAudioMix(readyAssetWithAudio);
		const resources = provider.trackIds.map(createResource);

		audioMix.tracks["audio-1"].volumePercent = 150;
		applyPreviewAudioEngineMix({
			audioMix,
			muted: false,
			previewAudioEngine: engine,
			resources,
			soloedAudioTrackId: null,
			volume: 1,
		});
		expect(track.value).toBeCloseTo(1.5, 5);

		audioMix.tracks["audio-1"].volumePercent = 200;
		applyPreviewAudioEngineMix({
			audioMix,
			muted: false,
			previewAudioEngine: engine,
			resources,
			soloedAudioTrackId: null,
			volume: 1,
		});
		expect(track.value).toBeCloseTo(2, 5);
	});

	it("settles gain ramps across pause, seek, speed, and routing changes, and silences on destroy", async () => {
		const { engine, context } = await setup();
		const { outputGain, trackGains } = findGraphGains(context);
		const master = outputGain.gain;
		const track = trackGains[0].gain;

		engine.setTrackGain(0, { volumeGain: 0.5 });
		expect(track.value).toBe(0);

		await engine.play();
		context.currentTime = 0.1;
		engine.setOutputGain(0.5);
		engine.setTrackGain(0, { monitorGain: 1 });
		master.cancelScheduledValues.mockClear();
		track.cancelScheduledValues.mockClear();

		// Pausing settles pending ramps once; duplicate pause and identical paused targets are no-ops.
		context.currentTime = 0.104;
		engine.pause();
		engine.pause();
		engine.setOutputGain(0.5);
		engine.setTrackGain(0, { monitorGain: 1 });
		expect(master.cancelScheduledValues).toHaveBeenCalledExactlyOnceWith(0.104);
		expect(track.cancelScheduledValues).toHaveBeenCalledExactlyOnceWith(0.104);
		expect(master.value).toBe(0.5);
		expect(track.value).toBe(0.5);

		// Pause, seek, speed, and routing transitions all settle active track ramps immediately.
		await engine.play();
		for (const transition of [
			async () => engine.pause(),
			async () => engine.setTime(4),
			async () => engine.setPlaybackRate(2),
			async () => engine.setTrackChannelMode(0, "use-left-as-mono"),
		]) {
			context.currentTime += 0.01;
			engine.setTrackGain(0, { monitorGain: 0 });
			expect(track.linearRampToValueAtTime.mock.calls.at(-1)?.[0]).toBe(0);
			await transition();
			expect(track.value).toBe(0);
			expect(track.cancelScheduledValues).toHaveBeenLastCalledWith(
				context.currentTime,
			);
			engine.pause();
			const rampCountBeforePlay =
				track.linearRampToValueAtTime.mock.calls.length;
			engine.setTrackGain(0, { monitorGain: 1 });
			expect(track.value).toBe(0.5);
			await engine.play();
			expect(track.linearRampToValueAtTime).toHaveBeenCalledTimes(
				rampCountBeforePlay,
			);
		}

		// Destroying silences the gain node and ignores subsequent gain updates.
		engine.setTrackGain(0, { volumeGain: 0.75 });
		engine.destroy();
		expect(track.value).toBe(0);
		const setCallsAfterDestroy = track.setValueAtTime.mock.calls.length;
		engine.setTrackGain(0, { volumeGain: 1, monitorGain: 1 });
		expect(track.setValueAtTime).toHaveBeenCalledTimes(setCallsAfterDestroy);
	});

	it("retains a bounded pause cache, suspends pulls, and resumes without a decoder generation", async () => {
		vi.useFakeTimers();
		const { engine, context, provider } = await setup();
		await engine.play();
		const initialScheduledCount = context.createdSources.length;

		context.currentTime = 0.4;
		engine.pause();
		const pullsAtPause = provider.pulls.length;
		await vi.advanceTimersByTimeAsync(5000);
		expect(provider.pulls).toHaveLength(pullsAtPause);
		expect(vi.getTimerCount()).toBe(0);
		expect(engine.getCurrentTime()).toBe(0.4);

		const sourcesBeforeResume = context.createdSources.length;
		await engine.setTime(0.4);
		await engine.play();
		expect(provider.openGeneration).toHaveBeenCalledTimes(1);

		const resumedSources = context.createdSources.slice(sourcesBeforeResume);
		expect(resumedSources.length).toBeGreaterThan(0);
		expect(resumedSources.length).toBeLessThan(initialScheduledCount);
		expect(resumedSources[0]?.start).toHaveBeenCalledWith(0.4, 0);
	});

	it("rejects stale seek publication and never resumes a seek cancelled by pause", async () => {
		const late = deferred<MediaWindowTrackState[]>();
		const provider = createProvider((options, end) =>
			options.startSeconds === 4
				? late.promise
				: states(
						options.startSeconds,
						end,
						Array.from(options.trackIds ?? ["audio-1", "audio-2"]),
					),
		);
		const { engine, context } = await setup(provider);
		await engine.play();
		const old = engine.setTime(4);
		await vi.waitFor(() =>
			expect(provider.pulls.some((pull) => pull.start === 4)).toBe(true),
		);
		const latest = engine.setTime(8);
		engine.pause();
		await latest;
		const sourcesBeforeLate = context.createdSources.length;
		late.resolve(states(4, 6, ["audio-1", "audio-2"]));
		await old;
		expect(engine.getCurrentTime()).toBe(8);
		expect(engine.getPlaybackState()).toBe("paused");
		expect(context.createdSources).toHaveLength(sourcesBeforeLate);
		expect(
			context.createdSources.every((source) => source.buffer === null),
		).toBe(true);
	});

	it("lets a pending Play use the current seek without waiting for an obsolete decode", async () => {
		const late = deferred<MediaWindowTrackState[]>();
		const provider = createProvider((options, end) =>
			options.startSeconds === 4
				? late.promise
				: states(options.startSeconds, end, ["audio-1", "audio-2"]),
		);
		const { engine, context } = await setup(provider);
		const obsolete = engine.setTime(4);
		await vi.waitFor(() =>
			expect(provider.pulls.some((pull) => pull.start === 4)).toBe(true),
		);
		const playing = vi.fn();
		const pendingPlay = engine.play().then(playing);
		await flushMicrotasks();
		await engine.setTime(8);
		await vi.waitFor(() => expect(playing).toHaveBeenCalledOnce());
		expect(engine.getPlaybackState()).toBe("playing");
		expect(engine.getCurrentTime()).toBe(8);
		const sourcesBeforeLate = context.createdSources.length;
		late.resolve(states(4, 6, ["audio-1", "audio-2"]));
		await obsolete;
		await pendingPlay;
		expect(context.createdSources).toHaveLength(sourcesBeforeLate);
		expect(engine.getCurrentTime()).toBe(8);
	});

	it("cancels a pending AudioContext resume when paused", async () => {
		vi.useFakeTimers();
		const { engine, context } = await setup();
		const pending = deferred<void>();
		context.resume.mockImplementation(() => pending.promise);
		const playing = engine.play();
		await Promise.resolve();
		engine.pause();
		pending.resolve();
		await playing;
		expect(context.createdSources).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("reports partial monitored failures and retries only the failed track without stopping healthy nodes", async () => {
		const provider = createProvider((options, end) =>
			states(
				options.startSeconds,
				end,
				Array.from(options.trackIds ?? ["audio-1", "audio-2"]),
			).map((state) =>
				state.trackId === "audio-2" && !options.retryTrackIds
					? {
							...state,
							kind: "failure",
							reason: "Desktop decode failed",
						}
					: state,
			),
		);
		const { engine, context } = await setup(provider);
		engine.setTrackGain(1, { monitorGain: 1 });
		expect(engine.getStatus()).toBe("degraded");
		expect(engine.readMeterSnapshot().combinedState).toMatchObject({
			partial: true,
		});
		await engine.play();
		const healthy = context.createdSources.slice();
		const changed = vi.fn();
		engine.subscribe(changed);
		await engine.retryTrack("audio-2");
		expect(provider.openGeneration.mock.calls.at(-1)?.[0]).toMatchObject({
			trackIds: ["audio-2"],
			retryTrackIds: ["audio-2"],
		});
		expect(engine.getStatus()).toBe("ready");
		expect(changed).toHaveBeenCalled();
		expect(healthy.every((source) => source.stop.mock.calls.length === 0)).toBe(
			true,
		);
	});

	it("keeps an isolated retry playable across subsequent lookahead pulls", async () => {
		vi.useFakeTimers();
		const provider = createProvider((options, end) =>
			states(
				options.startSeconds,
				end,
				Array.from(options.trackIds ?? ["audio-1", "audio-2"]),
			).map((state) =>
				state.trackId === "audio-2" && !options.retryTrackIds
					? {
							...state,
							kind: "failure",
							reason: "Decode failed",
						}
					: state,
			),
		);
		const { engine, context } = await setup(provider);
		await engine.play();
		context.currentTime = 0.3;
		await engine.retryTrack("audio-2");
		for (const time of [0.6, 1.2, 1.8, 2.4]) {
			context.currentTime = time;
			await vi.advanceTimersByTimeAsync(50);
			expect(engine.getStatus()).toBe("ready");
		}
		expect(provider.openGeneration).toHaveBeenCalledTimes(2);
		const retryPulls = provider.pulls.filter(
			(pull) => pull.trackIds.length === 1 && pull.trackIds[0] === "audio-2",
		);
		expect(retryPulls.length).toBeGreaterThan(1);
		expect(Math.max(...retryPulls.map((pull) => pull.end))).toBeGreaterThan(2);
	});

	it("replenishes the healthy window while an isolated retry is still decoding", async () => {
		vi.useFakeTimers();
		const retry = deferred<MediaWindowTrackState[]>();
		const provider = createProvider((options, end) =>
			options.retryTrackIds
				? retry.promise
				: [
						...states(options.startSeconds, end, ["audio-1"]),
						{
							kind: "failure",
							reason: "Desktop decode failed",
							trackId: "audio-2",
							startSeconds: options.startSeconds,
							endSeconds: end,
						},
					],
		);
		const { engine, context } = await setup(provider);
		await engine.play();
		const recovering = engine.retryTrack("audio-2");
		await engine.retryTrack("audio-2");
		expect(engine.readMeterSnapshot().trackStates["audio-2"]).toMatchObject({
			status: "unavailable",
			retryStatus: "retrying",
			reason: "Desktop decode failed",
		});
		for (const time of [0.6, 1.2, 1.8, 2.4]) {
			context.currentTime = time;
			await vi.advanceTimersByTimeAsync(50);
		}
		const healthyPulls = provider.pulls.filter(
			(pull) => pull.trackIds.length === 2,
		);
		expect(Math.max(...healthyPulls.map((pull) => pull.end))).toBeGreaterThan(
			2,
		);
		expect(
			provider.pulls.filter((pull) => pull.trackIds.length === 1),
		).toHaveLength(1);
		retry.resolve(states(0, 2, ["audio-2"]));
		await recovering;
		expect(engine.getStatus()).toBe("ready");
		expect(provider.openGeneration).toHaveBeenCalledTimes(2);
	});

	it("keeps total failures retryable and rejects playback until a track recovers", async () => {
		const provider = createProvider((options, end) =>
			states(
				options.startSeconds,
				end,
				Array.from(options.trackIds ?? ["audio-1", "audio-2"]),
			).map((state) =>
				options.retryTrackIds
					? state
					: {
							...state,
							kind: "failure",
							reason: "Decode failed",
						},
			),
		);
		const { engine } = await setup(provider);
		expect(engine.getStatus()).toBe("failed");
		await expect(engine.play()).rejects.toThrow("Every required");
		await engine.retryTrack("audio-1");
		expect(engine.getStatus()).toBe("degraded");
		await engine.play();
	});

	it("routes left, right, duplicate, average and auto channel handling through bounded graph paths", async () => {
		const { engine, context } = await setup();
		await engine.play();
		for (const mode of [
			"use-left-as-mono",
			"use-right-as-mono",
			"duplicate-left-to-stereo",
			"duplicate-right-to-stereo",
			"average-to-mono",
			"auto-one-sided-stereo",
		] as const) {
			const sourcesBefore = context.createdSources.length;
			engine.setTrackChannelMode(0, mode);
			const rescheduled = context.createdSources.slice(sourcesBefore);
			expect(rescheduled.length).toBeGreaterThan(0);
			expect(
				rescheduled.every((source) => source.connect.mock.calls.length > 0),
			).toBe(true);
			const track = engine.readMeterSnapshot().trackStates["audio-1"];
			expect(track?.status).toBe("ready");
			if (track?.status === "ready")
				expect(track.channels).toHaveLength(
					mode.includes("as-mono") || mode === "average-to-mono" ? 1 : 2,
				);
		}
		expect(context.createdMergers.length).toBeGreaterThanOrEqual(2);
	});

	it("centers alternating one-sided passages independently in automatic Preview and connects directly in preserve mode", async () => {
		const provider = createProvider((options, end) =>
			states(options.startSeconds, end, ["audio-1", "audio-2"]).map((state) =>
				state.kind === "playable"
					? {
							...state,
							chunks: state.chunks.map((chunk, index) => {
								const audioBuffer = createAudioBufferStub();
								audioBuffer.getChannelData(index % 2).fill(0.5);
								return { ...chunk, audioBuffer };
							}),
						}
					: state,
			),
		);
		const { engine, context } = await setup(provider);
		const { trackGains } = findGraphGains(context);

		engine.setTrackChannelMode(0, "auto-one-sided-stereo");
		await engine.play();
		const [leftSource, rightSource] = context.createdSources;
		const leftRoute = leftSource.connect.mock.calls[0][0];
		const rightRoute = rightSource.connect.mock.calls[0][0];
		const leftCompGain = leftRoute.connect.mock.calls[0][0];
		const rightCompGain = rightRoute.connect.mock.calls[0][0];
		expect(leftRoute.connect).toHaveBeenCalledWith(leftCompGain, 0, 0);
		expect(rightRoute.connect).toHaveBeenCalledWith(rightCompGain, 1, 0);
		expect(leftCompGain.gain.value).toBeCloseTo(Math.SQRT1_2, 5);
		expect(rightCompGain.gain.value).toBeCloseTo(Math.SQRT1_2, 5);
		expect(leftCompGain.connect).toHaveBeenCalledWith(trackGains[0]);
		expect(rightCompGain.connect).toHaveBeenCalledWith(trackGains[0]);
		expect(leftRoute).not.toBe(rightRoute);

		const sourcesBeforePreserve = context.createdSources.length;
		engine.setTrackChannelMode(0, "preserve");
		const preservedSources = context.createdSources.slice(
			sourcesBeforePreserve,
		);
		const track0Sources = preservedSources.filter(
			(source) =>
				!source.connect.mock.calls.some(([target]) => target === trackGains[1]),
		);
		expect(track0Sources.length).toBeGreaterThan(0);
		for (const source of track0Sources) {
			expect(source.connect).toHaveBeenCalledWith(trackGains[0]);
		}
	});

	it("creates meter taps lazily on first readMeterSnapshot with disconnected analyser outputs", async () => {
		const { engine, context } = await setup();
		const { outputGain, mixGain, trackGains } = findGraphGains(context);
		await engine.play();
		expect(context.createdAnalysers).toHaveLength(0);
		expect(context.createdSplitters).toHaveLength(0);

		const snapshot = engine.readMeterSnapshot();
		expect(snapshot.combinedState.status).toBe("ready");
		expect(snapshot.trackStates["audio-1"]?.status).toBe("ready");
		expect(snapshot.trackStates["audio-2"]?.status).toBe("ready");
		expect(context.createdAnalysers.length).toBeGreaterThan(0);
		expect(
			context.createdAnalysers.every(
				(analyser) => analyser.connect.mock.calls.length === 0,
			),
		).toBe(true);

		const splitters = new Set<unknown>(context.createdSplitters);
		const connectsToSplitter = (node: { connect: ReturnType<typeof vi.fn> }) =>
			node.connect.mock.calls.some(([target]) => splitters.has(target));

		// Master outputGain is never tapped; mixGain and every trackGain feed a meter splitter.
		expect(connectsToSplitter(outputGain)).toBe(false);
		expect(connectsToSplitter(mixGain)).toBe(true);
		expect(trackGains.every(connectsToSplitter)).toBe(true);
	});

	it("applies speed changes, channel routing changes, and in-window seeks without reopening decoder generations", async () => {
		const { engine, context, provider } = await setup();
		await engine.play();
		expect(provider.openGeneration).toHaveBeenCalledTimes(1);

		const notifications = vi.fn();
		engine.subscribe(notifications);

		await engine.setPlaybackRate(2);
		expect(engine.getPlaybackState()).toBe("playing");
		expect(provider.openGeneration).toHaveBeenCalledTimes(1);
		expect(context.createdSources.at(-1)?.playbackRate.value).toBe(2);

		engine.setTrackChannelMode(0, "use-left-as-mono");
		expect(engine.getPlaybackState()).toBe("playing");
		expect(provider.openGeneration).toHaveBeenCalledTimes(1);

		await engine.setTime(0.6);
		expect(engine.getPlaybackState()).toBe("playing");
		expect(engine.getCurrentTime()).toBeCloseTo(0.6);
		expect(provider.openGeneration).toHaveBeenCalledTimes(1);
		expect(notifications).not.toHaveBeenCalled();
	});

	it("exits buffering when all tracks fail during a mid-playback seek", async () => {
		let shouldFail = false;
		const provider = createProvider((options, end) =>
			shouldFail
				? Array.from(options.trackIds ?? ["audio-1", "audio-2"]).map(
						(trackId) => ({
							kind: "failure" as const,
							reason: "Seek decode failed",
							trackId,
							startSeconds: options.startSeconds,
							endSeconds: end,
						}),
					)
				: states(
						options.startSeconds,
						end,
						Array.from(options.trackIds ?? ["audio-1", "audio-2"]),
					),
		);
		const { engine } = await setup(provider);
		await engine.play();
		shouldFail = true;
		await engine.setTime(10);
		expect(engine.getStatus()).toBe("failed");
		expect(engine.getPlaybackState()).toBe("paused");
	});

	it("allows paused seek after interruption pause without staying deferred", async () => {
		const context = createLifecycleAudioContextSpy();
		const { engine, provider } = await setup(undefined, {
			createAudioContext: () => context,
		});
		await engine.play();
		context.currentTime = 0.5;
		context.resume.mockReturnValue(new Promise(() => {}));
		context.changeState("suspended");
		engine.pause();
		expect(engine.getPlaybackState()).toBe("paused");
		const generationsBeforeSeek = provider.openGeneration.mock.calls.length;
		await engine.setTime(8);
		expect(provider.openGeneration).toHaveBeenCalledTimes(
			generationsBeforeSeek + 1,
		);
		expect(engine.getCurrentTime()).toBe(8);
	});
});

async function flushMicrotasks() {
	for (let index = 0; index < 15; index++) await Promise.resolve();
}

function findGraphGains(context: ReturnType<typeof createAudioContextSpy>) {
	const outputGain = context.createdGains.find((node) =>
		node.connect.mock.calls.some(([target]) => target === context.destination),
	);
	if (!outputGain) throw new Error("Expected an output gain node.");
	const mixGain = context.createdGains.find((node) =>
		node.connect.mock.calls.some(([target]) => target === outputGain),
	);
	if (!mixGain) throw new Error("Expected a mix gain node.");
	const trackGains = context.createdGains.filter((node) =>
		node.connect.mock.calls.some(([target]) => target === mixGain),
	);
	return { mixGain, outputGain, trackGains };
}

function createResource(trackId: string): PreviewAudioResource {
	return {
		trackId,
		numberOfChannels: 2,
	};
}

function createProvider(
	handler?: (
		options: OpenMediaWindowGenerationOptions,
		end: number,
	) => MediaWindowTrackState[] | Promise<MediaWindowTrackState[]>,
) {
	let id = 0;
	const pulls: Array<{ start: number; end: number; trackIds: string[] }> = [];
	return {
		durationSeconds: 120,
		trackIds: ["audio-1", "audio-2"],
		dispose: vi.fn(async () => {}),
		getTrackMetadata: () => ({
			numberOfChannels: 2,
		}),
		pulls,
		openGeneration: vi.fn((options: OpenMediaWindowGenerationOptions) => {
			let cursor = options.startSeconds;
			const selected = Array.from(options.trackIds ?? ["audio-1", "audio-2"]);
			return {
				id: ++id,
				trackIds: selected,
				cancel: vi.fn(async () => {}),
				async pullThrough(end: number) {
					if (end <= cursor) throw new Error("Expected advancing window");
					const start = cursor;
					cursor = end;
					pulls.push({ start, end, trackIds: selected });
					return handler
						? await handler({ ...options, startSeconds: start }, end)
						: states(start, end, selected);
				},
			};
		}),
	} satisfies MediaWindowProvider & { pulls: typeof pulls };
}

function states(
	start: number,
	end: number,
	trackIds: readonly string[],
): MediaWindowTrackState[] {
	return trackIds.map((trackId) => ({
		trackId,
		startSeconds: start,
		endSeconds: end,
		kind: "playable",
		chunks: Array.from({ length: Math.round((end - start) / 0.2) }, (_, i) => ({
			startSeconds: start + i * 0.2,
			endSeconds: Math.min(end, start + (i + 1) * 0.2),
			audioBuffer: createAudioBufferStub({
				channels: [[[0, trackId === "audio-1" ? 0.25 : 0.5]], []],
			}),
		})),
	}));
}

function createAudioBufferStub({
	channels = [[], []],
}: {
	channels?: Array<Array<[number, number]>>;
} = {}): AudioBuffer {
	const buffer = new FakeAudioBuffer({
		length: 9_600,
		numberOfChannels: channels.length,
		sampleRate: 48_000,
	});
	channels.forEach((peaks, channelIndex) => {
		const data = buffer.getChannelData(channelIndex);
		for (const [frameIndex, value] of peaks) {
			data[frameIndex] = value;
		}
	});
	return buffer as unknown as AudioBuffer;
}

const readyAssetWithAudio = createReadyAudioAsset({
	audioTracks: [{ codec: "aac", id: "audio-1", kind: "audio", label: "Voice" }],
});
