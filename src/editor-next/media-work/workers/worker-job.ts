import { errorMessage } from "@/lib/error-message";

export type WorkerJobMessage<Request> =
	| {
			jobId: number;
			request: Request;
			sourceId?: number;
			type: "generate";
	  }
	| {
			jobId: number;
			type: "cancel";
	  }
	| {
			sourceId: number;
			type: "release-source";
	  };

export type WorkerJobResponse<Result, Progress = never> =
	| { jobId: number; result: Result; type: "done" }
	| { jobId: number; progress: Progress; type: "progress" }
	| { jobId: number; message: string; type: "error" };

export type WorkerJobScope<Request, Result, Progress = never> = {
	addEventListener: (
		type: "message",
		listener: (event: MessageEvent<WorkerJobMessage<Request>>) => void,
	) => void;
	postMessage: (
		message: WorkerJobResponse<Result, Progress>,
		transfer?: Transferable[],
	) => void;
};

export type JobWorker = Pick<
	Worker,
	"addEventListener" | "removeEventListener" | "postMessage" | "terminate"
>;

export type WorkerPoolRunOptions<Request, Progress> = {
	onProgress?: (progress: Progress) => void;
	request: Request;
	signal?: AbortSignal;
	sourceKey?: object;
};

export type WorkerPool<Request, Result, Progress = never> = {
	dispose: () => void;
	releaseSource: (sourceKey: object) => void;
	run: (options: WorkerPoolRunOptions<Request, Progress>) => Promise<Result>;
};

const DEFAULT_MAX_WORKERS = 2;
const DEFAULT_IDLE_TERMINATE_MS = 45_000;

type ActiveJob<Result, Progress> = {
	cleanupSignal: () => void;
	onProgress?: (progress: Progress) => void;
	reject: (error: Error) => void;
	resolve: (result: Result) => void;
};

type WorkerSlot<Request, Result, Progress> = {
	handleError: (event: ErrorEvent) => void;
	handleMessage: (
		event: MessageEvent<WorkerJobResponse<Result, Progress>>,
	) => void;
	handleMessageError: () => void;
	idleTimer: ReturnType<typeof setTimeout> | null;
	jobs: Map<number, ActiveJob<Result, Progress>>;
	worker: JobWorker;
	_requestType?: Request;
};

export function createWorkerPool<Request, Result, Progress = never>({
	createAbortError,
	createWorker,
	failureMessage,
	idleTerminateMs = DEFAULT_IDLE_TERMINATE_MS,
	maxWorkers = DEFAULT_MAX_WORKERS,
}: {
	createAbortError: () => Error;
	createWorker: () => JobWorker;
	failureMessage: string;
	idleTerminateMs?: number;
	maxWorkers?: number;
}): WorkerPool<Request, Result, Progress> {
	const safeMaxWorkers = Math.max(1, Math.floor(maxWorkers));
	const slots = new Set<WorkerSlot<Request, Result, Progress>>();
	let sourceIds = new WeakMap<object, number>();
	const sourceSlots = new Map<number, WorkerSlot<Request, Result, Progress>>();
	let nextJobId = 1;
	let nextSourceId = 1;
	const sourceFinalizer =
		typeof FinalizationRegistry === "function"
			? new FinalizationRegistry<number>((sourceId) => {
					releaseSourceById(sourceId);
				})
			: null;

	function clearIdleTimer(slot: WorkerSlot<Request, Result, Progress>) {
		if (slot.idleTimer !== null) {
			clearTimeout(slot.idleTimer);
			slot.idleTimer = null;
		}
	}

	function scheduleIdleTermination(
		slot: WorkerSlot<Request, Result, Progress>,
	) {
		clearIdleTimer(slot);
		if (
			slot.jobs.size > 0 ||
			!slots.has(slot) ||
			!Number.isFinite(idleTerminateMs) ||
			idleTerminateMs <= 0
		) {
			return;
		}
		slot.idleTimer = setTimeout(() => {
			slot.idleTimer = null;
			if (slot.jobs.size === 0 && slots.has(slot)) {
				retireSlot(slot, null);
			}
		}, idleTerminateMs);
	}

	function retireSlot(
		slot: WorkerSlot<Request, Result, Progress>,
		failure: Error | null,
	) {
		if (!slots.has(slot)) return;
		slots.delete(slot);
		clearIdleTimer(slot);
		for (const [sourceId, assignedSlot] of sourceSlots) {
			if (assignedSlot === slot) {
				sourceSlots.delete(sourceId);
			}
		}
		slot.worker.removeEventListener("error", slot.handleError);
		slot.worker.removeEventListener("messageerror", slot.handleMessageError);
		slot.worker.removeEventListener("message", slot.handleMessage);
		const pending = Array.from(slot.jobs.values());
		slot.jobs.clear();
		slot.worker.terminate();
		if (failure) {
			for (const job of pending) {
				job.cleanupSignal();
				job.reject(failure);
			}
		} else {
			for (const job of pending) {
				job.cleanupSignal();
				job.reject(createAbortError());
			}
		}
	}

	function spawnSlot(): WorkerSlot<Request, Result, Progress> {
		const worker = createWorker();
		const slot: WorkerSlot<Request, Result, Progress> = {
			handleError: (event) => {
				retireSlot(slot, new Error(event.message || failureMessage));
			},
			handleMessage: (event) => {
				const message = event.data;
				if (!message || typeof message.jobId !== "number") return;
				const job = slot.jobs.get(message.jobId);
				if (!job) return;

				if (message.type === "progress") {
					try {
						job.onProgress?.(message.progress);
					} catch (error) {
						slot.jobs.delete(message.jobId);
						job.cleanupSignal();
						postCancel(slot, message.jobId);
						scheduleIdleTermination(slot);
						job.reject(
							error instanceof Error ? error : new Error(String(error)),
						);
					}
					return;
				}

				slot.jobs.delete(message.jobId);
				job.cleanupSignal();
				scheduleIdleTermination(slot);
				if (message.type === "done") {
					job.resolve(message.result);
				} else if (message.type === "error") {
					job.reject(new Error(message.message || failureMessage));
				}
			},
			handleMessageError: () => {
				retireSlot(slot, new Error(failureMessage));
			},
			idleTimer: null,
			jobs: new Map(),
			worker,
		};

		worker.addEventListener("error", slot.handleError);
		worker.addEventListener("messageerror", slot.handleMessageError);
		worker.addEventListener("message", slot.handleMessage);
		slots.add(slot);
		return slot;
	}

	function postCancel(
		slot: WorkerSlot<Request, Result, Progress>,
		jobId: number,
	) {
		if (!slots.has(slot)) return;
		try {
			slot.worker.postMessage({
				jobId,
				type: "cancel",
			} satisfies WorkerJobMessage<Request>);
		} catch {
			// Worker is shutting down or unreachable; retirement will handle it.
		}
	}

	function releaseSourceById(sourceId: number) {
		const slot = sourceSlots.get(sourceId);
		if (!slot) return;
		sourceSlots.delete(sourceId);
		if (!slots.has(slot)) return;
		try {
			slot.worker.postMessage({
				sourceId,
				type: "release-source",
			} satisfies WorkerJobMessage<Request>);
		} catch {
			// Ignore if worker is already closed.
		}
	}

	function getOrCreateSourceId(sourceKey: object): number {
		let sourceId = sourceIds.get(sourceKey);
		if (sourceId === undefined) {
			sourceId = nextSourceId;
			nextSourceId += 1;
			sourceIds.set(sourceKey, sourceId);
			sourceFinalizer?.register(sourceKey, sourceId, sourceKey);
		}
		return sourceId;
	}

	function selectSlot(sourceId: number | undefined): {
		created: boolean;
		slot: WorkerSlot<Request, Result, Progress>;
	} {
		if (sourceId !== undefined) {
			const preferred = sourceSlots.get(sourceId);
			if (preferred && slots.has(preferred)) {
				return { created: false, slot: preferred };
			}
		}

		for (const slot of slots) {
			if (slot.jobs.size === 0) {
				if (sourceId !== undefined) sourceSlots.set(sourceId, slot);
				return { created: false, slot };
			}
		}

		if (slots.size < safeMaxWorkers) {
			const slot = spawnSlot();
			if (sourceId !== undefined) sourceSlots.set(sourceId, slot);
			return { created: true, slot };
		}

		let leastLoaded: WorkerSlot<Request, Result, Progress> | null = null;
		for (const slot of slots) {
			if (!leastLoaded || slot.jobs.size < leastLoaded.jobs.size) {
				leastLoaded = slot;
			}
		}
		const chosen = leastLoaded ?? spawnSlot();
		if (sourceId !== undefined) sourceSlots.set(sourceId, chosen);
		return { created: false, slot: chosen };
	}

	return {
		dispose() {
			for (const slot of Array.from(slots)) {
				retireSlot(slot, null);
			}
			sourceSlots.clear();
			sourceIds = new WeakMap();
		},

		releaseSource(sourceKey) {
			const sourceId = sourceIds.get(sourceKey);
			if (sourceId === undefined) return;
			sourceIds.delete(sourceKey);
			sourceFinalizer?.unregister(sourceKey);
			releaseSourceById(sourceId);
		},

		run({ onProgress, request, signal, sourceKey }) {
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(createAbortError());
					return;
				}

				const sourceId =
					sourceKey !== undefined ? getOrCreateSourceId(sourceKey) : undefined;
				let selected: {
					created: boolean;
					slot: WorkerSlot<Request, Result, Progress>;
				};
				try {
					selected = selectSlot(sourceId);
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
					return;
				}

				const { created, slot } = selected;
				if (signal?.aborted) {
					if (created && slot.jobs.size === 0) {
						retireSlot(slot, null);
					}
					reject(createAbortError());
					return;
				}

				const jobId = nextJobId;
				nextJobId += 1;
				clearIdleTimer(slot);

				const handleAbort = () => {
					const active = slot.jobs.get(jobId);
					if (!active) return;
					slot.jobs.delete(jobId);
					active.cleanupSignal();
					postCancel(slot, jobId);
					scheduleIdleTermination(slot);
					active.reject(createAbortError());
				};
				const cleanupSignal = () => {
					signal?.removeEventListener("abort", handleAbort);
				};

				slot.jobs.set(jobId, {
					cleanupSignal,
					onProgress,
					reject,
					resolve,
				});
				signal?.addEventListener("abort", handleAbort, { once: true });

				try {
					slot.worker.postMessage({
						jobId,
						request,
						sourceId,
						type: "generate",
					} satisfies WorkerJobMessage<Request>);
				} catch (error) {
					slot.jobs.delete(jobId);
					cleanupSignal();
					if (created && slot.jobs.size === 0) {
						retireSlot(slot, null);
					} else {
						scheduleIdleTermination(slot);
					}
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
		},
	};
}

export function bindWorkerJobHandler<Request, Result, Progress = never>({
	getTransferables,
	isAbortError,
	onReleaseSource,
	run,
	scope,
}: {
	getTransferables?: (result: Result) => Transferable[] | undefined;
	isAbortError?: (error: unknown) => boolean;
	onReleaseSource?: (sourceId: number) => void;
	run: (context: {
		postProgress: (progress: Progress) => void;
		request: Request;
		signal: AbortSignal;
		sourceId?: number;
	}) => Promise<Result>;
	scope: WorkerJobScope<Request, Result, Progress>;
}) {
	const activeJobs = new Map<number, AbortController>();

	scope.addEventListener("message", (event) => {
		const message = event.data;
		if (!message) return;

		if (message.type === "cancel") {
			activeJobs.get(message.jobId)?.abort();
			return;
		}

		if (message.type === "release-source") {
			onReleaseSource?.(message.sourceId);
			return;
		}

		if (message.type !== "generate") return;

		const { jobId, request, sourceId } = message;
		const controller = new AbortController();
		activeJobs.set(jobId, controller);

		void run({
			postProgress: (progress) => {
				if (controller.signal.aborted) return;
				scope.postMessage({ jobId, progress, type: "progress" });
			},
			request,
			signal: controller.signal,
			sourceId,
		})
			.then(
				(result) => {
					if (controller.signal.aborted) return;
					const transfer = getTransferables?.(result);
					const doneMessage = {
						jobId,
						result,
						type: "done",
					} satisfies WorkerJobResponse<Result, Progress>;
					if (transfer?.length) {
						scope.postMessage(doneMessage, transfer);
					} else {
						scope.postMessage(doneMessage);
					}
				},
				(error: unknown) => {
					if (controller.signal.aborted || isAbortError?.(error)) return;
					scope.postMessage({
						jobId,
						message: errorMessage(error),
						type: "error",
					});
				},
			)
			.finally(() => {
				activeJobs.delete(jobId);
			});
	});
}
