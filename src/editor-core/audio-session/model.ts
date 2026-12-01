import { clamp } from "@/lib/clamp";
import type { MediaTimeUs } from "../model";

export const AUDIO_TIME_US_PER_SECOND = 1_000_000;
export const MIN_AUDIO_CLIP_DURATION_US = 50_000;
export const SEAM_EPSILON_US = 1_000;

export const TRACK_LEVEL_MIN_DB = -60;
export const TRACK_LEVEL_MAX_DB = 10;
export const TRACK_LEVEL_DEFAULT_DB = 0;

export const TRACK_PAN_MIN = -1;
export const TRACK_PAN_MAX = 1;
export const TRACK_PAN_DEFAULT = 0;

export const CLIP_GAIN_MIN_DB = -36;
export const CLIP_GAIN_MAX_DB = 12;
export const CLIP_GAIN_DEFAULT_DB = 0;

export const DEFAULT_CROSSFADE_DURATION_US = 500_000;
export const MIN_CROSSFADE_DURATION_US = 10_000;

export type AudioFadeCurve = "equal-power" | "linear" | "dip-to-silence";

export type AudioClipFadeCurve = "equal-power" | "linear";

export type AudioSourceStream = {
	channels: number;
	codec?: string;
	durationUs: MediaTimeUs;
	label?: string;
	language?: string;
	sampleRate: number;
	streamId: string;
};

export type AudioSourceDescriptor = {
	durationUs: MediaTimeUs;
	fileName: string;
	label: string;
	sourceId: string;
	streams: AudioSourceStream[];
};

export type AudioTrack = {
	id: string;
	name: string;
	/** Track fader level in dB (-60..+10). At -60 dB the track is silenced. */
	levelDb: number;
	/** Stereo pan in [-1, 1] where -1 is L100, 0 is C, and +1 is R100. */
	pan: number;
	muted: boolean;
	solo: boolean;
	locked: boolean;
};

export type AudioClip = {
	id: string;
	sourceId: string;
	streamId: string;
	trackId: string;
	name: string;
	/** Timeline start in integer microseconds. */
	startUs: MediaTimeUs;
	/** Offset within the source stream in integer microseconds. */
	sourceInUs: MediaTimeUs;
	/** Visible timeline duration in integer microseconds. */
	durationUs: MediaTimeUs;
	/** Total duration of the underlying source stream in integer microseconds. */
	sourceDurationUs: MediaTimeUs;
	/** Per-clip gain in dB (-36..+12). */
	gainDb: number;
	/** Head fade-in duration in integer microseconds. */
	fadeInUs: MediaTimeUs;
	/** Tail fade-out duration in integer microseconds. */
	fadeOutUs: MediaTimeUs;
	/** Curve used for standalone head/tail fades. */
	fadeCurve: AudioClipFadeCurve;
};

export type AudioCrossfade = {
	id: string;
	leftClipId: string;
	rightClipId: string;
	curve: AudioFadeCurve;
	durationUs: MediaTimeUs;
};

export type AudioSession = {
	tracks: AudioTrack[];
	clips: AudioClip[];
	crossfades: AudioCrossfade[];
	sources: Record<string, AudioSourceDescriptor>;
};

export type AudioSeam = {
	atUs: MediaTimeUs;
	crossfade: AudioCrossfade | null;
	leftClip: AudioClip;
	leftTailHandleUs: MediaTimeUs;
	rightClip: AudioClip;
	rightHeadHandleUs: MediaTimeUs;
	trackId: string;
};

export type AudioCrossfadeExtent = {
	atUs: MediaTimeUs;
	crossfadeId: string;
	curve: AudioFadeCurve;
	effectiveDurationUs: MediaTimeUs;
	fromUs: MediaTimeUs;
	leftClipId: string;
	leftTailHandleUs: MediaTimeUs;
	limitedByHandles: boolean;
	maxAvailableDurationUs: MediaTimeUs;
	maxSymmetricDurationUs: MediaTimeUs;
	postUs: MediaTimeUs;
	preUs: MediaTimeUs;
	requestedDurationUs: MediaTimeUs;
	rightClipId: string;
	rightHeadHandleUs: MediaTimeUs;
	toUs: MediaTimeUs;
	trackId: string;
};

export type AudibleTrackMix = {
	audible: boolean;
	gainLinear: number;
	levelDb: number;
	muted: boolean;
	pan: number;
	solo: boolean;
	trackId: string;
};

export type AudioRenderSegment = {
	clipId: string;
	durationUs: MediaTimeUs;
	fadeInCurve: AudioFadeCurve;
	fadeInUs: MediaTimeUs;
	fadeOutCurve: AudioFadeCurve;
	fadeOutUs: MediaTimeUs;
	gainDb: number;
	gainLinear: number;
	sourceId: string;
	sourceInUs: MediaTimeUs;
	startUs: MediaTimeUs;
	streamId: string;
	trackId: string;
};

export function createEmptyAudioSession(): AudioSession {
	return {
		clips: [],
		crossfades: [],
		sources: {},
		tracks: [],
	};
}

export function clampTrackLevelDb(levelDb: number): number {
	if (!Number.isFinite(levelDb)) {
		return TRACK_LEVEL_MIN_DB;
	}
	return clamp(
		Math.round(levelDb * 10) / 10,
		TRACK_LEVEL_MIN_DB,
		TRACK_LEVEL_MAX_DB,
	);
}

export function clampTrackPan(pan: number): number {
	if (!Number.isFinite(pan)) {
		return TRACK_PAN_DEFAULT;
	}
	return clamp(Math.round(pan * 100) / 100, TRACK_PAN_MIN, TRACK_PAN_MAX);
}

export function clampClipGainDb(gainDb: number): number {
	if (!Number.isFinite(gainDb)) {
		return CLIP_GAIN_DEFAULT_DB;
	}
	return clamp(
		Math.round(gainDb * 10) / 10,
		CLIP_GAIN_MIN_DB,
		CLIP_GAIN_MAX_DB,
	);
}

export function dbToLinear(db: number): number {
	if (!Number.isFinite(db)) {
		return 0;
	}
	return 10 ** (db / 20);
}

export function linearToDb(linear: number): number {
	if (!Number.isFinite(linear) || linear <= 0) {
		return -Infinity;
	}
	return 20 * Math.log10(linear);
}

/** Converts a track fader level (-60..+10 dB) to linear gain; -60 dB maps to exact silence (0). */
export function trackLevelDbToLinear(levelDb: number): number {
	if (!Number.isFinite(levelDb) || levelDb <= TRACK_LEVEL_MIN_DB) {
		return 0;
	}
	return dbToLinear(clamp(levelDb, TRACK_LEVEL_MIN_DB, TRACK_LEVEL_MAX_DB));
}

export function formatTrackLevelDb(levelDb: number): string {
	if (!Number.isFinite(levelDb) || levelDb <= TRACK_LEVEL_MIN_DB) {
		return "-∞ dB";
	}
	const clamped = clampTrackLevelDb(levelDb);
	if (Math.abs(clamped) < 0.05) {
		return "0.0 dB";
	}
	return `${clamped > 0 ? "+" : ""}${clamped.toFixed(1)} dB`;
}

export function formatClipGainDb(gainDb: number): string {
	const clamped = clampClipGainDb(gainDb);
	if (Math.abs(clamped) < 0.05) {
		return "0.0 dB";
	}
	return `${clamped > 0 ? "+" : ""}${clamped.toFixed(1)} dB`;
}

export function formatTrackPan(pan: number): string {
	const percent = Math.round(clampTrackPan(pan) * 100);
	if (percent === 0) {
		return "C";
	}
	return percent < 0 ? `L${Math.abs(percent)}` : `R${percent}`;
}

export function clipEndUs(
	clip: Pick<AudioClip, "durationUs" | "startUs">,
): MediaTimeUs {
	return clip.startUs + clip.durationUs;
}

export function clipSourceOutUs(
	clip: Pick<AudioClip, "durationUs" | "sourceInUs">,
): MediaTimeUs {
	return clip.sourceInUs + clip.durationUs;
}

export function clipHeadHandleUs(
	clip: Pick<AudioClip, "sourceInUs">,
): MediaTimeUs {
	return Math.max(0, clip.sourceInUs);
}

export function clipTailHandleUs(
	clip: Pick<AudioClip, "durationUs" | "sourceDurationUs" | "sourceInUs">,
): MediaTimeUs {
	return Math.max(0, clip.sourceDurationUs - clipSourceOutUs(clip));
}

export function sessionDurationUs(
	session: Pick<AudioSession, "clips">,
): MediaTimeUs {
	return session.clips.reduce(
		(maxEnd, clip) => Math.max(maxEnd, clipEndUs(clip)),
		0,
	);
}

export function audibleAudioTracks(
	session: Pick<AudioSession, "tracks">,
): AudibleTrackMix[] {
	const hasSolo = session.tracks.some((track) => track.solo);
	return session.tracks.map((track) => {
		const audible = !track.muted && (!hasSolo || track.solo);
		return {
			audible,
			gainLinear: audible ? trackLevelDbToLinear(track.levelDb) : 0,
			levelDb: track.levelDb,
			muted: track.muted,
			pan: track.pan,
			solo: track.solo,
			trackId: track.id,
		};
	});
}

export function evaluateFadeGain(
	progress: number,
	curve: AudioFadeCurve,
): number {
	const t = clamp(progress, 0, 1);
	switch (curve) {
		case "equal-power":
			return Math.sin((t * Math.PI) / 2);
		case "linear":
			return t;
		case "dip-to-silence":
			return 0.5 * (1 - Math.cos(t * Math.PI));
	}
}

export function evaluateRenderSegmentGainAt(
	segment: AudioRenderSegment,
	timelineUs: MediaTimeUs,
): number {
	const endUs = segment.startUs + segment.durationUs;
	if (
		timelineUs < segment.startUs ||
		timelineUs >= endUs ||
		segment.durationUs <= 0
	) {
		return 0;
	}

	const elapsedUs = timelineUs - segment.startUs;
	const remainingUs = endUs - timelineUs;
	const fadeIn =
		segment.fadeInUs > 0 && elapsedUs < segment.fadeInUs
			? evaluateFadeGain(elapsedUs / segment.fadeInUs, segment.fadeInCurve)
			: 1;
	const fadeOut =
		segment.fadeOutUs > 0 && remainingUs < segment.fadeOutUs
			? evaluateFadeGain(remainingUs / segment.fadeOutUs, segment.fadeOutCurve)
			: 1;

	return segment.gainLinear * fadeIn * fadeOut;
}
