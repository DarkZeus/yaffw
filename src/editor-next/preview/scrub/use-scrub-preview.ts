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
const MAIN_FRAME_CACHE_BUDGET_BYTES = 32 * 1024 * 1024;

type CachedMainFrame = {
	byteSize: number;
	image: ScrubFrameImage;
	owned: boolean;
};

type ScrubTarget = {
	awaitingNativeSeek: boolean;
	requestId: number;
	timestampUs: MediaTimeUs;
};

type ScrubSession = {
	frameCache: MainScrubFrameCache;
	provider: ScrubFrameProvider;
	target: ScrubTarget | null;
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

		const provider = createMediabunnyScrubFrameProvider({
			displayHeight: primaryVideoTrack?.height,
			displayWidth: primaryVideoTrack?.width,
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
					frame.canvas,
					Boolean(frame.owned),
				);
				if (!retained && frame.owned) {
					closeScrubFrameImage(frame.canvas);
				}
				if (drawn) {
					setVisible(true);
				}
			},
			onUnavailable() {
				if (sessionRef.current?.provider === provider) setVisible(false);
			},
			source,
		});
		const session: ScrubSession = { frameCache, provider, target: null };
		sessionRef.current = session;
		provider.warm();

		const dispose = () => {
			if (sessionRef.current === session) sessionRef.current = null;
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
		setVisible(false);
	}, []);

	const requestFrame = useCallback(
		(timestampUs: MediaTimeUs, options: ScrubFrameRequestOptions) => {
			const session = sessionRef.current;
			if (!session) return;

			const requestId = session.provider.requestFrame(timestampUs, options);
			session.target = { awaitingNativeSeek: false, requestId, timestampUs };

			const cached = session.frameCache.get(timestampUs);
			if (cached && drawScrubFrame(canvasRef.current, cached)) {
				setVisible(true);
			}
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
	get: (requestTimestampUs: MediaTimeUs) => ScrubFrameImage | null;
	set: (
		requestTimestampUs: MediaTimeUs,
		actualTimestampUs: MediaTimeUs,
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
			const actualTimestampUs = aliases.get(requestTimestampUs);
			if (actualTimestampUs === undefined) {
				return null;
			}
			const entry = frames.get(actualTimestampUs);
			if (!entry) {
				aliases.delete(requestTimestampUs);
				return null;
			}
			if (
				sourceDimension(entry.image, "width") <= 0 ||
				sourceDimension(entry.image, "height") <= 0
			) {
				aliases.delete(requestTimestampUs);
				deleteFrame(actualTimestampUs);
				return null;
			}
			// Touch LRU order.
			aliases.delete(requestTimestampUs);
			aliases.set(requestTimestampUs, actualTimestampUs);
			frames.delete(actualTimestampUs);
			frames.set(actualTimestampUs, entry);
			return entry.image;
		},
		set(requestTimestampUs, actualTimestampUs, image, owned) {
			const width = sourceDimension(image, "width");
			const height = sourceDimension(image, "height");
			const byteSize = width * height * 4;
			if (width <= 0 || height <= 0 || byteSize > byteBudget) {
				return false;
			}

			const existing = frames.get(actualTimestampUs);
			if (existing) {
				if (existing.image === image) {
					frames.delete(actualTimestampUs);
					frames.set(actualTimestampUs, existing);
				} else {
					deleteFrame(actualTimestampUs);
					frames.set(actualTimestampUs, { byteSize, image, owned });
					retainedBytes += byteSize;
				}
			} else {
				frames.set(actualTimestampUs, { byteSize, image, owned });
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
