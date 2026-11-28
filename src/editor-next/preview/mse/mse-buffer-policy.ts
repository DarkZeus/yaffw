const EVICTION_SAFETY_MARGIN_SECONDS = 0.01;
const HOLE_START_TOLERANCE_SECONDS = 0.05;

export type AppendedFragment = {
	position: number;
	bytes: number;
	startTime: number;
	endTime: number;
};

export type EvictionPlan = {
	evictedPositions: number[];
	bytesRemoved: number;
	removeEnd: number;
};

/**
 * Compute a safe `SourceBuffer.remove(0, removeEnd)` upper bound that evicts
 * completed past GOPs without ever reaching the earliest muxed PTS of the next
 * retained GOP (including timescale quantization or open-GOP B-frames).
 */
export function planMseVideoEviction({
	appended,
	nextIndex,
	currentTime,
	guardSeconds,
}: {
	appended: readonly AppendedFragment[];
	nextIndex: number;
	currentTime: number;
	guardSeconds: number;
}): EvictionPlan | null {
	const candidates: AppendedFragment[] = [];
	let nextRetained: AppendedFragment | undefined;

	for (const fragment of appended) {
		if (
			fragment.position >= nextIndex ||
			fragment.endTime + guardSeconds > currentTime
		) {
			nextRetained = fragment;
			break;
		}
		candidates.push(fragment);
	}

	while (candidates.length > 0) {
		const lastEvicted = candidates[candidates.length - 1];
		const ceiling = nextRetained
			? Math.min(lastEvicted.endTime, nextRetained.startTime)
			: lastEvicted.endTime;
		const span = ceiling - lastEvicted.startTime;
		if (span > 0) {
			const margin = Math.min(EVICTION_SAFETY_MARGIN_SECONDS, span / 2);
			const removeEnd = ceiling - margin;
			if (removeEnd > lastEvicted.startTime) {
				let bytesRemoved = 0;
				const evictedPositions: number[] = [];
				for (const fragment of candidates) {
					evictedPositions.push(fragment.position);
					bytesRemoved += fragment.bytes;
				}
				return { evictedPositions, bytesRemoved, removeEnd };
			}
		}
		// If the candidate has no safe gap before the next retained fragment,
		// retain it as well rather than risking evicting the active GOP.
		nextRetained = candidates.pop();
	}

	return null;
}

export function isTimeInBufferedRanges(
	ranges: Pick<TimeRanges, "length" | "start" | "end">,
	time: number,
	lead = 0,
	startTolerance = 0,
): boolean {
	for (let index = 0; index < ranges.length; index++) {
		if (
			ranges.start(index) - startTolerance <= time &&
			time + lead < ranges.end(index)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Detect when playback sits in an unbuffered hole behind `nextIndex` (e.g.
 * browser-initiated SourceBuffer GC) so MSE can reset and refill it.
 */
export function hasUnbufferedPlaybackHole({
	buffered,
	currentFragmentIndex,
	currentTime,
	duration,
	nextIndex,
}: {
	buffered: Pick<TimeRanges, "length" | "start" | "end">;
	currentFragmentIndex: number;
	currentTime: number;
	duration: number;
	nextIndex: number;
}): boolean {
	if (currentTime >= duration - HOLE_START_TOLERANCE_SECONDS) return false;
	if (currentFragmentIndex >= nextIndex) return false;
	return !isTimeInBufferedRanges(
		buffered,
		currentTime,
		0,
		HOLE_START_TOLERANCE_SECONDS,
	);
}
