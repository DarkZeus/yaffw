import {
	AlertCircle,
	Magnet,
	MousePointer2,
	Redo2,
	Rows3,
	Scissors,
	TextCursorInput,
	Undo2,
	X,
	ZoomIn,
} from "lucide-react";
import {
	type DragEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
	type AudioSession,
	type AudioSessionHistory,
	type AudioSourceDescriptor,
	addAudioTrack,
	canRedoAudioSession,
	canUndoAudioSession,
	checkpointAudioSession,
	commitAudioSession,
	createAudioSessionHistory,
	createEmptyAudioSession,
	deleteAudioClips,
	importAudioSources,
	insertCutSelection,
	placeAudioSourceOnTrack,
	previewAudioSession,
	redoAudioSession,
	removeCrossfade,
	rippleDeleteRange,
	sessionDurationUs,
	splitAudioClipsAt,
	undoAudioSession,
} from "@/editor-core/audio-session";
import type { ReadyMediaAsset, Selection } from "@/editor-core/model";
import { useReleasePointerFocus } from "@/editor-next/preview/keyboard/release-pointer-focus";
import { EditorWorkbenchLayout } from "@/editor-next/workbench/frame/editor-workbench-layout";
import { WorkbenchAppearance } from "@/editor-next/workbench/frame/workbench-appearance";
import { MediaDropZone, PlayheadCenterButton } from "@/editor-timeline";
import { errorMessage } from "@/lib/error-message";
import { cn } from "@/lib/utils";
import { AudioMixPlayer, toAudioSourceDescriptor } from "./audio-mix-player";
import { AudioExportPanel } from "./AudioExportPanel";
import { AudioFilesDrawer } from "./AudioFilesDrawer";
import { AudioInspector } from "./AudioInspector";
import type { StereoPeakPair } from "./AudioStereoMeter";
import { AudioTimeline } from "./AudioTimeline";
import { AudioTransportRegion } from "./AudioTransportRegion";
import {
	AUDIO_WORKSPACE_FILE_ACCEPT,
	isTypingTarget,
	stripExtension,
} from "./format";
import {
	AudioMediaSourcePool,
	type AudioSourceRecord,
	type AudioSourceStream,
} from "./media-source-pool";
import {
	type AudioTool,
	type AudioWorkspaceSelection,
	EMPTY_AUDIO_SELECTION,
} from "./workspace-types";
import "./audio-workspace.css";

export type AudioCutSelectionHandoff = {
	asset: ReadyMediaAsset;
	file: File;
	selection: Selection;
};

export type AudioWorkspaceProps = {
	active: boolean;
	cutSelectionHandoff: AudioCutSelectionHandoff | null;
	/** Optional pool injection for unit testing without real Mediabunny/Worker calls. */
	sourcePool?: AudioMediaSourcePool;
};

const METER_FLOOR_DB = -60;
const METER_DECAY_DB_PER_SEC = 28;
const SILENT_PAIR: StereoPeakPair = [
	Number.NEGATIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
];

const SUPPORTED_AUDIO_FORMATS = [
	"WAV",
	"MP3",
	"M4A",
	"FLAC",
	"OGG",
	"MP4",
	"MOV",
	"MKV",
	"WebM",
];

function decayChannel(
	currentDb: number,
	targetDb: number,
	dtSec: number,
): number {
	const fallen = Number.isFinite(currentDb)
		? currentDb - METER_DECAY_DB_PER_SEC * dtSec
		: Number.NEGATIVE_INFINITY;
	const best = Math.max(targetDb, fallen);
	return best <= METER_FLOOR_DB ? Number.NEGATIVE_INFINITY : best;
}

function isSilentPair(pair: StereoPeakPair): boolean {
	return pair[0] <= METER_FLOOR_DB && pair[1] <= METER_FLOOR_DB;
}

export function AudioWorkspace({
	active,
	cutSelectionHandoff,
	sourcePool,
}: AudioWorkspaceProps) {
	const ownsPoolRef = useRef(!sourcePool);
	const poolRef = useRef<AudioMediaSourcePool | null>(sourcePool ?? null);
	if (!poolRef.current) {
		poolRef.current = new AudioMediaSourcePool();
	}
	const pool = poolRef.current;

	const playerRef = useRef<AudioMixPlayer | null>(null);
	if (!playerRef.current) {
		playerRef.current = new AudioMixPlayer(pool);
	}
	const player = playerRef.current;

	const poolVersion = useSyncExternalStore(
		useCallback((listener) => pool.subscribe(listener), [pool]),
		useCallback(() => pool.getVersion(), [pool]),
		() => 0,
	);

	const [history, setHistory] = useState<AudioSessionHistory>(() =>
		createAudioSessionHistory(createEmptyAudioSession()),
	);
	const session = history.present;
	const [selection, setSelection] = useState<AudioWorkspaceSelection>(
		EMPTY_AUDIO_SELECTION,
	);
	const [tool, setTool] = useState<AudioTool>("select");
	const [snapEnabled, setSnapEnabled] = useState(true);
	const [loopEnabled, setLoopEnabled] = useState(false);
	const [playheadFollowEnabled, setPlayheadFollowEnabled] = useState(false);
	const [zoomX, setZoomX] = useState(1);
	const [trackHeight, setTrackHeight] = useState(96);
	const [trackHeights, setTrackHeights] = useState<Record<string, number>>({});
	const [newSourceIds, setNewSourceIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [scrubbing, setScrubbing] = useState(false);
	const [importBusy, setImportBusy] = useState(false);
	const [importError, setImportError] = useState<string | null>(null);
	const [draggingFiles, setDraggingFiles] = useState(false);

	const [playing, setPlaying] = useState(false);
	const [playheadUs, setPlayheadUs] = useState(0);
	const [masterMeter, setMasterMeter] = useState<StereoPeakPair>(SILENT_PAIR);
	const [trackMeters, setTrackMeters] = useState<
		ReadonlyMap<string, StereoPeakPair>
	>(() => new Map());

	const fileInputRef = useRef<HTMLInputElement>(null);
	const poolFileInputRef = useRef<HTMLInputElement>(null);
	const meterStateRef = useRef<{
		master: StereoPeakPair;
		tracks: Map<string, StereoPeakPair>;
	}>({
		master: SILENT_PAIR,
		tracks: new Map(),
	});

	useReleasePointerFocus(active);

	const sources = useMemo(() => {
		void poolVersion;
		return pool.listSources();
	}, [pool, poolVersion]);

	const sourceClipCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const clip of session.clips) {
			counts.set(clip.sourceId, (counts.get(clip.sourceId) ?? 0) + 1);
		}
		return counts;
	}, [session.clips]);

	const orderedSources = useMemo(() => {
		if (newSourceIds.size === 0) return sources;
		const fresh: AudioSourceRecord[] = [];
		const rest: AudioSourceRecord[] = [];
		for (const src of sources) {
			const isFreshUnplaced =
				newSourceIds.has(src.id) && (sourceClipCounts.get(src.id) ?? 0) === 0;
			if (isFreshUnplaced) fresh.push(src);
			else rest.push(src);
		}
		return [...fresh, ...rest];
	}, [sources, newSourceIds, sourceClipCounts]);

	const totalUs = useMemo(() => sessionDurationUs(session), [session]);
	const hasWork = session.clips.length > 0 || sources.length > 0;
	const isEmpty = session.tracks.length === 0 && session.clips.length === 0;
	const hasCutAudioHandoff =
		cutSelectionHandoff !== null &&
		cutSelectionHandoff.asset.tracks.audio.length > 0;

	const commit = useCallback(
		(updater: (current: AudioSession) => AudioSession) => {
			setHistory((prev) => commitAudioSession(prev, updater(prev.present)));
		},
		[],
	);

	const preview = useCallback(
		(updater: (current: AudioSession) => AudioSession) => {
			setHistory((prev) => previewAudioSession(prev, updater(prev.present)));
		},
		[],
	);

	const checkpoint = useCallback(() => {
		setHistory((prev) => checkpointAudioSession(prev));
	}, []);

	const undo = useCallback(() => {
		setHistory((prev) => undoAudioSession(prev));
	}, []);

	const redo = useCallback(() => {
		setHistory((prev) => redoAudioSession(prev));
	}, []);

	// Sync session mix changes live to AudioMixPlayer (zero reschedule for fader/pan/mute/solo/clipGain)
	useEffect(() => {
		player.syncSession(session);
	}, [player, session]);

	// Sync loop range to AudioMixPlayer
	useEffect(() => {
		if (!loopEnabled) {
			player.setLoopRange(null);
			return;
		}
		if (selection.range && selection.range.endUs > selection.range.startUs) {
			player.setLoopRange({
				startUs: selection.range.startUs,
				endUs: selection.range.endUs,
			});
		} else if (totalUs > 0) {
			player.setLoopRange({ startUs: 0, endUs: totalUs });
		} else {
			player.setLoopRange(null);
		}
	}, [player, loopEnabled, selection.range, totalUs]);

	// Pause playback cleanly when switching away from the Audio tab
	useEffect(() => {
		if (!active && player.isPlaying()) {
			const pos = player.pause();
			setPlaying(false);
			setPlayheadUs(pos);
		}
	}, [active, player]);

	// Manage engine & owned pool lifecycle safely across React StrictMode remounts
	useEffect(() => {
		const ownsPool = ownsPoolRef.current;
		player.reactivate();
		return () => {
			player.dispose();
			if (ownsPool) {
				pool.dispose();
			}
		};
	}, [player, pool]);

	// Unload protection whenever the Audio workspace holds loaded sources or clips
	useEffect(() => {
		if (!hasWork) return;
		const handleBeforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
		};
		window.addEventListener("beforeunload", handleBeforeUnload);
		return () => {
			window.removeEventListener("beforeunload", handleBeforeUnload);
		};
	}, [hasWork]);

	// Playhead & live stereo meter rAF loop (decays cleanly when paused/stopped, then idles)
	useEffect(() => {
		let rafId = 0;
		let prevTime = performance.now();
		let running = true;

		const tick = (now: number) => {
			if (!running) return;
			const dtSec = Math.max(0.001, Math.min(0.1, (now - prevTime) / 1000));
			prevTime = now;

			const isNowPlaying = player.isPlaying();
			const isNowScrubbing = player.isScrubbing();
			if (isNowPlaying) {
				const pos = player.getPositionUs();
				setPlayheadUs(pos);
			} else if (playing) {
				setPlaying(false);
			}

			const reading = player.readMeters();
			const prevMaster = meterStateRef.current.master;
			const nextMaster: StereoPeakPair = [
				decayChannel(prevMaster[0], reading.master[0], dtSec),
				decayChannel(prevMaster[1], reading.master[1], dtSec),
			];

			const nextTracks = new Map<string, StereoPeakPair>();
			const trackIds = new Set([
				...meterStateRef.current.tracks.keys(),
				...reading.tracks.keys(),
			]);
			let anyActiveMeter = !isSilentPair(nextMaster);

			for (const id of trackIds) {
				const prevPair = meterStateRef.current.tracks.get(id) ?? SILENT_PAIR;
				const targetPair = reading.tracks.get(id) ?? SILENT_PAIR;
				const decayed: StereoPeakPair = [
					decayChannel(prevPair[0], targetPair[0], dtSec),
					decayChannel(prevPair[1], targetPair[1], dtSec),
				];
				if (!isSilentPair(decayed)) {
					nextTracks.set(id, decayed);
					anyActiveMeter = true;
				}
			}

			meterStateRef.current = { master: nextMaster, tracks: nextTracks };
			setMasterMeter(nextMaster);
			setTrackMeters(nextTracks);

			if (isNowPlaying || isNowScrubbing || anyActiveMeter) {
				rafId = requestAnimationFrame(tick);
			}
		};

		if (
			playing ||
			scrubbing ||
			!isSilentPair(meterStateRef.current.master) ||
			meterStateRef.current.tracks.size > 0
		) {
			rafId = requestAnimationFrame(tick);
		}

		return () => {
			running = false;
			if (rafId) cancelAnimationFrame(rafId);
		};
	}, [playing, scrubbing, player]);

	const handleTogglePlay = useCallback(() => {
		if (session.clips.length === 0) return;
		if (player.isPlaying()) {
			const pos = player.pause();
			setPlaying(false);
			setPlayheadUs(pos);
			return;
		}
		const startFrom =
			loopEnabled &&
			selection.range &&
			selection.range.endUs > selection.range.startUs &&
			(playheadUs < selection.range.startUs ||
				playheadUs >= selection.range.endUs)
				? selection.range.startUs
				: playheadUs >= totalUs
					? 0
					: playheadUs;
		setPlayheadUs(startFrom);
		setPlaying(true);
		void player.play(session, startFrom);
	}, [player, session, playheadUs, totalUs, loopEnabled, selection.range]);

	const handleSeek = useCallback(
		(us: number, maxDurationUs?: number) => {
			const boundUs = Math.max(0, maxDurationUs ?? totalUs);
			const clamped = Math.max(0, Math.min(Math.round(us), boundUs));
			setPlayheadUs(clamped);
			player.seek(clamped);
		},
		[player, totalUs],
	);

	const handleSeekByUs = useCallback(
		(deltaUs: number) => {
			handleSeek(playheadUs + deltaUs);
		},
		[handleSeek, playheadUs],
	);

	const handleScrub = useCallback(
		(us: number) => {
			if (playing) return;
			const clamped = Math.max(0, Math.min(Math.round(us), totalUs));
			setScrubbing(true);
			player.scrubAt(session, clamped);
		},
		[playing, totalUs, player, session],
	);

	const handleScrubEnd = useCallback(() => {
		player.stopScrub();
		setScrubbing(false);
	}, [player]);

	const handleTrackHeightChange = useCallback(
		(trackId: string, nextHeightPx: number | null) => {
			setTrackHeights((prev) => {
				if (nextHeightPx === null) {
					if (!(trackId in prev)) return prev;
					const copy = { ...prev };
					delete copy[trackId];
					return copy;
				}
				return { ...prev, [trackId]: nextHeightPx };
			});
		},
		[],
	);

	// Keep playhead clamped within timeline duration when edits shrink the session
	useEffect(() => {
		if (!playing && playheadUs > totalUs) {
			const clamped = Math.max(0, totalUs);
			setPlayheadUs(clamped);
			player.seek(clamped);
		}
	}, [playing, playheadUs, totalUs, player]);

	const handleReturnToStart = useCallback(() => {
		setPlayheadUs(0);
		player.seek(0);
	}, [player]);

	const handleImportFiles = useCallback(
		async (
			files: Iterable<File>,
			options?: { targetTrackIndex?: number; startUs?: number },
		) => {
			const fileList = Array.from(files);
			if (fileList.length === 0) return;
			setImportBusy(true);
			setImportError(null);

			const descriptors: AudioSourceDescriptor[] = [];
			const errors: string[] = [];

			for (const file of fileList) {
				try {
					const record = await pool.importFile(file);
					descriptors.push(toAudioSourceDescriptor(record));
				} catch (error) {
					errors.push(errorMessage(error));
				}
			}

			if (descriptors.length > 0) {
				let firstAddedClipId: string | null = null;
				let firstTrackId: string | null = null;
				commit((curr) => {
					const result = importAudioSources(curr, descriptors, {
						targetTrackIndex: options?.targetTrackIndex ?? 0,
						startUs: options?.startUs,
					});
					firstAddedClipId = result.addedClipIds[0] ?? null;
					firstTrackId =
						result.session.clips.find((c) => c.id === firstAddedClipId)
							?.trackId ??
						result.session.tracks[0]?.id ??
						null;
					return result.session;
				});
				if (firstAddedClipId) {
					setSelection({
						...EMPTY_AUDIO_SELECTION,
						clipIds: [firstAddedClipId],
						trackId: firstTrackId,
					});
				}
			}

			if (errors.length > 0) {
				setImportError(errors.join(" "));
			}
			setImportBusy(false);
		},
		[pool, commit],
	);

	const handleAddFilesToPool = useCallback(
		async (files: Iterable<File>) => {
			const fileList = Array.from(files);
			if (fileList.length === 0) return;
			setImportBusy(true);
			setImportError(null);

			const descriptors: AudioSourceDescriptor[] = [];
			const errors: string[] = [];

			for (const file of fileList) {
				try {
					const record = await pool.importFile(file);
					descriptors.push(toAudioSourceDescriptor(record));
				} catch (error) {
					errors.push(errorMessage(error));
				}
			}

			if (descriptors.length > 0) {
				setNewSourceIds((prev) => {
					const next = new Set(prev);
					for (const descriptor of descriptors) {
						next.add(descriptor.sourceId);
					}
					return next;
				});
				commit((curr) => {
					const nextSources = { ...curr.sources };
					for (const descriptor of descriptors) {
						nextSources[descriptor.sourceId] = descriptor;
					}
					return { ...curr, sources: nextSources };
				});
			}

			if (errors.length > 0) {
				setImportError(errors.join(" "));
			}
			setImportBusy(false);
		},
		[pool, commit],
	);

	const handleInsertCutSelection = useCallback(async () => {
		if (
			!cutSelectionHandoff ||
			cutSelectionHandoff.asset.tracks.audio.length === 0
		) {
			return;
		}
		setImportBusy(true);
		setImportError(null);
		try {
			const record = await pool.importFile(cutSelectionHandoff.file);
			const descriptor = toAudioSourceDescriptor(record);
			let firstAddedClipId: string | null = null;
			let firstTrackId: string | null = null;
			commit((curr) => {
				const result = insertCutSelection(curr, {
					source: descriptor,
					selection: {
						startUs: cutSelectionHandoff.selection.startUs,
						endUs: cutSelectionHandoff.selection.endUs,
					},
				});
				firstAddedClipId = result.addedClipIds[0] ?? null;
				firstTrackId =
					result.session.clips.find((c) => c.id === firstAddedClipId)
						?.trackId ??
					result.session.tracks[0]?.id ??
					null;
				return result.session;
			});
			if (firstAddedClipId) {
				setSelection({
					...EMPTY_AUDIO_SELECTION,
					clipIds: [firstAddedClipId],
					trackId: firstTrackId,
				});
			}
		} catch (error) {
			setImportError(errorMessage(error));
		} finally {
			setImportBusy(false);
		}
	}, [cutSelectionHandoff, pool, commit]);

	const handlePlaceSourceFromFiles = useCallback(
		(source: AudioSourceRecord, stream?: AudioSourceStream) => {
			const descriptor = toAudioSourceDescriptor(source);
			if (!stream) {
				const focusedIdx = Math.max(
					0,
					session.tracks.findIndex((t) => t.id === selection.trackId),
				);
				commit(
					(curr) =>
						importAudioSources(curr, [descriptor], {
							targetTrackIndex: focusedIdx,
						}).session,
				);
				return;
			}
			const targetTrack =
				session.tracks.find((t) => t.id === selection.trackId) ??
				session.tracks[0];
			if (!targetTrack) {
				commit((curr) => importAudioSources(curr, [descriptor]).session);
				return;
			}
			commit((curr) => {
				const withSource: AudioSession = curr.sources[descriptor.sourceId]
					? curr
					: {
							...curr,
							sources: { ...curr.sources, [descriptor.sourceId]: descriptor },
						};
				return placeAudioSourceOnTrack(withSource, {
					sourceId: descriptor.sourceId,
					streamId: stream.streamId,
					trackId: targetTrack.id,
				}).session;
			});
		},
		[session.tracks, selection.trackId, commit],
	);

	const handleDropSourceOnTrack = useCallback(
		(
			sourceId: string,
			streamId: string | undefined,
			trackId: string,
			startUs: number,
		) => {
			const record = pool.getSource(sourceId);
			if (!record) return;
			const descriptor = toAudioSourceDescriptor(record);
			commit((curr) => {
				const withSource: AudioSession = curr.sources[descriptor.sourceId]
					? curr
					: {
							...curr,
							sources: { ...curr.sources, [descriptor.sourceId]: descriptor },
						};
				return placeAudioSourceOnTrack(withSource, {
					sourceId: descriptor.sourceId,
					streamId,
					trackId,
					startUs,
				}).session;
			});
		},
		[pool, commit],
	);

	const handleDropSourceOnNewTrack = useCallback(
		(sourceId: string, streamId: string | undefined, startUs: number) => {
			const record = pool.getSource(sourceId);
			if (!record) return;
			const descriptor = toAudioSourceDescriptor(record);
			let createdTrackId: string | null = null;
			let addedClipId: string | null = null;
			commit((curr) => {
				const withSource: AudioSession = curr.sources[descriptor.sourceId]
					? curr
					: {
							...curr,
							sources: { ...curr.sources, [descriptor.sourceId]: descriptor },
						};
				const addedTrack = addAudioTrack(withSource);
				createdTrackId = addedTrack.track.id;
				const placed = placeAudioSourceOnTrack(addedTrack.session, {
					sourceId: descriptor.sourceId,
					streamId,
					trackId: addedTrack.track.id,
					startUs,
				});
				addedClipId = placed.clipId;
				return placed.session;
			});
			if (createdTrackId) {
				setSelection({
					...EMPTY_AUDIO_SELECTION,
					clipIds: addedClipId ? [addedClipId] : [],
					trackId: createdTrackId,
				});
			}
		},
		[pool, commit],
	);

	// Scoped Audio workspace keyboard shortcuts
	useEffect(() => {
		if (!active) return;

		const handleKeyDown = (event: KeyboardEvent) => {
			if (isTypingTarget(event.target) || event.altKey) return;
			const mod = event.metaKey || event.ctrlKey;
			const key = event.key.toLowerCase();

			if (mod && key === "z") {
				event.preventDefault();
				if (event.shiftKey) redo();
				else undo();
				return;
			}
			if (mod && key === "y") {
				event.preventDefault();
				redo();
				return;
			}
			if (mod && !isEmpty && (event.key === "=" || event.key === "+")) {
				event.preventDefault();
				setZoomX((prev) => Math.max(1, Math.min(16, prev * 1.25)));
				return;
			}
			if (mod && !isEmpty && event.key === "-") {
				event.preventDefault();
				setZoomX((prev) => Math.max(1, Math.min(16, prev / 1.25)));
				return;
			}
			if (mod && !isEmpty && event.key === "0") {
				event.preventDefault();
				setZoomX(1);
				return;
			}
			if (mod) return;

			if (event.code === "Space" || key === "k") {
				event.preventDefault();
				handleTogglePlay();
				return;
			}
			if (key === "j") {
				event.preventDefault();
				handleSeekByUs(-5_000_000);
				return;
			}
			if (key === "l") {
				event.preventDefault();
				handleSeekByUs(5_000_000);
				return;
			}
			if (key === "v") {
				event.preventDefault();
				setTool("select");
				return;
			}
			if (key === "b") {
				event.preventDefault();
				setTool("blade");
				return;
			}
			if (key === "r") {
				event.preventDefault();
				setTool("range");
				return;
			}
			if (key === "s") {
				event.preventDefault();
				const clipIds =
					selection.clipIds.length > 0 ? selection.clipIds : undefined;
				commit(
					(curr) => splitAudioClipsAt(curr, playheadUs, { clipIds }).session,
				);
				return;
			}
			if (event.key === "Home") {
				event.preventDefault();
				handleReturnToStart();
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				setSelection({ ...EMPTY_AUDIO_SELECTION, trackId: selection.trackId });
				return;
			}
			if (event.key === "Delete" || event.key === "Backspace") {
				if (selection.range) {
					event.preventDefault();
					const targetRange = selection.range;
					const nextSession = rippleDeleteRange(session, targetRange);
					const nextDurationUs = sessionDurationUs(nextSession);
					commit(() => nextSession);
					handleSeek(targetRange.startUs, nextDurationUs);
					setSelection({
						...EMPTY_AUDIO_SELECTION,
						trackId: selection.trackId,
					});
				} else if (selection.crossfadeId) {
					event.preventDefault();
					const xfId = selection.crossfadeId;
					commit((curr) => removeCrossfade(curr, xfId));
					setSelection({ ...selection, crossfadeId: null });
				} else if (selection.clipIds.length > 0) {
					event.preventDefault();
					const ids = selection.clipIds;
					commit((curr) => deleteAudioClips(curr, ids));
					setSelection({ ...selection, clipIds: [] });
				}
			}
		};

		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [
		active,
		isEmpty,
		undo,
		redo,
		handleTogglePlay,
		handleReturnToStart,
		handleSeek,
		handleSeekByUs,
		commit,
		session,
		playheadUs,
		selection,
	]);

	const handleEmptyDragOver = (event: DragEvent<HTMLElement>) => {
		if (!event.dataTransfer.types.includes("Files")) return;
		event.preventDefault();
		setDraggingFiles(true);
	};

	const handleEmptyDrop = (event: DragEvent<HTMLElement>) => {
		event.preventDefault();
		setDraggingFiles(false);
		if (event.dataTransfer.files.length > 0) {
			void handleImportFiles(event.dataTransfer.files);
		}
	};

	const focusedTrack =
		session.tracks.find((t) => t.id === selection.trackId) ?? session.tracks[0];
	const defaultExportStem = sources[0]
		? `${stripExtension(sources[0].name)}-mix`
		: "audio-mix";

	const timelineToolbar = (
		<div
			aria-label="Audio timeline tools"
			className="flex flex-wrap items-center justify-between gap-2 border-b border-workbench-border bg-workbench px-3 py-1.5"
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<fieldset
					aria-label="Editing tools"
					className="inline-flex items-center gap-0.5 rounded-md border border-workbench-border bg-workbench-viewer p-0.5"
				>
					{(
						[
							{
								id: "select",
								label: "Select",
								key: "V",
								icon: <MousePointer2 className="size-3.5" />,
							},
							{
								id: "blade",
								label: "Blade",
								key: "B",
								icon: <Scissors className="size-3.5" />,
							},
							{
								id: "range",
								label: "Range",
								key: "R",
								icon: <TextCursorInput className="size-3.5" />,
							},
						] as ReadonlyArray<{
							id: AudioTool;
							label: string;
							key: string;
							icon: React.ReactNode;
						}>
					).map((item) => (
						<button
							key={item.id}
							type="button"
							aria-pressed={tool === item.id}
							title={`${item.label} (${item.key})`}
							className={cn(
								"inline-flex h-6 items-center gap-1.5 rounded px-2 text-xs font-medium transition-colors",
								tool === item.id
									? "bg-workbench-hover text-workbench-foreground"
									: "text-muted-foreground hover:text-workbench-foreground",
							)}
							onClick={() => setTool(item.id)}
						>
							{item.icon}
							<span>{item.label}</span>
						</button>
					))}
				</fieldset>

				<Button
					aria-label="Toggle snapping"
					aria-pressed={snapEnabled}
					className={cn(
						"size-7",
						snapEnabled &&
							"bg-workbench-hover text-workbench-foreground ring-1 ring-workbench-border-strong ring-inset",
					)}
					onClick={() => setSnapEnabled((prev) => !prev)}
					size="icon"
					title="Snap clips to playhead and clip edges"
					type="button"
					variant="ghost"
				>
					<Magnet className="size-3.5" />
				</Button>

				<div className="mx-0.5 h-4 w-px bg-workbench-border" />

				<Button
					aria-label="Undo (Cmd/Ctrl+Z)"
					className="size-7"
					disabled={!canUndoAudioSession(history)}
					onClick={undo}
					size="icon"
					title="Undo (Cmd/Ctrl+Z)"
					type="button"
					variant="ghost"
				>
					<Undo2 className="size-3.5" />
				</Button>
				<Button
					aria-label="Redo (Cmd/Ctrl+Shift+Z)"
					className="size-7"
					disabled={!canRedoAudioSession(history)}
					onClick={redo}
					size="icon"
					title="Redo (Cmd/Ctrl+Shift+Z)"
					type="button"
					variant="ghost"
				>
					<Redo2 className="size-3.5" />
				</Button>
			</div>

			<div className="flex flex-wrap items-center gap-3">
				<label
					className="flex items-center gap-1.5 text-muted-foreground"
					title="Horizontal zoom (Cmd/Ctrl + wheel)"
				>
					<ZoomIn aria-hidden="true" className="size-3.5" />
					<input
						type="range"
						className="h-4 w-20 cursor-pointer accent-primary"
						min={1}
						max={16}
						step={0.25}
						value={zoomX}
						aria-label="Horizontal timeline zoom"
						onChange={(e) => setZoomX(Number(e.target.value))}
					/>
				</label>

				<label
					className="flex items-center gap-1.5 text-muted-foreground"
					title="Vertical track height"
				>
					<Rows3 aria-hidden="true" className="size-3.5" />
					<input
						type="range"
						className="h-4 w-16 cursor-pointer accent-primary"
						min={72}
						max={160}
						step={4}
						value={trackHeight}
						aria-label="Vertical track height"
						onChange={(e) => {
							setTrackHeight(Number(e.target.value));
							setTrackHeights({});
						}}
					/>
				</label>

				<PlayheadCenterButton
					className="size-7"
					pressed={playheadFollowEnabled}
					onToggle={() => setPlayheadFollowEnabled((prev) => !prev)}
				/>

				{hasCutAudioHandoff && (
					<Button
						variant="ghost"
						size="sm"
						className="h-7 px-2 text-xs"
						disabled={importBusy}
						onClick={() => void handleInsertCutSelection()}
					>
						Insert Cut selection
					</Button>
				)}
			</div>
		</div>
	);

	return (
		<section
			aria-label="Audio workspace"
			className="workbench cinema-workbench audio-ws"
			data-inactive={!active ? "true" : undefined}
		>
			<input
				ref={fileInputRef}
				type="file"
				accept={AUDIO_WORKSPACE_FILE_ACCEPT}
				multiple
				hidden
				aria-label="Import audio or video files"
				onChange={(event) => {
					const files = event.currentTarget.files;
					if (files && files.length > 0) {
						void handleImportFiles(files);
					}
					event.currentTarget.value = "";
				}}
			/>
			<input
				ref={poolFileInputRef}
				type="file"
				accept={AUDIO_WORKSPACE_FILE_ACCEPT}
				multiple
				hidden
				aria-label="Add files to Files panel"
				onChange={(event) => {
					const files = event.currentTarget.files;
					if (files && files.length > 0) {
						void handleAddFilesToPool(files);
					}
					event.currentTarget.value = "";
				}}
			/>

			{isEmpty && (
				<header aria-label="Audio workspace top bar" className="cinema-header">
					<div className="cinema-brand">
						<Scissors aria-hidden="true" className="cinema-mark" />
						<h1>YAFFW</h1>
					</div>
					<WorkbenchAppearance />
				</header>
			)}

			{importError && !isEmpty && (
				<div
					role="alert"
					className="flex items-center justify-between gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive"
				>
					<span>{importError}</span>
					<Button
						type="button"
						size="icon"
						variant="ghost"
						className="size-6"
						onClick={() => setImportError(null)}
						aria-label="Dismiss error"
					>
						<X className="size-3.5" />
					</Button>
				</div>
			)}

			<div className="cinema-stage" data-editing={!isEmpty}>
				{isEmpty ? (
					<MediaDropZone
						title="Open audio files"
						description="Drop one or more audio or video files to start a multitrack mix. Video files import their audio tracks."
						prompt={
							draggingFiles
								? "Release to import"
								: importBusy
									? "Reading files…"
									: "Drop audio or video files or click to browse"
						}
						supportedFormats={SUPPORTED_AUDIO_FORMATS}
						dragState={draggingFiles ? "accepted" : "idle"}
						busy={importBusy}
						onClick={() => fileInputRef.current?.click()}
						onDragOver={handleEmptyDragOver}
						onDragLeave={() => setDraggingFiles(false)}
						onDrop={handleEmptyDrop}
						footer={
							<>
								{hasCutAudioHandoff && (
									<div className="flex items-center gap-3">
										<Button
											variant="secondary"
											size="sm"
											disabled={importBusy}
											onClick={() => void handleInsertCutSelection()}
										>
											Insert Cut selection
										</Button>
										<span className="truncate text-xs text-muted-foreground">
											{cutSelectionHandoff.asset.label}
										</span>
									</div>
								)}
								{importError && (
									<Alert variant="destructive">
										<AlertCircle aria-hidden="true" className="size-4" />
										<AlertDescription>{importError}</AlertDescription>
									</Alert>
								)}
							</>
						}
					/>
				) : (
					<section
						aria-label="Audio workbench session"
						className="cinema-session"
					>
						<EditorWorkbenchLayout
							transport={
								<AudioTransportRegion
									disabled={session.clips.length === 0}
									loopEnabled={loopEnabled}
									masterMeter={masterMeter}
									onReturnToStart={handleReturnToStart}
									onSeekByUs={handleSeekByUs}
									onToggleLoop={() => setLoopEnabled((prev) => !prev)}
									onTogglePlay={handleTogglePlay}
									playheadUs={playheadUs}
									playing={playing}
									totalUs={totalUs}
								/>
							}
							timeline={
								<AudioTimeline
									active={active && !isEmpty}
									session={session}
									pool={pool}
									poolVersion={poolVersion}
									playheadUs={playheadUs}
									playing={playing}
									playheadFollowEnabled={playheadFollowEnabled}
									tool={tool}
									snapEnabled={snapEnabled}
									zoomX={zoomX}
									trackHeight={trackHeight}
									trackHeights={trackHeights}
									selection={selection}
									trackMeters={trackMeters}
									toolbar={timelineToolbar}
									onSelect={setSelection}
									onCommit={commit}
									onPreview={preview}
									onCheckpoint={checkpoint}
									onSeek={handleSeek}
									onScrub={handleScrub}
									onScrubEnd={handleScrubEnd}
									onZoomXChange={setZoomX}
									onTrackHeightChange={handleTrackHeightChange}
									onDropFilesOnTrack={(files, trackIdx, startUs) =>
										void handleImportFiles(files, {
											targetTrackIndex: trackIdx,
											startUs,
										})
									}
									onDropFilesOnNewTrack={(files, startUs) =>
										void handleImportFiles(files, {
											targetTrackIndex: session.tracks.length,
											startUs,
										})
									}
									onDropSourceOnTrack={handleDropSourceOnTrack}
									onDropSourceOnNewTrack={handleDropSourceOnNewTrack}
								/>
							}
							audioInspector={{
								inspector: (
									<AudioInspector
										session={session}
										pool={pool}
										poolVersion={poolVersion}
										playheadUs={playheadUs}
										masterMeter={masterMeter}
										selection={selection}
										onSelect={setSelection}
										onCommit={commit}
										onPreview={preview}
										onCheckpoint={checkpoint}
										onSeek={handleSeek}
									/>
								),
								files: (
									<AudioFilesDrawer
										sources={orderedSources}
										sourceClipCounts={sourceClipCounts}
										newSourceIds={newSourceIds}
										pool={pool}
										poolVersion={poolVersion}
										focusedTrackName={focusedTrack?.name ?? null}
										hasCutAudioHandoff={hasCutAudioHandoff}
										importBusy={importBusy}
										onPickFiles={() => poolFileInputRef.current?.click()}
										onDropFiles={(files) => void handleAddFilesToPool(files)}
										onInsertCutSelection={() => void handleInsertCutSelection()}
										onPlaceSource={handlePlaceSourceFromFiles}
									/>
								),
								export: (
									<AudioExportPanel
										session={session}
										pool={pool}
										defaultNameStem={defaultExportStem}
									/>
								),
							}}
						/>
					</section>
				)}
			</div>
		</section>
	);
}

export default AudioWorkspace;
