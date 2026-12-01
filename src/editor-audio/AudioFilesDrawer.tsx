import { FileCheck, Film, Music2, Plus, Upload } from "lucide-react";
import { type DragEvent, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { AudioWaveformCanvas } from "./AudioWaveformCanvas";
import {
	formatBytes,
	formatChannels,
	formatSampleRate,
	formatShortTime,
} from "./format";
import type {
	AudioMediaSourcePool,
	AudioSourceRecord,
	AudioSourceStream,
} from "./media-source-pool";

export type AudioFilesDrawerProps = {
	sources: readonly AudioSourceRecord[];
	/** Number of timeline clips currently referencing each sourceId. */
	sourceClipCounts: ReadonlyMap<string, number>;
	/** Source IDs added directly to Files recently so users can spot them immediately. */
	newSourceIds: ReadonlySet<string>;
	pool: AudioMediaSourcePool;
	poolVersion: number;
	focusedTrackName: string | null;
	hasCutAudioHandoff?: boolean;
	importBusy?: boolean;
	onPickFiles: () => void;
	onDropFiles: (files: FileList) => void;
	onInsertCutSelection?: () => void;
	onPlaceSource: (
		source: AudioSourceRecord,
		stream?: AudioSourceStream,
	) => void;
};

function isExternalFileDrag(event: DragEvent<HTMLElement>): boolean {
	const types = event.dataTransfer.types;
	return (
		types.includes("Files") &&
		!types.includes("application/x-yaffw-audio-source")
	);
}

export function AudioFilesDrawer({
	sources,
	sourceClipCounts,
	newSourceIds,
	pool,
	poolVersion,
	focusedTrackName,
	hasCutAudioHandoff = false,
	importBusy = false,
	onPickFiles,
	onDropFiles,
	onInsertCutSelection,
	onPlaceSource,
}: AudioFilesDrawerProps) {
	const [draggingFiles, setDraggingFiles] = useState(false);
	const dragDepthRef = useRef(0);

	const handleDragEnter = (event: DragEvent<HTMLElement>) => {
		if (!isExternalFileDrag(event)) return;
		event.preventDefault();
		dragDepthRef.current += 1;
		setDraggingFiles(true);
	};

	const handleDragOver = (event: DragEvent<HTMLElement>) => {
		if (!isExternalFileDrag(event)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
		if (!draggingFiles) setDraggingFiles(true);
	};

	const handleDragLeave = (event: DragEvent<HTMLElement>) => {
		if (!isExternalFileDrag(event)) return;
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) {
			setDraggingFiles(false);
		}
	};

	const handleDrop = (event: DragEvent<HTMLElement>) => {
		if (!isExternalFileDrag(event)) return;
		event.preventDefault();
		dragDepthRef.current = 0;
		setDraggingFiles(false);
		if (event.dataTransfer.files.length > 0) {
			onDropFiles(event.dataTransfer.files);
		}
	};

	return (
		<section
			aria-label="Audio files"
			data-dragging-files={draggingFiles ? "true" : undefined}
			className="relative flex h-full min-h-full min-w-0 flex-col"
			data-pool-version={poolVersion}
		>
			<div
				className={cn(
					"relative flex min-h-full flex-1 flex-col gap-3 rounded-md px-1 pb-6 transition-colors duration-150",
					draggingFiles && "bg-workbench-selected/5",
				)}
				onDragEnter={handleDragEnter}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="secondary"
							size="sm"
							disabled={importBusy}
							onClick={onPickFiles}
						>
							<Upload className="size-3.5" aria-hidden="true" />
							{importBusy ? "Importing…" : "Add files"}
						</Button>
						{hasCutAudioHandoff && onInsertCutSelection && (
							<Button
								variant="ghost"
								size="sm"
								disabled={importBusy}
								onClick={onInsertCutSelection}
							>
								Insert Cut selection
							</Button>
						)}
					</div>
				</div>

				{sources.length === 0 ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-workbench-border-strong bg-workbench-viewer/60 px-4 py-8 text-center">
						<Upload
							aria-hidden="true"
							className="size-5 text-muted-foreground"
						/>
						<p className="text-xs font-medium text-workbench-foreground">
							Drop audio or video files anywhere here
						</p>
						<p className="text-[11px] text-muted-foreground">
							Drag items onto any track or below to create one
						</p>
					</div>
				) : (
					<>
						<ul className="flex flex-col gap-2">
							{sources.map((source) => {
								const clipCount = sourceClipCounts.get(source.id) ?? 0;
								const isNew = newSourceIds.has(source.id) && clipCount === 0;
								const isUnused = clipCount === 0;
								return (
									<li
										key={source.id}
										data-source-status={
											isNew ? "new" : isUnused ? "unused" : "used"
										}
										className={cn(
											"flex flex-col gap-2 rounded-md border bg-workbench-viewer p-2.5 transition-colors",
											isNew
												? "border-workbench-selected/70 shadow-[inset_3px_0_0_var(--workbench-selected)]"
												: "border-workbench-border",
										)}
									>
										<div className="flex items-center gap-2">
											<span
												className="inline-flex shrink-0 text-muted-foreground"
												title={
													source.hasVideo
														? "Video file (audio extracted)"
														: "Audio file"
												}
											>
												{source.hasVideo ? (
													<Film className="size-3.5" />
												) : (
													<Music2 className="size-3.5" />
												)}
											</span>
											<span
												className="min-w-0 flex-1 truncate text-xs font-medium text-workbench-foreground"
												title={source.name}
											>
												{source.name}
											</span>
											{isNew ? (
												<Badge
													variant="secondary"
													className="h-4 border border-workbench-selected/50 bg-workbench-selected/15 px-1.5 text-[10px] font-medium text-workbench-selected"
												>
													New
												</Badge>
											) : clipCount > 0 ? (
												<span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
													{clipCount} {clipCount === 1 ? "clip" : "clips"}
												</span>
											) : (
												<span className="shrink-0 text-[10px] text-muted-foreground">
													Unused
												</span>
											)}
											{source.streams.length > 1 && (
												<Button
													type="button"
													size="icon"
													variant="ghost"
													className="size-7 shrink-0"
													aria-label={`Append ${source.name} to timeline`}
													title="Append all streams to timeline"
													onClick={() => onPlaceSource(source)}
												>
													<Plus className="size-3.5" />
												</Button>
											)}
										</div>
										<div className="text-[11px] text-muted-foreground tabular-nums">
											{formatShortTime(source.durationUs)},{" "}
											{formatBytes(source.fileSizeBytes)}
										</div>
										{source.streams.map((stream) => {
											const wf = pool.getWaveform(source.id, stream.streamId);
											const showStreamName =
												source.streams.length > 1 ||
												stream.name !== source.name;
											return (
												<div
													key={stream.streamId}
													className="flex cursor-grab items-center gap-2 rounded border border-workbench-border/80 bg-workbench px-2 py-1.5 active:cursor-grabbing"
													draggable
													onDragStart={(e) => {
														e.dataTransfer.setData(
															"application/x-yaffw-audio-source",
															JSON.stringify({
																sourceId: source.id,
																streamId: stream.streamId,
															}),
														);
														e.dataTransfer.effectAllowed = "copy";
													}}
												>
													<div className="h-6 w-14 shrink-0 overflow-hidden rounded-sm bg-workbench-viewer">
														<AudioWaveformCanvas
															samples={
																wf?.status === "ready" ? wf.samples : null
															}
															sourceDurationUs={stream.durationUs}
															fromUs={0}
															toUs={stream.durationUs}
															loading={wf?.status === "loading"}
														/>
													</div>
													<div className="min-w-0 flex-1">
														{showStreamName && (
															<div
																className="truncate text-xs font-medium text-workbench-foreground"
																title={stream.name}
															>
																{stream.name}
															</div>
														)}
														<div className="truncate text-[11px] text-muted-foreground tabular-nums">
															{stream.codec.toUpperCase()},{" "}
															{formatSampleRate(stream.sampleRate)},{" "}
															{formatChannels(stream.channels)}
														</div>
													</div>
													<Button
														type="button"
														size="icon"
														variant="ghost"
														className="size-7 shrink-0"
														aria-label={`Place stream ${stream.name} on ${focusedTrackName ?? "A1"}`}
														title={`Place on ${focusedTrackName ?? "A1"}`}
														onClick={() => onPlaceSource(source, stream)}
													>
														<Plus className="size-3.5" />
													</Button>
												</div>
											);
										})}
									</li>
								);
							})}
						</ul>

						<div className="mt-auto flex flex-1 items-center justify-center rounded-md border border-dashed border-workbench-border/80 px-3 py-4 text-center text-[11px] text-muted-foreground">
							Drop audio or video files anywhere in Files to add
						</div>
					</>
				)}

				{draggingFiles && (
					<div
						aria-live="polite"
						className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed border-workbench-selected bg-workbench/90 p-4 text-center backdrop-blur-[2px]"
					>
						<FileCheck
							aria-hidden="true"
							className="size-6 text-workbench-selected"
						/>
						<p className="text-xs font-semibold text-workbench-selected">
							Release to add to Files
						</p>
						<p className="text-[11px] text-muted-foreground">
							New files will appear at the top with a New badge
						</p>
					</div>
				)}
			</div>
		</section>
	);
}
