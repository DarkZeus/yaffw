import { memo } from "react";
import { WaveformCanvas } from "@/editor-timeline";
import type { WaveformSamples } from "../types/selection-waveform-lanes.types";

export { WaveformCanvas };

export type WaveformSurfaceProps = {
	label: string;
	samples: WaveformSamples;
};

export const WaveformSurface = memo(function WaveformSurface({
	label,
	samples,
}: WaveformSurfaceProps) {
	return (
		<div
			aria-label={`${label} waveform detail`}
			className="selection-waveform-surface absolute inset-x-0 top-1 bottom-1 h-[calc(100%-0.5rem)] w-full"
			data-renderer="canvas"
			data-sample-count={samples.length}
		>
			<WaveformCanvas samples={samples} />
		</div>
	);
});
