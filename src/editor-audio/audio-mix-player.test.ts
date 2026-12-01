import { describe, expect, it, vi } from "vitest";
import {
	createEmptyAudioSession,
	importAudioSources,
	resolveAudioRenderPlan,
	updateAudioClip,
	updateAudioTrack,
} from "@/editor-core/audio-session";
import {
	AudioMixPlayer,
	PLAYBACK_LOOKAHEAD_US,
	applySegmentFadeEnvelopeToStereoPcm,
	computeRenderPlanStructureKey,
	toAudioSourceDescriptor,
} from "./audio-mix-player";
import { AudioMediaSourcePool } from "./media-source-pool";

function createFakeAudioParam(initial = 0) {
	return {
		value: initial,
		cancelAndHoldAtTime: vi.fn(),
		cancelScheduledValues: vi.fn(),
		linearRampToValueAtTime: vi.fn(),
		setValueAtTime: vi.fn(),
	};
}

function createFakeAudioContext() {
	let currentTime = 1.0;
	const createdBuffers: Array<{
		channels: Float32Array[];
		sampleRate: number;
	}> = [];
	const startedSources: Array<{
		when: number;
		offset: number;
		stopped: boolean;
		buffer: { duration: number };
	}> = [];
	const gainNodes: Array<{ gain: ReturnType<typeof createFakeAudioParam> }> =
		[];
	const pannerNodes: Array<{ pan: ReturnType<typeof createFakeAudioParam> }> =
		[];

	const ctx = {
		state: "running" as AudioContextState,
		get currentTime() {
			return currentTime;
		},
		advanceTime(sec: number) {
			currentTime += sec;
		},
		resume: vi.fn(async () => undefined),
		close: vi.fn(async () => undefined),
		destination: {},
		createGain: vi.fn(() => {
			const node = {
				gain: createFakeAudioParam(1),
				connect: vi.fn(() => node),
				disconnect: vi.fn(),
			};
			gainNodes.push(node);
			return node;
		}),
		createStereoPanner: vi.fn(() => {
			const node = {
				pan: createFakeAudioParam(0),
				connect: vi.fn(() => node),
				disconnect: vi.fn(),
			};
			pannerNodes.push(node);
			return node;
		}),
		createChannelSplitter: vi.fn(() => ({
			connect: vi.fn(),
			disconnect: vi.fn(),
		})),
		createAnalyser: vi.fn(() => ({
			fftSize: 1024,
			getFloatTimeDomainData: vi.fn((arr: Float32Array) => {
				arr.fill(0.5);
			}),
		})),
		createBuffer: vi.fn((numCh: number, length: number, sampleRate: number) => {
			const channels = Array.from(
				{ length: numCh },
				() => new Float32Array(length),
			);
			createdBuffers.push({ channels, sampleRate });
			return {
				numberOfChannels: numCh,
				length,
				sampleRate,
				duration: length / sampleRate,
				getChannelData: (c: number) => channels[c]!,
			};
		}),
		createBufferSource: vi.fn(() => {
			const record = {
				when: 0,
				offset: 0,
				stopped: false,
				buffer: { duration: 0 },
			};
			const node = {
				buffer: null as { duration: number } | null,
				onended: null as (() => void) | null,
				connect: vi.fn(),
				disconnect: vi.fn(),
				start: vi.fn((when = 0, offset = 0) => {
					record.when = when;
					record.offset = offset;
					record.buffer = node.buffer ?? { duration: 0 };
					startedSources.push(record);
				}),
				stop: vi.fn(() => {
					record.stopped = true;
				}),
			};
			return node;
		}),
	};

	return {
		ctx: ctx as unknown as AudioContext,
		advanceTime: ctx.advanceTime,
		createdBuffers,
		startedSources,
		gainNodes,
		pannerNodes,
	};
}

describe("AudioMixPlayer", () => {
	it("streams bounded 2-second lookahead windows without decoding the full 10-second file", async () => {
		const readCalls: Array<{ startUs: number; endUs: number }> = [];
		const pool = new AudioMediaSourcePool({
			waveformLoader: async () => ({
				status: "ready",
				samples: new Float32Array([0.5]),
			}),
			readWindow: async ({ startUs, endUs }) => {
				readCalls.push({ startUs, endUs });
				const sr = 48_000;
				const frames = Math.round(((endUs - startUs) / 1_000_000) * sr);
				return {
					left: new Float32Array(frames).fill(0.25),
					right: new Float32Array(frames).fill(0.25),
					sampleRate: sr,
					frameCount: frames,
					startUs,
					endUs,
				};
			},
		});

		const source = pool.registerSource(
			{
				id: "src-1",
				name: "long.wav",
				file: new File([new Uint8Array(8)], "long.wav", { type: "audio/wav" }),
				fileSizeBytes: 8,
				hasVideo: false,
				durationUs: 10_000_000,
				streams: [
					{
						streamId: "1",
						trackIndex: 0,
						name: "Main",
						codec: "pcm-s16",
						sampleRate: 48_000,
						channels: 2,
						durationUs: 10_000_000,
					},
				],
			},
			false,
		);

		const { session } = importAudioSources(createEmptyAudioSession(), [
			toAudioSourceDescriptor(source),
		]);

		const fake = createFakeAudioContext();
		const player = new AudioMixPlayer(pool, () => fake.ctx);

		await player.play(session, 0);

		// Only the bounded 2-second lookahead window should be decoded, never the full 10 seconds
		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toEqual({ startUs: 0, endUs: PLAYBACK_LOOKAHEAD_US });
		expect(fake.startedSources).toHaveLength(1);

		// Live track level, pan, mute, solo, AND clip gain updates must NOT reschedule buffers!
		const trackId = session.tracks[0]!.id;
		const clipId = session.clips[0]!.id;
		let updated = updateAudioTrack(session, trackId, {
			levelDb: -6,
			pan: -0.5,
		});
		updated = updateAudioClip(updated, clipId, { gainDb: 3 });

		expect(computeRenderPlanStructureKey(resolveAudioRenderPlan(updated))).toBe(
			computeRenderPlanStructureKey(resolveAudioRenderPlan(session)),
		);

		player.syncSession(updated);
		expect(readCalls).toHaveLength(1);
		expect(fake.startedSources).toHaveLength(1);

		// Live stereo meter readout should return finite dBFS (~ -6 dBFS for 0.5 peak)
		const meters = player.readMeters();
		expect(meters.master[0]).toBeCloseTo(-6.02, 1);
		expect(meters.tracks.get(trackId)?.[0]).toBeCloseTo(-6.02, 1);

		player.pause();
		expect(player.isPlaying()).toBe(false);
		expect(player.readMeters().master[0]).toBe(Number.NEGATIVE_INFINITY);

		player.dispose();
		pool.dispose();
	});

	it("applies sample-accurate fade-in and fade-out envelopes to PCM slices", () => {
		const left = new Float32Array(1000).fill(1);
		const right = new Float32Array(1000).fill(1);
		applySegmentFadeEnvelopeToStereoPcm(
			{
				clipId: "c1",
				sourceId: "s1",
				streamId: "1",
				trackId: "t1",
				startUs: 0,
				sourceInUs: 0,
				durationUs: 1_000_000,
				gainDb: 0,
				gainLinear: 1,
				fadeInUs: 250_000,
				fadeOutUs: 250_000,
				fadeInCurve: "linear",
				fadeOutCurve: "linear",
			},
			0,
			left,
			right,
			1000,
		);

		expect(left[0]).toBeCloseTo(0, 4);
		expect(left[125]).toBeCloseTo(0.5, 2);
		expect(left[500]).toBeCloseTo(1, 4);
		expect(left[875]).toBeCloseTo(0.5, 2);
		expect(left[999]).toBeLessThan(0.02);
	});

	it("reports isPlaying() synchronously while AudioContext.resume() is pending and recovers via reactivate() after StrictMode dispose", async () => {
		const pool = new AudioMediaSourcePool({
			waveformLoader: async () => ({
				status: "ready",
				samples: new Float32Array([0.5]),
			}),
			readWindow: async ({ startUs, endUs }) => {
				const sr = 48_000;
				const frames = Math.round(((endUs - startUs) / 1_000_000) * sr);
				return {
					left: new Float32Array(frames).fill(0.25),
					right: new Float32Array(frames).fill(0.25),
					sampleRate: sr,
					frameCount: frames,
					startUs,
					endUs,
				};
			},
		});

		const source = pool.registerSource(
			{
				id: "src-strict",
				name: "voice.wav",
				file: new File([new Uint8Array(8)], "voice.wav", { type: "audio/wav" }),
				fileSizeBytes: 8,
				hasVideo: false,
				durationUs: 4_000_000,
				streams: [
					{
						streamId: "1",
						trackIndex: 0,
						name: "Voice",
						codec: "pcm-s16",
						sampleRate: 48_000,
						channels: 2,
						durationUs: 4_000_000,
					},
				],
			},
			false,
		);
		const { session } = importAudioSources(createEmptyAudioSession(), [
			toAudioSourceDescriptor(source),
		]);

		let resolveResume!: () => void;
		const resumePromise = new Promise<void>((resolve) => {
			resolveResume = resolve;
		});

		const fake = createFakeAudioContext();
		(fake.ctx as unknown as { state: AudioContextState }).state = "suspended";
		vi.spyOn(fake.ctx, "resume").mockImplementationOnce(async () => {
			await resumePromise;
			(fake.ctx as unknown as { state: AudioContextState }).state = "running";
		});

		const player = new AudioMixPlayer(pool, () => fake.ctx);

		// Simulate React StrictMode mount -> cleanup -> remount
		player.dispose();
		player.reactivate();

		const playPromise = player.play(session, 0);
		// Must report playing immediately even before suspended AudioContext finishes resuming
		expect(player.isPlaying()).toBe(true);
		expect(player.getPositionUs()).toBe(0);

		resolveResume();
		await playPromise;

		expect(player.isPlaying()).toBe(true);
		expect(fake.startedSources).toHaveLength(1);

		player.dispose();
		pool.dispose();
	});

	it("mutes tracks cleanly before play, during play without cancelAndHoldAtTime, and during scrubbing", async () => {
		const pool = new AudioMediaSourcePool({
			waveformLoader: async () => ({
				status: "ready",
				samples: new Float32Array([0.5]),
			}),
			readWindow: async ({ startUs, endUs }) => {
				const sr = 48_000;
				const frames = Math.round(((endUs - startUs) / 1_000_000) * sr);
				return {
					left: new Float32Array(frames).fill(0.4),
					right: new Float32Array(frames).fill(0.4),
					sampleRate: sr,
					frameCount: frames,
					startUs,
					endUs,
				};
			},
		});

		const source = pool.registerSource(
			{
				id: "src-mute",
				name: "dialog.wav",
				file: new File([new Uint8Array(8)], "dialog.wav", {
					type: "audio/wav",
				}),
				fileSizeBytes: 8,
				hasVideo: false,
				durationUs: 4_000_000,
				streams: [
					{
						streamId: "1",
						trackIndex: 0,
						name: "Dialog",
						codec: "pcm-s16",
						sampleRate: 48_000,
						channels: 2,
						durationUs: 4_000_000,
					},
				],
			},
			false,
		);
		const { session } = importAudioSources(createEmptyAudioSession(), [
			toAudioSourceDescriptor(source),
		]);
		const trackId = session.tracks[0]!.id;

		const fake = createFakeAudioContext();
		// Simulate Safari/Firefox where AudioParam.cancelAndHoldAtTime is missing
		const origCreateGain = fake.ctx.createGain;
		fake.ctx.createGain = vi.fn(() => {
			const node = origCreateGain();
			(
				node.gain as unknown as { cancelAndHoldAtTime?: unknown }
			).cancelAndHoldAtTime = undefined;
			return node;
		}) as unknown as typeof fake.ctx.createGain;

		const player = new AudioMixPlayer(pool, () => fake.ctx);

		// 1. Scrub while audible schedules a short scrub grain
		player.scrubAt(session, 500_000);
		await new Promise((r) => setTimeout(r, 20));
		expect(fake.startedSources.length).toBeGreaterThanOrEqual(1);
		player.stopScrub();
		const scrubCountBeforeMute = fake.startedSources.length;

		// 2. Scrub while muted produces zero scrub grains
		const mutedSession = updateAudioTrack(session, trackId, { muted: true });
		await new Promise((r) => setTimeout(r, 60));
		player.scrubAt(mutedSession, 750_000);
		await new Promise((r) => setTimeout(r, 20));
		expect(fake.startedSources.length).toBe(scrubCountBeforeMute);

		// 3. Play starts muted track fader at 0 immediately, then unmutes and re-mutes during playback without throwing
		await player.play(mutedSession, 0);
		// Track fader is gainNodes[2] (0: masterBus, 1: monitorGain, 2: track fader)
		const trackFader = fake.gainNodes[2]!;
		expect(trackFader.gain.value).toBe(0);

		player.syncSession(session);
		expect(trackFader.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
			1,
			expect.any(Number),
		);

		player.syncSession(mutedSession);
		expect(trackFader.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
			0,
			expect.any(Number),
		);

		player.dispose();
		pool.dispose();
	});
});
