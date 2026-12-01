import { type ReadyMediaAsset, isAudioOnlyAsset } from "@/editor-core/model";
import type { PreviewAudioResourcesState } from "../../audio/engine/use-preview-audio-resources";

export type PreviewClockMode =
	| "audio-master"
	| "audio-master-pending"
	| "native-video";

export function resolvePreviewClockMode({
	asset,
	audioMonitoringFailed = false,
	audioMonitoringEstablished = false,
	previewAudioResources,
	audioPreviewTransportSupported,
}: {
	asset: ReadyMediaAsset;
	audioMonitoringFailed?: boolean;
	audioMonitoringEstablished?: boolean;
	previewAudioResources: PreviewAudioResourcesState;
	audioPreviewTransportSupported: boolean;
}): PreviewClockMode {
	const audioOnly = isAudioOnlyAsset(asset);

	if (asset.tracks.audio.length === 0) {
		return "native-video";
	}

	if (
		!audioPreviewTransportSupported ||
		previewAudioResources.status === "failed" ||
		audioMonitoringFailed
	) {
		return audioOnly ? "audio-master" : "native-video";
	}

	if (
		previewAudioResources.status === "ready" &&
		previewAudioResources.resources.length > 0 &&
		audioMonitoringEstablished
	) {
		return "audio-master";
	}

	return "audio-master-pending";
}
