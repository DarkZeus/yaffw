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
	type ScrubSurfaceRenderer,
	acquireScrubSurfaceRenderer,
	closeScrubUploadImage,
	warmScrubGpuDevice,
} from "./scrub-gpu-renderer";

const MIN_SCRUB_OUTPUT_DIMENSION_PX = 640;
const MAX_SCRUB_OUTPUT_DIMENSION_PX = 1280;
const SCRUB_OUTPUT_DIMENSION_BUCKET_PX = 64;
const MAX_SCRUB_DPR = 1.5;
const SCRUB_SEEK_SETTLED_TOLERANCE_US = 2_000;

type ScrubTarget = {
	awaitingNativeSeek: boolean;
	requestId: number;
	timestampUs: MediaTimeUs;
};

type ScrubSession = {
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
	const rendererRef = useRef<ScrubSurfaceRenderer | null>(null);
	const sessionRef = useRef<ScrubSession | null>(null);
	const [visible, setVisible] = useState(false);
	const primaryVideoTrack = asset.tracks.video[0];
	const hasVideoTrack = asset.tracks.video.length > 0;

	const getRenderer = useCallback((): ScrubSurfaceRenderer | null => {
		const canvas = canvasRef.current;
		if (!canvas) {
			return null;
		}
		if (!rendererRef.current) {
			rendererRef.current = acquireScrubSurfaceRenderer(canvas);
		}
		return rendererRef.current;
	}, []);

	useEffect(() => {
		return () => {
			rendererRef.current?.dispose();
			rendererRef.current = null;
		};
	}, []);

	useEffect(() => {
		if (!hasVideoTrack) {
			sessionRef.current = null;
			rendererRef.current?.clearCache();
			setVisible(false);
			return;
		}
		void warmScrubGpuDevice();
		rendererRef.current?.clearCache();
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
						closeScrubUploadImage(frame.canvas);
					}
					return;
				}

				const renderer = getRenderer();
				if (!renderer) {
					if (frame.owned) {
						closeScrubUploadImage(frame.canvas);
					}
					return;
				}

				const drawn = renderer.presentAndCache({
					actualDurationUs: frame.actualDurationUs ?? 0,
					actualTimestampUs: frame.actualTimestampUs,
					owned: Boolean(frame.owned),
					requestTimestampUs: target.timestampUs,
					source: {
						flip: frame.flip,
						height: frame.height,
						image: frame.canvas,
						rotation: frame.rotation,
						width: frame.width,
					},
				});
				if (drawn && !session.visible) {
					session.visible = true;
					setVisible(true);
				}
			},
			onUnavailable() {
				const session = sessionRef.current;
				if (session?.provider === provider) {
					rendererRef.current?.resetPresented();
					session.visible = false;
					setVisible(false);
				}
			},
			source,
		});
		const session: ScrubSession = {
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
				rendererRef.current?.clearCache();
				provider.setMaxOutputDimensionPx?.(nextMaxOutputDimensionPx);
			});
			resizeObserver.observe(resizeHost);
		}

		const dispose = () => {
			resizeObserver?.disconnect();
			resizeObserver = null;
			if (sessionRef.current === session) sessionRef.current = null;
			session.visible = false;
			provider.dispose();
			rendererRef.current?.clearCache();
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
		getRenderer,
		hasVideoTrack,
		primaryVideoTrack?.height,
		primaryVideoTrack?.width,
		source,
	]);

	const retireTarget = useCallback((target: ScrubTarget) => {
		const session = sessionRef.current;
		if (session?.target !== target) return;
		session.target = null;
		session.visible = false;
		rendererRef.current?.resetPresented();
		setVisible(false);
	}, []);

	const requestFrame = useCallback(
		(timestampUs: MediaTimeUs, options: ScrubFrameRequestOptions) => {
			const session = sessionRef.current;
			if (!session) return;

			const renderer = rendererRef.current;
			if (renderer) {
				const matchedTimestampUs = renderer.drawCached(timestampUs);
				if (matchedTimestampUs !== null) {
					session.localTargetSeq -= 1;
					session.target = {
						awaitingNativeSeek: false,
						requestId: session.localTargetSeq,
						timestampUs,
					};
					if (!session.visible) {
						session.visible = true;
						setVisible(true);
					}
					return;
				}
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
				Math.abs(
					Math.round(video.currentTime * 1_000_000) - target.timestampUs,
				) <= SCRUB_SEEK_SETTLED_TOLERANCE_US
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
