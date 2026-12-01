import { beforeEach, describe, expect, it, vi } from "vitest";

const mediabunnyMock = vi.hoisted(() => ({
	audioBufferSources: [] as MockAudioBufferSource[],
	canEncodeAudio: vi.fn(async (_codec: string) => true),
	createdFormats: [] as Array<{ kind: string; options?: unknown }>,
	outputs: [] as MockOutput[],
	registerMp3Encoder: vi.fn(),
	sourceAddOverride: undefined as
		| ((source: MockAudioBufferSource, buffer: AudioBuffer) => Promise<void>)
		| undefined,
}));

vi.mock("@mediabunny/mp3-encoder", () => ({
	registerMp3Encoder: mediabunnyMock.registerMp3Encoder,
}));

vi.mock("mediabunny", () => {
	function makeFormatClass(
		kind: string,
		fileExtension: string,
		mimeType: string,
		audioCodecs: string[],
		videoCodecs: string[] = [],
	) {
		return class MockFormat {
			readonly fileExtension = fileExtension;
			readonly mimeType = mimeType;
			readonly options: unknown;

			constructor(options?: unknown) {
				this.options = options;
				mediabunnyMock.createdFormats.push({ kind, options });
			}

			getSupportedAudioCodecs() {
				return [...audioCodecs];
			}

			getSupportedVideoCodecs() {
				return [...videoCodecs];
			}
		};
	}

	class BufferTarget {
		buffer: ArrayBuffer | null = null;
	}

	class AudioBufferSource {
		readonly add = vi.fn(async (buffer: AudioBuffer) => {
			if (mediabunnyMock.sourceAddOverride) {
				await mediabunnyMock.sourceAddOverride(this, buffer);
			}
		});
		readonly close = vi.fn();
		readonly options: { codec: string; quality?: unknown };

		constructor(options: { codec: string; quality?: unknown }) {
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

	class Output {
		readonly addAudioTrack = vi.fn();
		readonly cancel = vi.fn(async () => {});
		readonly finalize = vi.fn(async () => {
			this.target.buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		});
		readonly format: unknown;
		readonly start = vi.fn(async () => {});
		readonly target: BufferTarget;

		constructor({ format, target }: { format: unknown; target: BufferTarget }) {
			this.format = format;
			this.target = target;
			mediabunnyMock.outputs.push(this);
		}
	}

	return {
		AdtsOutputFormat: makeFormatClass("adts", ".aac", "audio/aac", ["aac"]),
		AudioBufferSource,
		BufferTarget,
		FlacOutputFormat: makeFormatClass("flac", ".flac", "audio/flac", ["flac"]),
		MkvOutputFormat: makeFormatClass(
			"mkv",
			".mkv",
			"video/x-matroska",
			["aac", "opus"],
			["avc", "vp9"],
		),
		MovOutputFormat: makeFormatClass(
			"mov",
			".mov",
			"video/quicktime",
			["aac"],
			["avc"],
		),
		Mp3OutputFormat: makeFormatClass("mp3", ".mp3", "audio/mpeg", ["mp3"]),
		Mp4OutputFormat: makeFormatClass(
			"mp4",
			".mp4",
			"video/mp4",
			["aac", "mp3"],
			["avc", "hevc"],
		),
		MpegTsOutputFormat: makeFormatClass(
			"mpeg-ts",
			".ts",
			"video/MP2T",
			["aac"],
			["avc"],
		),
		OggOutputFormat: makeFormatClass("ogg", ".ogg", "application/ogg", [
			"opus",
		]),
		Output,
		Quality,
		WavOutputFormat: makeFormatClass("wav", ".wav", "audio/wav", [
			"pcm-s16",
			"pcm-s24",
			"pcm-f32",
		]),
		WebMOutputFormat: makeFormatClass(
			"webm",
			".webm",
			"video/webm",
			["opus"],
			["vp9"],
		),
		canEncodeAudio: mediabunnyMock.canEncodeAudio,
	};
});

import {
	AUDIO_ONLY_FORMATS,
	AUDIO_ONLY_FORMAT_IDS,
	createAudioOnlyOutput,
	encodeAudioStream,
	ensureMp3EncoderRegistered,
	isLosslessOrUncompressedAudioCodec,
	isNonTimestampedAudioContainer,
	resetMp3EncoderRegistrationForTesting,
} from "../adapters/mediabunny-audio-encoders";
import {
	MEDIABUNNY_OUTPUT_SUPPORT,
	createMediabunnyOutputFormat,
} from "../adapters/mediabunny-output-support";

type MockAudioBufferSource = {
	add: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	options: { codec: string; quality?: unknown };
};

type MockOutput = {
	addAudioTrack: ReturnType<typeof vi.fn>;
	cancel: ReturnType<typeof vi.fn>;
	finalize: ReturnType<typeof vi.fn>;
	format: unknown;
	start: ReturnType<typeof vi.fn>;
	target: { buffer: ArrayBuffer | null };
};

beforeEach(() => {
	resetMp3EncoderRegistrationForTesting();
	mediabunnyMock.audioBufferSources = [];
	mediabunnyMock.canEncodeAudio.mockReset();
	mediabunnyMock.canEncodeAudio.mockResolvedValue(true);
	mediabunnyMock.createdFormats = [];
	mediabunnyMock.outputs = [];
	mediabunnyMock.registerMp3Encoder.mockReset();
	mediabunnyMock.sourceAddOverride = undefined;
});

describe("mediabunny-audio-encoders", () => {
	it("exposes all 6 audio-only containers with accurate metadata and codecs", () => {
		expect(AUDIO_ONLY_FORMAT_IDS).toEqual([
			"m4a",
			"wav",
			"mp3",
			"flac",
			"ogg",
			"adts",
		]);
		expect(
			AUDIO_ONLY_FORMATS.map(
				({ id, fileExtension, mimeType, audioCodecs }) => ({
					id,
					fileExtension,
					mimeType,
					audioCodecs,
				}),
			),
		).toEqual([
			{
				id: "m4a",
				fileExtension: ".m4a",
				mimeType: "audio/mp4",
				audioCodecs: ["aac"],
			},
			{
				id: "wav",
				fileExtension: ".wav",
				mimeType: "audio/wav",
				audioCodecs: ["pcm-s16", "pcm-s24", "pcm-f32"],
			},
			{
				id: "mp3",
				fileExtension: ".mp3",
				mimeType: "audio/mpeg",
				audioCodecs: ["mp3"],
			},
			{
				id: "flac",
				fileExtension: ".flac",
				mimeType: "audio/flac",
				audioCodecs: ["flac"],
			},
			{
				id: "ogg",
				fileExtension: ".ogg",
				mimeType: "audio/ogg",
				audioCodecs: ["opus"],
			},
			{
				id: "adts",
				fileExtension: ".aac",
				mimeType: "audio/aac",
				audioCodecs: ["aac"],
			},
		]);

		for (const id of AUDIO_ONLY_FORMAT_IDS) {
			const container = MEDIABUNNY_OUTPUT_SUPPORT.containers.find(
				(entry) => entry.id === id,
			);
			expect(container).toBeDefined();
			expect(container?.videoCodecs).toEqual([]);
			createMediabunnyOutputFormat(id, { fastStart: true });
		}
		expect(mediabunnyMock.createdFormats.map((entry) => entry.kind)).toEqual([
			"mp4",
			"wav",
			"mp3",
			"flac",
			"ogg",
			"adts",
		]);
		expect(mediabunnyMock.createdFormats[0]?.options).toEqual({
			fastStart: "in-memory",
		});

		expect(isNonTimestampedAudioContainer("wav")).toBe(true);
		expect(isNonTimestampedAudioContainer("mp3")).toBe(true);
		expect(isNonTimestampedAudioContainer("flac")).toBe(true);
		expect(isNonTimestampedAudioContainer("adts")).toBe(true);
		expect(isNonTimestampedAudioContainer("m4a")).toBe(false);
		expect(isNonTimestampedAudioContainer("ogg")).toBe(false);
		expect(isLosslessOrUncompressedAudioCodec("pcm-s24")).toBe(true);
		expect(isLosslessOrUncompressedAudioCodec("flac")).toBe(true);
		expect(isLosslessOrUncompressedAudioCodec("mp3")).toBe(false);
	});

	it("skips @mediabunny/mp3-encoder registration when canEncodeAudio('mp3') is already true", async () => {
		mediabunnyMock.canEncodeAudio.mockResolvedValueOnce(true);

		await ensureMp3EncoderRegistered();
		await ensureMp3EncoderRegistered();

		expect(mediabunnyMock.canEncodeAudio).toHaveBeenCalledTimes(1);
		expect(mediabunnyMock.canEncodeAudio).toHaveBeenCalledWith("mp3");
		expect(mediabunnyMock.registerMp3Encoder).not.toHaveBeenCalled();
	});

	it("lazily registers @mediabunny/mp3-encoder once across concurrent calls when native MP3 is unavailable", async () => {
		mediabunnyMock.canEncodeAudio.mockResolvedValue(false);

		await Promise.all([
			ensureMp3EncoderRegistered(),
			ensureMp3EncoderRegistered(),
		]);
		await ensureMp3EncoderRegistered();

		expect(mediabunnyMock.canEncodeAudio).toHaveBeenCalledTimes(1);
		expect(mediabunnyMock.registerMp3Encoder).toHaveBeenCalledTimes(1);
	});

	it("retries MP3 encoder registration after an earlier failure", async () => {
		mediabunnyMock.canEncodeAudio
			.mockRejectedValueOnce(new Error("Temporary failure"))
			.mockResolvedValueOnce(false);

		await expect(ensureMp3EncoderRegistered()).rejects.toThrow(
			"Temporary failure",
		);
		await ensureMp3EncoderRegistered();

		expect(mediabunnyMock.registerMp3Encoder).toHaveBeenCalledTimes(1);
	});

	it("streams AudioBuffer chunks into any format and omits quality for lossless/PCM codecs", async () => {
		mediabunnyMock.canEncodeAudio.mockResolvedValue(false);
		const encodedIndices: number[] = [];
		const chunks = [
			{ id: "chunk-0" } as unknown as AudioBuffer,
			{ id: "chunk-1" } as unknown as AudioBuffer,
		];

		const mp3Result = await encodeAudioStream({
			bitrateBps: 256_000,
			chunks,
			formatId: "mp3",
			onChunkEncoded: (index) => encodedIndices.push(index),
		});

		expect(mediabunnyMock.registerMp3Encoder).toHaveBeenCalledTimes(1);
		expect(encodedIndices).toEqual([0, 1]);
		expect(mp3Result.fileExtension).toBe(".mp3");
		expect(mp3Result.mimeType).toBe("audio/mpeg");
		expect(mp3Result.blob.type).toBe("audio/mpeg");
		expect(mediabunnyMock.audioBufferSources[0]?.options).toEqual({
			codec: "mp3",
			quality: { options: { bitrate: 256_000 } },
		});
		expect(mediabunnyMock.audioBufferSources[0]?.add).toHaveBeenCalledTimes(2);
		expect(mediabunnyMock.audioBufferSources[0]?.close).toHaveBeenCalledOnce();

		const wavResult = await encodeAudioStream({
			bitrateBps: 320_000,
			chunks: [chunks[0]],
			codec: "pcm-s24",
			formatId: "wav",
		});

		expect(wavResult.codec).toBe("pcm-s24");
		expect(wavResult.mimeType).toBe("audio/wav");
		expect(mediabunnyMock.audioBufferSources[1]?.options).toEqual({
			codec: "pcm-s24",
		});
	});

	it("cancels Output and closes AudioBufferSource when encodeAudioStream is aborted", async () => {
		const controller = new AbortController();
		async function* chunks() {
			yield { id: "chunk-0" } as unknown as AudioBuffer;
			controller.abort();
			yield { id: "chunk-1" } as unknown as AudioBuffer;
		}

		await expect(
			encodeAudioStream({
				chunks: chunks(),
				formatId: "ogg",
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ name: "AbortError" });

		expect(mediabunnyMock.audioBufferSources[0]?.close).toHaveBeenCalledOnce();
		expect(mediabunnyMock.outputs[0]?.cancel).toHaveBeenCalledOnce();
	});

	it("rejects incompatible codec selection in createAudioOnlyOutput", async () => {
		await expect(
			createAudioOnlyOutput({
				codec: "opus",
				formatId: "wav",
			}),
		).rejects.toThrow("Codec 'opus' is not supported for WAV (PCM).");
	});
});
