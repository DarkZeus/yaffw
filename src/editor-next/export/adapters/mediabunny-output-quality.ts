import { type AudioCodec, Quality } from "mediabunny";
import type { ResolvedOutputQuality } from "@/editor-core/output-settings";
import { isLosslessOrUncompressedAudioCodec } from "./mediabunny-audio-encoders";

export function toMediabunnyQuality(
	quality: Exclude<ResolvedOutputQuality, { kind: "invalid" }>,
): Quality | undefined {
	if (quality.kind === "preserve-source") {
		return undefined;
	}

	if (quality.kind === "custom-bitrate") {
		return new Quality({ bitrate: quality.bitrateBps });
	}

	return new Quality(quality.quality);
}

export function isAudioQualityApplicableForCodec(
	codec: string | undefined,
): boolean {
	if (!codec) {
		return true;
	}
	return !isLosslessOrUncompressedAudioCodec(codec);
}

export function toMediabunnyAudioQuality({
	codec,
	quality,
}: {
	codec: AudioCodec;
	quality: Exclude<ResolvedOutputQuality, { kind: "invalid" }>;
}): Quality | undefined {
	if (isLosslessOrUncompressedAudioCodec(codec)) {
		return undefined;
	}

	const requestedQuality = toMediabunnyQuality(quality);
	if (requestedQuality !== undefined) {
		return requestedQuality;
	}

	return new Quality("high");
}
