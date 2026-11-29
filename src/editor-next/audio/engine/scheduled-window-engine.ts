import type {
	MediaWindowChunk,
	MediaWindowTrackState,
} from "./media-window-provider";
import type { PreviewAudioContextLifecycleSource } from "./preview-audio-context-lifecycle";
import { effectivePreviewAudioLookahead } from "./preview-audio-window-policy";

export type ScheduledWindowAudioNodeLike = {
	connect: (destination: ScheduledWindowAudioNodeLike) => unknown;
	disconnect?: () => void;
};

export type ScheduledWindowBufferSourceNodeLike =
	ScheduledWindowAudioNodeLike & {
		buffer: AudioBuffer | null;
		onended: (() => void) | null;
		playbackRate: { value: number };
		start: (when?: number, offset?: number, duration?: number) => void;
		stop: () => void;
	};

export type ScheduledWindowAudioContextLike =
	PreviewAudioContextLifecycleSource & {
		close?: () => Promise<void> | void;
		createBufferSource: () => ScheduledWindowBufferSourceNodeLike;
		currentTime: number;
		destination: ScheduledWindowAudioNodeLike;
		resume?: () => Promise<void> | void;
	};

export type ScheduledWindowEngineStatus =
	| "degraded"
	| "failed"
	| "preparing"
	| "ready";

export type ScheduledWindowTrackReadiness =
	| { kind: "preparing" | "playable" | "silence" }
	| { kind: "failure"; reason: string };

export type ScheduledWindowTickResult = {
	needsLookahead: boolean;
	reachedEnd: boolean;
	throughSeconds: number;
};

export type ScheduledWindowEngine = {
	applyTrackStates: (publication: {
		generationId: number;
		tracks: readonly MediaWindowTrackState[];
	}) => boolean;
	beginGeneration: (generation: {
		generationId: number;
		startSeconds: number;
	}) => void;
	destroy: () => Promise<void>;
	getCurrentTime: () => number;
	getGenerationId: () => number | null;
	getStatus: () => ScheduledWindowEngineStatus;
	getTrackReadiness: (
		trackId: string,
	) => ScheduledWindowTrackReadiness | undefined;
	isPlaying: () => boolean;
	pause: () => void;
	play: () => void;
	reschedule: () => void;
	seekInWindow: (timeSeconds: number) => boolean;
	setPlaybackEnd: (endSeconds: number | null) => void;
	setPlaybackRate: (playbackRate: number) => void;
	tick: () => ScheduledWindowTickResult;
};

export type CreateScheduledWindowEngineOptions = {
	createAudioContext?: () => ScheduledWindowAudioContextLike;
	durationSeconds: number;
	horizonSeconds: number;
	lowWaterSeconds: number;
	trackIds: readonly string[];
	trackDestination: (
		trackId: string,
		buffer: AudioBuffer,
	) => ScheduledWindowAudioNodeLike;
};

type ScheduledSource = {
	chunk: RetainedChunk;
	released: boolean;
	source: ScheduledWindowBufferSourceNodeLike;
};

type RetainedChunk = {
	cacheRetained: boolean;
	chunk: MediaWindowChunk;
	scheduledSource: ScheduledSource | null;
};

type TrackRuntime = {
	coverageEndSeconds: number;
	readiness: ScheduledWindowTrackReadiness;
	retainedChunks: RetainedChunk[];
	trackId: string;
};

const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 4;
const TIME_EPSILON_SECONDS = 1e-6;
const MIN_IN_WINDOW_REMAINING_SECONDS = 0.25;

export function createScheduledWindowEngine({
	createAudioContext = createDefaultAudioContext,
	durationSeconds,
	horizonSeconds,
	lowWaterSeconds,
	trackIds,
	trackDestination,
}: CreateScheduledWindowEngineOptions): ScheduledWindowEngine {
	validateConfiguration({ durationSeconds, horizonSeconds, lowWaterSeconds });
	const audioContext = createAudioContext();
	const tracks = new Map<string, TrackRuntime>(
		trackIds.map((trackId) => [
			trackId,
			{
				coverageEndSeconds: 0,
				readiness: { kind: "preparing" },
				retainedChunks: [],
				trackId,
			},
		]),
	);
	let currentTimeSeconds = 0;
	let destroyed = false;
	let generationId: number | null = null;
	let retainedFloorSeconds = 0;
	let playbackRate = 1;
	let playbackEndSeconds: number | null = null;
	let playbackStartContextTimeSeconds = audioContext.currentTime;
	let playbackStartMediaTimeSeconds = 0;
	let playing = false;

	function getCurrentTime() {
		if (!playing) {
			return currentTimeSeconds;
		}

		return clamp(
			playbackStartMediaTimeSeconds +
				(audioContext.currentTime - playbackStartContextTimeSeconds) *
					playbackRate,
			0,
			durationSeconds,
		);
	}

	function syncCurrentTime() {
		currentTimeSeconds = getCurrentTime();
		playbackStartContextTimeSeconds = audioContext.currentTime;
		playbackStartMediaTimeSeconds = currentTimeSeconds;
	}

	function compactTrackChunks(track: TrackRuntime) {
		const chunks = track.retainedChunks;
		let write = 0;
		for (let read = 0; read < chunks.length; read += 1) {
			const retained = chunks[read];
			if (retained && (retained.cacheRetained || retained.scheduledSource)) {
				chunks[write] = retained;
				write += 1;
			}
		}
		chunks.length = write;
	}

	function compactReleasedChunks() {
		for (const track of tracks.values()) {
			compactTrackChunks(track);
		}
	}

	function releaseScheduledSource(scheduled: ScheduledSource) {
		if (scheduled.released) {
			return false;
		}

		scheduled.released = true;
		scheduled.source.onended = null;
		scheduled.source.disconnect?.();
		scheduled.source.buffer = null;
		if (scheduled.chunk.scheduledSource === scheduled) {
			scheduled.chunk.scheduledSource = null;
		}
		return true;
	}

	function stopScheduledSource(scheduled: ScheduledSource) {
		try {
			scheduled.source.stop();
		} catch {
			// A one-shot source may already have completed.
		}
		releaseScheduledSource(scheduled);
	}

	function stopAllScheduledSourcesWithoutCompacting() {
		for (const track of tracks.values()) {
			for (const retained of track.retainedChunks) {
				const scheduled = retained.scheduledSource;
				if (!scheduled || scheduled.released) {
					continue;
				}

				stopScheduledSource(scheduled);
			}
		}
	}

	function stopScheduledSources() {
		stopAllScheduledSourcesWithoutCompacting();
		compactReleasedChunks();
	}

	function scheduleRetainedChunks() {
		if (!playing || destroyed) {
			return;
		}

		const mediaTimeSeconds = getCurrentTime();
		const effectivePlaybackEndSeconds = playbackEndSeconds ?? durationSeconds;
		for (const track of tracks.values()) {
			if (track.readiness.kind === "failure") {
				continue;
			}

			for (const retained of track.retainedChunks) {
				if (
					retained.scheduledSource ||
					retained.chunk.endSeconds <= mediaTimeSeconds + TIME_EPSILON_SECONDS
				) {
					continue;
				}

				const scheduledChunkEndSeconds = Math.min(
					retained.chunk.endSeconds,
					effectivePlaybackEndSeconds,
				);
				if (
					retained.chunk.startSeconds >= effectivePlaybackEndSeconds ||
					scheduledChunkEndSeconds <= mediaTimeSeconds
				) {
					continue;
				}

				const source = audioContext.createBufferSource();
				source.buffer = retained.chunk.audioBuffer;
				source.playbackRate.value = playbackRate;
				source.connect(
					trackDestination(track.trackId, retained.chunk.audioBuffer),
				);
				const offsetSeconds = Math.max(
					0,
					mediaTimeSeconds - retained.chunk.startSeconds,
				);
				const whenSeconds =
					playbackStartContextTimeSeconds +
					Math.max(
						0,
						(retained.chunk.startSeconds - playbackStartMediaTimeSeconds) /
							playbackRate,
					);
				const scheduled: ScheduledSource = {
					chunk: retained,
					released: false,
					source,
				};
				retained.scheduledSource = scheduled;
				source.onended = () => {
					if (releaseScheduledSource(scheduled)) {
						compactTrackChunks(track);
					}
				};
				const scheduledDurationSeconds =
					scheduledChunkEndSeconds -
					Math.max(mediaTimeSeconds, retained.chunk.startSeconds);
				if (scheduledChunkEndSeconds < retained.chunk.endSeconds) {
					source.start(whenSeconds, offsetSeconds, scheduledDurationSeconds);
				} else {
					source.start(whenSeconds, offsetSeconds);
				}
			}
		}
	}

	function clearRetainedChunks() {
		stopAllScheduledSourcesWithoutCompacting();
		for (const track of tracks.values()) {
			track.retainedChunks.length = 0;
		}
	}

	function beginGeneration({
		generationId: nextGenerationId,
		startSeconds,
	}: {
		generationId: number;
		startSeconds: number;
	}) {
		if (destroyed) {
			return;
		}

		playing = false;
		clearRetainedChunks();
		generationId = nextGenerationId;
		currentTimeSeconds = clamp(startSeconds, 0, durationSeconds);
		retainedFloorSeconds = currentTimeSeconds;
		playbackStartContextTimeSeconds = audioContext.currentTime;
		playbackStartMediaTimeSeconds = currentTimeSeconds;
		for (const track of tracks.values()) {
			track.coverageEndSeconds = currentTimeSeconds;
			track.readiness = { kind: "preparing" };
		}
	}

	function removeOverlappingChunks(
		track: TrackRuntime,
		startSeconds: number,
		endSeconds: number,
	) {
		for (const retained of track.retainedChunks) {
			if (
				retained.chunk.endSeconds <= startSeconds ||
				retained.chunk.startSeconds >= endSeconds
			) {
				continue;
			}

			retained.cacheRetained = false;
			const scheduled = retained.scheduledSource;
			if (scheduled && !scheduled.released) {
				stopScheduledSource(scheduled);
			}
		}
		compactTrackChunks(track);
	}

	function applyTrackStates({
		generationId: publicationGenerationId,
		tracks: nextTrackStates,
	}: {
		generationId: number;
		tracks: readonly MediaWindowTrackState[];
	}) {
		if (destroyed || publicationGenerationId !== generationId) {
			return false;
		}

		for (const nextState of nextTrackStates) {
			const track = tracks.get(nextState.trackId);
			if (!track) {
				continue;
			}

			// Adjacent publications append coverage. Their PCM edges are rounded to
			// samples and can extend past the publication boundary; replacing that
			// tiny overlap would discard the entire previously scheduled chunk.
			if (
				nextState.kind === "failure" ||
				nextState.startSeconds < track.coverageEndSeconds
			) {
				removeOverlappingChunks(
					track,
					nextState.kind === "failure" ? 0 : nextState.startSeconds,
					nextState.kind === "failure" ? durationSeconds : nextState.endSeconds,
				);
			}
			track.readiness =
				nextState.kind === "failure"
					? { kind: "failure", reason: nextState.reason }
					: { kind: nextState.kind };
			track.coverageEndSeconds = Math.max(
				track.coverageEndSeconds,
				nextState.endSeconds,
			);
			if (nextState.kind === "playable") {
				for (const nextChunk of nextState.chunks) {
					track.retainedChunks.push({
						cacheRetained: true,
						chunk: nextChunk,
						scheduledSource: null,
					});
				}
			}
		}

		scheduleRetainedChunks();
		return true;
	}

	function getStatus(): ScheduledWindowEngineStatus {
		let failureCount = 0;
		let trackCount = 0;
		for (const track of tracks.values()) {
			trackCount += 1;
			if (track.readiness.kind === "preparing") {
				return "preparing";
			}
			if (track.readiness.kind === "failure") {
				failureCount += 1;
			}
		}

		if (failureCount === trackCount && trackCount > 0) {
			return "failed";
		}

		return failureCount > 0 ? "degraded" : "ready";
	}

	function tick(): ScheduledWindowTickResult {
		const mediaTimeSeconds = getCurrentTime();
		const effectivePlaybackEndSeconds = playbackEndSeconds ?? durationSeconds;
		currentTimeSeconds = mediaTimeSeconds;
		retainedFloorSeconds = Math.max(retainedFloorSeconds, mediaTimeSeconds);
		let activeTrackCount = 0;
		let minimumCoverageSeconds = durationSeconds;
		for (const track of tracks.values()) {
			for (const retained of track.retainedChunks) {
				if (retained.chunk.endSeconds <= mediaTimeSeconds) {
					retained.cacheRetained = false;
				}
			}
			compactTrackChunks(track);
			if (track.readiness.kind !== "failure") {
				activeTrackCount += 1;
				if (track.coverageEndSeconds < minimumCoverageSeconds) {
					minimumCoverageSeconds = track.coverageEndSeconds;
				}
			}
		}

		const lookahead = effectivePreviewAudioLookahead(
			horizonSeconds,
			lowWaterSeconds,
			playbackRate,
		);
		const needsLookahead =
			activeTrackCount > 0 &&
			playing &&
			minimumCoverageSeconds < effectivePlaybackEndSeconds &&
			minimumCoverageSeconds - mediaTimeSeconds <= lookahead.lowWaterSeconds;
		const reachedEnd =
			playing &&
			mediaTimeSeconds >= effectivePlaybackEndSeconds - TIME_EPSILON_SECONDS;

		return {
			needsLookahead,
			reachedEnd,
			throughSeconds: Math.min(
				effectivePlaybackEndSeconds,
				mediaTimeSeconds + lookahead.horizonSeconds,
			),
		};
	}

	function reschedule() {
		if (destroyed || !playing) {
			return;
		}
		syncCurrentTime();
		stopScheduledSources();
		playbackStartContextTimeSeconds = audioContext.currentTime;
		playbackStartMediaTimeSeconds = currentTimeSeconds;
		scheduleRetainedChunks();
	}

	function seekInWindow(timeSeconds: number): boolean {
		if (destroyed || generationId === null) {
			return false;
		}
		const status = getStatus();
		if (status !== "ready" && status !== "degraded") {
			return false;
		}
		const target = clamp(timeSeconds, 0, durationSeconds);
		if (target < retainedFloorSeconds - TIME_EPSILON_SECONDS) {
			return false;
		}
		let activeTrackCount = 0;
		let minimumCoverageSeconds = durationSeconds;
		for (const track of tracks.values()) {
			if (track.readiness.kind !== "failure") {
				activeTrackCount += 1;
				if (track.coverageEndSeconds < minimumCoverageSeconds) {
					minimumCoverageSeconds = track.coverageEndSeconds;
				}
			}
		}
		if (activeTrackCount === 0) {
			return false;
		}
		const remainingCoverage = minimumCoverageSeconds - target;
		if (
			minimumCoverageSeconds < durationSeconds - TIME_EPSILON_SECONDS &&
			remainingCoverage < MIN_IN_WINDOW_REMAINING_SECONDS
		) {
			return false;
		}
		if (playing) {
			stopScheduledSources();
		}
		currentTimeSeconds = target;
		playbackStartContextTimeSeconds = audioContext.currentTime;
		playbackStartMediaTimeSeconds = target;
		if (playing) {
			scheduleRetainedChunks();
		}
		return true;
	}

	return {
		applyTrackStates,
		beginGeneration,
		async destroy() {
			if (destroyed) {
				return;
			}

			destroyed = true;
			playing = false;
			clearRetainedChunks();
			if (audioContext.state !== "closed") await audioContext.close?.();
		},
		getCurrentTime,
		getGenerationId: () => generationId,
		getStatus,
		getTrackReadiness: (trackId) => tracks.get(trackId)?.readiness,
		isPlaying: () => playing,
		pause() {
			if (destroyed || !playing) {
				return;
			}

			syncCurrentTime();
			tick();
			playing = false;
			stopScheduledSources();
		},
		play() {
			if (destroyed || playing || audioContext.state === "closed") {
				return;
			}

			const status = getStatus();
			if (status === "preparing") {
				throw new Error("The playhead audio window is still preparing.");
			}
			if (status === "failed") {
				throw new Error("Every required playhead audio track failed.");
			}
			if (
				audioContext.state !== undefined &&
				audioContext.state !== "running"
			) {
				return;
			}

			playing = true;
			playbackStartContextTimeSeconds = audioContext.currentTime;
			playbackStartMediaTimeSeconds = currentTimeSeconds;
			scheduleRetainedChunks();
		},
		reschedule,
		seekInWindow,
		setPlaybackEnd(endSeconds: number | null) {
			if (destroyed || endSeconds === playbackEndSeconds) {
				return;
			}
			if (
				endSeconds !== null &&
				(!Number.isFinite(endSeconds) || endSeconds <= 0)
			) {
				throw new Error("Expected a positive playback end.");
			}
			if (playing) {
				syncCurrentTime();
				stopScheduledSources();
			}
			playbackEndSeconds =
				endSeconds === null ? null : Math.min(endSeconds, durationSeconds);
			if (playing) {
				playbackStartContextTimeSeconds = audioContext.currentTime;
				playbackStartMediaTimeSeconds = currentTimeSeconds;
				scheduleRetainedChunks();
			}
		},
		setPlaybackRate(nextPlaybackRate: number) {
			if (destroyed) {
				return;
			}

			if (playing) {
				syncCurrentTime();
				stopScheduledSources();
			}
			playbackRate = clamp(
				nextPlaybackRate,
				MIN_PLAYBACK_RATE,
				MAX_PLAYBACK_RATE,
			);
			if (playing) {
				playbackStartContextTimeSeconds = audioContext.currentTime;
				playbackStartMediaTimeSeconds = currentTimeSeconds;
				scheduleRetainedChunks();
			}
		},
		tick,
	};
}

function createDefaultAudioContext(): ScheduledWindowAudioContextLike {
	return new AudioContext() as unknown as ScheduledWindowAudioContextLike;
}

function validateConfiguration({
	durationSeconds,
	horizonSeconds,
	lowWaterSeconds,
}: {
	durationSeconds: number;
	horizonSeconds: number;
	lowWaterSeconds: number;
}) {
	if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
		throw new Error(
			`Expected a positive Media duration, got ${durationSeconds}.`,
		);
	}
	if (!Number.isFinite(horizonSeconds) || horizonSeconds <= 0) {
		throw new Error(
			`Expected a positive lookahead horizon, got ${horizonSeconds}.`,
		);
	}
	if (
		!Number.isFinite(lowWaterSeconds) ||
		lowWaterSeconds < 0 ||
		lowWaterSeconds >= horizonSeconds
	) {
		throw new Error(
			`Expected low-water lookahead within the horizon, got ${lowWaterSeconds}/${horizonSeconds}.`,
		);
	}
}

function clamp(value: number, minimum: number, maximum: number) {
	if (!Number.isFinite(value)) {
		return minimum;
	}

	return Math.min(Math.max(value, minimum), maximum);
}
