import type { WaveformSamples } from "@/editor-next/selection/types/selection-waveform-lanes.types";
import { WaveformCanvas } from "@/editor-timeline";

export type AudioWaveformCanvasProps = {
	samples: WaveformSamples | null;
	sourceDurationUs: number;
	fromUs: number;
	toUs: number;
	gainDb?: number;
	loading?: boolean;
	className?: string;
	/** Optional bottom inset in px reserved for Fairlight bottom-left clip label. */
	bottomInsetPx?: number;
};

/**
 * Audio workspace adapter over the shared viewport-virtualized `WaveformCanvas`,
 * preserving Fairlight's high-contrast `currentColor` silhouette and bottom label inset.
 */
export function AudioWaveformCanvas({
	samples,
	sourceDurationUs,
	fromUs,
	toUs,
	gainDb = 0,
	loading = false,
	className,
	bottomInsetPx = 0,
}: AudioWaveformCanvasProps) {
	return (
		<WaveformCanvas
			samples={samples}
			sourceDurationUs={sourceDurationUs}
			sourceStartUs={fromUs}
			sourceEndUs={toUs}
			gainDb={gainDb}
			bottomInsetPx={bottomInsetPx}
			loading={loading}
			colorSource="currentColor"
			className={className ? `audio-waveform ${className}` : "audio-waveform"}
		/>
	);
}
