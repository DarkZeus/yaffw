import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AudioMix,
	type ExportProgress,
	type OutputSettings,
	type ReadyMediaAsset,
	createDefaultOutputSettings,
} from "@/editor-core/model";

const mediabunnyMock = vi.hoisted(() => ({
	audioBufferSources: [] as MockAudioBufferSource[],
	audioSourceAdd: undefined as
		| ((source: MockAudioBufferSource, buffer: AudioBuffer) => Promise<void>)
		| undefined,
	canEncodeAudio: vi.fn(async (_codec: string) => true),
	conversionExecute: undefined as
		| ((
				conversion: MockConversion,
				config: MockConversionConfig,
				options?: { until?: number },
		  ) => Promise<void>)
		| undefined,
	conversionInitOverride: undefined as
		| ((config: MockConversionConfig) => Partial<MockConversion>)
		| undefined,
	conversions: [] as MockConversion[],
	inputFormatMimeType: "video/mp4",
	inputMetadataTags: {} as Record<string, unknown>,
	inputs: [] as MockInput[],
	outputFinalizeFailure: undefined as Error | undefined,
	outputs: [] as MockOutput[],
	registerMp3Encoder: vi.fn(),
}));

const browserAudioMixMock = vi.hoisted(() => ({
	canStreamCopySingleAudioTrack: vi.fn(),
	openBrowserAudioMixStream: vi.fn(),
}));

vi.mock("../../audio/engine/browser-audio-mix", () => browserAudioMixMock);
vi.mock("@mediabunny/mp3-encoder", () => ({
	registerMp3Encoder: mediabunnyMock.registerMp3Encoder,
}));

vi.mock("mediabunny", () => {
	class BlobSource {
		readonly source: Blob;

		constructor(source: Blob) {
			this.source = source;
		}
	}

	class BufferTarget {
		buffer: ArrayBuffer | null = null;
	}

	class ConversionCanceledError extends Error {
		constructor() {
			super("Conversion canceled.");
			this.name = "ConversionCanceledError";
		}
	}

	class Mp4OutputFormat {
		readonly options: unknown;
		readonly fileExtension: string = ".mp4";
		readonly mimeType: string = "video/mp4";

		constructor(options?: unknown) {
			this.options = options;
		}

		getSupportedAudioCodecs() {
			return [
				"aac",
				"opus",
				"mp3",
				"flac",
				"ulaw",
				"alaw",
				"truehd",
				"pcm-s16",
			];
		}

		getSupportedVideoCodecs() {
			return ["avc", "hevc", "vp9"];
		}
	}

	const Input = vi.fn().mockImplementation(function () {
		const input: MockInput = {
			dispose: vi.fn(),
			getFormat: vi.fn(async () => ({
				mimeType: mediabunnyMock.inputFormatMimeType,
			})),
			getMetadataTags: vi.fn(async () => ({
				...mediabunnyMock.inputMetadataTags,
			})),
		};
		mediabunnyMock.inputs.push(input);

		return input;
	});

	const Output = vi.fn().mockImplementation(function ({
		format,
		target,
	}: {
		format: MockOutputFormat;
		target: BufferTarget;
	}) {
		const output: MockOutput = {
			addAudioTrack: vi.fn(),
			addVideoTrack: vi.fn(),
			cancel: vi.fn(async () => {}),
			finalize: vi.fn(async () => {
				if (mediabunnyMock.outputFinalizeFailure) {
					throw mediabunnyMock.outputFinalizeFailure;
				}

				target.buffer = new Uint8Array([9, 8, 7]).buffer;
			}),
			format,
			setMetadataTags: vi.fn(),
			start: vi.fn(async () => {}),
			target,
		};
		mediabunnyMock.outputs.push(output);

		return output;
	});

	const Conversion = {
		init: vi.fn(async (config: MockConversionConfig) => {
			const resolvedVideo =
				typeof config.video === "function" ? config.video({}, 1) : config.video;
			const conversion: MockConversion = {
				cancel: vi.fn(async () => {}),
				config,
				discardedTracks: [],
				execute: vi.fn((options?: { until?: number }) => {
					if (mediabunnyMock.conversionExecute) {
						return mediabunnyMock.conversionExecute(
							conversion,
							config,
							options,
						);
					}

					if (!config.composable) {
						config.output.target.buffer = new Uint8Array([1, 2, 3]).buffer;
					}
					conversion.onProgress?.(0.5);

					return Promise.resolve();
				}),
				isValid: true,
				onProgress: undefined,
				resolvedVideo,
				utilizedTracks:
					typeof config.audio === "function"
						? [{ type: "video" }, { type: "audio" }]
						: [{ type: "video" }],
				...mediabunnyMock.conversionInitOverride?.(config),
			};
			mediabunnyMock.conversions.push(conversion);

			return conversion;
		}),
	};

	class AudioBufferSource {
		readonly add = vi.fn(async (buffer: AudioBuffer): Promise<void> => {
			if (mediabunnyMock.audioSourceAdd) {
				await mediabunnyMock.audioSourceAdd(this, buffer);
			}
		});
		readonly close = vi.fn();
		readonly options: unknown;

		constructor(options: { codec: string; quality?: unknown }) {
			if (
				options.quality === undefined &&
				options.codec !== "flac" &&
				options.codec !== "truehd" &&
				options.codec !== "ulaw" &&
				options.codec !== "alaw" &&
				!options.codec.startsWith("pcm-")
			) {
				throw new TypeError(
					"config.quality must be provided for compressed audio codecs.",
				);
			}
			this.options = options;
			mediabunnyMock.audioBufferSources.push(this);
		}
	}

	class Quality {
		readonly options: unknown;

		constructor(options: unknown) {
			this.options = options;
		}
	}

	return {
		ALL_FORMATS: {},
		AdtsOutputFormat: Mp4OutputFormat,
		AudioBufferSource,
		BlobSource,
		BufferTarget,
		Conversion,
		ConversionCanceledError,
		FlacOutputFormat: Mp4OutputFormat,
		Input,
		MkvOutputFormat: Mp4OutputFormat,
		MovOutputFormat: Mp4OutputFormat,
		Mp3OutputFormat: Mp4OutputFormat,
		Mp4OutputFormat,
		MpegTsOutputFormat: Mp4OutputFormat,
		OggOutputFormat: Mp4OutputFormat,
		Output,
		Quality,
		WavOutputFormat: Mp4OutputFormat,
		WebMOutputFormat: Mp4OutputFormat,
		canEncodeAudio: mediabunnyMock.canEncodeAudio,
	};
});

import { resolveOutputPlan } from "@/editor-core/output-settings";
import { resetMp3EncoderRegistrationForTesting } from "../adapters/mediabunny-audio-encoders";
import { toMediabunnyAudioQuality } from "../adapters/mediabunny-output-quality";
import { MEDIABUNNY_OUTPUT_SUPPORT } from "../adapters/mediabunny-output-support";
import { createGeneratedMediaMetadata } from "../generated-media/generated-media-metadata";
import {
	DefaultExportCancelledError,
	browserDefaultExportRunner,
	isDefaultExportCancelledError,
} from "../runners/default-export-runner";
import type { DefaultExportRunnerRequest } from "../types/default-export-runner.types";

beforeEach(() => {
	resetMp3EncoderRegistrationForTesting();
	mediabunnyMock.audioBufferSources = [];
	mediabunnyMock.audioSourceAdd = undefined;
	mediabunnyMock.canEncodeAudio.mockReset();
	mediabunnyMock.canEncodeAudio.mockResolvedValue(true);
	mediabunnyMock.conversionExecute = undefined;
	mediabunnyMock.conversionInitOverride = undefined;
	mediabunnyMock.conversions = [];
	mediabunnyMock.inputFormatMimeType = "video/mp4";
	mediabunnyMock.inputMetadataTags = {};
	mediabunnyMock.inputs = [];
	mediabunnyMock.outputFinalizeFailure = undefined;
	mediabunnyMock.outputs = [];
	mediabunnyMock.registerMp3Encoder.mockReset();
	browserAudioMixMock.canStreamCopySingleAudioTrack.mockReset();
	browserAudioMixMock.canStreamCopySingleAudioTrack.mockResolvedValue(null);
	browserAudioMixMock.openBrowserAudioMixStream.mockReset();
	browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(null);
});

describe("browserDefaultExportRunner", () => {
	it("preserves source sizing, discards secondary video tracks, and applies explicit downscaling", async () => {
		await browserDefaultExportRunner.run(createExportRequest());
		const firstVideoFn = mediabunnyMock.conversions[0].config.video;
		expect(typeof firstVideoFn).toBe("function");
		expect(mediabunnyMock.conversions[0].resolvedVideo).not.toHaveProperty(
			"width",
		);
		expect(mediabunnyMock.conversions[0].resolvedVideo).not.toHaveProperty(
			"height",
		);
		if (typeof firstVideoFn === "function") {
			expect(firstVideoFn({}, 2)).toEqual({ discard: true });
		}

		await browserDefaultExportRunner.run(
			createExportRequest({
				outputSettings: {
					...createDefaultOutputSettings(),
					resolution: { kind: "target-dimensions", width: 1280, height: 720 },
				},
			}),
		);
		expect(mediabunnyMock.conversions[1].resolvedVideo).toMatchObject({
			width: 1280,
			height: 720,
			fit: "fill",
		});
	});

	it("uses the non-composable stream-copy fast path for a single untouched audio track", async () => {
		browserAudioMixMock.canStreamCopySingleAudioTrack.mockResolvedValue({
			id: "audio-1",
		});

		await browserDefaultExportRunner.run(
			createExportRequest({ audioMix: includedAudioMix }),
		);

		expect(
			browserAudioMixMock.openBrowserAudioMixStream,
		).not.toHaveBeenCalled();
		expect(mediabunnyMock.conversions[0].config.composable).toBeUndefined();
		expect(typeof mediabunnyMock.conversions[0].config.audio).toBe("function");
		if (typeof mediabunnyMock.conversions[0].config.audio === "function") {
			expect(
				mediabunnyMock.conversions[0].config.audio({ id: "audio-1" }),
			).toEqual({ codec: "aac" });
			expect(
				mediabunnyMock.conversions[0].config.audio({ id: "audio-2" }),
			).toEqual({ discard: true });
		}
		expect(mediabunnyMock.inputs).toHaveLength(1);
		expect(mediabunnyMock.inputs[0].dispose).toHaveBeenCalledOnce();
	});

	it("skips audio decoding when No audio is selected while tracks remain included", async () => {
		await browserDefaultExportRunner.run(
			createExportRequest({
				audioMix: includedAudioMix,
				outputSettings: {
					...createDefaultOutputSettings(),
					audioCodec: { kind: "no-audio" },
				},
			}),
		);
		expect(
			browserAudioMixMock.openBrowserAudioMixStream,
		).not.toHaveBeenCalled();
		expect(mediabunnyMock.outputs[0].addAudioTrack).not.toHaveBeenCalled();
	});

	it("paces multi-window mixed audio in lockstep with Conversion.execute({ until }) and forwards metadata tags", async () => {
		mediabunnyMock.inputMetadataTags = {
			creationTime: new Date("2025-01-01"),
			title: "Gameplay clip",
		};
		const windows = [
			{
				audioBuffer: { id: "win-1" } as unknown as AudioBuffer,
				endOutputSeconds: 0.5,
				startOutputSeconds: 0,
			},
			{
				audioBuffer: { id: "win-2" } as unknown as AudioBuffer,
				endOutputSeconds: 1,
				startOutputSeconds: 0.5,
			},
		];
		const stream = createMockAudioStream(windows);
		browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(stream);

		const progressEvents: ExportProgress[] = [];
		await browserDefaultExportRunner.run(
			createExportRequest({
				audioMix: includedAudioMix,
				onProgress: (progress) => progressEvents.push(progress),
			}),
		);

		expect(mediabunnyMock.conversions[0].execute.mock.calls).toEqual([
			[{ until: 0.5 }],
			[{ until: 1 }],
			[],
		]);
		expect(mediabunnyMock.audioBufferSources[0].add).toHaveBeenCalledTimes(2);
		expect(mediabunnyMock.audioBufferSources[0].close).toHaveBeenCalledOnce();
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(mediabunnyMock.outputs[0].setMetadataTags).toHaveBeenCalledWith({
			title: "Gameplay clip",
		});
		expect(progressEvents.at(-1)).toEqual({
			completedRatio: 1,
			phase: "finalizing",
		});
	});

	it("cancels sibling Conversion when mixed audio encoding fails mid-export", async () => {
		const failure = new Error("Unsupported audio encoder configuration.");
		mediabunnyMock.conversionExecute = () => new Promise(() => undefined);
		mediabunnyMock.audioSourceAdd = async () => {
			throw failure;
		};
		const stream = createMockAudioStream([
			{
				audioBuffer: {} as AudioBuffer,
				endOutputSeconds: 1,
				startOutputSeconds: 0,
			},
		]);
		browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(stream);

		await expect(
			browserDefaultExportRunner.run(
				createExportRequest({ audioMix: includedAudioMix }),
			),
		).rejects.toBe(failure);

		expect(mediabunnyMock.conversions[0].cancel).toHaveBeenCalledOnce();
		expect(mediabunnyMock.outputs[0].cancel).toHaveBeenCalledOnce();
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(mediabunnyMock.inputs[0].dispose).toHaveBeenCalledOnce();
	});

	it("reports discarded track reasons clearly when Conversion cannot utilize video", async () => {
		mediabunnyMock.conversionInitOverride = () => ({
			discardedTracks: [
				{
					reason: "no_encodable_target_codec",
					track: { type: "video" },
					trackOptions: { codec: "hevc" },
				},
			],
			isValid: false,
			utilizedTracks: [],
		});

		await expect(
			browserDefaultExportRunner.run(createExportRequest()),
		).rejects.toThrow("this browser cannot encode video as 'hevc'");
		expect(mediabunnyMock.inputs[0].dispose).toHaveBeenCalledOnce();
	});

	it("cancels composable Conversion and Output after an abort", async () => {
		const controller = new AbortController();
		mediabunnyMock.conversionExecute = () => new Promise(() => undefined);
		const stream = createMockAudioStream([
			{
				audioBuffer: {} as AudioBuffer,
				endOutputSeconds: 1,
				startOutputSeconds: 0,
			},
		]);
		browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(stream);

		const exportPromise = browserDefaultExportRunner.run(
			createExportRequest({
				audioMix: includedAudioMix,
				signal: controller.signal,
			}),
		);
		await vi.waitFor(() => expect(mediabunnyMock.conversions).toHaveLength(1));
		controller.abort();

		await expect(exportPromise).rejects.toBeInstanceOf(
			DefaultExportCancelledError,
		);
		expect(mediabunnyMock.inputs[0].dispose).toHaveBeenCalledOnce();
		expect(mediabunnyMock.conversions[0].cancel).toHaveBeenCalledOnce();
		expect(mediabunnyMock.outputs[0].cancel).toHaveBeenCalledOnce();
		expect(mediabunnyMock.audioBufferSources[0].close).toHaveBeenCalledOnce();
		expect(stream.dispose).toHaveBeenCalledOnce();
	});

	it("reports cancellation when conversion cancellation rejects", async () => {
		const controller = new AbortController();
		mediabunnyMock.conversionExecute = () => new Promise(() => undefined);
		browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(
			createMockAudioStream([
				{
					audioBuffer: {} as AudioBuffer,
					endOutputSeconds: 1,
					startOutputSeconds: 0,
				},
			]),
		);
		const exportPromise = browserDefaultExportRunner.run(
			createExportRequest({
				audioMix: includedAudioMix,
				signal: controller.signal,
			}),
		);
		await vi.waitFor(() => expect(mediabunnyMock.conversions).toHaveLength(1));
		mediabunnyMock.conversions[0].cancel.mockRejectedValueOnce(
			new Error("Cancel failed."),
		);
		controller.abort();

		await expect(exportPromise).rejects.toBeInstanceOf(
			DefaultExportCancelledError,
		);
		expect(mediabunnyMock.inputs[0].dispose).toHaveBeenCalledOnce();
		expect(mediabunnyMock.outputs[0].cancel).toHaveBeenCalledOnce();
	});

	it("cancels Output after mixed-audio finalization failure", async () => {
		const failure = new Error("Output finalization failed.");
		mediabunnyMock.outputFinalizeFailure = failure;
		browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(
			createMockAudioStream([
				{
					audioBuffer: {} as AudioBuffer,
					endOutputSeconds: 1,
					startOutputSeconds: 0,
				},
			]),
		);

		await expect(
			browserDefaultExportRunner.run(
				createExportRequest({ audioMix: includedAudioMix }),
			),
		).rejects.toBe(failure);

		expect(mediabunnyMock.inputs[0].dispose).toHaveBeenCalledOnce();
		expect(mediabunnyMock.conversions[0].cancel).not.toHaveBeenCalled();
		expect(mediabunnyMock.outputs[0].cancel).toHaveBeenCalledOnce();
		expect(mediabunnyMock.audioBufferSources[0].close).toHaveBeenCalledOnce();
	});

	it("defaults compressed preserve-source audio quality to high and omits quality for lossless/PCM codecs", () => {
		expect(
			(
				toMediabunnyAudioQuality({
					codec: "opus",
					quality: { kind: "preserve-source" },
				}) as { options?: unknown } | undefined
			)?.options,
		).toBe("high");
		for (const codec of [
			"flac",
			"truehd",
			"ulaw",
			"alaw",
			"pcm-s16",
			"pcm-s24",
			"pcm-f32",
		] as const) {
			expect(
				toMediabunnyAudioQuality({
					codec,
					quality: { kind: "preserve-source" },
				}),
			).toBeUndefined();
			expect(
				toMediabunnyAudioQuality({
					codec,
					quality: { bitrateBps: 192_000, kind: "custom-bitrate" },
				}),
			).toBeUndefined();
		}
		expect(
			isDefaultExportCancelledError(
				Object.assign(new Error("cancelled"), {
					name: "ConversionCanceledError",
				}),
			),
		).toBe(true);
	});

	it("exports audio-only assets and video-to-audio extraction without creating a video Conversion and registers MP3 lazily", async () => {
		mediabunnyMock.canEncodeAudio.mockResolvedValue(false);
		mediabunnyMock.inputMetadataTags = { title: "Interview" };
		const stream = createMockAudioStream([
			{
				audioBuffer: { id: "win-1" } as unknown as AudioBuffer,
				endOutputSeconds: 0.5,
				startOutputSeconds: 0,
			},
			{
				audioBuffer: { id: "win-2" } as unknown as AudioBuffer,
				endOutputSeconds: 1,
				startOutputSeconds: 0.5,
			},
		]);
		browserAudioMixMock.openBrowserAudioMixStream.mockResolvedValue(stream);

		const mp3Output = resolveOutputPlan({
			asset: readyAsset,
			audioMix: includedAudioMix,
			outputSettings: {
				...createDefaultOutputSettings(),
				audioCodec: { codec: "mp3", kind: "documented-codec" },
				container: { container: "mp3", kind: "documented-container" },
			},
			support: MEDIABUNNY_OUTPUT_SUPPORT,
		});
		if (mp3Output.kind === "invalid") throw new Error(mp3Output.error);

		const result = await browserDefaultExportRunner.run({
			audioMix: includedAudioMix,
			onProgress: vi.fn(),
			resolvedOutput: mp3Output.plan,
			selection: { endUs: 1_000_000, startUs: 0 },
			signal: new AbortController().signal,
			source: new Blob(["video"], { type: "video/mp4" }),
		});

		expect(mediabunnyMock.registerMp3Encoder).toHaveBeenCalledTimes(1);
		expect(mediabunnyMock.conversions).toHaveLength(0);
		expect(mediabunnyMock.audioBufferSources).toHaveLength(1);
		expect(mediabunnyMock.audioBufferSources[0]?.add).toHaveBeenCalledTimes(2);
		expect(mediabunnyMock.audioBufferSources[0]?.close).toHaveBeenCalledOnce();
		expect(mediabunnyMock.outputs[0]?.setMetadataTags).toHaveBeenCalledWith({
			title: "Interview",
		});
		expect(result.blob.type).toBe("audio/mpeg");

		const metadata = createGeneratedMediaMetadata({
			asset: audioOnlyReadyAsset,
			blob: result.blob,
			outputSettings: {
				...createDefaultOutputSettings(audioOnlyReadyAsset),
				audioCodec: { codec: "mp3", kind: "documented-codec" },
				container: { container: "mp3", kind: "documented-container" },
			},
			resolvedOutput: mp3Output.plan,
			selection: { endUs: 1_000_000, startUs: 0 },
		});
		expect(metadata.fileName).toBe("voiceover-export.mp3");
		expect(metadata.mimeType).toBe("audio/mpeg");
		expect(metadata.resolvedOutput.videoCodec).toBeNull();
	});

	it("discards video and validates audio-only stream-copy Conversion without requiring a video track", async () => {
		browserAudioMixMock.canStreamCopySingleAudioTrack.mockResolvedValue({
			id: "audio-1",
		});
		mediabunnyMock.conversionInitOverride = () => ({
			isValid: true,
			utilizedTracks: [{ type: "audio" }],
		});
		const m4aOutput = resolveOutputPlan({
			asset: audioOnlyReadyAsset,
			audioMix: includedAudioMix,
			outputSettings: createDefaultOutputSettings(audioOnlyReadyAsset),
			support: MEDIABUNNY_OUTPUT_SUPPORT,
		});
		if (m4aOutput.kind === "invalid") throw new Error(m4aOutput.error);

		const result = await browserDefaultExportRunner.run({
			audioMix: includedAudioMix,
			onProgress: vi.fn(),
			resolvedOutput: m4aOutput.plan,
			selection: { endUs: 1_000_000, startUs: 0 },
			signal: new AbortController().signal,
			source: new Blob(["audio"], { type: "audio/mp4" }),
		});

		expect(mediabunnyMock.conversions).toHaveLength(1);
		expect(mediabunnyMock.conversions[0]?.config.video).toEqual({
			discard: true,
		});
		expect(result.blob.type).toBe("audio/mp4");
	});
});

function createMockAudioStream(
	windows: Array<{
		audioBuffer: AudioBuffer;
		endOutputSeconds: number;
		startOutputSeconds: number;
	}>,
) {
	let index = 0;
	return {
		dispose: vi.fn(async () => {}),
		durationSeconds: windows.at(-1)?.endOutputSeconds ?? 1,
		outputChannels: 2,
		readNextWindow: vi.fn(async () => windows[index++] ?? null),
		sampleRate: 48_000,
		windowCount: windows.length,
	};
}

type MockFn = ReturnType<typeof vi.fn>;

type MockInput = {
	dispose: MockFn;
	getFormat: MockFn;
	getMetadataTags: MockFn;
};

type MockOutput = {
	addAudioTrack: MockFn;
	addVideoTrack: MockFn;
	cancel: MockFn;
	finalize: MockFn;
	format: MockOutputFormat;
	setMetadataTags: MockFn;
	start: MockFn;
	target: {
		buffer: ArrayBuffer | null;
	};
};

type MockOutputFormat = {
	fileExtension: string;
	mimeType: string;
};

type MockConversion = {
	cancel: MockFn;
	config: MockConversionConfig;
	discardedTracks: Array<{
		reason: string;
		track: { type: string };
		trackOptions?: { codec?: string };
	}>;
	execute: MockFn;
	isValid: boolean;
	onProgress?: (completedRatio: number) => void;
	resolvedVideo: Record<string, unknown>;
	utilizedTracks: Array<{ type: string }>;
};

type MockConversionConfig = {
	audio?: unknown;
	composable?: boolean;
	copy?: unknown;
	output: MockOutput;
	video:
		| Record<string, unknown>
		| ((track: unknown, index: number) => Record<string, unknown>);
};

type MockAudioBufferSource = {
	add: MockFn;
	close: MockFn;
	options: unknown;
};

function createExportRequest({
	audioMix = videoOnlyAudioMix,
	onProgress = vi.fn(),
	outputSettings = createDefaultOutputSettings(),
	signal = new AbortController().signal,
}: {
	audioMix?: AudioMix;
	onProgress?: (progress: ExportProgress) => void;
	outputSettings?: OutputSettings;
	signal?: AbortSignal;
} = {}): DefaultExportRunnerRequest {
	const output = resolveOutputPlan({
		asset: readyAsset,
		audioMix,
		outputSettings,
		support: MEDIABUNNY_OUTPUT_SUPPORT,
	});
	if (output.kind === "invalid") throw new Error(output.error);
	return {
		audioMix,
		onProgress,
		resolvedOutput: output.plan,
		selection: {
			endUs: 1_000_000,
			startUs: 0,
		},
		signal,
		source: new Blob(["video"], { type: "video/mp4" }),
	};
}

const readyAsset = {
	durationUs: 1_000_000,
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
	id: "asset-export-cleanup",
	label: "cleanup.mp4",
	provenance: {
		fileName: "cleanup.mp4",
		mimeType: "video/mp4",
		sizeBytes: 5,
	},
	tracks: {
		audio: [
			{
				codec: "aac",
				id: "audio-1",
				kind: "audio",
			},
		],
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
} satisfies ReadyMediaAsset;

const audioOnlyReadyAsset = {
	durationUs: 1_000_000,
	frameTiming: {
		analysis: null,
		fps: 30,
		frameDurationUs: 33_333,
		reason: "Audio-only media asset.",
		source: "estimated",
	},
	id: "asset-audio-only",
	label: "voiceover.wav",
	provenance: {
		fileName: "voiceover.wav",
		mimeType: "audio/wav",
		sizeBytes: 1024,
	},
	tracks: {
		audio: [
			{
				codec: "aac",
				id: "audio-1",
				kind: "audio",
			},
		],
		video: [],
	},
} satisfies ReadyMediaAsset;

const videoOnlyAudioMix = {
	finalPeakGuardDb: -1,
	outputChannels: 2,
	tracks: {},
} as const;

const includedAudioMix = {
	finalPeakGuardDb: -1,
	outputChannels: 2,
	tracks: {
		"audio-1": {
			channelMode: "preserve",
			include: true,
			trackId: "audio-1",
			volumePercent: 100,
		},
	},
} as const;
