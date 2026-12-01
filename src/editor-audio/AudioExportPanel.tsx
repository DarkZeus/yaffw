import { AlertTriangle, Check, Download, Square } from "lucide-react";
import type { AudioCodec } from "mediabunny";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import {
	type AudioSession,
	LOUDNESS_PRESETS,
	type LoudnessPresetId,
	sessionDurationUs,
} from "@/editor-core/audio-session";
import {
	AUDIO_ONLY_FORMATS,
	type AudioOnlyFormatId,
	getAudioOnlyFormat,
} from "@/editor-next/export/adapters/mediabunny-audio-encoders";
import { errorMessage } from "@/lib/error-message";
import {
	type AudioExportProgress,
	type AudioExportResult,
	EXPORT_SAMPLE_RATES,
	runAudioMixExport,
} from "./audio-export-runner";
import {
	formatBytes,
	formatDb,
	formatSampleRate,
	formatTimecode,
	stripExtension,
} from "./format";
import type { AudioMediaSourcePool } from "./media-source-pool";

export type AudioExportPanelProps = {
	session: AudioSession;
	pool: AudioMediaSourcePool;
	defaultNameStem: string;
};

type ExportUiState =
	| { status: "idle" }
	| { status: "running"; progress: AudioExportProgress }
	| { status: "done"; result: AudioExportResult; previewUrl: string }
	| { status: "error"; message: string };

const PCM_CODEC_LABELS: Record<string, string> = {
	"pcm-s16": "16-bit PCM",
	"pcm-s24": "24-bit PCM",
	"pcm-f32": "32-bit float PCM",
};

const selectClassName =
	"h-8 w-full rounded-md border border-workbench-border-strong bg-workbench px-2.5 text-xs text-workbench-foreground focus-visible:outline-2 focus-visible:outline-workbench-focus disabled:opacity-50";

export function AudioExportPanel({
	session,
	pool,
	defaultNameStem,
}: AudioExportPanelProps) {
	const [fileNameStem, setFileNameStem] = useState(defaultNameStem);
	const [stemTouched, setStemTouched] = useState(false);
	const [formatId, setFormatId] = useState<AudioOnlyFormatId>("wav");
	const [codec, setCodec] = useState<AudioCodec>("pcm-s16");
	const [sampleRate, setSampleRate] = useState<number>(48_000);
	const [bitrateKbps, setBitrateKbps] = useState<number>(192);
	const [loudnessPresetId, setLoudnessPresetId] =
		useState<LoudnessPresetId>("podcast-16");
	const [state, setState] = useState<ExportUiState>({ status: "idle" });
	const abortRef = useRef<AbortController | null>(null);
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const pendingRevokesRef = useRef<Map<ReturnType<typeof setTimeout>, string>>(
		new Map(),
	);

	const format = useMemo(() => getAudioOnlyFormat(formatId), [formatId]);
	const totalUs = sessionDurationUs(session);

	useEffect(() => {
		if (!stemTouched) {
			setFileNameStem(defaultNameStem);
		}
	}, [defaultNameStem, stemTouched]);

	// Detach preview <audio> and defer Blob URL revocation so in-flight browser media fetches never hit ERR_FILE_NOT_FOUND
	useEffect(() => {
		if (state.status !== "done") return;
		const url = state.previewUrl;
		const audio = audioRef.current;
		const pendingRevokes = pendingRevokesRef.current;
		return () => {
			if (audio) {
				audio.pause();
				audio.removeAttribute("src");
				audio.load();
			}
			const timer = setTimeout(() => {
				pendingRevokes.delete(timer);
				URL.revokeObjectURL(url);
			}, 1_000);
			pendingRevokes.set(timer, url);
		};
	}, [state]);

	// Cancel running job and flush deferred Blob URL revocations on unmount
	useEffect(() => {
		const pendingRevokes = pendingRevokesRef.current;
		return () => {
			abortRef.current?.abort();
			for (const [timer, url] of pendingRevokes) {
				clearTimeout(timer);
				URL.revokeObjectURL(url);
			}
			pendingRevokes.clear();
		};
	}, []);

	const handleFormatChange = (nextId: AudioOnlyFormatId) => {
		const nextFmt = getAudioOnlyFormat(nextId);
		setFormatId(nextId);
		setCodec(nextFmt.defaultCodec);
		if (nextFmt.defaultBitrateKbps) {
			setBitrateKbps(nextFmt.defaultBitrateKbps);
		}
		if (state.status === "done" || state.status === "error") {
			setState({ status: "idle" });
		}
	};

	const handleStartExport = async () => {
		abortRef.current?.abort();
		const controller = new AbortController();
		abortRef.current = controller;

		setState({
			status: "running",
			progress: {
				phase: loudnessPresetId === "off" ? "encoding" : "analyzing",
				progress: 0,
				label:
					loudnessPresetId === "off"
						? `Starting ${format.label} export…`
						: "Pass 1 of 2: preparing loudness analysis…",
			},
		});

		try {
			const result = await runAudioMixExport({
				session,
				pool,
				formatId,
				codec,
				sampleRate,
				bitrateKbps: format.supportsBitrate ? bitrateKbps : undefined,
				loudnessPresetId,
				fileNameStem: stripExtension(fileNameStem) || "audio-mix",
				signal: controller.signal,
				onProgress: (progress) => {
					if (!controller.signal.aborted) {
						setState({ status: "running", progress });
					}
				},
			});

			if (controller.signal.aborted) {
				setState({ status: "idle" });
				return;
			}

			const previewUrl = URL.createObjectURL(result.blob);
			setState({ status: "done", result, previewUrl });
		} catch (error) {
			if (
				controller.signal.aborted ||
				(error instanceof Error && error.name === "AbortError")
			) {
				setState({ status: "idle" });
				return;
			}
			setState({
				status: "error",
				message: errorMessage(error),
			});
		} finally {
			if (abortRef.current === controller) {
				abortRef.current = null;
			}
		}
	};

	const handleCancel = () => {
		abortRef.current?.abort();
	};

	const handleDownload = () => {
		if (state.status !== "done") return;
		const anchor = document.createElement("a");
		anchor.href = state.previewUrl;
		anchor.download = state.result.fileName;
		anchor.click();
	};

	const isRunning = state.status === "running";
	const selectedPreset =
		LOUDNESS_PRESETS.find((p) => p.id === loudnessPresetId) ??
		LOUDNESS_PRESETS[0];

	return (
		<section
			aria-label="Audio export inspector"
			className="flex min-w-0 flex-col px-1 pb-6"
		>
			<div className="flex min-h-0 flex-1 flex-col gap-5">
				<section
					aria-label="Export summary"
					className="flex flex-col gap-2 border-b border-workbench-border pb-4"
				>
					<div className="flex items-center justify-between gap-2">
						<h2 className="text-sm font-medium text-workbench-foreground">
							Export mix
						</h2>
						<Badge
							variant="secondary"
							className="font-mono text-[10px] tabular-nums"
						>
							{formatTimecode(totalUs, true)}
						</Badge>
					</div>
					<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
						<dt className="text-muted-foreground">Output</dt>
						<dd className="truncate text-right font-medium text-workbench-foreground">
							{format.label} ({format.fileExtension}) ·{" "}
							{formatSampleRate(sampleRate)}
						</dd>
						<dt className="text-muted-foreground">Loudness</dt>
						<dd className="truncate text-right text-workbench-foreground">
							{selectedPreset?.label ?? "Off"}
						</dd>
					</dl>
				</section>

				<section aria-label="Output settings" className="flex flex-col gap-3">
					<div className="flex flex-col gap-1.5">
						<label
							className="text-xs text-muted-foreground"
							htmlFor="audio-export-name"
						>
							File name
						</label>
						<Input
							id="audio-export-name"
							className="h-8 border-workbench-border-strong bg-workbench text-xs"
							value={fileNameStem}
							disabled={isRunning}
							onChange={(e) => {
								setStemTouched(true);
								setFileNameStem(e.target.value);
							}}
							spellCheck={false}
						/>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="flex flex-col gap-1.5">
							<label
								className="text-xs text-muted-foreground"
								htmlFor="audio-export-format"
							>
								Format
							</label>
							<select
								id="audio-export-format"
								className={selectClassName}
								value={formatId}
								disabled={isRunning}
								onChange={(e) =>
									handleFormatChange(e.target.value as AudioOnlyFormatId)
								}
							>
								{AUDIO_ONLY_FORMATS.map((fmt) => (
									<option key={fmt.id} value={fmt.id}>
										{fmt.label} ({fmt.fileExtension})
									</option>
								))}
							</select>
						</div>

						<div className="flex flex-col gap-1.5">
							<label
								className="text-xs text-muted-foreground"
								htmlFor="audio-export-samplerate"
							>
								Sample rate
							</label>
							<select
								id="audio-export-samplerate"
								className={selectClassName}
								value={sampleRate}
								disabled={isRunning}
								onChange={(e) => setSampleRate(Number(e.target.value))}
							>
								{EXPORT_SAMPLE_RATES.map((sr) => (
									<option key={sr} value={sr}>
										{formatSampleRate(sr)}
									</option>
								))}
							</select>
						</div>

						{format.audioCodecs.length > 1 && (
							<div className="col-span-2 flex flex-col gap-1.5">
								<label
									className="text-xs text-muted-foreground"
									htmlFor="audio-export-bitdepth"
								>
									Bit depth
								</label>
								<select
									id="audio-export-bitdepth"
									className={selectClassName}
									value={codec}
									disabled={isRunning}
									onChange={(e) => setCodec(e.target.value as AudioCodec)}
								>
									{format.audioCodecs.map((c) => (
										<option key={c} value={c}>
											{PCM_CODEC_LABELS[c] ?? c.toUpperCase()}
										</option>
									))}
								</select>
							</div>
						)}

						{format.supportsBitrate && (
							<div className="col-span-2 flex flex-col gap-1.5">
								<label
									className="text-xs text-muted-foreground"
									htmlFor="audio-export-bitrate"
								>
									Bitrate
								</label>
								<select
									id="audio-export-bitrate"
									className={selectClassName}
									value={bitrateKbps}
									disabled={isRunning}
									onChange={(e) => setBitrateKbps(Number(e.target.value))}
								>
									{format.recommendedBitratesKbps.map((kbps) => (
										<option key={kbps} value={kbps}>
											{kbps} kbps
										</option>
									))}
								</select>
							</div>
						)}
					</div>

					<div className="flex flex-col gap-1.5">
						<label
							className="text-xs text-muted-foreground"
							htmlFor="audio-export-loudness"
						>
							Loudness target
						</label>
						<select
							id="audio-export-loudness"
							className={selectClassName}
							value={loudnessPresetId}
							disabled={isRunning}
							onChange={(e) =>
								setLoudnessPresetId(e.target.value as LoudnessPresetId)
							}
						>
							{LOUDNESS_PRESETS.map((preset) => (
								<option key={preset.id} value={preset.id}>
									{preset.label}
								</option>
							))}
						</select>
						{selectedPreset && selectedPreset.mode === "lufs" && (
							<p className="text-[11px] leading-4 text-muted-foreground">
								{selectedPreset.description}
							</p>
						)}
					</div>
				</section>

				<section aria-label="Export action" className="flex flex-col gap-3">
					{isRunning ? (
						<div className="flex flex-col gap-2.5 rounded-md border border-workbench-border bg-workbench-viewer p-3">
							<div className="flex items-center justify-between gap-2 text-xs">
								<span className="truncate text-workbench-foreground">
									{state.progress.label}
								</span>
								<span className="shrink-0 font-mono text-muted-foreground tabular-nums">
									{Math.round(state.progress.progress * 100)}%
								</span>
							</div>
							<Progress value={Math.round(state.progress.progress * 100)} />
							<Button
								className="w-full"
								onClick={handleCancel}
								size="sm"
								type="button"
								variant="outline"
							>
								<Square className="size-3.5" />
								Cancel export
							</Button>
						</div>
					) : (
						<Button
							className="w-full"
							disabled={session.clips.length === 0}
							onClick={() => void handleStartExport()}
							size="sm"
							type="button"
						>
							{state.status === "done" ? "Export again" : "Export mix"}
						</Button>
					)}

					{state.status === "error" && (
						<Alert variant="destructive">
							<AlertTriangle className="size-4" />
							<AlertTitle>Export failed</AlertTitle>
							<AlertDescription>{state.message}</AlertDescription>
						</Alert>
					)}

					{state.status === "done" && (
						<div className="flex flex-col gap-3 rounded-md border border-workbench-border bg-workbench-viewer p-3">
							<div className="flex items-center justify-between gap-2 text-xs">
								<span className="flex min-w-0 items-center gap-1.5 font-medium text-workbench-foreground">
									<Check className="size-3.5 shrink-0 text-workbench-selected" />
									<span className="truncate">{state.result.fileName}</span>
								</span>
								<span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
									{formatBytes(state.result.bytes)}
								</span>
							</div>

							<dl className="grid grid-cols-2 gap-2 text-[11px]">
								<div className="rounded border border-workbench-border bg-workbench px-2 py-1.5">
									<dt className="text-muted-foreground">Measured</dt>
									<dd className="font-mono font-medium text-workbench-foreground tabular-nums">
										{formatDb(state.result.loudness.measuredLufs, 1)} LUFS
									</dd>
								</div>
								<div className="rounded border border-workbench-border bg-workbench px-2 py-1.5">
									<dt className="text-muted-foreground">Achieved</dt>
									<dd className="font-mono font-medium text-workbench-foreground tabular-nums">
										{formatDb(state.result.loudness.achievedLufs, 1)} LUFS
									</dd>
								</div>
								<div className="rounded border border-workbench-border bg-workbench px-2 py-1.5">
									<dt className="text-muted-foreground">Peak in</dt>
									<dd className="font-mono font-medium text-workbench-foreground tabular-nums">
										{formatDb(state.result.loudness.measuredPeakDbfs, 1)} dBFS
									</dd>
								</div>
								<div className="rounded border border-workbench-border bg-workbench px-2 py-1.5">
									<dt className="text-muted-foreground">Peak out</dt>
									<dd className="font-mono font-medium text-workbench-foreground tabular-nums">
										{formatDb(state.result.loudness.achievedPeakDbfs, 1)} dBFS
									</dd>
								</div>
							</dl>

							{state.result.loudness.clampedByCeiling && (
								<div className="flex items-start gap-2 rounded border border-workbench-border bg-workbench px-2.5 py-2 text-[11px] leading-4 text-muted-foreground">
									<AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
									<span>
										Peak ceiling ({state.result.loudness.peakCeilingDbfs} dBFS)
										capped gain at{" "}
										{formatDb(state.result.loudness.appliedGainDb, 1)} dB
										instead of{" "}
										{formatDb(state.result.loudness.requestedGainDb, 1)} dB.
									</span>
								</div>
							)}

							<audio
								ref={audioRef}
								className="h-9 w-full"
								controls
								src={state.previewUrl}
								aria-label="Preview exported audio"
							>
								<track kind="captions" />
							</audio>

							<Button
								className="w-full"
								onClick={handleDownload}
								size="sm"
								type="button"
								variant="secondary"
							>
								<Download className="size-3.5" />
								Download
							</Button>
						</div>
					)}
				</section>
			</div>
		</section>
	);
}
