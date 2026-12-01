import { type AudioSession, createEmptyAudioSession } from "./model";

export const DEFAULT_AUDIO_HISTORY_LIMIT = 100;

/** Pure domain snapshot history for the Audio workspace. */
export type AudioSessionHistory = {
	past: AudioSession[];
	present: AudioSession;
	future: AudioSession[];
};

export function createAudioSessionHistory(
	initial: AudioSession = createEmptyAudioSession(),
): AudioSessionHistory {
	return {
		future: [],
		past: [],
		present: initial,
	};
}

export function commitAudioSession(
	history: AudioSessionHistory,
	next: AudioSession,
	limit = DEFAULT_AUDIO_HISTORY_LIMIT,
): AudioSessionHistory {
	if (next === history.present) {
		return history;
	}

	const maxPast = Math.max(1, limit);
	return {
		future: [],
		past: [...history.past.slice(-(maxPast - 1)), history.present],
		present: next,
	};
}

/** Updates the active snapshot without pushing an undo step (e.g. during a drag after checkpoint). */
export function previewAudioSession(
	history: AudioSessionHistory,
	next: AudioSession,
): AudioSessionHistory {
	if (next === history.present) {
		return history;
	}

	return {
		...history,
		present: next,
	};
}

/** Saves the current snapshot on the undo stack before a continuous gesture starts. */
export function checkpointAudioSession(
	history: AudioSessionHistory,
	limit = DEFAULT_AUDIO_HISTORY_LIMIT,
): AudioSessionHistory {
	const maxPast = Math.max(1, limit);
	return {
		future: [],
		past: [...history.past.slice(-(maxPast - 1)), history.present],
		present: history.present,
	};
}

export function undoAudioSession(
	history: AudioSessionHistory,
): AudioSessionHistory {
	const previous = history.past.at(-1);
	if (!previous) {
		return history;
	}

	return {
		future: [history.present, ...history.future],
		past: history.past.slice(0, -1),
		present: previous,
	};
}

export function redoAudioSession(
	history: AudioSessionHistory,
): AudioSessionHistory {
	const next = history.future[0];
	if (!next) {
		return history;
	}

	return {
		future: history.future.slice(1),
		past: [...history.past, history.present],
		present: next,
	};
}

export function canUndoAudioSession(history: AudioSessionHistory): boolean {
	return history.past.length > 0;
}

export function canRedoAudioSession(history: AudioSessionHistory): boolean {
	return history.future.length > 0;
}
