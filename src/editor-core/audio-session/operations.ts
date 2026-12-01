import { clamp } from "@/lib/clamp";
import { audioTrackVolumePercentToGain } from "../audio-mix";
import { createEditorId } from "../identity";
import type { MediaTimeUs } from "../model";
import {
	type AudioClip,
	type AudioClipFadeCurve,
	type AudioCrossfade,
	type AudioCrossfadeExtent,
	type AudioFadeCurve,
	type AudioRenderSegment,
	type AudioSeam,
	type AudioSession,
	type AudioSourceDescriptor,
	type AudioTrack,
	CLIP_GAIN_DEFAULT_DB,
	DEFAULT_CROSSFADE_DURATION_US,
	MIN_AUDIO_CLIP_DURATION_US,
	MIN_CROSSFADE_DURATION_US,
	SEAM_EPSILON_US,
	TRACK_LEVEL_DEFAULT_DB,
	TRACK_PAN_DEFAULT,
	clampClipGainDb,
	clampTrackLevelDb,
	clampTrackPan,
	clipEndUs,
	clipHeadHandleUs,
	clipSourceOutUs,
	clipTailHandleUs,
	dbToLinear,
	linearToDb,
} from "./model";

export type IdFactory = (prefix: string) => string;

const defaultIdFactory: IdFactory = (prefix) => createEditorId(prefix);

/* ── Track operations ──────────────────────────────────────────────────────── */

export function nextDefaultAudioTrackName(
	tracks: readonly Pick<AudioTrack, "name">[],
): string {
	let index = tracks.length + 1;
	while (tracks.some((track) => track.name === `A${index}`)) {
		index++;
	}
	return `A${index}`;
}

export function createAudioTrack(
	name: string,
	options: {
		id?: string;
		idFactory?: IdFactory;
		levelDb?: number;
		locked?: boolean;
		muted?: boolean;
		pan?: number;
		solo?: boolean;
	} = {},
): AudioTrack {
	const idFactory = options.idFactory ?? defaultIdFactory;
	return {
		id: options.id ?? idFactory("atrack"),
		levelDb: clampTrackLevelDb(options.levelDb ?? TRACK_LEVEL_DEFAULT_DB),
		locked: options.locked ?? false,
		muted: options.muted ?? false,
		name: name.trim() || "A1",
		pan: clampTrackPan(options.pan ?? TRACK_PAN_DEFAULT),
		solo: options.solo ?? false,
	};
}

export function addAudioTrack(
	session: AudioSession,
	options: {
		idFactory?: IdFactory;
		insertAt?: number;
		name?: string;
	} = {},
): { session: AudioSession; track: AudioTrack } {
	const name =
		options.name?.trim() || nextDefaultAudioTrackName(session.tracks);
	const track = createAudioTrack(name, { idFactory: options.idFactory });
	const tracks = [...session.tracks];
	if (options.insertAt === undefined) {
		tracks.push(track);
	} else {
		const index = clamp(Math.round(options.insertAt), 0, tracks.length);
		tracks.splice(index, 0, track);
	}
	return {
		session: { ...session, tracks },
		track,
	};
}

export function removeAudioTrack(
	session: AudioSession,
	trackId: string,
	options: { force?: boolean } = {},
): AudioSession {
	const target = session.tracks.find((track) => track.id === trackId);
	if (!target || (target.locked && !options.force)) {
		return session;
	}

	const removedClipIds = new Set(
		session.clips
			.filter((clip) => clip.trackId === trackId)
			.map((clip) => clip.id),
	);

	return {
		...session,
		clips: session.clips.filter((clip) => clip.trackId !== trackId),
		crossfades: session.crossfades.filter(
			(xfade) =>
				!removedClipIds.has(xfade.leftClipId) &&
				!removedClipIds.has(xfade.rightClipId),
		),
		tracks: session.tracks.filter((track) => track.id !== trackId),
	};
}

export function reorderAudioTrack(
	session: AudioSession,
	trackId: string,
	toIndex: number,
): AudioSession {
	const fromIndex = session.tracks.findIndex((track) => track.id === trackId);
	if (fromIndex === -1) {
		return session;
	}

	const clampedTo = clamp(Math.round(toIndex), 0, session.tracks.length - 1);
	if (fromIndex === clampedTo) {
		return session;
	}

	const tracks = [...session.tracks];
	const [moved] = tracks.splice(fromIndex, 1);
	tracks.splice(clampedTo, 0, moved);
	return {
		...session,
		tracks,
	};
}

export function renameAudioTrack(
	session: AudioSession,
	trackId: string,
	name: string,
): AudioSession {
	const trimmed = name.trim();
	if (!trimmed) {
		return session;
	}
	return updateAudioTrack(session, trackId, { name: trimmed });
}

export function updateAudioTrack(
	session: AudioSession,
	trackId: string,
	patch: Partial<
		Pick<AudioTrack, "levelDb" | "locked" | "muted" | "name" | "pan" | "solo">
	>,
): AudioSession {
	const index = session.tracks.findIndex((track) => track.id === trackId);
	if (index === -1) {
		return session;
	}

	const existing = session.tracks[index];
	const next: AudioTrack = {
		...existing,
		levelDb:
			patch.levelDb !== undefined
				? clampTrackLevelDb(patch.levelDb)
				: existing.levelDb,
		locked: patch.locked ?? existing.locked,
		muted: patch.muted ?? existing.muted,
		name:
			patch.name !== undefined && patch.name.trim().length > 0
				? patch.name.trim()
				: existing.name,
		pan: patch.pan !== undefined ? clampTrackPan(patch.pan) : existing.pan,
		solo: patch.solo ?? existing.solo,
	};

	if (
		next.levelDb === existing.levelDb &&
		next.locked === existing.locked &&
		next.muted === existing.muted &&
		next.name === existing.name &&
		next.pan === existing.pan &&
		next.solo === existing.solo
	) {
		return session;
	}

	const tracks = [...session.tracks];
	tracks[index] = next;
	return { ...session, tracks };
}

/* ── Import & Cut selection handoff ────────────────────────────────────────── */

export function importAudioSources(
	session: AudioSession,
	descriptors: readonly AudioSourceDescriptor[],
	options: {
		idFactory?: IdFactory;
		startUs?: MediaTimeUs;
		targetTrackIndex?: number;
	} = {},
): { addedClipIds: string[]; session: AudioSession } {
	if (descriptors.length === 0) {
		return { addedClipIds: [], session };
	}

	const idFactory = options.idFactory ?? defaultIdFactory;
	const baseTrackIndex = Math.max(0, Math.round(options.targetTrackIndex ?? 0));
	let tracks = [...session.tracks];
	const clips = [...session.clips];
	const sources: Record<string, AudioSourceDescriptor> = { ...session.sources };
	const addedClipIds: string[] = [];

	const maxStreamCount = descriptors.reduce(
		(max, descriptor) => Math.max(max, descriptor.streams.length),
		0,
	);
	tracks = ensureTracksThroughIndex(
		tracks,
		baseTrackIndex + Math.max(0, maxStreamCount - 1),
		idFactory,
	);

	let cursorUs =
		options.startUs !== undefined
			? Math.max(0, Math.round(options.startUs))
			: maxEndOnTrackSlice(clips, tracks, baseTrackIndex, maxStreamCount);

	for (const descriptor of descriptors) {
		sources[descriptor.sourceId] = descriptor;
		const validStreams = descriptor.streams.filter(
			(stream) =>
				Number.isSafeInteger(stream.durationUs) && stream.durationUs > 0,
		);
		if (validStreams.length === 0) {
			continue;
		}

		let stepDurationUs = 0;
		for (
			let streamIndex = 0;
			streamIndex < validStreams.length;
			streamIndex++
		) {
			const stream = validStreams[streamIndex];
			const track = tracks[baseTrackIndex + streamIndex];
			const clipStartUs = resolveNonCollidingStartUs(
				clips,
				track.id,
				cursorUs,
				stream.durationUs,
			);
			const clip: AudioClip = {
				durationUs: stream.durationUs,
				fadeCurve: "equal-power",
				fadeInUs: 0,
				fadeOutUs: 0,
				gainDb: CLIP_GAIN_DEFAULT_DB,
				id: idFactory("aclip"),
				name:
					validStreams.length > 1
						? `${descriptor.label} · ${stream.label ?? `Ch ${streamIndex + 1}`}`
						: descriptor.label,
				sourceDurationUs: stream.durationUs,
				sourceId: descriptor.sourceId,
				sourceInUs: 0,
				startUs: clipStartUs,
				streamId: stream.streamId,
				trackId: track.id,
			};
			clips.push(clip);
			addedClipIds.push(clip.id);
			stepDurationUs = Math.max(stepDurationUs, stream.durationUs);
		}

		cursorUs += stepDurationUs;
	}

	return {
		addedClipIds,
		session: {
			...session,
			clips,
			sources,
			tracks,
		},
	};
}

export function placeAudioSourceOnTrack(
	session: AudioSession,
	input: {
		idFactory?: IdFactory;
		sourceId: string;
		startUs?: MediaTimeUs;
		streamId?: string;
		trackId: string;
	},
): { clipId: string | null; session: AudioSession } {
	const source = session.sources[input.sourceId];
	const track = session.tracks.find((t) => t.id === input.trackId);
	if (!source || !track || track.locked) {
		return { clipId: null, session };
	}

	const stream = input.streamId
		? source.streams.find((s) => s.streamId === input.streamId)
		: source.streams[0];
	if (!stream || stream.durationUs <= 0) {
		return { clipId: null, session };
	}

	const idFactory = input.idFactory ?? defaultIdFactory;
	const desiredStartUs =
		input.startUs !== undefined
			? Math.max(0, Math.round(input.startUs))
			: maxEndOnTrack(session.clips, track.id);
	const resolvedStartUs = resolveNonCollidingStartUs(
		session.clips,
		track.id,
		desiredStartUs,
		stream.durationUs,
	);

	const clip: AudioClip = {
		durationUs: stream.durationUs,
		fadeCurve: "equal-power",
		fadeInUs: 0,
		fadeOutUs: 0,
		gainDb: CLIP_GAIN_DEFAULT_DB,
		id: idFactory("aclip"),
		name:
			source.streams.length > 1 && stream.label
				? `${source.label} · ${stream.label}`
				: source.label,
		sourceDurationUs: stream.durationUs,
		sourceId: source.sourceId,
		sourceInUs: 0,
		startUs: resolvedStartUs,
		streamId: stream.streamId,
		trackId: track.id,
	};

	return {
		clipId: clip.id,
		session: {
			...session,
			clips: [...session.clips, clip],
		},
	};
}

export type CutSelectionTrackDecision = {
	include: boolean;
	volumePercent?: number;
};

export type CutSelectionInsertInput = {
	selection: {
		endUs: MediaTimeUs;
		startUs: MediaTimeUs;
	};
	source: AudioSourceDescriptor;
	trackDecisions?: Record<string, CutSelectionTrackDecision>;
};

export function insertCutSelection(
	session: AudioSession,
	input: CutSelectionInsertInput,
	options: {
		atUs?: MediaTimeUs;
		idFactory?: IdFactory;
		targetTrackIndex?: number;
	} = {},
): { addedClipIds: string[]; session: AudioSession } {
	const idFactory = options.idFactory ?? defaultIdFactory;
	const includedStreams = input.source.streams.filter((stream) => {
		const decision = input.trackDecisions?.[stream.streamId];
		return decision === undefined || decision.include;
	});

	if (includedStreams.length === 0) {
		return { addedClipIds: [], session };
	}

	const baseTrackIndex = Math.max(0, Math.round(options.targetTrackIndex ?? 0));
	const tracks = ensureTracksThroughIndex(
		[...session.tracks],
		baseTrackIndex + includedStreams.length - 1,
		idFactory,
	);
	const clips = [...session.clips];
	const sources: Record<string, AudioSourceDescriptor> = {
		...session.sources,
		[input.source.sourceId]: input.source,
	};

	const requestedStartUs =
		options.atUs !== undefined
			? Math.max(0, Math.round(options.atUs))
			: maxEndOnTrackSlice(
					clips,
					tracks,
					baseTrackIndex,
					includedStreams.length,
				);

	const addedClipIds: string[] = [];
	const selStart = Math.max(0, Math.round(input.selection.startUs));
	const selEnd = Math.max(selStart, Math.round(input.selection.endUs));

	for (let i = 0; i < includedStreams.length; i++) {
		const stream = includedStreams[i];
		const clampedIn = clamp(selStart, 0, stream.durationUs);
		const clampedOut = clamp(selEnd, clampedIn, stream.durationUs);
		const durationUs = clampedOut - clampedIn;
		if (durationUs <= 0) {
			continue;
		}

		const track = tracks[baseTrackIndex + i];
		const clipStartUs = resolveNonCollidingStartUs(
			clips,
			track.id,
			requestedStartUs,
			durationUs,
		);
		const decision = input.trackDecisions?.[stream.streamId];
		const gainDb =
			decision?.volumePercent !== undefined
				? clampClipGainDb(
						linearToDb(audioTrackVolumePercentToGain(decision.volumePercent)),
					)
				: CLIP_GAIN_DEFAULT_DB;

		const clip: AudioClip = {
			durationUs,
			fadeCurve: "equal-power",
			fadeInUs: 0,
			fadeOutUs: 0,
			gainDb,
			id: idFactory("aclip"),
			name:
				includedStreams.length > 1
					? `${input.source.label} · ${stream.label ?? `Ch ${i + 1}`}`
					: input.source.label,
			sourceDurationUs: stream.durationUs,
			sourceId: input.source.sourceId,
			sourceInUs: clampedIn,
			startUs: clipStartUs,
			streamId: stream.streamId,
			trackId: track.id,
		};
		clips.push(clip);
		addedClipIds.push(clip.id);
	}

	if (addedClipIds.length === 0) {
		return { addedClipIds: [], session };
	}

	return {
		addedClipIds,
		session: {
			...session,
			clips,
			sources,
			tracks,
		},
	};
}

/* ── Clip operations ───────────────────────────────────────────────────────── */

export function updateAudioClip(
	session: AudioSession,
	clipId: string,
	patch: Partial<
		Pick<AudioClip, "fadeCurve" | "fadeInUs" | "fadeOutUs" | "gainDb" | "name">
	>,
): AudioSession {
	const index = session.clips.findIndex((clip) => clip.id === clipId);
	if (index === -1) {
		return session;
	}

	const clip = session.clips[index];
	if (isTrackLocked(session, clip.trackId)) {
		return session;
	}

	const gainDb =
		patch.gainDb !== undefined ? clampClipGainDb(patch.gainDb) : clip.gainDb;
	let fadeInUs =
		patch.fadeInUs !== undefined
			? clamp(Math.round(patch.fadeInUs), 0, clip.durationUs)
			: clip.fadeInUs;
	let fadeOutUs =
		patch.fadeOutUs !== undefined
			? clamp(Math.round(patch.fadeOutUs), 0, clip.durationUs)
			: clip.fadeOutUs;

	if (fadeInUs + fadeOutUs > clip.durationUs) {
		if (patch.fadeInUs !== undefined && patch.fadeOutUs === undefined) {
			fadeOutUs = Math.max(0, clip.durationUs - fadeInUs);
		} else {
			fadeInUs = Math.max(0, clip.durationUs - fadeOutUs);
		}
	}

	const fadeCurve: AudioClipFadeCurve = patch.fadeCurve ?? clip.fadeCurve;
	const name =
		patch.name !== undefined && patch.name.trim().length > 0
			? patch.name.trim()
			: clip.name;

	if (
		gainDb === clip.gainDb &&
		fadeInUs === clip.fadeInUs &&
		fadeOutUs === clip.fadeOutUs &&
		fadeCurve === clip.fadeCurve &&
		name === clip.name
	) {
		return session;
	}

	const clips = [...session.clips];
	clips[index] = {
		...clip,
		fadeCurve,
		fadeInUs,
		fadeOutUs,
		gainDb,
		name,
	};
	return { ...session, clips };
}

export function splitAudioClipsAt(
	session: AudioSession,
	atUs: MediaTimeUs,
	options: {
		clipIds?: readonly string[];
		idFactory?: IdFactory;
		trackIds?: readonly string[];
	} = {},
): { createdClipIds: string[]; session: AudioSession } {
	const cutAtUs = Math.round(atUs);
	const idFactory = options.idFactory ?? defaultIdFactory;
	const allowedClips = options.clipIds ? new Set(options.clipIds) : null;
	const allowedTracks = options.trackIds ? new Set(options.trackIds) : null;

	const createdClipIds: string[] = [];
	const nextClips: AudioClip[] = [];
	let nextCrossfades = session.crossfades;
	let changed = false;

	for (const clip of session.clips) {
		const targeted =
			(!allowedClips || allowedClips.has(clip.id)) &&
			(!allowedTracks || allowedTracks.has(clip.trackId)) &&
			!isTrackLocked(session, clip.trackId);

		const leftDurationUs = cutAtUs - clip.startUs;
		const rightDurationUs = clipEndUs(clip) - cutAtUs;
		if (
			!targeted ||
			leftDurationUs < MIN_AUDIO_CLIP_DURATION_US ||
			rightDurationUs < MIN_AUDIO_CLIP_DURATION_US
		) {
			nextClips.push(clip);
			continue;
		}

		changed = true;
		const leftClip: AudioClip = {
			...clip,
			durationUs: leftDurationUs,
			fadeInUs: Math.min(clip.fadeInUs, leftDurationUs),
			fadeOutUs: 0,
		};
		const rightClip: AudioClip = {
			...clip,
			durationUs: rightDurationUs,
			fadeInUs: 0,
			fadeOutUs: Math.min(clip.fadeOutUs, rightDurationUs),
			id: idFactory("aclip"),
			sourceInUs: clip.sourceInUs + leftDurationUs,
			startUs: cutAtUs,
		};

		nextClips.push(leftClip, rightClip);
		createdClipIds.push(rightClip.id);
		nextCrossfades = nextCrossfades.map((xfade) =>
			xfade.leftClipId === clip.id
				? { ...xfade, leftClipId: rightClip.id }
				: xfade,
		);
	}

	if (!changed) {
		return { createdClipIds: [], session };
	}

	return {
		createdClipIds,
		session: {
			...session,
			clips: nextClips,
			crossfades: nextCrossfades,
		},
	};
}

export function trimAudioClip(
	session: AudioSession,
	clipId: string,
	edge: "head" | "tail",
	deltaUs: MediaTimeUs,
): AudioSession {
	const index = session.clips.findIndex((clip) => clip.id === clipId);
	if (index === -1) {
		return session;
	}

	const clip = session.clips[index];
	if (isTrackLocked(session, clip.trackId)) {
		return session;
	}

	const roundedDelta = Math.round(deltaUs);
	if (roundedDelta === 0) {
		return session;
	}

	const sameTrackOthers = session.clips.filter(
		(other) => other.id !== clip.id && other.trackId === clip.trackId,
	);

	let updated: AudioClip;

	if (edge === "head") {
		const leftNeighborEnd = sameTrackOthers.reduce((maxEnd, other) => {
			const otherEnd = clipEndUs(other);
			return otherEnd <= clip.startUs + SEAM_EPSILON_US
				? Math.max(maxEnd, otherEnd)
				: maxEnd;
		}, 0);
		const minDelta = Math.max(
			-clip.sourceInUs,
			leftNeighborEnd - clip.startUs,
			-clip.startUs,
		);
		const maxDelta = clip.durationUs - MIN_AUDIO_CLIP_DURATION_US;
		const appliedDelta = clamp(roundedDelta, minDelta, maxDelta);
		if (appliedDelta === 0) {
			return session;
		}
		const newDurationUs = clip.durationUs - appliedDelta;
		const fadeInUs = Math.min(clip.fadeInUs, newDurationUs);
		const fadeOutUs = Math.min(clip.fadeOutUs, newDurationUs - fadeInUs);
		updated = {
			...clip,
			durationUs: newDurationUs,
			fadeInUs,
			fadeOutUs,
			sourceInUs: clip.sourceInUs + appliedDelta,
			startUs: clip.startUs + appliedDelta,
		};
	} else {
		const currentEnd = clipEndUs(clip);
		const rightNeighborStart = sameTrackOthers.reduce((minStart, other) => {
			return other.startUs >= currentEnd - SEAM_EPSILON_US
				? Math.min(minStart, other.startUs)
				: minStart;
		}, Infinity);
		const maxDelta = Math.min(
			clip.sourceDurationUs - clipSourceOutUs(clip),
			rightNeighborStart - currentEnd,
		);
		const minDelta = MIN_AUDIO_CLIP_DURATION_US - clip.durationUs;
		const appliedDelta = clamp(roundedDelta, minDelta, maxDelta);
		if (appliedDelta === 0) {
			return session;
		}
		const newDurationUs = clip.durationUs + appliedDelta;
		const fadeOutUs = Math.min(clip.fadeOutUs, newDurationUs);
		const fadeInUs = Math.min(clip.fadeInUs, newDurationUs - fadeOutUs);
		updated = {
			...clip,
			durationUs: newDurationUs,
			fadeInUs,
			fadeOutUs,
		};
	}

	const clips = [...session.clips];
	clips[index] = updated;
	return tidyCrossfades({ ...session, clips });
}

export type MoveOverlapMode = "clamp" | "overwrite" | "reject";

export function moveAudioClip(
	session: AudioSession,
	clipId: string,
	target: {
		idFactory?: IdFactory;
		overlapMode?: MoveOverlapMode;
		startUs: MediaTimeUs;
		trackId?: string;
	},
): AudioSession {
	const index = session.clips.findIndex((clip) => clip.id === clipId);
	if (index === -1) {
		return session;
	}

	const clip = session.clips[index];
	const destTrackId = target.trackId ?? clip.trackId;
	const destTrack = session.tracks.find((track) => track.id === destTrackId);
	if (!destTrack || isTrackLocked(session, clip.trackId) || destTrack.locked) {
		return session;
	}

	const desiredStartUs = Math.max(0, Math.round(target.startUs));
	const overlapMode = target.overlapMode ?? "clamp";
	const othersOnDest = session.clips.filter(
		(other) => other.id !== clip.id && other.trackId === destTrackId,
	);

	if (overlapMode === "overwrite") {
		const idFactory = target.idFactory ?? defaultIdFactory;
		const movedClip: AudioClip = {
			...clip,
			startUs: desiredStartUs,
			trackId: destTrackId,
		};
		const movedEndUs = clipEndUs(movedClip);
		const nextClips: AudioClip[] = [];

		for (const other of session.clips) {
			if (other.id === clip.id) {
				continue;
			}
			if (other.trackId !== destTrackId) {
				nextClips.push(other);
				continue;
			}

			const otherEnd = clipEndUs(other);
			if (otherEnd <= desiredStartUs || other.startUs >= movedEndUs) {
				nextClips.push(other);
				continue;
			}

			// Carve out the overwritten interval [desiredStartUs, movedEndUs).
			if (other.startUs < desiredStartUs) {
				const leftDur = desiredStartUs - other.startUs;
				if (leftDur >= MIN_AUDIO_CLIP_DURATION_US) {
					nextClips.push({
						...other,
						durationUs: leftDur,
						fadeInUs: Math.min(other.fadeInUs, leftDur),
						fadeOutUs: 0,
					});
				}
			}

			if (otherEnd > movedEndUs) {
				const rightDur = otherEnd - movedEndUs;
				if (rightDur >= MIN_AUDIO_CLIP_DURATION_US) {
					const offset = movedEndUs - other.startUs;
					nextClips.push({
						...other,
						durationUs: rightDur,
						fadeInUs: 0,
						fadeOutUs: Math.min(other.fadeOutUs, rightDur),
						id: other.startUs < desiredStartUs ? idFactory("aclip") : other.id,
						sourceInUs: other.sourceInUs + offset,
						startUs: movedEndUs,
					});
				}
			}
		}

		nextClips.push(movedClip);
		return tidyCrossfades({ ...session, clips: nextClips });
	}

	const colliding = othersOnDest.filter((other) =>
		intervalsOverlap(
			desiredStartUs,
			desiredStartUs + clip.durationUs,
			other.startUs,
			clipEndUs(other),
		),
	);

	let resolvedStartUs = desiredStartUs;
	if (colliding.length > 0) {
		if (overlapMode === "reject") {
			return session;
		}

		// "clamp": pick the closest non-colliding boundary around the collided clips.
		const candidates: number[] = [];
		for (const other of colliding) {
			const before = other.startUs - clip.durationUs;
			if (before >= 0) {
				candidates.push(before);
			}
			candidates.push(clipEndUs(other));
		}
		candidates.push(maxEndOnTrack(othersOnDest, destTrackId));

		const validCandidates = candidates.filter(
			(candidate) =>
				candidate >= 0 &&
				!othersOnDest.some((other) =>
					intervalsOverlap(
						candidate,
						candidate + clip.durationUs,
						other.startUs,
						clipEndUs(other),
					),
				),
		);

		if (validCandidates.length === 0) {
			return session;
		}

		validCandidates.sort(
			(a, b) => Math.abs(a - desiredStartUs) - Math.abs(b - desiredStartUs),
		);
		resolvedStartUs = validCandidates[0];
	}

	if (resolvedStartUs === clip.startUs && destTrackId === clip.trackId) {
		return session;
	}

	const clips = [...session.clips];
	clips[index] = {
		...clip,
		startUs: resolvedStartUs,
		trackId: destTrackId,
	};
	return tidyCrossfades({ ...session, clips });
}

/** Slips source content inside a clip without changing its timeline start or duration. */
export function slipAudioClip(
	session: AudioSession,
	clipId: string,
	deltaSourceUs: MediaTimeUs,
): AudioSession {
	const index = session.clips.findIndex((clip) => clip.id === clipId);
	if (index === -1) {
		return session;
	}

	const clip = session.clips[index];
	if (isTrackLocked(session, clip.trackId)) {
		return session;
	}

	const maxSourceIn = Math.max(0, clip.sourceDurationUs - clip.durationUs);
	const nextSourceIn = clamp(
		clip.sourceInUs + Math.round(deltaSourceUs),
		0,
		maxSourceIn,
	);
	if (nextSourceIn === clip.sourceInUs) {
		return session;
	}

	const clips = [...session.clips];
	clips[index] = {
		...clip,
		sourceInUs: nextSourceIn,
	};
	return { ...session, clips };
}

export function deleteAudioClips(
	session: AudioSession,
	clipIds: readonly string[],
): AudioSession {
	if (clipIds.length === 0) {
		return session;
	}

	const targetIds = new Set(clipIds);
	const nextClips = session.clips.filter(
		(clip) => !targetIds.has(clip.id) || isTrackLocked(session, clip.trackId),
	);
	if (nextClips.length === session.clips.length) {
		return session;
	}

	return tidyCrossfades({ ...session, clips: nextClips });
}

export type AudioTimeRange = {
	endUs: MediaTimeUs;
	startUs: MediaTimeUs;
	trackIds?: readonly string[];
};

export function deleteAudioRange(
	session: AudioSession,
	range: AudioTimeRange,
	options: {
		idFactory?: IdFactory;
		ripple: boolean;
	},
): AudioSession {
	const startUs = Math.max(0, Math.round(range.startUs));
	const endUs = Math.round(range.endUs);
	if (endUs <= startUs) {
		return session;
	}

	const idFactory = options.idFactory ?? defaultIdFactory;
	const spanUs = endUs - startUs;
	const targetTrackIds = new Set(
		range.trackIds
			? range.trackIds.filter((id) => !isTrackLocked(session, id))
			: session.tracks
					.filter((track) => !track.locked)
					.map((track) => track.id),
	);

	if (targetTrackIds.size === 0) {
		return session;
	}

	const nextClips: AudioClip[] = [];
	let changed = false;

	for (const clip of session.clips) {
		if (!targetTrackIds.has(clip.trackId)) {
			nextClips.push(clip);
			continue;
		}

		const cEnd = clipEndUs(clip);

		if (cEnd <= startUs) {
			nextClips.push(clip);
			continue;
		}

		if (clip.startUs >= endUs) {
			if (options.ripple) {
				changed = true;
				nextClips.push({
					...clip,
					startUs: Math.max(0, clip.startUs - spanUs),
				});
			} else {
				nextClips.push(clip);
			}
			continue;
		}

		// Clip overlaps [startUs, endUs).
		changed = true;
		const hasLeft = clip.startUs < startUs;
		const hasRight = cEnd > endUs;

		if (hasLeft) {
			const leftDurationUs = startUs - clip.startUs;
			if (leftDurationUs >= MIN_AUDIO_CLIP_DURATION_US) {
				nextClips.push({
					...clip,
					durationUs: leftDurationUs,
					fadeInUs: Math.min(clip.fadeInUs, leftDurationUs),
					fadeOutUs: 0,
				});
			}
		}

		if (hasRight) {
			const rightDurationUs = cEnd - endUs;
			if (rightDurationUs >= MIN_AUDIO_CLIP_DURATION_US) {
				const sourceOffset = endUs - clip.startUs;
				nextClips.push({
					...clip,
					durationUs: rightDurationUs,
					fadeInUs: 0,
					fadeOutUs: Math.min(clip.fadeOutUs, rightDurationUs),
					id: hasLeft ? idFactory("aclip") : clip.id,
					sourceInUs: clip.sourceInUs + sourceOffset,
					startUs: options.ripple ? startUs : endUs,
				});
			}
		}
	}

	if (!changed) {
		return session;
	}

	return tidyCrossfades({ ...session, clips: nextClips });
}

export function rippleDeleteRange(
	session: AudioSession,
	range: AudioTimeRange,
	options: { idFactory?: IdFactory } = {},
): AudioSession {
	return deleteAudioRange(session, range, {
		idFactory: options.idFactory,
		ripple: true,
	});
}

/* ── Seams, crossfades & render plan ───────────────────────────────────────── */

export function findAudioSeams(
	session: Pick<AudioSession, "clips" | "crossfades">,
): AudioSeam[] {
	const clipsByTrack = new Map<string, AudioClip[]>();
	for (const clip of session.clips) {
		const list = clipsByTrack.get(clip.trackId);
		if (list) {
			list.push(clip);
		} else {
			clipsByTrack.set(clip.trackId, [clip]);
		}
	}

	const seams: AudioSeam[] = [];
	for (const [trackId, trackClips] of clipsByTrack) {
		const sorted = [...trackClips].sort((a, b) => a.startUs - b.startUs);
		for (let i = 0; i < sorted.length - 1; i++) {
			const leftClip = sorted[i];
			const rightClip = sorted[i + 1];
			if (
				Math.abs(clipEndUs(leftClip) - rightClip.startUs) <= SEAM_EPSILON_US
			) {
				const crossfade =
					session.crossfades.find(
						(x) =>
							x.leftClipId === leftClip.id && x.rightClipId === rightClip.id,
					) ?? null;
				seams.push({
					atUs: rightClip.startUs,
					crossfade,
					leftClip,
					leftTailHandleUs: clipTailHandleUs(leftClip),
					rightClip,
					rightHeadHandleUs: clipHeadHandleUs(rightClip),
					trackId,
				});
			}
		}
	}

	return seams;
}

export function computeCrossfadeExtent(
	session: Pick<AudioSession, "clips">,
	crossfade: AudioCrossfade,
): AudioCrossfadeExtent | null {
	const left = session.clips.find((c) => c.id === crossfade.leftClipId);
	const right = session.clips.find((c) => c.id === crossfade.rightClipId);
	if (
		!left ||
		!right ||
		left.trackId !== right.trackId ||
		Math.abs(clipEndUs(left) - right.startUs) > SEAM_EPSILON_US
	) {
		return null;
	}

	const atUs = right.startUs;
	const requestedDurationUs = Math.max(
		MIN_CROSSFADE_DURATION_US,
		Math.round(crossfade.durationUs),
	);
	const half = Math.floor(requestedDurationUs / 2);
	const otherHalf = requestedDurationUs - half;
	const leftTailHandleUs = clipTailHandleUs(left);
	const rightHeadHandleUs = clipHeadHandleUs(right);

	if (crossfade.curve === "dip-to-silence") {
		const preUs = Math.min(half, left.durationUs);
		const postUs = Math.min(otherHalf, right.durationUs);
		const effectiveDurationUs = preUs + postUs;
		return {
			atUs,
			crossfadeId: crossfade.id,
			curve: crossfade.curve,
			effectiveDurationUs,
			fromUs: atUs - preUs,
			leftClipId: left.id,
			leftTailHandleUs,
			limitedByHandles: false,
			maxAvailableDurationUs: left.durationUs + right.durationUs,
			maxSymmetricDurationUs: 2 * Math.min(left.durationUs, right.durationUs),
			postUs,
			preUs,
			requestedDurationUs,
			rightClipId: right.id,
			rightHeadHandleUs,
			toUs: atUs + postUs,
			trackId: left.trackId,
		};
	}

	const maxPreUs = Math.min(rightHeadHandleUs, left.durationUs);
	const maxPostUs = Math.min(leftTailHandleUs, right.durationUs);
	const preUs = Math.min(half, maxPreUs);
	const postUs = Math.min(otherHalf, maxPostUs);
	const effectiveDurationUs = preUs + postUs;

	return {
		atUs,
		crossfadeId: crossfade.id,
		curve: crossfade.curve,
		effectiveDurationUs,
		fromUs: atUs - preUs,
		leftClipId: left.id,
		leftTailHandleUs,
		limitedByHandles: effectiveDurationUs < requestedDurationUs,
		maxAvailableDurationUs: maxPreUs + maxPostUs,
		maxSymmetricDurationUs: 2 * Math.min(maxPreUs, maxPostUs),
		postUs,
		preUs,
		requestedDurationUs,
		rightClipId: right.id,
		rightHeadHandleUs,
		toUs: atUs + postUs,
		trackId: left.trackId,
	};
}

/**
 * Overlap-shifts trailing clips on the seam's track to create real source handles
 * for an overlap crossfade (Equal power / Linear) when handles are insufficient.
 */
export function makeRoomForCrossfade(
	session: AudioSession,
	leftClipId: string,
	rightClipId: string,
	targetDurationUs = DEFAULT_CROSSFADE_DURATION_US,
): {
	session: AudioSession;
	shiftedUs: MediaTimeUs;
	trimmedLeftUs: MediaTimeUs;
	trimmedRightUs: MediaTimeUs;
} {
	const left = session.clips.find((c) => c.id === leftClipId);
	const right = session.clips.find((c) => c.id === rightClipId);
	if (
		!left ||
		!right ||
		left.trackId !== right.trackId ||
		isTrackLocked(session, left.trackId) ||
		Math.abs(clipEndUs(left) - right.startUs) > SEAM_EPSILON_US
	) {
		return { session, shiftedUs: 0, trimmedLeftUs: 0, trimmedRightUs: 0 };
	}

	const requested = Math.max(
		MIN_CROSSFADE_DURATION_US,
		Math.round(targetDurationUs),
	);
	const leftTailHandleUs = clipTailHandleUs(left);
	const rightHeadHandleUs = clipHeadHandleUs(right);

	// Cap half-width so neither clip becomes shorter than the overlap it participates in.
	const maxBalancedHalf = Math.min(
		Math.floor((left.durationUs + leftTailHandleUs) / 2),
		Math.floor((right.durationUs + rightHeadHandleUs) / 2),
	);
	const desiredHalf = Math.min(Math.floor(requested / 2), maxBalancedHalf);
	const desiredOtherHalf = Math.min(
		requested - Math.floor(requested / 2),
		maxBalancedHalf,
	);

	const needLeftTrim = Math.max(0, desiredOtherHalf - leftTailHandleUs);
	const needRightTrim = Math.max(0, desiredHalf - rightHeadHandleUs);

	const trimmedLeftUs = Math.min(
		needLeftTrim,
		Math.max(0, left.durationUs - MIN_AUDIO_CLIP_DURATION_US),
	);
	const trimmedRightUs = Math.min(
		needRightTrim,
		Math.max(0, right.durationUs - MIN_AUDIO_CLIP_DURATION_US),
	);

	if (trimmedLeftUs === 0 && trimmedRightUs === 0) {
		return { session, shiftedUs: 0, trimmedLeftUs: 0, trimmedRightUs: 0 };
	}

	const rightEndBefore = clipEndUs(right);
	const trailingShiftUs = trimmedLeftUs + trimmedRightUs;

	const clips = session.clips.map((clip) => {
		if (clip.id === left.id) {
			const newDuration = clip.durationUs - trimmedLeftUs;
			const fadeInUs = Math.min(clip.fadeInUs, newDuration);
			const fadeOutUs = Math.min(clip.fadeOutUs, newDuration - fadeInUs);
			return {
				...clip,
				durationUs: newDuration,
				fadeInUs,
				fadeOutUs,
			};
		}

		if (clip.id === right.id) {
			const newDuration = clip.durationUs - trimmedRightUs;
			const fadeOutUs = Math.min(clip.fadeOutUs, newDuration);
			const fadeInUs = Math.min(clip.fadeInUs, newDuration - fadeOutUs);
			return {
				...clip,
				durationUs: newDuration,
				fadeInUs,
				fadeOutUs,
				sourceInUs: clip.sourceInUs + trimmedRightUs,
				startUs: Math.max(0, clip.startUs - trimmedLeftUs),
			};
		}

		if (
			clip.trackId === left.trackId &&
			clip.startUs >= rightEndBefore - SEAM_EPSILON_US
		) {
			return {
				...clip,
				startUs: Math.max(0, clip.startUs - trailingShiftUs),
			};
		}

		return clip;
	});

	return {
		session: tidyCrossfades({ ...session, clips }),
		shiftedUs: trailingShiftUs,
		trimmedLeftUs,
		trimmedRightUs,
	};
}

export function setCrossfade(
	session: AudioSession,
	options: {
		autoMakeRoom?: boolean;
		curve?: AudioFadeCurve;
		durationUs?: MediaTimeUs;
		idFactory?: IdFactory;
		leftClipId: string;
		rightClipId: string;
	},
): {
	crossfade: AudioCrossfade | null;
	madeRoom: boolean;
	session: AudioSession;
} {
	const left = session.clips.find((c) => c.id === options.leftClipId);
	const right = session.clips.find((c) => c.id === options.rightClipId);
	if (
		!left ||
		!right ||
		left.trackId !== right.trackId ||
		isTrackLocked(session, left.trackId) ||
		Math.abs(clipEndUs(left) - right.startUs) > SEAM_EPSILON_US
	) {
		return { crossfade: null, madeRoom: false, session };
	}

	const curve: AudioFadeCurve = options.curve ?? "equal-power";
	const durationUs = Math.max(
		MIN_CROSSFADE_DURATION_US,
		Math.round(options.durationUs ?? DEFAULT_CROSSFADE_DURATION_US),
	);

	let workingSession = session;
	let madeRoom = false;

	if (
		curve !== "dip-to-silence" &&
		options.autoMakeRoom !== false &&
		clipTailHandleUs(left) === 0 &&
		clipHeadHandleUs(right) === 0
	) {
		const room = makeRoomForCrossfade(
			workingSession,
			left.id,
			right.id,
			durationUs,
		);
		workingSession = room.session;
		madeRoom = room.trimmedLeftUs > 0 || room.trimmedRightUs > 0;
	}

	const existingIndex = workingSession.crossfades.findIndex(
		(x) => x.leftClipId === left.id && x.rightClipId === right.id,
	);
	const idFactory = options.idFactory ?? defaultIdFactory;

	if (existingIndex !== -1) {
		const updated: AudioCrossfade = {
			...workingSession.crossfades[existingIndex],
			curve,
			durationUs,
		};
		const crossfades = [...workingSession.crossfades];
		crossfades[existingIndex] = updated;
		return {
			crossfade: updated,
			madeRoom,
			session: { ...workingSession, crossfades },
		};
	}

	const crossfade: AudioCrossfade = {
		curve,
		durationUs,
		id: idFactory("axfade"),
		leftClipId: left.id,
		rightClipId: right.id,
	};
	return {
		crossfade,
		madeRoom,
		session: {
			...workingSession,
			crossfades: [...workingSession.crossfades, crossfade],
		},
	};
}

export function updateCrossfade(
	session: AudioSession,
	crossfadeId: string,
	patch: Partial<Pick<AudioCrossfade, "curve" | "durationUs">>,
): AudioSession {
	const index = session.crossfades.findIndex((x) => x.id === crossfadeId);
	if (index === -1) {
		return session;
	}

	const existing = session.crossfades[index];
	const left = session.clips.find((c) => c.id === existing.leftClipId);
	if (left && isTrackLocked(session, left.trackId)) {
		return session;
	}

	const curve = patch.curve ?? existing.curve;
	const durationUs =
		patch.durationUs !== undefined
			? Math.max(MIN_CROSSFADE_DURATION_US, Math.round(patch.durationUs))
			: existing.durationUs;

	if (curve === existing.curve && durationUs === existing.durationUs) {
		return session;
	}

	const crossfades = [...session.crossfades];
	crossfades[index] = {
		...existing,
		curve,
		durationUs,
	};
	return { ...session, crossfades };
}

export function removeCrossfade(
	session: AudioSession,
	crossfadeId: string,
): AudioSession {
	const existing = session.crossfades.find((x) => x.id === crossfadeId);
	if (!existing) {
		return session;
	}

	const left = session.clips.find((c) => c.id === existing.leftClipId);
	if (left && isTrackLocked(session, left.trackId)) {
		return session;
	}

	return {
		...session,
		crossfades: session.crossfades.filter((x) => x.id !== crossfadeId),
	};
}

/** Resolves all clips and seam crossfades into concrete render segments for playback & export. */
export function resolveAudioRenderPlan(
	session: Pick<AudioSession, "clips" | "crossfades">,
): AudioRenderSegment[] {
	const byClipId = new Map<string, AudioRenderSegment>(
		session.clips.map((clip) => [
			clip.id,
			{
				clipId: clip.id,
				durationUs: clip.durationUs,
				fadeInCurve: clip.fadeCurve,
				fadeInUs: clip.fadeInUs,
				fadeOutCurve: clip.fadeCurve,
				fadeOutUs: clip.fadeOutUs,
				gainDb: clip.gainDb,
				gainLinear: dbToLinear(clip.gainDb),
				sourceId: clip.sourceId,
				sourceInUs: clip.sourceInUs,
				startUs: clip.startUs,
				streamId: clip.streamId,
				trackId: clip.trackId,
			},
		]),
	);

	for (const xfade of session.crossfades) {
		const extent = computeCrossfadeExtent(session, xfade);
		if (!extent || extent.effectiveDurationUs <= 0) {
			continue;
		}
		const left = byClipId.get(xfade.leftClipId);
		const right = byClipId.get(xfade.rightClipId);
		if (!left || !right) {
			continue;
		}

		if (xfade.curve === "dip-to-silence") {
			left.fadeOutUs = extent.preUs;
			left.fadeOutCurve = "dip-to-silence";
			right.fadeInUs = extent.postUs;
			right.fadeInCurve = "dip-to-silence";
			continue;
		}

		// Overlap crossfade: left plays on into its tail handle; right starts early from its head handle.
		left.durationUs += extent.postUs;
		left.fadeOutUs = extent.effectiveDurationUs;
		left.fadeOutCurve = xfade.curve;

		right.startUs -= extent.preUs;
		right.sourceInUs -= extent.preUs;
		right.durationUs += extent.preUs;
		right.fadeInUs = extent.effectiveDurationUs;
		right.fadeInCurve = xfade.curve;
	}

	return [...byClipId.values()];
}

/* ── Internal helpers ──────────────────────────────────────────────────────── */

function tidyCrossfades(session: AudioSession): AudioSession {
	if (session.crossfades.length === 0) {
		return session;
	}

	const seams = findAudioSeams(session);
	const crossfades = session.crossfades.filter((xfade) =>
		seams.some(
			(seam) =>
				seam.leftClip.id === xfade.leftClipId &&
				seam.rightClip.id === xfade.rightClipId,
		),
	);
	return crossfades.length === session.crossfades.length
		? session
		: { ...session, crossfades };
}

function isTrackLocked(
	session: Pick<AudioSession, "tracks">,
	trackId: string,
): boolean {
	return session.tracks.find((track) => track.id === trackId)?.locked ?? false;
}

function ensureTracksThroughIndex(
	tracks: AudioTrack[],
	maxIndex: number,
	idFactory: IdFactory,
): AudioTrack[] {
	const next = [...tracks];
	while (next.length <= maxIndex) {
		next.push(createAudioTrack(nextDefaultAudioTrackName(next), { idFactory }));
	}
	return next;
}

function maxEndOnTrack(clips: readonly AudioClip[], trackId: string): number {
	return clips.reduce(
		(maxEnd, clip) =>
			clip.trackId === trackId ? Math.max(maxEnd, clipEndUs(clip)) : maxEnd,
		0,
	);
}

function maxEndOnTrackSlice(
	clips: readonly AudioClip[],
	tracks: readonly AudioTrack[],
	startIndex: number,
	count: number,
): number {
	const sliceIds = new Set(
		tracks.slice(startIndex, startIndex + Math.max(1, count)).map((t) => t.id),
	);
	return clips.reduce(
		(maxEnd, clip) =>
			sliceIds.has(clip.trackId) ? Math.max(maxEnd, clipEndUs(clip)) : maxEnd,
		0,
	);
}

function intervalsOverlap(
	aStart: number,
	aEnd: number,
	bStart: number,
	bEnd: number,
): boolean {
	return aStart < bEnd - SEAM_EPSILON_US && aEnd > bStart + SEAM_EPSILON_US;
}

function resolveNonCollidingStartUs(
	clips: readonly AudioClip[],
	trackId: string,
	desiredStartUs: number,
	durationUs: number,
): number {
	const onTrack = clips.filter((clip) => clip.trackId === trackId);
	const collides = onTrack.some((other) =>
		intervalsOverlap(
			desiredStartUs,
			desiredStartUs + durationUs,
			other.startUs,
			clipEndUs(other),
		),
	);
	if (!collides) {
		return desiredStartUs;
	}
	return maxEndOnTrack(onTrack, trackId);
}
