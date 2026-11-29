import { vi } from "vitest";
import type { AudioMediaTrack, ReadyMediaAsset } from "@/editor-core/model";
import type { MediaWindowProvider } from "../engine/media-window-provider";
import type { PreviewAudioContextState } from "../engine/preview-audio-context-lifecycle";

/** Provider double for React ownership tests; decoder behavior is tested separately. */
export function createPreviewAudioProviderStub(
	trackIds: string[] = ["audio-1"],
	durationSeconds = 12,
) {
	return {
		dispose: vi.fn(async () => {}),
		durationSeconds,
		getTrackMetadata: vi.fn(() => ({
			numberOfChannels: 2,
		})),
		openGeneration: vi.fn<MediaWindowProvider["openGeneration"]>(() => {
			throw new Error(
				"A React ownership test unexpectedly opened a decoder generation.",
			);
		}),
		trackIds,
	} satisfies MediaWindowProvider;
}

export class FakeAudioBuffer {
	readonly duration: number;
	readonly length: number;
	readonly numberOfChannels: number;
	readonly sampleRate: number;
	private readonly channels: Float32Array[];

	constructor({
		length,
		numberOfChannels,
		sampleRate,
	}: {
		length: number;
		numberOfChannels: number;
		sampleRate: number;
	}) {
		this.duration = length / sampleRate;
		this.length = length;
		this.numberOfChannels = numberOfChannels;
		this.sampleRate = sampleRate;
		this.channels = Array.from(
			{ length: numberOfChannels },
			() => new Float32Array(length),
		);
	}

	copyFromChannel(
		destination: Float32Array,
		channelNumber: number,
		startInChannel = 0,
	) {
		destination.set(
			this.channels[channelNumber]?.subarray(
				startInChannel,
				startInChannel + destination.length,
			) ?? new Float32Array(destination.length),
		);
	}

	copyToChannel(
		source: Float32Array,
		channelNumber: number,
		startInChannel = 0,
	) {
		this.channels[channelNumber]?.set(source, startInChannel);
	}

	getChannelData(channel: number) {
		const data = this.channels[channel];
		if (!data) {
			throw new Error(`Missing channel ${channel}.`);
		}

		return data;
	}
}

export function createAudioBufferFromChannels(
	channels: readonly (readonly number[])[],
	sampleRate = 48_000,
): AudioBuffer {
	const length = channels[0]?.length ?? 0;
	const buffer = new FakeAudioBuffer({
		length,
		numberOfChannels: channels.length,
		sampleRate,
	});
	channels.forEach((samples, channelIndex) => {
		buffer.getChannelData(channelIndex).set(samples);
	});
	return buffer as unknown as AudioBuffer;
}

export type MockAudioSample = {
	close: ReturnType<typeof vi.fn>;
	copyTo: ReturnType<
		typeof vi.fn<
			(
				destination: Float32Array,
				options: {
					frameCount: number;
					frameOffset: number;
					planeIndex: number;
				},
			) => void
		>
	>;
	numberOfChannels: number;
	numberOfFrames: number;
	sampleRate: number;
	timestamp: number;
};

export function createAudioSample({
	channels,
	onCopy,
	sampleRate,
	timestamp,
}: {
	channels: number[][];
	onCopy?: () => void;
	sampleRate: number;
	timestamp: number;
}): MockAudioSample {
	return {
		close: vi.fn(),
		copyTo: vi.fn((destination, options) => {
			const channel = channels[options.planeIndex] ?? [];
			destination.set(
				channel.slice(
					options.frameOffset,
					options.frameOffset + options.frameCount,
				),
			);
			onCopy?.();
		}),
		numberOfChannels: channels.length,
		numberOfFrames: channels[0]?.length ?? 0,
		sampleRate,
		timestamp,
	};
}

export function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});

	return { promise, reject, resolve };
}

export function createAudioNodeSpy() {
	return {
		connect: vi.fn(),
		disconnect: vi.fn(),
	};
}

export function createGainParamSpy() {
	const param = {
		value: 1,
		cancelAndHoldAtTime: vi.fn(),
		cancelScheduledValues: vi.fn(),
		linearRampToValueAtTime: vi.fn(),
		setValueAtTime: vi.fn((value: number, _time: number) => {
			param.value = value;
		}),
	};
	return param;
}

export type AudioNodeSpy = ReturnType<typeof createAudioNodeSpy>;
export type GainNodeSpy = AudioNodeSpy & {
	gain: ReturnType<typeof createGainParamSpy>;
};

function createAnalyserNodeSpy() {
	const analyser = {
		...createAudioNodeSpy(),
		fftSize: 32,
		getFloatTimeDomainData: vi.fn<(array: Float32Array) => void>(
			(target: Float32Array) => {
				target.fill(0);
				target.set(analyser.samples.subarray(0, target.length));
			},
		),
		samples: new Float32Array(),
	};
	return analyser;
}

function createBufferSourceNodeSpy() {
	const source = {
		...createAudioNodeSpy(),
		buffer: null as AudioBuffer | null,
		emitEnded() {
			source.onended?.();
		},
		onended: null as (() => void) | null,
		playbackRate: { value: 1 },
		start: vi.fn<(when?: number, offset?: number, duration?: number) => void>(),
		stop: vi.fn<() => void>(),
	};
	return source;
}

export type AnalyserNodeSpy = ReturnType<typeof createAnalyserNodeSpy>;
export type BufferSourceNodeSpy = ReturnType<typeof createBufferSourceNodeSpy>;

export function createAudioContextSpy() {
	const destination = createAudioNodeSpy();
	const context = {
		close: vi.fn<() => void>(),
		createAnalyser: vi.fn(() => {
			const analyser = createAnalyserNodeSpy();
			context.createdAnalysers.push(analyser);

			return analyser;
		}),
		createBufferSource: vi.fn(() => {
			const source = createBufferSourceNodeSpy();
			context.createdSources.push(source);

			return source;
		}),
		createChannelMerger: vi.fn(() => {
			const merger = createAudioNodeSpy();
			context.createdMergers.push(merger);

			return merger;
		}),
		createChannelSplitter: vi.fn(() => {
			const splitter = createAudioNodeSpy();
			context.createdSplitters.push(splitter);

			return splitter;
		}),
		createGain: vi.fn(() => {
			const gain: GainNodeSpy = {
				...createAudioNodeSpy(),
				gain: createGainParamSpy(),
			};
			context.createdGains.push(gain);

			return gain;
		}),
		createdAnalysers: [] as AnalyserNodeSpy[],
		createdGains: [] as GainNodeSpy[],
		createdMergers: [] as AudioNodeSpy[],
		createdSources: [] as BufferSourceNodeSpy[],
		createdSplitters: [] as AudioNodeSpy[],
		currentTime: 0,
		destination,
		resume: vi.fn<() => Promise<void>>(async () => {}),
		sampleRate: 48_000,
	};

	return context;
}

export function createLifecycleAudioContextSpy() {
	const listeners = new Set<() => void>();
	const context = {
		...createAudioContextSpy(),
		state: "running" as PreviewAudioContextState,
		listeners,
		addEventListener: vi.fn((_type: "statechange", listener: () => void) => {
			listeners.add(listener);
		}),
		removeEventListener: vi.fn((_type: "statechange", listener: () => void) => {
			listeners.delete(listener);
		}),
		changeState(state: PreviewAudioContextState) {
			context.state = state;
			for (const listener of listeners) listener();
		},
	};
	return context;
}

export function createReadyAudioAsset({
	audioTracks = [
		{ codec: "aac", id: "audio-1", kind: "audio", label: "Voice" },
	],
	durationUs = 12_000_000,
	id = "asset-1",
	label = "clip.mp4",
}: {
	audioTracks?: AudioMediaTrack[];
	durationUs?: number;
	id?: string;
	label?: string;
} = {}): ReadyMediaAsset {
	return {
		durationUs,
		frameTiming: {
			analysis: {
				averageFrameRate: 30,
				frameRateIsConstant: true,
				maxFrameRate: 30,
				medianFrameRate: 30,
				minFrameRate: 30,
				probedPacketCount: 256,
				underlyingFrameRate: 30,
			},
			fps: 30,
			frameDurationUs: 33_333,
			source: "known",
		},
		id,
		label,
		provenance: {
			fileName: label,
			mimeType: "video/mp4",
			sizeBytes: 1_024,
		},
		tracks: {
			audio: audioTracks,
			video: [
				{
					codec: "avc",
					height: 1080,
					id: "video-1",
					kind: "video",
					width: 1920,
				},
			],
		},
	};
}
