import type { MediaTimeUs } from "@/editor-core/model";
import {
	type ScrubFrame,
	type ScrubFrameProvider,
	createMediabunnyScrubFrameCore,
} from "./mediabunny-scrub-frame-core";
import {
	type ScrubFrameRotation,
	closeScrubUploadImage,
	isVideoFrame,
} from "./scrub-gpu-renderer";

export type ScrubWorkerInboundMessage =
	| {
			displayHeight?: number;
			displayWidth?: number;
			maxOutputDimensionPx?: number;
			sessionId: number;
			source: Blob;
			type: "init";
	  }
	| {
			sessionId: number;
			type: "warm";
	  }
	| {
			priority: "final" | "interactive";
			requestId: number;
			requestedAtMs: number;
			sessionId: number;
			timestampUs: MediaTimeUs;
			type: "request";
	  }
	| {
			maxOutputDimensionPx: number;
			sessionId: number;
			type: "resize";
	  }
	| {
			sessionId: number;
			type: "dispose";
	  };

export type ScrubWorkerOutboundMessage =
	| {
			actualDurationUs?: MediaTimeUs;
			actualTimestampUs: MediaTimeUs;
			bitmap?: ImageBitmap;
			flip?: boolean;
			height?: number;
			requestId: number;
			requestedAtMs: number;
			rotation?: ScrubFrameRotation;
			sessionId: number;
			timestampUs: MediaTimeUs;
			type: "frame";
			videoFrame?: VideoFrame;
			width?: number;
	  }
	| {
			reason: string;
			sessionId: number;
			type: "unavailable";
	  };

type ScrubWorkerScope = {
	addEventListener: (
		type: "message",
		listener: (event: MessageEvent<ScrubWorkerInboundMessage>) => void,
	) => void;
	postMessage: (
		message: ScrubWorkerOutboundMessage,
		transfer?: Transferable[],
	) => void;
};

type ActiveSession = {
	id: number;
	latestRequestId: number;
	provider: ScrubFrameProvider;
};

const workerScope = self as unknown as ScrubWorkerScope;
const sessions = new Map<number, ActiveSession>();

function disposeSession(sessionId: number) {
	const session = sessions.get(sessionId);
	if (!session) return;
	sessions.delete(sessionId);
	session.provider.dispose();
}

async function emitTransferredFrame(session: ActiveSession, frame: ScrubFrame) {
	if (
		sessions.get(session.id) !== session ||
		frame.requestId !== session.latestRequestId
	) {
		if (frame.owned) {
			closeScrubUploadImage(frame.canvas);
		}
		return;
	}

	if (isVideoFrame(frame.canvas)) {
		const videoFrame = frame.canvas;
		workerScope.postMessage(
			{
				...(frame.actualDurationUs !== undefined
					? { actualDurationUs: frame.actualDurationUs }
					: {}),
				actualTimestampUs: frame.actualTimestampUs,
				...(frame.flip !== undefined ? { flip: frame.flip } : {}),
				...(frame.height !== undefined ? { height: frame.height } : {}),
				requestId: frame.requestId,
				requestedAtMs: frame.requestedAtMs,
				...(frame.rotation !== undefined ? { rotation: frame.rotation } : {}),
				sessionId: session.id,
				timestampUs: frame.timestampUs,
				type: "frame",
				videoFrame,
				...(frame.width !== undefined ? { width: frame.width } : {}),
			},
			[videoFrame],
		);
		return;
	}

	let bitmap: ImageBitmap;
	try {
		bitmap = await createImageBitmap(frame.canvas);
	} catch {
		return;
	}
	if (
		sessions.get(session.id) !== session ||
		frame.requestId !== session.latestRequestId
	) {
		bitmap.close();
		return;
	}
	workerScope.postMessage(
		{
			...(frame.actualDurationUs !== undefined
				? { actualDurationUs: frame.actualDurationUs }
				: {}),
			actualTimestampUs: frame.actualTimestampUs,
			bitmap,
			requestId: frame.requestId,
			requestedAtMs: frame.requestedAtMs,
			sessionId: session.id,
			timestampUs: frame.timestampUs,
			type: "frame",
		},
		[bitmap],
	);
}

workerScope.addEventListener("message", (event) => {
	const message = event.data;
	if (!message) return;

	if (message.type === "init") {
		disposeSession(message.sessionId);
		const session: ActiveSession = {
			id: message.sessionId,
			latestRequestId: 0,
			provider: null as unknown as ScrubFrameProvider,
		};
		session.provider = createMediabunnyScrubFrameCore({
			displayHeight: message.displayHeight,
			displayWidth: message.displayWidth,
			maxOutputDimensionPx: message.maxOutputDimensionPx,
			onFrame: (frame) => {
				void emitTransferredFrame(session, frame);
			},
			onUnavailable: (reason) => {
				if (sessions.get(session.id) !== session) return;
				workerScope.postMessage({
					reason,
					sessionId: session.id,
					type: "unavailable",
				});
			},
			source: message.source,
		});
		sessions.set(session.id, session);
		return;
	}

	if (message.type === "warm") {
		sessions.get(message.sessionId)?.provider.warm();
		return;
	}

	if (message.type === "request") {
		const session = sessions.get(message.sessionId);
		if (!session) return;
		session.latestRequestId = Math.max(
			session.latestRequestId,
			message.requestId,
		);
		session.provider.requestFrame(message.timestampUs, {
			priority: message.priority,
			requestId: message.requestId,
			requestedAtMs: message.requestedAtMs,
		});
		return;
	}

	if (message.type === "resize") {
		sessions
			.get(message.sessionId)
			?.provider.setMaxOutputDimensionPx?.(message.maxOutputDimensionPx);
		return;
	}

	if (message.type === "dispose") {
		disposeSession(message.sessionId);
	}
});
