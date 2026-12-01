import {
	BufferingIndicator,
	CaptionsButton,
	Container,
	Controls,
	FullscreenButton,
	Gesture,
	Menu,
	PiPButton,
	Slider,
} from "@videojs/react";
import { usePlayer } from "@videojs/react/video";
import {
	Captions,
	ListVideo,
	LoaderCircle,
	Maximize,
	Minimize,
	PictureInPicture2,
} from "lucide-react";
import { type ReactNode, type RefObject, useSyncExternalStore } from "react";
import { InlineEditableValue } from "@/components/ui/inline-editable-value";
import type { MediaTimeUs, Selection } from "@/editor-core/model";
import { clamp } from "@/lib/clamp";
import {
	formatMediaTime,
	parseMediaTimeInput,
} from "../../media-time/format/media-time-presentation";
import "./preview-video-skin.css";

const noopSubscribe = () => () => {};
const zeroSnapshot = () => 0;

/** Video.js owns viewer presentation, seek bar, and fullscreen. Playback
 * play/pause controls live solely in YAFFW's transport so the player cannot
 * interfere with the sync engine.
 */
export function PreviewVideoSkin({
	children,
	nativeSource = true,
	durationUs,
	frameDurationUs,
	fullscreenRef,
	onChapterSelected,
	onPreviewSeek,
	onSeek,
	playheadUs,
	getPlayheadUs,
	subscribePlayheadUs,
}: {
	children: ReactNode;
	nativeSource?: boolean;
	durationUs: MediaTimeUs;
	frameDurationUs?: MediaTimeUs;
	fullscreenRef: RefObject<HTMLDivElement | null>;
	onChapterSelected?: (selection: Selection) => void;
	onPreviewSeek?: (timeUs: MediaTimeUs) => void;
	onSeek: (timeUs: MediaTimeUs) => void;
	playheadUs?: MediaTimeUs;
	getPlayheadUs?: () => MediaTimeUs;
	subscribePlayheadUs?: (listener: () => void) => () => void;
}) {
	return (
		<Container className="preview-video-skin" ref={fullscreenRef} tabIndex={-1}>
			{children}
			{nativeSource && (
				<>
					<BufferingIndicator className="preview-video-buffering">
						<LoaderCircle aria-hidden="true" />
					</BufferingIndicator>
					<PreviewVideoError />
				</>
			)}
			<Gesture type="doubletap" pointer="mouse" action="toggleFullscreen" />
			<Controls.Root>
				<Controls.Backdrop className="preview-video-backdrop" />
				<Controls.Content className="preview-video-controls">
					<Controls.Group
						aria-label="Viewer controls"
						className="preview-video-bar"
					>
						<PreviewVideoTimeline
							durationUs={durationUs}
							editableTimecode={nativeSource}
							frameDurationUs={frameDurationUs}
							getPlayheadUs={getPlayheadUs}
							onPreviewSeek={onPreviewSeek}
							onSeek={onSeek}
							playheadUs={playheadUs}
							subscribePlayheadUs={subscribePlayheadUs}
						/>
						<span className="preview-video-time preview-video-duration">
							{formatMediaTime(durationUs)}
						</span>
						{nativeSource && (
							<>
								<PreviewChaptersMenu
									durationUs={durationUs}
									onChapterSelected={onChapterSelected}
								/>
								<CaptionsButton className="preview-video-button">
									<Captions aria-hidden="true" />
								</CaptionsButton>
								<PiPButton className="preview-video-button">
									<PictureInPicture2 aria-hidden="true" />
								</PiPButton>
							</>
						)}
						<FullscreenButton
							className="preview-video-button"
							render={(props, state) => (
								<button {...props}>
									{state.fullscreen ? (
										<Minimize aria-hidden="true" />
									) : (
										<Maximize aria-hidden="true" />
									)}
								</button>
							)}
						/>
					</Controls.Group>
				</Controls.Content>
			</Controls.Root>
		</Container>
	);
}

function PreviewVideoTimeline({
	durationUs,
	editableTimecode,
	frameDurationUs,
	onPreviewSeek,
	onSeek,
	playheadUs,
	getPlayheadUs,
	subscribePlayheadUs,
}: {
	durationUs: MediaTimeUs;
	editableTimecode: boolean;
	frameDurationUs?: MediaTimeUs;
	onPreviewSeek?: (timeUs: MediaTimeUs) => void;
	onSeek: (timeUs: MediaTimeUs) => void;
	playheadUs?: MediaTimeUs;
	getPlayheadUs?: () => MediaTimeUs;
	subscribePlayheadUs?: (listener: () => void) => () => void;
}) {
	const subscribedPlayheadUs = useSyncExternalStore(
		subscribePlayheadUs ?? noopSubscribe,
		getPlayheadUs ?? zeroSnapshot,
		getPlayheadUs ?? zeroSnapshot,
	);
	const currentPlayheadUs =
		subscribePlayheadUs && getPlayheadUs
			? subscribedPlayheadUs
			: (playheadUs ?? 0);
	const fineStepUs = Math.max(1_000, Math.round(frameDurationUs ?? 33_333));

	return (
		<>
			{editableTimecode ? (
				<InlineEditableValue
					ariaLabel="Seek preview time"
					buttonClassName="preview-video-time preview-video-time-button"
					disabled={durationUs <= 0}
					displayValue={formatMediaTime(currentPlayheadUs)}
					inputClassName="preview-video-time preview-video-time-input"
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
			) : (
				<span className="preview-video-time">
					{formatMediaTime(currentPlayheadUs)}
				</span>
			)}
			<Slider.Root
				className="preview-video-slider"
				label="Seek preview"
				disabled={durationUs <= 0}
				max={durationUs}
				min={0}
				onValueChange={onSeek}
				step={1_000_000}
				value={currentPlayheadUs}
			>
				<Slider.Track className="preview-video-track">
					<Slider.Fill className="preview-video-fill" />
				</Slider.Track>
				<Slider.Thumb
					aria-valuetext={formatMediaTime(currentPlayheadUs)}
					className="preview-video-thumb"
				/>
			</Slider.Root>
		</>
	);
}

function PreviewVideoError() {
	const error = usePlayer((state) => state.error);
	return error ? (
		<p className="preview-video-error" role="alert">
			Preview unavailable: {error.message}
		</p>
	) : null;
}

function PreviewChaptersMenu({
	durationUs,
	onChapterSelected,
}: {
	durationUs: MediaTimeUs;
	onChapterSelected?: (selection: Selection) => void;
}) {
	const cues = usePlayer((state) => state.chaptersCues);
	const chapters = cues.flatMap((cue, index) => {
		const startUs = Math.round(cue.startTime * 1_000_000);
		const endUs = Math.min(
			durationUs,
			Math.round(
				(cues[index + 1]?.startTime ?? durationUs / 1_000_000) * 1_000_000,
			),
		);
		return Number.isFinite(startUs) && startUs >= 0 && endUs > startUs
			? [{ startUs, endUs, label: cue.text }]
			: [];
	});
	if (chapters.length === 0) return null;
	return (
		<Menu.Root side="top" align="end">
			<Menu.Trigger aria-label="Chapters" className="preview-video-button">
				<ListVideo aria-hidden="true" />
			</Menu.Trigger>
			<Menu.Popup className="preview-video-chapters">
				<Menu.Content>
					<Menu.Group>
						{chapters.map((chapter) => (
							<Menu.Item
								key={chapter.startUs}
								disabled={!onChapterSelected}
								onSelect={() => {
									onChapterSelected?.({
										startUs: chapter.startUs,
										endUs: chapter.endUs,
									});
								}}
							>
								<span>{chapter.label}</span>
								<span>{formatMediaTime(chapter.startUs)}</span>
							</Menu.Item>
						))}
					</Menu.Group>
				</Menu.Content>
			</Menu.Popup>
		</Menu.Root>
	);
}
