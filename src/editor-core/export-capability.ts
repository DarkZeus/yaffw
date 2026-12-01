import {
	type OutputSettings,
	type ReadyMediaAsset,
	type ResolvedOutputPlan,
	type Selection,
	areOutputSettingsEqual,
	createDefaultOutputSettings,
} from "./model";
import {
	formatOutputCodec,
	normalizeAudioCodec,
	normalizeVideoCodec,
	type ResolvedOutputPlanResult,
} from "./output-settings";
import type { RuntimeSupport } from "./runtime-capabilities";

export type PlannedOutput = {
	audioCodec?: string;
	container: string;
	label: string;
	videoCodec: string | null;
};

export type ExportMethodKey = "best-effort" | "fast" | "re-encode";

export type ExportMethod = {
	key: ExportMethodKey;
	label: string;
};

export type ExportPrecisionKey = "best-effort" | "full-asset";

export type ExportPrecision = {
	key: ExportPrecisionKey;
	label: string;
};

export type ExportCapabilityReview =
	| {
			method: ExportMethod;
			plannedOutput: PlannedOutput;
			precision: ExportPrecision;
			reason: string;
			resolvedOutput: ResolvedOutputPlan;
			supported: true;
	  }
	| {
			plannedOutput?: PlannedOutput;
			reason: string;
			supported: false;
			technicalDetails: string;
	  };

type ExportCapabilityPlanningAsset = Pick<ReadyMediaAsset, "durationUs"> & {
	tracks?: {
		audio?: ReadyMediaAsset["tracks"]["audio"];
		video: ReadyMediaAsset["tracks"]["video"];
	};
};

type PlanDefaultExportCapabilityOptions = {
	asset: ExportCapabilityPlanningAsset;
	outputSettings: OutputSettings;
	output: ResolvedOutputPlanResult;
	runtime: RuntimeSupport;
	selection: Selection;
};

export function planDefaultExportCapability({
	asset,
	outputSettings,
	output,
	runtime,
	selection,
}: PlanDefaultExportCapabilityOptions): ExportCapabilityReview {
	if (output.kind === "invalid") {
		return unsupportedReview({
			reason: "The current Output settings cannot be applied.",
			technicalDetails: output.error,
		});
	}
	const resolvedOutput = output.plan;
	const assetTracks = asset.tracks
		? {
				audio: asset.tracks.audio ?? [],
				video: asset.tracks.video,
			}
		: undefined;
	const usingDefaultOutputSettings =
		areOutputSettingsEqual(outputSettings, createDefaultOutputSettings()) ||
		(assetTracks !== undefined &&
			areOutputSettingsEqual(
				outputSettings,
				createDefaultOutputSettings({ tracks: assetTracks }),
			));
	const plannedOutput = plannedOutputForResolvedPlan(resolvedOutput);

	if (!runtime.supported) {
		return unsupportedReview({
			plannedOutput,
			reason:
				"This runtime cannot export with the selected documented output profile.",
			technicalDetails: runtime.reason,
		});
	}

	if (!selectionIsInsideAsset(selection, asset.durationUs)) {
		return unsupportedReview({
			plannedOutput,
			reason: "The current selection is outside the active media asset.",
			technicalDetails: `Expected selection inside [0, ${asset.durationUs}], got [${selection.startUs}, ${selection.endUs}].`,
		});
	}

	const fullAsset = isFullAssetSelection(selection, asset.durationUs);
	const audioOnlyOutput = resolvedOutput.videoCodec === null;
	const requiresTranscode = audioOnlyOutput
		? audioPlanRequiresTranscode(asset, resolvedOutput)
		: videoPlanRequiresTranscode(asset, resolvedOutput);

	if (fullAsset) {
		return {
			method: requiresTranscode
				? {
						key: "re-encode",
						label: "Re-encode (whole file)",
					}
				: {
						key: "fast",
						label: "Whole file export",
					},
			plannedOutput,
			precision: {
				key: "full-asset",
				label: "Whole file",
			},
			reason: requiresTranscode
				? audioOnlyOutput
					? "The selected audio format or quality requires re-encoding the full asset."
					: "The selected video codec, quality, or resolution requires re-encoding the full asset."
				: usingDefaultOutputSettings
					? "The current selection covers the full asset, so export can use the default output profile without boundary trimming."
					: "The current selection covers the full asset, so export can use the selected output plan without boundary trimming.",
			resolvedOutput,
			supported: true,
		};
	}

	return {
		method: requiresTranscode
			? {
					key: "re-encode",
					label: "Re-encode (trimmed)",
				}
			: {
					key: "best-effort",
					label: "Standard export",
				},
		plannedOutput,
		precision: {
			key: "best-effort",
			label: "Boundaries unverified",
		},
		reason: requiresTranscode
			? audioOnlyOutput
				? "The selected audio format or quality requires re-encoding the selected range."
				: "The selected video codec, quality, or resolution requires re-encoding the selected range."
			: usingDefaultOutputSettings
				? "The current selection trims the asset, so export will use the default output profile for the selected range."
				: "The current selection trims the asset, so export will use the selected output plan for the selected range.",
		resolvedOutput,
		supported: true,
	};
}

function videoPlanRequiresTranscode(
	asset: ExportCapabilityPlanningAsset,
	plan: ResolvedOutputPlan,
): boolean {
	if (plan.videoCodec === null) {
		return false;
	}

	if (
		plan.videoQuality.kind !== "preserve-source" ||
		plan.resolution?.kind === "target-dimensions"
	) {
		return true;
	}

	const sourceVideoCodec = normalizeVideoCodec(asset.tracks?.video[0]?.codec);
	return sourceVideoCodec !== undefined && sourceVideoCodec !== plan.videoCodec;
}

function audioPlanRequiresTranscode(
	asset: ExportCapabilityPlanningAsset,
	plan: ResolvedOutputPlan,
): boolean {
	if (
		plan.audioQuality.kind !== "preserve-source" ||
		plan.includedAudioTrackCount > 1
	) {
		return true;
	}

	const sourceAudioCodec = normalizeAudioCodec(asset.tracks?.audio?.[0]?.codec);
	return (
		sourceAudioCodec !== undefined &&
		plan.audioCodec !== undefined &&
		sourceAudioCodec !== plan.audioCodec
	);
}

function plannedOutputForResolvedPlan(plan: ResolvedOutputPlan): PlannedOutput {
	if (plan.videoCodec === null) {
		return {
			audioCodec: plan.audioCodec,
			container: plan.container.id,
			label: `${plan.container.label} / ${plan.audioCodec ? `${formatOutputCodec(plan.audioCodec)} audio` : "Audio"}`,
			videoCodec: null,
		};
	}

	return {
		audioCodec: plan.audioCodec,
		container: plan.container.id,
		label: `${plan.container.label} / ${formatOutputCodec(plan.videoCodec)} video / ${plan.audioCodec ? `${formatOutputCodec(plan.audioCodec)} audio` : "No audio"}`,
		videoCodec: plan.videoCodec,
	};
}

function unsupportedReview({
	plannedOutput,
	reason,
	technicalDetails,
}: {
	plannedOutput?: PlannedOutput;
	reason: string;
	technicalDetails: string;
}): ExportCapabilityReview {
	return {
		plannedOutput,
		reason,
		supported: false,
		technicalDetails,
	};
}

function selectionIsInsideAsset(
	selection: Selection,
	durationUs: number,
): boolean {
	return (
		Number.isSafeInteger(selection.startUs) &&
		Number.isSafeInteger(selection.endUs) &&
		selection.startUs >= 0 &&
		selection.endUs <= durationUs &&
		selection.startUs < selection.endUs
	);
}

function isFullAssetSelection(
	selection: Selection,
	durationUs: number,
): boolean {
	return selection.startUs === 0 && selection.endUs === durationUs;
}
