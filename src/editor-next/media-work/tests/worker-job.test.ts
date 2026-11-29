import { afterEach, describe, expect, it, vi } from "vitest";

const mediabunnyMock = vi.hoisted(() => ({
	inputs: [] as Array<{
		dispose: ReturnType<typeof vi.fn>;
		handleUnhandledError?: (error: unknown) => void;
	}>,
}));

vi.mock("mediabunny", () => {
	class BlobSource {
		constructor(
			readonly blob: Blob,
			readonly options?: { handleUnhandledError?: (error: unknown) => void },
		) {}
	}
	class Input {
		dispose = vi.fn();
		handleUnhandledError?: (error: unknown) => void;

		constructor(options: { source: BlobSource }) {
			this.handleUnhandledError = options.source.options?.handleUnhandledError;
			mediabunnyMock.inputs.push(this);
		}
	}
	return { ALL_FORMATS: {}, BlobSource, Input };
});

import { createWorkerInputCache } from "../workers/worker-input-cache";
import {
	type WorkerJobMessage,
	type WorkerJobResponse,
	bindWorkerJobHandler,
	createWorkerPool,
} from "../workers/worker-job";

class MockWorker extends EventTarget {
	postMessage = vi.fn();
	terminate = vi.fn();

	reply(data: WorkerJobResponse<string, number>) {
		this.dispatchEvent(new MessageEvent("message", { data }));
	}
}

function lastPostedMessage(worker: MockWorker) {
	return worker.postMessage.mock.calls.at(-1)?.[0] as
		| WorkerJobMessage<string>
		| undefined;
}

afterEach(() => {
	mediabunnyMock.inputs = [];
	vi.useRealTimers();
});

describe("persistent worker pool", () => {
	it("reuses a warm worker across sequential jobs and routes same sourceKey to the same worker", async () => {
		const workers: MockWorker[] = [];
		const pool = createWorkerPool<string, string, number>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				const worker = new MockWorker();
				workers.push(worker);
				return worker;
			},
			failureMessage: "Worker failed",
			maxWorkers: 2,
		});

		const source = new Blob(["a"]);
		const progress = vi.fn();

		const first = pool.run({
			onProgress: progress,
			request: "job-1",
			sourceKey: source,
		});
		const firstMsg = lastPostedMessage(workers[0]!);
		expect(firstMsg).toMatchObject({
			request: "job-1",
			type: "generate",
		});
		const firstJobId = firstMsg?.type === "generate" ? firstMsg.jobId : -1;
		const firstSourceId =
			firstMsg?.type === "generate" ? firstMsg.sourceId : undefined;
		expect(firstSourceId).toBeTypeOf("number");

		workers[0]!.reply({ jobId: firstJobId, progress: 1, type: "progress" });
		workers[0]!.reply({ jobId: firstJobId, result: "r1", type: "done" });
		await expect(first).resolves.toBe("r1");
		expect(progress.mock.calls).toEqual([[1]]);
		expect(workers).toHaveLength(1);
		expect(workers[0]!.terminate).not.toHaveBeenCalled();

		const second = pool.run({
			request: "job-2",
			sourceKey: source,
		});
		const secondMsg = lastPostedMessage(workers[0]!);
		expect(secondMsg).toMatchObject({
			request: "job-2",
			sourceId: firstSourceId,
			type: "generate",
		});
		const secondJobId = secondMsg?.type === "generate" ? secondMsg.jobId : -1;
		workers[0]!.reply({ jobId: secondJobId, result: "r2", type: "done" });
		await expect(second).resolves.toBe("r2");
		expect(workers).toHaveLength(1);
		expect(workers[0]!.terminate).not.toHaveBeenCalled();

		pool.releaseSource(source);
		expect(lastPostedMessage(workers[0]!)).toEqual({
			sourceId: firstSourceId,
			type: "release-source",
		});

		pool.dispose();
		expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
	});

	it("spreads concurrent different sources across workers up to maxWorkers", async () => {
		const workers: MockWorker[] = [];
		const pool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				const worker = new MockWorker();
				workers.push(worker);
				return worker;
			},
			failureMessage: "Worker failed",
			maxWorkers: 2,
		});

		const sourceA = new Blob(["a"]);
		const sourceB = new Blob(["b"]);
		const jobA = pool.run({ request: "a", sourceKey: sourceA });
		const jobB = pool.run({ request: "b", sourceKey: sourceB });

		expect(workers).toHaveLength(2);
		const msgA = lastPostedMessage(workers[0]!);
		const msgB = lastPostedMessage(workers[1]!);
		workers[0]!.reply({
			jobId: msgA?.type === "generate" ? msgA.jobId : -1,
			result: "done-a",
			type: "done",
		});
		workers[1]!.reply({
			jobId: msgB?.type === "generate" ? msgB.jobId : -1,
			result: "done-b",
			type: "done",
		});

		await expect(jobA).resolves.toBe("done-a");
		await expect(jobB).resolves.toBe("done-b");
		pool.dispose();
	});

	it("does not spawn a worker for already-cancelled work", async () => {
		const createWorker = vi.fn(() => new MockWorker());
		const pool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker,
			failureMessage: "Worker failed",
		});
		const controller = new AbortController();
		controller.abort();

		await expect(
			pool.run({ request: "source", signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(createWorker).not.toHaveBeenCalled();
	});

	it("cancels an in-flight job via message without terminating the warm worker", async () => {
		const workers: MockWorker[] = [];
		const pool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				const worker = new MockWorker();
				workers.push(worker);
				return worker;
			},
			failureMessage: "Worker failed",
		});
		const controller = new AbortController();
		const job = pool.run({ request: "slow", signal: controller.signal });
		const msg = lastPostedMessage(workers[0]!);
		const jobId = msg?.type === "generate" ? msg.jobId : -1;

		controller.abort();
		await expect(job).rejects.toMatchObject({ name: "AbortError" });
		expect(lastPostedMessage(workers[0]!)).toEqual({
			jobId,
			type: "cancel",
		});
		expect(workers[0]!.terminate).not.toHaveBeenCalled();

		// Late response for cancelled job is ignored and worker handles next job.
		workers[0]!.reply({ jobId, result: "late", type: "done" });
		const nextJob = pool.run({ request: "next" });
		const nextMsg = lastPostedMessage(workers[0]!);
		workers[0]!.reply({
			jobId: nextMsg?.type === "generate" ? nextMsg.jobId : -1,
			result: "fresh",
			type: "done",
		});
		await expect(nextJob).resolves.toBe("fresh");
		expect(workers).toHaveLength(1);
		pool.dispose();
	});

	it("retires a crashed worker, rejects its jobs, and spawns a clean replacement", async () => {
		const workers: MockWorker[] = [];
		const pool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				const worker = new MockWorker();
				workers.push(worker);
				return worker;
			},
			failureMessage: "Worker failed",
		});

		const failing = pool.run({ request: "bad" });
		workers[0]!.dispatchEvent(new MessageEvent("messageerror"));
		await expect(failing).rejects.toThrow("Worker failed");
		expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);

		const recovered = pool.run({ request: "good" });
		expect(workers).toHaveLength(2);
		const nextMsg = lastPostedMessage(workers[1]!);
		workers[1]!.reply({
			jobId: nextMsg?.type === "generate" ? nextMsg.jobId : -1,
			result: "ok",
			type: "done",
		});
		await expect(recovered).resolves.toBe("ok");
		pool.dispose();
	});

	it("terminates idle workers after idleTerminateMs", async () => {
		vi.useFakeTimers();
		const workers: MockWorker[] = [];
		const pool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				const worker = new MockWorker();
				workers.push(worker);
				return worker;
			},
			failureMessage: "Worker failed",
			idleTerminateMs: 1_000,
		});

		const job = pool.run({ request: "work" });
		const msg = lastPostedMessage(workers[0]!);
		workers[0]!.reply({
			jobId: msg?.type === "generate" ? msg.jobId : -1,
			result: "done",
			type: "done",
		});
		await expect(job).resolves.toBe("done");
		expect(workers[0]!.terminate).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1_000);
		expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
	});

	it("cancels only the failing job when onProgress throws", async () => {
		const workers: MockWorker[] = [];
		const pool = createWorkerPool<string, string, number>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				const worker = new MockWorker();
				workers.push(worker);
				return worker;
			},
			failureMessage: "Worker failed",
		});

		const failure = new Error("Bad consumer");
		const job = pool.run({
			onProgress: () => {
				throw failure;
			},
			request: "work",
		});
		const msg = lastPostedMessage(workers[0]!);
		const jobId = msg?.type === "generate" ? msg.jobId : -1;
		workers[0]!.reply({ jobId, progress: 1, type: "progress" });
		await expect(job).rejects.toBe(failure);
		expect(lastPostedMessage(workers[0]!)).toEqual({ jobId, type: "cancel" });
		expect(workers[0]!.terminate).not.toHaveBeenCalled();
		pool.dispose();
	});

	it("catches cancellation during construction and postMessage failures cleanly", async () => {
		const created = new MockWorker();
		const controller = new AbortController();
		const abortPool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => {
				controller.abort();
				return created;
			},
			failureMessage: "Worker failed",
		});
		await expect(
			abortPool.run({ request: "x", signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(created.postMessage).not.toHaveBeenCalled();
		expect(created.terminate).toHaveBeenCalledTimes(1);

		const throwing = new MockWorker();
		const cloneErr = new DOMException("Uncloneable", "DataCloneError");
		throwing.postMessage.mockImplementation(() => {
			throw cloneErr;
		});
		const throwPool = createWorkerPool<string, string>({
			createAbortError: () => new DOMException("Cancelled", "AbortError"),
			createWorker: () => throwing,
			failureMessage: "Worker failed",
		});
		await expect(throwPool.run({ request: "x" })).rejects.toBe(cloneErr);
		expect(throwing.terminate).toHaveBeenCalledTimes(1);
	});
});

describe("bindWorkerJobHandler", () => {
	it("aborts in-flight jobs on cancel and routes release-source messages", async () => {
		const listeners: Array<
			(event: MessageEvent<WorkerJobMessage<string>>) => void
		> = [];
		const posted: Array<WorkerJobResponse<string, number>> = [];
		const released: number[] = [];
		const capturedSignals: AbortSignal[] = [];

		bindWorkerJobHandler<string, string, number>({
			onReleaseSource: (sourceId) => released.push(sourceId),
			run: ({ postProgress, signal }) => {
				capturedSignals.push(signal);
				postProgress(1);
				return new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () =>
						reject(new DOMException("Cancelled", "AbortError")),
					);
				});
			},
			scope: {
				addEventListener: (_type, listener) => listeners.push(listener),
				postMessage: (msg) => posted.push(msg),
			},
		});

		const send = (data: WorkerJobMessage<string>) => {
			for (const listener of listeners) {
				listener({ data } as MessageEvent<WorkerJobMessage<string>>);
			}
		};

		send({ jobId: 7, request: "a", sourceId: 3, type: "generate" });
		expect(posted).toEqual([{ jobId: 7, progress: 1, type: "progress" }]);
		send({ jobId: 7, type: "cancel" });
		expect(capturedSignals[0]?.aborted).toBe(true);
		send({ sourceId: 3, type: "release-source" });
		expect(released).toEqual([3]);
	});
});

describe("worker Mediabunny Input cache", () => {
	it("reuses one Input and prepared result across jobs for the same sourceId and disposes on release or idle", async () => {
		vi.useFakeTimers();
		const prepare = vi.fn(async () => ({ prepared: true }));
		const cache = createWorkerInputCache({
			idleDisposeMs: 5_000,
			maxEntries: 2,
			prepare,
		});
		const blob = new Blob(["video"]);

		const [a, b] = await Promise.all([
			cache.withInput({
				run: async ({ prepared }) => prepared.prepared,
				source: blob,
				sourceId: 1,
			}),
			cache.withInput({
				run: async ({ prepared }) => prepared.prepared,
				source: blob,
				sourceId: 1,
			}),
		]);

		expect(a).toBe(true);
		expect(b).toBe(true);
		expect(mediabunnyMock.inputs).toHaveLength(1);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(mediabunnyMock.inputs[0]!.dispose).not.toHaveBeenCalled();

		// Still cached for a subsequent job.
		await cache.withInput({
			run: async () => "second",
			source: blob,
			sourceId: 1,
		});
		expect(mediabunnyMock.inputs).toHaveLength(1);
		expect(prepare).toHaveBeenCalledTimes(1);

		// Explicit release disposes immediately when idle.
		cache.release(1);
		expect(mediabunnyMock.inputs[0]!.dispose).toHaveBeenCalledTimes(1);

		// Idle timeout disposes cached input automatically.
		await cache.withInput({
			run: async () => "third",
			source: blob,
			sourceId: 2,
		});
		expect(mediabunnyMock.inputs).toHaveLength(2);
		expect(mediabunnyMock.inputs[1]!.dispose).not.toHaveBeenCalled();
		vi.advanceTimersByTime(5_000);
		expect(mediabunnyMock.inputs[1]!.dispose).toHaveBeenCalledTimes(1);
	});

	it("evicts and disposes a cached Input when BlobSource reports an unhandled error", async () => {
		const cache = createWorkerInputCache({
			prepare: async () => "ok",
		});
		const blob = new Blob(["broken"]);

		const pending = cache.withInput({
			run: () => new Promise<string>(() => undefined),
			source: blob,
			sourceId: 9,
		});
		await Promise.resolve();
		mediabunnyMock.inputs[0]!.handleUnhandledError?.(
			new Error("NotReadableError"),
		);

		await expect(pending).rejects.toThrow("NotReadableError");
		expect(mediabunnyMock.inputs[0]!.dispose).toHaveBeenCalledTimes(1);
	});
});
