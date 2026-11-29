export const PREVIEW_AUDIO_WINDOW_HORIZON_SECONDS = 2;
export const PREVIEW_AUDIO_WINDOW_MAX_HORIZON_SECONDS = 6;
export const PREVIEW_AUDIO_WINDOW_LOW_WATER_SECONDS = 1.5;
export const PREVIEW_AUDIO_WINDOW_PULL_INTERVAL_MS = 50;
export const PREVIEW_AUDIO_MAX_CHUNK_SECONDS = 0.2;

/**
 * Keep roughly constant wall-clock lookahead at higher playback rates so
 * 2x-4x playback does not starve the audio scheduler.
 */
export function effectivePreviewAudioLookahead(
	horizonSeconds: number,
	lowWaterSeconds: number,
	playbackRate: number,
) {
	const scale = Math.max(1, Number.isFinite(playbackRate) ? playbackRate : 1);
	const scaledHorizon = Math.min(
		Math.max(horizonSeconds, PREVIEW_AUDIO_WINDOW_MAX_HORIZON_SECONDS),
		horizonSeconds * scale,
	);
	const lowWaterRatio =
		horizonSeconds > 0 ? lowWaterSeconds / horizonSeconds : 0;
	const scaledLowWater = Math.min(
		scaledHorizon * lowWaterRatio,
		lowWaterSeconds * scale,
	);
	return {
		horizonSeconds: scaledHorizon,
		lowWaterSeconds: scaledLowWater,
	};
}
