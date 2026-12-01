import type { AudioTimeRange } from "@/editor-core/audio-session";

export type AudioTool = "select" | "blade" | "range";

export type AudioWorkspaceSelection = {
	clipIds: string[];
	crossfadeId: string | null;
	range: AudioTimeRange | null;
	trackId: string | null;
};

export const EMPTY_AUDIO_SELECTION: AudioWorkspaceSelection = {
	clipIds: [],
	crossfadeId: null,
	range: null,
	trackId: null,
};

const MUTED_TRACK_HUES = [152, 198, 232, 48, 290, 118, 28, 335] as const;

export function trackHueFor(index: number): number {
	return MUTED_TRACK_HUES[index % MUTED_TRACK_HUES.length] ?? 152;
}
