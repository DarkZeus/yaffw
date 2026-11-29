import { Video, VideoPlayer } from "@videojs/react/video";
import { CircleDot, FileX2, Maximize2 } from "lucide-react";
import {
	type ReactEventHandler,
	type Ref,
	type RefObject,
	memo,
	useSyncExternalStore,
} from "react";
import { Button } from "@/components/ui/button";
import { InlineEditableValue } from "@/components/ui/inline-editable-value";
import type {
	MediaTimeUs,
	ReadyMediaAsset,
	Selection,
} from "@/editor-core/model";
import { clamp } from "@/lib/clamp";
import {
	formatMediaTime,
	parseMediaTimeInput,
} from "../../media-time/format/media-time-presentation";
import { WorkbenchAppearance } from "../../workbench/frame/workbench-appearance";
import { usePreviewApertureLayout } from "../layout/preview-aperture-layout";
import { PreviewVideoSkin } from "../player/preview-video-skin";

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
	return (
		<section
			aria-label="Workbench center region"
			className="h-full min-h-0 overflow-hidden"
		>
			<section
				aria-label="Native preview player"
				className="flex h-full min-h-0 flex-col"
			>
				<div
					aria-label="Preview viewer header"
					className="flex h-[38px] shrink-0 items-center justify-between gap-3 px-4 text-[11px]"
				>
					<div className="flex shrink-0 items-center gap-2 whitespace-nowrap text-muted-foreground">
						<CircleDot
							aria-hidden="true"
							className={`size-3 shrink-0 ${
								isPlaying
									? "text-workbench-progress"
									: "text-workbench-playhead"
							}`}
						/>
						<span className="sr-only">Preview</span>
						<span className="text-muted-foreground tabular-nums">
							{playbackRate}x
						</span>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<PreviewPlayheadTime
							durationUs={asset.durationUs}
							frameDurationUs={asset.frameTiming.frameDurationUs}
							getPlayheadUs={getPlayheadUs}
							onPreviewSeek={onPlayheadPreviewRequested}
							onSeek={onPlayheadSeekRequested}
							subscribePlayheadUs={subscribePlayheadUs}
						/>
						<WorkbenchAppearance />
						<Button
							aria-label="Open fullscreen preview"
							className="size-7 border-0 bg-transparent text-muted-foreground shadow-none hover:bg-workbench-hover hover:text-foreground"
							disabled={!canFullscreen}
							onClick={onRequestFullscreen}
							size="icon"
							type="button"
							variant="ghost"
						>
							<Maximize2 data-icon="inline-start" />
						</Button>
						{onCloseFileRequested ? (
							<Button
								aria-label="Close file"
								className="size-7 text-muted-foreground"
								disabled={closeFileDisabled}
								onClick={onCloseFileRequested}
								size="icon"
								title="Close file"
								type="button"
								variant="ghost"
							>
								<FileX2 data-icon="inline-start" />
							</Button>
						) : null}
					</div>
				</div>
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
			</section>
		</section>
	);
}

function PreviewPlayheadTime({
	durationUs,
	frameDurationUs,
	getPlayheadUs,
	onPreviewSeek,
	onSeek,
	subscribePlayheadUs,
}: {
	durationUs: MediaTimeUs;
	frameDurationUs: MediaTimeUs;
	getPlayheadUs: () => MediaTimeUs;
	onPreviewSeek?: (timeUs: MediaTimeUs) => void;
	onSeek: (timeUs: MediaTimeUs) => void;
	subscribePlayheadUs: (listener: () => void) => () => void;
}) {
	const currentPlayheadUs = useSyncExternalStore(
		subscribePlayheadUs,
		getPlayheadUs,
		getPlayheadUs,
	);
	const fineStepUs = Math.max(1_000, Math.round(frameDurationUs));

	return (
		<InlineEditableValue
			ariaLabel="Preview playhead time"
			buttonClassName="text-[11px] leading-none"
			disabled={durationUs <= 0}
			displayValue={formatMediaTime(currentPlayheadUs)}
			inputClassName="w-[88px] text-right text-[11px] leading-none text-foreground"
			onCommit={(rawValue) => {
				const parsed = parseMediaTimeInput(rawValue);
				if (parsed === null) return;
				onSeek(clamp(parsed, 0, durationUs));
			}}
			scrub={{
				coarseStep: 1_000_000,
				defaultValue: 0,
				finePixelsPerStep: 8,
				fineStep: fineStepUs,
				formatValue: formatMediaTime,
				max: durationUs,
				min: 0,
				onScrubCancel: onSeek,
				onScrubChange: onPreviewSeek ?? onSeek,
				onScrubCommit: onSeek,
				parseValue: parseMediaTimeInput,
				pixelsPerStep: 4,
				step: 100_000,
				value: currentPlayheadUs,
			}}
		/>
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
	const { previewApertureStyle, previewSurfaceRef } =
		usePreviewApertureLayout(asset);
	return (
		<section
			aria-label="Preview viewer surface"
			className="cinema-viewer-surface"
			ref={previewSurfaceRef}
		>
			<section
				aria-label="Preview aperture"
				className="relative isolate max-h-full w-full overflow-hidden bg-black"
				style={previewApertureStyle}
			>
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
			</section>
		</section>
	);
});

const PreviewVideo = memo(Video);
