export type AudioPacketRange = {
	endSeconds: number;
	startSeconds: number;
};

export type AudioPacketTimelineOptions = {
	/**
	 * Containers often derive a packet's duration from the next packet's
	 * timestamp (Matroska block timing, ffmpeg-written MP4 sample tables), so
	 * the packet before a gap appears to span the whole gap.
	 */
	packetDurationsMaySpanGaps: boolean;
	sampleRate: number;
	/**
	 * Container timestamp ticks per second (e.g. 1000 for 1 ms Matroska ticks).
	 * When coarser than `sampleRate`, packet timestamps are quantized to
	 * `1 / timeResolution` while codec default durations are exact, producing
	 * sub-tick apparent gaps at cluster boundaries.
	 */
	timeResolution?: number;
};

/**
 * Compressed codecs use near-constant frame sizes, which exposes a packet that
 * spans a gap. PCM packet sizes legitimately vary, so they stay as declared.
 */
export function audioPacketDurationsMaySpanGaps(codec: string | null) {
	return (
		codec !== null &&
		!codec.startsWith("pcm-") &&
		codec !== "ulaw" &&
		codec !== "alaw"
	);
}

// Legitimate audio packets in one stream stay within a small factor of each
// other (Vorbis long/short blocks are the widest common spread).
const GAP_SPANNING_DURATION_FACTOR = 3;
const TYPICAL_DURATION_WINDOW = 64;

/**
 * Encoded audio packet timing used to find real gaps that decoded sample
 * timestamps collapse.
 */
export class AudioPacketTimeline {
	private readonly ranges: AudioPacketRange[] = [];
	private readonly recentDurations = new Float64Array(TYPICAL_DURATION_WINDOW);
	private readonly sortScratch = new Float64Array(TYPICAL_DURATION_WINDOW);
	private recentDurationCount = 0;
	private recentDurationWriteIndex = 0;
	private cachedTypicalDuration: number | null | undefined = undefined;
	private cachedGaps: AudioPacketRange[] | null = null;
	private sorted = true;

	constructor(private readonly options: AudioPacketTimelineOptions) {}

	add(range: AudioPacketRange) {
		// Packets arrive in scan order, so only a re-read lookahead can repeat.
		const previous = this.ranges.at(-1);
		if (previous?.startSeconds === range.startSeconds) {
			return;
		}
		if (previous && range.startSeconds < previous.startSeconds) {
			this.sorted = false;
		}
		// Matroska can leave a cluster's final compressed packet duration unknown
		// (zero). Its encoded audio still exists. Infer the declared extent from
		// the next timestamp, just as the demuxer does within a cluster. The normal
		// gap-spanning rule below still bounds real silence after that packet.
		if (
			this.options.packetDurationsMaySpanGaps &&
			previous &&
			previous.endSeconds === previous.startSeconds &&
			range.startSeconds > previous.startSeconds
		) {
			previous.endSeconds = range.startSeconds;
			this.recordDuration(previous.endSeconds - previous.startSeconds);
		}
		this.cachedGaps = null;
		this.ranges.push(range);
		if (range.endSeconds > range.startSeconds) {
			this.recordDuration(range.endSeconds - range.startSeconds);
		}
	}

	sort() {
		if (this.sorted) {
			return;
		}
		this.cachedGaps = null;
		this.ranges.sort((left, right) => left.startSeconds - right.startSeconds);
		this.sorted = true;
	}

	clear() {
		this.cachedGaps = null;
		this.ranges.length = 0;
		this.sorted = true;
	}

	/** Packet ranges as declared by the demuxer, which decoding follows. */
	declaredRanges(): readonly AudioPacketRange[] {
		return this.ranges;
	}

	/** Packet ranges that actually carry audio. */
	presentedRanges(): AudioPacketRange[] {
		const typicalDuration = this.typicalGapSpanningDuration();
		if (typicalDuration === null) {
			return [...this.ranges];
		}

		return this.ranges.map((range) =>
			range.endSeconds === range.startSeconds ||
			range.endSeconds - range.startSeconds >
				typicalDuration * GAP_SPANNING_DURATION_FACTOR
				? {
						endSeconds: range.startSeconds + typicalDuration,
						startSeconds: range.startSeconds,
					}
				: range,
		);
	}

	gaps(): readonly AudioPacketRange[] {
		if (this.cachedGaps) {
			return this.cachedGaps;
		}

		const gaps: AudioPacketRange[] = [];
		const effectiveResolution =
			this.options.timeResolution !== undefined &&
			Number.isFinite(this.options.timeResolution) &&
			this.options.timeResolution > 0
				? Math.min(this.options.sampleRate, this.options.timeResolution)
				: this.options.sampleRate;
		const toleranceSeconds = 2 / effectiveResolution;
		let previousEndSeconds: number | null = null;

		for (const range of this.presentedRanges()) {
			if (
				previousEndSeconds !== null &&
				range.startSeconds - previousEndSeconds > toleranceSeconds
			) {
				gaps.push({
					endSeconds: range.startSeconds,
					startSeconds: previousEndSeconds,
				});
			}
			previousEndSeconds = Math.max(
				previousEndSeconds ?? Number.NEGATIVE_INFINITY,
				range.endSeconds,
			);
		}

		this.cachedGaps = gaps;
		return gaps;
	}

	/**
	 * Where to start decoding so `startSeconds` decodes correctly. Decoder
	 * pre-roll that reaches back across a gap would collapse it before the
	 * sink's start filter, dropping the first samples after the gap, so decoding
	 * starts at the packet before such a gap instead.
	 */
	decodeStartFor(startSeconds: number, preRollSeconds: number) {
		const preRollStartSeconds = startSeconds - preRollSeconds;
		for (const gap of this.gaps()) {
			if (gap.startSeconds >= startSeconds) {
				break;
			}
			if (gap.endSeconds <= preRollStartSeconds) {
				continue;
			}

			const beforeGap = this.presentedRanges()
				.filter((range) => range.endSeconds <= gap.startSeconds)
				.at(-1);
			return Math.min(startSeconds, beforeGap?.startSeconds ?? startSeconds);
		}

		return startSeconds;
	}

	/** Drops ranges ending by `throughSeconds`, keeping the latest one as context. */
	prune(throughSeconds: number) {
		let predecessor: AudioPacketRange | null = null;
		const futureRanges: AudioPacketRange[] = [];

		for (const range of this.ranges) {
			if (range.endSeconds <= throughSeconds) {
				if (!predecessor || range.endSeconds > predecessor.endSeconds) {
					predecessor = range;
				}
				continue;
			}
			futureRanges.push(range);
		}

		this.cachedGaps = null;
		this.ranges.length = 0;
		if (predecessor) {
			this.ranges.push(predecessor);
			const firstFuture = futureRanges[0];
			if (firstFuture && predecessor.startSeconds > firstFuture.startSeconds) {
				this.sorted = false;
			}
		}
		this.ranges.push(...futureRanges);
	}

	private recordDuration(duration: number) {
		this.recentDurations[this.recentDurationWriteIndex] = duration;
		this.recentDurationWriteIndex =
			(this.recentDurationWriteIndex + 1) % TYPICAL_DURATION_WINDOW;
		if (this.recentDurationCount < TYPICAL_DURATION_WINDOW) {
			this.recentDurationCount += 1;
		}
		this.cachedTypicalDuration = undefined;
	}

	private typicalGapSpanningDuration() {
		if (
			!this.options.packetDurationsMaySpanGaps ||
			this.recentDurationCount === 0
		) {
			return null;
		}
		if (this.cachedTypicalDuration !== undefined) {
			return this.cachedTypicalDuration;
		}

		const sorted = this.sortScratch.subarray(0, this.recentDurationCount);
		sorted.set(this.recentDurations.subarray(0, this.recentDurationCount));
		sorted.sort();
		// The lower median ignores a gap-spanning outlier even among two packets.
		this.cachedTypicalDuration =
			sorted[Math.floor((this.recentDurationCount - 1) / 2)] ?? null;
		return this.cachedTypicalDuration;
	}
}

/**
 * Maps decoded sample timestamps back onto the media timeline.
 *
 * Chromium's AudioDecoder stamps output from the first input timestamp plus
 * decoded frames, ignoring later input timestamps, and Mediabunny 1.65.0
 * passes that through. Decoded timestamps therefore run straight across
 * encoded packet gaps, so the first sample decoded after a gap is moved to the
 * gap's end.
 */
export class DecodedAudioTimestampProjector {
	private calibrated = false;
	private offsetSeconds = 0;
	private throughGapEndSeconds = Number.NEGATIVE_INFINITY;

	/** `decodeStartSeconds` is where the sample sink was asked to start. */
	constructor(private readonly decodeStartSeconds: number) {}

	project(
		decodedTimestampSeconds: number,
		decodedDurationSeconds: number,
		timeline: AudioPacketTimeline,
	) {
		if (!this.calibrated) {
			// The sink starts at the declared packet covering the decode start, so
			// gaps collapsed during decoder pre-roll show up as a leading offset.
			const anchor = timeline
				.declaredRanges()
				.find((range) => range.endSeconds > this.decodeStartSeconds);
			if (anchor) {
				this.offsetSeconds = Math.max(
					0,
					anchor.startSeconds - decodedTimestampSeconds,
				);
				this.throughGapEndSeconds = anchor.startSeconds;
			}
			this.calibrated = true;
		}

		let projectedSeconds = decodedTimestampSeconds + this.offsetSeconds;
		for (const gap of timeline.gaps()) {
			if (gap.endSeconds <= this.throughGapEndSeconds) {
				continue;
			}
			// A sample mostly past the gap start was decoded after the gap.
			if (projectedSeconds + decodedDurationSeconds / 2 < gap.startSeconds) {
				break;
			}

			this.throughGapEndSeconds = gap.endSeconds;
			if (projectedSeconds >= gap.endSeconds) {
				continue;
			}

			this.offsetSeconds += gap.endSeconds - projectedSeconds;
			projectedSeconds = gap.endSeconds;
		}

		return projectedSeconds;
	}
}
