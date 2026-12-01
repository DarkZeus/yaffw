import {
	AdtsOutputFormat,
	AudioBufferSource,
	type AudioCodec,
	BufferTarget,
	FlacOutputFormat,
	Mp3OutputFormat,
	Mp4OutputFormat,
	OggOutputFormat,
	Output,
	type OutputFormat,
	Quality,
	WavOutputFormat,
	canEncodeAudio,
} from "mediabunny";

export const AUDIO_ONLY_FORMAT_IDS = [
	"m4a",
	"wav",
	"mp3",
	"flac",
	"ogg",
	"adts",
] as const;

export type AudioOnlyFormatId = (typeof AUDIO_ONLY_FORMAT_IDS)[number];

export type AudioOnlyFormatDescriptor = {
	readonly audioCodecs: readonly AudioCodec[];
	readonly createOutputFormat: (options?: {
		fastStart?: boolean;
	}) => OutputFormat;
	readonly defaultBitrateKbps?: number;
	readonly defaultCodec: AudioCodec;
	readonly fileExtension: string;
	readonly id: AudioOnlyFormatId;
	readonly label: string;
	readonly lossless: boolean;
	readonly mimeType: string;
	readonly recommendedBitratesKbps: readonly number[];
	readonly supportsBitrate: boolean;
	readonly supportsTimestampedMediaData: boolean;
};

export const AUDIO_ONLY_FORMATS: readonly AudioOnlyFormatDescriptor[] = [
	{
		audioCodecs: ["aac"],
		createOutputFormat: ({ fastStart } = {}) =>
			new Mp4OutputFormat(fastStart ? { fastStart: "in-memory" } : undefined),
		defaultBitrateKbps: 192,
		defaultCodec: "aac",
		fileExtension: ".m4a",
		id: "m4a",
		label: "M4A (AAC)",
		lossless: false,
		mimeType: "audio/mp4",
		recommendedBitratesKbps: [128, 192, 256, 320],
		supportsBitrate: true,
		supportsTimestampedMediaData: true,
	},
	{
		audioCodecs: ["pcm-s16", "pcm-s24", "pcm-f32"],
		createOutputFormat: () => new WavOutputFormat(),
		defaultCodec: "pcm-s16",
		fileExtension: ".wav",
		id: "wav",
		label: "WAV (PCM)",
		lossless: true,
		mimeType: "audio/wav",
		recommendedBitratesKbps: [],
		supportsBitrate: false,
		supportsTimestampedMediaData: false,
	},
	{
		audioCodecs: ["mp3"],
		createOutputFormat: () => new Mp3OutputFormat(),
		defaultBitrateKbps: 192,
		defaultCodec: "mp3",
		fileExtension: ".mp3",
		id: "mp3",
		label: "MP3",
		lossless: false,
		mimeType: "audio/mpeg",
		recommendedBitratesKbps: [128, 192, 256, 320],
		supportsBitrate: true,
		supportsTimestampedMediaData: false,
	},
	{
		audioCodecs: ["flac"],
		createOutputFormat: () => new FlacOutputFormat(),
		defaultCodec: "flac",
		fileExtension: ".flac",
		id: "flac",
		label: "FLAC",
		lossless: true,
		mimeType: "audio/flac",
		recommendedBitratesKbps: [],
		supportsBitrate: false,
		supportsTimestampedMediaData: false,
	},
	{
		audioCodecs: ["opus"],
		createOutputFormat: () => new OggOutputFormat(),
		defaultBitrateKbps: 160,
		defaultCodec: "opus",
		fileExtension: ".ogg",
		id: "ogg",
		label: "OGG (Opus)",
		lossless: false,
		mimeType: "audio/ogg",
		recommendedBitratesKbps: [96, 128, 192, 256],
		supportsBitrate: true,
		supportsTimestampedMediaData: true,
	},
	{
		audioCodecs: ["aac"],
		createOutputFormat: () => new AdtsOutputFormat(),
		defaultBitrateKbps: 192,
		defaultCodec: "aac",
		fileExtension: ".aac",
		id: "adts",
		label: "AAC (ADTS)",
		lossless: false,
		mimeType: "audio/aac",
		recommendedBitratesKbps: [128, 192, 256, 320],
		supportsBitrate: true,
		supportsTimestampedMediaData: false,
	},
];

export const AUDIO_ONLY_FORMATS_BY_ID: Readonly<
	Record<AudioOnlyFormatId, AudioOnlyFormatDescriptor>
> = Object.fromEntries(
	AUDIO_ONLY_FORMATS.map((descriptor) => [descriptor.id, descriptor]),
) as Record<AudioOnlyFormatId, AudioOnlyFormatDescriptor>;

const LOSSLESS_OR_UNCOMPRESSED_AUDIO_CODECS = new Set<string>([
	"flac",
	"truehd",
	"ulaw",
	"alaw",
]);

const NON_TIMESTAMPED_AUDIO_CONTAINER_IDS = new Set<string>(
	AUDIO_ONLY_FORMATS.filter(
		(descriptor) => !descriptor.supportsTimestampedMediaData,
	).map((descriptor) => descriptor.id),
);

let mp3EncoderRegistrationPromise: Promise<void> | null = null;

export function isAudioOnlyFormatId(id: string): id is AudioOnlyFormatId {
	return Object.hasOwn(AUDIO_ONLY_FORMATS_BY_ID, id);
}

export function getAudioOnlyFormat(
	formatId: AudioOnlyFormatId,
): AudioOnlyFormatDescriptor {
	return AUDIO_ONLY_FORMATS_BY_ID[formatId];
}

export function isNonTimestampedAudioContainer(containerId: string): boolean {
	return NON_TIMESTAMPED_AUDIO_CONTAINER_IDS.has(containerId);
}

export function isLosslessOrUncompressedAudioCodec(codec: string): boolean {
	const normalized = codec.trim().toLowerCase();
	return (
		LOSSLESS_OR_UNCOMPRESSED_AUDIO_CODECS.has(normalized) ||
		normalized.startsWith("pcm-")
	);
}

export function ensureMp3EncoderRegistered(): Promise<void> {
	if (!mp3EncoderRegistrationPromise) {
		mp3EncoderRegistrationPromise = (async () => {
			if (await canEncodeAudio("mp3")) {
				return;
			}
			const { registerMp3Encoder } = await import("@mediabunny/mp3-encoder");
			registerMp3Encoder();
		})().catch((error) => {
			mp3EncoderRegistrationPromise = null;
			throw error;
		});
	}

	return mp3EncoderRegistrationPromise;
}

export async function ensureAudioCodecRegistered(
	codec: string | undefined | null,
): Promise<void> {
	if (!codec) {
		return;
	}

	if (codec.trim().toLowerCase() === "mp3") {
		await ensureMp3EncoderRegistered();
	}
}

export function resetMp3EncoderRegistrationForTesting() {
	mp3EncoderRegistrationPromise = null;
}

export type CreateAudioOnlyOutputOptions = {
	bitrateBps?: number;
	codec?: AudioCodec;
	fastStart?: boolean;
	formatId: AudioOnlyFormatId;
	quality?: Quality;
	trackName?: string;
};

export type AudioOnlyOutputHandle = {
	readonly addBuffer: (buffer: AudioBuffer) => Promise<void>;
	readonly audioSource: AudioBufferSource;
	readonly cancel: () => Promise<void>;
	readonly codec: AudioCodec;
	readonly descriptor: AudioOnlyFormatDescriptor;
	readonly finalize: () => Promise<Blob>;
	readonly output: Output<OutputFormat, BufferTarget>;
	readonly start: () => Promise<void>;
	readonly target: BufferTarget;
};

export async function createAudioOnlyOutput({
	bitrateBps,
	codec,
	fastStart = true,
	formatId,
	quality,
	trackName = "Audio mix",
}: CreateAudioOnlyOutputOptions): Promise<AudioOnlyOutputHandle> {
	const descriptor = getAudioOnlyFormat(formatId);
	const resolvedCodec = codec ?? descriptor.defaultCodec;
	if (!descriptor.audioCodecs.includes(resolvedCodec)) {
		throw new Error(
			`Codec '${resolvedCodec}' is not supported for ${descriptor.label}.`,
		);
	}

	await ensureAudioCodecRegistered(resolvedCodec);

	const resolvedQuality = resolveAudioOnlyOutputQuality({
		bitrateBps,
		codec: resolvedCodec,
		descriptor,
		quality,
	});
	const target = new BufferTarget();
	const output = new Output({
		format: descriptor.createOutputFormat({ fastStart }),
		target,
	});
	const audioSource = new AudioBufferSource({
		codec: resolvedCodec,
		...(resolvedQuality === undefined ? {} : { quality: resolvedQuality }),
	});
	output.addAudioTrack(audioSource, { name: trackName });

	let sourceClosed = false;
	let settled = false;

	function closeSource() {
		if (sourceClosed) {
			return;
		}
		sourceClosed = true;
		audioSource.close();
	}

	return {
		async addBuffer(buffer: AudioBuffer) {
			await audioSource.add(buffer);
		},
		audioSource,
		async cancel() {
			closeSource();
			if (settled) {
				return;
			}
			settled = true;
			await output.cancel();
		},
		codec: resolvedCodec,
		descriptor,
		async finalize() {
			closeSource();
			await output.finalize();
			settled = true;
			if (!target.buffer) {
				throw new Error(
					`${descriptor.label} export finished without producing audio data.`,
				);
			}
			return new Blob([target.buffer], { type: descriptor.mimeType });
		},
		output,
		async start() {
			await output.start();
		},
		target,
	};
}

export type EncodeAudioStreamOptions = CreateAudioOnlyOutputOptions & {
	chunks: AsyncIterable<AudioBuffer> | Iterable<AudioBuffer>;
	onChunkEncoded?: (chunkIndex: number) => void;
	signal?: AbortSignal;
};

export type EncodeAudioStreamResult = {
	blob: Blob;
	codec: AudioCodec;
	fileExtension: string;
	formatId: AudioOnlyFormatId;
	mimeType: string;
};

export async function encodeAudioStream({
	chunks,
	onChunkEncoded,
	signal,
	...outputOptions
}: EncodeAudioStreamOptions): Promise<EncodeAudioStreamResult> {
	throwIfAborted(signal);
	const handle = await createAudioOnlyOutput(outputOptions);
	try {
		throwIfAborted(signal);
		await handle.start();
		let chunkIndex = 0;
		for await (const chunk of chunks) {
			throwIfAborted(signal);
			await handle.addBuffer(chunk);
			throwIfAborted(signal);
			onChunkEncoded?.(chunkIndex);
			chunkIndex += 1;
		}
		throwIfAborted(signal);
		const blob = await handle.finalize();
		throwIfAborted(signal);
		return {
			blob,
			codec: handle.codec,
			fileExtension: handle.descriptor.fileExtension,
			formatId: handle.descriptor.id,
			mimeType: handle.descriptor.mimeType,
		};
	} catch (error) {
		await handle.cancel().catch(() => {});
		throw error;
	}
}

function resolveAudioOnlyOutputQuality({
	bitrateBps,
	codec,
	descriptor,
	quality,
}: {
	bitrateBps?: number;
	codec: AudioCodec;
	descriptor: AudioOnlyFormatDescriptor;
	quality?: Quality;
}): Quality | undefined {
	if (isLosslessOrUncompressedAudioCodec(codec)) {
		return undefined;
	}
	if (quality !== undefined) {
		return quality;
	}
	if (
		bitrateBps !== undefined &&
		Number.isFinite(bitrateBps) &&
		bitrateBps > 0
	) {
		return new Quality({ bitrate: Math.round(bitrateBps) });
	}
	if (descriptor.defaultBitrateKbps !== undefined) {
		return new Quality({ bitrate: descriptor.defaultBitrateKbps * 1_000 });
	}
	return new Quality("high");
}

function throwIfAborted(signal?: AbortSignal) {
	if (!signal?.aborted) {
		return;
	}
	const error = new Error("Audio export was cancelled.");
	error.name = "AbortError";
	throw error;
}
