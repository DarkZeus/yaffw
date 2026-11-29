import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	FakeAudioBuffer,
	type MockAudioSample,
	createAudioSample,
	createReadyAudioAsset,
	deferred,
} from "./preview-audio-test-fixtures";

const mediaMock = vi.hoisted(() => ({
	inputs: [] as MockInput[],
	tracks: [] as MockTrack[],
}));

vi.mock("mediabunny", () => ({
	ALL_FORMATS: [],
	AudioSampleSink: class AudioSampleSink {
		constructor(private readonly track: MockTrack) {}

		samples(startSeconds?: number, endSeconds?: number) {
			this.track.sampleCalls.push([startSeconds, endSeconds]);
			const iterator = this.track.iterators.shift();
			if (!iterator) {
				throw new Error(`No sample iterator configured for ${this.track.id}.`);
			}

			return iterator;
		}
	},
	BlobSource: class BlobSource {},
	EncodedPacketSink: class EncodedPacketSink {
		constructor(private readonly track: MockTrack) {}

		async getFirstPacket(options: { metadataOnly?: boolean }) {
			this.track.packetCalls.push(["first", options]);
			return this.track.packets[0] ?? null;
		}

		async getNextPacket(
			packet: MockPacket,
			options: { metadataOnly?: boolean },
		) {
			this.track.packetCalls.push(["next", options]);
			const index = this.track.packets.indexOf(packet);
			return this.track.packets[index + 1] ?? null;
		}

		async getPacket(timestamp: number, options: { metadataOnly?: boolean }) {
			this.track.packetCalls.push(["at", options]);
			for (let index = this.track.packets.length - 1; index >= 0; index -= 1) {
				const packet = this.track.packets[index];
				if (packet && packet.timestamp <= timestamp) {
					return packet;
				}
			}

			return null;
		}

		packets() {
			this.track.fullPacketScanCalls += 1;
			throw new Error(
				"Full packet scans are forbidden in the bounded provider.",
			);
		}
	},
	Input: class Input implements MockInput {
		dispose = vi.fn();

		constructor() {
			mediaMock.inputs.push(this);
		}

		async getAudioTracks() {
			return mediaMock.tracks;
		}
	},
}));

import { createMediaWindowProvider } from "../engine/media-window-provider";
import { preparePreviewAudioResources } from "../engine/preview-audio-resources";

beforeEach(() => {
	mediaMock.inputs = [];
	mediaMock.tracks = [];
	vi.stubGlobal("AudioBuffer", FakeAudioBuffer);
});

describe("createMediaWindowProvider", () => {
	it("reports non-zero starts and packet gaps as silence without a full-track scan", async () => {
		const beforeGap = createAudioSample({
			channels: [[1, 2]],
			sampleRate: 10,
			timestamp: 0.5,
		});
		const afterCollapsedGap = createAudioSample({
			channels: [[3, 4]],
			sampleRate: 10,
			timestamp: 0.7,
		});
		const afterGapContinuation = createAudioSample({
			channels: [[5, 6]],
			sampleRate: 10,
			timestamp: 0.9,
		});
		const track = createTrack({
			iterators: [
				createSampleIterator([
					beforeGap,
					afterCollapsedGap,
					afterGapContinuation,
				]),
			],
			packets: [createPacket(0.5, 0.2), createPacket(1, 0.4)],
		});
		mediaMock.tracks = [track];
		const provider = await createMediaWindowProvider({
			source: new Blob(["fixture"]),
		});
		const generation = provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
		});

		const leading = await generation.pullThrough(0.4);
		const decoded = await generation.pullThrough(1.4);

		expect(leading).toEqual([
			{
				endSeconds: 0.4,
				kind: "silence",
				startSeconds: 0,
				trackId: "audio-1",
			},
		]);
		expect(track.sampleCalls).toEqual([[0, 1.4]]);
		expect(decoded).toEqual([
			expect.objectContaining({
				chunks: [
					expect.objectContaining({
						endSeconds: 0.7,
						startSeconds: 0.5,
					}),
					expect.objectContaining({
						endSeconds: 1.2,
						startSeconds: 1,
					}),
					expect.objectContaining({
						endSeconds: expect.closeTo(1.4, 5),
						startSeconds: expect.closeTo(1.2, 5),
					}),
				],
				kind: "playable",
			}),
		]);
		expect(beforeGap.close).toHaveBeenCalledOnce();
		expect(afterCollapsedGap.close).toHaveBeenCalledOnce();
		expect(afterGapContinuation.close).toHaveBeenCalledOnce();
		expect(track.fullPacketScanCalls).toBe(0);
		expect(track.packetCalls.length).toBeGreaterThan(0);
		expect(
			track.packetCalls.every(([, options]) => options.metadataOnly === true),
		).toBe(true);

		await provider.dispose();
	});

	it("closes a malformed sample and exposes an explicit per-track failure", async () => {
		const sample = createAudioSample({
			channels: [[1], [2]],
			sampleRate: 10,
			timestamp: 0,
		});
		const track = createTrack({
			iterators: [createSampleIterator([sample])],
			packets: [createPacket(0, 0.1)],
		});
		mediaMock.tracks = [track];
		const provider = await createMediaWindowProvider({
			source: new Blob(["fixture"]),
		});
		const generation = provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
		});

		const result = await generation.pullThrough(0.1);

		expect(result).toEqual([
			expect.objectContaining({
				kind: "failure",
				reason: expect.stringContaining("Decoded audio format changed"),
				trackId: "audio-1",
			}),
		]);
		expect(sample.close).toHaveBeenCalledOnce();

		await provider.dispose();
	});

	it("treats an EOF trailing packet sliver with no additional decoded samples as silence instead of track failure", async () => {
		const sample = createAudioSample({
			channels: [[1, 2]],
			sampleRate: 10,
			timestamp: 0,
		});
		const track = createTrack({
			iterators: [createSampleIterator([sample])],
			// Declared packet extends slightly past decoded sample end (0.2s vs 0.25s).
			packets: [createPacket(0, 0.25)],
		});
		mediaMock.tracks = [track];
		const provider = await createMediaWindowProvider({
			durationSeconds: 0.25,
			source: new Blob(["fixture"]),
		});
		const generation = provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
		});

		const first = await generation.pullThrough(0.2);
		expect(first).toEqual([
			expect.objectContaining({ kind: "playable", trackId: "audio-1" }),
		]);

		const tail = await generation.pullThrough(0.25);
		expect(tail).toEqual([
			{
				endSeconds: 0.25,
				kind: "silence",
				startSeconds: 0.2,
				trackId: "audio-1",
			},
		]);

		await provider.dispose();
	});

	it("invalidates stale work and can retry only a selected failed track", async () => {
		const stalePending = createPendingSampleIterator();
		const successfulSample = createAudioSample({
			channels: [[1, 2]],
			sampleRate: 10,
			timestamp: 0,
		});
		const staleSample = createAudioSample({
			channels: [[3, 4]],
			sampleRate: 10,
			timestamp: 0,
		});
		const retrySample = createAudioSample({
			channels: [[5, 6]],
			sampleRate: 10,
			timestamp: 0,
		});
		const successfulTrack = createTrack({
			id: "audio-1",
			iterators: [createSampleIterator([successfulSample])],
			packets: [createPacket(0, 0.2)],
		});
		const retriedTrack = createTrack({
			id: "audio-2",
			iterators: [stalePending.iterator, createSampleIterator([retrySample])],
			packets: [createPacket(0, 0.2)],
		});
		mediaMock.tracks = [successfulTrack, retriedTrack];
		const provider = await createMediaWindowProvider({
			source: new Blob(["fixture"]),
		});
		const staleGeneration = provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
		});
		const staleResult = staleGeneration.pullThrough(0.2);
		await vi.waitFor(() =>
			expect(stalePending.iterator.next).toHaveBeenCalledOnce(),
		);

		const retryGeneration = provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
			trackIds: new Set(["audio-2"]),
		});
		const retry = await retryGeneration.pullThrough(0.2);
		expect(staleSample.close).not.toHaveBeenCalled();
		stalePending.resolve({ done: false, value: staleSample });

		await expect(staleResult).resolves.toEqual([
			expect.objectContaining({
				kind: "playable",
				trackId: "audio-1",
			}),
		]);

		expect(retryGeneration.trackIds).toEqual(["audio-2"]);
		expect(retry).toEqual([
			expect.objectContaining({ kind: "playable", trackId: "audio-2" }),
		]);
		expect(successfulTrack.sampleCalls).toHaveLength(1);
		expect(retriedTrack.sampleCalls).toHaveLength(2);
		expect(stalePending.iterator.return).toHaveBeenCalledOnce();
		expect(successfulSample.close).toHaveBeenCalledOnce();
		expect(staleSample.close).toHaveBeenCalledOnce();
		expect(retrySample.close).toHaveBeenCalledOnce();

		await provider.dispose();
	});

	it.each(["capability", "metadata"])(
		"re-reads failed %s on isolated retry while retaining the healthy iterator",
		async (failure) => {
			const healthy = createTrack({
				id: "embedded-1",
				packets: [createPacket(0, 0.4)],
				iterators: [
					createSampleIterator([
						createAudioSample({
							channels: [[1, 2, 3, 4]],
							sampleRate: 10,
							timestamp: 0,
						}),
					]),
				],
			});
			const failed = createTrack({
				id: "embedded-2",
				// The refreshed AAC metadata lets a later packet bound this unknown duration.
				packets: [createPacket(0, 0), createPacket(0.2, 0.2)],
				iterators: [
					createSampleIterator([
						createAudioSample({
							channels: [[5, 6]],
							sampleRate: 10,
							timestamp: 0,
						}),
					]),
				],
			});
			if (failure === "capability")
				failed.canDecode.mockResolvedValueOnce(false).mockResolvedValue(true);
			else
				failed.getSampleRate
					.mockRejectedValueOnce(new Error("metadata failed"))
					.mockResolvedValue(10);
			mediaMock.tracks = [healthy, failed];
			const provider = await createMediaWindowProvider({
				source: new Blob(),
				tracks: [{ id: "voice" }, { id: "desktop" }],
			});
			const generation = provider.openGeneration({
				signal: new AbortController().signal,
				startSeconds: 0,
			});
			const initial = await generation.pullThrough(0.2);
			expect(initial.map((track) => track.kind)).toEqual([
				"playable",
				"failure",
			]);
			const retry = provider.openGeneration({
				signal: new AbortController().signal,
				startSeconds: 0,
				trackIds: ["desktop"],
				retryTrackIds: ["desktop"],
			});
			expect((await retry.pullThrough(0.2))[0]?.kind).toBe("playable");
			expect(provider.getTrackMetadata("desktop")).toEqual({
				numberOfChannels: 1,
			});
			expect((await generation.pullThrough(0.4))[0]?.trackId).toBe("voice");
			expect(healthy.canDecode).toHaveBeenCalledOnce();
			expect(failed.canDecode).toHaveBeenCalledTimes(2);
			expect(healthy.sampleCalls).toHaveLength(1);
			expect(mediaMock.inputs).toHaveLength(1);
			await provider.dispose();
		},
	);

	it("retains failed tracks so their windows report metadata and missing-track failures", async () => {
		const brokenMetadataTrack = createTrack();
		brokenMetadataTrack.getSampleRate.mockRejectedValue(
			new Error("metadata failed"),
		);
		mediaMock.tracks = [brokenMetadataTrack];

		const twoTrackAsset = createReadyAudioAsset({
			audioTracks: [
				{ codec: "aac", id: "audio-1", kind: "audio", label: "Voice" },
				{ codec: "aac", id: "audio-2", kind: "audio", label: "Desktop" },
			],
		});
		const result = await preparePreviewAudioResources({
			asset: twoTrackAsset,
			signal: new AbortController().signal,
			source: new Blob(),
		});

		expect(result.resources).toHaveLength(2);
		const generation = result.provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
		});
		expect(await generation.pullThrough(2)).toEqual([
			expect.objectContaining({
				kind: "failure",
				reason: "metadata failed",
				trackId: "audio-1",
			}),
			expect.objectContaining({
				kind: "failure",
				reason: "The analyzed audio track is no longer available.",
				trackId: "audio-2",
			}),
		]);
		await result.provider.dispose();
	});

	it("disposes Input exactly once when abort races metadata completion during init", async () => {
		const pendingMetadata = deferred<number>();
		const track = createTrack();
		track.getSampleRate.mockReturnValue(pendingMetadata.promise);
		mediaMock.tracks = [track];

		const controller = new AbortController();
		const pending = preparePreviewAudioResources({
			asset: createReadyAudioAsset(),
			signal: controller.signal,
			source: new Blob(),
		});
		await vi.waitFor(() => expect(mediaMock.inputs).toHaveLength(1));

		controller.abort();
		expect(mediaMock.inputs[0]?.dispose).toHaveBeenCalledOnce();
		pendingMetadata.resolve(48_000);

		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(mediaMock.inputs[0]?.dispose).toHaveBeenCalledOnce();
	});

	it("awaits late sample closure before disposing Input, including concurrent dispose calls", async () => {
		const pending = createPendingSampleIterator();
		const sample = createAudioSample({
			channels: [[1, 2]],
			sampleRate: 10,
			timestamp: 0,
		});
		mediaMock.tracks = [
			createTrack({
				iterators: [pending.iterator],
				packets: [createPacket(0, 0.2)],
			}),
		];
		const provider = await createMediaWindowProvider({ source: new Blob() });
		const generation = provider.openGeneration({
			signal: new AbortController().signal,
			startSeconds: 0,
		});
		const result = generation.pullThrough(0.2);
		const rejected = expect(result).rejects.toMatchObject({
			name: "AbortError",
		});
		await vi.waitFor(() =>
			expect(pending.iterator.next).toHaveBeenCalledOnce(),
		);
		const disposal = provider.dispose();
		expect(provider.dispose()).toBe(disposal);
		await Promise.resolve();
		expect(mediaMock.inputs[0]?.dispose).not.toHaveBeenCalled();
		pending.resolve({ done: false, value: sample });
		await rejected;
		await disposal;
		expect(sample.close).toHaveBeenCalledOnce();
		expect(pending.iterator.return).toHaveBeenCalledOnce();
		expect(mediaMock.inputs[0]?.dispose).toHaveBeenCalledOnce();
	});

	it("disposes Input even when one iterator cleanup rejects", async () => {
		const iterator = createSampleIterator([
			createAudioSample({ channels: [[1, 2]], sampleRate: 10, timestamp: 0 }),
		]);
		iterator.return.mockRejectedValue(new Error("iterator cleanup failed"));
		mediaMock.tracks = [
			createTrack({ iterators: [iterator], packets: [createPacket(0, 0.2)] }),
		];
		const provider = await createMediaWindowProvider({ source: new Blob() });
		await provider
			.openGeneration({ signal: new AbortController().signal, startSeconds: 0 })
			.pullThrough(0.2);
		await expect(provider.dispose()).rejects.toThrow(
			"Audio generation cleanup failed.",
		);
		expect(iterator.return).toHaveBeenCalledOnce();
		expect(mediaMock.inputs[0]?.dispose).toHaveBeenCalledOnce();
	});
});

type MockInput = {
	dispose: ReturnType<typeof vi.fn>;
};

type MockPacket = {
	duration: number;
	sequenceNumber: number;
	timestamp: number;
};

type MockSampleIterator = {
	[Symbol.asyncIterator]: () => MockSampleIterator;
	next: ReturnType<typeof vi.fn>;
	return: ReturnType<typeof vi.fn>;
	throw: ReturnType<typeof vi.fn>;
};

type MockTrack = {
	canDecode: ReturnType<typeof vi.fn>;
	computeDuration: ReturnType<typeof vi.fn>;
	fullPacketScanCalls: number;
	getCodec: ReturnType<typeof vi.fn>;
	getFirstTimestamp: ReturnType<typeof vi.fn>;
	getNumberOfChannels: ReturnType<typeof vi.fn>;
	getPreRollDuration: ReturnType<typeof vi.fn>;
	getSampleRate: ReturnType<typeof vi.fn>;
	id: string;
	iterators: MockSampleIterator[];
	packetCalls: Array<["at" | "first" | "next", { metadataOnly?: boolean }]>;
	packets: MockPacket[];
	sampleCalls: Array<[number | undefined, number | undefined]>;
};

function createTrack({
	id = "audio-1",
	iterators = [],
	packets = [],
}: {
	id?: string;
	iterators?: MockSampleIterator[];
	packets?: MockPacket[];
} = {}): MockTrack {
	return {
		canDecode: vi.fn(async () => true),
		computeDuration: vi.fn(async () =>
			Math.max(
				1,
				...packets.map((packet) => packet.timestamp + packet.duration),
			),
		),
		fullPacketScanCalls: 0,
		getCodec: vi.fn(async () => "aac"),
		getFirstTimestamp: vi.fn(async () => packets[0]?.timestamp ?? 0),
		getNumberOfChannels: vi.fn(async () => 1),
		getPreRollDuration: vi.fn(async () => 0),
		getSampleRate: vi.fn(async () => 10),
		id,
		iterators,
		packetCalls: [],
		packets,
		sampleCalls: [],
	};
}

function createPacket(timestamp: number, duration: number): MockPacket {
	return { duration, sequenceNumber: timestamp * 1_000, timestamp };
}

function createPendingSampleIterator() {
	const next = deferred<
		{ done: false; value: MockAudioSample } | { done: true; value: undefined }
	>();
	const iterator = {
		next: vi.fn(() => next.promise),
		return: vi.fn(async () => ({ done: true, value: undefined }) as const),
		throw: vi.fn(async (error: unknown) => {
			throw error;
		}),
		[Symbol.asyncIterator]() {
			return this;
		},
	} as MockSampleIterator;

	return { iterator, resolve: next.resolve };
}

function createSampleIterator(samples: MockAudioSample[]): MockSampleIterator {
	let index = 0;
	let returned = false;
	const iterator = {
		next: vi.fn(async () => {
			if (returned || index >= samples.length) {
				return { done: true, value: undefined } as const;
			}

			const value = samples[index];
			index += 1;
			return { done: false, value } as const;
		}),
		return: vi.fn(async () => {
			returned = true;
			return { done: true, value: undefined } as const;
		}),
		throw: vi.fn(async (error: unknown) => {
			throw error;
		}),
		[Symbol.asyncIterator]() {
			return this;
		},
	};

	return iterator as MockSampleIterator;
}
