import {
	type RefObject,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { MediaTimeUs, Selection } from "@/editor-core/model";
import {
	cancelBrowserFrame,
	requestBrowserFrame,
} from "@/lib/browser-animation-frame";
import type { PreviewAudioEngine } from "../../audio/types/preview-audio-engine.types";
import type { ScrubPreviewTransport } from "../scrub/use-scrub-preview";
import type { PreviewClockMode } from "./preview-clock-mode";
import {
	type PreviewMediaTransportHandle,
	createPreviewSyncController,
} from "./preview-sync-controller";

export type { PreviewMediaTransportHandle } from "./preview-sync-controller";

export type UseNativePreviewTransportOptions = {
	durationUs: MediaTimeUs;
	frameDurationUs: MediaTimeUs;
	previewAudioEngineRef: RefObject<PreviewAudioEngine | null>;
	previewClockMode: PreviewClockMode;
	previewUrl?: string;
	canResyncTo?: (timeSeconds: number) => boolean;
	waitForFragment?: (
		timeSeconds: number,
		ownsPlayback: () => boolean,
	) => Promise<void>;
	scrubPreview?: ScrubPreviewTransport;
	selection: Selection;
	source: Blob;
	videoRef: RefObject<PreviewMediaTransportHandle | null>;
};

export function useNativePreviewTransport({
	canResyncTo,
	durationUs,
	frameDurationUs,
	previewAudioEngineRef,
	previewClockMode,
	previewUrl,
	waitForFragment,
	scrubPreview,
	selection,
	source,
	videoRef,
}: UseNativePreviewTransportOptions) {
	const [controller] = useState(() =>
		createPreviewSyncController({
			canResyncTo,
			durationUs,
			frameDurationUs,
			getAudioEngine: () => previewAudioEngineRef.current,
			getVideo: () => videoRef.current,
			previewClockMode,
			scrubPreview,
			selection,
			waitForFragment,
		}),
	);

	controller.updateBindings({
		canResyncTo,
		durationUs,
		frameDurationUs,
		getAudioEngine: () => previewAudioEngineRef.current,
		getVideo: () => videoRef.current,
		previewClockMode,
		scrubPreview,
		selection,
		waitForFragment,
	});

	const snapshot = useSyncExternalStore(
		controller.subscribeState,
		controller.getSnapshot,
		controller.getSnapshot,
	);
	const audioMasterClockActive = previewClockMode === "audio-master";
	const previousPreviewUrlRef = useRef<string | undefined>(previewUrl);

	useEffect(() => {
		if (!source) return;
		controller.resetForSource();
		return () => {
			controller.dispose();
		};
	}, [controller, source]);

	useEffect(() => {
		controller.syncVideoMuted();
	}, [controller, previewClockMode, snapshot.muted]);

	useEffect(() => {
		if (!source) return;
		controller.attachAudioEngine();
	}, [controller, previewClockMode, source]);

	useEffect(() => {
		controller.flushDeferredPlayback();
	}, [controller, previewClockMode]);

	useEffect(() => {
		const previousUrl = previousPreviewUrlRef.current;
		previousPreviewUrlRef.current = previewUrl;
		if (!previousUrl || !previewUrl || previousUrl === previewUrl) {
			return;
		}
		controller.handlePreviewUrlChanged();
	}, [controller, previewUrl]);

	const { startUs: selectionStartUs, endUs: selectionEndUs } = selection;
	useEffect(() => {
		controller.syncSelection({
			endUs: selectionEndUs,
			startUs: selectionStartUs,
		});
	}, [controller, selectionEndUs, selectionStartUs, source]);

	// Audio can reach the loop boundary before its muted follower starts.
	const playbackSamplingActive =
		snapshot.isPlaying ||
		(audioMasterClockActive && snapshot.audioPlaybackState === "playing");

	useEffect(() => {
		if (!playbackSamplingActive) return;

		let cancelled = false;
		let frameId: number | null = null;

		function syncOnAnimationFrame(timestampMs: number) {
			if (cancelled) return;
			controller.syncPlayheadWithNativeVideo({ timestampMs });
			frameId = requestBrowserFrame(syncOnAnimationFrame);
		}

		frameId = requestBrowserFrame(syncOnAnimationFrame);
		return () => {
			cancelled = true;
			if (frameId !== null) {
				cancelBrowserFrame(frameId);
			}
		};
	}, [controller, playbackSamplingActive]);

	useEffect(() => {
		if (!audioMasterClockActive || !snapshot.isPlaying) return;
		const video = videoRef.current;
		if (
			!video ||
			typeof video.requestVideoFrameCallback !== "function" ||
			typeof video.cancelVideoFrameCallback !== "function"
		) {
			return;
		}

		let cancelled = false;
		let callbackId: number | null = null;

		const onVideoFrame = (
			now: number,
			metadata: { mediaTime: number; presentedFrames: number },
		) => {
			if (cancelled) return;
			controller.recordPresentedVideoFrame(metadata.mediaTime, now);
			callbackId = video.requestVideoFrameCallback?.(onVideoFrame) ?? null;
		};

		callbackId = video.requestVideoFrameCallback(onVideoFrame);
		return () => {
			cancelled = true;
			if (callbackId !== null) {
				video.cancelVideoFrameCallback?.(callbackId);
			}
		};
	}, [audioMasterClockActive, controller, snapshot.isPlaying, videoRef]);

	return {
		audioPlaybackState: snapshot.audioPlaybackState,
		getCommittedPlayheadUs: controller.getCommittedPlayheadUs,
		getPlaybackRate: controller.getPlaybackRate,
		getPlayheadUs: controller.getPlayheadUs,
		handleEnded: controller.handleEnded,
		handleNativePause: controller.handleNativePause,
		handleNativePlay: controller.handleNativePlay,
		handleNativePlaying: controller.handleNativePlaying,
		handleNativeWaiting: controller.handleNativeWaiting,
		isPlaying: snapshot.isPlaying,
		muted: snapshot.muted,
		playbackRate: snapshot.playbackRate,
		playbackRequested: snapshot.playbackRequested,
		previewClockMode,
		previewScrubToUs: controller.previewScrubToUs,
		recoverAudio: controller.recoverAudio,
		seekToUs: controller.seekToUs,
		seekWithScrubPreview: controller.seekWithScrubPreview,
		selectionLoopEnabled: snapshot.selectionLoopEnabled,
		setPreviewPlaybackRate: controller.setPreviewPlaybackRate,
		setPreviewVolume: controller.setPreviewVolume,
		subscribePlayheadUs: controller.subscribePlayheadUs,
		syncPlayheadWithNativeVideo: controller.syncPlayheadWithNativeVideo,
		toggleMuted: controller.toggleMuted,
		togglePlayback: controller.togglePlayback,
		toggleSelectionLoop: controller.toggleSelectionLoop,
		volume: snapshot.volume,
	};
}
