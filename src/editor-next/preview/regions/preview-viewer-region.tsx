import { Video, VideoPlayer } from "@videojs/react/video";
import { type ReactEventHandler, type Ref, type RefObject, memo } from "react";
import {
	type MediaTimeUs,
	type ReadyMediaAsset,
	type Selection,
	isAudioOnlyAsset,
} from "@/editor-core/model";
import { getPreviewDisplayAspectRatio } from "../layout/preview-aperture-layout";
import { PreviewVideoSkin } from "../player/preview-video-skin";
import { AudioPreviewStage } from "./audio-preview-stage";
import { PreviewAperture, PreviewViewerFrame } from "./preview-viewer-frame";

export type PreviewViewerRegionProps = {
	asset: ReadyMediaAsset;
	closeFileDisabled?: boolean;
	onCloseFileRequested?: () => void;
	canFullscreen: boolean;
	isPlaying: boolean;
	mediaMuted: boolean;
	onChapterSelectionRequested?: (selection: Selection) => void;
	onEnded: () => void;
	onNativePause: () => void;
	onNativePlay: () => void;
	onNativePlaying: () => void;
	onNativeWaiting: () => void;
	onNativeSeeked: ReactEventHandler<HTMLVideoElement>;
	onRequestFullscreen: () => void;
	onSyncPlayhead: () => void;
	playbackRate: number;
	getPlayheadUs: () => MediaTimeUs;
	subscribePlayheadUs: (listener: () => void) => () => void;
	previewUrl: string;
	scrubCanvasRef: RefObject<HTMLCanvasElement | null>;
	scrubFrameVisible: boolean;
	videoRef: Ref<HTMLVideoElement>;
	fullscreenRef: RefObject<HTMLDivElement | null>;
	onPlayheadPreviewRequested?: (timeUs: MediaTimeUs) => void;
	onPlayheadSeekRequested: (timeUs: MediaTimeUs) => void;
};

export function PreviewViewerRegion({
	asset,
	closeFileDisabled = false,
	onCloseFileRequested,
	canFullscreen,
	fullscreenRef,
	isPlaying,
	mediaMuted,
	onChapterSelectionRequested,
	onEnded,
	onNativePause,
	onNativePlay,
	onNativePlaying,
	onNativeWaiting,
	onNativeSeeked,
	onRequestFullscreen,
	onPlayheadPreviewRequested,
	onPlayheadSeekRequested,
	onSyncPlayhead,
	playbackRate,
	getPlayheadUs,
	subscribePlayheadUs,
	previewUrl,
	scrubCanvasRef,
	scrubFrameVisible,
	videoRef,
}: PreviewViewerRegionProps) {
	const isAudioOnly = isAudioOnlyAsset(asset);

	return (
		<PreviewViewerFrame
			label="Native preview player"
			durationUs={asset.durationUs}
			frameDurationUs={asset.frameTiming.frameDurationUs}
			isPlaying={isPlaying}
			getPlayheadUs={getPlayheadUs}
			subscribePlayheadUs={subscribePlayheadUs}
			playbackRate={playbackRate}
			canFullscreen={!isAudioOnly && canFullscreen}
			onPreviewSeek={onPlayheadPreviewRequested}
			onRequestFullscreen={onRequestFullscreen}
			onSeek={onPlayheadSeekRequested}
			closeFileDisabled={closeFileDisabled}
			onCloseFileRequested={onCloseFileRequested}
		>
			{isAudioOnly ? (
				<AudioPreviewStage
					asset={asset}
					getPlayheadUs={getPlayheadUs}
					isPlaying={isPlaying}
					subscribePlayheadUs={subscribePlayheadUs}
				/>
			) : (
				<PreviewMediaSurface
					asset={asset}
					mediaMuted={mediaMuted}
					onChapterSelectionRequested={onChapterSelectionRequested}
					onEnded={onEnded}
					onNativePause={onNativePause}
					onNativePlay={onNativePlay}
					onNativePlaying={onNativePlaying}
					onNativeWaiting={onNativeWaiting}
					onNativeSeeked={onNativeSeeked}
					onSyncPlayhead={onSyncPlayhead}
					previewUrl={previewUrl}
					fullscreenRef={fullscreenRef}
					getPlayheadUs={getPlayheadUs}
					subscribePlayheadUs={subscribePlayheadUs}
					onPlayheadPreviewRequested={onPlayheadPreviewRequested}
					onPlayheadSeekRequested={onPlayheadSeekRequested}
					scrubCanvasRef={scrubCanvasRef}
					scrubFrameVisible={scrubFrameVisible}
					videoRef={videoRef}
				/>
			)}
		</PreviewViewerFrame>
	);
}

const PreviewMediaSurface = memo(function PreviewMediaSurface({
	asset,
	mediaMuted,
	onChapterSelectionRequested,
	onEnded,
	onNativePause,
	onNativePlay,
	onNativePlaying,
	onNativeWaiting,
	onNativeSeeked,
	onSyncPlayhead,
	previewUrl,
	fullscreenRef,
	getPlayheadUs,
	subscribePlayheadUs,
	onPlayheadPreviewRequested,
	onPlayheadSeekRequested,
	scrubCanvasRef,
	scrubFrameVisible,
	videoRef,
}: {
	asset: ReadyMediaAsset;
	mediaMuted: boolean;
	onChapterSelectionRequested?: (selection: Selection) => void;
	onEnded: () => void;
	onNativePause: () => void;
	onNativePlay: () => void;
	onNativePlaying: () => void;
	onNativeWaiting: () => void;
	onNativeSeeked: PreviewViewerRegionProps["onNativeSeeked"];
	onSyncPlayhead: () => void;
	previewUrl: string;
	fullscreenRef: PreviewViewerRegionProps["fullscreenRef"];
	getPlayheadUs: () => MediaTimeUs;
	subscribePlayheadUs: (listener: () => void) => () => void;
	onPlayheadPreviewRequested?: (timeUs: MediaTimeUs) => void;
	onPlayheadSeekRequested: (timeUs: MediaTimeUs) => void;
	scrubCanvasRef: PreviewViewerRegionProps["scrubCanvasRef"];
	scrubFrameVisible: boolean;
	videoRef: PreviewViewerRegionProps["videoRef"];
}) {
	return (
		<PreviewAperture aspectRatio={getPreviewDisplayAspectRatio(asset)}>
			<VideoPlayer title={asset.label}>
				<PreviewVideoSkin
					durationUs={asset.durationUs}
					frameDurationUs={asset.frameTiming.frameDurationUs}
					fullscreenRef={fullscreenRef}
					onChapterSelected={onChapterSelectionRequested}
					onPreviewSeek={onPlayheadPreviewRequested}
					onSeek={onPlayheadSeekRequested}
					getPlayheadUs={getPlayheadUs}
					subscribePlayheadUs={subscribePlayheadUs}
				>
					<PreviewVideo
						aria-label={`Preview for ${asset.label}`}
						className="h-full w-full bg-black object-contain"
						crossOrigin="anonymous"
						muted={mediaMuted}
						onEnded={onEnded}
						onPause={onNativePause}
						onPlay={onNativePlay}
						onPlaying={onNativePlaying}
						onWaiting={onNativeWaiting}
						onSeeked={onNativeSeeked}
						onTimeUpdate={onSyncPlayhead}
						playsInline
						preload="metadata"
						ref={videoRef}
						src={previewUrl || undefined}
						tabIndex={-1}
					/>

					<canvas
						className={`pointer-events-none absolute inset-0 z-[1] h-full w-full bg-black object-contain ${
							scrubFrameVisible ? "block" : "hidden"
						}`}
						data-testid="scrub-preview-canvas"
						ref={scrubCanvasRef}
					/>
				</PreviewVideoSkin>
			</VideoPlayer>
		</PreviewAperture>
	);
});

const PreviewVideo = memo(Video);
