import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workerMockState = vi.hoisted(() => ({
	instances: [] as Array<{
		emitError: (message: string) => void;
		emitMessage: (data: unknown) => void;
		onerror: ((event: { message: string }) => void) | null;
		onmessage: ((event: { data: unknown }) => void) | null;
		postMessage: ReturnType<typeof vi.fn>;
		terminate: ReturnType<typeof vi.fn>;
	}>,
}));

vi.mock("../mse/mse-fragment.worker.js?worker", () => {
	class MockMseFragmentWorker {
		onmessage: ((event: { data: unknown }) => void) | null = null;
		onerror: ((event: { message: string }) => void) | null = null;
		postMessage = vi.fn();
		terminate = vi.fn();

		constructor() {
			workerMockState.instances.push(this);
		}

		emitMessage(data: unknown) {
			this.onmessage?.({ data });
		}

		emitError(message: string) {
			this.onerror?.({ message });
		}
	}

	return {
		default: MockMseFragmentWorker,
	};
});

import { createMsePreview } from "../mse/create-mse-preview";

class FakeSourceBuffer extends EventTarget {
	readonly appends: Uint8Array[] = [];
	readonly removes: Array<[number, number]> = [];
	abort = vi.fn();
	buffered: TimeRanges = createTimeRanges([]);

	appendBuffer = vi.fn((chunk: BufferSource) => {
		const view =
			chunk instanceof ArrayBuffer
				? new Uint8Array(chunk)
				: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		this.appends.push(new Uint8Array(view));
		if (this.appends.length >= 2) {
			this.buffered = createTimeRanges([[0, 5]]);
		}
		queueMicrotask(() => {
			this.dispatchEvent(new Event("updateend"));
		});
	});

	remove = vi.fn((start: number, end: number) => {
		this.removes.push([start, end]);
		this.buffered = createTimeRanges([]);
		queueMicrotask(() => {
			this.dispatchEvent(new Event("updateend"));
		});
	});
}

class FakeMediaSource extends EventTarget {
	static instances: FakeMediaSource[] = [];
	static addSourceBufferBehavior:
		| ((mime: string) => FakeSourceBuffer)
		| undefined;

	readyState: "closed" | "ended" | "open" = "closed";
	duration = Number.NaN;
	readonly addedMimes: string[] = [];
	readonly sourceBuffers: FakeSourceBuffer[] = [];
	endOfStream = vi.fn(() => {
		this.readyState = "ended";
	});

	constructor() {
		super();
		FakeMediaSource.instances.push(this);
	}

	open() {
		this.readyState = "open";
		this.dispatchEvent(new Event("sourceopen"));
	}

	addSourceBuffer(mime: string) {
		this.addedMimes.push(mime);
		if (FakeMediaSource.addSourceBufferBehavior) {
			const sb = FakeMediaSource.addSourceBufferBehavior(mime);
			this.sourceBuffers.push(sb);
			return sb as unknown as SourceBuffer;
		}
		const sb = new FakeSourceBuffer();
		this.sourceBuffers.push(sb);
		return sb as unknown as SourceBuffer;
	}
}

const createObjectURL = vi.fn(() => "blob:mse-test-url");
const revokeObjectURL = vi.fn();

beforeEach(() => {
	workerMockState.instances = [];
	FakeMediaSource.instances = [];
	FakeMediaSource.addSourceBufferBehavior = undefined;
	createObjectURL.mockClear();
	revokeObjectURL.mockClear();
	vi.stubGlobal("MediaSource", FakeMediaSource);
	vi.stubGlobal("URL", {
		createObjectURL,
		revokeObjectURL,
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("createMsePreview", () => {
	it.each([
		{
			expectedMimes: [
				'video/mp4; codecs="avc1.640028"',
				'audio/mp4; codecs="mp4a.40.2"',
			],
			includeAudio: true,
		},
		{
			expectedMimes: ['video/mp4; codecs="avc1.640028"'],
			includeAudio: false,
		},
	])(
		"appends init + media fragments and gates audio SourceBuffer on includeAudio=$includeAudio",
		async ({ expectedMimes, includeAudio }) => {
			const mse = createMsePreview({
				file: new Blob(["mp4"]),
				includeAudio,
			});
			expect(mse.url).toBe("blob:mse-test-url");
			const mediaSource = FakeMediaSource.instances[0]!;
			const worker = workerMockState.instances[0]!;
			const video = createFakeVideoElement();
			const onReady = vi.fn();

			const playPromise = mse.play(video, onReady);
			expect(worker.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ includeAudio, type: "open" }),
			);

			mediaSource.open();
			worker.emitMessage({
				result: {
					audioMime: 'audio/mp4; codecs="mp4a.40.2"',
					duration: 6,
					fragments: [
						{ bytes: 1_000, start: 0 },
						{ bytes: 1_000, start: 4 },
					],
					videoMime: 'video/mp4; codecs="avc1.640028"',
				},
			});

			await waitForCondition(() => worker.postMessage.mock.calls.length === 2);
			expect(mediaSource.addedMimes).toEqual(expectedMimes);
			expect(worker.postMessage).toHaveBeenLastCalledWith({
				index: 0,
				type: "fragment",
			});

			worker.emitMessage({
				result: {
					audio: includeAudio ? createFragmentPart(0) : null,
					video: createFragmentPart(0),
				},
			});

			await waitForCondition(() => onReady.mock.calls.length === 1);
			// Init segment + media payload were appended to each active SourceBuffer.
			for (const sb of mediaSource.sourceBuffers) {
				expect(sb.appends).toHaveLength(2);
			}

			mse.close();
			await playPromise;
			expect(worker.terminate).toHaveBeenCalledTimes(1);
			expect(revokeObjectURL).toHaveBeenCalledWith("blob:mse-test-url");
		},
	);

	it("rejects play when addSourceBuffer rejects an unsupported codec or the worker fails", async () => {
		FakeMediaSource.addSourceBufferBehavior = () => {
			throw new DOMException("Codec not supported", "NotSupportedError");
		};
		const unsupported = createMsePreview({ file: new Blob(["mp4"]) });
		const playUnsupported = unsupported.play(createFakeVideoElement());
		FakeMediaSource.instances[0]!.open();
		workerMockState.instances[0]!.emitMessage({
			result: {
				audioMime: null,
				duration: 4,
				fragments: [{ bytes: 500, start: 0 }],
				videoMime: 'video/mp4; codecs="hev1.1.6.L93.B0"',
			},
		});
		await expect(playUnsupported).rejects.toThrow("Codec not supported");
		unsupported.close();

		// Worker error event rejects pending open request.
		FakeMediaSource.addSourceBufferBehavior = undefined;
		const workerBroken = createMsePreview({ file: new Blob(["mp4"]) });
		const playBroken = workerBroken.play(createFakeVideoElement());
		workerMockState.instances[1]!.emitError("Demuxer crashed");
		await expect(playBroken).rejects.toThrow("Demuxer crashed");
		workerBroken.close();
	});

	it("aborts pending startup cleanly on close and makes close idempotent", async () => {
		const mse = createMsePreview({ file: new Blob(["mp4"]) });
		const worker = workerMockState.instances[0]!;
		const playPromise = mse.play(createFakeVideoElement());

		mse.close();
		mse.close();

		await expect(playPromise).rejects.toThrow("Preview closed.");
		expect(worker.terminate).toHaveBeenCalledTimes(1);
		expect(revokeObjectURL).toHaveBeenCalledTimes(1);
	});

	it("resolves waitForFragment when the target fragment appends, at media end, on ownership loss, or on close", async () => {
		const mse = createMsePreview({
			file: new Blob(["mp4"]),
			includeAudio: false,
		});
		const mediaSource = FakeMediaSource.instances[0]!;
		const worker = workerMockState.instances[0]!;
		const video = createFakeVideoElement();

		const playPromise = mse.play(video);
		mediaSource.open();
		worker.emitMessage({
			result: {
				audioMime: null,
				duration: 10,
				fragments: [
					{ bytes: 1_000, start: 0 },
					{ bytes: 1_000, start: 5 },
				],
				videoMime: 'video/mp4; codecs="avc1.640028"',
			},
		});

		await waitForCondition(() => worker.postMessage.mock.calls.length === 2);

		// Waiting for fragment 0 stays pending until fragment 0 is appended.
		let frag0Ready = false;
		const waitFrag0 = mse
			.waitForFragment(2, () => true)
			.then(() => {
				frag0Ready = true;
			});
		await flushMicrotasks();
		expect(frag0Ready).toBe(false);

		worker.emitMessage({
			result: {
				audio: null,
				video: createFragmentPart(0),
			},
		});
		await waitFrag0;
		expect(frag0Ready).toBe(true);

		// Target >= duration resolves immediately even before later fragments append.
		await expect(mse.waitForFragment(10, () => true)).resolves.toBeUndefined();

		// Target already appended resolves immediately.
		await expect(mse.waitForFragment(1, () => true)).resolves.toBeUndefined();

		// Unappended fragment wakes and exits when ownsPlayback flips to false.
		vi.useFakeTimers();
		let owns = true;
		let waitOwnedSettled = false;
		const waitOwned = mse
			.waitForFragment(7, () => owns)
			.then(() => {
				waitOwnedSettled = true;
			});
		owns = false;
		await vi.advanceTimersByTimeAsync(60);
		await waitOwned;
		expect(waitOwnedSettled).toBe(true);
		vi.useRealTimers();

		// Unappended fragment wakes immediately when close() is called.
		const waitClosed = mse.waitForFragment(7, () => true);
		mse.close();
		await waitClosed;
		await playPromise;
	});

	it("evaluates canResyncTo against seeking, readyState, and buffered ranges", async () => {
		const mse = createMsePreview({
			file: new Blob(["mp4"]),
			includeAudio: false,
		});
		// Before play attaches a player, canResyncTo is false.
		expect(mse.canResyncTo(1)).toBe(false);

		const video = createFakeVideoElement();
		const playPromise = mse.play(video);

		video.buffered = createTimeRanges([[0, 5]]);
		video.readyState = video.HAVE_FUTURE_DATA;
		video.seeking = false;
		expect(mse.canResyncTo(2)).toBe(true);
		// Too close to range end (< 0.25s resync margin) is not resyncable.
		expect(mse.canResyncTo(4.9)).toBe(false);

		video.seeking = true;
		expect(mse.canResyncTo(2)).toBe(false);

		video.seeking = false;
		video.readyState = video.HAVE_CURRENT_DATA;
		expect(mse.canResyncTo(2)).toBe(false);

		mse.close();
		await expect(playPromise).rejects.toThrow("Preview closed.");
	});
});

function createFragmentPart(startTime: number) {
	const buffer = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
	return {
		buffer,
		initBytes: 4,
		mediaEnd: 8,
		startTime,
	};
}

function createTimeRanges(ranges: Array<[number, number]>): TimeRanges {
	return {
		end: (index: number) => ranges[index]![1],
		length: ranges.length,
		start: (index: number) => ranges[index]![0],
	};
}

function createFakeVideoElement() {
	const target = new EventTarget();
	return Object.assign(target, {
		HAVE_CURRENT_DATA: 2,
		HAVE_FUTURE_DATA: 3,
		buffered: createTimeRanges([]),
		currentTime: 0,
		error: null as MediaError | null,
		paused: true,
		playbackRate: 1,
		readyState: 0,
		seeking: false,
	}) as unknown as HTMLVideoElement & {
		buffered: TimeRanges;
		readyState: number;
		seeking: boolean;
	};
}

async function flushMicrotasks() {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

async function waitForCondition(condition: () => boolean) {
	await vi.waitFor(() => expect(condition()).toBe(true), {
		interval: 5,
		timeout: 1_000,
	});
}
