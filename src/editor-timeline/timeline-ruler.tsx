import type React from "react";

const MICROSECONDS_PER_SECOND = 1_000_000;

const RULER_STEPS_SECONDS = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

function chooseRulerStep(pxPerSecond: number): number {
	for (const step of RULER_STEPS_SECONDS) {
		if (step * pxPerSecond >= 84) return step;
	}
	return RULER_STEPS_SECONDS[RULER_STEPS_SECONDS.length - 1] ?? 600;
}

function defaultFormatRulerTimecode(us: number): string {
	const safe = Math.max(0, Math.round(us));
	const totalMs = Math.floor(safe / 1_000);
	const ms = totalMs % 1_000;
	const totalSec = Math.floor(totalMs / 1_000);
	const sec = totalSec % 60;
	const min = Math.floor(totalSec / 60);
	return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** Shared Fairlight-style pentagon/shield SVG cap for draggable playheads across Cut and Audio. */
export function PlayheadCapSvg({ className }: { className?: string }) {
	return (
		<svg className={className} viewBox="0 0 14 14" aria-hidden="true">
			<path d="M 1 0.5 H 13 Q 13.5 0.5 13.5 1 V 7.2 L 7 13.5 L 0.5 7.2 V 1 Q 0.5 0.5 1 0.5 Z" />
		</svg>
	);
}

export type TimelineRulerProps = {
	pxPerSecond: number;
	totalUs: number;
	playheadX: number;
	formatTick?: (us: number) => string;
	onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
	onPlayheadPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
};

/**
 * Shared Fairlight-inspired sticky timeline ruler with adaptive timecode ticks,
 * quarter-step sub-ticks, and a draggable red top playhead cap.
 */
export function TimelineRuler({
	pxPerSecond,
	totalUs,
	playheadX,
	formatTick = defaultFormatRulerTimecode,
	onPointerDown,
	onPlayheadPointerDown,
}: TimelineRulerProps) {
	const stepSec = chooseRulerStep(pxPerSecond);
	const totalSec = Math.max(1, totalUs / MICROSECONDS_PER_SECOND);
	const ticks: number[] = [];
	for (let t = 0; t <= totalSec; t += stepSec) {
		ticks.push(Math.round(t * 1000) / 1000);
	}

	const showSubTicks = stepSec * pxPerSecond >= 96;

	return (
		<div
			className="audio-ruler"
			onPointerDown={onPointerDown}
			role="presentation"
		>
			{ticks.map((sec) => {
				const x = sec * pxPerSecond;
				return (
					<span key={sec} className="audio-ruler-tick" style={{ left: x }}>
						<span className="audio-ruler-label">
							{formatTick(sec * MICROSECONDS_PER_SECOND)}
						</span>
						{showSubTicks &&
							[0.25, 0.5, 0.75].map((frac) => (
								<span
									key={frac}
									className="audio-ruler-subtick"
									data-mid={frac === 0.5 ? "true" : undefined}
									style={{ left: frac * stepSec * pxPerSecond }}
								/>
							))}
					</span>
				);
			})}

			<button
				type="button"
				className="audio-playhead-cap"
				style={{ left: playheadX }}
				aria-label="Drag playhead"
				title="Drag to scrub playhead"
				onPointerDown={onPlayheadPointerDown}
			>
				<PlayheadCapSvg />
			</button>
		</div>
	);
}
