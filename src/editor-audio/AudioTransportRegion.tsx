import {
	FastForward,
	Pause,
	Play,
	Repeat2,
	Rewind,
	SkipBack,
} from "lucide-react";
import { memo } from "react";
import { Button } from "@/components/ui/button";
import { AudioMasterMeterStrip, type StereoPeakPair } from "./AudioStereoMeter";
import { formatTimecode } from "./format";

export type AudioTransportRegionProps = {
	disabled: boolean;
	loopEnabled: boolean;
	masterMeter: StereoPeakPair;
	onReturnToStart: () => void;
	onSeekByUs: (deltaUs: number) => void;
	onToggleLoop: () => void;
	onTogglePlay: () => void;
	playheadUs: number;
	playing: boolean;
	totalUs: number;
};

export const AudioTransportRegion = memo(function AudioTransportRegion({
	disabled,
	loopEnabled,
	masterMeter,
	onReturnToStart,
	onSeekByUs,
	onToggleLoop,
	onTogglePlay,
	playheadUs,
	playing,
	totalUs,
}: AudioTransportRegionProps) {
	return (
		<section aria-label="Audio transport region" className="cinema-transport">
			<div
				aria-label="Audio transport controls"
				className="cinema-transport-controls"
			>
				<div
					aria-label="Primary audio playback controls"
					className="flex min-w-0 flex-wrap items-center justify-start gap-1 md:flex-nowrap"
				>
					<Button
						aria-label={playing ? "Pause (Space)" : "Play (Space)"}
						className="cinema-play-button"
						data-playing={playing ? "true" : "false"}
						disabled={disabled}
						onClick={onTogglePlay}
						size="icon"
						title={playing ? "Pause (Space / K)" : "Play (Space / K)"}
						type="button"
					>
						{playing ? (
							<Pause data-icon="inline-start" />
						) : (
							<Play data-icon="inline-start" />
						)}
					</Button>
					<Button
						aria-label="Return to start (Home)"
						className="cinema-transport-button"
						disabled={disabled}
						onClick={onReturnToStart}
						size="icon"
						title="Return to start (Home)"
						type="button"
						variant="ghost"
					>
						<SkipBack data-icon="inline-start" />
					</Button>
					<Button
						aria-label="Seek backward 5 seconds"
						className="cinema-transport-button"
						disabled={disabled}
						onClick={() => onSeekByUs(-5_000_000)}
						size="icon"
						title="Seek backward 5 seconds"
						type="button"
						variant="ghost"
					>
						<Rewind data-icon="inline-start" />
					</Button>
					<Button
						aria-label="Seek forward 5 seconds"
						className="cinema-transport-button"
						disabled={disabled}
						onClick={() => onSeekByUs(5_000_000)}
						size="icon"
						title="Seek forward 5 seconds"
						type="button"
						variant="ghost"
					>
						<FastForward data-icon="inline-start" />
					</Button>
					<Button
						aria-label="Loop range"
						aria-pressed={loopEnabled}
						className="cinema-transport-button cinema-toggle-button"
						disabled={disabled}
						onClick={onToggleLoop}
						size="icon"
						title="Loop selected range (or full timeline)"
						type="button"
						variant="ghost"
					>
						<Repeat2 data-icon="inline-start" />
					</Button>

					<div
						aria-label="Playhead timecode"
						className="ml-2 flex items-baseline gap-1.5 font-mono text-xs tabular-nums"
					>
						<strong className="font-medium text-workbench-foreground">
							{formatTimecode(playheadUs, true)}
						</strong>
						<span className="text-muted-foreground">
							/ {formatTimecode(totalUs, true)}
						</span>
					</div>
				</div>

				<div
					aria-label="Master level readout"
					className="flex min-w-0 items-center justify-end gap-3"
				>
					<AudioMasterMeterStrip peaks={masterMeter} />
				</div>
			</div>
		</section>
	);
});
