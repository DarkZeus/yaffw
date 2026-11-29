import {
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { MediaTimeUs, ReadyMediaAsset } from "@/editor-core/model";
import type { ActiveMediaAssetCleanupScope } from "../../media-work/scopes/active-media-asset-cleanup-scope";
import {
	type ScrubFrameProvider,
	type ScrubFrameRequestOptions,
	createMediabunnyScrubFrameProvider,
} from "./mediabunny-scrub-frame-provider";
import {
	type ScrubFrameImage,
	closeScrubFrameImage,
	isImageBitmap,
} from "./scrub-canvas";

const MAX_SCRUB_FRAME_ALIASES = 256;
const MAIN_FRAME_CACHE_BUDGET_BYTES = 64 * 1024 * 1024;
const MIN_SCRUB_OUTPUT_DIMENSION_PX = 640;
const MAX_SCRUB_OUTPUT_DIMENSION_PX = 1280;
const SCRUB_OUTPUT_DIMENSION_BUCKET_PX = 64;
const MAX_SCRUB_DPR = 1.5;

type CachedMainFrame = {
	byteSize: number;
	durationUs: MediaTimeUs;
	image: ScrubFrameImage;
	owned: boolean;
};

type MainScrubFrameMatch = {
	actualTimestampUs: MediaTimeUs;
	image: ScrubFrameImage;
};

type ScrubTarget = {
	awaitingNativeSeek: boolean;
	requestId: number;
	timestampUs: MediaTimeUs;
};

type ScrubSession = {
	frameCache: MainScrubFrameCache;
	lastDrawnActualTimestampUs: MediaTimeUs | null;
	localTargetSeq: number;
	maxOutputDimensionPx: number | undefined;
	provider: ScrubFrameProvider;
	target: ScrubTarget | null;
	visible: boolean;
};

export type ScrubPreviewTransport = {
	capturePlaybackHandoff: () => (() => void) | undefined;
	hasTarget: () => boolean;
	onNativeSeekRequested: (timestampUs: MediaTimeUs) => void;
};

type ScrubPreview = ScrubPreviewTransport & {
	canvasRef: RefObject<HTMLCanvasElement | null>;
	handleNativeSeeked: (video: HTMLVideoElement) => void;
	requestFrame: (
		timestampUs: MediaTimeUs,
		options: ScrubFrameRequestOptions,
	) => void;
	visible: boolean;
};

export function useScrubPreview({
	activeMediaAssetCleanupScope,
	asset,
	source,
}: {
	activeMediaAssetCleanupScope?: ActiveMediaAssetCleanupScope;
	asset: ReadyMediaAsset;
	source: Blob;
}): ScrubPreview {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const sessionRef = useRef<ScrubSession | null>(null);
	const [visible, setVisible] = useState(false);
	const primaryVideoTrack = asset.tracks.video[0];

	useEffect(() => {
		const frameCache = createMainScrubFrameCache();
		setVisible(false);
		const initialMaxOutputDimensionPx = measureMaxOutputDimensionPx(
			canvasRef.current,
		);

		const provider = createMediabunnyScrubFrameProvider({
			displayHeight: primaryVideoTrack?.height,
			displayWidth: primaryVideoTrack?.width,
			...(initialMaxOutputDimensionPx !== undefined
				? { maxOutputDimensionPx: initialMaxOutputDimensionPx }
				: {}),
			onFrame(frame) {
				const session = sessionRef.current;
				const target = session?.target;
				if (
					session?.provider !== provider ||
					!target ||
					target.requestId !== frame.requestId ||
					target.timestampUs !== frame.timestampUs
				) {
					if (frame.owned) {
						closeScrubFrameImage(frame.canvas);
					}
					return;
				}

				const drawn = drawScrubFrame(canvasRef.current, frame.canvas);
				const retained = frameCache.set(
					target.timestampUs,
					frame.actualTimestampUs,
					frame.actualDurationUs ?? 0,
					frame.canvas,
					Boolean(frame.owned),
				);
				if (!retained && frame.owned) {
					closeScrubFrameImage(frame.canvas);
				}
				if (drawn) {
					session.lastDrawnActualTimestampUs = frame.actualTimestampUs;
					if (!session.visible) {
						session.visible = true;
						setVisible(true);
					}
				}
			},
			onUnavailable() {
				const session = sessionRef.current;
				if (session?.provider === provider) {
					session.lastDrawnActualTimestampUs = null;
					session.visible = false;
					setVisible(false);
				}
			},
			source,
		});
		const session: ScrubSession = {
			frameCache,
			lastDrawnActualTimestampUs: null,
			localTargetSeq: 0,
			maxOutputDimensionPx: initialMaxOutputDimensionPx,
			provider,
			target: null,
			visible: false,
		};
		sessionRef.current = session;
		provider.warm();

		let resizeObserver: ResizeObserver | null = null;
		const resizeHost = canvasRef.current?.parentElement ?? null;
		if (resizeHost && typeof ResizeObserver !== "undefined") {
			resizeObserver = new ResizeObserver(() => {
				if (sessionRef.current !== session) return;
				const nextMaxOutputDimensionPx = measureMaxOutputDimensionPx(
					canvasRef.current,
				);
				if (
					nextMaxOutputDimensionPx === undefined ||
					nextMaxOutputDimensionPx === session.maxOutputDimensionPx
				) {
					return;
				}
				session.maxOutputDimensionPx = nextMaxOutputDimensionPx;
				session.frameCache.clear();
				provider.setMaxOutputDimensionPx?.(nextMaxOutputDimensionPx);
			});
			resizeObserver.observe(resizeHost);
		}

		const dispose = () => {
			resizeObserver?.disconnect();
			resizeObserver = null;
			if (sessionRef.current === session) sessionRef.current = null;
			session.lastDrawnActualTimestampUs = null;
			session.visible = false;
			provider.dispose();
			frameCache.clear();
		};
		const registration = activeMediaAssetCleanupScope?.registerCleanup(dispose);

		return () => {
			if (registration) {
				registration.dispose();
			} else {
				dispose();
			}
		};
	}, [
		activeMediaAssetCleanupScope,
		primaryVideoTrack?.height,
		primaryVideoTrack?.width,
		source,
	]);

	const retireTarget = useCallback((target: ScrubTarget) => {
		const session = sessionRef.current;
		if (session?.target !== target) return;
		session.target = null;
		session.lastDrawnActualTimestampUs = null;
		session.visible = false;
		setVisible(false);
	}, []);

	const requestFrame = useCallback(
		(timestampUs: MediaTimeUs, options: ScrubFrameRequestOptions) => {
			const session = sessionRef.current;
			if (!session) return;

			const cached = session.frameCache.get(timestampUs);
			if (cached) {
				session.localTargetSeq -= 1;
				session.target = {
					awaitingNativeSeek: false,
					requestId: session.localTargetSeq,
					timestampUs,
				};
				if (
					session.visible &&
					session.lastDrawnActualTimestampUs === cached.actualTimestampUs
				) {
					return;
				}
				if (drawScrubFrame(canvasRef.current, cached.image)) {
					session.lastDrawnActualTimestampUs = cached.actualTimestampUs;
					if (!session.visible) {
						session.visible = true;
						setVisible(true);
					}
				}
				return;
			}

			const requestId = session.provider.requestFrame(timestampUs, options);
			session.target = { awaitingNativeSeek: false, requestId, timestampUs };
		},
		[],
	);

	const hasTarget = useCallback(() => Boolean(sessionRef.current?.target), []);
	const onNativeSeekRequested = useCallback((timestampUs: MediaTimeUs) => {
		const target = sessionRef.current?.target;
		if (target?.timestampUs === timestampUs) target.awaitingNativeSeek = true;
	}, []);
	const handleNativeSeeked = useCallback(
		(video: HTMLVideoElement) => {
			const target = sessionRef.current?.target;
			if (
				target?.awaitingNativeSeek &&
				!video.seeking &&
				video.readyState >= video.HAVE_CURRENT_DATA &&
				Math.round(video.currentTime * 1_000_000) === target.timestampUs
			) {
				retireTarget(target);
			}
		},
		[retireTarget],
	);
	const capturePlaybackHandoff = useCallback(() => {
		const target = sessionRef.current?.target;
		return target ? () => retireTarget(target) : undefined;
	}, [retireTarget]);

	return {
		canvasRef,
		capturePlaybackHandoff,
		handleNativeSeeked,
		hasTarget,
		onNativeSeekRequested,
		requestFrame,
		visible,
	};
}

type MainScrubFrameCache = {
	clear: () => void;
	get: (requestTimestampUs: MediaTimeUs) => MainScrubFrameMatch | null;
	set: (
		requestTimestampUs: MediaTimeUs,
		actualTimestampUs: MediaTimeUs,
		durationUs: MediaTimeUs,
		image: ScrubFrameImage,
		owned: boolean,
	) => boolean;
};

function createMainScrubFrameCache(
	byteBudget = MAIN_FRAME_CACHE_BUDGET_BYTES,
): MainScrubFrameCache {
	const frames = new Map<MediaTimeUs, CachedMainFrame>();
	const aliases = new Map<MediaTimeUs, MediaTimeUs>();
	let retainedBytes = 0;

	function releaseEntry(entry: CachedMainFrame) {
		if (entry.owned) {
			closeScrubFrameImage(entry.image);
		}
	}

	function deleteFrame(actualTimestampUs: MediaTimeUs) {
		const existing = frames.get(actualTimestampUs);
		if (!existing) return;
		frames.delete(actualTimestampUs);
		retainedBytes -= existing.byteSize;
		releaseEntry(existing);
	}

	function touchFrame(
		actualTimestampUs: MediaTimeUs,
		entry: CachedMainFrame,
	): MainScrubFrameMatch | null {
		if (
			sourceDimension(entry.image, "width") <= 0 ||
			sourceDimension(entry.image, "height") <= 0
		) {
			deleteFrame(actualTimestampUs);
			return null;
		}
		frames.delete(actualTimestampUs);
		frames.set(actualTimestampUs, entry);
		return { actualTimestampUs, image: entry.image };
	}

	return {
		clear() {
			for (const entry of frames.values()) {
				releaseEntry(entry);
			}
			frames.clear();
			aliases.clear();
			retainedBytes = 0;
		},
		get(requestTimestampUs) {
			const aliasedTimestampUs = aliases.get(requestTimestampUs);
			if (aliasedTimestampUs !== undefined) {
				const aliasedEntry = frames.get(aliasedTimestampUs);
				if (aliasedEntry) {
					const match = touchFrame(aliasedTimestampUs, aliasedEntry);
					if (match) {
						aliases.delete(requestTimestampUs);
						aliases.set(requestTimestampUs, aliasedTimestampUs);
						return match;
					}
				}
				aliases.delete(requestTimestampUs);
			}

			const exactEntry = frames.get(requestTimestampUs);
			if (exactEntry) {
				return touchFrame(requestTimestampUs, exactEntry);
			}

			let matchedTimestampUs: MediaTimeUs | null = null;
			let matchedEntry: CachedMainFrame | null = null;
			for (const [entryTimestampUs, entry] of frames) {
				if (
					entry.durationUs > 0 &&
					entryTimestampUs <= requestTimestampUs &&
					requestTimestampUs < entryTimestampUs + entry.durationUs &&
					(matchedTimestampUs === null || entryTimestampUs > matchedTimestampUs)
				) {
					matchedTimestampUs = entryTimestampUs;
					matchedEntry = entry;
				}
			}
			if (matchedTimestampUs === null || !matchedEntry) {
				return null;
			}
			return touchFrame(matchedTimestampUs, matchedEntry);
		},
		set(requestTimestampUs, actualTimestampUs, durationUs, image, owned) {
			const width = sourceDimension(image, "width");
			const height = sourceDimension(image, "height");
			const byteSize = width * height * 4;
			if (width <= 0 || height <= 0 || byteSize > byteBudget) {
				return false;
			}

			const safeDurationUs =
				typeof durationUs === "number" &&
				Number.isFinite(durationUs) &&
				durationUs > 0
					? Math.round(durationUs)
					: 0;

			const existing = frames.get(actualTimestampUs);
			if (existing) {
				if (existing.image === image) {
					if (safeDurationUs > 0 && existing.durationUs === 0) {
						existing.durationUs = safeDurationUs;
					}
					frames.delete(actualTimestampUs);
					frames.set(actualTimestampUs, existing);
				} else {
					deleteFrame(actualTimestampUs);
					frames.set(actualTimestampUs, {
						byteSize,
						durationUs: safeDurationUs,
						image,
						owned,
					});
					retainedBytes += byteSize;
				}
			} else {
				frames.set(actualTimestampUs, {
					byteSize,
					durationUs: safeDurationUs,
					image,
					owned,
				});
				retainedBytes += byteSize;
			}

			aliases.delete(requestTimestampUs);
			aliases.set(requestTimestampUs, actualTimestampUs);
			while (aliases.size > MAX_SCRUB_FRAME_ALIASES) {
				const oldestAlias = aliases.keys().next().value;
				if (oldestAlias === undefined) break;
				aliases.delete(oldestAlias);
			}

			while (retainedBytes > byteBudget) {
				const oldestKey = frames.keys().next().value;
				if (oldestKey === undefined) break;
				deleteFrame(oldestKey);
			}

			return true;
		},
	};
}

function measureMaxOutputDimensionPx(
	canvas: HTMLCanvasElement | null,
): number | undefined {
	const element = canvas?.parentElement ?? canvas;
	if (!element || typeof element.getBoundingClientRect !== "function") {
		return undefined;
	}
	const rect = element.getBoundingClientRect();
	const longestCssPx = Math.max(rect.width, rect.height);
	if (!Number.isFinite(longestCssPx) || longestCssPx <= 0) {
		return undefined;
	}
	const dpr =
		typeof window !== "undefined" &&
		typeof window.devicePixelRatio === "number" &&
		Number.isFinite(window.devicePixelRatio) &&
		window.devicePixelRatio > 0
			? Math.min(window.devicePixelRatio, MAX_SCRUB_DPR)
			: 1;
	const bucketed =
		Math.ceil((longestCssPx * dpr) / SCRUB_OUTPUT_DIMENSION_BUCKET_PX) *
		SCRUB_OUTPUT_DIMENSION_BUCKET_PX;
	return Math.min(
		MAX_SCRUB_OUTPUT_DIMENSION_PX,
		Math.max(MIN_SCRUB_OUTPUT_DIMENSION_PX, bucketed),
	);
}

function drawScrubFrame(
	target: HTMLCanvasElement | null,
	source: ScrubFrameImage,
) {
	if (!target) {
		return false;
	}

	const width = sourceDimension(source, "width");
	const height = sourceDimension(source, "height");
	if (width <= 0 || height <= 0) {
		return false;
	}

	if (target.width !== width) {
		target.width = width;
	}
	if (target.height !== height) {
		target.height = height;
	}

	const context = target.getContext("2d");
	if (!context) {
		return false;
	}

	context.clearRect(0, 0, width, height);
	context.drawImage(source, 0, 0, width, height);
	return true;
}

function sourceDimension(
	source: ScrubFrameImage,
	dimension: "height" | "width",
) {
	if (isImageBitmap(source)) {
		return Math.max(0, Math.floor(source[dimension]));
	}
	const value = source[dimension];
	return typeof value === "number" ? Math.max(0, Math.floor(value)) : 0;
}
