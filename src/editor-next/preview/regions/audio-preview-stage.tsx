import { AudioLines } from "lucide-react";
import { memo, useSyncExternalStore } from "react";
import type {
	AudioMediaTrack,
	MediaTimeUs,
	ReadyMediaAsset,
} from "@/editor-core/model";
import {
	PreviewLevelMeter,
	type PreviewLevelMeterChannel,
	type PreviewLevelMeterState,
} from "../../audio/meters/preview-level-meter";
import { previewPeakMeterVisualRange } from "../../audio/meters/preview-level-meter.constants";
import type { LivePreviewMeteringCombinedState } from "../../audio/meters/preview-metering-live";
import { usePreviewMeteringDisplay } from "../../audio/meters/preview-metering-provider";
import { formatMediaTime } from "../../media-time/format/media-time-presentation";

export type AudioPreviewStageProps = {
	asset: ReadyMediaAsset;
	getPlayheadUs: () => MediaTimeUs;
	isPlaying: boolean;
	subscribePlayheadUs: (listener: () => void) => () => void;
};

const STAGE_METER_SCALE_TICKS = [-90, -48, -20, -9, 0] as const;

export const AudioPreviewStage = memo(function AudioPreviewStage({
	asset,
	getPlayheadUs,
	isPlaying,
	subscribePlayheadUs,
}: AudioPreviewStageProps) {
	const playheadUs = useSyncExternalStore(
		subscribePlayheadUs,
		getPlayheadUs,
		getPlayheadUs,
	);
	const livePreviewMetering = usePreviewMeteringDisplay();
	const primaryAudioTrack = asset.tracks.audio[0];
	const meterDisplay = createStageMasterMeterDisplay({
		controlled: Boolean(livePreviewMetering),
		state: livePreviewMetering?.combinedState,
	});
	const specs = buildAudioSpecs(asset, primaryAudioTrack);
	const peakReadout = formatMasterPeakReadout(meterDisplay);

	return (
		<section
			aria-label="Preview viewer surface"
			className="cinema-viewer-surface"
		>
			<section
				aria-label={`Audio preview stage for ${asset.label}`}
				className="flex w-full max-w-2xl min-w-0 flex-col gap-5 rounded-md border border-workbench-border bg-workbench-lane/65 px-6 py-5"
				data-testid="audio-preview-stage"
			>
				<header className="flex min-w-0 items-start justify-between gap-4">
					<div className="flex min-w-0 items-center gap-3">
						<div className="flex size-9 shrink-0 items-center justify-center rounded border border-workbench-border bg-workbench-viewer text-workbench-selected">
							<AudioLines aria-hidden="true" className="size-4" />
						</div>
						<div className="min-w-0">
							<h2
								className="truncate text-sm font-medium text-foreground"
								title={asset.label}
							>
								{asset.label}
							</h2>
							<p className="mt-0.5 truncate text-[11px] text-muted-foreground tabular-nums">
								{specs.join(" · ")}
							</p>
						</div>
					</div>
					<span
						className="inline-flex shrink-0 items-center gap-1.5 rounded-sm border border-workbench-border bg-workbench-viewer px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
						data-playing={isPlaying ? "true" : "false"}
					>
						<span
							aria-hidden="true"
							className={
								isPlaying
									? "size-1.5 rounded-full bg-workbench-selected"
									: "size-1.5 rounded-full bg-workbench-border-strong"
							}
						/>
						{isPlaying ? "Playing" : "Paused"}
					</span>
				</header>

				<div className="flex flex-wrap items-baseline justify-between gap-2 rounded-sm border border-workbench-border bg-workbench-viewer px-4 py-3">
					<div
						aria-label="Audio stage playhead timecode"
						className="font-mono text-3xl font-medium tracking-tight text-foreground tabular-nums sm:text-4xl"
						data-testid="audio-stage-timecode"
					>
						{formatMediaTime(playheadUs)}
					</div>
					<div className="font-mono text-xs text-muted-foreground tabular-nums">
						/ {formatMediaTime(asset.durationUs)}
					</div>
				</div>

				<div className="grid min-w-0 gap-1.5">
					<div className="flex items-center justify-between gap-2 text-[11px]">
						<span className="font-medium text-muted-foreground">
							Master peak
						</span>
						<span
							className="font-mono text-[11px] text-muted-foreground tabular-nums"
							data-testid="audio-stage-master-peak"
						>
							{peakReadout}
						</span>
					</div>
					<PreviewLevelMeter
						channels={meterDisplay.channels}
						label="Audio stage master meter"
						message={meterDisplay.message}
						orientation="horizontal"
						showChannelLabels
						showTickLabels={false}
						state={meterDisplay.state}
					/>
					{meterDisplay.state === "ready" ? (
						<div aria-hidden="true" className="pr-1 pl-14">
							<div className="relative h-3.5 font-mono text-[9px] text-muted-foreground/75 tabular-nums">
								{STAGE_METER_SCALE_TICKS.map((tick) => (
									<span
										className={
											tick === previewPeakMeterVisualRange.floorDb
												? "absolute top-0 left-0"
												: tick === previewPeakMeterVisualRange.ceilingDb
													? "absolute top-0 right-0"
													: "absolute top-0 -translate-x-1/2"
										}
										key={tick}
										style={
											tick === previewPeakMeterVisualRange.floorDb ||
											tick === previewPeakMeterVisualRange.ceilingDb
												? undefined
												: { left: `${percentForDb(tick)}%` }
										}
									>
										{tick === 0 ? "0 dBFS" : String(tick)}
									</span>
								))}
							</div>
						</div>
					) : null}
				</div>
			</section>
		</section>
	);
});

function buildAudioSpecs(
	asset: ReadyMediaAsset,
	primaryTrack: AudioMediaTrack | undefined,
): string[] {
	const specs: string[] = [];
	if (primaryTrack?.codec) {
		specs.push(primaryTrack.codec.toUpperCase());
	}
	if (primaryTrack?.sampleRate && primaryTrack.sampleRate > 0) {
		specs.push(formatSampleRate(primaryTrack.sampleRate));
	}
	if (primaryTrack?.channels && primaryTrack.channels > 0) {
		specs.push(formatChannels(primaryTrack.channels));
	}
	if (asset.tracks.audio.length > 1) {
		specs.push(`${asset.tracks.audio.length} tracks`);
	}
	specs.push(formatMediaTime(asset.durationUs));
	return specs;
}

function formatSampleRate(sampleRate: number): string {
	if (sampleRate >= 1_000) {
		const khz = sampleRate / 1_000;
		const formatted = Number.isInteger(khz)
			? String(khz)
			: khz.toFixed(1).replace(/\.0$/, "");
		return `${formatted} kHz`;
	}
	return `${sampleRate} Hz`;
}

function formatChannels(channels: number): string {
	if (channels === 1) return "Mono";
	if (channels === 2) return "Stereo";
	return `${channels} ch`;
}

function percentForDb(db: number): number {
	const { ceilingDb, floorDb } = previewPeakMeterVisualRange;
	const clamped = Math.min(Math.max(db, floorDb), ceilingDb);
	return ((clamped - floorDb) / (ceilingDb - floorDb)) * 100;
}

function createStageMasterMeterDisplay({
	controlled,
	state,
}: {
	controlled: boolean;
	state?: LivePreviewMeteringCombinedState;
}): {
	channels: PreviewLevelMeterChannel[];
	message?: string;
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
			state: "preparing",
			statusLabel: "Preparing",
		};
	}

	if (state.status === "unavailable") {
		return {
			channels: [],
			message: state.reason ?? "Output meter unavailable",
			state: "unavailable",
			statusLabel: "Unavailable",
		};
	}

	return {
		channels: state.channels,
		state: "ready",
		statusLabel: state.partial ? "Partial" : "Ready",
	};
}

function formatMasterPeakReadout(meterDisplay: {
	channels: PreviewLevelMeterChannel[];
	state: PreviewLevelMeterState;
	statusLabel: string;
}): string {
	if (meterDisplay.state !== "ready") {
		return meterDisplay.statusLabel;
	}
	const finitePeaks = meterDisplay.channels
		.map((channel) => channel.peakDb)
		.filter((peak) => Number.isFinite(peak));
	if (finitePeaks.length === 0) {
		return "−∞ dBFS";
	}
	const maxPeak = Math.max(...finitePeaks);
	if (maxPeak <= previewPeakMeterVisualRange.floorDb) {
		return "−∞ dBFS";
	}
	const formatted = maxPeak.toFixed(1);
	return `${formatted === "-0.0" ? "0.0" : formatted} dBFS`;
}
