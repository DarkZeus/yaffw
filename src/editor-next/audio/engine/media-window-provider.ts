import {
	ALL_FORMATS,
	type AudioSample,
	AudioSampleSink,
	BlobSource,
	type EncodedPacket,
	EncodedPacketSink,
	Input,
	type InputAudioTrack,
} from "mediabunny";
import { errorMessage } from "@/lib/error-message";
import {
	type AudioPacketRange,
	AudioPacketTimeline,
	DecodedAudioTimestampProjector,
	audioPacketDurationsMaySpanGaps,
} from "../../media-work/adapters/audio-packet-timeline";
import { PREVIEW_AUDIO_MAX_CHUNK_SECONDS } from "./preview-audio-window-policy";

export type MediaWindowChunk = {
	audioBuffer: AudioBuffer;
	endSeconds: number;
	startSeconds: number;
};

export type MediaWindowPlayableTrackState = {
	chunks: readonly MediaWindowChunk[];
	endSeconds: number;
	kind: "playable";
	startSeconds: number;
	trackId: string;
};

export type MediaWindowSilentTrackState = {
	endSeconds: number;
	kind: "silence";
	startSeconds: number;
	trackId: string;
};

export type MediaWindowFailedTrackState = {
	endSeconds: number;
	kind: "failure";
	reason: string;
	startSeconds: number;
	trackId: string;
};

export type MediaWindowTrackState =
	| MediaWindowPlayableTrackState
	| MediaWindowSilentTrackState
	| MediaWindowFailedTrackState;

export type MediaWindowTrackMetadata = {
	numberOfChannels: number;
};

export type OpenMediaWindowGenerationOptions = {
	retryTrackIds?: ReadonlySet<string> | readonly string[];
	signal: AbortSignal;
	startSeconds: number;
	trackIds?: ReadonlySet<string> | readonly string[];
};

export type MediaWindowGeneration = {
	cancel: () => Promise<void>;
	readonly id: number;
	pullThrough: (
		endSeconds: number,
	) => Promise<readonly MediaWindowTrackState[]>;
	readonly trackIds: readonly string[];
};

export type MediaWindowProvider = {
	getTrackMetadata: (trackId: string) => MediaWindowTrackMetadata;
	dispose: () => Promise<void>;
	readonly durationSeconds: number;
	openGeneration: (
		options: OpenMediaWindowGenerationOptions,
	) => MediaWindowGeneration;
	readonly trackIds: readonly string[];
};

export type CreateMediaWindowProviderOptions = {
	batchDurationSeconds?: number;
	durationSeconds?: number;
	signal?: AbortSignal;
	tracks?: readonly { id: string; channels?: number; sampleRate?: number }[];
	source: Blob;
};

type TrackDescriptor = {
	failureReason: string | null;
	format: {
		numberOfChannels: number;
		sampleRate: number;
	};
	packetDurationsMaySpanGaps: boolean;
	preRollSeconds: number;
	timeResolution?: number;
	track: InputAudioTrack | null;
	trackIndex: number;
	trackEndSeconds: number;
	trackId: string;
};

type PcmSegment = {
	channels: Float32Array[];
	endSeconds: number;
	sampleRate: number;
	startSeconds: number;
};

export async function createMediaWindowProvider({
	batchDurationSeconds = PREVIEW_AUDIO_MAX_CHUNK_SECONDS,
	durationSeconds,
	signal,
	source,
	tracks: assetTracks,
}: CreateMediaWindowProviderOptions): Promise<MediaWindowProvider> {
	validateBatchDuration(batchDurationSeconds);
	if (signal?.aborted) throw createAbortError();
	let descriptors: TrackDescriptor[] = [];
	let sourceFailureReason: string | null = null;
	// A source error with no pending read fails every track; retrying a track
	// re-describes it once the source is readable again.
	const failTracksOnSourceError = (error: unknown) => {
		if (inputDisposed) return;
		sourceFailureReason = errorMessage(error);
		for (const descriptor of descriptors)
			descriptor.failureReason = sourceFailureReason;
	};
	const input = new Input({
		formats: ALL_FORMATS,
		source: new BlobSource(source, {
			handleUnhandledError: failTracksOnSourceError,
		}),
	});
	let inputDisposed = false;
	const disposeInput = () => {
		if (inputDisposed) return;
		inputDisposed = true;
		input.dispose();
	};
	signal?.addEventListener("abort", disposeInput, { once: true });
	try {
		const tracks = await input.getAudioTracks();
		const identities =
			assetTracks ?? tracks.map((track) => ({ id: String(track.id) }));
		descriptors = await Promise.all(
			identities.map((identity, index) =>
				describeTrack(
					tracks[index] ?? null,
					identity.id,
					index,
					assetTracks?.[index] ?? {},
				),
			),
		);
		if (sourceFailureReason)
			for (const descriptor of descriptors)
				descriptor.failureReason = sourceFailureReason;
		if (signal?.aborted) throw createAbortError();
		return new MediabunnyMediaWindowProvider(
			input,
			descriptors,
			batchDurationSeconds,
			durationSeconds,
			disposeInput,
		);
	} catch (error) {
		disposeInput();
		throw error;
	} finally {
		signal?.removeEventListener("abort", disposeInput);
	}
}

class MediabunnyMediaWindowProvider implements MediaWindowProvider {
	readonly durationSeconds: number;
	readonly trackIds: readonly string[];

	private readonly activeGenerations =
		new Set<MediabunnyMediaWindowGeneration>();
	private disposed = false;
	private disposal: Promise<void> | null = null;
	private generationSequence = 0;

	constructor(
		private readonly input: Input,
		private readonly descriptors: readonly TrackDescriptor[],
		private readonly batchDurationSeconds: number,
		durationSeconds: number | undefined,
		private readonly disposeInput: () => void,
	) {
		this.trackIds = descriptors.map((descriptor) => descriptor.trackId);
		this.durationSeconds =
			durationSeconds ??
			descriptors.reduce(
				(maximum, descriptor) => Math.max(maximum, descriptor.trackEndSeconds),
				0,
			);
	}

	getTrackMetadata(trackId: string): MediaWindowTrackMetadata {
		const descriptor = this.descriptors.find(
			(track) => track.trackId === trackId,
		);
		if (!descriptor) throw new Error(`Unknown audio track: ${trackId}.`);
		return { numberOfChannels: descriptor.format.numberOfChannels };
	}

	openGeneration({
		retryTrackIds,
		signal,
		startSeconds,
		trackIds,
	}: OpenMediaWindowGenerationOptions): MediaWindowGeneration {
		if (this.disposed) {
			throw new Error("Cannot open a generation on a disposed media provider.");
		}
		validateTimestamp(startSeconds, "startSeconds");

		const selectedTrackIds = normalizeTrackIds(trackIds, this.trackIds);
		const selectedTrackIdSet = new Set(selectedTrackIds);
		const selectedDescriptors = this.descriptors.filter((descriptor) =>
			selectedTrackIdSet.has(descriptor.trackId),
		);
		// Retire old cursors synchronously. Returning a sink iterator may wait for
		// its pending read, so cleanup must not gate the new window.
		void settleCleanup(
			[...this.activeGenerations].map((generation) =>
				generation.cancelTracks(selectedTrackIdSet),
			),
		).catch(reportGenerationCleanupFailure);
		const prepareTracks = Promise.resolve().then(async () => {
			if (this.disposed || signal.aborted) return;
			const retries = new Set(retryTrackIds);
			await Promise.all(
				selectedDescriptors
					.filter(
						(descriptor) =>
							retries.has(descriptor.trackId) && descriptor.failureReason,
					)
					.map(async (descriptor) => {
						const ownsTrack = () =>
							!this.disposed &&
							!signal.aborted &&
							generation.ownsTrack(descriptor.trackId);
						if (!ownsTrack()) return;
						try {
							const track =
								descriptor.track ??
								(await this.input.getAudioTracks())[descriptor.trackIndex] ??
								null;
							const updated = await describeTrack(
								track,
								descriptor.trackId,
								descriptor.trackIndex,
								{
									channels: descriptor.format.numberOfChannels,
									sampleRate: descriptor.format.sampleRate,
								},
							);
							if (ownsTrack()) Object.assign(descriptor, updated);
						} catch (error) {
							if (ownsTrack()) descriptor.failureReason = errorMessage(error);
						}
					}),
			);
		});
		const generation = new MediabunnyMediaWindowGeneration({
			batchDurationSeconds: this.batchDurationSeconds,
			descriptors: selectedDescriptors,
			id: ++this.generationSequence,
			onCancel: () => {
				this.activeGenerations.delete(generation);
			},
			prepareTracks,
			signal,
			startSeconds,
		});

		this.activeGenerations.add(generation);
		return generation;
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		this.disposal = settleCleanup(
			[...this.activeGenerations].map((generation) => generation.cancel()),
		).finally(() => {
			this.activeGenerations.clear();
			this.disposeInput();
		});
		return this.disposal;
	}
}

class MediabunnyMediaWindowGeneration implements MediaWindowGeneration {
	private readonly cursors = new Map<string, TrackWindowCursor>();
	private readonly pendingCancellations = new Set<Promise<void>>();
	private readonly onAbort: () => void;
	private cancelPromise: Promise<void> | null = null;
	private cancelled = false;
	private coveredThroughSeconds: number;
	private pullQueue: Promise<void>;

	constructor(
		private readonly options: {
			batchDurationSeconds: number;
			descriptors: readonly TrackDescriptor[];
			id: number;
			onCancel: () => void;
			prepareTracks: Promise<void>;
			signal: AbortSignal;
			startSeconds: number;
		},
	) {
		this.coveredThroughSeconds = options.startSeconds;
		this.pullQueue = options.prepareTracks;
		for (const descriptor of options.descriptors) {
			this.cursors.set(
				descriptor.trackId,
				new TrackWindowCursor(
					descriptor,
					options.startSeconds,
					options.batchDurationSeconds,
				),
			);
		}
		this.onAbort = () => {
			void this.cancel().catch(reportGenerationCleanupFailure);
		};
		options.signal.addEventListener("abort", this.onAbort, { once: true });

		if (options.signal.aborted) {
			void this.cancel().catch(reportGenerationCleanupFailure);
		}
	}

	get id() {
		return this.options.id;
	}

	get trackIds() {
		return [...this.cursors.keys()];
	}

	ownsTrack(trackId: string) {
		return !this.cancelled && this.cursors.has(trackId);
	}

	pullThrough(endSeconds: number): Promise<readonly MediaWindowTrackState[]> {
		const queuedPull = this.pullQueue.then(async () => {
			this.throwIfCancelled();
			validateTimestamp(endSeconds, "endSeconds");
			if (endSeconds <= this.coveredThroughSeconds) {
				throw new RangeError(
					`Window end ${endSeconds} must be after ${this.coveredThroughSeconds}.`,
				);
			}

			const startSeconds = this.coveredThroughSeconds;
			const trackResults = await Promise.all(
				[...this.cursors.values()].map((cursor) =>
					cursor.pull({
						endSeconds,
						isGenerationCancelled: () => this.isCancelled(),
						startSeconds,
					}),
				),
			);
			this.throwIfCancelled();
			const tracks = trackResults.filter(isMediaWindowTrackState);
			this.coveredThroughSeconds = endSeconds;

			return tracks;
		});

		this.pullQueue = queuedPull.then(
			() => undefined,
			() => undefined,
		);
		return queuedPull;
	}

	cancel(): Promise<void> {
		if (this.cancelPromise) {
			return this.cancelPromise;
		}

		this.cancelled = true;
		this.options.signal.removeEventListener("abort", this.onAbort);
		this.cancelPromise = settleCleanup([
			...this.pendingCancellations,
			...[...this.cursors.values()].map((cursor) => cursor.cancel()),
			this.pullQueue,
		]).finally(() => this.options.onCancel());
		this.cursors.clear();

		return this.cancelPromise;
	}

	async cancelTracks(trackIds: ReadonlySet<string>) {
		if (this.cancelled) {
			await this.cancelPromise;
			return;
		}

		const cancellations: Promise<void>[] = [];
		for (const trackId of trackIds) {
			const cursor = this.cursors.get(trackId);
			if (!cursor) {
				continue;
			}

			this.cursors.delete(trackId);
			const cancellation = cursor.cancel();
			this.pendingCancellations.add(cancellation);
			void cancellation.then(
				() => this.pendingCancellations.delete(cancellation),
				() => this.pendingCancellations.delete(cancellation),
			);
			cancellations.push(cancellation);
		}

		if (this.cursors.size === 0) {
			cancellations.push(this.cancel());
		}

		await settleCleanup(cancellations);
	}

	private isCancelled() {
		return this.cancelled || this.options.signal.aborted;
	}

	private throwIfCancelled() {
		if (this.isCancelled()) {
			throw createAbortError();
		}
	}
}

class TrackWindowCursor {
	private cancelled = false;
	private decodedThroughSeconds: number;
	private failureReason: string | null;
	private hasDecodedSamples = false;
	private iterator: AsyncGenerator<AudioSample, void, unknown> | null = null;
	private iteratorEnded = false;
	private packetCursor: EncodedPacket | null = null;
	private packetCursorInitialized = false;
	private packetTimelineValue: AudioPacketTimeline | null = null;
	private packetSink: EncodedPacketSink | null = null;
	private cancelPromise: Promise<void> | null = null;
	private initialized = false;
	private activePull: Promise<MediaWindowTrackState | null> | null = null;
	private readonly pcmSegments: PcmSegment[] = [];
	// Replaced when the sample iterator opens at its planned decode start.
	private timestampProjector: DecodedAudioTimestampProjector;

	constructor(
		private readonly descriptor: TrackDescriptor,
		private readonly generationStartSeconds: number,
		private readonly batchDurationSeconds: number,
	) {
		this.decodedThroughSeconds = generationStartSeconds;
		this.failureReason = descriptor.failureReason;
		this.timestampProjector = new DecodedAudioTimestampProjector(
			generationStartSeconds,
		);
	}

	private get packetTimeline() {
		// A retry may refresh the descriptor before the first packet read.
		return (this.packetTimelineValue ??= new AudioPacketTimeline({
			packetDurationsMaySpanGaps: this.descriptor.packetDurationsMaySpanGaps,
			sampleRate: this.descriptor.format.sampleRate,
			timeResolution: this.descriptor.timeResolution,
		}));
	}

	pull(options: {
		endSeconds: number;
		isGenerationCancelled: () => boolean;
		startSeconds: number;
	}): Promise<MediaWindowTrackState | null> {
		const promise = this.pullWindow(options);
		this.activePull = promise;
		const releasePull = () => {
			if (this.activePull === promise) this.activePull = null;
		};
		void promise.then(releasePull, releasePull);
		return promise;
	}

	private async pullWindow({
		endSeconds,
		isGenerationCancelled,
		startSeconds,
	}: {
		endSeconds: number;
		isGenerationCancelled: () => boolean;
		startSeconds: number;
	}): Promise<MediaWindowTrackState | null> {
		if (this.cancelled) {
			return null;
		}
		if (!this.initialized) {
			this.initialized = true;
			this.failureReason = this.descriptor.failureReason;
		}
		if (this.failureReason) {
			return this.createFailure(startSeconds, endSeconds);
		}

		try {
			if (!this.descriptor.track)
				throw new Error("The analyzed audio track is no longer available.");
			this.packetSink ??= new EncodedPacketSink(this.descriptor.track);
			await this.scanPacketsThrough(endSeconds, isGenerationCancelled);
			this.throwIfUnavailable(isGenerationCancelled);
			const occupiedRanges = intersectRanges(
				this.packetTimeline.presentedRanges(),
				startSeconds,
				endSeconds,
			);

			if (occupiedRanges.length === 0) {
				consumeSegmentsThrough(this.pcmSegments, endSeconds);
				this.packetTimeline.prune(endSeconds);
				return {
					endSeconds,
					kind: "silence",
					startSeconds,
					trackId: this.descriptor.trackId,
				};
			}

			const requiredDecodedThrough = occupiedRanges.reduce(
				(maximum, range) => Math.max(maximum, range.endSeconds),
				startSeconds,
			);
			await this.decodeThrough(requiredDecodedThrough, isGenerationCancelled);
			this.throwIfUnavailable(isGenerationCancelled);

			const chunks = this.consumeChunks(
				startSeconds,
				endSeconds,
				occupiedRanges,
			);
			if (chunks.length === 0) {
				if (this.iteratorEnded && this.hasDecodedSamples) {
					this.packetTimeline.prune(endSeconds);
					return {
						endSeconds,
						kind: "silence",
						startSeconds,
						trackId: this.descriptor.trackId,
					};
				}
				this.failureReason =
					"The audio track decoded no presentable samples for an encoded window.";
				await this.releaseIterator();
				this.pcmSegments.length = 0;
				this.packetTimeline.prune(endSeconds);
				return this.createFailure(startSeconds, endSeconds);
			}
			this.packetTimeline.prune(endSeconds);

			return {
				chunks,
				endSeconds,
				kind: "playable",
				startSeconds,
				trackId: this.descriptor.trackId,
			};
		} catch (error) {
			if (this.cancelled && !isGenerationCancelled()) {
				return null;
			}
			if (isGenerationCancelled() || isAbortError(error)) {
				throw createAbortError();
			}

			this.failureReason = errorMessage(error);
			await this.releaseIterator();
			this.pcmSegments.length = 0;
			return this.createFailure(startSeconds, endSeconds);
		}
	}

	cancel(): Promise<void> {
		if (this.cancelPromise) return this.cancelPromise;
		this.cancelled = true;
		this.pcmSegments.length = 0;
		this.packetTimelineValue?.clear();
		this.packetCursor = null;
		this.cancelPromise = settleCleanup([
			this.releaseIterator(),
			this.activePull?.then(
				() => undefined,
				() => undefined,
			) ?? Promise.resolve(),
		]);
		return this.cancelPromise;
	}

	private async releaseIterator() {
		const iterator = this.iterator;
		this.iterator = null;
		this.iteratorEnded = true;
		await iterator?.return();
	}

	private async scanPacketsThrough(
		endSeconds: number,
		isGenerationCancelled: () => boolean,
	) {
		const options = { metadataOnly: true } as const;
		const packetSink = this.packetSink;
		if (!packetSink) throw new Error("Audio packet reader is unavailable.");

		if (!this.packetCursorInitialized) {
			// Include the decoder pre-roll so a gap it crosses is known up front.
			this.packetCursor =
				(await packetSink.getPacket(
					this.generationStartSeconds - this.descriptor.preRollSeconds,
					options,
				)) ?? (await packetSink.getFirstPacket(options));
			this.packetCursorInitialized = true;
		}

		while (this.packetCursor && this.packetCursor.timestamp < endSeconds) {
			this.throwIfUnavailable(isGenerationCancelled);
			const packet = this.packetCursor;
			this.addPacketToTimeline(packet);
			this.packetCursor = await packetSink.getNextPacket(packet, options);
		}
		// The already-read packet past the horizon bounds a trailing gap.
		this.throwIfUnavailable(isGenerationCancelled);
		if (this.packetCursor) this.addPacketToTimeline(this.packetCursor);

		this.packetTimeline.sort();
	}

	private addPacketToTimeline(packet: EncodedPacket) {
		if (
			Number.isFinite(packet.timestamp) &&
			Number.isFinite(packet.duration) &&
			packet.duration >= 0
		) {
			this.packetTimeline.add({
				endSeconds: packet.timestamp + packet.duration,
				startSeconds: packet.timestamp,
			});
		}
	}

	private async decodeThrough(
		requiredEndSeconds: number,
		isGenerationCancelled: () => boolean,
	) {
		if (!this.iterator && !this.iteratorEnded && this.descriptor.track) {
			const decodeStartSeconds = this.packetTimeline.decodeStartFor(
				this.generationStartSeconds,
				this.descriptor.preRollSeconds,
			);
			this.timestampProjector = new DecodedAudioTimestampProjector(
				decodeStartSeconds,
			);
			this.iterator = new AudioSampleSink(this.descriptor.track).samples(
				decodeStartSeconds,
				this.descriptor.trackEndSeconds,
			);
		}

		while (
			this.iterator &&
			!this.iteratorEnded &&
			this.decodedThroughSeconds < requiredEndSeconds
		) {
			this.throwIfUnavailable(isGenerationCancelled);
			const result = await this.iterator.next();
			if (isGenerationCancelled() || this.cancelled) {
				if (!result.done) {
					result.value.close();
				}
				this.throwIfUnavailable(isGenerationCancelled);
			}

			if (result.done) {
				this.iteratorEnded = true;
				this.iterator = null;
				break;
			}

			this.copySample(result.value);
		}
	}

	private copySample(sample: AudioSample) {
		try {
			const { numberOfChannels, sampleRate } = this.descriptor.format;
			if (
				sample.sampleRate !== sampleRate ||
				sample.numberOfChannels !== numberOfChannels
			) {
				throw new Error(
					`Decoded audio format changed from ${sampleRate}Hz/${numberOfChannels} channels to ${sample.sampleRate}Hz/${sample.numberOfChannels} channels.`,
				);
			}

			const channels = Array.from(
				{ length: numberOfChannels },
				(_, channel) => {
					const data = new Float32Array(sample.numberOfFrames);
					sample.copyTo(data, {
						format: "f32-planar",
						frameCount: sample.numberOfFrames,
						frameOffset: 0,
						planeIndex: channel,
					});
					return data;
				},
			);
			const durationSeconds = sample.numberOfFrames / sampleRate;
			const projectedStartSeconds = this.timestampProjector.project(
				sample.timestamp,
				durationSeconds,
				this.packetTimeline,
			);
			const endSeconds = projectedStartSeconds + durationSeconds;

			this.hasDecodedSamples = true;
			this.pcmSegments.push({
				channels,
				endSeconds,
				sampleRate,
				startSeconds: projectedStartSeconds,
			});
			this.decodedThroughSeconds = Math.max(
				this.decodedThroughSeconds,
				endSeconds,
			);
		} finally {
			sample.close();
		}
	}

	private consumeChunks(
		startSeconds: number,
		endSeconds: number,
		occupiedRanges: readonly AudioPacketRange[],
	) {
		const slices = occupiedRanges.flatMap((range) =>
			collectPcmSlices(
				this.pcmSegments,
				Math.max(startSeconds, range.startSeconds),
				Math.min(endSeconds, range.endSeconds),
			),
		);
		const chunks = batchPcmSlices({
			batchDurationSeconds: this.batchDurationSeconds,
			format: this.descriptor.format,
			slices,
		});

		consumeSegmentsThrough(this.pcmSegments, endSeconds);
		return chunks;
	}

	private createFailure(
		startSeconds: number,
		endSeconds: number,
	): MediaWindowFailedTrackState {
		return {
			endSeconds,
			kind: "failure",
			reason: this.failureReason ?? "Audio window preparation failed.",
			startSeconds,
			trackId: this.descriptor.trackId,
		};
	}

	private throwIfUnavailable(isGenerationCancelled: () => boolean) {
		if (isGenerationCancelled()) {
			throw createAbortError();
		}
		if (this.cancelled) {
			throw new TrackCursorCancelledError();
		}
	}
}

class TrackCursorCancelledError extends Error {}

type PcmSlice = {
	channels: Float32Array[];
	startSeconds: number;
};

function collectPcmSlices(
	segments: readonly PcmSegment[],
	startSeconds: number,
	endSeconds: number,
): PcmSlice[] {
	const slices: PcmSlice[] = [];

	for (const segment of segments) {
		if (
			segment.endSeconds <= startSeconds ||
			segment.startSeconds >= endSeconds
		) {
			continue;
		}

		const frameOffset = Math.max(
			0,
			Math.round(
				(Math.max(startSeconds, segment.startSeconds) - segment.startSeconds) *
					segment.sampleRate,
			),
		);
		const endFrame = Math.min(
			segment.channels[0]?.length ?? 0,
			Math.round(
				(Math.min(endSeconds, segment.endSeconds) - segment.startSeconds) *
					segment.sampleRate,
			),
		);
		if (endFrame <= frameOffset) {
			continue;
		}

		const sliceStartSeconds =
			segment.startSeconds + frameOffset / segment.sampleRate;
		slices.push({
			channels: segment.channels.map((channel) =>
				channel.subarray(frameOffset, endFrame),
			),
			startSeconds: sliceStartSeconds,
		});
	}

	return slices.sort((left, right) => left.startSeconds - right.startSeconds);
}

function consumeSegmentsThrough(segments: PcmSegment[], endSeconds: number) {
	for (let index = segments.length - 1; index >= 0; index -= 1) {
		const segment = segments[index];
		if (!segment || segment.startSeconds >= endSeconds) {
			continue;
		}

		if (segment.endSeconds <= endSeconds) {
			segments.splice(index, 1);
			continue;
		}

		const consumedFrames = Math.max(
			0,
			Math.round((endSeconds - segment.startSeconds) * segment.sampleRate),
		);
		segment.channels = segment.channels.map((channel) =>
			channel.subarray(consumedFrames),
		);
		segment.startSeconds += consumedFrames / segment.sampleRate;
	}
}

function batchPcmSlices({
	batchDurationSeconds,
	format,
	slices,
}: {
	batchDurationSeconds: number;
	format: TrackDescriptor["format"];
	slices: readonly PcmSlice[];
}): MediaWindowChunk[] {
	const maximumFrames = Math.max(
		1,
		Math.floor(batchDurationSeconds * format.sampleRate),
	);
	const chunks: MediaWindowChunk[] = [];
	let batchStartSeconds: number | null = null;
	let batchChannels = Array.from(
		{ length: format.numberOfChannels },
		() => [] as Float32Array[],
	);
	let batchFrameCount = 0;

	const flush = () => {
		if (batchStartSeconds === null || batchFrameCount === 0) {
			return;
		}

		const audioBuffer = new AudioBuffer({
			length: batchFrameCount,
			numberOfChannels: format.numberOfChannels,
			sampleRate: format.sampleRate,
		});
		for (let channel = 0; channel < format.numberOfChannels; channel += 1) {
			const destination = audioBuffer.getChannelData(channel);
			let offset = 0;
			for (const piece of batchChannels[channel] ?? []) {
				destination.set(piece, offset);
				offset += piece.length;
			}
		}

		chunks.push({
			audioBuffer,
			endSeconds: batchStartSeconds + batchFrameCount / format.sampleRate,
			startSeconds: batchStartSeconds,
		});
		batchStartSeconds = null;
		batchChannels = Array.from(
			{ length: format.numberOfChannels },
			() => [] as Float32Array[],
		);
		batchFrameCount = 0;
	};

	for (const slice of slices) {
		let sliceOffset = 0;
		const sliceLength = slice.channels[0]?.length ?? 0;

		while (sliceOffset < sliceLength) {
			const pieceStartSeconds =
				slice.startSeconds + sliceOffset / format.sampleRate;
			const expectedStartSeconds =
				batchStartSeconds === null
					? pieceStartSeconds
					: batchStartSeconds + batchFrameCount / format.sampleRate;
			if (
				batchStartSeconds !== null &&
				Math.abs(pieceStartSeconds - expectedStartSeconds) >
					1 / format.sampleRate
			) {
				flush();
			}

			batchStartSeconds ??= pieceStartSeconds;
			const frameCount = Math.min(
				maximumFrames - batchFrameCount,
				sliceLength - sliceOffset,
			);
			for (let channel = 0; channel < format.numberOfChannels; channel += 1) {
				batchChannels[channel]?.push(
					(slice.channels[channel] ?? new Float32Array()).subarray(
						sliceOffset,
						sliceOffset + frameCount,
					),
				);
			}
			batchFrameCount += frameCount;
			sliceOffset += frameCount;

			if (batchFrameCount === maximumFrames) {
				flush();
			}
		}
	}

	flush();
	return chunks;
}

function intersectRanges(
	ranges: readonly AudioPacketRange[],
	startSeconds: number,
	endSeconds: number,
) {
	const intersections = ranges
		.filter(
			(range) =>
				range.startSeconds < endSeconds && range.endSeconds > startSeconds,
		)
		.map((range) => ({
			endSeconds: Math.min(endSeconds, range.endSeconds),
			startSeconds: Math.max(startSeconds, range.startSeconds),
		}))
		.sort((left, right) => left.startSeconds - right.startSeconds);
	const merged: AudioPacketRange[] = [];

	for (const range of intersections) {
		const previous = merged.at(-1);
		if (previous && range.startSeconds <= previous.endSeconds) {
			previous.endSeconds = Math.max(previous.endSeconds, range.endSeconds);
		} else {
			merged.push({ ...range });
		}
	}

	return merged;
}

async function describeTrack(
	track: InputAudioTrack | null,
	trackId: string,
	trackIndex: number,
	fallback: { channels?: number; sampleRate?: number },
): Promise<TrackDescriptor> {
	try {
		if (!track)
			throw new Error("The analyzed audio track is no longer available.");
		const [
			canDecode,
			codec,
			firstTimestampSeconds,
			numberOfChannels,
			preRollSeconds,
			sampleRate,
			timeResolution,
			trackEndSeconds,
		] = await Promise.all([
			track.canDecode(),
			track.getCodec(),
			track.getFirstTimestamp(),
			track.getNumberOfChannels(),
			track.getPreRollDuration(),
			track.getSampleRate(),
			typeof track.getTimeResolution === "function"
				? track.getTimeResolution()
				: undefined,
			track.computeDuration(),
		]);
		validateTrackFormat(numberOfChannels, sampleRate);
		if (
			!Number.isFinite(firstTimestampSeconds) ||
			!Number.isFinite(trackEndSeconds) ||
			trackEndSeconds <= Math.max(0, firstTimestampSeconds)
		)
			throw new Error("Track has no presentable audio range.");

		return {
			failureReason: canDecode
				? null
				: "Track is not decodable in this browser.",
			format: { numberOfChannels, sampleRate },
			packetDurationsMaySpanGaps: audioPacketDurationsMaySpanGaps(codec),
			preRollSeconds: preRollSeconds ?? 0,
			timeResolution,
			track,
			trackEndSeconds,
			trackId,
			trackIndex,
		};
	} catch (error) {
		return {
			failureReason: errorMessage(error),
			format: {
				numberOfChannels: fallback.channels || 1,
				sampleRate: fallback.sampleRate || 48_000,
			},
			packetDurationsMaySpanGaps: false,
			preRollSeconds: 0,
			track,
			trackEndSeconds: 0,
			trackId,
			trackIndex,
		};
	}
}

function normalizeTrackIds(
	requestedTrackIds: ReadonlySet<string> | readonly string[] | undefined,
	availableTrackIds: readonly string[],
) {
	if (!requestedTrackIds) {
		return [...availableTrackIds];
	}

	const requested = new Set(requestedTrackIds);
	for (const trackId of requested) {
		if (!availableTrackIds.includes(trackId)) {
			throw new Error(`Unknown audio track: ${trackId}.`);
		}
	}

	return availableTrackIds.filter((trackId) => requested.has(trackId));
}

function isMediaWindowTrackState(
	state: MediaWindowTrackState | null,
): state is MediaWindowTrackState {
	return state !== null;
}

function validateBatchDuration(batchDurationSeconds: number) {
	if (
		!Number.isFinite(batchDurationSeconds) ||
		batchDurationSeconds <= 0 ||
		batchDurationSeconds > PREVIEW_AUDIO_MAX_CHUNK_SECONDS
	) {
		throw new RangeError(
			`Audio batch duration must be greater than zero and at most ${PREVIEW_AUDIO_MAX_CHUNK_SECONDS} seconds.`,
		);
	}
}

function validateTimestamp(timestamp: number, name: string) {
	if (!Number.isFinite(timestamp) || timestamp < 0) {
		throw new RangeError(`${name} must be a non-negative finite timestamp.`);
	}
}

function validateTrackFormat(numberOfChannels: number, sampleRate: number) {
	if (
		!Number.isSafeInteger(numberOfChannels) ||
		numberOfChannels <= 0 ||
		!Number.isSafeInteger(sampleRate) ||
		sampleRate <= 0
	) {
		throw new Error(
			`Invalid audio track format: ${sampleRate}Hz/${numberOfChannels} channels.`,
		);
	}
}

function createAbortError() {
	return new DOMException(
		"Media window generation was cancelled.",
		"AbortError",
	);
}

function isAbortError(error: unknown) {
	return error instanceof DOMException && error.name === "AbortError";
}

async function settleCleanup(
	promises: readonly Promise<void>[],
): Promise<void> {
	const results = await Promise.allSettled(promises);
	const errors = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (errors.length)
		throw new AggregateError(errors, "Audio generation cleanup failed.");
}

function reportGenerationCleanupFailure(error: unknown) {
	console.error("Preview audio generation cleanup failed.", error);
}
