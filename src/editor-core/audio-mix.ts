import type { AudioMediaTrack, AudioMix, ReadyMediaAsset } from "./model";

export const DEFAULT_AUDIO_TRACK_VOLUME_PERCENT = 100;
export const MAX_AUDIO_TRACK_VOLUME_PERCENT = 200;
export const DEFAULT_AUDIO_MIX_FINAL_PEAK_GUARD_DB = -1;

export function createDefaultAudioMix(
	asset: Pick<ReadyMediaAsset, "tracks">,
): AudioMix {
	return {
		finalPeakGuardDb: DEFAULT_AUDIO_MIX_FINAL_PEAK_GUARD_DB,
		outputChannels: 2,
		tracks: Object.fromEntries(
			asset.tracks.audio.map((track) => [
				track.id,
				createDefaultAudioMixTrackDecision(track),
			]),
		),
	};
}

export function createDefaultAudioMixTrackDecision(
	track: AudioMediaTrack,
): AudioMix["tracks"][string] {
	return {
		channelMode: "preserve",
		include: true,
		trackId: track.id,
		volumePercent: DEFAULT_AUDIO_TRACK_VOLUME_PERCENT,
	};
}

export function audioTrackVolumePercentToGain(volumePercent: number): number {
	if (!Number.isFinite(volumePercent)) {
		return 1;
	}

	const clamped = Math.max(
		0,
		Math.min(volumePercent, MAX_AUDIO_TRACK_VOLUME_PERCENT),
	);

	if (clamped <= 100) {
		const normalized = clamped / 100;
		return normalized * normalized;
	}

	return 1 + (clamped - 100) / 100;
}

export function normalizeAudioTrackVolumePercent(volumePercent: number) {
	if (!Number.isFinite(volumePercent)) {
		return DEFAULT_AUDIO_TRACK_VOLUME_PERCENT;
	}

	return Math.max(
		0,
		Math.min(MAX_AUDIO_TRACK_VOLUME_PERCENT, Math.round(volumePercent)),
	);
}
