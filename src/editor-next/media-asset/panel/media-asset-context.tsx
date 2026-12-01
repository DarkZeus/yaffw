import { AudioLines, ChevronRight, Film } from "lucide-react";
import {
	type ReactElement,
	type ReactNode,
	cloneElement,
	memo,
	useRef,
	useState,
} from "react";
import {
	InlineEditableValue,
	type InlineScrubConfig,
} from "@/components/ui/inline-editable-value";
import type {
	AudioMediaTrack,
	FrameTiming,
	MediaTimeUs,
	MediaTrackBitrate,
	ReadyMediaAsset,
	Selection,
	VideoMediaTrack,
} from "@/editor-core/model";
import {
	minimumSelectionDurationUs,
	selectionRangeForDuration,
} from "@/editor-core/selection";
import {
	formatMediaTime,
	parseMediaTimeInput,
} from "../../media-time/format/media-time-presentation";

type PanelIconElement = ReactElement<{
	"aria-hidden"?: boolean;
	className?: string;
}>;

type MediaAssetContextFact = {
	label: string;
	value: string;
};

type AnalysisFactGroup = {
	facts: MediaAssetContextFact[];
	title: string;
};

export type MediaAssetContextPanelProps = {
	asset: ReadyMediaAsset;
	onSelectionEndCommitRequested?: (endUs: MediaTimeUs) => void;
	onSelectionReplaceRequested?: (selection: Selection) => void;
	onSelectionStartCommitRequested?: (startUs: MediaTimeUs) => void;
	selection: Selection;
	selectionEditingDisabled?: boolean;
};

export const MediaAssetContextPanel = memo(function MediaAssetContextPanel({
	asset,
	onSelectionEndCommitRequested,
	onSelectionReplaceRequested,
	onSelectionStartCommitRequested,
	selection,
	selectionEditingDisabled = false,
}: MediaAssetContextPanelProps) {
	const primaryVideoTrack = asset.tracks.video[0];
	const primaryAudioTrack = asset.tracks.audio[0];
	const hasVideoTracks = asset.tracks.video.length > 0;
	const sourceFileSize = formatFileSize(asset.provenance.sizeBytes);
	const frameTiming = formatFrameTiming(asset);
	const selectionDurationUs = Math.max(0, selection.endUs - selection.startUs);
	const selectionCoverage = formatSelectionCoverage(
		selectionDurationUs,
		asset.durationUs,
	);
	const minimumDurationUs = minimumSelectionDurationUs({
		durationUs: asset.durationUs,
		frameTiming: asset.frameTiming,
	});
	const fineStepUs = Math.max(
		1_000,
		Math.round(asset.frameTiming.frameDurationUs),
	);
	const scrubAnchorSelectionRef = useRef<Selection | null>(null);

	const applyDuration = (targetDurationUs: MediaTimeUs, base: Selection) => {
		const nextSelection = selectionRangeForDuration(
			base,
			targetDurationUs,
			asset.durationUs,
		);
		if (onSelectionReplaceRequested) {
			onSelectionReplaceRequested(nextSelection);
		} else {
			onSelectionEndCommitRequested?.(nextSelection.endUs);
		}
	};

	return (
		<section aria-label="Media asset context" className="min-w-0">
			<div className="min-h-0">
				<SectionLabel>Source</SectionLabel>
				<div aria-label="Loaded media asset" className="mb-6 space-y-3">
					<div className="truncate text-sm font-medium text-foreground">
						{asset.label}
					</div>
					<div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground">
						<CompactMetric label="Size" value={sourceFileSize} />
						<CompactMetric
							label="Duration"
							value={formatMediaTime(asset.durationUs)}
						/>
						<CompactMetric
							label="Codec"
							value={formatAssetCodecSummary(asset)}
						/>
						{hasVideoTracks ? (
							<CompactMetric label="Frames" value={frameTiming} />
						) : (
							<CompactMetric
								label="Audio"
								value={
									primaryAudioTrack
										? formatAudioTrackMeta(primaryAudioTrack)
										: "Unknown"
								}
							/>
						)}
					</div>
				</div>

				<SectionLabel>Tracks</SectionLabel>
				<div className="mb-6 space-y-1.5">
					{asset.tracks.video.map((track, trackIndex) => (
						<CompactTrackRow
							icon={<Film />}
							key={track.id}
							label={track.label ?? `Video ${trackIndex + 1}`}
							meta={formatVideoTrackMeta(track)}
						/>
					))}
					{asset.tracks.audio.map((track, trackIndex) => (
						<CompactTrackRow
							icon={<AudioLines />}
							key={track.id}
							label={track.label ?? `Audio ${trackIndex + 1}`}
							meta={formatAudioTrackMeta(track)}
						/>
					))}
					{asset.tracks.audio.length === 0 ? (
						<CompactTrackRow
							icon={<AudioLines />}
							label="Audio"
							meta="No audio tracks"
						/>
					) : null}
				</div>

				<SectionLabel>Selection</SectionLabel>
				<div className="grid grid-cols-2 gap-2 text-xs">
					<CompactTimeBox
						ariaLabel="Selection start time"
						disabled={selectionEditingDisabled}
						label="Start"
						onCommit={
							onSelectionStartCommitRequested
								? (rawValue) => {
										const parsed = parseMediaTimeInput(rawValue);
										if (parsed !== null) {
											onSelectionStartCommitRequested(parsed);
										}
									}
								: undefined
						}
						scrub={
							onSelectionStartCommitRequested
								? {
										coarseStep: 1_000_000,
										defaultValue: 0,
										finePixelsPerStep: 8,
										fineStep: fineStepUs,
										formatValue: formatMediaTime,
										max: Math.max(0, asset.durationUs - minimumDurationUs),
										min: 0,
										onScrubCancel: (originalStartUs) => {
											const anchor = scrubAnchorSelectionRef.current;
											scrubAnchorSelectionRef.current = null;
											if (anchor && onSelectionReplaceRequested) {
												onSelectionReplaceRequested(anchor);
											} else {
												onSelectionStartCommitRequested(originalStartUs);
											}
										},
										onScrubChange: (nextStartUs) => {
											onSelectionStartCommitRequested(nextStartUs);
										},
										onScrubCommit: (nextStartUs) => {
											scrubAnchorSelectionRef.current = null;
											onSelectionStartCommitRequested(nextStartUs);
										},
										onScrubStart: () => {
											scrubAnchorSelectionRef.current = selection;
										},
										parseValue: parseMediaTimeInput,
										pixelsPerStep: 4,
										step: 100_000,
										value: selection.startUs,
									}
								: undefined
						}
						value={formatMediaTime(selection.startUs)}
					/>
					<CompactTimeBox
						ariaLabel="Selection end time"
						disabled={selectionEditingDisabled}
						label="End"
						onCommit={
							onSelectionEndCommitRequested
								? (rawValue) => {
										const parsed = parseMediaTimeInput(rawValue);
										if (parsed !== null) {
											onSelectionEndCommitRequested(parsed);
										}
									}
								: undefined
						}
						scrub={
							onSelectionEndCommitRequested
								? {
										coarseStep: 1_000_000,
										defaultValue: asset.durationUs,
										finePixelsPerStep: 8,
										fineStep: fineStepUs,
										formatValue: formatMediaTime,
										max: asset.durationUs,
										min: minimumDurationUs,
										onScrubCancel: (originalEndUs) => {
											const anchor = scrubAnchorSelectionRef.current;
											scrubAnchorSelectionRef.current = null;
											if (anchor && onSelectionReplaceRequested) {
												onSelectionReplaceRequested(anchor);
											} else {
												onSelectionEndCommitRequested(originalEndUs);
											}
										},
										onScrubChange: (nextEndUs) => {
											onSelectionEndCommitRequested(nextEndUs);
										},
										onScrubCommit: (nextEndUs) => {
											scrubAnchorSelectionRef.current = null;
											onSelectionEndCommitRequested(nextEndUs);
										},
										onScrubStart: () => {
											scrubAnchorSelectionRef.current = selection;
										},
										parseValue: parseMediaTimeInput,
										pixelsPerStep: 4,
										step: 100_000,
										value: selection.endUs,
									}
								: undefined
						}
						value={formatMediaTime(selection.endUs)}
					/>
					<CompactTimeBox
						ariaLabel="Selection duration time"
						disabled={selectionEditingDisabled}
						label="Duration"
						onCommit={
							onSelectionReplaceRequested || onSelectionEndCommitRequested
								? (rawValue) => {
										const parsed = parseMediaTimeInput(rawValue);
										if (parsed === null) return;
										applyDuration(parsed, selection);
									}
								: undefined
						}
						scrub={
							onSelectionReplaceRequested || onSelectionEndCommitRequested
								? {
										coarseStep: 1_000_000,
										defaultValue: asset.durationUs,
										finePixelsPerStep: 8,
										fineStep: fineStepUs,
										formatValue: formatMediaTime,
										max: asset.durationUs,
										min: minimumDurationUs,
										onScrubCancel: (originalDurationUs) => {
											const anchor = scrubAnchorSelectionRef.current;
											scrubAnchorSelectionRef.current = null;
											if (anchor && onSelectionReplaceRequested) {
												onSelectionReplaceRequested(anchor);
											} else {
												applyDuration(originalDurationUs, selection);
											}
										},
										onScrubChange: (nextDurationUs) => {
											applyDuration(
												nextDurationUs,
												scrubAnchorSelectionRef.current ?? selection,
											);
										},
										onScrubCommit: (nextDurationUs) => {
											const base = scrubAnchorSelectionRef.current ?? selection;
											scrubAnchorSelectionRef.current = null;
											applyDuration(nextDurationUs, base);
										},
										onScrubStart: () => {
											scrubAnchorSelectionRef.current = selection;
										},
										parseValue: parseMediaTimeInput,
										pixelsPerStep: 4,
										step: 100_000,
										value: selectionDurationUs,
									}
								: undefined
						}
						value={formatMediaTime(selectionDurationUs)}
					/>
					<CompactTimeBox label="Coverage" value={selectionCoverage} />
				</div>

				<MediaAnalysisSection
					asset={asset}
					frameTiming={frameTiming}
					primaryAudioTrack={primaryAudioTrack}
					primaryVideoTrack={primaryVideoTrack}
					selection={selection}
					selectionCoverage={selectionCoverage}
					selectionDurationUs={selectionDurationUs}
					sourceFileSize={sourceFileSize}
				/>
			</div>
		</section>
	);
});

function sourceAnalysisFactsForAsset(
	asset: ReadyMediaAsset,
	sourceFileSize: string,
): MediaAssetContextFact[] {
	return [
		{ label: "Asset identity", value: asset.id },
		{ label: "Duration", value: formatMediaTime(asset.durationUs) },
		{ label: "Size", value: sourceFileSize },
		{ label: "Type", value: formatContainerType(asset.provenance) },
	];
}

function videoAnalysisFactsForAsset(
	primaryVideoTrack: VideoMediaTrack | undefined,
	asset: ReadyMediaAsset,
	frameTiming: string,
): MediaAssetContextFact[] {
	return [
		{ label: "Video tracks", value: `${asset.tracks.video.length}` },
		{
			label: "Primary video",
			value: formatTrackLabel(primaryVideoTrack?.label, "Unnamed video track"),
		},
		{
			label: "Resolution",
			value: formatVideoResolution(primaryVideoTrack),
		},
		{
			label: "Aspect",
			value: formatAspectRatio(
				primaryVideoTrack?.width,
				primaryVideoTrack?.height,
			),
		},
		{ label: "Frame timing", value: frameTiming },
		{ label: "Codec", value: formatCodec(primaryVideoTrack?.codec) },
		bitrateFact(primaryVideoTrack),
	];
}

function audioAnalysisFactsForAsset(
	primaryAudioTrack: AudioMediaTrack | undefined,
	asset: ReadyMediaAsset,
): MediaAssetContextFact[] {
	if (!primaryAudioTrack) {
		return [
			{ label: "Audio tracks", value: `${asset.tracks.audio.length}` },
			{ label: "Primary audio", value: "None" },
		];
	}

	return [
		{ label: "Audio tracks", value: `${asset.tracks.audio.length}` },
		{
			label: "Primary audio",
			value: formatTrackLabel(primaryAudioTrack.label, "Unnamed audio track"),
		},
		{
			label: "Channels",
			value: formatAudioChannels(primaryAudioTrack.channels),
		},
		{
			label: "Sample rate",
			value: formatSampleRate(primaryAudioTrack.sampleRate),
		},
		{ label: "Codec", value: formatCodec(primaryAudioTrack.codec) },
		bitrateFact(primaryAudioTrack),
		{ label: "Language", value: formatLanguage(primaryAudioTrack.language) },
	];
}

function selectionAnalysisFacts(
	selection: Selection,
	durationUs: number,
	coverage: string,
): MediaAssetContextFact[] {
	return [
		{ label: "Selection start", value: formatMediaTime(selection.startUs) },
		{ label: "Selection end", value: formatMediaTime(selection.endUs) },
		{ label: "Selection duration", value: formatMediaTime(durationUs) },
		{ label: "Asset coverage", value: coverage },
	];
}

function SectionLabel({ children }: { children: ReactNode }) {
	return (
		<div className="mb-3 text-xs font-medium text-muted-foreground">
			{children}
		</div>
	);
}

function CompactMetric({ label, value }: { label: string; value: string }) {
	return (
		<div className="min-w-0">
			<div className="truncate leading-tight text-muted-foreground">
				{label}
			</div>
			<div className="truncate leading-tight text-foreground tabular-nums">
				{value}
			</div>
		</div>
	);
}

function CompactTrackRow({
	icon,
	label,
	meta,
}: {
	icon: PanelIconElement;
	label: string;
	meta: string;
}) {
	return (
		<div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2 py-1.5">
			<div className="text-muted-foreground">
				{cloneElement(icon, {
					"aria-hidden": true,
					className: "size-4",
				})}
			</div>
			<div className="min-w-0">
				<div className="truncate text-xs leading-tight font-medium text-foreground">
					{label}
				</div>
				<div className="truncate text-xs leading-tight text-muted-foreground">
					{meta}
				</div>
			</div>
		</div>
	);
}

function CompactTimeBox({
	ariaLabel,
	disabled = false,
	label,
	onCommit,
	scrub,
	value,
}: {
	ariaLabel?: string;
	disabled?: boolean;
	label: string;
	onCommit?: (rawValue: string) => void;
	scrub?: InlineScrubConfig;
	value: string;
}) {
	return (
		<div className="p-1.5">
			<div className="text-xs text-muted-foreground">{label}</div>
			{onCommit ? (
				<InlineEditableValue
					ariaLabel={ariaLabel ?? label}
					buttonClassName="-mx-1 max-w-full truncate text-xs"
					disabled={disabled}
					displayValue={value}
					inputClassName="-mx-1 w-full text-xs text-foreground"
					onCommit={onCommit}
					scrub={scrub}
				/>
			) : (
				<div className="truncate text-xs text-foreground tabular-nums">
					{value}
				</div>
			)}
		</div>
	);
}

function MediaAnalysisSection({
	asset,
	frameTiming,
	primaryAudioTrack,
	primaryVideoTrack,
	selection,
	selectionCoverage,
	selectionDurationUs,
	sourceFileSize,
}: {
	asset: ReadyMediaAsset;
	frameTiming: string;
	primaryAudioTrack: AudioMediaTrack | undefined;
	primaryVideoTrack: VideoMediaTrack | undefined;
	selection: Selection;
	selectionCoverage: string;
	selectionDurationUs: number;
	sourceFileSize: string;
}) {
	const [open, setOpen] = useState(false);
	const hasVideoTracks = asset.tracks.video.length > 0;
	const visibleGroups: AnalysisFactGroup[] = open
		? [
				{
					facts: sourceAnalysisFactsForAsset(asset, sourceFileSize),
					title: "Source context",
				},
				...(hasVideoTracks
					? [
							{
								facts: videoAnalysisFactsForAsset(
									primaryVideoTrack,
									asset,
									frameTiming,
								),
								title: "Video facts",
							},
							{
								facts: frameTimingAnalysisFacts(asset.frameTiming),
								title: "Frame timing analysis",
							},
						]
					: []),
				{
					facts: audioAnalysisFactsForAsset(primaryAudioTrack, asset),
					title: "Audio facts",
				},
				{
					facts: selectionAnalysisFacts(
						selection,
						selectionDurationUs,
						selectionCoverage,
					),
					title: "Selection facts",
				},
			].filter((group) => group.facts.length > 0)
		: [];

	return (
		<details
			aria-label="Media analysis"
			className="group mt-3 pb-1"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary className="flex min-h-8 cursor-pointer list-none items-center justify-between gap-2 rounded-t px-2 py-1.5 text-xs font-semibold text-muted-foreground transition-colors marker:hidden hover:bg-workbench-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-workbench-selected focus-visible:outline-none [&::-webkit-details-marker]:hidden">
				<span>Analysis</span>
				<ChevronRight
					aria-hidden="true"
					className="size-3 shrink-0 text-workbench-progress transition-transform group-open:rotate-90"
				/>
			</summary>
			{open ? (
				<div className="space-y-2 px-2 pb-2">
					{visibleGroups.map((group) => (
						<section aria-label={group.title} key={group.title}>
							<h3 className="mb-3 text-xs font-medium text-muted-foreground">
								{group.title}
							</h3>
							<dl className="grid gap-1 text-xs leading-4">
								{group.facts.map((fact) => (
									<div
										className="grid min-w-0 grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-2"
										key={`${group.title}-${fact.label}`}
									>
										<dt className="min-w-0 truncate text-muted-foreground">
											{fact.label}
										</dt>
										<dd
											className="min-w-0 text-right [overflow-wrap:anywhere] break-words text-foreground tabular-nums"
											title={fact.value}
										>
											{fact.value}
										</dd>
									</div>
								))}
							</dl>
						</section>
					))}
				</div>
			) : null}
		</details>
	);
}

function formatAssetCodecSummary(asset: ReadyMediaAsset): string {
	const audioCodec = formatCodec(asset.tracks.audio[0]?.codec);
	if (asset.tracks.video.length === 0 && asset.tracks.audio.length > 0) {
		return audioCodec.toUpperCase();
	}
	const videoCodec = formatCodec(asset.tracks.video[0]?.codec);

	return `${videoCodec.toUpperCase()} / ${audioCodec.toUpperCase()}`;
}

function formatVideoTrackMeta(
	track: ReadyMediaAsset["tracks"]["video"][number],
): string {
	return formatVideoResolution(track, " x ", "Resolution unknown");
}

function formatAudioTrackMeta(
	track: ReadyMediaAsset["tracks"]["audio"][number],
): string {
	const facts = [
		formatAudioChannels(track.channels),
		formatSampleRate(track.sampleRate),
	].filter((fact) => fact !== "Unknown");

	return facts.length > 0 ? facts.join(", ") : "Audio track";
}

function formatAudioChannels(channels?: number): string {
	if (!channels || channels <= 0) {
		return "Unknown";
	}

	if (channels === 1) {
		return "Mono";
	}

	if (channels === 2) {
		return "Stereo";
	}

	return `${channels} channels`;
}

function formatSelectionCoverage(
	selectionDurationUs: number,
	assetDurationUs: number,
): string {
	const coveragePercent =
		assetDurationUs > 0 ? (selectionDurationUs / assetDurationUs) * 100 : 0;

	return `${formatNumber(coveragePercent)}%`;
}

function formatNumber(value: number): string {
	if (Number.isInteger(value)) {
		return `${value}`;
	}

	return value.toFixed(2).replace(/\.?0+$/, "");
}

function formatFrameTiming(asset: ReadyMediaAsset): string {
	const { analysis, fps, source } = asset.frameTiming;
	const rate = `${formatNumber(fps)} fps`;
	if (!analysis) return `${rate} fallback`;
	if (source === "estimated") return `${rate} estimated`;
	return analysis.frameRateIsConstant ? rate : `${rate} · variable`;
}

function frameTimingAnalysisFacts(
	timing: FrameTiming,
): MediaAssetContextFact[] {
	if (timing.analysis === null) {
		return [
			{ label: "Frame timing", value: "30 fps fallback; analysis unavailable" },
			{
				label: "Reason",
				value: timing.reason,
			},
		];
	}
	const { analysis } = timing;

	return [
		{
			label: "Underlying rate",
			value:
				analysis.underlyingFrameRate === null
					? "Not detected"
					: `${formatNumber(analysis.underlyingFrameRate)} fps detected`,
		},
		{
			label: "Frame spacing",
			value: analysis.frameRateIsConstant
				? "Constant in probe"
				: "Variable in probe",
		},
		{
			label: "Sample coverage",
			value: `${analysis.probedPacketCount} packets (${analysis.probedPacketCount < 256 ? "limited; " : ""}target 256)`,
		},
		{
			label: "Observed rates",
			value: `${formatNumber(analysis.minFrameRate)}–${formatNumber(analysis.maxFrameRate)} fps`,
		},
		{
			label: "Average / median",
			value: `${formatNumber(analysis.averageFrameRate)} / ${formatNumber(analysis.medianFrameRate)} fps`,
		},
		...(timing.source === "estimated"
			? [{ label: "Estimate", value: timing.reason }]
			: []),
		{
			label: "Scope",
			value: "Sampled timestamps; whole-file timing may differ.",
		},
		{
			label: "Frame stepping",
			value: "Nominal time steps; variable spacing may skip or repeat frames.",
		},
	];
}

function formatFileSize(bytes: number): string {
	if (bytes <= 0) {
		return "0 B";
	}

	const units = ["B", "KB", "MB", "GB", "TB"];
	const unitIndex = Math.min(
		units.length - 1,
		Math.floor(Math.log(bytes) / Math.log(1024)),
	);
	const value = bytes / 1024 ** unitIndex;

	return `${formatNumber(value)} ${units[unitIndex]}`;
}

function formatContainerType(
	provenance: ReadyMediaAsset["provenance"],
): string {
	const mimeSubtype = provenance.mimeType?.split("/")[1]?.trim();

	if (mimeSubtype) {
		return mimeSubtype.toUpperCase();
	}

	const lastDotIndex = provenance.fileName.lastIndexOf(".");
	const extension =
		lastDotIndex > 0 && lastDotIndex < provenance.fileName.length - 1
			? provenance.fileName.slice(lastDotIndex + 1)
			: undefined;

	return extension ? extension.toUpperCase() : "Unknown";
}

function formatVideoResolution(
	track: VideoMediaTrack | undefined,
	separator = "x",
	fallback = "Unknown",
): string {
	if (!track?.width || !track.height) {
		return fallback;
	}

	return `${track.width}${separator}${track.height}`;
}

function formatAspectRatio(width?: number, height?: number): string {
	if (!width || !height) {
		return "Unknown";
	}

	const divisor = greatestCommonDivisor(width, height);

	return `${width / divisor}:${height / divisor}`;
}

function formatSampleRate(sampleRate?: number): string {
	if (!sampleRate || sampleRate <= 0) {
		return "Unknown";
	}

	return sampleRate >= 1_000
		? `${formatNumber(sampleRate / 1_000)} kHz`
		: `${sampleRate} Hz`;
}

function bitrateFact(track?: MediaTrackBitrate): MediaAssetContextFact {
	const kind = track?.bitrateKind;
	return {
		label:
			kind === "average"
				? "Average bitrate"
				: kind === "peak"
					? "Peak bitrate"
					: "Bitrate",
		value: formatBitrate(track?.bitrate),
	};
}

function formatBitrate(bitrate?: number): string {
	if (!bitrate || !Number.isFinite(bitrate) || bitrate <= 0) {
		return "Unknown";
	}

	return bitrate >= 1_000_000
		? `${formatNumber(bitrate / 1_000_000)} Mb/s`
		: `${formatNumber(bitrate / 1_000)} kb/s`;
}

function formatCodec(codec?: string, fallback = "Unknown"): string {
	return codec?.trim() || fallback;
}

function formatLanguage(language?: string): string {
	const normalizedLanguage = language?.trim();

	if (!normalizedLanguage || normalizedLanguage.toLowerCase() === "und") {
		return "Unknown";
	}

	return normalizedLanguage;
}

function formatTrackLabel(label: string | undefined, fallback: string): string {
	return label?.trim() || fallback;
}

function greatestCommonDivisor(first: number, second: number): number {
	let a = Math.abs(first);
	let b = Math.abs(second);

	while (b !== 0) {
		const next = b;
		b = a % b;
		a = next;
	}

	return a || 1;
}
