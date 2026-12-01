import { Settings, Sparkles, Zap } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
	type AudioMix,
	type OutputQualitySetting,
	type OutputSettings,
	type ReadyMediaAsset,
	isAudioOnlyAsset,
} from "@/editor-core/model";
import {
	OUTPUT_SUBJECTIVE_QUALITY_CHOICES,
	type ResolvedOutputAudioProfile,
	type ResolvedOutputResolution,
	type ResolvedOutputVideoProfile,
	formatOutputQualitySetting,
	isAudioOnlyOutputContainer,
	outputContainerForSetting,
	resolveOutputAudioProfile,
	resolveOutputQuality,
	resolveOutputResolution,
	resolveOutputVideoProfile,
} from "@/editor-core/output-settings";
import { isAudioQualityApplicableForCodec } from "../adapters/mediabunny-output-quality";
import { MEDIABUNNY_OUTPUT_SUPPORT } from "../adapters/mediabunny-output-support";
import { ExportPresetControls } from "../presets/export-preset-controls";
import {
	formatCodecName,
	resolutionSettingValue,
	useOutputSettingsDraft,
} from "./use-output-settings-draft";

type OutputSettingsPanelProps = {
	asset: Pick<ReadyMediaAsset, "tracks">;
	audioMix: AudioMix;
	exportRunning: boolean;
	onApplyOutputSettings: (outputSettings: OutputSettings) => boolean;
	outputSettings: OutputSettings;
};

const BITS_PER_KILOBIT = 1_000;
const BITS_PER_MEGABIT = 1_000_000;
const outputSettingsCategoryTabClassName =
	"relative h-11 flex-none justify-start rounded-none border-0 bg-transparent px-0 font-medium text-muted-foreground shadow-none hover:text-foreground aria-disabled:opacity-40 data-active:bg-transparent data-active:text-foreground data-active:shadow-none dark:data-active:bg-transparent dark:data-active:text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-transparent data-active:after:bg-current focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-workbench-focus focus-visible:ring-0";

// Keep this deferred AI roadmap in the modal until these controls are fully implemented.
const AI_UPSCALING_MODELS = [
	{
		description: "Best for photos and realistic source frames",
		label: "ESRGAN",
	},
	{
		description: "Improved real-world image recovery",
		label: "Real-ESRGAN",
	},
	{
		description: "Fast 2x enhancement pass",
		label: "EDSR",
	},
	{
		description: "Lightweight super-resolution model",
		label: "SRCNN",
	},
	{
		description: "Specialized for anime and artwork",
		label: "WAIFU2X",
	},
	{
		description: "Transformer-based high detail recovery",
		label: "SwinIR",
	},
] as const;

const FRAME_INTERPOLATION_MODELS = [
	{
		description: "Balanced speed and quality",
		label: "RIFE",
		maxFps: 120,
	},
	{
		description: "Optimized for CPU and mobile inference",
		label: "RIFE-NCNN",
		maxFps: 60,
	},
	{
		description: "Depth-aware interpolation for high quality motion",
		label: "DAIN-NCNN",
		maxFps: 60,
	},
	{
		description: "Fast flow-agnostic interpolation",
		label: "FLAVR",
		maxFps: 120,
	},
	{
		description: "Quality-biased extreme interpolation",
		label: "XVFI",
		maxFps: 60,
	},
] as const;

export function OutputSettingsPanel({
	asset,
	audioMix,
	exportRunning,
	onApplyOutputSettings,
	outputSettings,
}: OutputSettingsPanelProps) {
	const {
		activeDraft,
		applyDraft,
		automaticReplacementMessage,
		changeAudioCodec,
		changeContainer,
		changeCustomBitrate,
		changeQuality,
		changeResolution,
		changeVideoCodec,
		closeModal,
		draftIsValid,
		loadPreset,
		open,
		openModal,
		resetDraft,
		resolutionChoices,
		validationError,
	} = useOutputSettingsDraft({
		asset,
		audioMix,
		exportRunning,
		onApplyOutputSettings,
		outputSettings,
	});
	const [activeTab, setActiveTab] = useState("general");
	const assetIsAudioOnly = isAudioOnlyAsset(asset);
	const sourceDimensions = formatSourceDimensions(asset);
	const sourceVideoTrack = asset.tracks.video[0];
	const sourceResolution =
		sourceVideoTrack?.width && sourceVideoTrack.height
			? {
					height: sourceVideoTrack.height,
					width: sourceVideoTrack.width,
				}
			: undefined;
	const resolvedResolution = resolveOutputResolution({
		asset,
		setting: activeDraft.resolution,
	});
	const resolvedDraft = resolveOutputVideoProfile({
		asset,
		outputSettings: activeDraft,
		support: MEDIABUNNY_OUTPUT_SUPPORT,
	});
	const resolvedAudio = resolveOutputAudioProfile({
		asset,
		audioMix,
		outputSettings: activeDraft,
		support: MEDIABUNNY_OUTPUT_SUPPORT,
	});
	const selectedContainer =
		resolvedDraft.kind === "resolved"
			? resolvedDraft.container
			: outputContainerForSetting(
					activeDraft.container,
					MEDIABUNNY_OUTPUT_SUPPORT,
					asset,
				);
	const outputIsAudioOnly = selectedContainer
		? isAudioOnlyOutputContainer(selectedContainer)
		: assetIsAudioOnly;
	const effectiveTab =
		outputIsAudioOnly && activeTab === "video" ? "general" : activeTab;
	const videoContainers = MEDIABUNNY_OUTPUT_SUPPORT.containers.filter(
		(container) => !isAudioOnlyOutputContainer(container),
	);
	const audioOnlyContainers = MEDIABUNNY_OUTPUT_SUPPORT.containers.filter(
		(container) => isAudioOnlyOutputContainer(container),
	);
	const compatibleVideoCodecs = selectedContainer?.videoCodecs ?? [];
	const compatibleAudioCodecs = selectedContainer?.audioCodecs ?? [];
	const currentResolutionValue = resolutionSettingValue(activeDraft.resolution);
	const resolutionChoiceMissing = !resolutionChoices.some(
		({ setting }) => resolutionSettingValue(setting) === currentResolutionValue,
	);
	const currentVideoCodecValue = codecSettingValue(activeDraft.videoCodec);
	const videoCodecOptionMissing =
		activeDraft.videoCodec.kind === "documented-codec" &&
		!compatibleVideoCodecs.includes(currentVideoCodecValue);
	const currentAudioCodecValue = codecSettingValue(activeDraft.audioCodec);
	const audioCodecOptionMissing =
		activeDraft.audioCodec.kind === "documented-codec" &&
		!compatibleAudioCodecs.includes(currentAudioCodecValue);
	const resolvedAudioCodec =
		resolvedAudio.kind === "resolved" ? resolvedAudio.audioCodec : undefined;
	const losslessAudioCodec = Boolean(
		resolvedAudioCodec && !isAudioQualityApplicableForCodec(resolvedAudioCodec),
	);
	const audioQualityLocked =
		(activeDraft.audioCodec.kind === "no-audio" || losslessAudioCodec) &&
		resolveOutputQuality({
			mediaKind: "audio",
			setting: activeDraft.audioQuality,
		}).kind !== "invalid";

	return (
		<section aria-label="Output settings panel" className="min-w-0">
			<Button
				className="h-10 w-full justify-between"
				disabled={exportRunning}
				onClick={openModal}
				size="sm"
				type="button"
				variant="outline"
			>
				Output settings
				<Settings data-icon="inline-end" />
			</Button>
			{exportRunning ? (
				<p className="mt-2 text-xs text-muted-foreground">
					<span>Locked</span> while export is running.
				</p>
			) : null}
			<Dialog
				open={open}
				onOpenChange={(nextOpen) => {
					if (!nextOpen) closeModal();
				}}
			>
				<DialogContent className="quality-settings-dialog flex h-[min(36rem,calc(100dvh-2rem))] max-h-[calc(100dvh-2rem)] flex-col overflow-hidden border-workbench-border-strong bg-workbench-inspector p-0 text-workbench-foreground shadow-none sm:max-w-[48rem]">
					<DialogHeader className="shrink-0 px-6 pt-6 pb-4 text-left">
						<DialogTitle className="min-w-0 text-xl font-medium tracking-tight">
							<span className="min-w-0 truncate">Output settings</span>
						</DialogTitle>
						<DialogDescription>
							Settings may affect quality, file size, and export time.
						</DialogDescription>
					</DialogHeader>
					<Tabs
						className="flex min-h-0 flex-1 flex-col gap-0 overflow-y-auto md:grid md:grid-cols-[minmax(0,1fr)_15rem] md:grid-rows-[auto_minmax(0,1fr)] md:overflow-hidden"
						onValueChange={(nextValue) => {
							if (typeof nextValue === "string") setActiveTab(nextValue);
						}}
						orientation="horizontal"
						value={effectiveTab}
					>
						<div className="sticky top-0 z-10 shrink-0 bg-workbench-inspector px-6 pb-4 md:col-span-2">
							<TabsList
								aria-label="Output settings categories"
								className="flex h-auto w-fit max-w-full flex-wrap items-stretch justify-start gap-x-6 gap-y-1 rounded-none bg-transparent p-0"
							>
								<TabsTrigger
									className={outputSettingsCategoryTabClassName}
									value="general"
								>
									General
								</TabsTrigger>
								<TabsTrigger
									className={outputSettingsCategoryTabClassName}
									disabled={outputIsAudioOnly}
									value="video"
								>
									Video
								</TabsTrigger>
								<TabsTrigger
									className={outputSettingsCategoryTabClassName}
									value="audio"
								>
									Audio
								</TabsTrigger>
								<TabsTrigger
									className={outputSettingsCategoryTabClassName}
									disabled
									value="ai"
								>
									AI
								</TabsTrigger>
								<TabsTrigger
									className={outputSettingsCategoryTabClassName}
									disabled
									value="subtitles"
								>
									Subtitles
								</TabsTrigger>
							</TabsList>
						</div>
						<div className="min-w-0 shrink-0 md:min-h-0 md:overflow-y-auto">
							<div className="px-6 py-2">
								<TabsContent className="m-0" value="general">
									<OutputSettingsTabSection title="General">
										<OutputSettingsChoice
											label="Container"
											onChange={changeContainer}
											value={containerSettingValue(activeDraft.container)}
										>
											<option value="default-output-profile">
												{assetIsAudioOnly
													? "Default output profile (M4A)"
													: "Default output profile (MP4)"}
											</option>
											{assetIsAudioOnly ? (
												<>
													{selectedContainer &&
													!isAudioOnlyOutputContainer(selectedContainer) ? (
														<option disabled value={selectedContainer.id}>
															{selectedContainer.label} (requires video track)
														</option>
													) : null}
													{audioOnlyContainers.map((container) => (
														<option key={container.id} value={container.id}>
															{container.label}
														</option>
													))}
												</>
											) : (
												<>
													<optgroup label="Video">
														{videoContainers.map((container) => (
															<option key={container.id} value={container.id}>
																{container.label}
															</option>
														))}
													</optgroup>
													<optgroup label="Audio only">
														{audioOnlyContainers.map((container) => (
															<option key={container.id} value={container.id}>
																{container.label}
															</option>
														))}
													</optgroup>
												</>
											)}
										</OutputSettingsChoice>
										{outputIsAudioOnly ? (
											<p className="text-xs leading-5 text-muted-foreground">
												{assetIsAudioOnly
													? "Audio-only media exports standalone audio without a video stream."
													: "Audio-only container selected. Video will be omitted and only the audio mix will be exported."}
											</p>
										) : null}
										<OutputSettingsValidationMessage
											automaticReplacementMessage={automaticReplacementMessage}
											error={validationError}
										/>
									</OutputSettingsTabSection>
								</TabsContent>
								<TabsContent className="m-0" value="video">
									<OutputSettingsTabSection title="Video">
										{outputIsAudioOnly ? (
											<p className="text-xs leading-5 text-muted-foreground">
												Video settings are unavailable for audio-only output.
											</p>
										) : (
											<>
												<OutputSettingsChoice
													label="Video codec"
													onChange={changeVideoCodec}
													value={currentVideoCodecValue}
												>
													<option value="preserve-source">
														Preserve source
													</option>
													{activeDraft.container.kind ===
													"default-output-profile" ? (
														<option value="default-output-profile">
															Default output profile (H.264)
														</option>
													) : null}
													{videoCodecOptionMissing ? (
														<option disabled value={currentVideoCodecValue}>
															{formatCodecName(currentVideoCodecValue)}{" "}
															(unsupported in{" "}
															{selectedContainer?.label ?? "container"})
														</option>
													) : null}
													{compatibleVideoCodecs.map((codec) => (
														<option key={codec} value={codec}>
															{formatCodecName(codec)}
														</option>
													))}
												</OutputSettingsChoice>
												<OutputQualityChoice
													label="Video quality"
													mediaKind="video"
													onBitrateChange={(bitrateBps) =>
														changeCustomBitrate("video", bitrateBps)
													}
													onChange={(value) => changeQuality("video", value)}
													setting={activeDraft.videoQuality}
												/>
												<OutputSettingsChoice
													label="Resolution"
													onChange={changeResolution}
													value={currentResolutionValue}
												>
													{resolutionChoiceMissing &&
													activeDraft.resolution.kind ===
														"target-dimensions" ? (
														<option disabled value={currentResolutionValue}>
															{activeDraft.resolution.width}x
															{activeDraft.resolution.height} (unavailable for
															source)
														</option>
													) : null}
													{resolutionChoices.map((choice) => (
														<option
															key={resolutionSettingValue(choice.setting)}
															value={resolutionSettingValue(choice.setting)}
														>
															{choice.label}
														</option>
													))}
												</OutputSettingsChoice>
												<OutputSettingsValidationMessage
													automaticReplacementMessage={
														automaticReplacementMessage
													}
													error={validationError}
												/>
											</>
										)}
									</OutputSettingsTabSection>
								</TabsContent>
								<TabsContent className="m-0" value="audio">
									<OutputSettingsTabSection title="Audio">
										<OutputSettingsChoice
											label="Audio codec"
											onChange={changeAudioCodec}
											value={currentAudioCodecValue}
										>
											{!outputIsAudioOnly ||
											activeDraft.audioCodec.kind === "no-audio" ? (
												<option value="no-audio">No audio</option>
											) : null}
											<option value="preserve-source">Preserve source</option>
											{activeDraft.container.kind ===
											"default-output-profile" ? (
												<option value="default-output-profile">
													Default output profile (AAC)
												</option>
											) : null}
											{audioCodecOptionMissing ? (
												<option disabled value={currentAudioCodecValue}>
													{formatCodecName(currentAudioCodecValue)} (unsupported
													in {selectedContainer?.label ?? "container"})
												</option>
											) : null}
											{compatibleAudioCodecs.map((codec) => (
												<option key={codec} value={codec}>
													{formatCodecName(codec)}
												</option>
											))}
										</OutputSettingsChoice>
										<OutputQualityChoice
											label="Audio quality"
											mediaKind="audio"
											onBitrateChange={(bitrateBps) =>
												changeCustomBitrate("audio", bitrateBps)
											}
											onChange={(value) => changeQuality("audio", value)}
											disabled={audioQualityLocked}
											setting={activeDraft.audioQuality}
										/>
										{losslessAudioCodec ? (
											<p className="text-xs leading-5 text-muted-foreground">
												Lossless and uncompressed PCM codecs ignore bitrate
												settings.
											</p>
										) : null}
										<OutputSettingsValidationMessage
											automaticReplacementMessage={automaticReplacementMessage}
											error={validationError}
										/>
									</OutputSettingsTabSection>
								</TabsContent>
								<TabsContent className="m-0" value="ai">
									<OutputSettingsAiDeferredSection />
								</TabsContent>
								<TabsContent className="m-0" value="subtitles">
									<OutputSettingsDeferredSection title="Subtitles" />
								</TabsContent>
							</div>
						</div>
						<OutputSettingsPlan
							assetIsAudioOnly={assetIsAudioOnly}
							audioProfile={resolvedAudio}
							outputSettings={activeDraft}
							resolution={resolvedResolution}
							sourceDimensions={sourceDimensions}
							sourceResolution={sourceResolution}
							videoProfile={resolvedDraft}
						/>
					</Tabs>
					<OutputSettingsDraftActions
						activeDraft={activeDraft}
						applyDraft={applyDraft}
						closeModal={closeModal}
						draftIsValid={draftIsValid}
						exportRunning={exportRunning}
						loadPreset={loadPreset}
						resetDraft={resetDraft}
					/>
				</DialogContent>
			</Dialog>
		</section>
	);
}

function OutputSettingsDraftActions({
	activeDraft,
	applyDraft,
	closeModal,
	draftIsValid,
	exportRunning,
	loadPreset,
	resetDraft,
}: Pick<
	ReturnType<typeof useOutputSettingsDraft>,
	| "activeDraft"
	| "applyDraft"
	| "closeModal"
	| "draftIsValid"
	| "loadPreset"
	| "resetDraft"
> & { exportRunning: boolean }) {
	return (
		<DialogFooter className="block shrink-0 border-t border-workbench-border px-6 py-4">
			<div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto]">
				<ExportPresetControls
					draft={activeDraft}
					draftIsValid={draftIsValid}
					exportRunning={exportRunning}
					onLoadPreset={loadPreset}
				/>
				<div>
					<Button
						className="h-10"
						onClick={resetDraft}
						type="button"
						variant="ghost"
					>
						Reset
					</Button>
				</div>
				<div className="col-span-2 flex items-center justify-end gap-2 sm:col-span-1">
					<Button
						className="h-10"
						onClick={closeModal}
						type="button"
						variant="outline"
					>
						Cancel
					</Button>
					<Button
						className="h-10 bg-primary px-5 text-primary-foreground hover:bg-primary/90"
						disabled={exportRunning || !draftIsValid}
						onClick={applyDraft}
						type="button"
					>
						Apply
					</Button>
				</div>
			</div>
		</DialogFooter>
	);
}

function OutputSettingsPlan({
	assetIsAudioOnly,
	audioProfile,
	outputSettings,
	resolution,
	sourceDimensions,
	sourceResolution,
	videoProfile,
}: {
	assetIsAudioOnly: boolean;
	audioProfile: ResolvedOutputAudioProfile;
	outputSettings: OutputSettings;
	resolution: ResolvedOutputResolution;
	sourceDimensions: string;
	sourceResolution?: {
		height: number;
		width: number;
	};
	videoProfile: ResolvedOutputVideoProfile;
}) {
	const audioOnlyOutput =
		videoProfile.kind === "resolved" && videoProfile.videoCodec === null;
	const resolutionLabel =
		resolution.kind === "resolved" && resolution.dimensions
			? `${resolution.dimensions.width}x${resolution.dimensions.height}`
			: sourceDimensions;
	const profileLabel =
		videoProfile.kind === "resolved"
			? videoProfile.videoCodec !== null
				? `${videoProfile.container.label} / ${formatCodecName(videoProfile.videoCodec)}`
				: audioProfile.kind === "resolved" && audioProfile.audioCodec
					? `${videoProfile.container.label} / ${formatCodecName(audioProfile.audioCodec)}`
					: videoProfile.container.label
			: "Invalid Output settings";
	const audioLabel =
		audioProfile.kind === "resolved"
			? audioProfile.audioCodec
				? `${formatCodecName(audioProfile.audioCodec)} · ${audioProfile.includedTrackCount} included`
				: "No audio track"
			: "Invalid Output settings";
	const resolvedAudioCodec =
		audioProfile.kind === "resolved" ? audioProfile.audioCodec : undefined;
	const audioQualityLabel =
		outputSettings.audioCodec.kind === "no-audio"
			? "No audio"
			: resolvedAudioCodec &&
				  !isAudioQualityApplicableForCodec(resolvedAudioCodec)
				? resolvedAudioCodec.startsWith("pcm-")
					? "Uncompressed PCM"
					: "Lossless"
				: formatOutputQualitySetting(outputSettings.audioQuality);
	const aspectRatioLabel =
		resolution.kind === "resolved" && resolution.dimensions
			? formatAspectRatio(
					resolution.dimensions.width,
					resolution.dimensions.height,
				)
			: "Source ratio";
	const scaleDirection = resolveOutputScaleDirection(
		sourceResolution,
		resolution.kind === "resolved" ? resolution.dimensions : undefined,
	);
	const scaleDescription =
		scaleDirection === "downscale"
			? `Downscale from ${sourceDimensions}`
			: scaleDirection === "upscale"
				? `Upscale from ${sourceDimensions}`
				: scaleDirection === "same"
					? "Same as source"
					: "Source comparison unavailable";

	return (
		<aside
			aria-label="Output plan"
			className="min-w-0 shrink-0 px-6 py-5 md:min-h-0 md:overflow-y-auto md:border-l md:border-workbench-border md:py-2"
		>
			<h3 className="mb-4 text-sm font-medium">Output plan</h3>
			{audioOnlyOutput ? (
				<p className="mb-4 text-xs leading-5 text-muted-foreground">
					{assetIsAudioOnly
						? "Audio-only output"
						: "Audio-only extraction · Video omitted"}
				</p>
			) : (
				<p
					className="mb-4 text-xs leading-5 text-muted-foreground"
					aria-label={`Output frame proportions, ${resolutionLabel}`}
				>
					{aspectRatioLabel} · {scaleDescription}
				</p>
			)}
			<dl className="grid grid-cols-2 gap-4 md:grid-cols-1 md:gap-3">
				<OutputPlanFact label="Format" value={profileLabel} />
				{audioOnlyOutput ? null : (
					<>
						<OutputPlanFact label="Size" value={resolutionLabel} />
						<OutputPlanFact
							label="Video quality"
							value={formatOutputQualitySetting(outputSettings.videoQuality)}
						/>
					</>
				)}
				<OutputPlanFact label="Audio mix" value={audioLabel} />
				<OutputPlanFact label="Audio quality" value={audioQualityLabel} />
			</dl>
		</aside>
	);
}

function formatAspectRatio(width: number, height: number) {
	const divisor = greatestCommonDivisor(width, height);

	return `${width / divisor}:${height / divisor}`;
}

function greatestCommonDivisor(left: number, right: number): number {
	let dividend = Math.abs(Math.round(left));
	let divisor = Math.abs(Math.round(right));

	while (divisor !== 0) {
		const remainder = dividend % divisor;
		dividend = divisor;
		divisor = remainder;
	}

	return dividend || 1;
}

function resolveOutputScaleDirection(
	source:
		| {
				height: number;
				width: number;
		  }
		| undefined,
	target:
		| {
				height: number;
				width: number;
		  }
		| undefined,
) {
	if (!source || !target) {
		return "unknown" as const;
	}

	const sourcePixelCount = source.width * source.height;
	const targetPixelCount = target.width * target.height;

	if (targetPixelCount < sourcePixelCount) {
		return "downscale" as const;
	}

	if (targetPixelCount > sourcePixelCount) {
		return "upscale" as const;
	}

	return "same" as const;
}

function OutputPlanFact({ label, value }: { label: string; value: string }) {
	return (
		<div className="grid gap-1">
			<dt className="text-xs text-muted-foreground">{label}</dt>
			<dd className="text-xs leading-4 text-foreground">{value}</dd>
		</div>
	);
}

function OutputSettingsChoice({
	children,
	label,
	onChange,
	value,
}: {
	children: ReactNode;
	label: string;
	onChange: (value: string) => void;
	value: string;
}) {
	return (
		<label className="grid gap-1.5 text-xs font-medium text-foreground">
			<span>{label}</span>
			<select
				aria-label={label}
				className="h-10 w-full rounded-md border border-workbench-border bg-workbench-hover/35 px-2 text-sm text-foreground outline-none focus:border-workbench-focus focus:ring-2 focus:ring-workbench-focus/25 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-muted-foreground"
				onChange={(event) => onChange(event.currentTarget.value)}
				value={value}
			>
				{children}
			</select>
		</label>
	);
}

function OutputQualityChoice({
	disabled = false,
	label,
	mediaKind,
	onBitrateChange,
	onChange,
	setting,
}: {
	label: string;
	mediaKind: "audio" | "video";
	onBitrateChange: (bitrateBps: number) => void;
	onChange: (value: string) => void;
	setting: OutputQualitySetting;
	disabled?: boolean;
}) {
	const isAudio = mediaKind === "audio";
	const unitScale = isAudio ? BITS_PER_KILOBIT : BITS_PER_MEGABIT;
	const unitLabel = isAudio ? "Kbps" : "Mbps";

	return (
		<fieldset
			disabled={disabled}
			className="grid min-w-0 gap-1.5 text-xs font-medium text-foreground disabled:text-muted-foreground"
		>
			<OutputSettingsChoice
				label={label}
				onChange={onChange}
				value={qualitySettingValue(setting)}
			>
				<option value="preserve-source">Preserve source</option>
				{OUTPUT_SUBJECTIVE_QUALITY_CHOICES.map(({ label, value }) => (
					<option key={value} value={value}>
						{label}
					</option>
				))}
				<option value="custom-bitrate">Custom bitrate</option>
			</OutputSettingsChoice>
			{setting.kind === "custom-bitrate" ? (
				<label className="grid gap-1.5">
					<span>
						Custom {mediaKind} bitrate ({unitLabel})
					</span>
					<input
						aria-label={
							isAudio
								? "Custom audio bitrate in Kbps"
								: "Custom video quality bitrate in Mbps"
						}
						className="h-10 w-full rounded-md border border-workbench-border bg-workbench-hover/35 px-2 text-sm text-foreground outline-none focus:border-workbench-focus focus:ring-2 focus:ring-workbench-focus/25 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-muted-foreground"
						min={isAudio ? "1" : "0.000001"}
						onChange={(event) => {
							const bitrateValue = event.currentTarget.valueAsNumber;
							onBitrateChange(
								Number.isNaN(bitrateValue)
									? Number.NaN
									: Math.round(bitrateValue * unitScale),
							);
						}}
						step={isAudio ? "1" : "0.001"}
						type="number"
						value={
							Number.isNaN(setting.bitrateBps)
								? ""
								: setting.bitrateBps / unitScale
						}
					/>
				</label>
			) : null}
		</fieldset>
	);
}

function OutputSettingsValidationMessage({
	automaticReplacementMessage,
	error,
}: {
	automaticReplacementMessage: string | null;
	error?: string;
}) {
	if (error) {
		return (
			<p
				aria-live="polite"
				className="rounded border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-5 text-destructive"
				role="alert"
			>
				{error}
			</p>
		);
	}

	if (!automaticReplacementMessage) {
		return null;
	}

	return (
		<p
			aria-live="polite"
			className="rounded border border-workbench-progress/40 bg-workbench-hover/35 px-3 py-2 text-xs leading-5 text-muted-foreground"
		>
			{automaticReplacementMessage}
		</p>
	);
}

function OutputSettingsTabSection({
	children,
	title,
}: {
	children: ReactNode;
	title: string;
}) {
	return (
		<section aria-label={title} className="flex flex-col gap-5">
			{children}
		</section>
	);
}

function OutputSettingsDeferredSection({ title }: { title: string }) {
	return (
		<OutputSettingsTabSection title={title}>
			<Separator />
			<p className="text-xs leading-5 text-muted-foreground">
				{title} output settings are deferred and cannot be applied to generated
				media yet.
			</p>
		</OutputSettingsTabSection>
	);
}

function OutputSettingsAiDeferredSection() {
	return (
		<OutputSettingsTabSection title="AI">
			<div className="rounded border border-workbench-border bg-workbench-hover/25 p-2.5 text-xs leading-5 text-muted-foreground">
				<div className="flex items-center justify-between gap-2">
					<span className="font-medium text-foreground">Deferred controls</span>
					<Badge variant="secondary">Disabled</Badge>
				</div>
				<p className="mt-1">
					These settings remain blocked until generated media can run AI
					processing without changing the v1 export path.
				</p>
			</div>
			<div className="grid gap-2 sm:grid-cols-2" aria-disabled="true">
				<OutputSettingsRoadmapCard
					description="Super-resolution output after the normal resolution decision"
					icon={<Sparkles aria-hidden="true" className="size-4" />}
					title="AI Upscaling"
				>
					<OutputSettingsRoadmapFact label="Default state" value="Off" />
					<OutputSettingsRoadmapFact label="Default model" value="ESRGAN" />
					<OutputSettingsRoadmapFact
						label="Model choices"
						value={formatAiModelList(AI_UPSCALING_MODELS)}
					/>
				</OutputSettingsRoadmapCard>
				<OutputSettingsRoadmapCard
					description="Intermediate-frame generation for smoother exports"
					icon={<Zap aria-hidden="true" className="size-4" />}
					title="Frame Interpolation"
				>
					<OutputSettingsRoadmapFact label="Default state" value="Off" />
					<OutputSettingsRoadmapFact label="Default model" value="RIFE" />
					<OutputSettingsRoadmapFact label="Target frame rate" value="60 fps" />
					<OutputSettingsRoadmapFact
						label="Model choices"
						value={formatFrameInterpolationModelList(
							FRAME_INTERPOLATION_MODELS,
						)}
					/>
				</OutputSettingsRoadmapCard>
			</div>
		</OutputSettingsTabSection>
	);
}

function OutputSettingsRoadmapCard({
	children,
	description,
	icon,
	title,
}: {
	children: ReactNode;
	description: string;
	icon: ReactNode;
	title: string;
}) {
	return (
		<section className="flex flex-col gap-3 rounded border border-dashed border-workbench-border bg-workbench-hover/15 p-2.5 opacity-80">
			<div className="flex items-start gap-2">
				<div className="mt-0.5 text-muted-foreground">{icon}</div>
				<div className="min-w-0">
					<div className="text-sm font-semibold text-foreground">{title}</div>
					<p className="mt-1 text-xs leading-5 text-muted-foreground">
						{description}
					</p>
				</div>
			</div>
			<div className="flex flex-col gap-2">{children}</div>
		</section>
	);
}

function OutputSettingsRoadmapFact({
	label,
	value,
}: {
	label: string;
	value: string;
}) {
	return (
		<div className="rounded border border-workbench-border bg-workbench-hover/25 px-2 py-1.5 text-[11px]">
			<div className="text-muted-foreground">{label}</div>
			<div className="leading-5 font-medium text-foreground">{value}</div>
		</div>
	);
}

function containerSettingValue(setting: OutputSettings["container"]): string {
	return setting.kind === "documented-container"
		? setting.container
		: setting.kind;
}

function codecSettingValue(setting: OutputSettings["audioCodec"]): string {
	return setting.kind === "documented-codec" ? setting.codec : setting.kind;
}

function qualitySettingValue(setting: OutputQualitySetting): string {
	return setting.kind === "subjective-quality" ? setting.quality : setting.kind;
}

function formatSourceDimensions(
	asset: Pick<ReadyMediaAsset, "tracks">,
): string {
	const videoTrack = asset.tracks.video[0];

	if (!videoTrack?.width || !videoTrack.height) {
		return "Unknown";
	}

	return `${videoTrack.width}x${videoTrack.height}`;
}

function formatAiModelList(
	models: typeof AI_UPSCALING_MODELS | typeof FRAME_INTERPOLATION_MODELS,
): string {
	return models
		.map((model) => `${model.label}: ${model.description}`)
		.join("; ");
}

function formatFrameInterpolationModelList(
	models: typeof FRAME_INTERPOLATION_MODELS,
): string {
	return models
		.map(
			(model) =>
				`${model.label}: ${model.description}, up to ${model.maxFps} fps`,
		)
		.join("; ");
}
