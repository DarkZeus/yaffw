import { Lock, LockOpen, Plus, Trash2 } from "lucide-react";
import {
	type CSSProperties,
	type ReactNode,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { InlineEditableValue } from "@/components/ui/inline-editable-value";
import {
	type AudioClip,
	type AudioCrossfade,
	type AudioSession,
	type AudioTrack,
	CLIP_GAIN_MAX_DB,
	CLIP_GAIN_MIN_DB,
	MIN_CROSSFADE_DURATION_US,
	TRACK_LEVEL_MAX_DB,
	TRACK_LEVEL_MIN_DB,
	addAudioTrack,
	clipEndUs,
	clipSourceOutUs,
	computeCrossfadeExtent,
	findAudioSeams,
	moveAudioClip,
	removeAudioTrack,
	renameAudioTrack,
	sessionDurationUs,
	setCrossfade,
	splitAudioClipsAt,
	trimAudioClip,
	updateAudioClip,
	updateAudioTrack,
	updateCrossfade,
} from "@/editor-core/audio-session";
import {
	TrackResizeHandle,
	usePlayheadFollow,
	useTimelinePinchZoom,
} from "@/editor-timeline";
import { crossfadeSvgPoints, evaluateFadeGain } from "./audio-envelope";
import { AudioRuler, trackPointerDrag } from "./AudioRuler";
import { AudioStereoMeter, type StereoPeakPair } from "./AudioStereoMeter";
import { AudioWaveformCanvas } from "./AudioWaveformCanvas";
import {
	MICROSECONDS_PER_SECOND,
	formatDb,
	formatDurationCompact,
	formatPan,
	trackLabel,
} from "./format";
import type { AudioMediaSourcePool } from "./media-source-pool";
import {
	type AudioTool,
	type AudioWorkspaceSelection,
	EMPTY_AUDIO_SELECTION,
	trackHueFor,
} from "./workspace-types";

export type AudioTimelineProps = {
	active?: boolean;
	session: AudioSession;
	pool: AudioMediaSourcePool;
	poolVersion: number;
	playheadUs: number;
	playing: boolean;
	playheadFollowEnabled: boolean;
	tool: AudioTool;
	snapEnabled: boolean;
	zoomX: number;
	trackHeight: number;
	trackHeights: Readonly<Record<string, number>>;
	selection: AudioWorkspaceSelection;
	trackMeters: ReadonlyMap<string, StereoPeakPair>;
	toolbar?: ReactNode;
	onSelect: (next: AudioWorkspaceSelection) => void;
	onCommit: (updater: (current: AudioSession) => AudioSession) => void;
	onPreview: (updater: (current: AudioSession) => AudioSession) => void;
	onCheckpoint: () => void;
	onSeek: (us: number) => void;
	onScrub?: (us: number) => void;
	onScrubEnd?: () => void;
	onZoomXChange: (zoom: number | ((prev: number) => number)) => void;
	onTrackHeightChange: (trackId: string, heightPx: number | null) => void;
	onDropFilesOnTrack: (
		files: FileList,
		trackIndex: number,
		startUs: number,
	) => void;
	onDropFilesOnNewTrack: (files: FileList, startUs: number) => void;
	onDropSourceOnTrack: (
		sourceId: string,
		streamId: string | undefined,
		trackId: string,
		startUs: number,
	) => void;
	onDropSourceOnNewTrack: (
		sourceId: string,
		streamId: string | undefined,
		startUs: number,
	) => void;
};

const HEADER_WIDTH_PX = 224;
const MIN_TRACK_HEIGHT_PX = 64;
const MAX_TRACK_HEIGHT_PX = 240;

function parseNumberOrNull(raw: string): number | null {
	const cleaned = raw
		.trim()
		.replace(/[a-zA-Z%]+$/g, "")
		.trim();
	if (!cleaned) return null;
	const parsed = Number.parseFloat(cleaned);
	return Number.isFinite(parsed) ? parsed : null;
}

function formatChannelFormatBadge(channels: number | undefined): string {
	if (channels === 1) return "1.0";
	if (channels === 6) return "5.1";
	if (channels === 8) return "7.1";
	return "2.0";
}

function gainDbToPercentY(gainDb: number): number {
	const clamped = Math.max(
		CLIP_GAIN_MIN_DB,
		Math.min(CLIP_GAIN_MAX_DB, gainDb),
	);
	return (
		10 +
		((CLIP_GAIN_MAX_DB - clamped) / (CLIP_GAIN_MAX_DB - CLIP_GAIN_MIN_DB)) * 72
	);
}

export function AudioTimeline({
	active = true,
	session,
	pool,
	poolVersion,
	playheadUs,
	playing,
	playheadFollowEnabled,
	tool,
	snapEnabled,
	zoomX,
	trackHeight,
	trackHeights,
	selection,
	trackMeters,
	toolbar,
	onSelect,
	onCommit,
	onPreview,
	onCheckpoint,
	onSeek,
	onScrub,
	onScrubEnd,
	onZoomXChange,
	onTrackHeightChange,
	onDropFilesOnTrack,
	onDropFilesOnNewTrack,
	onDropSourceOnTrack,
	onDropSourceOnNewTrack,
}: AudioTimelineProps) {
	const scrollerRef = useRef<HTMLDivElement>(null);
	const innerRef = useRef<HTMLDivElement>(null);
	const laneRefs = useRef(new Map<string, HTMLDivElement>());
	const scrubbingPlayheadRef = useRef(false);
	const [viewportWidth, setViewportWidth] = useState(960);
	const [editingTrackId, setEditingTrackId] = useState<string | null>(null);
	const [bladeHover, setBladeHover] = useState<{
		trackId: string;
		us: number;
	} | null>(null);
	const [dropIndicator, setDropIndicator] = useState<{
		trackId: string;
		us: number;
	} | null>(null);
	const [newTrackDropUs, setNewTrackDropUs] = useState<number | null>(null);
	const [clipDragBelow, setClipDragBelow] = useState<{
		startUs: number;
		durationUs: number;
		label: string;
	} | null>(null);
	const belowDragDepthRef = useRef(0);

	useLayoutEffect(() => {
		const el = scrollerRef.current;
		if (!el) return;
		const update = () => setViewportWidth(el.clientWidth || 960);
		update();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setViewportWidth(entry.contentRect.width || 960);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const totalUs = sessionDurationUs(session);
	const spanSeconds = Math.max(
		20,
		Math.ceil(
			(totalUs + 4 * MICROSECONDS_PER_SECOND) / MICROSECONDS_PER_SECOND / 10,
		) * 10,
	);
	const pxPerSecond =
		(Math.max(360, viewportWidth - HEADER_WIDTH_PX - 16) / spanSeconds) * zoomX;
	const usToX = (us: number) => (us / MICROSECONDS_PER_SECOND) * pxPerSecond;

	const clientXToUs = (clientX: number) => {
		if (!Number.isFinite(clientX)) return 0;
		const left =
			(innerRef.current?.getBoundingClientRect().left ?? 0) + HEADER_WIDTH_PX;
		return Math.max(
			0,
			Math.round(((clientX - left) / pxPerSecond) * MICROSECONDS_PER_SECOND),
		);
	};

	const trackIdAtClientY = (clientY: number): string | null => {
		for (const [id, el] of laneRefs.current) {
			const rect = el.getBoundingClientRect();
			if (clientY >= rect.top && clientY < rect.bottom) return id;
		}
		return null;
	};

	const isClientYBelowTracks = (clientY: number): boolean => {
		let maxBottom = Number.NEGATIVE_INFINITY;
		for (const el of laneRefs.current.values()) {
			const rect = el.getBoundingClientRect();
			if (rect.bottom > maxBottom) maxBottom = rect.bottom;
		}
		return Number.isFinite(maxBottom) && clientY > maxBottom;
	};

	const isSupportedTimelineDrag = (
		event: React.DragEvent<HTMLElement>,
	): boolean =>
		event.dataTransfer.types.includes("Files") ||
		event.dataTransfer.types.includes("application/x-yaffw-audio-source");

	const handleNewTrackDragEnter = (event: React.DragEvent<HTMLElement>) => {
		if (!isSupportedTimelineDrag(event)) return;
		event.preventDefault();
		belowDragDepthRef.current += 1;
		setDropIndicator(null);
		setNewTrackDropUs(clientXToUs(event.clientX));
	};

	const handleNewTrackDragOver = (event: React.DragEvent<HTMLElement>) => {
		if (!isSupportedTimelineDrag(event)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
		setDropIndicator(null);
		setNewTrackDropUs(clientXToUs(event.clientX));
	};

	const handleNewTrackDragLeave = (event: React.DragEvent<HTMLElement>) => {
		if (!isSupportedTimelineDrag(event)) return;
		belowDragDepthRef.current = Math.max(0, belowDragDepthRef.current - 1);
		if (belowDragDepthRef.current === 0) {
			setNewTrackDropUs(null);
		}
	};

	const handleNewTrackDrop = (event: React.DragEvent<HTMLElement>) => {
		if (!isSupportedTimelineDrag(event)) return;
		event.preventDefault();
		belowDragDepthRef.current = 0;
		const atUs = clientXToUs(event.clientX);
		setNewTrackDropUs(null);
		setDropIndicator(null);

		const internalPayload = event.dataTransfer.getData(
			"application/x-yaffw-audio-source",
		);
		if (internalPayload) {
			try {
				const parsed = JSON.parse(internalPayload) as {
					sourceId: string;
					streamId?: string;
				};
				if (parsed.sourceId) {
					onDropSourceOnNewTrack(parsed.sourceId, parsed.streamId, atUs);
				}
			} catch {
				// Ignore malformed drag data
			}
			return;
		}
		if (event.dataTransfer.files.length > 0) {
			onDropFilesOnNewTrack(event.dataTransfer.files, atUs);
		}
	};

	const snapUs = (
		us: number,
		excludeClipId: string,
		durationUs = 0,
	): number => {
		if (!snapEnabled) return Math.max(0, Math.round(us));
		const thresholdUs = (9 / pxPerSecond) * MICROSECONDS_PER_SECOND;
		const targets: number[] = [0, playheadUs];
		for (const c of session.clips) {
			if (c.id === excludeClipId) continue;
			targets.push(c.startUs, clipEndUs(c));
		}
		let best = us;
		let bestDist = thresholdUs;
		for (const target of targets) {
			const headDist = Math.abs(us - target);
			if (headDist < bestDist) {
				bestDist = headDist;
				best = target;
			}
			if (durationUs > 0) {
				const tailDist = Math.abs(us + durationUs - target);
				if (tailDist < bestDist) {
					bestDist = tailDist;
					best = Math.max(0, target - durationUs);
				}
			}
		}
		return Math.max(0, Math.round(best));
	};

	useTimelinePinchZoom({
		active,
		scrollContainerRef: scrollerRef,
		headerWidthPx: HEADER_WIDTH_PX,
		zoom: zoomX,
		minZoom: 1,
		maxZoom: 16,
		pxPerUnit: pxPerSecond,
		playheadUnit: playheadUs / MICROSECONDS_PER_SECOND,
		onZoomChange: onZoomXChange,
	});

	usePlayheadFollow({
		scrollContainerRef: scrollerRef,
		headerWidthPx: HEADER_WIDTH_PX,
		playheadPx: usToX(playheadUs),
		playing,
		followEnabled: playheadFollowEnabled,
		suspendedRef: scrubbingPlayheadRef,
	});

	const seams = useMemo(() => findAudioSeams(session), [session]);
	const openSeams = useMemo(
		() => seams.filter((seam) => seam.crossfade === null),
		[seams],
	);

	const contentWidthPx = usToX(spanSeconds * MICROSECONDS_PER_SECOND);

	const handleLanePointerDown = (
		event: React.PointerEvent<HTMLDivElement>,
		track: AudioTrack,
	) => {
		if (event.button !== 0) return;
		if (tool === "range") {
			const fromUs = snapUs(clientXToUs(event.clientX), "");
			const startIdx = session.tracks.findIndex((t) => t.id === track.id);
			trackPointerDrag(
				event,
				(_dx, _dy, moveEvent) => {
					const toUs = snapUs(clientXToUs(moveEvent.clientX), "");
					const overTrackId = trackIdAtClientY(moveEvent.clientY) ?? track.id;
					const endIdx = Math.max(
						0,
						session.tracks.findIndex((t) => t.id === overTrackId),
					);
					const minIdx = Math.min(startIdx, endIdx);
					const maxIdx = Math.max(startIdx, endIdx);
					const start = Math.min(fromUs, toUs);
					const end = Math.max(fromUs, toUs);
					onSelect({
						...EMPTY_AUDIO_SELECTION,
						trackId: track.id,
						range:
							end > start
								? {
										startUs: start,
										endUs: end,
										trackIds: session.tracks
											.slice(minIdx, maxIdx + 1)
											.map((t) => t.id),
									}
								: null,
					});
				},
				(moved) => {
					if (!moved) {
						onSelect({ ...EMPTY_AUDIO_SELECTION, trackId: track.id });
						onSeek(fromUs);
					}
				},
			);
			return;
		}

		if (event.target !== event.currentTarget) return;
		onSelect({ ...EMPTY_AUDIO_SELECTION, trackId: track.id });
		onSeek(clientXToUs(event.clientX));
	};

	const handleClipPointerDown = (
		event: React.PointerEvent,
		clip: AudioClip,
		track: AudioTrack,
	) => {
		if (event.button !== 0) return;
		if (tool === "range") return;
		event.stopPropagation();

		if (tool === "blade") {
			if (track.locked) return;
			let atUs = clientXToUs(event.clientX);
			if (
				snapEnabled &&
				Math.abs(atUs - playheadUs) <
					(8 / pxPerSecond) * MICROSECONDS_PER_SECOND
			) {
				atUs = playheadUs;
			}
			onCommit(
				(curr) => splitAudioClipsAt(curr, atUs, { clipIds: [clip.id] }).session,
			);
			return;
		}

		const alreadySelected = selection.clipIds.includes(clip.id);
		const nextClipIds = event.shiftKey
			? alreadySelected
				? selection.clipIds.filter((id) => id !== clip.id)
				: [...selection.clipIds, clip.id]
			: [clip.id];
		onSelect({
			...EMPTY_AUDIO_SELECTION,
			clipIds: nextClipIds,
			trackId: clip.trackId,
		});

		if (track.locked) return;

		let started = false;
		const baseSession = session;
		let latestBelowStartUs: number | null = null;
		trackPointerDrag(
			event,
			(dx, _dy, moveEvent) => {
				if (!started) {
					onCheckpoint();
					started = true;
				}
				const deltaUs = (dx / pxPerSecond) * MICROSECONDS_PER_SECOND;
				const targetStartUs = snapUs(
					clip.startUs + deltaUs,
					clip.id,
					clip.durationUs,
				);
				if (isClientYBelowTracks(moveEvent.clientY)) {
					latestBelowStartUs = targetStartUs;
					setClipDragBelow({
						startUs: targetStartUs,
						durationUs: clip.durationUs,
						label: clip.name,
					});
					return;
				}
				latestBelowStartUs = null;
				setClipDragBelow(null);
				const targetTrackId =
					trackIdAtClientY(moveEvent.clientY) ?? clip.trackId;
				onPreview(() =>
					moveAudioClip(baseSession, clip.id, {
						startUs: targetStartUs,
						trackId: targetTrackId,
						overlapMode: "clamp",
					}),
				);
			},
			() => {
				const dropStartUs = latestBelowStartUs;
				latestBelowStartUs = null;
				setClipDragBelow(null);
				if (dropStartUs !== null) {
					let createdTrackId: string | null = null;
					onPreview(() => {
						const added = addAudioTrack(baseSession);
						createdTrackId = added.track.id;
						return moveAudioClip(added.session, clip.id, {
							startUs: dropStartUs,
							trackId: added.track.id,
							overlapMode: "clamp",
						});
					});
					if (createdTrackId) {
						onSelect({
							...EMPTY_AUDIO_SELECTION,
							clipIds: [clip.id],
							trackId: createdTrackId,
						});
					}
				}
			},
		);
	};

	const startDragEdit = (
		event: React.PointerEvent,
		apply: (dxUs: number, base: AudioSession) => AudioSession,
	) => {
		event.stopPropagation();
		const base = session;
		let started = false;
		trackPointerDrag(event, (dx) => {
			if (!started) {
				onCheckpoint();
				started = true;
			}
			const dxUs = (dx / pxPerSecond) * MICROSECONDS_PER_SECOND;
			onPreview(() => apply(dxUs, base));
		});
	};

	return (
		<div
			className="audio-tl"
			data-tool={tool}
			data-pool-version={poolVersion}
			style={
				{
					"--header-w": `${HEADER_WIDTH_PX}px`,
					"--track-h": `${trackHeight}px`,
				} as CSSProperties
			}
		>
			{toolbar}
			<div className="audio-tl-scroll" ref={scrollerRef}>
				<div
					className="audio-tl-inner"
					ref={innerRef}
					style={{ width: HEADER_WIDTH_PX + contentWidthPx }}
				>
					<div className="audio-tl-ruler-row">
						<div className="audio-tl-corner">
							<span>Tracks</span>
							<span>{session.tracks.length}</span>
						</div>
						<AudioRuler
							pxPerSecond={pxPerSecond}
							totalUs={spanSeconds * MICROSECONDS_PER_SECOND}
							playheadX={usToX(playheadUs)}
							onPointerDown={(event) => {
								scrubbingPlayheadRef.current = true;
								const initialUs = clientXToUs(event.clientX);
								onSeek(initialUs);
								onScrub?.(initialUs);
								trackPointerDrag(
									event,
									(_dx, _dy, moveEvent) => {
										const nextUs = clientXToUs(moveEvent.clientX);
										onSeek(nextUs);
										onScrub?.(nextUs);
									},
									() => {
										scrubbingPlayheadRef.current = false;
										onScrubEnd?.();
									},
								);
							}}
							onPlayheadPointerDown={(event) => {
								event.stopPropagation();
								scrubbingPlayheadRef.current = true;
								const initialUs = clientXToUs(event.clientX);
								onSeek(initialUs);
								onScrub?.(initialUs);
								trackPointerDrag(
									event,
									(_dx, _dy, moveEvent) => {
										const nextUs = clientXToUs(moveEvent.clientX);
										onSeek(nextUs);
										onScrub?.(nextUs);
									},
									() => {
										scrubbingPlayheadRef.current = false;
										onScrubEnd?.();
									},
								);
							}}
						/>
					</div>

					{session.tracks.map((track, trackIndex) => {
						const hue = trackHueFor(trackIndex);
						const rowHeightPx = trackHeights[track.id] ?? trackHeight;
						const hasAnySolo = session.tracks.some((t) => t.solo);
						const isEffectivelyMuted =
							track.muted || (hasAnySolo && !track.solo);
						const isFocused = selection.trackId === track.id;
						const trackClips = session.clips.filter(
							(clip) => clip.trackId === track.id,
						);
						const trackCrossfades = session.crossfades
							.map((xf) => ({
								xf,
								extent: computeCrossfadeExtent(session, xf),
							}))
							.filter(
								(
									item,
								): item is {
									xf: AudioCrossfade;
									extent: NonNullable<
										ReturnType<typeof computeCrossfadeExtent>
									>;
								} => item.extent !== null && item.extent.trackId === track.id,
							);
						const trackOpenSeams = openSeams.filter(
							(seam) => seam.trackId === track.id,
						);
						const isRangeActive =
							selection.range !== null &&
							(!selection.range.trackIds ||
								selection.range.trackIds.includes(track.id));

						const trackFirstClip = trackClips[0];
						const trackChannels = trackFirstClip
							? session.sources[trackFirstClip.sourceId]?.streams.find(
									(s) => s.streamId === trackFirstClip.streamId,
								)?.channels
							: undefined;

						return (
							<div
								key={track.id}
								className="audio-tl-row"
								style={
									{
										"--hue": hue,
										"--row-h": `${rowHeightPx}px`,
									} as CSSProperties
								}
								data-focused={isFocused ? "true" : undefined}
								data-locked={track.locked ? "true" : undefined}
								data-muted={isEffectivelyMuted ? "true" : undefined}
							>
								<div
									className="audio-tl-head"
									onPointerDown={() => {
										if (selection.trackId !== track.id) {
											onSelect({ ...selection, trackId: track.id });
										}
									}}
								>
									<div className="audio-head-main">
										<div className="audio-head-top">
											<span className="audio-head-id">
												{trackLabel(trackIndex)}
											</span>
											{editingTrackId === track.id ? (
												<input
													ref={(el) => {
														if (el && document.activeElement !== el) {
															el.focus();
															el.select();
														}
													}}
													className="audio-head-name-input"
													defaultValue={track.name}
													aria-label={`Rename ${trackLabel(trackIndex)}`}
													onClick={(e) => e.stopPropagation()}
													onBlur={(e) => {
														const next = e.target.value.trim();
														if (next && next !== track.name) {
															onCommit((curr) =>
																renameAudioTrack(curr, track.id, next),
															);
														}
														setEditingTrackId(null);
													}}
													onKeyDown={(e) => {
														if (e.key === "Enter") {
															e.currentTarget.blur();
														} else if (e.key === "Escape") {
															setEditingTrackId(null);
														}
													}}
												/>
											) : (
												<button
													type="button"
													className="audio-head-name"
													title={`${track.name} (double-click to rename)`}
													onDoubleClick={(e) => {
														e.stopPropagation();
														setEditingTrackId(track.id);
													}}
												>
													{track.name === trackLabel(trackIndex)
														? `Audio ${trackIndex + 1}`
														: track.name}
												</button>
											)}
											<span className="audio-head-ch">
												{formatChannelFormatBadge(trackChannels)}
											</span>
										</div>

										<div className="audio-head-controls">
											<div
												className="audio-head-db-pill"
												onPointerDown={(e) => e.stopPropagation()}
											>
												<InlineEditableValue
													ariaLabel={`${track.name} level dB`}
													buttonClassName="audio-head-db-btn"
													displayValue={
														track.levelDb <= TRACK_LEVEL_MIN_DB
															? "−∞"
															: track.levelDb.toFixed(1)
													}
													editValue={track.levelDb.toFixed(1)}
													inputClassName="audio-head-db-input"
													inputMode="decimal"
													onCommit={(raw) => {
														const parsed = parseNumberOrNull(raw);
														if (parsed === null) return;
														const clamped = Math.max(
															TRACK_LEVEL_MIN_DB,
															Math.min(TRACK_LEVEL_MAX_DB, parsed),
														);
														onCommit((curr) =>
															updateAudioTrack(curr, track.id, {
																levelDb: clamped,
															}),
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
																updateAudioTrack(curr, track.id, {
																	levelDb: val,
																}),
															),
														onScrubCommit: (val) =>
															onCommit((curr) =>
																updateAudioTrack(curr, track.id, {
																	levelDb: val,
																}),
															),
													}}
													title={`Track level (${formatDb(track.levelDb <= TRACK_LEVEL_MIN_DB ? Number.NEGATIVE_INFINITY : track.levelDb)} dB) · drag to scrub, Cmd/Ctrl+click for 0.0`}
												/>
											</div>

											<span
												className="audio-track-flags"
												onPointerDown={(e) => e.stopPropagation()}
											>
												<button
													type="button"
													className="audio-flag-btn"
													data-kind="lock"
													aria-pressed={track.locked}
													aria-label={`${track.locked ? "Unlock" : "Lock"} ${track.name}`}
													title={`${track.locked ? "Unlock" : "Lock"} ${track.name}`}
													onClick={(e) => {
														e.stopPropagation();
														onCommit((curr) =>
															updateAudioTrack(curr, track.id, {
																locked: !track.locked,
															}),
														);
													}}
												>
													{track.locked ? <Lock /> : <LockOpen />}
												</button>
												<button
													type="button"
													className="audio-flag-btn"
													data-kind="solo"
													aria-pressed={track.solo}
													aria-label={`Solo ${track.name}`}
													title={`Solo ${track.name}`}
													onClick={(e) => {
														e.stopPropagation();
														onCommit((curr) =>
															updateAudioTrack(curr, track.id, {
																solo: !track.solo,
															}),
														);
													}}
												>
													S
												</button>
												<button
													type="button"
													className="audio-flag-btn"
													data-kind="mute"
													aria-pressed={track.muted}
													aria-label={`Mute ${track.name}`}
													title={`Mute ${track.name}`}
													onClick={(e) => {
														e.stopPropagation();
														onCommit((curr) =>
															updateAudioTrack(curr, track.id, {
																muted: !track.muted,
															}),
														);
													}}
												>
													M
												</button>
												{session.tracks.length > 1 && (
													<button
														type="button"
														className="audio-flag-btn audio-flag-delete"
														disabled={track.locked}
														aria-label={`Delete ${track.name}`}
														title={
															track.locked
																? "Unlock track to delete"
																: `Delete ${track.name}`
														}
														onClick={(e) => {
															e.stopPropagation();
															onCommit((curr) =>
																removeAudioTrack(curr, track.id),
															);
															if (selection.trackId === track.id) {
																onSelect({ ...EMPTY_AUDIO_SELECTION });
															}
														}}
													>
														<Trash2 />
													</button>
												)}
											</span>
										</div>

										<div className="audio-head-meta">
											<span>
												{trackClips.length}{" "}
												{trackClips.length === 1 ? "Clip" : "Clips"}
											</span>
											<div onPointerDown={(e) => e.stopPropagation()}>
												<InlineEditableValue
													ariaLabel={`${track.name} stereo pan`}
													buttonClassName="audio-head-pan-btn"
													displayValue={formatPan(track.pan)}
													editValue={String(Math.round(track.pan * 100))}
													inputClassName="audio-head-db-input"
													inputMode="numeric"
													onCommit={(raw) => {
														const parsed = parseNumberOrNull(raw);
														if (parsed === null) return;
														const clamped = Math.max(
															-100,
															Math.min(100, Math.round(parsed)),
														);
														onCommit((curr) =>
															updateAudioTrack(curr, track.id, {
																pan: clamped / 100,
															}),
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
																updateAudioTrack(curr, track.id, {
																	pan: val / 100,
																}),
															),
														onScrubCommit: (val) =>
															onCommit((curr) =>
																updateAudioTrack(curr, track.id, {
																	pan: val / 100,
																}),
															),
													}}
													title={`Stereo pan (${formatPan(track.pan)}) · drag to scrub, Cmd/Ctrl+click for Center`}
												/>
											</div>
										</div>
									</div>

									<div className="audio-head-meter-well">
										<AudioStereoMeter
											peaks={trackMeters.get(track.id)}
											label={`${track.name} stereo meter`}
											orientation="vertical"
										/>
									</div>

									<TrackResizeHandle
										ariaLabel={`Resize ${track.name} height`}
										defaultHeight={trackHeight}
										height={rowHeightPx}
										maxHeight={MAX_TRACK_HEIGHT_PX}
										minHeight={MIN_TRACK_HEIGHT_PX}
										onHeightChange={(nextH) =>
											onTrackHeightChange(track.id, nextH)
										}
										onReset={() => onTrackHeightChange(track.id, null)}
									/>
								</div>

								<div
									className="audio-tl-lane"
									data-track-id={track.id}
									ref={(el) => {
										if (el) laneRefs.current.set(track.id, el);
										else laneRefs.current.delete(track.id);
									}}
									onPointerDown={(e) => handleLanePointerDown(e, track)}
									onPointerMove={(e) => {
										if (tool === "blade") {
											setBladeHover({
												trackId: track.id,
												us: clientXToUs(e.clientX),
											});
										}
									}}
									onPointerLeave={() => setBladeHover(null)}
									onDragOver={(e) => {
										const hasFiles = e.dataTransfer.types.includes("Files");
										const hasInternal = e.dataTransfer.types.includes(
											"application/x-yaffw-audio-source",
										);
										if (!hasFiles && !hasInternal) return;
										e.preventDefault();
										setDropIndicator({
											trackId: track.id,
											us: clientXToUs(e.clientX),
										});
									}}
									onDragLeave={() => setDropIndicator(null)}
									onDrop={(e) => {
										e.preventDefault();
										const atUs = clientXToUs(e.clientX);
										setDropIndicator(null);
										const internalPayload = e.dataTransfer.getData(
											"application/x-yaffw-audio-source",
										);
										if (internalPayload) {
											try {
												const parsed = JSON.parse(internalPayload) as {
													sourceId: string;
													streamId?: string;
												};
												if (parsed.sourceId) {
													onDropSourceOnTrack(
														parsed.sourceId,
														parsed.streamId,
														track.id,
														atUs,
													);
												}
											} catch {
												// Ignore malformed drag data
											}
											return;
										}
										if (e.dataTransfer.files.length > 0) {
											onDropFilesOnTrack(
												e.dataTransfer.files,
												trackIndex,
												atUs,
											);
										}
									}}
								>
									{trackClips.map((clip) => {
										const wf = pool.getWaveform(clip.sourceId, clip.streamId);
										return (
											<AudioTimelineClip
												key={clip.id}
												clip={clip}
												waveformSamples={
													wf?.status === "ready" ? wf.samples : null
												}
												waveformLoading={wf?.status === "loading"}
												pxPerSecond={pxPerSecond}
												tool={tool}
												locked={track.locked}
												selected={selection.clipIds.includes(clip.id)}
												onPointerDown={(e) =>
													handleClipPointerDown(e, clip, track)
												}
												onTrim={(edge) => (e) => {
													if (track.locked) return;
													startDragEdit(e, (dxUs, base) =>
														trimAudioClip(
															base,
															clip.id,
															edge,
															Math.round(dxUs),
														),
													);
												}}
												onFade={(edge) => (e) => {
													if (track.locked) return;
													onSelect({
														...EMPTY_AUDIO_SELECTION,
														clipIds: [clip.id],
														trackId: clip.trackId,
													});
													startDragEdit(e, (dxUs, base) => {
														const nextUs = Math.max(
															0,
															Math.min(
																clip.durationUs,
																Math.round(
																	edge === "in"
																		? clip.fadeInUs + dxUs
																		: clip.fadeOutUs - dxUs,
																),
															),
														);
														return updateAudioClip(
															base,
															clip.id,
															edge === "in"
																? { fadeInUs: nextUs }
																: { fadeOutUs: nextUs },
														);
													});
												}}
												onFadeReset={(edge) => {
													if (track.locked) return;
													onCommit((curr) =>
														updateAudioClip(
															curr,
															clip.id,
															edge === "in"
																? { fadeInUs: 0 }
																: { fadeOutUs: 0 },
														),
													);
												}}
												onGainDrag={(e) => {
													if (track.locked) return;
													e.stopPropagation();
													const bodyRect = (
														e.currentTarget as HTMLElement
													).parentElement?.getBoundingClientRect();
													if (!bodyRect || bodyRect.height <= 0) return;
													const startDb = clip.gainDb;
													let started = false;
													trackPointerDrag(e, (_dx, dy) => {
														if (!started) {
															onCheckpoint();
															started = true;
														}
														const rangeDb = CLIP_GAIN_MAX_DB - CLIP_GAIN_MIN_DB;
														const nextDb =
															Math.round(
																Math.max(
																	CLIP_GAIN_MIN_DB,
																	Math.min(
																		CLIP_GAIN_MAX_DB,
																		startDb -
																			(dy / (bodyRect.height * 0.88)) * rangeDb,
																	),
																) * 2,
															) / 2;
														onPreview((curr) =>
															updateAudioClip(curr, clip.id, {
																gainDb: nextDb,
															}),
														);
													});
												}}
												onGainReset={() => {
													if (track.locked) return;
													onCommit((curr) =>
														updateAudioClip(curr, clip.id, { gainDb: 0 }),
													);
												}}
											/>
										);
									})}

									{trackCrossfades.map(({ xf, extent }) => {
										const rawWidth = usToX(extent.effectiveDurationUs);
										const widthPx = Math.max(24, rawWidth);
										const leftPx =
											widthPx > rawWidth
												? usToX(extent.atUs) - widthPx / 2
												: usToX(extent.fromUs);
										return (
											<button
												key={xf.id}
												type="button"
												className="audio-tl-xfade"
												data-selected={
													selection.crossfadeId === xf.id ? "true" : undefined
												}
												data-limited={
													extent.limitedByHandles ? "true" : undefined
												}
												style={{ left: leftPx, width: widthPx }}
												title={`Crossfade ${formatDurationCompact(extent.effectiveDurationUs)} (${xf.curve})${extent.limitedByHandles ? " · limited by handles" : ""}`}
												aria-label={`Select crossfade ${formatDurationCompact(extent.effectiveDurationUs)}`}
												onPointerDown={(e) => {
													e.stopPropagation();
													onSelect({
														...EMPTY_AUDIO_SELECTION,
														crossfadeId: xf.id,
														trackId: track.id,
													});
												}}
												onClick={(e) => {
													e.stopPropagation();
													onSelect({
														...EMPTY_AUDIO_SELECTION,
														crossfadeId: xf.id,
														trackId: track.id,
													});
												}}
											>
												<svg
													viewBox="0 0 100 100"
													preserveAspectRatio="none"
													aria-hidden="true"
												>
													<polyline
														points={crossfadeSvgPoints("out", xf.curve)}
													/>
													<polyline
														points={crossfadeSvgPoints("in", xf.curve)}
													/>
												</svg>
												<span className="audio-tl-xfade-badge">
													{formatDurationCompact(extent.effectiveDurationUs)}
												</span>
												{!track.locked &&
													(["start", "end"] as const).map((side) => (
														<span
															key={side}
															className="audio-tl-xfade-edge"
															data-side={side}
															onPointerDown={(e) => {
																onSelect({
																	...EMPTY_AUDIO_SELECTION,
																	crossfadeId: xf.id,
																	trackId: track.id,
																});
																startDragEdit(e, (dxUs, base) =>
																	updateCrossfade(base, xf.id, {
																		durationUs: Math.max(
																			MIN_CROSSFADE_DURATION_US,
																			Math.round(
																				xf.durationUs +
																					(side === "end"
																						? 2 * dxUs
																						: -2 * dxUs),
																			),
																		),
																	}),
																);
															}}
														/>
													))}
											</button>
										);
									})}

									{tool === "select" &&
										!track.locked &&
										trackOpenSeams.map((seam) => (
											<button
												key={`${seam.leftClip.id}>${seam.rightClip.id}`}
												type="button"
												className="audio-tl-edit-point"
												style={{ left: usToX(seam.atUs) }}
												title="Add crossfade at this seam"
												aria-label="Add crossfade at this seam"
												onPointerDown={(e) => {
													e.stopPropagation();
													const result = setCrossfade(session, {
														leftClipId: seam.leftClip.id,
														rightClipId: seam.rightClip.id,
														curve: "equal-power",
														autoMakeRoom: true,
													});
													if (result.crossfade) {
														const createdId = result.crossfade.id;
														onCommit(() => result.session);
														onSelect({
															...EMPTY_AUDIO_SELECTION,
															crossfadeId: createdId,
															trackId: track.id,
														});
													}
												}}
											>
												<Plus />
											</button>
										))}

									{isRangeActive && selection.range && (
										<span
											className="audio-tl-range"
											style={{
												left: usToX(selection.range.startUs),
												width: Math.max(
													2,
													usToX(
														selection.range.endUs - selection.range.startUs,
													),
												),
											}}
										/>
									)}

									{dropIndicator?.trackId === track.id && (
										<span
											className="audio-tl-drop"
											style={{ left: usToX(dropIndicator.us) }}
										/>
									)}

									{tool === "blade" && bladeHover?.trackId === track.id && (
										<span
											className="audio-tl-blade"
											style={{ left: usToX(bladeHover.us) }}
										/>
									)}
								</div>
							</div>
						);
					})}

					{(newTrackDropUs !== null || clipDragBelow !== null) && (
						<div
							className="audio-tl-row audio-tl-ghost-row"
							data-testid="audio-ghost-track"
							style={
								{
									"--hue": trackHueFor(session.tracks.length),
									"--row-h": `${trackHeight}px`,
								} as CSSProperties
							}
							onDragEnter={handleNewTrackDragEnter}
							onDragOver={handleNewTrackDragOver}
							onDragLeave={handleNewTrackDragLeave}
							onDrop={handleNewTrackDrop}
						>
							<div className="audio-tl-head audio-tl-ghost-head">
								<div className="audio-head-main">
									<div className="audio-head-top">
										<span className="audio-head-id">
											{trackLabel(session.tracks.length)}
										</span>
										<span className="audio-head-name">New track</span>
									</div>
									<div className="audio-head-meta">
										<span>Release to create</span>
									</div>
								</div>
							</div>
							<div className="audio-tl-lane audio-tl-ghost-lane">
								{(() => {
									const ghostStartUs =
										clipDragBelow?.startUs ?? newTrackDropUs ?? 0;
									const ghostWidthPx = clipDragBelow
										? Math.max(48, usToX(clipDragBelow.durationUs))
										: 168;
									return (
										<>
											<span
												className="audio-tl-drop"
												style={{ left: usToX(ghostStartUs) }}
											/>
											<div
												className="audio-tl-ghost-clip"
												style={{
													left: usToX(ghostStartUs),
													width: ghostWidthPx,
												}}
											>
												<span>
													{clipDragBelow
														? clipDragBelow.label
														: `Drop to create ${trackLabel(session.tracks.length)}`}
												</span>
											</div>
										</>
									);
								})()}
							</div>
						</div>
					)}

					<div
						className="audio-tl-below"
						onDragEnter={handleNewTrackDragEnter}
						onDragOver={handleNewTrackDragOver}
						onDragLeave={handleNewTrackDragLeave}
						onDrop={handleNewTrackDrop}
					>
						<div className="audio-tl-row audio-tl-add-row">
							<div className="audio-tl-head">
								<button
									type="button"
									className="audio-tl-add-track"
									onClick={() =>
										onCommit((curr) => addAudioTrack(curr).session)
									}
								>
									<Plus />
									Add track
								</button>
							</div>
							<div className="audio-tl-lane-empty" />
						</div>
					</div>

					<span
						className="audio-playhead"
						style={{ left: HEADER_WIDTH_PX + usToX(playheadUs) }}
					/>
				</div>
			</div>
		</div>
	);
}

function AudioTimelineClip({
	clip,
	waveformSamples,
	waveformLoading,
	pxPerSecond,
	tool,
	locked,
	selected,
	onPointerDown,
	onTrim,
	onFade,
	onFadeReset,
	onGainDrag,
	onGainReset,
}: {
	clip: AudioClip;
	waveformSamples: Float32Array | readonly number[] | null;
	waveformLoading: boolean;
	pxPerSecond: number;
	tool: AudioTool;
	locked: boolean;
	selected: boolean;
	onPointerDown: (event: React.PointerEvent) => void;
	onTrim: (edge: "head" | "tail") => (event: React.PointerEvent) => void;
	onFade: (edge: "in" | "out") => (event: React.PointerEvent) => void;
	onFadeReset: (edge: "in" | "out") => void;
	onGainDrag: (event: React.PointerEvent) => void;
	onGainReset: () => void;
}) {
	const widthPx = Math.max(
		4,
		(clip.durationUs / MICROSECONDS_PER_SECOND) * pxPerSecond,
	);
	const fadeInPx = (clip.fadeInUs / MICROSECONDS_PER_SECOND) * pxPerSecond;
	const fadeOutPx = (clip.fadeOutUs / MICROSECONDS_PER_SECOND) * pxPerSecond;
	const maxHandleOffset = Math.max(2, widthPx - 11);
	const fadeInHandleLeft = Math.max(
		2,
		Math.min(maxHandleOffset, fadeInPx > 4.5 ? fadeInPx - 4.5 : 2),
	);
	const fadeOutHandleRight = Math.max(
		2,
		Math.min(maxHandleOffset, fadeOutPx > 4.5 ? fadeOutPx - 4.5 : 2),
	);

	const buildFadeCurvePoints = (direction: "in" | "out") => {
		const fadeWidth = direction === "in" ? fadeInPx : fadeOutPx;
		const pts: string[] = [];
		for (let i = 0; i <= 20; i += 1) {
			const t = i / 20;
			const gain = evaluateFadeGain(
				direction === "in" ? t : 1 - t,
				clip.fadeCurve,
			);
			const px =
				direction === "in"
					? t * fadeWidth
					: widthPx - fadeWidth + t * fadeWidth;
			pts.push(`${px.toFixed(1)},${((1 - gain) * 100).toFixed(1)}`);
		}
		return pts.join(" ");
	};

	const buildFadePolygon = (direction: "in" | "out", curvePoints: string) => {
		const corner = direction === "in" ? "0,0" : `${widthPx.toFixed(1)},0`;
		return `${corner} ${curvePoints}`;
	};

	const fadeInCurvePoints = fadeInPx > 0.5 ? buildFadeCurvePoints("in") : null;
	const fadeOutCurvePoints =
		fadeOutPx > 0.5 ? buildFadeCurvePoints("out") : null;

	const canDirectEdit = tool === "select" && !locked;

	return (
		<div
			className="audio-tl-clip"
			data-clip-id={clip.id}
			data-selected={selected ? "true" : undefined}
			style={{
				left: (clip.startUs / MICROSECONDS_PER_SECOND) * pxPerSecond,
				width: widthPx,
			}}
			onPointerDown={onPointerDown}
		>
			<div className="audio-tl-clip-body">
				<AudioWaveformCanvas
					samples={waveformSamples}
					sourceDurationUs={clip.sourceDurationUs}
					fromUs={clip.sourceInUs}
					toUs={clipSourceOutUs(clip)}
					gainDb={clip.gainDb}
					loading={waveformLoading}
					bottomInsetPx={18}
				/>
				{(fadeInCurvePoints || fadeOutCurvePoints) && (
					<svg
						className="audio-fade-shade"
						viewBox={`0 0 ${Math.max(1, widthPx)} 100`}
						preserveAspectRatio="none"
						aria-hidden="true"
					>
						{fadeInCurvePoints && (
							<>
								<polygon points={buildFadePolygon("in", fadeInCurvePoints)} />
								<polyline points={fadeInCurvePoints} />
							</>
						)}
						{fadeOutCurvePoints && (
							<>
								<polygon points={buildFadePolygon("out", fadeOutCurvePoints)} />
								<polyline points={fadeOutCurvePoints} />
							</>
						)}
					</svg>
				)}
				{canDirectEdit && (
					<span
						className="audio-gain-line"
						style={{ top: `${gainDbToPercentY(clip.gainDb)}%` }}
						title={`Clip gain ${formatDb(clip.gainDb, 1)} dB · drag vertically, double-click to reset`}
						onPointerDown={onGainDrag}
						onDoubleClick={(e) => {
							e.stopPropagation();
							onGainReset();
						}}
					/>
				)}
				<div className="audio-tl-clip-label">
					<span title={clip.name}>{clip.name}</span>
					{Math.abs(clip.gainDb) > 0.05 && (
						<em>{formatDb(clip.gainDb, 1)} dB</em>
					)}
				</div>
			</div>
			{canDirectEdit && (
				<>
					<span
						className="audio-trim-edge"
						data-edge="in"
						title="Trim clip head"
						onPointerDown={onTrim("head")}
					/>
					<span
						className="audio-trim-edge"
						data-edge="out"
						title="Trim clip tail"
						onPointerDown={onTrim("tail")}
					/>
					<span
						className="audio-fade-handle"
						data-edge="in"
						data-active={clip.fadeInUs > 0 ? "true" : undefined}
						style={{ left: fadeInHandleLeft }}
						title={`Fade in ${formatDurationCompact(clip.fadeInUs)} · drag horizontally, double-click to reset`}
						onPointerDown={onFade("in")}
						onDoubleClick={(e) => {
							e.stopPropagation();
							onFadeReset("in");
						}}
					/>
					<span
						className="audio-fade-handle"
						data-edge="out"
						data-active={clip.fadeOutUs > 0 ? "true" : undefined}
						style={{ right: fadeOutHandleRight }}
						title={`Fade out ${formatDurationCompact(clip.fadeOutUs)} · drag horizontally, double-click to reset`}
						onPointerDown={onFade("out")}
						onDoubleClick={(e) => {
							e.stopPropagation();
							onFadeReset("out");
						}}
					/>
				</>
			)}
		</div>
	);
}
