import {
	AudioLines,
	Headphones,
	RefreshCcw,
	Volume2,
	VolumeX,
} from "lucide-react";
import { memo, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { InlineEditableValue } from "@/components/ui/inline-editable-value";
import {
	DEFAULT_AUDIO_TRACK_VOLUME_PERCENT,
	MAX_AUDIO_TRACK_VOLUME_PERCENT,
	createDefaultAudioMix,
	createDefaultAudioMixTrackDecision,
	normalizeAudioTrackVolumePercent,
} from "@/editor-core/audio-mix";
import type {
	AudioMediaTrack,
	AudioMix,
	AudioTrackChannelMode,
	ReadyMediaAsset,
} from "@/editor-core/model";
import { usePreviewAudioMonitoring } from "../engine/preview-audio-monitoring-provider";
import {
	PreviewLevelMeter,
	type PreviewLevelMeterChannel,
	type PreviewLevelMeterState,
} from "../meters/preview-level-meter";
import type {
	LivePreviewMeteringCombinedState,
	LivePreviewMeteringTrackState,
} from "../meters/preview-metering-live";
import { usePreviewMeteringDisplay } from "../meters/preview-metering-provider";

export type AudioPanelProps = {
	asset: Pick<ReadyMediaAsset, "tracks">;
	audioEditingDisabled?: boolean;
	audioMix?: AudioMix;
	onAudioTrackChannelModeChange?: (
		trackId: string,
		channelMode: AudioTrackChannelMode,
	) => void;
	onAudioTrackIncludedChange?: (trackId: string, include: boolean) => void;
	onAudioTrackVolumePercentChange?: (
		trackId: string,
		volumePercent: number,
	) => void;
};

const AUDIO_CHANNEL_MODE_OPTIONS: Array<{
	label: string;
	value: AudioTrackChannelMode;
}> = [
	{ label: "Auto-fix quiet side", value: "auto-one-sided-stereo" },
	{ label: "Keep as recorded", value: "preserve" },
	{ label: "Center left-side audio", value: "use-left-as-mono" },
	{ label: "Center right-side audio", value: "use-right-as-mono" },
	{ label: "Center both sides", value: "average-to-mono" },
];

export const AudioPanel = memo(function AudioPanel({
	asset,
	audioEditingDisabled = false,
	audioMix: providedAudioMix,
	onAudioTrackChannelModeChange,
	onAudioTrackIncludedChange,
	onAudioTrackVolumePercentChange,
}: AudioPanelProps) {
	const { soloedAudioTrackId, toggleSoloedAudioTrack } =
		usePreviewAudioMonitoring();
	const defaultAudioMix = useMemo(() => createDefaultAudioMix(asset), [asset]);
	const audioMix = providedAudioMix ?? defaultAudioMix;
	const audioTracks = asset.tracks.audio;
	const livePreviewMetering = usePreviewMeteringDisplay();
	const hasAutomaticChannelMode = audioTracks.some(
		(track) =>
			audioMix.tracks[track.id]?.channelMode === "auto-one-sided-stereo",
	);

	return (
		<section
			aria-label="Audio panel"
			className="flex h-full min-h-0 max-w-full min-w-0 flex-col overflow-hidden rounded-md border border-workbench-border bg-workbench-inspector xl:rounded-none xl:border-0"
		>
			<div className="flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain px-2 py-2">
				{hasAutomaticChannelMode ? (
					<p className="mb-3 shrink-0 text-xs leading-5 text-muted-foreground">
						Auto-fix quiet side is approximate in Preview: it checks short
						passages. Export analyzes the full Selection, so stereo placement
						may differ. Choose an explicit channel mode for consistent
						placement.
					</p>
				) : null}
				{audioTracks.length === 0 ? (
					<AudioEmptyState />
				) : (
					<div
						aria-label="Audio channel strip bank"
						className="flex h-96 min-h-48 w-max shrink items-stretch overflow-hidden rounded border border-workbench-border bg-workbench-viewer/35"
					>
						{audioTracks.map((track, index) => (
							<AudioTrackStrip
								audioEditingDisabled={audioEditingDisabled}
								decision={
									audioMix.tracks[track.id] ??
									createDefaultAudioMixTrackDecision(track)
								}
								index={index}
								key={track.id}
								onAudioTrackChannelModeChange={onAudioTrackChannelModeChange}
								onAudioTrackIncludedChange={onAudioTrackIncludedChange}
								onAudioTrackVolumePercentChange={
									onAudioTrackVolumePercentChange
								}
								onPreviewMeteringRetry={livePreviewMetering?.retryTrack}
								onPreviewSoloToggle={toggleSoloedAudioTrack}
								previewMeteringControlled={Boolean(livePreviewMetering)}
								previewMeteringState={
									livePreviewMetering?.trackStates[track.id]
								}
								soloActive={soloedAudioTrackId === track.id}
								track={track}
							/>
						))}
						<CombinedPreviewStrip
							previewMeteringControlled={Boolean(livePreviewMetering)}
							previewMeteringState={livePreviewMetering?.combinedState}
						/>
					</div>
				)}
			</div>
		</section>
	);
});

function AudioTrackStrip({
	audioEditingDisabled,
	decision,
	index,
	onAudioTrackChannelModeChange,
	onAudioTrackIncludedChange,
	onAudioTrackVolumePercentChange,
	onPreviewMeteringRetry,
	onPreviewSoloToggle,
	previewMeteringControlled,
	previewMeteringState,
	soloActive,
	track,
}: {
	audioEditingDisabled: boolean;
	decision: AudioMix["tracks"][string];
	index: number;
	onAudioTrackChannelModeChange?: (
		trackId: string,
		channelMode: AudioTrackChannelMode,
	) => void;
	onAudioTrackIncludedChange?: (trackId: string, include: boolean) => void;
	onAudioTrackVolumePercentChange?: (
		trackId: string,
		volumePercent: number,
	) => void;
	onPreviewMeteringRetry?: (trackId: string) => void;
	onPreviewSoloToggle: (trackId: string) => void;
	previewMeteringControlled: boolean;
	previewMeteringState?: LivePreviewMeteringTrackState;
	soloActive: boolean;
	track: AudioMediaTrack;
}) {
	const label = track.label ?? `Audio ${index + 1}`;
	const audioIncluded = decision.include;
	const volumePercent = normalizeAudioTrackVolumePercent(
		decision.volumePercent,
	);
	const isBoosted = volumePercent > DEFAULT_AUDIO_TRACK_VOLUME_PERCENT;
	const volumeDisabled =
		audioEditingDisabled || !onAudioTrackVolumePercentChange;
	const resetVolumeToUnity = () => {
		if (volumeDisabled) return;
		onAudioTrackVolumePercentChange?.(
			track.id,
			DEFAULT_AUDIO_TRACK_VOLUME_PERCENT,
		);
	};
	const meterDisplay = createTrackMeterDisplay({
		controlled: previewMeteringControlled,
		excluded: !audioIncluded && !soloActive,
		state: previewMeteringState,
	});

	return (
		<section
			aria-label={`Audio track strip ${label}`}
			className={`grid min-h-0 w-40 shrink-0 grid-rows-[auto_minmax(0,1fr)_auto_auto] gap-2 border-r border-workbench-border bg-workbench-lane px-2 py-2 ${
				meterDisplay.excluded ? "opacity-70" : ""
			}`}
			data-preview-meter-excluded={meterDisplay.excluded ? "true" : undefined}
		>
			<div className="grid min-w-0 gap-1">
				<div className="flex min-w-0 items-center justify-between gap-2">
					<span className="truncate text-xs font-medium text-foreground">
						{label}
					</span>
					<MeterStatusBadge statusLabel={meterDisplay.statusLabel} />
				</div>
				<div className="truncate text-[10px] leading-tight text-muted-foreground">
					{formatAudioTrackMeta(track)}
				</div>
			</div>
			<div className="grid min-h-0 min-w-0 grid-cols-[2.75rem_4.25rem] justify-center gap-2">
				<div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] justify-items-center gap-1 rounded-sm border border-workbench-border bg-workbench-viewer px-1 py-1.5">
					<InlineEditableValue
						ariaLabel={`${label} track volume value`}
						buttonClassName={`px-0.5 text-center text-[10px] whitespace-nowrap tabular-nums ${
							isBoosted ? "font-medium text-workbench-selected" : ""
						}`}
						disabled={volumeDisabled}
						displayValue={`${volumePercent}%`}
						editValue={String(volumePercent)}
						inputClassName="w-9 px-0.5 text-center text-[10px] text-foreground tabular-nums"
						inputMode="numeric"
						onCommit={(rawValue) => {
							const trimmed = rawValue.trim().replace(/%$/, "").trim();
							if (!trimmed) return;
							const parsed = Number.parseFloat(trimmed);
							if (!Number.isFinite(parsed)) return;
							onAudioTrackVolumePercentChange?.(
								track.id,
								normalizeAudioTrackVolumePercent(parsed),
							);
						}}
						scrub={
							onAudioTrackVolumePercentChange
								? {
										coarseStep: 5,
										defaultValue: DEFAULT_AUDIO_TRACK_VOLUME_PERCENT,
										finePixelsPerStep: 10,
										fineStep: 1,
										formatValue: (value) => String(Math.round(value)),
										max: MAX_AUDIO_TRACK_VOLUME_PERCENT,
										min: 0,
										onScrubChange: (nextVolume) => {
											onAudioTrackVolumePercentChange(
												track.id,
												normalizeAudioTrackVolumePercent(nextVolume),
											);
										},
										parseValue: (rawValue) => {
											const trimmed = rawValue.trim().replace(/%$/, "").trim();
											if (!trimmed) return null;
											const parsed = Number.parseFloat(trimmed);
											return Number.isFinite(parsed) ? parsed : null;
										},
										pixelsPerStep: 3,
										step: 1,
										value: volumePercent,
									}
								: undefined
						}
					/>
					<div className="relative flex h-full min-h-0 w-full items-center justify-center">
						<span
							aria-hidden="true"
							className={`pointer-events-none absolute inset-x-0.5 top-1/2 h-px -translate-y-1/2 ${
								volumePercent === DEFAULT_AUDIO_TRACK_VOLUME_PERCENT
									? "bg-workbench-selected"
									: "bg-workbench-border-strong"
							}`}
							data-testid="track-volume-unity-detent"
						/>
						<input
							aria-label={`${label} track volume`}
							aria-valuetext={`${volumePercent}%`}
							className="relative z-10 h-full min-h-0 w-5 [accent-color:var(--workbench-border-strong)] [writing-mode:vertical-lr]"
							disabled={volumeDisabled}
							max={MAX_AUDIO_TRACK_VOLUME_PERCENT}
							min={0}
							onChange={(event) => {
								onAudioTrackVolumePercentChange?.(
									track.id,
									Number.parseInt(event.currentTarget.value, 10),
								);
							}}
							onDoubleClick={resetVolumeToUnity}
							style={{ direction: "rtl" }}
							title="Double-click to reset to 100%"
							type="range"
							value={volumePercent}
						/>
					</div>
					<button
						aria-label={`Reset ${label} track volume to 100%`}
						className={`rounded-sm px-1 py-0.5 font-mono text-[9px] leading-none tabular-nums transition-colors ${
							volumePercent === DEFAULT_AUDIO_TRACK_VOLUME_PERCENT
								? "text-muted-foreground/60"
								: "text-workbench-selected hover:bg-workbench-hover"
						} disabled:pointer-events-none disabled:opacity-50`}
						disabled={volumeDisabled}
						onClick={resetVolumeToUnity}
						title="Reset to 100% unity"
						type="button"
					>
						100%
					</button>
				</div>
				<div className="min-h-0 min-w-0">
					<PreviewLevelMeter
						channelWidthRem={0.7}
						channels={meterDisplay.channels}
						label={`${label} preview meter`}
						message={meterDisplay.message}
						showChannelLabels={false}
						state={meterDisplay.state}
					/>
				</div>
			</div>
			<div className="grid min-w-0 gap-1">
				{meterDisplay.retryStatus && onPreviewMeteringRetry ? (
					<Button
						aria-busy={meterDisplay.retryStatus === "retrying"}
						aria-label={`Retry ${label} preview meter`}
						className="h-6 rounded border-workbench-border bg-workbench-viewer px-1.5 text-[10px] text-muted-foreground hover:bg-workbench-hover"
						disabled={meterDisplay.retryStatus === "retrying"}
						onClick={() => {
							onPreviewMeteringRetry(track.id);
						}}
						size="sm"
						type="button"
						variant="outline"
					>
						<RefreshCcw data-icon="inline-start" />
						{meterDisplay.retryStatus === "retrying" ? "Retrying…" : "Retry"}
					</Button>
				) : null}
				{meterDisplay.reason ? (
					<span className="min-w-0 truncate text-center text-[10px] leading-4 text-muted-foreground">
						{meterDisplay.reason}
					</span>
				) : null}
			</div>
			<AudioTrackControls
				audioEditingDisabled={audioEditingDisabled}
				audioIncluded={audioIncluded}
				channelMode={decision.channelMode}
				label={label}
				onAudioTrackChannelModeChange={onAudioTrackChannelModeChange}
				onAudioTrackIncludedChange={onAudioTrackIncludedChange}
				onPreviewSoloToggle={onPreviewSoloToggle}
				soloActive={soloActive}
				trackId={track.id}
			/>
		</section>
	);
}

const AudioTrackControls = memo(function AudioTrackControls({
	audioEditingDisabled,
	audioIncluded,
	channelMode,
	label,
	onAudioTrackChannelModeChange,
	onAudioTrackIncludedChange,
	onPreviewSoloToggle,
	soloActive,
	trackId,
}: {
	audioEditingDisabled: boolean;
	audioIncluded: boolean;
	channelMode: AudioTrackChannelMode;
	label: string;
	onAudioTrackChannelModeChange?: (
		trackId: string,
		channelMode: AudioTrackChannelMode,
	) => void;
	onAudioTrackIncludedChange?: (trackId: string, include: boolean) => void;
	onPreviewSoloToggle: (trackId: string) => void;
	soloActive: boolean;
	trackId: string;
}) {
	return (
		<div
			aria-label={`${label} audio controls`}
			className="grid min-w-0 gap-1.5"
		>
			<label className="grid min-w-0 gap-1">
				<span className="sr-only">{label} channel handling</span>
				<select
					aria-label={`${label} channel handling`}
					className="h-7 w-full min-w-0 truncate rounded border border-workbench-border bg-workbench-viewer px-1 text-[10px] text-workbench-lane-foreground outline-none hover:bg-workbench-hover focus:border-workbench-progress"
					disabled={audioEditingDisabled || !onAudioTrackChannelModeChange}
					onChange={(event) => {
						onAudioTrackChannelModeChange?.(
							trackId,
							event.currentTarget.value as AudioTrackChannelMode,
						);
					}}
					value={channelMode}
				>
					{AUDIO_CHANNEL_MODE_OPTIONS.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
			</label>
			<div className="grid grid-cols-2 gap-1">
				<Button
					aria-label={
						audioIncluded
							? `Exclude ${label} from output`
							: `Include ${label} in output`
					}
					aria-pressed={audioIncluded}
					className={`h-7 min-w-0 justify-center rounded border-workbench-border bg-workbench-viewer px-1 text-[10px] hover:bg-workbench-hover ${
						audioIncluded
							? "text-workbench-lane-foreground"
							: "text-muted-foreground"
					}`}
					disabled={audioEditingDisabled || !onAudioTrackIncludedChange}
					onClick={() => {
						onAudioTrackIncludedChange?.(trackId, !audioIncluded);
					}}
					size="sm"
					title={audioIncluded ? "Output included" : "Output excluded"}
					type="button"
					variant="outline"
				>
					{audioIncluded ? (
						<Volume2 aria-hidden="true" className="size-3" />
					) : (
						<VolumeX aria-hidden="true" className="size-3" />
					)}
					<span className="sr-only">
						{audioIncluded ? "Output included" : "Output excluded"}
					</span>
				</Button>
				<Button
					aria-label={
						soloActive
							? `Clear ${label} preview solo`
							: `Solo ${label} for preview`
					}
					aria-pressed={soloActive}
					className={`h-7 min-w-0 justify-center rounded border-workbench-border bg-workbench-viewer px-1 text-[10px] hover:bg-workbench-hover ${
						soloActive
							? "border-workbench-progress/50 bg-workbench-progress/15 text-workbench-progress"
							: "text-muted-foreground"
					}`}
					onClick={() => {
						onPreviewSoloToggle(trackId);
					}}
					size="sm"
					title={soloActive ? "Clear preview solo" : "Preview solo"}
					type="button"
					variant="outline"
				>
					<Headphones aria-hidden="true" className="size-3" />
					<span className="sr-only">Preview solo</span>
				</Button>
			</div>
		</div>
	);
});

function CombinedPreviewStrip({
	previewMeteringControlled,
	previewMeteringState,
}: {
	previewMeteringControlled: boolean;
	previewMeteringState?: LivePreviewMeteringCombinedState;
}) {
	const meterDisplay = createCombinedMeterDisplay({
		controlled: previewMeteringControlled,
		state: previewMeteringState,
	});

	return (
		<section
			aria-label="Master strip"
			className="grid min-h-0 w-28 shrink-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-2 border-r border-workbench-border-strong bg-workbench-lane-alt px-2 py-2"
		>
			<div className="grid min-w-0 gap-1">
				<div className="flex min-w-0 items-center justify-between gap-2">
					<span className="truncate text-xs font-medium text-foreground">
						Master
					</span>
					<MeterStatusBadge statusLabel={meterDisplay.statusLabel} />
				</div>
				<div className="truncate text-[10px] leading-tight text-muted-foreground">
					Monitored output
				</div>
			</div>
			<div className="mx-auto min-h-0 w-16">
				<PreviewLevelMeter
					channelWidthRem={0.7}
					channels={meterDisplay.channels}
					label="Master output meter"
					message={meterDisplay.message}
					showChannelLabels={false}
					state={meterDisplay.state}
				/>
			</div>
			<div className="grid min-w-0 gap-1">
				{meterDisplay.reason ? (
					<span className="min-w-0 truncate text-center text-[10px] leading-4 text-muted-foreground">
						{meterDisplay.reason}
					</span>
				) : null}
			</div>
		</section>
	);
}

function MeterStatusBadge({ statusLabel }: { statusLabel: string }) {
	if (statusLabel === "Ready") {
		return null;
	}

	return (
		<span className="rounded-sm border border-workbench-border bg-workbench-viewer px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground">
			{statusLabel}
		</span>
	);
}

function AudioEmptyState() {
	return (
		<div className="grid min-h-36 place-items-center rounded border border-dashed border-workbench-border-strong bg-workbench-lane p-4 text-center">
			<div className="grid max-w-56 justify-items-center gap-2">
				<div className="flex size-8 items-center justify-center rounded border border-workbench-border bg-workbench-viewer text-workbench-progress">
					<AudioLines aria-hidden="true" className="size-4" />
				</div>
				<div className="text-sm font-medium text-foreground">
					No audio tracks
				</div>
				<p className="text-xs leading-5 text-muted-foreground">
					This media asset has no audio tracks available for preview monitoring.
				</p>
			</div>
		</div>
	);
}

function formatAudioTrackMeta(track: AudioMediaTrack): string {
	const parts = [
		track.codec ? track.codec.toUpperCase() : "Codec unknown",
		formatChannels(track.channels),
		track.language,
	].filter((part): part is string => Boolean(part));

	return parts.join(" / ");
}

function formatChannels(channels: number | undefined): string {
	if (typeof channels !== "number") {
		return "Channel layout unknown";
	}

	return channels === 1 ? "1 channel" : `${channels} channels`;
}

function createTrackMeterDisplay({
	controlled,
	excluded,
	state,
}: {
	controlled: boolean;
	excluded: boolean;
	state?: LivePreviewMeteringTrackState;
}): {
	channels: PreviewLevelMeterChannel[];
	excluded: boolean;
	message?: string;
	reason?: string;
	retryStatus?: "available" | "retrying";
	state: PreviewLevelMeterState;
	statusLabel: string;
} {
	if (!controlled) {
		return {
			channels: [],
			excluded,
			message: "Meter unavailable",
			state: "unavailable",
			statusLabel: "Unavailable",
		};
	}

	if (!state || state.status === "preparing") {
		return {
			channels: [],
			excluded: false,
			message: "Preparing preview meters",
			state: "preparing",
			statusLabel: "Preparing",
		};
	}

	if (state.status === "unavailable") {
		return {
			channels: [],
			excluded: false,
			message: "Meter unavailable",
			reason: state.reason,
			retryStatus: state.retryStatus,
			state: "unavailable",
			statusLabel: "Unavailable",
		};
	}

	return {
		channels: state.channels,
		excluded,
		state: "ready",
		statusLabel: excluded ? "Excluded" : "Ready",
	};
}

function createCombinedMeterDisplay({
	controlled,
	state,
}: {
	controlled: boolean;
	state?: LivePreviewMeteringCombinedState;
}): {
	channels: PreviewLevelMeterChannel[];
	message?: string;
	reason?: string;
	state: PreviewLevelMeterState;
	statusLabel: string;
} {
	if (!controlled) {
		return {
			channels: [],
			message: "Output meter unavailable",
			state: "unavailable",
			statusLabel: "Unavailable",
		};
	}

	if (!state || state.status === "preparing") {
		return {
			channels: [],
			message: state?.reason ?? "Preparing monitored output",
			reason: state?.reason,
			state: "preparing",
			statusLabel: "Preparing",
		};
	}

	if (state.status === "unavailable") {
		return {
			channels: [],
			message: "Output meter unavailable",
			reason: state.reason,
			state: "unavailable",
			statusLabel: "Unavailable",
		};
	}

	return {
		channels: state.channels,
		reason: state.reason,
		state: "ready",
		statusLabel: state.partial ? "Partial" : "Ready",
	};
}
