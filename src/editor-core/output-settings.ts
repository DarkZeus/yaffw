import {
	createAudioMixPlan,
	includedAudioMixPlanTracks,
} from "./audio-mix-plan";
import {
	type AudioMix,
	DEFAULT_AUDIO_ONLY_OUTPUT_PROFILE,
	DEFAULT_OUTPUT_PROFILE,
	type OutputQualitySetting,
	type OutputResolutionSetting,
	type OutputSettings,
	type OutputSubjectiveQuality,
	type ReadyMediaAsset,
	type ResolvedOutputPlan,
	isAudioOnlyAsset,
} from "./model";

const DOWNSCALE_HEIGHTS = [1440, 1080, 720, 480, 360] as const;

export const OUTPUT_SUBJECTIVE_QUALITY_CHOICES: ReadonlyArray<{
	label: string;
	value: OutputSubjectiveQuality;
}> = [
	{ label: "Very low", value: "very-low" },
	{ label: "Low", value: "low" },
	{ label: "Medium", value: "medium" },
	{ label: "High", value: "high" },
	{ label: "Very high", value: "very-high" },
];

const OUTPUT_SUBJECTIVE_QUALITIES = new Set<unknown>(
	OUTPUT_SUBJECTIVE_QUALITY_CHOICES.map(({ value }) => value),
);

export type ResolvedOutputQuality =
	| OutputQualitySetting
	| {
			error: string;
			kind: "invalid";
	  };

export function resolveOutputQuality({
	mediaKind,
	setting,
}: {
	mediaKind: "audio" | "video";
	setting: OutputQualitySetting;
}): ResolvedOutputQuality {
	if (setting.kind === "preserve-source") {
		return setting;
	}

	if (setting.kind === "subjective-quality") {
		return OUTPUT_SUBJECTIVE_QUALITIES.has(setting.quality)
			? setting
			: {
					error: `Select a documented Mediabunny Subjective quality for ${mediaKind}.`,
					kind: "invalid",
				};
	}

	if (isPositiveInteger(setting.bitrateBps)) {
		return setting;
	}

	return {
		error: `Enter a positive whole-number ${mediaKind} bitrate in bits per second.`,
		kind: "invalid",
	};
}

export function formatOutputQualitySetting(
	setting: OutputQualitySetting,
): string {
	if (setting.kind === "custom-bitrate") {
		return formatOutputBitrate(setting.bitrateBps);
	}

	if (setting.kind === "subjective-quality") {
		return (
			OUTPUT_SUBJECTIVE_QUALITY_CHOICES.find(
				({ value }) => value === setting.quality,
			)?.label ?? setting.quality
		);
	}

	return "Preserve source";
}

function formatOutputBitrate(bitrateBps: number): string {
	if (!Number.isFinite(bitrateBps)) {
		return "Invalid custom bitrate";
	}

	if (bitrateBps >= 1_000_000) {
		return `${(bitrateBps / 1_000_000).toFixed(1)} Mbps`;
	}

	return `${Math.round(bitrateBps / 1_000)} Kbps`;
}

export type OutputResolutionChoice = {
	label: string;
	setting: OutputResolutionSetting;
};

export type ResolvedOutputResolution =
	| {
			dimensions?: {
				height: number;
				width: number;
			};
			kind: "resolved";
	  }
	| {
			error: string;
			kind: "invalid";
	  };

export function resolveOutputResolution({
	asset,
	setting,
}: {
	asset: Pick<ReadyMediaAsset, "tracks">;
	setting: OutputResolutionSetting;
}): ResolvedOutputResolution {
	const source = sourceVideoDimensions(asset);

	if (setting.kind === "preserve-source") {
		return {
			dimensions: source,
			kind: "resolved",
		};
	}

	if (
		source &&
		Number.isInteger(setting.width) &&
		Number.isInteger(setting.height) &&
		setting.width > 0 &&
		setting.height > 0 &&
		setting.width <= source.width &&
		setting.height <= source.height
	) {
		const dimensions = {
			height: setting.height,
			width: setting.width,
		};

		return {
			dimensions,
			kind: "resolved",
		};
	}

	return {
		error:
			"Target output dimensions must be positive whole pixels no larger than the active source resolution.",
		kind: "invalid",
	};
}

export function getOutputResolutionChoices(
	asset: Pick<ReadyMediaAsset, "tracks">,
): OutputResolutionChoice[] {
	const source = sourceVideoDimensions(asset);
	const preserveSource: OutputResolutionChoice = {
		label: source
			? `Preserve source (${source.width}x${source.height})`
			: "Preserve source",
		setting: { kind: "preserve-source" },
	};

	if (!source) {
		return [preserveSource];
	}

	const isPortrait = source.height > source.width;
	const sourceShortEdge = isPortrait ? source.width : source.height;

	return [
		preserveSource,
		...DOWNSCALE_HEIGHTS.flatMap((targetShortEdge) => {
			if (targetShortEdge >= sourceShortEdge) {
				return [];
			}

			const width = isPortrait
				? targetShortEdge
				: roundToEven((targetShortEdge * source.width) / source.height);
			const height = isPortrait
				? roundToEven((targetShortEdge * source.height) / source.width)
				: targetShortEdge;
			if (
				width <= 0 ||
				height <= 0 ||
				width >= source.width ||
				height >= source.height
			) {
				return [];
			}

			return [
				{
					label: `${width}x${height}`,
					setting: {
						height,
						kind: "target-dimensions" as const,
						width,
					},
				},
			];
		}),
	];
}

export type DocumentedOutputContainer = {
	audioCodecs: string[];
	fileExtension: string;
	id: string;
	label: string;
	mimeType: string;
	videoCodecs: string[];
};

export function isAudioOnlyOutputContainer(
	container: Pick<DocumentedOutputContainer, "audioCodecs" | "videoCodecs">,
): boolean {
	return container.videoCodecs.length === 0 && container.audioCodecs.length > 0;
}

export type ResolvedOutputAudioProfile =
	| {
			audioCodec?: string;
			automaticReplacement?: {
				audioCodec: string;
				requestedCodec?: string;
			};
			container: DocumentedOutputContainer;
			includedTrackCount: number;
			kind: "resolved";
	  }
	| {
			error: string;
			kind: "invalid";
	  };

export function resolveOutputAudioProfile({
	asset,
	audioMix,
	outputSettings,
	support,
}: {
	asset: Pick<ReadyMediaAsset, "tracks">;
	audioMix: AudioMix;
	outputSettings: OutputSettings;
	support: BrowserLocalOutputSupport;
}): ResolvedOutputAudioProfile {
	const container = outputContainerForSetting(
		outputSettings.container,
		support,
		asset,
	);

	if (!container) {
		return {
			error: undocumentedOutputContainerMessage(
				outputSettings.container,
				asset,
			),
			kind: "invalid",
		};
	}

	const audioOnlyContainer = isAudioOnlyOutputContainer(container);
	const includedTrackIds = new Set(
		includedAudioMixPlanTracks(
			createAudioMixPlan({
				audioMix,
				trackIds: asset.tracks.audio.map(({ id }) => id),
			}),
		).map(({ trackId }) => trackId),
	);
	const includedTracks = asset.tracks.audio.filter(({ id }) =>
		includedTrackIds.has(id),
	);
	const sourceCodec = normalizeAudioCodec(includedTracks[0]?.codec);
	if (outputSettings.audioCodec.kind === "no-audio") {
		if (audioOnlyContainer) {
			return {
				error: `The selected ${container.label} container is audio-only and cannot be exported with No audio.`,
				kind: "invalid",
			};
		}

		return {
			audioCodec: undefined,
			container,
			includedTrackCount: 0,
			kind: "resolved",
		};
	}

	if (includedTracks.length === 0) {
		if (audioOnlyContainer) {
			return {
				error: `Include at least one audio track to export to the ${container.label} container.`,
				kind: "invalid",
			};
		}

		return {
			audioCodec: undefined,
			container,
			includedTrackCount: 0,
			kind: "resolved",
		};
	}

	const requestedCodec =
		outputSettings.audioCodec.kind === "default-output-profile"
			? audioOnlyContainer
				? container.audioCodecs.includes(
						DEFAULT_AUDIO_ONLY_OUTPUT_PROFILE.audioCodec,
					)
					? DEFAULT_AUDIO_ONLY_OUTPUT_PROFILE.audioCodec
					: container.audioCodecs[0]
				: DEFAULT_OUTPUT_PROFILE.audioCodec
			: outputSettings.audioCodec.kind === "documented-codec"
				? normalizeAudioCodec(outputSettings.audioCodec.codec)
				: sourceCodec;

	if (requestedCodec && container.audioCodecs.includes(requestedCodec)) {
		return {
			audioCodec: requestedCodec,
			container,
			includedTrackCount: includedTracks.length,
			kind: "resolved",
		};
	}

	if (outputSettings.audioCodec.kind === "preserve-source") {
		const replacementCodec = container.audioCodecs[0];
		if (replacementCodec) {
			return {
				audioCodec: replacementCodec,
				automaticReplacement: {
					audioCodec: replacementCodec,
					requestedCodec,
				},
				container,
				includedTrackCount: includedTracks.length,
				kind: "resolved",
			};
		}
	}

	return {
		error: `No documented audio codec can satisfy the selected ${container.label} container.`,
		kind: "invalid",
	};
}

export type BrowserLocalOutputSupport = {
	containers: DocumentedOutputContainer[];
};

export function outputContainerForSetting(
	setting: OutputSettings["container"],
	support: BrowserLocalOutputSupport,
	asset?: Pick<ReadyMediaAsset, "tracks">,
): DocumentedOutputContainer | undefined {
	const id = defaultOrSelectedContainerId(setting, asset);
	return support.containers.find((container) => container.id === id);
}

function defaultOrSelectedContainerId(
	setting: OutputSettings["container"],
	asset?: Pick<ReadyMediaAsset, "tracks">,
): string {
	if (setting.kind === "default-output-profile") {
		return asset && isAudioOnlyAsset(asset)
			? DEFAULT_AUDIO_ONLY_OUTPUT_PROFILE.container
			: DEFAULT_OUTPUT_PROFILE.container;
	}

	return setting.container;
}

function undocumentedOutputContainerMessage(
	setting: OutputSettings["container"],
	asset?: Pick<ReadyMediaAsset, "tracks">,
): string {
	const id = defaultOrSelectedContainerId(setting, asset);
	return `The selected ${id} container is not documented by the browser-local media writer.`;
}

export type ResolvedOutputPlanResult =
	| {
			kind: "resolved";
			plan: ResolvedOutputPlan;
	  }
	| {
			error: string;
			kind: "invalid";
	  };

export function resolveOutputPlan({
	asset,
	audioMix,
	outputSettings,
	support,
}: {
	asset: Pick<ReadyMediaAsset, "tracks">;
	audioMix: AudioMix;
	outputSettings: OutputSettings;
	support: BrowserLocalOutputSupport;
}): ResolvedOutputPlanResult {
	const video = resolveOutputVideoProfile({ asset, outputSettings, support });
	if (video.kind === "invalid") {
		return video;
	}

	const audio = resolveOutputAudioProfile({
		asset,
		audioMix,
		outputSettings,
		support,
	});
	if (audio.kind === "invalid") {
		return audio;
	}

	const audioOnlyOutput = video.videoCodec === null;
	let resolvedDimensions: { height: number; width: number } | undefined;

	if (!audioOnlyOutput) {
		const resolution = resolveOutputResolution({
			asset,
			setting: outputSettings.resolution,
		});
		if (resolution.kind === "invalid") {
			return resolution;
		}
		resolvedDimensions = resolution.dimensions;

		const videoQuality = resolveOutputQuality({
			mediaKind: "video",
			setting: outputSettings.videoQuality,
		});
		if (videoQuality.kind === "invalid") {
			return videoQuality;
		}
	}

	const audioQuality = resolveOutputQuality({
		mediaKind: "audio",
		setting: outputSettings.audioQuality,
	});
	if (audioQuality.kind === "invalid") {
		return audioQuality;
	}

	return {
		kind: "resolved",
		plan: {
			audioCodec: audio.audioCodec,
			audioQuality: { ...outputSettings.audioQuality },
			container: {
				fileExtension: video.container.fileExtension,
				id: video.container.id,
				label: video.container.label,
				mimeType: video.container.mimeType,
			},
			includedAudioTrackCount: audio.includedTrackCount,
			resolution: resolvedDimensions
				? { ...resolvedDimensions, kind: outputSettings.resolution.kind }
				: undefined,
			videoCodec: video.videoCodec,
			videoQuality: { ...outputSettings.videoQuality },
		},
	};
}

export type ResolveOutputVideoProfileOptions = {
	asset: Pick<ReadyMediaAsset, "tracks">;
	outputSettings: OutputSettings;
	support: BrowserLocalOutputSupport;
};

export type ResolvedOutputVideoProfile =
	| {
			automaticReplacement?: {
				requestedCodec?: string;
				videoCodec: string;
			};
			container: DocumentedOutputContainer;
			kind: "resolved";
			videoCodec: string | null;
	  }
	| {
			error: string;
			kind: "invalid";
	  };

export function resolveOutputVideoProfile({
	asset,
	outputSettings,
	support,
}: ResolveOutputVideoProfileOptions): ResolvedOutputVideoProfile {
	const container = outputContainerForSetting(
		outputSettings.container,
		support,
		asset,
	);

	if (!container) {
		return {
			error: undocumentedOutputContainerMessage(
				outputSettings.container,
				asset,
			),
			kind: "invalid",
		};
	}

	if (isAudioOnlyOutputContainer(container)) {
		return {
			container,
			kind: "resolved",
			videoCodec: null,
		};
	}

	if (isAudioOnlyAsset(asset)) {
		return {
			error: `Audio-only media cannot be exported to the ${container.label} video container. Select an audio-only container instead.`,
			kind: "invalid",
		};
	}

	const sourceCodec = normalizeVideoCodec(asset.tracks.video[0]?.codec);
	const requestedCodec =
		outputSettings.videoCodec.kind === "default-output-profile"
			? normalizeVideoCodec(DEFAULT_OUTPUT_PROFILE.videoCodec)
			: outputSettings.videoCodec.kind === "documented-codec"
				? normalizeVideoCodec(outputSettings.videoCodec.codec)
				: sourceCodec;

	if (requestedCodec && container.videoCodecs.includes(requestedCodec)) {
		return {
			container,
			kind: "resolved",
			videoCodec: requestedCodec,
		};
	}

	if (outputSettings.videoCodec.kind === "preserve-source") {
		const replacementCodec = container.videoCodecs[0];
		if (replacementCodec) {
			return {
				automaticReplacement: {
					requestedCodec,
					videoCodec: replacementCodec,
				},
				container,
				kind: "resolved",
				videoCodec: replacementCodec,
			};
		}
	}

	return {
		error: `No documented video codec can satisfy the selected ${container.label} container.`,
		kind: "invalid",
	};
}

const PRORES_FOURCCS = new Set([
	"ap4x",
	"ap4h",
	"apch",
	"apcn",
	"apcs",
	"apco",
]);
const DTS_FOURCCS = new Set(["dtsc", "dtsh", "dtsl", "dtse"]);

export function normalizeVideoCodec(
	codec: string | undefined,
): string | undefined {
	if (!codec) {
		return undefined;
	}

	const normalized = codec.trim().toLowerCase();

	if (
		normalized === "h264" ||
		normalized === "h.264" ||
		normalized.startsWith("avc1") ||
		normalized.startsWith("avc3")
	) {
		return "avc";
	}
	if (
		normalized === "h265" ||
		normalized === "h.265" ||
		normalized.startsWith("hvc1") ||
		normalized.startsWith("hev1")
	) {
		return "hevc";
	}
	if (normalized.startsWith("vp09")) {
		return "vp9";
	}
	if (normalized.startsWith("vp08")) {
		return "vp8";
	}
	if (normalized.startsWith("av01")) {
		return "av1";
	}
	if (PRORES_FOURCCS.has(normalized)) {
		return "prores";
	}

	return normalized;
}

export function normalizeAudioCodec(
	codec: string | undefined,
): string | undefined {
	if (!codec) {
		return undefined;
	}

	const normalized = codec.trim().toLowerCase();
	if (
		normalized === "mp3" ||
		normalized === "mp4a.69" ||
		normalized === "mp4a.6b"
	) {
		return "mp3";
	}
	if (normalized === "aac" || normalized.startsWith("mp4a")) {
		return "aac";
	}
	if (normalized === "ac-3" || normalized === "ac3") {
		return "ac3";
	}
	if (
		normalized === "ec-3" ||
		normalized === "e-ac-3" ||
		normalized === "eac3"
	) {
		return "eac3";
	}
	if (normalized === "dts" || DTS_FOURCCS.has(normalized)) {
		return "dts";
	}
	if (normalized === "mlpa" || normalized === "truehd") {
		return "truehd";
	}
	if (normalized === "pcm_s16le" || normalized === "pcm-s16") {
		return "pcm-s16";
	}
	if (normalized === "pcm_s24le" || normalized === "pcm-s24") {
		return "pcm-s24";
	}
	if (normalized === "pcm_f32le" || normalized === "pcm-f32") {
		return "pcm-f32";
	}

	return normalized;
}

function sourceVideoDimensions(
	asset: Pick<ReadyMediaAsset, "tracks">,
): { height: number; width: number } | undefined {
	const videoTrack = asset.tracks.video[0];

	if (
		!videoTrack ||
		!Number.isFinite(videoTrack.width) ||
		!Number.isFinite(videoTrack.height) ||
		(videoTrack.width ?? 0) <= 0 ||
		(videoTrack.height ?? 0) <= 0
	) {
		return undefined;
	}

	return {
		height: videoTrack.height as number,
		width: videoTrack.width as number,
	};
}

function roundToEven(value: number): number {
	return Math.max(2, Math.round(value / 2) * 2);
}

export function cloneOutputSettings(
	outputSettings: OutputSettings,
): OutputSettings {
	return {
		audioCodec: { ...outputSettings.audioCodec },
		audioQuality: { ...outputSettings.audioQuality },
		container: { ...outputSettings.container },
		resolution: { ...outputSettings.resolution },
		videoCodec: { ...outputSettings.videoCodec },
		videoQuality: { ...outputSettings.videoQuality },
	};
}

export function isOutputSettings(value: unknown): value is OutputSettings {
	return (
		isRecord(value) &&
		isContainerSetting(value.container) &&
		isCodecSetting(value.videoCodec) &&
		(isCodecSetting(value.audioCodec) ||
			(isRecord(value.audioCodec) && value.audioCodec.kind === "no-audio")) &&
		isResolutionSetting(value.resolution) &&
		isQualitySetting(value.videoQuality) &&
		isQualitySetting(value.audioQuality)
	);
}
function isContainerSetting(value: unknown): boolean {
	return (
		isRecord(value) &&
		(value.kind === "default-output-profile" ||
			(value.kind === "documented-container" &&
				typeof value.container === "string" &&
				value.container.length > 0))
	);
}
function isCodecSetting(value: unknown): boolean {
	return (
		isRecord(value) &&
		(value.kind === "default-output-profile" ||
			value.kind === "preserve-source" ||
			(value.kind === "documented-codec" &&
				typeof value.codec === "string" &&
				value.codec.length > 0))
	);
}
function isResolutionSetting(value: unknown): boolean {
	return (
		isRecord(value) &&
		(value.kind === "preserve-source" ||
			(value.kind === "target-dimensions" &&
				isPositiveInteger(value.width) &&
				isPositiveInteger(value.height)))
	);
}
function isQualitySetting(value: unknown): boolean {
	return (
		isRecord(value) &&
		(value.kind === "preserve-source" ||
			(value.kind === "subjective-quality" &&
				OUTPUT_SUBJECTIVE_QUALITIES.has(value.quality)) ||
			(value.kind === "custom-bitrate" && isPositiveInteger(value.bitrateBps)))
	);
}
function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatOutputCodec(codec: string | null | undefined): string {
	if (codec === null) {
		return "Audio only";
	}
	if (!codec) {
		return "Unknown source codec";
	}

	const normalized = codec.trim().toLowerCase();
	switch (normalized) {
		case "avc":
		case "h264":
		case "h.264":
			return "H.264";
		case "hevc":
		case "h265":
		case "h.265":
			return "H.265";
		case "prores":
			return "ProRes";
		case "opus":
			return "Opus";
		case "vorbis":
			return "Vorbis";
		case "ac3":
		case "ac-3":
			return "AC-3";
		case "eac3":
		case "ec-3":
			return "E-AC-3";
		case "truehd":
		case "mlpa":
			return "TrueHD";
		case "ulaw":
			return "μ-law";
		case "alaw":
			return "A-law";
		case "pcm-u8":
			return "PCM 8-bit";
		case "pcm-s16":
			return "PCM 16-bit";
		case "pcm-s24":
			return "PCM 24-bit";
		case "pcm-s32":
			return "PCM 32-bit";
		case "pcm-f32":
			return "PCM 32-bit float";
		default:
			return normalized.toUpperCase();
	}
}

export function formatOutputVideoCodec(
	codec: string | null | undefined,
): string {
	if (codec === null) {
		return "No video";
	}
	return formatOutputCodec(codec);
}
