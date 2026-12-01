import { createEditorId } from "@/editor-core/identity";
import type {
	GeneratedMedia,
	OutputSettings,
	ReadyMediaAsset,
	ResolvedOutputPlan,
	Selection,
} from "@/editor-core/model";
import { cloneOutputSettings } from "@/editor-core/output-settings";

export function createGeneratedMediaMetadata({
	asset,
	blob,
	fileName,
	generatedMediaId = createEditorId("generated"),
	now = Date.now,
	outputSettings,
	resolvedOutput,
	selection,
}: {
	asset: Pick<ReadyMediaAsset, "id" | "provenance">;
	blob: Blob;
	fileName?: string;
	generatedMediaId?: string;
	now?: () => number;
	outputSettings: OutputSettings;
	resolvedOutput: ResolvedOutputPlan;
	selection: Selection;
}): GeneratedMedia {
	return {
		assetId: asset.id,
		createdAtMs: now(),
		fileName:
			fileName !== undefined
				? replaceFileExtension(fileName, resolvedOutput.container.fileExtension)
				: createGeneratedMediaFileName(
						asset.provenance.fileName,
						resolvedOutput.container.fileExtension,
					),
		id: generatedMediaId,
		mimeType: resolvedOutput.container.mimeType,
		outputSettings: cloneOutputSettings(outputSettings),
		resolvedOutput: cloneResolvedOutputPlan(resolvedOutput),
		selection: { ...selection },
		sizeBytes: blob.size,
	};
}

function replaceFileExtension(fileName: string, fileExtension: string): string {
	const extensionStart = fileName.lastIndexOf(".");
	const normalizedExtension = fileExtension.startsWith(".")
		? fileExtension
		: `.${fileExtension}`;

	return `${extensionStart <= 0 ? fileName : fileName.slice(0, extensionStart)}${normalizedExtension}`;
}

function createGeneratedMediaFileName(
	fileName: string,
	fileExtension: string,
): string {
	const extensionStart = fileName.lastIndexOf(".");
	const normalizedExtension = fileExtension.startsWith(".")
		? fileExtension
		: `.${fileExtension}`;

	if (extensionStart <= 0) {
		return `${fileName}-export${normalizedExtension}`;
	}

	return `${fileName.slice(0, extensionStart)}-export${normalizedExtension}`;
}

function cloneResolvedOutputPlan(
	resolvedOutput: ResolvedOutputPlan,
): ResolvedOutputPlan {
	return {
		...resolvedOutput,
		audioQuality: { ...resolvedOutput.audioQuality },
		container: { ...resolvedOutput.container },
		resolution: resolvedOutput.resolution
			? { ...resolvedOutput.resolution }
			: undefined,
		videoQuality: { ...resolvedOutput.videoQuality },
	};
}
