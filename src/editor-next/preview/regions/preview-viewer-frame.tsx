import { CircleDot, FileX2, Maximize2 } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { InlineEditableValue } from "@/components/ui/inline-editable-value";
import type { MediaTimeUs } from "@/editor-core/model";
import { clamp } from "@/lib/clamp";
import {
	formatMediaTime,
	parseMediaTimeInput,
} from "../../media-time/format/media-time-presentation";
import { WorkbenchAppearance } from "../../workbench/frame/workbench-appearance";
import { usePreviewApertureLayout } from "../layout/preview-aperture-layout";

const noopSubscribe = () => () => {};
const zeroSnapshot = () => 0;

export function PreviewViewerFrame({
	label,
	children,
	durationUs,
	frameDurationUs,
	isPlaying,
	playbackRate,
	playheadUs,
	getPlayheadUs,
	subscribePlayheadUs,
	canFullscreen,
	onPreviewSeek,
	onRequestFullscreen,
	onSeek,
	onCloseFileRequested,
	closeFileDisabled,
}: {
	label: string;
	children: ReactNode;
	durationUs?: MediaTimeUs;
	frameDurationUs?: MediaTimeUs;
	isPlaying: boolean;
	playbackRate: number;
	playheadUs?: number;
	getPlayheadUs?: () => number;
	subscribePlayheadUs?: (listener: () => void) => () => void;
	canFullscreen: boolean;
	onPreviewSeek?: (timeUs: MediaTimeUs) => void;
	onRequestFullscreen: () => void;
	onSeek?: (timeUs: MediaTimeUs) => void;
	onCloseFileRequested?: () => void;
	closeFileDisabled?: boolean;
}) {
	return (
		<section
			aria-label="Workbench center region"
			className="h-full min-h-0 overflow-hidden"
		>
			<section aria-label={label} className="flex h-full min-h-0 flex-col">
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
							durationUs={durationUs}
							frameDurationUs={frameDurationUs}
							getPlayheadUs={getPlayheadUs}
							onPreviewSeek={onPreviewSeek}
							onSeek={onSeek}
							playheadUs={playheadUs}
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
				{children}
			</section>
		</section>
	);
}

function PreviewPlayheadTime({
	durationUs,
	frameDurationUs,
	onPreviewSeek,
	onSeek,
	playheadUs,
	getPlayheadUs,
	subscribePlayheadUs,
}: {
	durationUs?: MediaTimeUs;
	frameDurationUs?: MediaTimeUs;
	onPreviewSeek?: (timeUs: MediaTimeUs) => void;
	onSeek?: (timeUs: MediaTimeUs) => void;
	playheadUs?: number;
	getPlayheadUs?: () => number;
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

	if (!onSeek) {
		return (
			<span
				aria-label="Preview playhead time"
				className="text-[11px] leading-none tabular-nums"
			>
				{formatMediaTime(currentPlayheadUs)}
			</span>
		);
	}

	const maxTimeUs = durationUs ?? Number.MAX_SAFE_INTEGER;
	const fineStepUs = Math.max(1_000, Math.round(frameDurationUs ?? 33_333));

	return (
		<InlineEditableValue
			ariaLabel="Preview playhead time"
			buttonClassName="text-[11px] leading-none"
			disabled={durationUs !== undefined && durationUs <= 0}
			displayValue={formatMediaTime(currentPlayheadUs)}
			inputClassName="w-[88px] text-right text-[11px] leading-none text-foreground"
			onCommit={(rawValue) => {
				const parsed = parseMediaTimeInput(rawValue);
				if (parsed === null) return;
				onSeek(
					durationUs !== undefined ? clamp(parsed, 0, durationUs) : parsed,
				);
			}}
			scrub={{
				coarseStep: 1_000_000,
				defaultValue: 0,
				finePixelsPerStep: 8,
				fineStep: fineStepUs,
				formatValue: formatMediaTime,
				max: maxTimeUs,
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

export function PreviewAperture({
	aspectRatio,
	children,
}: {
	aspectRatio: number;
	children: ReactNode;
}) {
	const { previewSurfaceRef, previewApertureStyle } =
		usePreviewApertureLayout(aspectRatio);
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
				{children}
			</section>
		</section>
	);
}
