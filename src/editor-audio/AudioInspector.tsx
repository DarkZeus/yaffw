import { AlertTriangle, Lock, LockOpen } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { InlineEditableValue } from "@/components/ui/inline-editable-value";
import { Input } from "@/components/ui/input";
import {
	type AudioClip,
	type AudioClipFadeCurve,
	type AudioCrossfade,
	type AudioFadeCurve,
	type AudioSession,
	type AudioTimeRange,
	type AudioTrack,
	CLIP_GAIN_MAX_DB,
	CLIP_GAIN_MIN_DB,
	MIN_CROSSFADE_DURATION_US,
	TRACK_LEVEL_MAX_DB,
	TRACK_LEVEL_MIN_DB,
	clipEndUs,
	clipSourceOutUs,
	computeCrossfadeExtent,
	deleteAudioClips,
	deleteAudioRange,
	makeRoomForCrossfade,
	removeAudioTrack,
	removeCrossfade,
	renameAudioTrack,
	rippleDeleteRange,
	sessionDurationUs,
	splitAudioClipsAt,
	updateAudioClip,
	updateAudioTrack,
	updateCrossfade,
} from "@/editor-core/audio-session";
import {
	PreviewLevelMeter,
	type PreviewLevelMeterChannel,
} from "@/editor-next/audio/meters/preview-level-meter";
import { previewPeakMeterVisualRange } from "@/editor-next/audio/meters/preview-level-meter.constants";
import { cn } from "@/lib/utils";
import { crossfadeSvgPoints } from "./audio-envelope";
import type { StereoPeakPair } from "./AudioStereoMeter";
import { AudioWaveformCanvas } from "./AudioWaveformCanvas";
import {
	MICROSECONDS_PER_SECOND,
	formatDb,
	formatDurationCompact,
	formatPan,
	formatShortTime,
	formatTimecode,
	trackLabel,
} from "./format";
import type { AudioMediaSourcePool } from "./media-source-pool";
import {
	type AudioWorkspaceSelection,
	EMPTY_AUDIO_SELECTION,
	trackHueFor,
} from "./workspace-types";

export type AudioInspectorProps = {
	session: AudioSession;
	pool: AudioMediaSourcePool;
	poolVersion: number;
	playheadUs: number;
	masterMeter: StereoPeakPair;
	selection: AudioWorkspaceSelection;
	onSelect: (next: AudioWorkspaceSelection) => void;
	onCommit: (updater: (current: AudioSession) => AudioSession) => void;
	onPreview: (updater: (current: AudioSession) => AudioSession) => void;
	onCheckpoint: () => void;
	onSeek: (us: number) => void;
};

function PropRow({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex items-center justify-between gap-3 py-1 text-xs">
			<span className="shrink-0 text-muted-foreground">{label}</span>
			<div className="min-w-0 truncate text-right text-workbench-foreground tabular-nums">
				{children}
			</div>
		</div>
	);
}

function SectionHeading({ children }: { children: ReactNode }) {
	return (
		<h4 className="mt-4 mb-1.5 text-xs font-medium text-muted-foreground">
			{children}
		</h4>
	);
}

function formatTrackIdentity(index: number, name: string): string {
	const id = trackLabel(Math.max(0, index));
	return name === id ? id : `${id} (${name})`;
}

function parseNumberOrNull(raw: string): number | null {
	const cleaned = raw
		.trim()
		.replace(/[a-zA-Z%]+$/g, "")
		.trim();
	if (!cleaned) return null;
	const parsed = Number.parseFloat(cleaned);
	return Number.isFinite(parsed) ? parsed : null;
}

function parseDurationMsToUs(raw: string): number | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return null;
	if (trimmed.endsWith("ms")) {
		const ms = Number.parseFloat(trimmed.slice(0, -2));
		return Number.isFinite(ms) ? Math.round(ms * 1_000) : null;
	}
	if (trimmed.endsWith("s")) {
		const s = Number.parseFloat(trimmed.slice(0, -1));
		return Number.isFinite(s) ? Math.round(s * MICROSECONDS_PER_SECOND) : null;
	}
	const value = Number.parseFloat(trimmed);
	if (!Number.isFinite(value)) return null;
	// Interpret bare values >= 20 as milliseconds, smaller values as seconds
	return value >= 20
		? Math.round(value * 1_000)
		: Math.round(value * MICROSECONDS_PER_SECOND);
}

const CROSSFADE_CURVES: ReadonlyArray<{
	id: AudioFadeCurve;
	label: string;
	hint: string;
}> = [
	{
		id: "equal-power",
		label: "Equal power (+3 dB)",
		hint: "Constant loudness across the overlap seam",
	},
	{
		id: "linear",
		label: "Linear (0 dB)",
		hint: "Constant amplitude sum; slight dip at midpoint",
	},
	{
		id: "dip-to-silence",
		label: "Dip to silence",
		hint: "Fades out to silence then fades in; needs zero source handles",
	},
];

const editableButtonClass =
	"min-w-[60px] rounded px-1.5 py-0.5 text-right font-mono text-xs text-workbench-foreground tabular-nums hover:bg-workbench-hover";
const editableInputClass =
	"w-[64px] rounded border border-workbench-border-strong bg-workbench px-1.5 py-0.5 text-right font-mono text-xs text-workbench-foreground tabular-nums";

export function AudioInspector(props: AudioInspectorProps) {
	const { session, selection } = props;

	if (selection.crossfadeId) {
		const crossfade = session.crossfades.find(
			(xf) => xf.id === selection.crossfadeId,
		);
		if (crossfade) {
			return <CrossfadeInspector {...props} crossfade={crossfade} />;
		}
	}

	const selectedClips = session.clips.filter((c) =>
		selection.clipIds.includes(c.id),
	);
	if (selectedClips.length === 1 && selectedClips[0]) {
		return <ClipInspector {...props} clip={selectedClips[0]} />;
	}
	if (selectedClips.length > 1) {
		return (
			<section className="flex min-w-0 flex-col gap-3 px-1 pb-6">
				<h3 className="text-sm font-medium text-workbench-foreground">
					{selectedClips.length} clips selected
				</h3>
				<div className="flex flex-wrap gap-2">
					<Button
						variant="secondary"
						size="sm"
						onClick={() => {
							props.onCommit((curr) =>
								deleteAudioClips(curr, selection.clipIds),
							);
							props.onSelect({ ...selection, clipIds: [] });
						}}
					>
						Delete clips
					</Button>
				</div>
			</section>
		);
	}

	if (selection.range) {
		return <RangeInspector {...props} range={selection.range} />;
	}

	const selectedTrack = session.tracks.find((t) => t.id === selection.trackId);
	if (selectedTrack) {
		return <TrackInspector {...props} track={selectedTrack} />;
	}

	return (
		<MasterSummaryInspector session={session} masterMeter={props.masterMeter} />
	);
}

function ClipInspector({
	session,
	pool,
	poolVersion,
	playheadUs,
	selection,
	onSelect,
	onCommit,
	onPreview,
	onCheckpoint,
	clip,
}: AudioInspectorProps & { clip: AudioClip }) {
	const trackIndex = session.tracks.findIndex((t) => t.id === clip.trackId);
	const track = trackIndex >= 0 ? session.tracks[trackIndex] : undefined;
	const hue = trackHueFor(Math.max(0, trackIndex));
	const wf = pool.getWaveform(clip.sourceId, clip.streamId);
	const source = session.sources[clip.sourceId];
	const locked = track?.locked ?? false;
	const maxFadeUs = Math.max(0, Math.round(clip.durationUs / 2));
	const underPlayhead =
		playheadUs > clip.startUs + 50_000 && playheadUs < clipEndUs(clip) - 50_000;

	return (
		<section
			className="audio-inspector-section flex min-w-0 flex-col px-1 pb-6"
			data-pool-version={poolVersion}
			style={{ "--hue": hue } as CSSProperties}
		>
			<h3
				className="mb-3 truncate text-sm font-medium text-workbench-foreground"
				title={clip.name}
			>
				{clip.name}
			</h3>

			<div
				className="audio-source-map relative mb-3 h-12 overflow-hidden rounded border border-workbench-border bg-workbench-viewer"
				aria-hidden="true"
			>
				<AudioWaveformCanvas
					samples={wf?.status === "ready" ? wf.samples : null}
					sourceDurationUs={clip.sourceDurationUs}
					fromUs={0}
					toUs={clip.sourceDurationUs}
					loading={wf?.status === "loading"}
				/>
				<span
					className="audio-source-map-window"
					style={{
						left: `${(clip.sourceInUs / Math.max(1, clip.sourceDurationUs)) * 100}%`,
						width: `${(clip.durationUs / Math.max(1, clip.sourceDurationUs)) * 100}%`,
					}}
				/>
			</div>

			<div className="divide-y divide-workbench-border/60 border-y border-workbench-border/60 py-1">
				<PropRow label="Track">
					{track ? formatTrackIdentity(trackIndex, track.name) : "—"}
				</PropRow>
				<PropRow label="Timeline">
					{formatTimecode(clip.startUs, false)} →{" "}
					{formatTimecode(clipEndUs(clip), false)}
				</PropRow>
				<PropRow label="Source range">
					{formatShortTime(clip.sourceInUs)} –{" "}
					{formatShortTime(clipSourceOutUs(clip))} of{" "}
					{formatShortTime(clip.sourceDurationUs)}
				</PropRow>
				{source && <PropRow label="Source file">{source.fileName}</PropRow>}
			</div>

			<SectionHeading>Clip gain</SectionHeading>
			<div className="flex items-center gap-2">
				<input
					type="range"
					className="h-4 min-w-0 flex-1 cursor-pointer accent-primary"
					min={CLIP_GAIN_MIN_DB}
					max={CLIP_GAIN_MAX_DB}
					step={0.5}
					disabled={locked}
					value={clip.gainDb}
					aria-label="Clip gain dB"
					onPointerDown={() => onCheckpoint()}
					onChange={(e) => {
						const val = Number(e.target.value);
						onPreview((curr) =>
							updateAudioClip(curr, clip.id, { gainDb: val }),
						);
					}}
					onDoubleClick={() =>
						onCommit((curr) => updateAudioClip(curr, clip.id, { gainDb: 0 }))
					}
				/>
				<InlineEditableValue
					ariaLabel="Clip gain value"
					buttonClassName={editableButtonClass}
					disabled={locked}
					displayValue={`${formatDb(clip.gainDb, 1)} dB`}
					editValue={clip.gainDb.toFixed(1)}
					inputClassName={editableInputClass}
					inputMode="decimal"
					onCommit={(raw) => {
						const parsed = parseNumberOrNull(raw);
						if (parsed === null) return;
						const clamped = Math.max(
							CLIP_GAIN_MIN_DB,
							Math.min(CLIP_GAIN_MAX_DB, parsed),
						);
						onCommit((curr) =>
							updateAudioClip(curr, clip.id, { gainDb: clamped }),
						);
					}}
					scrub={{
						value: clip.gainDb,
						min: CLIP_GAIN_MIN_DB,
						max: CLIP_GAIN_MAX_DB,
						step: 0.5,
						fineStep: 0.1,
						coarseStep: 2,
						defaultValue: 0,
						formatValue: (v) => v.toFixed(1),
						parseValue: parseNumberOrNull,
						onScrubStart: onCheckpoint,
						onScrubChange: (val) =>
							onPreview((curr) =>
								updateAudioClip(curr, clip.id, { gainDb: val }),
							),
						onScrubCommit: (val) =>
							onCommit((curr) =>
								updateAudioClip(curr, clip.id, { gainDb: val }),
							),
					}}
					title="Click to edit, drag to scrub, Cmd/Ctrl+click to reset to 0 dB"
				/>
			</div>

			<SectionHeading>Head &amp; tail fades</SectionHeading>
			<div className="flex flex-col gap-2">
				<div className="flex items-center gap-2">
					<span className="w-7 shrink-0 text-xs text-muted-foreground">In</span>
					<input
						type="range"
						className="h-4 min-w-0 flex-1 cursor-pointer accent-primary"
						min={0}
						max={maxFadeUs}
						step={10_000}
						disabled={locked}
						value={clip.fadeInUs}
						aria-label="Clip fade in"
						onPointerDown={() => onCheckpoint()}
						onChange={(e) => {
							const val = Number(e.target.value);
							onPreview((curr) =>
								updateAudioClip(curr, clip.id, { fadeInUs: val }),
							);
						}}
					/>
					<InlineEditableValue
						ariaLabel="Clip fade in duration"
						buttonClassName={editableButtonClass}
						disabled={locked}
						displayValue={formatDurationCompact(clip.fadeInUs)}
						editValue={String(Math.round(clip.fadeInUs / 1_000))}
						inputClassName={editableInputClass}
						inputMode="decimal"
						onCommit={(raw) => {
							const parsed = parseDurationMsToUs(raw);
							if (parsed === null) return;
							const clamped = Math.max(0, Math.min(maxFadeUs, parsed));
							onCommit((curr) =>
								updateAudioClip(curr, clip.id, { fadeInUs: clamped }),
							);
						}}
						scrub={{
							value: clip.fadeInUs,
							min: 0,
							max: maxFadeUs,
							step: 20_000,
							fineStep: 5_000,
							coarseStep: 100_000,
							defaultValue: 0,
							formatValue: (v) => String(Math.round(v / 1_000)),
							parseValue: parseDurationMsToUs,
							onScrubStart: onCheckpoint,
							onScrubChange: (val) =>
								onPreview((curr) =>
									updateAudioClip(curr, clip.id, { fadeInUs: val }),
								),
							onScrubCommit: (val) =>
								onCommit((curr) =>
									updateAudioClip(curr, clip.id, { fadeInUs: val }),
								),
						}}
						title="Click to edit (ms or s), drag to scrub, Cmd/Ctrl+click to reset"
					/>
				</div>

				<div className="flex items-center gap-2">
					<span className="w-7 shrink-0 text-xs text-muted-foreground">
						Out
					</span>
					<input
						type="range"
						className="h-4 min-w-0 flex-1 cursor-pointer accent-primary"
						min={0}
						max={maxFadeUs}
						step={10_000}
						disabled={locked}
						value={clip.fadeOutUs}
						aria-label="Clip fade out"
						onPointerDown={() => onCheckpoint()}
						onChange={(e) => {
							const val = Number(e.target.value);
							onPreview((curr) =>
								updateAudioClip(curr, clip.id, { fadeOutUs: val }),
							);
						}}
					/>
					<InlineEditableValue
						ariaLabel="Clip fade out duration"
						buttonClassName={editableButtonClass}
						disabled={locked}
						displayValue={formatDurationCompact(clip.fadeOutUs)}
						editValue={String(Math.round(clip.fadeOutUs / 1_000))}
						inputClassName={editableInputClass}
						inputMode="decimal"
						onCommit={(raw) => {
							const parsed = parseDurationMsToUs(raw);
							if (parsed === null) return;
							const clamped = Math.max(0, Math.min(maxFadeUs, parsed));
							onCommit((curr) =>
								updateAudioClip(curr, clip.id, { fadeOutUs: clamped }),
							);
						}}
						scrub={{
							value: clip.fadeOutUs,
							min: 0,
							max: maxFadeUs,
							step: 20_000,
							fineStep: 5_000,
							coarseStep: 100_000,
							defaultValue: 0,
							formatValue: (v) => String(Math.round(v / 1_000)),
							parseValue: parseDurationMsToUs,
							onScrubStart: onCheckpoint,
							onScrubChange: (val) =>
								onPreview((curr) =>
									updateAudioClip(curr, clip.id, { fadeOutUs: val }),
								),
							onScrubCommit: (val) =>
								onCommit((curr) =>
									updateAudioClip(curr, clip.id, { fadeOutUs: val }),
								),
						}}
						title="Click to edit (ms or s), drag to scrub, Cmd/Ctrl+click to reset"
					/>
				</div>
			</div>

			<div className="mt-3">
				<PropRow label="Fade curve">
					<fieldset
						className="inline-flex items-center gap-0.5 rounded-md border border-workbench-border bg-workbench-viewer p-0.5"
						aria-label="Clip fade curve"
					>
						{(
							[
								{ id: "equal-power", label: "+3 dB" },
								{ id: "linear", label: "0 dB" },
							] as ReadonlyArray<{ id: AudioClipFadeCurve; label: string }>
						).map((item) => (
							<button
								key={item.id}
								type="button"
								disabled={locked}
								aria-pressed={clip.fadeCurve === item.id}
								className={cn(
									"rounded px-2 py-1 text-[11px] font-medium transition-colors",
									clip.fadeCurve === item.id
										? "bg-workbench-hover text-workbench-foreground"
										: "text-muted-foreground hover:text-workbench-foreground",
								)}
								onClick={() =>
									onCommit((curr) =>
										updateAudioClip(curr, clip.id, { fadeCurve: item.id }),
									)
								}
							>
								{item.label}
							</button>
						))}
					</fieldset>
				</PropRow>
			</div>

			<div className="mt-4 flex flex-wrap gap-2">
				<Button
					variant="secondary"
					size="sm"
					disabled={locked || !underPlayhead}
					onClick={() =>
						onCommit(
							(curr) =>
								splitAudioClipsAt(curr, playheadUs, { clipIds: [clip.id] })
									.session,
						)
					}
				>
					Split at playhead
				</Button>
				<Button
					variant="ghost"
					size="sm"
					disabled={locked}
					onClick={() => {
						onCommit((curr) => deleteAudioClips(curr, [clip.id]));
						onSelect({ ...selection, clipIds: [] });
					}}
				>
					Delete
				</Button>
			</div>
		</section>
	);
}

function CrossfadeInspector({
	session,
	selection,
	onSelect,
	onCommit,
	onPreview,
	onCheckpoint,
	crossfade,
}: AudioInspectorProps & { crossfade: AudioCrossfade }) {
	const extent = computeCrossfadeExtent(session, crossfade);
	const left = session.clips.find((c) => c.id === crossfade.leftClipId);
	const right = session.clips.find((c) => c.id === crossfade.rightClipId);
	const track = left
		? session.tracks.find((t) => t.id === left.trackId)
		: undefined;
	const locked = track?.locked ?? false;
	const maxCrossfadeUs = 4 * MICROSECONDS_PER_SECOND;

	return (
		<section className="flex min-w-0 flex-col px-1 pb-6">
			<h3 className="mb-3 text-sm font-medium text-workbench-foreground">
				Crossfade
			</h3>
			<svg
				className="audio-xfade-preview mb-3 h-20 w-full rounded border border-workbench-border bg-workbench-viewer"
				viewBox="0 0 200 80"
				aria-hidden="true"
			>
				<polyline
					className="out"
					points={crossfadeSvgPoints("out", crossfade.curve, 200, 80, 10, 8)}
				/>
				<polyline
					className="in"
					points={crossfadeSvgPoints("in", crossfade.curve, 200, 80, 10, 8)}
				/>
			</svg>

			<div className="divide-y divide-workbench-border/60 border-y border-workbench-border/60 py-1">
				<PropRow label="Seam">
					{extent ? formatTimecode(extent.atUs, false) : "—"}
				</PropRow>
				<PropRow label="Clips">
					<span className="text-muted-foreground">
						{left?.name ?? "—"} → {right?.name ?? "—"}
					</span>
				</PropRow>
			</div>

			<SectionHeading>Curve</SectionHeading>
			<fieldset
				className="flex flex-wrap gap-1 rounded-md border border-workbench-border bg-workbench-viewer p-1"
				aria-label="Crossfade curve"
			>
				{CROSSFADE_CURVES.map((item) => (
					<button
						key={item.id}
						type="button"
						disabled={locked}
						aria-pressed={crossfade.curve === item.id}
						title={item.hint}
						className={cn(
							"flex-auto rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors",
							crossfade.curve === item.id
								? "bg-workbench-hover text-workbench-foreground"
								: "text-muted-foreground hover:text-workbench-foreground",
						)}
						onClick={() =>
							onCommit((curr) =>
								updateCrossfade(curr, crossfade.id, { curve: item.id }),
							)
						}
					>
						{item.label}
					</button>
				))}
			</fieldset>

			<SectionHeading>Duration</SectionHeading>
			<div className="flex items-center gap-2">
				<input
					type="range"
					className="h-4 min-w-0 flex-1 cursor-pointer accent-primary"
					min={MIN_CROSSFADE_DURATION_US}
					max={maxCrossfadeUs}
					step={10_000}
					disabled={locked}
					value={crossfade.durationUs}
					aria-label="Crossfade duration"
					onPointerDown={() => onCheckpoint()}
					onChange={(e) => {
						const val = Number(e.target.value);
						onPreview((curr) =>
							updateCrossfade(curr, crossfade.id, { durationUs: val }),
						);
					}}
				/>
				<InlineEditableValue
					ariaLabel="Crossfade duration value"
					buttonClassName={editableButtonClass}
					disabled={locked}
					displayValue={formatDurationCompact(crossfade.durationUs)}
					editValue={String(Math.round(crossfade.durationUs / 1_000))}
					inputClassName={editableInputClass}
					inputMode="decimal"
					onCommit={(raw) => {
						const parsed = parseDurationMsToUs(raw);
						if (parsed === null) return;
						const clamped = Math.max(
							MIN_CROSSFADE_DURATION_US,
							Math.min(maxCrossfadeUs, parsed),
						);
						onCommit((curr) =>
							updateCrossfade(curr, crossfade.id, { durationUs: clamped }),
						);
					}}
					scrub={{
						value: crossfade.durationUs,
						min: MIN_CROSSFADE_DURATION_US,
						max: maxCrossfadeUs,
						step: 20_000,
						fineStep: 5_000,
						coarseStep: 100_000,
						defaultValue: 300_000,
						formatValue: (v) => String(Math.round(v / 1_000)),
						parseValue: parseDurationMsToUs,
						onScrubStart: onCheckpoint,
						onScrubChange: (val) =>
							onPreview((curr) =>
								updateCrossfade(curr, crossfade.id, { durationUs: val }),
							),
						onScrubCommit: (val) =>
							onCommit((curr) =>
								updateCrossfade(curr, crossfade.id, { durationUs: val }),
							),
					}}
					title="Click to edit (ms or s), drag to scrub"
				/>
			</div>

			{extent && (
				<div className="mt-3 divide-y divide-workbench-border/60 border-y border-workbench-border/60 py-1">
					<PropRow label="Effective length">
						{formatDurationCompact(extent.effectiveDurationUs)}
					</PropRow>
					<PropRow label="Left tail handle">
						{formatDurationCompact(extent.leftTailHandleUs)}
					</PropRow>
					<PropRow label="Right head handle">
						{formatDurationCompact(extent.rightHeadHandleUs)}
					</PropRow>
				</div>
			)}

			{extent?.limitedByHandles && crossfade.curve !== "dip-to-silence" && (
				<div className="mt-3 flex flex-col gap-2 rounded-md border border-workbench-border bg-workbench-viewer p-3 text-xs text-muted-foreground">
					<p className="flex items-start gap-2">
						<AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
						<span>
							Handles limit this crossfade to{" "}
							<strong className="font-medium text-workbench-foreground">
								{formatDurationCompact(extent.effectiveDurationUs)}
							</strong>
							.
						</span>
					</p>
					<Button
						variant="secondary"
						size="sm"
						disabled={locked}
						title="Trim and shift trailing clips to create overlap handles"
						onClick={() =>
							onCommit(
								(curr) =>
									makeRoomForCrossfade(
										curr,
										crossfade.leftClipId,
										crossfade.rightClipId,
										crossfade.durationUs,
									).session,
							)
						}
					>
						Make room
					</Button>
				</div>
			)}

			<div className="mt-4 flex flex-wrap gap-2">
				{!extent?.limitedByHandles &&
					crossfade.curve !== "dip-to-silence" &&
					left &&
					right && (
						<Button
							variant="secondary"
							size="sm"
							disabled={locked}
							title="Trim and shift trailing clips to create overlap handles"
							onClick={() =>
								onCommit(
									(curr) =>
										makeRoomForCrossfade(
											curr,
											crossfade.leftClipId,
											crossfade.rightClipId,
											crossfade.durationUs,
										).session,
								)
							}
						>
							Make room
						</Button>
					)}
				<Button
					variant="ghost"
					size="sm"
					disabled={locked}
					onClick={() => {
						onCommit((curr) => removeCrossfade(curr, crossfade.id));
						onSelect({ ...selection, crossfadeId: null });
					}}
				>
					Remove crossfade
				</Button>
			</div>
		</section>
	);
}

function RangeInspector({
	session,
	selection,
	onSelect,
	onCommit,
	onSeek,
	range,
}: AudioInspectorProps & { range: AudioTimeRange }) {
	const affectedTracks = session.tracks.filter(
		(t) => !range.trackIds || range.trackIds.includes(t.id),
	);

	return (
		<section className="flex min-w-0 flex-col px-1 pb-6">
			<h3 className="mb-3 text-sm font-medium text-workbench-foreground">
				Selected range
			</h3>
			<div className="divide-y divide-workbench-border/60 border-y border-workbench-border/60 py-1">
				<PropRow label="Start">{formatTimecode(range.startUs, false)}</PropRow>
				<PropRow label="End">{formatTimecode(range.endUs, false)}</PropRow>
				<PropRow label="Duration">
					{formatDurationCompact(range.endUs - range.startUs)}
				</PropRow>
				<PropRow label="Tracks">
					{affectedTracks.map((t) => t.name).join(", ") || "All unlocked"}
				</PropRow>
			</div>

			<div className="mt-4 flex flex-col gap-2">
				<Button
					variant="secondary"
					size="sm"
					onClick={() => {
						onCommit((curr) => rippleDeleteRange(curr, range));
						onSeek(range.startUs);
						onSelect({ ...EMPTY_AUDIO_SELECTION, trackId: selection.trackId });
					}}
				>
					Ripple delete
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						onCommit((curr) =>
							deleteAudioRange(curr, range, { ripple: false }),
						);
						onSelect({ ...EMPTY_AUDIO_SELECTION, trackId: selection.trackId });
					}}
				>
					Delete, leave gap
				</Button>
			</div>
		</section>
	);
}

function TrackInspector({
	session,
	onSelect,
	onCommit,
	onPreview,
	onCheckpoint,
	track,
}: AudioInspectorProps & { track: AudioTrack }) {
	const index = session.tracks.findIndex((t) => t.id === track.id);
	const clipCount = session.clips.filter((c) => c.trackId === track.id).length;

	return (
		<section className="flex min-w-0 flex-col px-1 pb-6">
			<h3 className="mb-3 text-sm font-medium text-workbench-foreground">
				{formatTrackIdentity(index, track.name)}
			</h3>

			<div className="mb-3 flex flex-col gap-1.5 text-xs">
				<label
					className="text-muted-foreground"
					htmlFor={`audio-track-name-${track.id}`}
				>
					Track name
				</label>
				<Input
					id={`audio-track-name-${track.id}`}
					key={track.id}
					className="h-8 border-workbench-border-strong bg-workbench text-xs"
					defaultValue={track.name}
					onBlur={(e) => {
						const trimmed = e.target.value.trim();
						if (trimmed && trimmed !== track.name) {
							onCommit((curr) => renameAudioTrack(curr, track.id, trimmed));
						}
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") e.currentTarget.blur();
					}}
				/>
			</div>

			<SectionHeading>Mix</SectionHeading>
			<div className="flex flex-col gap-2">
				<div className="flex items-center gap-2">
					<span className="w-10 shrink-0 text-xs text-muted-foreground">
						Level
					</span>
					<input
						type="range"
						className="h-4 min-w-0 flex-1 cursor-pointer accent-primary"
						min={TRACK_LEVEL_MIN_DB}
						max={TRACK_LEVEL_MAX_DB}
						step={0.5}
						value={track.levelDb}
						aria-label="Inspector track level dB"
						onPointerDown={() => onCheckpoint()}
						onChange={(e) => {
							const val = Number(e.target.value);
							onPreview((curr) =>
								updateAudioTrack(curr, track.id, { levelDb: val }),
							);
						}}
						onDoubleClick={() =>
							onCommit((curr) =>
								updateAudioTrack(curr, track.id, { levelDb: 0 }),
							)
						}
					/>
					<InlineEditableValue
						ariaLabel="Inspector track level value"
						buttonClassName={editableButtonClass}
						displayValue={
							track.levelDb <= TRACK_LEVEL_MIN_DB
								? "−∞ dB"
								: `${formatDb(track.levelDb, 1)} dB`
						}
						editValue={track.levelDb.toFixed(1)}
						inputClassName={editableInputClass}
						inputMode="decimal"
						onCommit={(raw) => {
							const parsed = parseNumberOrNull(raw);
							if (parsed === null) return;
							const clamped = Math.max(
								TRACK_LEVEL_MIN_DB,
								Math.min(TRACK_LEVEL_MAX_DB, parsed),
							);
							onCommit((curr) =>
								updateAudioTrack(curr, track.id, { levelDb: clamped }),
							);
						}}
						scrub={{
							value: track.levelDb,
							min: TRACK_LEVEL_MIN_DB,
							max: TRACK_LEVEL_MAX_DB,
							step: 0.5,
							fineStep: 0.1,
							coarseStep: 3,
							defaultValue: 0,
							formatValue: (v) => v.toFixed(1),
							parseValue: parseNumberOrNull,
							onScrubStart: onCheckpoint,
							onScrubChange: (val) =>
								onPreview((curr) =>
									updateAudioTrack(curr, track.id, { levelDb: val }),
								),
							onScrubCommit: (val) =>
								onCommit((curr) =>
									updateAudioTrack(curr, track.id, { levelDb: val }),
								),
						}}
						title="Click to edit, drag to scrub, Cmd/Ctrl+click to reset to 0 dB"
					/>
				</div>

				<div className="flex items-center gap-2">
					<span className="w-10 shrink-0 text-xs text-muted-foreground">
						Pan
					</span>
					<input
						type="range"
						className="h-4 min-w-0 flex-1 cursor-pointer accent-primary"
						min={-100}
						max={100}
						step={1}
						value={Math.round(track.pan * 100)}
						aria-label="Inspector track pan"
						onPointerDown={() => onCheckpoint()}
						onChange={(e) => {
							const val = Number(e.target.value) / 100;
							onPreview((curr) =>
								updateAudioTrack(curr, track.id, { pan: val }),
							);
						}}
						onDoubleClick={() =>
							onCommit((curr) => updateAudioTrack(curr, track.id, { pan: 0 }))
						}
					/>
					<InlineEditableValue
						ariaLabel="Inspector track pan value"
						buttonClassName={editableButtonClass}
						displayValue={formatPan(track.pan)}
						editValue={String(Math.round(track.pan * 100))}
						inputClassName={editableInputClass}
						inputMode="numeric"
						onCommit={(raw) => {
							const parsed = parseNumberOrNull(raw);
							if (parsed === null) return;
							const clamped = Math.max(-100, Math.min(100, Math.round(parsed)));
							onCommit((curr) =>
								updateAudioTrack(curr, track.id, { pan: clamped / 100 }),
							);
						}}
						scrub={{
							value: Math.round(track.pan * 100),
							min: -100,
							max: 100,
							step: 1,
							fineStep: 1,
							coarseStep: 10,
							defaultValue: 0,
							formatValue: (v) => String(Math.round(v)),
							parseValue: parseNumberOrNull,
							onScrubStart: onCheckpoint,
							onScrubChange: (val) =>
								onPreview((curr) =>
									updateAudioTrack(curr, track.id, { pan: val / 100 }),
								),
							onScrubCommit: (val) =>
								onCommit((curr) =>
									updateAudioTrack(curr, track.id, { pan: val / 100 }),
								),
						}}
						title="Click to edit (-100 to 100), drag to scrub, Cmd/Ctrl+click to center"
					/>
				</div>
			</div>

			<div className="mt-3 divide-y divide-workbench-border/60 border-y border-workbench-border/60 py-1">
				<PropRow label="State">
					<span className="inline-flex items-center gap-1">
						<button
							type="button"
							className="audio-flag-btn"
							data-kind="lock"
							aria-pressed={track.locked}
							onClick={() =>
								onCommit((curr) =>
									updateAudioTrack(curr, track.id, { locked: !track.locked }),
								)
							}
						>
							{track.locked ? <Lock /> : <LockOpen />}
						</button>
						<button
							type="button"
							className="audio-flag-btn"
							data-kind="solo"
							aria-pressed={track.solo}
							onClick={() =>
								onCommit((curr) =>
									updateAudioTrack(curr, track.id, { solo: !track.solo }),
								)
							}
						>
							S
						</button>
						<button
							type="button"
							className="audio-flag-btn"
							data-kind="mute"
							aria-pressed={track.muted}
							onClick={() =>
								onCommit((curr) =>
									updateAudioTrack(curr, track.id, { muted: !track.muted }),
								)
							}
						>
							M
						</button>
					</span>
				</PropRow>
				<PropRow label="Clips">{clipCount}</PropRow>
			</div>

			{session.tracks.length > 1 && (
				<div className="mt-4 flex flex-wrap gap-2">
					<Button
						variant="ghost"
						size="sm"
						disabled={track.locked}
						onClick={() => {
							onCommit((curr) => removeAudioTrack(curr, track.id));
							onSelect({ ...EMPTY_AUDIO_SELECTION });
						}}
					>
						Delete track
					</Button>
				</div>
			)}
		</section>
	);
}

function MasterSummaryInspector({
	session,
	masterMeter,
}: {
	session: AudioSession;
	masterMeter: StereoPeakPair;
}) {
	const totalUs = sessionDurationUs(session);
	const sourceCount = Object.keys(session.sources).length;
	const mutedCount = session.tracks.filter((t) => t.muted).length;
	const soloCount = session.tracks.filter((t) => t.solo).length;
	const [leftDb, rightDb] = masterMeter;
	const peakDb = Math.max(leftDb, rightDb);
	const meterChannels: PreviewLevelMeterChannel[] = [
		{
			label: "L",
			peakDb: Number.isFinite(leftDb)
				? Math.max(previewPeakMeterVisualRange.floorDb, leftDb)
				: previewPeakMeterVisualRange.floorDb,
			clipHeld: Number.isFinite(leftDb) && leftDb >= -0.05,
		},
		{
			label: "R",
			peakDb: Number.isFinite(rightDb)
				? Math.max(previewPeakMeterVisualRange.floorDb, rightDb)
				: previewPeakMeterVisualRange.floorDb,
			clipHeld: Number.isFinite(rightDb) && rightDb >= -0.05,
		},
	];

	return (
		<section className="flex min-w-0 flex-col px-1 pb-6">
			<h3 className="mb-3 text-sm font-medium text-workbench-foreground">
				Master mix
			</h3>

			<div className="mb-4 flex flex-col gap-1.5">
				<div className="flex items-center justify-between text-xs">
					<span className="text-muted-foreground">Master peak</span>
					<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
						{Number.isFinite(peakDb) && peakDb > -60
							? `${formatDb(peakDb, 1)} dBFS`
							: "−∞ dBFS"}
					</span>
				</div>
				<PreviewLevelMeter
					channels={meterChannels}
					label="Master peak meter"
					orientation="horizontal"
					showChannelLabels
					showTickLabels={false}
					state="ready"
				/>
			</div>

			<div className="divide-y divide-workbench-border/60 border-y border-workbench-border/60 py-1">
				<PropRow label="Duration">{formatTimecode(totalUs, true)}</PropRow>
				<PropRow label="Tracks">{session.tracks.length}</PropRow>
				<PropRow label="Clips">{session.clips.length}</PropRow>
				<PropRow label="Crossfades">{session.crossfades.length}</PropRow>
				<PropRow label="Sources">{sourceCount}</PropRow>
				{mutedCount > 0 && <PropRow label="Muted tracks">{mutedCount}</PropRow>}
				{soloCount > 0 && <PropRow label="Soloed tracks">{soloCount}</PropRow>}
			</div>
		</section>
	);
}
