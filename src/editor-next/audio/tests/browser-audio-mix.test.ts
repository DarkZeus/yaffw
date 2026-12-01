import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioMix, AudioTrackChannelMode } from "@/editor-core/model";
import {
	FakeAudioBuffer,
	type MockAudioSample,
	createAudioSample,
	deferred,
} from "./preview-audio-test-fixtures";

const mediabunnyMock = vi.hoisted(() => ({
	inputInstances: [] as Array<{ dispose: ReturnType<typeof vi.fn> }>,
	tracks: [] as MockAudioTrack[],
}));

vi.mock("mediabunny", () => {
	class Input {
		dispose = vi.fn();

		constructor() {
			mediabunnyMock.inputInstances.push(this);
		}

		async getAudioTracks() {
			return mediabunnyMock.tracks;
		}
	}

	class AudioSampleSink {
		constructor(private readonly track: MockAudioTrack) {}

		async *samples() {
			if (this.track.sample) yield this.track.sample;
		}
	}

	class EncodedPacketSink {
		constructor(private readonly track: MockAudioTrack) {}
		async *packets() {
			yield* this.track.packets;
		}
		async getFirstKeyPacket() {
			return this.track.packets[0] ?? null;
		}
		async getKeyPacket(timestamp: number) {
			let candidate: { timestamp: number; duration: number } | null = null;
			for (const packet of this.track.packets) {
				if (packet.timestamp <= timestamp) {
					candidate = packet;
				} else {
					break;
				}
			}
			return candidate;
		}
		async getNextPacket(packet: { timestamp: number; duration: number }) {
			const index = this.track.packets.indexOf(packet);
			return index >= 0 ? (this.track.packets[index + 1] ?? null) : null;
		}
	}

	return {
		ALL_FORMATS: [],
		AdtsOutputFormat: class AdtsOutputFormat {},
		AudioBufferSource: class AudioBufferSource {},
		AudioSampleSink,
		BlobSource: class BlobSource {},
		BufferTarget: class BufferTarget {},
		EncodedPacketSink,
		FlacOutputFormat: class FlacOutputFormat {},
		Input,
		Mp3OutputFormat: class Mp3OutputFormat {},
		Mp4OutputFormat: class Mp4OutputFormat {},
		OggOutputFormat: class OggOutputFormat {},
		Output: class Output {},
		Quality: class Quality {},
		WavOutputFormat: class WavOutputFormat {},
		canEncodeAudio: vi.fn(async () => true),
	};
});

import type { ResolvedOutputPlan } from "@/editor-core/model";
import {
	canStreamCopySingleAudioTrack,
	openBrowserAudioMixStream,
	renderBrowserAudioMix,
	resolveExportAudioSampleRate,
} from "../engine/browser-audio-mix";

beforeEach(() => {
	mediabunnyMock.inputInstances = [];
	mediabunnyMock.tracks = [];
	FakeOfflineAudioContext.reset();
	vi.stubGlobal("AudioBuffer", FakeAudioBuffer);
	vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
});

describe("renderBrowserAudioMix", () => {
	it("retains included silent tracks in the generated mix", async () => {
		const tracks = [
			createAudioTrack("audio-0", {
				channels: null,
				numberOfChannels: 1,
				packets: [{ duration: 1, timestamp: 2 }],
				sampleRate: 44_100,
			}),
			createAudioTrack("audio-1", {
				channels: null,
				numberOfChannels: 2,
				packets: [{ duration: 1, timestamp: 2 }],
				sampleRate: 48_000,
			}),
		];
		mediabunnyMock.tracks = tracks;
		const audioMix = createAudioMixForTracks(["audio-0", "audio-1"], {
			channelMode: "average-to-mono",
		});

		const result = await renderBrowserAudioMix({
			audioMix,
			selection: { startUs: 0, endUs: 1_000_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});

		expect(result?.sampleRate).toBe(48_000);
		expect(result?.length).toBe(48_000);
		expect(result?.numberOfChannels).toBe(2);
		expect(result?.getChannelData(0).every((sample) => sample === 0)).toBe(
			true,
		);
		expect(mediabunnyMock.inputInstances[0]?.dispose).toHaveBeenCalledOnce();
	});

	it("returns null when all audio tracks are excluded", async () => {
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.5, 0.5],
					[0.5, 0.5],
				],
				sampleRate: 10,
			}),
		];
		const audioMix = createAudioMixForTracks(["audio-0"], { include: false });

		const result = await renderBrowserAudioMix({
			audioMix,
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});

		expect(result).toBeNull();
		expect(FakeOfflineAudioContext.lastRendered).toBeNull();
		expect(mediabunnyMock.inputInstances[0]?.dispose).toHaveBeenCalledOnce();
	});

	it("decodes selected tracks concurrently, sums their PCM, and scales peak-exceeding output in place", async () => {
		const firstTrackGate = deferred<number>();
		let secondTrackStarted = false;
		const trackA = createAudioTrack("audio-0", {
			channels: [
				[0.8, 0.2],
				[0.4, 0.2],
			],
			sampleRate: 10,
		});
		trackA.getNumberOfChannels.mockImplementation(() => firstTrackGate.promise);
		const trackB = createAudioTrack("audio-1", {
			channels: [
				[0.8, 0.2],
				[0.4, 0.2],
			],
			sampleRate: 10,
		});
		trackB.getNumberOfChannels.mockImplementation(async () => {
			secondTrackStarted = true;
			return 2;
		});
		mediabunnyMock.tracks = [trackA, trackB];

		const mixPromise = renderBrowserAudioMix({
			audioMix: createAudioMixForTracks(["audio-0", "audio-1"]),
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});

		await vi.waitFor(() => expect(secondTrackStarted).toBe(true));
		firstTrackGate.resolve(2);
		const result = await mixPromise;

		// Summed peak is 1.6 on L[0], capped to -1 dBFS (10 ** (-1 / 20)) while subsequent quiet samples recover smoothly.
		const peakGuardLinear = 10 ** (-1 / 20);
		const expectedScale = peakGuardLinear / 1.6;
		expect(result).toBe(FakeOfflineAudioContext.lastRendered);
		expect(result?.sampleRate).toBe(10);
		expect(result?.getChannelData(0)[0]).toBeCloseTo(peakGuardLinear, 5);
		expect(result?.getChannelData(1)[0]).toBeCloseTo(0.8 * expectedScale, 5);
		expect(result?.getChannelData(0)[1]).toBeGreaterThan(0.4 * expectedScale);
		expect(result?.getChannelData(0)[1]).toBeLessThanOrEqual(0.4 + 1e-6);
	});

	it.each<{
		channels: number[][];
		expectedLeft: number[];
		expectedRight: number[];
		mode: AudioTrackChannelMode;
	}>([
		{
			channels: [
				[0.4, 0.2],
				[0.1, 0.05],
			],
			expectedLeft: [0.4, 0.2],
			expectedRight: [0.4, 0.2],
			mode: "use-left-as-mono",
		},
		{
			channels: [
				[0.1, 0.05],
				[0.4, 0.2],
			],
			expectedLeft: [0.4, 0.2],
			expectedRight: [0.4, 0.2],
			mode: "use-right-as-mono",
		},
		{
			channels: [
				[0.4, 0.2],
				[0.1, 0.05],
			],
			expectedLeft: [0.4, 0.2],
			expectedRight: [0.4, 0.2],
			mode: "duplicate-left-to-stereo",
		},
		{
			channels: [
				[0.1, 0.05],
				[0.4, 0.2],
			],
			expectedLeft: [0.4, 0.2],
			expectedRight: [0.4, 0.2],
			mode: "duplicate-right-to-stereo",
		},
		{
			channels: [
				[0.6, 0.2],
				[0.2, 0.4],
			],
			expectedLeft: [0.4, 0.3],
			expectedRight: [0.4, 0.3],
			mode: "average-to-mono",
		},
		{
			channels: [
				[0.6, -0.4],
				[0, 0],
			],
			expectedLeft: [0.6 * Math.SQRT1_2, -0.4 * Math.SQRT1_2],
			expectedRight: [0.6 * Math.SQRT1_2, -0.4 * Math.SQRT1_2],
			mode: "auto-one-sided-stereo",
		},
	])(
		"renders expected stereo PCM for $mode",
		async ({ channels, expectedLeft, expectedRight, mode }) => {
			mediabunnyMock.tracks = [
				createAudioTrack("audio-0", { channels, sampleRate: 10 }),
			];
			const result = await renderBrowserAudioMix({
				audioMix: createAudioMixForTracks(["audio-0"], { channelMode: mode }),
				selection: { startUs: 0, endUs: 200_000 },
				signal: new AbortController().signal,
				source: new Blob(["media"]),
			});

			expect(result).not.toBeNull();
			for (let i = 0; i < expectedLeft.length; i += 1) {
				expect(result?.getChannelData(0)[i]).toBeCloseTo(expectedLeft[i], 5);
				expect(result?.getChannelData(1)[i]).toBeCloseTo(expectedRight[i], 5);
			}
		},
	);

	it("preserves balanced stereo without equal-power attenuation in auto-one-sided-stereo mode", async () => {
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.6, 0.2],
					[0.3, 0.1],
				],
				sampleRate: 10,
			}),
		];

		const result = await renderBrowserAudioMix({
			audioMix: createAudioMixForTracks(["audio-0"], {
				channelMode: "auto-one-sided-stereo",
			}),
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});

		expect(result?.getChannelData(0)[0]).toBeCloseTo(0.6, 5);
		expect(result?.getChannelData(1)[0]).toBeCloseTo(0.3, 5);
	});

	it("applies quadratic volumePercent scaling to rendered track PCM", async () => {
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.8, 0.4],
					[0.8, 0.4],
				],
				sampleRate: 10,
			}),
		];

		const result = await renderBrowserAudioMix({
			audioMix: createAudioMixForTracks(["audio-0"], { volumePercent: 50 }),
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});

		// 50% maps to 0.5^2 = 0.25 linear gain.
		expect(result?.getChannelData(0)[0]).toBeCloseTo(0.2, 5);
		expect(result?.getChannelData(0)[1]).toBeCloseTo(0.1, 5);
		expect(result?.getChannelData(1)[0]).toBeCloseTo(0.2, 5);
	});

	it("applies 100-200% linear boost scaling matching editor-core audio-mix", async () => {
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.3, 0.2],
					[0.3, 0.2],
				],
				sampleRate: 10,
			}),
		];

		const boosted150 = await renderBrowserAudioMix({
			audioMix: createAudioMixForTracks(["audio-0"], { volumePercent: 150 }),
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});
		expect(boosted150?.getChannelData(0)[0]).toBeCloseTo(0.45, 5);
		expect(boosted150?.getChannelData(0)[1]).toBeCloseTo(0.3, 5);

		const boosted200 = await renderBrowserAudioMix({
			audioMix: createAudioMixForTracks(["audio-0"], { volumePercent: 200 }),
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});
		expect(boosted200?.getChannelData(0)[0]).toBeCloseTo(0.6, 5);
		expect(boosted200?.getChannelData(0)[1]).toBeCloseTo(0.4, 5);
	});

	it("aborts mid-render and disposes Input when the signal is aborted", async () => {
		const controller = new AbortController();
		const renderGate = deferred<void>();
		FakeOfflineAudioContext.beforeRender = async () => {
			controller.abort();
			renderGate.resolve();
		};
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.5, 0.5],
					[0.5, 0.5],
				],
				sampleRate: 10,
			}),
		];

		await expect(
			renderBrowserAudioMix({
				audioMix: createAudioMixForTracks(["audio-0"]),
				selection: { startUs: 0, endUs: 200_000 },
				signal: controller.signal,
				source: new Blob(["media"]),
			}),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(mediabunnyMock.inputInstances[0]?.dispose).toHaveBeenCalledOnce();
	});

	it("resamples 44.1 kHz sources to 48 kHz for Opus and prefers the highest sample rate across mixed tracks", async () => {
		expect(
			await resolveExportAudioSampleRate({
				audioCodec: "opus",
				outputChannels: 2,
				trackSampleRates: [44_100],
			}),
		).toBe(48_000);
		expect(
			await resolveExportAudioSampleRate({
				audioCodec: "aac",
				outputChannels: 2,
				trackSampleRates: [16_000, 48_000],
			}),
		).toBe(48_000);
	});

	it("duplicates channel 0 to 2-channel stereo for 5.1 surround tracks without extra surround channels", async () => {
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.5, 0.25],
					[0.1, 0.1],
					[0.1, 0.1],
					[0.1, 0.1],
					[0.1, 0.1],
					[0.1, 0.1],
				],
				sampleRate: 10,
			}),
		];

		const result = await renderBrowserAudioMix({
			audioMix: createAudioMixForTracks(["audio-0"], {
				channelMode: "duplicate-left-to-stereo",
			}),
			selection: { startUs: 0, endUs: 200_000 },
			signal: new AbortController().signal,
			source: new Blob(["media"]),
		});

		expect(result?.numberOfChannels).toBe(2);
		expect(result?.getChannelData(0)[0]).toBeCloseTo(0.5, 5);
		expect(result?.getChannelData(1)[0]).toBeCloseTo(0.5, 5);
	});

	it("streams bounded windows sequentially across a multi-window selection", async () => {
		mediabunnyMock.tracks = [
			createAudioTrack("audio-0", {
				channels: [
					[0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
					[0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
				],
				sampleRate: 10,
			}),
		];

		const fakeInput = {
			getAudioTracks: async () => mediabunnyMock.tracks,
		} as never;
		const stream = await openBrowserAudioMixStream({
			audioMix: createAudioMixForTracks(["audio-0"]),
			input: fakeInput,
			selection: { startUs: 0, endUs: 600_000 },
			signal: new AbortController().signal,
			windowSeconds: 0.2,
		});

		expect(stream?.windowCount).toBe(3);
		const left: number[] = [];
		let window = await stream?.readNextWindow();
		while (window) {
			left.push(...Array.from(window.audioBuffer.getChannelData(0)));
			window = await stream?.readNextWindow();
		}
		await stream?.dispose();

		expect(left.map((v) => Number(v.toFixed(2)))).toEqual([
			0.1, 0.2, 0.3, 0.4, 0.5, 0.6,
		]);
	});
});

describe("canStreamCopySingleAudioTrack", () => {
	function makeAudioPlan(
		containerId: string,
		audioCodec: string,
	): ResolvedOutputPlan {
		return {
			audioCodec,
			audioQuality: { kind: "preserve-source" },
			container: {
				fileExtension: `.${containerId}`,
				id: containerId,
				label: containerId.toUpperCase(),
				mimeType: `audio/${containerId}`,
			},
			includedAudioTrackCount: 1,
			videoCodec: null,
			videoQuality: { kind: "preserve-source" },
		};
	}

	it("allows stream copy for non-timestamped containers only when packets are continuous with no offset or gaps", async () => {
		const continuousTrack = createAudioTrack("audio-0", {
			channels: null,
			codec: "mp3",
			numberOfChannels: 2,
			packets: [
				{ duration: 0.5, timestamp: 0 },
				{ duration: 0.5, timestamp: 0.5 },
			],
			sampleRate: 48_000,
		});
		const fakeInput = {
			getAudioTracks: async () => [continuousTrack],
		} as never;

		const copied = await canStreamCopySingleAudioTrack({
			audioMix: createAudioMixForTracks(["audio-0"]),
			input: fakeInput,
			resolvedOutput: makeAudioPlan("mp3", "mp3"),
			selection: { endUs: 1_000_000, startUs: 0 },
			signal: new AbortController().signal,
		});
		expect(copied).toBe(continuousTrack);

		// Trimming mid-packet creates an offset relative to packet timestamp 0 -> bypass stream copy.
		const bypassedMidPacket = await canStreamCopySingleAudioTrack({
			audioMix: createAudioMixForTracks(["audio-0"]),
			input: fakeInput,
			resolvedOutput: makeAudioPlan("mp3", "mp3"),
			selection: { endUs: 1_000_000, startUs: 250_000 },
			signal: new AbortController().signal,
		});
		expect(bypassedMidPacket).toBeNull();
	});

	it("bypasses stream copy for wav/mp3/flac/adts when source offsets or packet gaps exist, while allowing timestamped m4a", async () => {
		const offsetTrack = createAudioTrack("audio-0", {
			channels: null,
			codec: "aac",
			numberOfChannels: 2,
			packets: [
				{ duration: 0.5, timestamp: 0.1 },
				{ duration: 0.5, timestamp: 0.6 },
			],
			sampleRate: 48_000,
		});
		const gappedTrack = createAudioTrack("audio-0", {
			channels: null,
			codec: "pcm-s16",
			numberOfChannels: 2,
			packets: [
				{ duration: 0.4, timestamp: 0 },
				{ duration: 0.4, timestamp: 0.6 },
			],
			sampleRate: 48_000,
		});

		expect(
			await canStreamCopySingleAudioTrack({
				audioMix: createAudioMixForTracks(["audio-0"]),
				input: { getAudioTracks: async () => [offsetTrack] } as never,
				resolvedOutput: makeAudioPlan("adts", "aac"),
				selection: { endUs: 1_000_000, startUs: 0 },
				signal: new AbortController().signal,
			}),
		).toBeNull();

		expect(
			await canStreamCopySingleAudioTrack({
				audioMix: createAudioMixForTracks(["audio-0"]),
				input: { getAudioTracks: async () => [gappedTrack] } as never,
				resolvedOutput: makeAudioPlan("wav", "pcm-s16"),
				selection: { endUs: 1_000_000, startUs: 0 },
				signal: new AbortController().signal,
			}),
		).toBeNull();

		// Timestamped container (m4a) still permits stream copy when packets overlap the selection.
		expect(
			await canStreamCopySingleAudioTrack({
				audioMix: createAudioMixForTracks(["audio-0"]),
				input: { getAudioTracks: async () => [offsetTrack] } as never,
				resolvedOutput: makeAudioPlan("m4a", "aac"),
				selection: { endUs: 1_000_000, startUs: 0 },
				signal: new AbortController().signal,
			}),
		).toBe(offsetTrack);
	});
});

type MockAudioTrack = {
	getNumberOfChannels: ReturnType<typeof vi.fn<() => Promise<number>>>;
	getSampleRate: ReturnType<typeof vi.fn<() => Promise<number>>>;
	id: string;
	getCodec: () => Promise<string>;
	getPreRollDuration: () => Promise<number>;
	sample: MockAudioSample | null;
	packets: Array<{ timestamp: number; duration: number }>;
};

function createAudioTrack(
	id: string,
	{
		channels,
		codec = "aac",
		numberOfChannels,
		packets,
		sampleRate,
	}: {
		channels: number[][] | null;
		codec?: string;
		numberOfChannels?: number;
		packets?: Array<{ timestamp: number; duration: number }>;
		sampleRate: number;
	},
): MockAudioTrack {
	const channelCount = numberOfChannels ?? channels?.length ?? 2;
	const frameCount = channels?.[0]?.length ?? 0;
	const duration = frameCount / sampleRate;
	return {
		packets: packets ?? [{ duration: Math.max(duration, 0.1), timestamp: 0 }],
		getNumberOfChannels: vi.fn<() => Promise<number>>(async () => channelCount),
		getSampleRate: vi.fn<() => Promise<number>>(async () => sampleRate),
		id,
		getCodec: async () => codec,
		getPreRollDuration: async () => 0,
		sample: channels
			? createAudioSample({ channels, sampleRate, timestamp: 0 })
			: null,
	};
}

function createAudioMixForTracks(
	trackIds: string[],
	overrides: Partial<AudioMix["tracks"][string]> = {},
): AudioMix {
	return {
		finalPeakGuardDb: -1,
		outputChannels: 2,
		tracks: Object.fromEntries(
			trackIds.map((trackId) => [
				trackId,
				{
					channelMode: "preserve" as const,
					include: true,
					trackId,
					volumePercent: 100,
					...overrides,
				},
			]),
		),
	};
}

type FakeOfflineSource = {
	buffer: FakeAudioBuffer | null;
	connectedTo: unknown[];
	connect: ReturnType<typeof vi.fn>;
	start: ReturnType<typeof vi.fn>;
	startTime: number | null;
};

type FakeOfflineGain = {
	connectedTo: unknown[];
	connect: ReturnType<typeof vi.fn>;
	gain: { value: number };
};

class FakeOfflineAudioContext {
	static beforeRender: (() => Promise<void>) | null = null;
	static lastRendered: FakeAudioBuffer | null = null;

	static reset() {
		FakeOfflineAudioContext.beforeRender = null;
		FakeOfflineAudioContext.lastRendered = null;
	}

	readonly destination = { kind: "destination" as const };
	private readonly gains: FakeOfflineGain[] = [];
	private readonly rendered: FakeAudioBuffer;
	private readonly sources: FakeOfflineSource[] = [];

	constructor(numberOfChannels: number, length: number, sampleRate: number) {
		this.rendered = new FakeAudioBuffer({
			length,
			numberOfChannels,
			sampleRate,
		});
		FakeOfflineAudioContext.lastRendered = this.rendered;
	}

	createBufferSource() {
		const source: FakeOfflineSource = {
			buffer: null,
			connectedTo: [],
			connect: vi.fn((target: unknown) => {
				source.connectedTo.push(target);
				return target;
			}),
			start: vi.fn((when = 0) => {
				source.startTime = when;
			}),
			startTime: null,
		};
		this.sources.push(source);
		return source;
	}

	createGain() {
		const gainNode: FakeOfflineGain = {
			connectedTo: [],
			connect: vi.fn((target: unknown) => {
				gainNode.connectedTo.push(target);
				return target;
			}),
			gain: { value: 1 },
		};
		this.gains.push(gainNode);
		return gainNode;
	}

	async startRendering() {
		await FakeOfflineAudioContext.beforeRender?.();
		for (const source of this.sources) {
			if (!source.buffer || source.startTime === null) continue;
			const gain = this.resolvePathGain(source.connectedTo);
			if (gain === null) continue;
			this.mixBuffer(source.buffer, source.startTime, gain);
		}
		return this.rendered;
	}

	private resolvePathGain(targets: unknown[]): number | null {
		for (const target of targets) {
			if (target === this.destination) return 1;
			const gainNode = this.gains.find((candidate) => candidate === target);
			if (gainNode) {
				const downstream = this.resolvePathGain(gainNode.connectedTo);
				if (downstream !== null) return gainNode.gain.value * downstream;
			}
		}
		return null;
	}

	private mixBuffer(buffer: FakeAudioBuffer, startTime: number, gain: number) {
		const startFrame = Math.max(
			0,
			Math.round(startTime * this.rendered.sampleRate),
		);
		const outputChannels = this.rendered.numberOfChannels;
		const inputChannels = buffer.numberOfChannels;

		for (let outChannel = 0; outChannel < outputChannels; outChannel += 1) {
			// Web Audio upmixes a 1-channel buffer equally to all output channels.
			const inChannel = inputChannels === 1 ? 0 : outChannel;
			if (inChannel >= inputChannels) continue;
			const sourceData = buffer.getChannelData(inChannel);
			const destinationData = this.rendered.getChannelData(outChannel);
			const frameLimit = Math.min(
				sourceData.length,
				destinationData.length - startFrame,
			);
			for (let frame = 0; frame < frameLimit; frame += 1) {
				destinationData[startFrame + frame] += sourceData[frame] * gain;
			}
		}
	}
}
