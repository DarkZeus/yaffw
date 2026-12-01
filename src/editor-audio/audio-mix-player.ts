import {
	type AudioRenderSegment,
	type AudioSession,
	type AudioSourceDescriptor,
	audibleAudioTracks,
	dbToLinear,
	evaluateFadeGain,
	resolveAudioRenderPlan,
	sessionDurationUs,
} from "@/editor-core/audio-session";
import {
	PREVIEW_GAIN_TRANSITION_SECONDS,
	createPreviewGainTransition,
} from "@/editor-next/audio/engine/preview-gain-transition";
import type { StereoPeakPair } from "./AudioStereoMeter";
import { MICROSECONDS_PER_SECOND } from "./format";
import type {
	AudioMediaSourcePool,
	AudioSourceRecord,
} from "./media-source-pool";

export const PLAYBACK_LOOKAHEAD_US = 2_000_000;
export const PLAYBACK_CHUNK_US = 2_000_000;
const REFILL_INTERVAL_MS = 220;
const START_LEAD_SECONDS = 0.04;
const METER_FFT_SIZE = 1024;
const SCRUB_GRAIN_US = 75_000;
const SCRUB_MIN_INTERVAL_MS = 50;
const SCRUB_EDGE_FADE_SEC = 0.012;

export type AudioLoopRange = {
	startUs: number;
	endUs: number;
};

export type AudioMeterSnapshot = {
	master: StereoPeakPair;
	tracks: ReadonlyMap<string, StereoPeakPair>;
};

type StereoAnalyserPair = {
	splitter: ChannelSplitterNode;
	left: AnalyserNode;
	right: AnalyserNode;
};

type TrackGraphChain = {
	fader: GainNode;
	faderTransition: ReturnType<typeof createPreviewGainTransition>;
	panner: StereoPannerNode;
	meter: StereoAnalyserPair;
	lastPan: number;
};

type ClipGainEntry = {
	trackId: string;
	node: GainNode;
	transition: ReturnType<typeof createPreviewGainTransition>;
};

type ActiveSourceNode = {
	node: AudioBufferSourceNode;
	ended: boolean;
};

/** Converts a pooled Mediabunny source record into an `@editor-core/audio-session` descriptor. */
export function toAudioSourceDescriptor(
	record: AudioSourceRecord,
): AudioSourceDescriptor {
	return {
		durationUs: record.durationUs,
		fileName: record.name,
		label: record.name,
		sourceId: record.id,
		streams: record.streams.map((stream) => ({
			channels: stream.channels,
			codec: stream.codec,
			durationUs: stream.durationUs,
			label: stream.name,
			sampleRate: stream.sampleRate,
			streamId: stream.streamId,
		})),
	};
}

/**
 * Computes a structural fingerprint of the render plan excluding clip gain and track fader/pan/mute/solo.
 * Changes to fader, pan, mute, solo, or clip gain keep the same key so playback never reschedules.
 */
export function computeRenderPlanStructureKey(
	segments: readonly AudioRenderSegment[],
): string {
	return segments
		.map(
			(s) =>
				`${s.clipId}:${s.sourceId}:${s.streamId}:${s.trackId}:${s.startUs}:${s.sourceInUs}:${s.durationUs}:${s.fadeInUs}:${s.fadeOutUs}:${s.fadeInCurve}:${s.fadeOutCurve}`,
		)
		.join("|");
}

/**
 * Applies sample-accurate fade-in and fade-out curves (excluding clip gain, which runs on
 * the live per-clip GainNode) onto a stereo PCM slice for `[sliceStartUs, sliceEndUs)`.
 */
export function applySegmentFadeEnvelopeToStereoPcm(
	segment: AudioRenderSegment,
	sliceStartUs: number,
	left: Float32Array,
	right: Float32Array,
	sampleRate: number,
): void {
	const frameCount = Math.min(left.length, right.length);
	if (frameCount <= 0 || (segment.fadeInUs <= 0 && segment.fadeOutUs <= 0)) {
		return;
	}
	const segmentStartUs = segment.startUs;
	const segmentEndUs = segment.startUs + segment.durationUs;
	const fadeInEndUs = segmentStartUs + segment.fadeInUs;
	const fadeOutStartUs = segmentEndUs - segment.fadeOutUs;
	const usPerFrame = MICROSECONDS_PER_SECOND / sampleRate;

	for (let i = 0; i < frameCount; i += 1) {
		const timelineUs = sliceStartUs + i * usPerFrame;
		let env = 1;
		if (segment.fadeInUs > 0 && timelineUs < fadeInEndUs) {
			env *= evaluateFadeGain(
				(timelineUs - segmentStartUs) / segment.fadeInUs,
				segment.fadeInCurve,
			);
		}
		if (segment.fadeOutUs > 0 && timelineUs > fadeOutStartUs) {
			env *= evaluateFadeGain(
				(segmentEndUs - timelineUs) / segment.fadeOutUs,
				segment.fadeOutCurve,
			);
		}
		if (env !== 1) {
			left[i] = (left[i] ?? 0) * env;
			right[i] = (right[i] ?? 0) * env;
		}
	}
}

function applyScrubGrainWindow(
	left: Float32Array,
	right: Float32Array,
	sampleRate: number,
): void {
	const frames = Math.min(left.length, right.length);
	if (frames <= 2) return;
	const fadeFrames = Math.min(
		Math.floor(frames / 2),
		Math.max(1, Math.round(SCRUB_EDGE_FADE_SEC * sampleRate)),
	);
	for (let i = 0; i < fadeFrames; i += 1) {
		const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeFrames));
		left[i] = (left[i] ?? 0) * gain;
		right[i] = (right[i] ?? 0) * gain;
		const tail = frames - 1 - i;
		left[tail] = (left[tail] ?? 0) * gain;
		right[tail] = (right[tail] ?? 0) * gain;
	}
}

function createStereoAnalyser(
	ctx: AudioContext,
	source: AudioNode,
): StereoAnalyserPair {
	const splitter = ctx.createChannelSplitter(2);
	const left = ctx.createAnalyser();
	const right = ctx.createAnalyser();
	left.fftSize = METER_FFT_SIZE;
	right.fftSize = METER_FFT_SIZE;
	source.connect(splitter);
	splitter.connect(left, 0);
	splitter.connect(right, 1);
	return { splitter, left, right };
}

function measureAnalyserPeakDb(
	analyser: AnalyserNode,
	scratch: Float32Array<ArrayBuffer>,
): number {
	analyser.getFloatTimeDomainData(scratch);
	let peak = 0;
	for (let i = 0; i < scratch.length; i += 1) {
		const v = Math.abs(scratch[i] ?? 0);
		if (v > peak) peak = v;
	}
	return peak > 1e-6 ? 20 * Math.log10(peak) : Number.NEGATIVE_INFINITY;
}

/**
 * Bounded 2-second lookahead multitrack audio player using Mediabunny `AudioSampleSink`
 * windows and persistent Web Audio track/clip chains.
 */
export class AudioMixPlayer {
	private ctx: AudioContext | null = null;
	private masterBus: GainNode | null = null;
	private masterMeter: StereoAnalyserPair | null = null;
	private monitorGain: GainNode | null = null;
	private monitorTransition: ReturnType<
		typeof createPreviewGainTransition
	> | null = null;
	private readonly trackChains = new Map<string, TrackGraphChain>();
	private readonly clipGains = new Map<string, ClipGainEntry>();
	private readonly activeSources = new Set<ActiveSourceNode>();
	private readonly activeScrubSources = new Set<ActiveSourceNode>();
	private readonly meterScratch = new Float32Array(METER_FFT_SIZE);

	private playing = false;
	private clockRunning = false;
	private anchorContextTime = 0;
	private anchorTimelineUs = 0;
	private scheduledThroughUs = 0;
	private generation = 0;
	private refillTimer: ReturnType<typeof setInterval> | null = null;
	private refillInFlight = false;
	private abortController: AbortController | null = null;

	private scrubGeneration = 0;
	private lastScrubEmitMs = 0;
	private scrubAbortController: AbortController | null = null;
	private scrubActiveUntilMs = 0;

	private currentSession: AudioSession | null = null;
	private currentSegments: AudioRenderSegment[] = [];
	private currentStructureKey = "";
	private monitorLevel = 1;
	private monitorMuted = false;
	private loopRange: AudioLoopRange | null = null;
	private disposed = false;

	constructor(
		private readonly pool: AudioMediaSourcePool,
		private readonly createContext: () => AudioContext = () =>
			new AudioContext({ latencyHint: "interactive" }),
	) {}

	private ensureGraph(): AudioContext {
		if (this.ctx) return this.ctx;
		const ctx = this.createContext();
		const masterBus = ctx.createGain();
		masterBus.gain.value = 1;
		const monitorGain = ctx.createGain();
		const monitorTransition = createPreviewGainTransition(
			monitorGain.gain,
			this.monitorMuted ? 0 : this.monitorLevel,
		);
		masterBus.connect(monitorGain);
		monitorGain.connect(ctx.destination);
		const masterMeter = createStereoAnalyser(ctx, masterBus);

		this.ctx = ctx;
		this.masterBus = masterBus;
		this.monitorGain = monitorGain;
		this.monitorTransition = monitorTransition;
		this.masterMeter = masterMeter;
		return ctx;
	}

	private ensureTrackChain(
		trackId: string,
		initialLinearGain = 1,
	): TrackGraphChain {
		const ctx = this.ensureGraph();
		const existing = this.trackChains.get(trackId);
		if (existing) return existing;

		const fader = ctx.createGain();
		const faderTransition = createPreviewGainTransition(
			fader.gain,
			initialLinearGain,
		);
		const panner = ctx.createStereoPanner();
		panner.pan.value = 0;
		fader.connect(panner);
		if (this.masterBus) {
			panner.connect(this.masterBus);
		}
		const meter = createStereoAnalyser(ctx, panner);

		const chain: TrackGraphChain = {
			fader,
			faderTransition,
			panner,
			meter,
			lastPan: 0,
		};
		this.trackChains.set(trackId, chain);
		return chain;
	}

	private ensureClipGainNode(
		clipId: string,
		trackId: string,
		initialLinearGain: number,
	): ClipGainEntry {
		const ctx = this.ensureGraph();
		const trackChain = this.ensureTrackChain(trackId);
		const existing = this.clipGains.get(clipId);
		if (existing) {
			if (existing.trackId !== trackId) {
				existing.node.disconnect();
				existing.node.connect(trackChain.fader);
				existing.trackId = trackId;
			}
			return existing;
		}

		const node = ctx.createGain();
		const transition = createPreviewGainTransition(
			node.gain,
			initialLinearGain,
		);
		node.connect(trackChain.fader);
		const entry: ClipGainEntry = { trackId, node, transition };
		this.clipGains.set(clipId, entry);
		return entry;
	}

	isPlaying(): boolean {
		return this.playing;
	}

	isScrubbing(): boolean {
		return (
			this.activeScrubSources.size > 0 ||
			performance.now() < this.scrubActiveUntilMs
		);
	}

	/**
	 * Re-enables a player instance after a React StrictMode effect cleanup cycle
	 * so subsequent `play()` calls lazily recreate the Web Audio graph.
	 */
	reactivate(): void {
		this.disposed = false;
	}

	getPositionUs(): number {
		if (!this.playing || !this.ctx || !this.clockRunning) {
			return this.anchorTimelineUs;
		}
		const elapsedSec = Math.max(
			0,
			this.ctx.currentTime - this.anchorContextTime,
		);
		return Math.round(
			this.anchorTimelineUs + elapsedSec * MICROSECONDS_PER_SECOND,
		);
	}

	setLoopRange(range: AudioLoopRange | null): void {
		if (range && range.endUs > range.startUs) {
			this.loopRange = {
				startUs: Math.max(0, Math.round(range.startUs)),
				endUs: Math.round(range.endUs),
			};
		} else {
			this.loopRange = null;
		}
	}

	setMonitorVolume(level: number, muted: boolean): void {
		this.monitorLevel = Math.max(0, Math.min(1, level));
		this.monitorMuted = muted;
		if (this.ctx && this.monitorTransition) {
			this.monitorTransition.setTarget(
				this.monitorMuted ? 0 : this.monitorLevel,
				this.ctx.currentTime,
				this.playing ? "ramp" : "immediate",
			);
		}
	}

	/**
	 * Applies track level (-60..+10 dB), stereo pan (-1..+1), mute, solo, AND clip gain
	 * (-36..+12 dB) immediately with smooth 8 ms linear ramps and ZERO rescheduling.
	 * Only reschedules if clip timing/fades/crossfades structurally changed during playback.
	 */
	syncSession(session: AudioSession): void {
		this.currentSession = session;
		const nextSegments = resolveAudioRenderPlan(session);
		const nextKey = computeRenderPlanStructureKey(nextSegments);
		const structureChanged = nextKey !== this.currentStructureKey;
		this.currentSegments = nextSegments;
		this.currentStructureKey = nextKey;

		if (this.ctx) {
			this.applyLiveMixParameters(session);
		}

		if (this.playing && structureChanged) {
			const posUs = this.getPositionUs();
			void this.play(session, posUs);
		}
	}

	private applyLiveMixParameters(session: AudioSession): void {
		if (!this.ctx) return;
		const now = this.ctx.currentTime;
		const mode =
			this.playing && this.clockRunning && this.ctx.state === "running"
				? "ramp"
				: "immediate";
		const trackMixes = audibleAudioTracks(session);
		const activeTrackIds = new Set<string>();

		for (const trackMix of trackMixes) {
			activeTrackIds.add(trackMix.trackId);
			const chain = this.ensureTrackChain(
				trackMix.trackId,
				trackMix.gainLinear,
			);
			chain.faderTransition.setTarget(trackMix.gainLinear, now, mode);

			if (Math.abs(chain.lastPan - trackMix.pan) > 1e-4) {
				chain.lastPan = trackMix.pan;
				if (mode === "immediate") {
					chain.panner.pan.cancelScheduledValues(now);
					chain.panner.pan.setValueAtTime(trackMix.pan, now);
					chain.panner.pan.value = trackMix.pan;
				} else {
					if (typeof chain.panner.pan.cancelAndHoldAtTime === "function") {
						chain.panner.pan.cancelAndHoldAtTime(now);
					} else {
						chain.panner.pan.cancelScheduledValues(now);
					}
					chain.panner.pan.setValueAtTime(chain.panner.pan.value, now);
					chain.panner.pan.linearRampToValueAtTime(
						trackMix.pan,
						now + PREVIEW_GAIN_TRANSITION_SECONDS,
					);
				}
			}
		}

		// Clean up deleted tracks
		for (const [trackId, chain] of this.trackChains) {
			if (!activeTrackIds.has(trackId)) {
				chain.faderTransition.dispose(now);
				chain.fader.disconnect();
				chain.panner.disconnect();
				chain.meter.splitter.disconnect();
				this.trackChains.delete(trackId);
			}
		}

		// Apply live per-clip gain ramps without rescheduling buffers
		const activeClipIds = new Set<string>();
		for (const clip of session.clips) {
			activeClipIds.add(clip.id);
			const linear = dbToLinear(clip.gainDb);
			const entry = this.ensureClipGainNode(clip.id, clip.trackId, linear);
			entry.transition.setTarget(linear, now, mode);
		}

		for (const [clipId, entry] of this.clipGains) {
			if (!activeClipIds.has(clipId)) {
				entry.transition.dispose(now);
				entry.node.disconnect();
				this.clipGains.delete(clipId);
			}
		}
	}

	async play(session: AudioSession, fromUs: number): Promise<void> {
		if (this.disposed) return;
		this.stopScrub();
		this.haltScheduledNodes();

		const startUs = Math.max(0, Math.round(fromUs));
		const generation = ++this.generation;
		this.abortController = new AbortController();
		this.anchorTimelineUs = startUs;
		this.scheduledThroughUs = startUs;
		this.clockRunning = false;
		// Mark playing synchronously so UI transport & rAF loops see active playback
		// immediately while AudioContext.resume() and initial lookahead priming resolve.
		this.playing = true;

		const ctx = this.ensureGraph();
		this.currentSession = session;
		this.currentSegments = resolveAudioRenderPlan(session);
		this.currentStructureKey = computeRenderPlanStructureKey(
			this.currentSegments,
		);
		this.applyLiveMixParameters(session);

		if (ctx.state === "suspended") {
			await ctx.resume().catch(() => undefined);
			if (this.generation !== generation || !this.playing || this.disposed) {
				return;
			}
			if (this.currentSession) {
				this.applyLiveMixParameters(this.currentSession);
			}
		}

		// Prime the initial 2-second lookahead window immediately
		await this.refillLookahead(generation);
		if (this.generation !== generation || !this.playing || this.disposed) {
			return;
		}

		// If playback starts in a silent gap with no overlapping segments in the first window,
		// start the timeline clock immediately so the playhead advances through the gap.
		if (!this.clockRunning) {
			this.anchorContextTime = ctx.currentTime;
			this.clockRunning = true;
		}

		this.refillTimer = setInterval(() => {
			if (this.generation !== generation || !this.playing) return;
			const posUs = this.getPositionUs();
			const totalUs = this.currentSession
				? sessionDurationUs(this.currentSession)
				: 0;

			// Handle loop range wrap
			if (this.loopRange && posUs >= this.loopRange.endUs) {
				if (this.currentSession) {
					void this.play(this.currentSession, this.loopRange.startUs);
				}
				return;
			}

			// Stop cleanly at timeline end when not looping
			if (totalUs > 0 && posUs >= totalUs) {
				this.stopAt(totalUs);
				return;
			}

			void this.refillLookahead(generation);
		}, REFILL_INTERVAL_MS);
	}

	pause(): number {
		const posUs = this.getPositionUs();
		this.haltScheduledNodes();
		this.anchorTimelineUs = posUs;
		return posUs;
	}

	stopAt(us: number): void {
		this.haltScheduledNodes();
		this.anchorTimelineUs = Math.max(0, Math.round(us));
	}

	seek(us: number): void {
		const clamped = Math.max(0, Math.round(us));
		if (this.playing && this.currentSession) {
			void this.play(this.currentSession, clamped);
		} else {
			this.anchorTimelineUs = clamped;
		}
	}

	/**
	 * Plays a short Hann-windowed scrub audition grain (~75 ms) at `timelineUs` while paused,
	 * throttled to ~50 ms intervals and routed through the live track/clip/master mix graph.
	 */
	scrubAt(session: AudioSession, timelineUs: number): void {
		if (this.disposed || this.playing) return;
		const nowMs = performance.now();
		if (nowMs - this.lastScrubEmitMs < SCRUB_MIN_INTERVAL_MS) {
			return;
		}
		this.lastScrubEmitMs = nowMs;

		const startUs = Math.max(0, Math.round(timelineUs));
		const endUs = startUs + SCRUB_GRAIN_US;
		const segments = resolveAudioRenderPlan(session);
		const audibleTrackIds = new Set(
			audibleAudioTracks(session)
				.filter((track) => track.audible)
				.map((track) => track.trackId),
		);
		const overlapping = segments.filter((seg) => {
			const segEnd = seg.startUs + seg.durationUs;
			return (
				seg.durationUs > 0 &&
				audibleTrackIds.has(seg.trackId) &&
				seg.startUs < endUs &&
				segEnd > startUs
			);
		});
		if (overlapping.length === 0) return;

		this.scrubGeneration += 1;
		const gen = this.scrubGeneration;
		this.scrubAbortController?.abort();
		const controller = new AbortController();
		this.scrubAbortController = controller;
		this.scrubActiveUntilMs = nowMs + 140;

		void this.playScrubGrain(
			session,
			overlapping,
			startUs,
			endUs,
			gen,
			controller.signal,
		).catch(() => undefined);
	}

	private async playScrubGrain(
		session: AudioSession,
		overlapping: readonly AudioRenderSegment[],
		windowStartUs: number,
		windowEndUs: number,
		gen: number,
		signal: AbortSignal,
	): Promise<void> {
		const ctx = this.ensureGraph();
		this.currentSession = session;
		this.applyLiveMixParameters(session);

		if (ctx.state === "suspended") {
			await ctx.resume().catch(() => undefined);
			if (
				this.scrubGeneration !== gen ||
				this.playing ||
				this.disposed ||
				signal.aborted
			) {
				return;
			}
			this.applyLiveMixParameters(session);
		}

		const decoded = await Promise.all(
			overlapping.map(async (segment) => {
				const segEndUs = segment.startUs + segment.durationUs;
				const sliceStartUs = Math.max(windowStartUs, segment.startUs);
				const sliceEndUs = Math.min(windowEndUs, segEndUs);
				if (sliceEndUs <= sliceStartUs) return null;

				const sourceStartUs =
					segment.sourceInUs + (sliceStartUs - segment.startUs);
				const sourceEndUs = sourceStartUs + (sliceEndUs - sliceStartUs);
				const pcm = await this.pool.readPcmWindow({
					sourceId: segment.sourceId,
					streamId: segment.streamId,
					startUs: sourceStartUs,
					endUs: sourceEndUs,
					signal,
				});
				if (pcm.frameCount <= 0) return null;

				applySegmentFadeEnvelopeToStereoPcm(
					segment,
					sliceStartUs,
					pcm.left,
					pcm.right,
					pcm.sampleRate,
				);
				applyScrubGrainWindow(pcm.left, pcm.right, pcm.sampleRate);
				return { segment, pcm };
			}),
		);

		if (
			this.scrubGeneration !== gen ||
			this.playing ||
			this.disposed ||
			signal.aborted
		) {
			return;
		}

		this.haltScrubNodes();
		const nowSec = ctx.currentTime;
		this.scrubActiveUntilMs = performance.now() + 140;

		for (const item of decoded) {
			if (!item) continue;
			const { segment, pcm } = item;
			const audioBuffer = ctx.createBuffer(2, pcm.frameCount, pcm.sampleRate);
			audioBuffer.getChannelData(0).set(pcm.left);
			audioBuffer.getChannelData(1).set(pcm.right);

			const sourceNode = ctx.createBufferSource();
			sourceNode.buffer = audioBuffer;
			const clipGain = this.ensureClipGainNode(
				segment.clipId,
				segment.trackId,
				segment.gainLinear,
			);
			sourceNode.connect(clipGain.node);

			const tracked: ActiveSourceNode = { node: sourceNode, ended: false };
			this.activeScrubSources.add(tracked);
			sourceNode.onended = () => {
				tracked.ended = true;
				this.activeScrubSources.delete(tracked);
				sourceNode.disconnect();
			};
			sourceNode.start(nowSec);
		}
	}

	stopScrub(): void {
		this.scrubGeneration += 1;
		this.scrubAbortController?.abort();
		this.scrubAbortController = null;
		this.scrubActiveUntilMs = 0;
		this.haltScrubNodes();
	}

	private haltScrubNodes(): void {
		for (const tracked of this.activeScrubSources) {
			if (!tracked.ended) {
				try {
					tracked.node.stop();
				} catch {
					// Already stopped
				}
			}
			try {
				tracked.node.disconnect();
			} catch {
				// Ignore
			}
		}
		this.activeScrubSources.clear();
	}

	readMeters(): AudioMeterSnapshot {
		const tracks = new Map<string, StereoPeakPair>();
		if (!this.ctx || (!this.playing && !this.isScrubbing())) {
			return {
				master: [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
				tracks,
			};
		}

		const master: StereoPeakPair = this.masterMeter
			? [
					measureAnalyserPeakDb(this.masterMeter.left, this.meterScratch),
					measureAnalyserPeakDb(this.masterMeter.right, this.meterScratch),
				]
			: [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

		for (const [trackId, chain] of this.trackChains) {
			tracks.set(trackId, [
				measureAnalyserPeakDb(chain.meter.left, this.meterScratch),
				measureAnalyserPeakDb(chain.meter.right, this.meterScratch),
			]);
		}

		return { master, tracks };
	}

	private async refillLookahead(generation: number): Promise<void> {
		if (
			this.refillInFlight ||
			this.generation !== generation ||
			!this.playing
		) {
			return;
		}
		const ctx = this.ctx;
		const session = this.currentSession;
		if (!ctx || !session) return;

		const totalUs = sessionDurationUs(session);
		const boundEndUs = this.loopRange
			? Math.min(totalUs, this.loopRange.endUs)
			: totalUs;
		if (boundEndUs <= 0) return;

		const currentUs = this.getPositionUs();
		const targetHorizonUs = Math.min(
			boundEndUs,
			currentUs + PLAYBACK_LOOKAHEAD_US,
		);

		if (this.scheduledThroughUs >= targetHorizonUs) {
			return;
		}

		this.refillInFlight = true;
		const signal = this.abortController?.signal;
		try {
			while (
				this.generation === generation &&
				this.playing &&
				this.scheduledThroughUs < targetHorizonUs
			) {
				const windowStartUs = this.scheduledThroughUs;
				const windowEndUs = Math.min(
					targetHorizonUs,
					windowStartUs + PLAYBACK_CHUNK_US,
				);
				if (windowEndUs <= windowStartUs) break;

				await this.scheduleWindow(
					ctx,
					windowStartUs,
					windowEndUs,
					generation,
					signal,
				);
				if (this.generation !== generation || !this.playing) return;
				this.scheduledThroughUs = windowEndUs;
			}
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") {
				return;
			}
		} finally {
			this.refillInFlight = false;
		}
	}

	private async scheduleWindow(
		ctx: AudioContext,
		windowStartUs: number,
		windowEndUs: number,
		generation: number,
		signal?: AbortSignal,
	): Promise<void> {
		const overlapping = this.currentSegments.filter((seg) => {
			const segEnd = seg.startUs + seg.durationUs;
			return (
				seg.durationUs > 0 &&
				seg.startUs < windowEndUs &&
				segEnd > windowStartUs
			);
		});

		if (overlapping.length === 0) return;

		const decodedSlices = await Promise.all(
			overlapping.map(async (segment) => {
				const segEndUs = segment.startUs + segment.durationUs;
				const sliceStartUs = Math.max(windowStartUs, segment.startUs);
				const sliceEndUs = Math.min(windowEndUs, segEndUs);
				if (sliceEndUs <= sliceStartUs) return null;

				const sourceStartUs =
					segment.sourceInUs + (sliceStartUs - segment.startUs);
				const sourceEndUs = sourceStartUs + (sliceEndUs - sliceStartUs);

				const pcm = await this.pool.readPcmWindow({
					sourceId: segment.sourceId,
					streamId: segment.streamId,
					startUs: sourceStartUs,
					endUs: sourceEndUs,
					signal,
				});
				if (pcm.frameCount <= 0) return null;

				applySegmentFadeEnvelopeToStereoPcm(
					segment,
					sliceStartUs,
					pcm.left,
					pcm.right,
					pcm.sampleRate,
				);

				return { segment, sliceStartUs, pcm };
			}),
		);

		if (this.generation !== generation || !this.playing || signal?.aborted) {
			return;
		}

		// Anchor the playback clock once the first window finishes decoding so initial
		// decode latency never clips the attack of the starting audio.
		if (!this.clockRunning) {
			this.anchorContextTime = ctx.currentTime + START_LEAD_SECONDS;
			this.clockRunning = true;
		}

		for (const item of decodedSlices) {
			if (!item) continue;
			const { segment, sliceStartUs, pcm } = item;
			const audioBuffer = ctx.createBuffer(2, pcm.frameCount, pcm.sampleRate);
			audioBuffer.getChannelData(0).set(pcm.left);
			audioBuffer.getChannelData(1).set(pcm.right);

			const sourceNode = ctx.createBufferSource();
			sourceNode.buffer = audioBuffer;

			const clipGain = this.ensureClipGainNode(
				segment.clipId,
				segment.trackId,
				segment.gainLinear,
			);
			sourceNode.connect(clipGain.node);

			const whenSec =
				this.anchorContextTime +
				(sliceStartUs - this.anchorTimelineUs) / MICROSECONDS_PER_SECOND;
			const nowSec = ctx.currentTime;

			const tracked: ActiveSourceNode = { node: sourceNode, ended: false };
			this.activeSources.add(tracked);
			sourceNode.onended = () => {
				tracked.ended = true;
				this.activeSources.delete(tracked);
				sourceNode.disconnect();
			};

			if (whenSec >= nowSec) {
				sourceNode.start(whenSec);
			} else {
				const lateSec = nowSec - whenSec;
				if (lateSec < audioBuffer.duration - 0.005) {
					sourceNode.start(nowSec, lateSec);
				} else {
					tracked.ended = true;
					this.activeSources.delete(tracked);
					sourceNode.disconnect();
				}
			}
		}
	}

	private haltScheduledNodes(): void {
		this.generation += 1;
		this.playing = false;
		this.clockRunning = false;
		if (this.refillTimer !== null) {
			clearInterval(this.refillTimer);
			this.refillTimer = null;
		}
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}
		for (const tracked of this.activeSources) {
			if (!tracked.ended) {
				try {
					tracked.node.stop();
				} catch {
					// Already stopped or not yet started
				}
			}
			try {
				tracked.node.disconnect();
			} catch {
				// Ignore
			}
		}
		this.activeSources.clear();
	}

	dispose(): void {
		this.disposed = true;
		this.stopScrub();
		this.haltScheduledNodes();
		const now = this.ctx?.currentTime ?? 0;
		for (const entry of this.clipGains.values()) {
			entry.transition.dispose(now);
			entry.node.disconnect();
		}
		this.clipGains.clear();
		for (const chain of this.trackChains.values()) {
			chain.faderTransition.dispose(now);
			chain.fader.disconnect();
			chain.panner.disconnect();
			chain.meter.splitter.disconnect();
		}
		this.trackChains.clear();
		this.monitorTransition?.dispose(now);
		this.masterBus?.disconnect();
		this.masterMeter?.splitter.disconnect();
		this.monitorGain?.disconnect();
		if (this.ctx) {
			void this.ctx.close().catch(() => undefined);
			this.ctx = null;
		}
	}
}
