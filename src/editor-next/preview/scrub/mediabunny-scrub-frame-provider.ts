import type { MediaTimeUs } from "@/editor-core/model";
import { browserNowMs } from "@/lib/browser-animation-frame";
import {
	type ScrubFrame,
	type ScrubFrameProvider,
	type ScrubFrameProviderRequest,
	type ScrubFrameRequestOptions,
	createMediabunnyScrubFrameCore,
} from "./mediabunny-scrub-frame-core";
import type {
	ScrubWorkerInboundMessage,
	ScrubWorkerOutboundMessage,
} from "./mediabunny-scrub-frame-provider.worker";
import ScrubFrameProviderWorker from "./mediabunny-scrub-frame-provider.worker?worker";

export type {
	ScrubFrame,
	ScrubFrameProvider,
	ScrubFrameProviderRequest,
	ScrubFrameRequestOptions,
};

type ScrubWorkerLike = Pick<
	Worker,
	"addEventListener" | "removeEventListener" | "postMessage" | "terminate"
>;

type WorkerSessionHandlers = {
	onFrame: (
		message: Extract<ScrubWorkerOutboundMessage, { type: "frame" }>,
	) => void;
	onUnavailable: (reason: string) => void;
	onWorkerCrash: () => void;
};

type SharedScrubWorker = {
	handleError: () => void;
	handleMessage: (event: MessageEvent<ScrubWorkerOutboundMessage>) => void;
	idleTimer: ReturnType<typeof setTimeout> | null;
	sessions: Map<number, WorkerSessionHandlers>;
	worker: ScrubWorkerLike;
};

const SCRUB_WORKER_IDLE_TERMINATE_MS = 45_000;

let nextSessionId = 1;
let sharedWorker: SharedScrubWorker | null = null;

export function createMediabunnyScrubFrameProvider(
	options: ScrubFrameProviderRequest,
): ScrubFrameProvider {
	if (!canUseScrubWorker()) {
		return createMediabunnyScrubFrameCore(options);
	}

	const sessionId = nextSessionId;
	nextSessionId += 1;

	let disposed = false;
	let fallback: ScrubFrameProvider | null = null;
	let latestRequestId = 0;
	let currentMaxOutputDimensionPx = options.maxOutputDimensionPx;
	let lastPendingRequest: {
		priority: "final" | "interactive";
		requestId: number;
		requestedAtMs: number;
		timestampUs: MediaTimeUs;
	} | null = null;
	let warmed = false;
	let workerHost: SharedScrubWorker | null = null;

	function activateFallback() {
		if (disposed || fallback) return;
		detachFromWorker(false);
		fallback = createMediabunnyScrubFrameCore({
			...options,
			maxOutputDimensionPx: currentMaxOutputDimensionPx,
		});
		if (warmed) {
			fallback.warm();
		}
		if (lastPendingRequest) {
			fallback.requestFrame(lastPendingRequest.timestampUs, {
				priority: lastPendingRequest.priority,
				requestId: lastPendingRequest.requestId,
				requestedAtMs: lastPendingRequest.requestedAtMs,
			});
		}
	}

	function detachFromWorker(sendDispose: boolean) {
		const host = workerHost;
		if (!host) return;
		workerHost = null;
		host.sessions.delete(sessionId);
		if (sendDispose && sharedWorker === host) {
			try {
				host.worker.postMessage({
					sessionId,
					type: "dispose",
				} satisfies ScrubWorkerInboundMessage);
			} catch {
				retireSharedWorker(host);
				return;
			}
		}
		scheduleSharedWorkerIdleTermination(host);
	}

	function postToWorker(message: ScrubWorkerInboundMessage) {
		if (!workerHost || sharedWorker !== workerHost) {
			return false;
		}
		try {
			workerHost.worker.postMessage(message);
			return true;
		} catch {
			retireSharedWorker(workerHost);
			activateFallback();
			return false;
		}
	}

	try {
		const host = acquireSharedWorker();
		host.sessions.set(sessionId, {
			onFrame: (message) => {
				const transferred = message.videoFrame ?? message.bitmap;
				if (!transferred) {
					return;
				}
				if (disposed || message.requestId !== latestRequestId) {
					transferred.close();
					return;
				}
				lastPendingRequest = null;
				options.onFrame({
					...(message.actualDurationUs !== undefined
						? { actualDurationUs: message.actualDurationUs }
						: {}),
					actualTimestampUs: message.actualTimestampUs,
					canvas: transferred,
					...(message.flip !== undefined ? { flip: message.flip } : {}),
					...(message.height !== undefined ? { height: message.height } : {}),
					owned: true,
					requestId: message.requestId,
					requestedAtMs: message.requestedAtMs,
					...(message.rotation !== undefined
						? { rotation: message.rotation }
						: {}),
					timestampUs: message.timestampUs,
					...(message.width !== undefined ? { width: message.width } : {}),
				});
			},
			onUnavailable: (reason) => {
				if (disposed) return;
				lastPendingRequest = null;
				options.onUnavailable?.(reason);
			},
			onWorkerCrash: () => {
				activateFallback();
			},
		});
		workerHost = host;
		postToWorker({
			displayHeight: options.displayHeight,
			displayWidth: options.displayWidth,
			...(currentMaxOutputDimensionPx !== undefined
				? { maxOutputDimensionPx: currentMaxOutputDimensionPx }
				: {}),
			sessionId,
			source: options.source,
			type: "init",
		});
	} catch {
		activateFallback();
	}

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			lastPendingRequest = null;
			detachFromWorker(true);
			fallback?.dispose();
			fallback = null;
		},
		requestFrame(timestampUs, requestOptions) {
			if (disposed) {
				return latestRequestId;
			}
			latestRequestId =
				requestOptions?.requestId !== undefined
					? Math.max(latestRequestId + 1, requestOptions.requestId)
					: latestRequestId + 1;
			const priority = requestOptions?.priority ?? "final";
			const requestedAtMs = requestOptions?.requestedAtMs ?? browserNowMs();
			if (fallback) {
				return fallback.requestFrame(timestampUs, {
					priority,
					requestId: latestRequestId,
					requestedAtMs,
				});
			}
			warmed = true;
			lastPendingRequest = {
				priority,
				requestId: latestRequestId,
				requestedAtMs,
				timestampUs,
			};
			postToWorker({
				priority,
				requestId: latestRequestId,
				requestedAtMs,
				sessionId,
				timestampUs,
				type: "request",
			});
			return latestRequestId;
		},
		setMaxOutputDimensionPx(maxOutputDimensionPx) {
			if (disposed) return;
			currentMaxOutputDimensionPx = maxOutputDimensionPx;
			if (fallback) {
				fallback.setMaxOutputDimensionPx?.(maxOutputDimensionPx);
				return;
			}
			postToWorker({
				maxOutputDimensionPx,
				sessionId,
				type: "resize",
			});
		},
		warm() {
			if (disposed) return;
			warmed = true;
			if (fallback) {
				fallback.warm();
				return;
			}
			postToWorker({
				sessionId,
				type: "warm",
			});
		},
	};
}

export function disposeScrubWorker() {
	if (sharedWorker) {
		retireSharedWorker(sharedWorker, false);
	}
}

function acquireSharedWorker(): SharedScrubWorker {
	if (sharedWorker) {
		clearSharedWorkerIdleTimer(sharedWorker);
		return sharedWorker;
	}

	const worker = new ScrubFrameProviderWorker();
	const host: SharedScrubWorker = {
		handleError: () => {
			retireSharedWorker(host, true);
		},
		handleMessage: (event) => {
			const message = event.data;
			if (!message) return;
			const session = host.sessions.get(message.sessionId);
			if (!session) {
				if (message.type === "frame") {
					message.videoFrame?.close();
					message.bitmap?.close();
				}
				return;
			}
			if (message.type === "frame") {
				session.onFrame(message);
			} else if (message.type === "unavailable") {
				session.onUnavailable(message.reason);
			}
		},
		idleTimer: null,
		sessions: new Map(),
		worker,
	};

	worker.addEventListener("error", host.handleError);
	worker.addEventListener("messageerror", host.handleError);
	worker.addEventListener("message", host.handleMessage);
	sharedWorker = host;
	return host;
}

function clearSharedWorkerIdleTimer(host: SharedScrubWorker) {
	if (host.idleTimer !== null) {
		clearTimeout(host.idleTimer);
		host.idleTimer = null;
	}
}

function scheduleSharedWorkerIdleTermination(host: SharedScrubWorker) {
	clearSharedWorkerIdleTimer(host);
	if (sharedWorker !== host || host.sessions.size > 0) {
		return;
	}
	host.idleTimer = setTimeout(() => {
		host.idleTimer = null;
		if (sharedWorker === host && host.sessions.size === 0) {
			retireSharedWorker(host, false);
		}
	}, SCRUB_WORKER_IDLE_TERMINATE_MS);
}

function retireSharedWorker(host: SharedScrubWorker, notifyCrash = true) {
	clearSharedWorkerIdleTimer(host);
	if (sharedWorker === host) {
		sharedWorker = null;
	}
	host.worker.removeEventListener("error", host.handleError);
	host.worker.removeEventListener("messageerror", host.handleError);
	host.worker.removeEventListener("message", host.handleMessage);
	const affected = Array.from(host.sessions.values());
	host.sessions.clear();
	host.worker.terminate();
	if (notifyCrash) {
		for (const session of affected) {
			session.onWorkerCrash();
		}
	}
}

function canUseScrubWorker() {
	return (
		typeof Worker !== "undefined" &&
		typeof OffscreenCanvas !== "undefined" &&
		typeof createImageBitmap === "function"
	);
}
