import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mediabunnyMock = vi.hoisted(() => ({
	beforeKeyPacket: null as ((timestamp: number) => Promise<void>) | null,
	beforePacket: null as ((timestamp: number) => Promise<void>) | null,
	beforeSample: null as ((timestamp: number) => Promise<void>) | null,
	canDecode: true,
	backgroundKeyReads: 0,
	createVideoFrame: null as ((timestampUs: number) => unknown) | null,
	decodedTimestampsUs: [] as number[],
	drawnSamples: [] as Array<{
		fit: string;
		height: number;
		timestampUs: number;
		width: number;
	}>,
	getPacketCalls: 0,
	inputDisposals: [] as Array<ReturnType<typeof vi.fn>>,
	keyPacketInterval: 10,
	primaryVideoTrack: {} as object | null,
	sampleFlip: false,
	sampleRotation: 0 as 0 | 90 | 180 | 270,
	sampleStepUs: 1_000_000,
	sampleCloses: 0,
	sampleIteratorReturns: 0,
	sampleIteratorStarts: [] as number[],
	sampleSinkOptions: [] as unknown[],
}));

const scrubWorkerMock = vi.hoisted(() => ({
	instances: [] as Array<{
		dispatch: (type: string, event: unknown) => void;
		postMessage: ReturnType<typeof vi.fn>;
		terminate: ReturnType<typeof vi.fn>;
	}>,
	throwOnConstruct: null as Error | null,
}));

vi.mock("../scrub/mediabunny-scrub-frame-provider.worker?worker", () => {
	class MockScrubWorker {
		private listeners = new Map<string, Set<(event: unknown) => void>>();

		addEventListener = vi.fn(
			(type: string, listener: (event: unknown) => void) => {
				const set = this.listeners.get(type) ?? new Set();
				set.add(listener);
				this.listeners.set(type, set);
			},
		);

		removeEventListener = vi.fn(
			(type: string, listener: (event: unknown) => void) => {
				this.listeners.get(type)?.delete(listener);
			},
		);

		postMessage = vi.fn();
		terminate = vi.fn();

		constructor() {
			if (scrubWorkerMock.throwOnConstruct) {
				throw scrubWorkerMock.throwOnConstruct;
			}
			scrubWorkerMock.instances.push(this);
		}

		dispatch(type: string, event: unknown) {
			for (const listener of this.listeners.get(type) ?? []) {
				listener(event);
			}
		}
	}

	return {
		default: MockScrubWorker,
	};
});

vi.mock("mediabunny", () => {
	class MockPacket {
		microsecondDuration: number;
		microsecondTimestamp: number;

		constructor(
			public timestamp: number,
			public sequenceNumber: number,
			durationUs = mediabunnyMock.sampleStepUs,
		) {
			this.microsecondDuration = durationUs;
			this.microsecondTimestamp = Math.round(timestamp * 1_000_000);
		}
	}

	class MockSample {
		readonly flip: boolean;
		readonly microsecondDuration: number;
		readonly microsecondTimestamp: number;
		readonly rotation: 0 | 90 | 180 | 270;
		toVideoFrame?: () => unknown;

		constructor(timestamp: number, durationUs = mediabunnyMock.sampleStepUs) {
			this.flip = mediabunnyMock.sampleFlip;
			this.microsecondDuration = durationUs;
			this.microsecondTimestamp = Math.round(timestamp * 1_000_000);
			this.rotation = mediabunnyMock.sampleRotation;
			const createVideoFrame = mediabunnyMock.createVideoFrame;
			if (createVideoFrame) {
				this.toVideoFrame = () => createVideoFrame(this.microsecondTimestamp);
			}
		}

		close() {
			mediabunnyMock.sampleCloses += 1;
		}

		drawWithFit(
			context: MockOffscreenCanvas["context"],
			options: { fit: string },
		) {
			context.canvas.sampleTimestampUs = this.microsecondTimestamp;
			mediabunnyMock.drawnSamples.push({
				...options,
				height: context.canvas.height,
				timestampUs: this.microsecondTimestamp,
				width: context.canvas.width,
			});
		}
	}

	return {
		ALL_FORMATS: [],
		BlobSource: class BlobSource {
			constructor(public blob: Blob) {}
		},
		EncodedPacketSink: class EncodedPacketSink {
			async getFirstKeyPacket() {
				mediabunnyMock.backgroundKeyReads++;
				return new MockPacket(0, 0);
			}

			async getNextKeyPacket(packet: MockPacket) {
				mediabunnyMock.backgroundKeyReads++;
				return packet.sequenceNumber < 50
					? new MockPacket(packet.timestamp + 10, packet.sequenceNumber + 10)
					: null;
			}

			async getKeyPacket(timestamp: number) {
				await mediabunnyMock.beforeKeyPacket?.(timestamp);
				const interval = mediabunnyMock.keyPacketInterval;
				const sequenceNumber = Math.floor(timestamp / interval) * interval;
				return new MockPacket(sequenceNumber, sequenceNumber);
			}

			async getPacket(timestamp: number) {
				mediabunnyMock.getPacketCalls += 1;
				await mediabunnyMock.beforePacket?.(timestamp);
				const step = mediabunnyMock.sampleStepUs;
				const sequenceNumber = Math.floor(
					Math.round(timestamp * 1_000_000) / step,
				);
				return new MockPacket(
					(sequenceNumber * step) / 1_000_000,
					sequenceNumber,
				);
			}
		},
		Input: class Input {
			dispose = vi.fn();

			constructor(_options: unknown) {
				mediabunnyMock.inputDisposals.push(this.dispose);
			}

			async getPrimaryVideoTrack() {
				if (!mediabunnyMock.primaryVideoTrack) {
					return null;
				}
				return {
					canDecode: async () => mediabunnyMock.canDecode,
				};
			}
		},
		VideoSampleSink: class VideoSampleSink {
			constructor(_track: unknown, options: unknown) {
				mediabunnyMock.sampleSinkOptions.push(options);
			}

			async *samples(startTimestamp: number) {
				mediabunnyMock.sampleIteratorStarts.push(startTimestamp);
				try {
					for (
						let timestampUs = Math.round(startTimestamp * 1_000_000);
						timestampUs <= 100_000_000;
						timestampUs += mediabunnyMock.sampleStepUs
					) {
						const timestamp = timestampUs / 1_000_000;
						await mediabunnyMock.beforeSample?.(timestamp);
						mediabunnyMock.decodedTimestampsUs.push(timestampUs);
						yield new MockSample(timestamp);
					}
				} finally {
					mediabunnyMock.sampleIteratorReturns += 1;
				}
			}
		},
	};
});

class MockOffscreenCanvas {
	sampleTimestampUs: number | null = null;
	readonly context = {
		canvas: this,
		clearRect: vi.fn(),
		drawImage: vi.fn((source: MockOffscreenCanvas) => {
			this.sampleTimestampUs = source.sampleTimestampUs;
		}),
	};

	constructor(
		public width: number,
		public height: number,
	) {}

	getContext() {
		return this.context;
	}
}

import {
	type ScrubFrame,
	createMediabunnyScrubFrameProvider,
	disposeScrubWorker,
} from "../scrub/mediabunny-scrub-frame-provider";
import { createScrubFrameCache } from "../scrub/scrub-frame-cache";

beforeEach(() => {
	disposeScrubWorker();
	scrubWorkerMock.instances = [];
	scrubWorkerMock.throwOnConstruct = null;
	mediabunnyMock.beforeKeyPacket = null;
	mediabunnyMock.beforePacket = null;
	mediabunnyMock.beforeSample = null;
	mediabunnyMock.canDecode = true;
	mediabunnyMock.backgroundKeyReads = 0;
	mediabunnyMock.createVideoFrame = null;
	mediabunnyMock.decodedTimestampsUs = [];
	mediabunnyMock.drawnSamples = [];
	mediabunnyMock.getPacketCalls = 0;
	mediabunnyMock.inputDisposals = [];
	mediabunnyMock.keyPacketInterval = 10;
	mediabunnyMock.primaryVideoTrack = {};
	mediabunnyMock.sampleFlip = false;
	mediabunnyMock.sampleRotation = 0;
	mediabunnyMock.sampleStepUs = 1_000_000;
	mediabunnyMock.sampleCloses = 0;
	mediabunnyMock.sampleIteratorReturns = 0;
	mediabunnyMock.sampleIteratorStarts = [];
	mediabunnyMock.sampleSinkOptions = [];
	vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);
});

afterEach(() => {
	disposeScrubWorker();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Mediabunny scrub frame provider", () => {
	it("decodes interactive requests immediately without a settle delay and coalesces superseded targets", async () => {
		const onFrame = vi.fn();
		const provider = createProvider(onFrame);
		provider.warm();
		await waitForCondition(() => mediabunnyMock.sampleSinkOptions.length === 1);

		provider.requestFrame(8_000_000, { priority: "interactive" });
		provider.requestFrame(9_000_000, { priority: "interactive" });
		await waitForCondition(() => onFrame.mock.calls.length === 1);

		expect(
			mediabunnyMock.decodedTimestampsUs.filter((value) => value === 0),
		).toHaveLength(1);
		expect(onFrame.mock.calls[0]?.[0]).toMatchObject({
			actualDurationUs: 1_000_000,
			actualTimestampUs: 9_000_000,
			requestId: 2,
			timestampUs: 9_000_000,
		});
		provider.dispose();
	});

	it.each(["packet", "key packet", "sample"] as const)(
		"discards an obsolete request waiting for a %s",
		async (stage) => {
			const pending = pauseFirstScrubOperation(stage);
			const onFrame = vi.fn();
			const provider = createProvider(onFrame);

			provider.requestFrame(8_000_000);
			await waitForCondition(() => pending.entered());
			provider.requestFrame(45_000_000);
			pending.resume();
			await waitForCondition(() => onFrame.mock.calls.length === 1);
			await flushMicrotasks();

			expect(
				onFrame.mock.calls.map(([frame]) => frame.actualTimestampUs),
			).toEqual([45_000_000]);
			expect(onFrame.mock.calls[0]?.[0].requestId).toBe(2);
			provider.dispose();
			await waitForCondition(
				() =>
					mediabunnyMock.sampleIteratorReturns ===
					mediabunnyMock.sampleIteratorStarts.length,
			);
			expect(mediabunnyMock.sampleCloses).toBe(
				mediabunnyMock.decodedTimestampsUs.length,
			);
		},
	);

	it("cleans up without presenting after disposal during a pending sample", async () => {
		const pending = pauseFirstScrubOperation("sample");
		const onFrame = vi.fn();
		const onUnavailable = vi.fn();
		const provider = createMediabunnyScrubFrameProvider({
			onFrame,
			onUnavailable,
			source: new Blob(["video"]),
		});

		provider.requestFrame(8_000_000);
		await waitForCondition(() => pending.entered());
		provider.dispose();
		provider.dispose();
		provider.requestFrame(45_000_000);
		provider.warm();
		pending.resume();
		await flushMicrotasks();

		expect(onFrame).not.toHaveBeenCalled();
		expect(onUnavailable).not.toHaveBeenCalled();
		expect(mediabunnyMock.inputDisposals).toHaveLength(1);
		expect(mediabunnyMock.inputDisposals[0]).toHaveBeenCalled();
		expect(mediabunnyMock.sampleIteratorReturns).toBe(
			mediabunnyMock.sampleIteratorStarts.length,
		);
		expect(mediabunnyMock.sampleCloses).toBe(
			mediabunnyMock.decodedTimestampsUs.length,
		);
		expect(mediabunnyMock.sampleCloses).toBeGreaterThan(0);
		expect(mediabunnyMock.sampleIteratorReturns).toBe(1);
	});

	it("reuses forward decoding and reseeds an uncached reversal within one GOP", async () => {
		mediabunnyMock.keyPacketInterval = 100;
		const onFrame = vi.fn();
		const provider = createProvider(onFrame);

		provider.requestFrame(5_000_000);
		await waitForCondition(() => onFrame.mock.calls.length === 1);
		await flushMicrotasks();
		provider.requestFrame(40_000_000);
		await waitForCondition(() => onFrame.mock.calls.length === 2);
		await flushMicrotasks();
		expect(mediabunnyMock.sampleIteratorStarts).toEqual([0]);

		provider.requestFrame(1_000_000);
		await waitForCondition(() => onFrame.mock.calls.length === 3);
		expect(mediabunnyMock.sampleIteratorStarts).toEqual([0, 0]);
		expect(mediabunnyMock.sampleIteratorReturns).toBe(1);
		expect(
			onFrame.mock.calls.map(([frame]) => frame.actualTimestampUs),
		).toEqual([5_000_000, 40_000_000, 1_000_000]);
		provider.dispose();
	});

	it("returns the matching cached sample when nearby packet timestamps are distinct", async () => {
		mediabunnyMock.sampleStepUs = 10_000;
		const presented: Array<{ targetUs: number; sampleUs: number | null }> = [];
		const provider = createProvider((frame) => {
			presented.push({
				targetUs: frame.timestampUs,
				sampleUs: (frame.canvas as unknown as MockOffscreenCanvas)
					.sampleTimestampUs,
			});
		});

		try {
			provider.requestFrame(1_010_000);
			await waitForCondition(() => presented.length === 1);
			provider.requestFrame(1_001_000, { priority: "interactive" });
			await waitForCondition(() => presented.length === 2);

			expect(presented).toEqual([
				{ targetUs: 1_010_000, sampleUs: 1_010_000 },
				{ targetUs: 1_001_000, sampleUs: 1_000_000 },
			]);
			expect(mediabunnyMock.sampleIteratorStarts).toEqual([0]);
		} finally {
			provider.dispose();
		}
	});

	it("skips drawing distant pre-target GOP frames while caching the target window", async () => {
		mediabunnyMock.sampleStepUs = 10_000;
		const onFrame = vi.fn();
		const provider = createProvider(onFrame);

		try {
			provider.requestFrame(1_500_000);
			await waitForCondition(() => onFrame.mock.calls.length === 1);
			await flushMicrotasks();

			expect(onFrame.mock.calls[0]?.[0]).toMatchObject({
				actualTimestampUs: 1_500_000,
			});
			// 151 pre-target frames decoded from keyframe 0, but only the keyframe and bounded window around 1.5s are drawn/cached.
			expect(mediabunnyMock.decodedTimestampsUs.length).toBeGreaterThan(150);
			expect(mediabunnyMock.drawnSamples.length).toBeLessThan(35);
			expect(mediabunnyMock.sampleCloses).toBe(
				mediabunnyMock.decodedTimestampsUs.length,
			);
		} finally {
			provider.dispose();
		}
	});

	it("serves intra-frame interval hits from worker cache without calling getPacket or reseeding", async () => {
		mediabunnyMock.sampleStepUs = 33_333;
		const onFrame = vi.fn();
		const provider = createMediabunnyScrubFrameProvider({
			displayHeight: 1080,
			displayWidth: 1920,
			maxOutputDimensionPx: 640,
			onFrame,
			source: new Blob(["video"]),
		});

		try {
			provider.requestFrame(1_999_980, { priority: "interactive" });
			await waitForCondition(() => onFrame.mock.calls.length === 1);
			await flushMicrotasks();
			const packetsAfterInitialSeek = mediabunnyMock.getPacketCalls;

			// Scrub backwards ~1 second (30 frames) inside the retained pre-target GOP window,
			// landing mid-way through a cached frame interval.
			provider.requestFrame(1_015_000, { priority: "interactive" });
			await waitForCondition(() => onFrame.mock.calls.length === 2);

			expect(mediabunnyMock.getPacketCalls).toBe(packetsAfterInitialSeek);
			expect(mediabunnyMock.sampleIteratorStarts).toEqual([0]);
			expect(onFrame.mock.calls[1]?.[0]).toMatchObject({
				actualDurationUs: 33_333,
				actualTimestampUs: 999_990,
				timestampUs: 1_015_000,
			});
		} finally {
			provider.dispose();
		}
	});

	it("updates output dimensions via setMaxOutputDimensionPx without disposing Input", async () => {
		const onFrame = vi.fn();
		const provider = createMediabunnyScrubFrameProvider({
			displayHeight: 1080,
			displayWidth: 1920,
			maxOutputDimensionPx: 640,
			onFrame,
			source: new Blob(["video"]),
		});

		try {
			provider.requestFrame(1_000_000);
			await waitForCondition(() => onFrame.mock.calls.length === 1);
			expect(mediabunnyMock.drawnSamples.at(-1)).toMatchObject({
				height: 360,
				width: 640,
			});

			provider.setMaxOutputDimensionPx?.(960);
			provider.requestFrame(1_000_000);
			await waitForCondition(() => onFrame.mock.calls.length === 2);
			expect(mediabunnyMock.drawnSamples.at(-1)).toMatchObject({
				height: 540,
				width: 960,
			});
			expect(mediabunnyMock.inputDisposals).toHaveLength(1);
			expect(mediabunnyMock.inputDisposals[0]).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
		}
	});

	it("emits direct VideoFrame with orientation metadata without drawing the target sample onto OffscreenCanvas", async () => {
		const emittedVideoFrame = {
			close: vi.fn(),
			codedHeight: 1080,
			codedWidth: 1920,
			displayHeight: 1080,
			displayWidth: 1920,
		};
		vi.stubGlobal("VideoFrame", vi.fn());
		mediabunnyMock.sampleRotation = 90;
		mediabunnyMock.sampleFlip = true;
		mediabunnyMock.createVideoFrame = () => emittedVideoFrame;

		const onFrame = vi.fn();
		const provider = createMediabunnyScrubFrameProvider({
			displayHeight: 1920,
			displayWidth: 1080,
			maxOutputDimensionPx: 960,
			onFrame,
			source: new Blob(["video"]),
		});

		try {
			const reqId = provider.requestFrame(2_000_000);
			await waitForCondition(() => onFrame.mock.calls.length === 1);

			expect(onFrame).toHaveBeenCalledWith(
				expect.objectContaining({
					actualTimestampUs: 2_000_000,
					canvas: emittedVideoFrame,
					flip: true,
					height: 960,
					owned: true,
					requestId: reqId,
					rotation: 90,
					timestampUs: 2_000_000,
					width: 540,
				}),
			);
			expect(
				mediabunnyMock.drawnSamples.some(
					(drawn) => drawn.timestampUs === 2_000_000,
				),
			).toBe(false);
		} finally {
			provider.dispose();
		}
	});
});

describe("off-main-thread scrub worker and ImageBitmap transfer", () => {
	function createMockBitmap(width = 640, height = 360) {
		return {
			close: vi.fn(),
			height,
			width,
		} as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };
	}

	it("runs scrub decoding in a persistent worker, closes stale bitmaps, and reuses the worker across files", () => {
		vi.stubGlobal("Worker", vi.fn());
		vi.stubGlobal("createImageBitmap", vi.fn());
		vi.useFakeTimers();

		const onFrame = vi.fn();
		const onUnavailable = vi.fn();
		const first = createMediabunnyScrubFrameProvider({
			displayHeight: 1080,
			displayWidth: 1920,
			onFrame,
			onUnavailable,
			source: new Blob(["a"]),
		});

		expect(scrubWorkerMock.instances).toHaveLength(1);
		expect(mediabunnyMock.inputDisposals).toHaveLength(0);
		const worker = scrubWorkerMock.instances[0]!;
		const initMsg = worker.postMessage.mock.calls[0]?.[0] as {
			sessionId: number;
			type: string;
		};
		expect(initMsg.type).toBe("init");

		const req1 = first.requestFrame(1_000_000, { priority: "final" });
		const req2 = first.requestFrame(2_000_000, { priority: "final" });

		// Stale bitmap for req1 must be closed immediately without calling onFrame.
		const staleBitmap = createMockBitmap();
		worker.dispatch("message", {
			data: {
				actualTimestampUs: 1_000_000,
				bitmap: staleBitmap,
				requestId: req1,
				requestedAtMs: 0,
				sessionId: initMsg.sessionId,
				timestampUs: 1_000_000,
				type: "frame",
			},
		});
		expect(staleBitmap.close).toHaveBeenCalledTimes(1);
		expect(onFrame).not.toHaveBeenCalled();

		// Latest bitmap for req2 is delivered as owned ImageBitmap.
		const freshBitmap = createMockBitmap();
		worker.dispatch("message", {
			data: {
				actualTimestampUs: 2_000_000,
				bitmap: freshBitmap,
				requestId: req2,
				requestedAtMs: 0,
				sessionId: initMsg.sessionId,
				timestampUs: 2_000_000,
				type: "frame",
			},
		});
		expect(freshBitmap.close).not.toHaveBeenCalled();
		expect(onFrame).toHaveBeenCalledWith(
			expect.objectContaining({
				actualTimestampUs: 2_000_000,
				canvas: freshBitmap,
				owned: true,
				requestId: req2,
				timestampUs: 2_000_000,
			}),
		);

		// Disposing sends dispose to worker without terminating it immediately.
		first.dispose();
		expect(worker.terminate).not.toHaveBeenCalled();
		expect(worker.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			sessionId: initMsg.sessionId,
			type: "dispose",
		});

		// Reopening a second file reuses the same warm worker.
		const second = createMediabunnyScrubFrameProvider({
			onFrame: vi.fn(),
			source: new Blob(["b"]),
		});
		expect(scrubWorkerMock.instances).toHaveLength(1);
		second.dispose();

		// After idle window with 0 active sessions, worker terminates cleanly.
		vi.advanceTimersByTime(45_000);
		expect(worker.terminate).toHaveBeenCalledTimes(1);
	});

	it("keeps domain-level unavailable from the worker final without falling back to main thread", () => {
		vi.stubGlobal("Worker", vi.fn());
		vi.stubGlobal("createImageBitmap", vi.fn());

		const onUnavailable = vi.fn();
		const provider = createMediabunnyScrubFrameProvider({
			onFrame: vi.fn(),
			onUnavailable,
			source: new Blob(["audio-only"]),
		});
		const worker = scrubWorkerMock.instances[0]!;
		const initMsg = worker.postMessage.mock.calls[0]?.[0] as {
			sessionId: number;
		};
		worker.dispatch("message", {
			data: {
				reason: "The active media asset has no video track to scrub.",
				sessionId: initMsg.sessionId,
				type: "unavailable",
			},
		});

		expect(onUnavailable).toHaveBeenCalledWith(
			"The active media asset has no video track to scrub.",
		);
		expect(mediabunnyMock.inputDisposals).toHaveLength(0);
		provider.dispose();
	});

	it("falls back to current-thread decoding and replays pending request when the worker crashes", async () => {
		vi.stubGlobal("Worker", vi.fn());
		vi.stubGlobal("createImageBitmap", vi.fn());

		const onFrame = vi.fn();
		const provider = createMediabunnyScrubFrameProvider({
			displayHeight: 720,
			displayWidth: 1280,
			onFrame,
			source: new Blob(["video"]),
		});
		const worker = scrubWorkerMock.instances[0]!;
		const reqId = provider.requestFrame(5_000_000, { priority: "final" });

		worker.dispatch("error", { message: "Worker crashed" });
		expect(worker.terminate).toHaveBeenCalledTimes(1);

		await waitForCondition(() => onFrame.mock.calls.length === 1);
		expect(onFrame.mock.calls[0]?.[0]).toMatchObject({
			actualTimestampUs: 5_000_000,
			requestId: reqId,
			timestampUs: 5_000_000,
		});
		provider.dispose();
	});

	it("forwards worker VideoFrame orientation metadata and closes stale VideoFrames", () => {
		const mockVideoFrame = {
			close: vi.fn(),
			codedHeight: 1080,
			codedWidth: 1920,
			displayHeight: 1080,
			displayWidth: 1920,
		};
		vi.stubGlobal("Worker", vi.fn());
		vi.stubGlobal("createImageBitmap", vi.fn());
		const workerOnFrame = vi.fn();
		const workerProvider = createMediabunnyScrubFrameProvider({
			displayHeight: 1920,
			displayWidth: 1080,
			onFrame: workerOnFrame,
			source: new Blob(["video"]),
		});
		const worker = scrubWorkerMock.instances[0]!;
		const initMsg = worker.postMessage.mock.calls[0]?.[0] as {
			sessionId: number;
		};
		const req1 = workerProvider.requestFrame(1_000_000);
		const req2 = workerProvider.requestFrame(2_000_000);

		const staleVideoFrame = { ...mockVideoFrame, close: vi.fn() };
		worker.dispatch("message", {
			data: {
				actualDurationUs: 33_333,
				actualTimestampUs: 1_000_000,
				flip: false,
				height: 960,
				requestId: req1,
				requestedAtMs: 0,
				rotation: 90,
				sessionId: initMsg.sessionId,
				timestampUs: 1_000_000,
				type: "frame",
				videoFrame: staleVideoFrame,
				width: 540,
			},
		});
		expect(staleVideoFrame.close).toHaveBeenCalledTimes(1);
		expect(workerOnFrame).not.toHaveBeenCalled();

		const freshVideoFrame = { ...mockVideoFrame, close: vi.fn() };
		worker.dispatch("message", {
			data: {
				actualDurationUs: 33_333,
				actualTimestampUs: 2_000_000,
				flip: true,
				height: 960,
				requestId: req2,
				requestedAtMs: 0,
				rotation: 90,
				sessionId: initMsg.sessionId,
				timestampUs: 2_000_000,
				type: "frame",
				videoFrame: freshVideoFrame,
				width: 540,
			},
		});
		expect(freshVideoFrame.close).not.toHaveBeenCalled();
		expect(workerOnFrame).toHaveBeenCalledWith(
			expect.objectContaining({
				actualDurationUs: 33_333,
				actualTimestampUs: 2_000_000,
				canvas: freshVideoFrame,
				flip: true,
				height: 960,
				owned: true,
				requestId: req2,
				rotation: 90,
				timestampUs: 2_000_000,
				width: 540,
			}),
		);
		workerProvider.dispose();
	});
});

describe("ScrubFrameCache", () => {
	it("reuses a single scratch OffscreenCanvas and closes evicted ImageBitmaps", () => {
		const bitmaps: Array<{ close: ReturnType<typeof vi.fn> }> = [];
		let constructedCanvases = 0;

		class TransferableOffscreenCanvas extends MockOffscreenCanvas {
			constructor(width: number, height: number) {
				super(width, height);
				constructedCanvases += 1;
			}

			transferToImageBitmap() {
				const bitmap = {
					close: vi.fn(),
					height: this.height,
					width: this.width,
				};
				bitmaps.push(bitmap);
				return bitmap as unknown as ImageBitmap;
			}
		}

		vi.stubGlobal("OffscreenCanvas", TransferableOffscreenCanvas);
		// Budget fits exactly 2 frames of 10x10 RGBA (400 bytes each = 800 bytes).
		const cache = createScrubFrameCache({ byteBudget: 800 });
		expect(cache.setDrawn(1, 10, 10, vi.fn())).toBe(true);
		expect(cache.setDrawn(2, 10, 10, vi.fn())).toBe(true);
		expect(cache.setDrawn(3, 10, 10, vi.fn())).toBe(true);

		expect(constructedCanvases).toBe(1);
		expect(bitmaps[0]?.close).toHaveBeenCalledTimes(1);
		expect(bitmaps[1]?.close).not.toHaveBeenCalled();
		expect(bitmaps[2]?.close).not.toHaveBeenCalled();

		cache.clear();
		expect(bitmaps[1]?.close).toHaveBeenCalledTimes(1);
		expect(bitmaps[2]?.close).toHaveBeenCalledTimes(1);
	});
});

function pauseFirstScrubOperation(stage: "packet" | "key packet" | "sample") {
	let entered = false;
	let resume: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const pause = async () => {
		if (!entered) {
			entered = true;
			await gate;
		}
	};
	if (stage === "packet") {
		mediabunnyMock.beforePacket = pause;
	} else if (stage === "key packet") {
		mediabunnyMock.beforeKeyPacket = pause;
	} else {
		mediabunnyMock.beforeSample = pause;
	}
	return { entered: () => entered, resume: () => resume() };
}

function createProvider(onFrame: (frame: ScrubFrame) => void) {
	return createMediabunnyScrubFrameProvider({
		displayHeight: 2160,
		displayWidth: 3840,
		onFrame,
		source: new Blob(["video"]),
	});
}

async function waitForCondition(condition: () => boolean) {
	await vi.waitFor(() => expect(condition()).toBe(true), {
		interval: 5,
		timeout: 1_000,
	});
}

async function flushMicrotasks() {
	for (let attempt = 0; attempt < 50; attempt += 1) {
		await Promise.resolve();
	}
}
