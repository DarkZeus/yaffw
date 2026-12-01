import {
	MkvOutputFormat,
	MovOutputFormat,
	Mp4OutputFormat,
	MpegTsOutputFormat,
	type OutputFormat,
	WebMOutputFormat,
} from "mediabunny";
import type {
	BrowserLocalOutputSupport,
	DocumentedOutputContainer,
} from "@/editor-core/output-settings";
import {
	AUDIO_ONLY_FORMATS,
	type AudioOnlyFormatDescriptor,
	getAudioOnlyFormat,
	isAudioOnlyFormatId,
} from "./mediabunny-audio-encoders";

type DocumentedVideoFormat = {
	create: (options: { fastStart?: boolean }) => OutputFormat;
	id: string;
	label: string;
};

const DOCUMENTED_VIDEO_FORMATS: DocumentedVideoFormat[] = [
	// Standalone video files that can become one Generated media artifact.
	// Segmented CMAF/HLS outputs have different product models.
	{
		create: ({ fastStart }) =>
			new Mp4OutputFormat(fastStart ? { fastStart: "in-memory" } : undefined),
		id: "mp4",
		label: "MP4",
	},
	{
		create: ({ fastStart }) =>
			new MovOutputFormat(fastStart ? { fastStart: "in-memory" } : undefined),
		id: "mov",
		label: "MOV",
	},
	{ create: () => new MkvOutputFormat(), id: "mkv", label: "Matroska (MKV)" },
	{ create: () => new WebMOutputFormat(), id: "webm", label: "WebM" },
	{
		create: () => new MpegTsOutputFormat(),
		id: "mpeg-ts",
		label: "MPEG transport stream",
	},
];

export const MEDIABUNNY_OUTPUT_SUPPORT: BrowserLocalOutputSupport = {
	containers: [
		...DOCUMENTED_VIDEO_FORMATS.map(toDocumentedOutputContainer),
		...AUDIO_ONLY_FORMATS.map(toAudioOnlyDocumentedOutputContainer),
	],
};

export function createMediabunnyOutputFormat(
	containerId: string,
	options: { fastStart?: boolean } = {},
): OutputFormat {
	if (isAudioOnlyFormatId(containerId)) {
		return getAudioOnlyFormat(containerId).createOutputFormat(options);
	}
	const entry = DOCUMENTED_VIDEO_FORMATS.find(({ id }) => id === containerId);
	if (!entry) {
		throw new Error(
			`The selected ${containerId} container has no browser-local output adapter.`,
		);
	}
	return entry.create(options);
}

function toDocumentedOutputContainer({
	create,
	id,
	label,
}: DocumentedVideoFormat): DocumentedOutputContainer {
	const format = create({});
	return {
		audioCodecs: format.getSupportedAudioCodecs(),
		fileExtension: format.fileExtension,
		id,
		label,
		mimeType: format.mimeType,
		videoCodecs: format.getSupportedVideoCodecs(),
	};
}

function toAudioOnlyDocumentedOutputContainer(
	descriptor: AudioOnlyFormatDescriptor,
): DocumentedOutputContainer {
	return {
		audioCodecs: [...descriptor.audioCodecs],
		fileExtension: descriptor.fileExtension,
		id: descriptor.id,
		label: descriptor.label,
		mimeType: descriptor.mimeType,
		videoCodecs: [],
	};
}
