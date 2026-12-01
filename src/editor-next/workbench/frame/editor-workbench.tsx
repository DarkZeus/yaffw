import { AlertTriangle, Scissors } from "lucide-react";
import {
	type ChangeEvent,
	type MouseEvent,
	type ReactNode,
	useRef,
} from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import type { ReadyMediaAsset } from "@/editor-core/model";
import type { RuntimeSupport } from "@/editor-core/runtime-capabilities";
import type { EditorSessionState } from "@/editor-core/session";
import { MediaDropZone } from "@/editor-timeline";
import { pickLocalFiles } from "@/lib/local-file-picker";
import {
	audioExtensions,
	localMediaFileAccept,
	useLocalFileDrop,
	videoExtensions,
} from "./use-local-file-drop";
import { WorkbenchAppearance } from "./workbench-appearance";

export type EditorWorkbenchFrameProps = {
	activeAsset: ReadyMediaAsset | null;
	children: ReactNode;
	runtime: RuntimeSupport;
};

export type UnsupportedRuntimeStateProps = {
	session: Extract<EditorSessionState, { status: "unsupported-runtime" }>;
};

export type EditorSessionShellProps = {
	localFileInputKey: number;
	onLocalFileDropped: (file: File) => void;
	onLocalFileSelected: (event: ChangeEvent<HTMLInputElement>) => void;
	previewPlayer: ReactNode;
	session: Exclude<EditorSessionState, { status: "unsupported-runtime" }>;
};

type NonReadyEditorSession = Exclude<
	EditorSessionShellProps["session"],
	{ status: "ready" }
>;

const supportedFormatLabels = [
	"MP4",
	"MOV",
	"MKV",
	"WebM",
	"WAV",
	"MP3",
	"M4A",
	"FLAC",
	"OGG",
];
const dragPrompts = {
	accepted: "Release to open",
	rejected: "Invalid file type",
	unverified: "Release to check file type",
};

export function EditorWorkbenchFrame({
	activeAsset,
	children,
	runtime,
}: EditorWorkbenchFrameProps) {
	return (
		<main className="workbench cinema-workbench">
			{!activeAsset && (
				<header aria-label="Editor workbench top bar" className="cinema-header">
					<div className="cinema-brand">
						<Scissors aria-hidden="true" className="cinema-mark" />
						<h1>YAFFW</h1>
					</div>
					<WorkbenchAppearance />
				</header>
			)}
			<div className="cinema-stage" data-editing={activeAsset !== null}>
				{children}
			</div>
			{!runtime.supported && (
				<footer className="cinema-footer">
					<span>Runtime blocked</span>
				</footer>
			)}
		</main>
	);
}

export function UnsupportedRuntimeState({
	session,
}: UnsupportedRuntimeStateProps) {
	const missing = session.runtime.supported ? [] : session.runtime.missing;

	return (
		<section
			aria-label="Editor workbench session"
			className="grid min-h-[calc(100vh-5rem)]"
		>
			<section
				aria-label="Workbench center region"
				className="grid min-h-[28rem] place-items-center rounded-md border border-workbench-border bg-workbench-viewer p-6"
			>
				<div className="grid w-full max-w-3xl gap-4">
					<Alert variant="destructive" className="max-w-3xl">
						<AlertTriangle aria-hidden="true" />
						<AlertTitle>Unsupported runtime</AlertTitle>
						<AlertDescription>
							<p>{session.message}</p>
							<p>
								The editor workbench requires a supported runtime before a local
								media asset can be imported.
							</p>
							{missing.length > 0 ? (
								<p>Missing capability keys: {missing.join(", ")}</p>
							) : null}
						</AlertDescription>
					</Alert>
					<RuntimeChecksPanel session={session} />
				</div>
			</section>
		</section>
	);
}

export function EditorSessionShell({
	localFileInputKey,
	onLocalFileDropped,
	onLocalFileSelected,
	previewPlayer,
	session,
}: EditorSessionShellProps) {
	if (session.status !== "ready") {
		return (
			<section
				aria-label="Editor workbench session"
				className="grid h-full min-h-[28rem]"
			>
				<section
					aria-label="Workbench center region"
					className="h-full min-h-[28rem] overflow-hidden bg-workbench-viewer"
				>
					<div aria-label="Workbench preview region" className="h-full">
						<NonReadyImportSurface
							localFileInputKey={localFileInputKey}
							onLocalFileDropped={onLocalFileDropped}
							onLocalFileSelected={onLocalFileSelected}
							session={session}
						/>
					</div>
				</section>
			</section>
		);
	}

	return (
		<section aria-label="Editor workbench session" className="cinema-session">
			{previewPlayer}
		</section>
	);
}

function NonReadyImportSurface({
	localFileInputKey,
	onLocalFileDropped,
	onLocalFileSelected,
	session,
}: {
	localFileInputKey: number;
	onLocalFileDropped: EditorSessionShellProps["onLocalFileDropped"];
	onLocalFileSelected: EditorSessionShellProps["onLocalFileSelected"];
	session: NonReadyEditorSession;
}) {
	const copy = workbenchNonReadyStateCopy(session);
	const isProcessing = session.status === "loading";
	const dragState = useLocalFileDrop(session.importEnabled, onLocalFileDropped);

	const standardPicker = useRef(false);
	function browse(event: MouseEvent<HTMLInputElement>) {
		if (standardPicker.current) return;
		const picked = pickLocalFiles({
			types: [
				{
					description: "Video and audio files",
					accept: {
						"video/*": videoExtensions,
						"audio/*": audioExtensions,
					},
				},
			],
		});
		if (!picked) return;
		event.preventDefault();
		const input = event.currentTarget;
		function fallback() {
			standardPicker.current = true;
			try {
				input.click();
			} finally {
				standardPicker.current = false;
			}
		}
		void picked.then((files) => {
			if (!files) fallback();
			else if (files[0]) onLocalFileDropped(files[0]);
		}, fallback);
	}

	return (
		<MediaDropZone
			busy={isProcessing}
			description={copy.description}
			disabled={!session.importEnabled}
			dragState={dragState}
			dropZoneTestId="editor-next-drop-zone"
			fileInput={
				<Input
					accept={localMediaFileAccept}
					aria-label="Local media file"
					className="sr-only"
					disabled={!session.importEnabled}
					id="editor-next-local-file"
					key={localFileInputKey}
					onChange={onLocalFileSelected}
					onClick={browse}
					type="file"
				/>
			}
			footer={
				session.status === "loading" || session.status === "failure" ? (
					<div className="px-0.5">
						<SessionStatusLine session={session} />
					</div>
				) : undefined
			}
			headingLevel="h3"
			inputHtmlFor="editor-next-local-file"
			prompt={
				dragState !== "idle"
					? dragPrompts[dragState]
					: isProcessing
						? "Opening file…"
						: "Drop a video or audio file or click to browse"
			}
			rejectedHint="Choose a video or audio file."
			supportedFormats={supportedFormatLabels}
			title={copy.title}
		/>
	);
}

function workbenchNonReadyStateCopy(session: NonReadyEditorSession) {
	switch (session.status) {
		case "empty":
			return {
				description: null,
				title: "Open a media file",
			};
		case "failure":
			return {
				description: "Try another video or audio file.",
				title: "Couldn’t open file",
			};
		case "loading":
			return {
				description: null,
				title: "Opening file",
			};
	}
}

function RuntimeChecksPanel({ session }: { session: EditorSessionState }) {
	return (
		<section className="flex flex-col gap-3 rounded-md border bg-card p-4">
			<h2 className="text-sm font-semibold tracking-tight">Browser support</h2>
			<ul className="flex flex-col gap-3 text-sm text-muted-foreground">
				{runtimeCheckRows(session.runtime).map((row) => (
					<li
						className="flex items-center justify-between gap-3"
						key={row.label}
					>
						<span>{row.label}</span>
						<Badge variant={row.available ? "secondary" : "destructive"}>
							{row.available ? "Ready" : "Missing"}
						</Badge>
					</li>
				))}
			</ul>
		</section>
	);
}

function runtimeCheckRows(runtime: EditorSessionState["runtime"]) {
	return [
		{
			available: runtime.capabilities.videoDecoder,
			label: "Video decoder",
		},
		{
			available: runtime.capabilities.videoEncoder,
			label: "Video encoder",
		},
		{
			available: runtime.capabilities.mediaSource,
			label: "Media source",
		},
		{
			available: runtime.capabilities.objectUrl && runtime.capabilities.fileApi,
			label: "Local file APIs",
		},
	];
}

function SessionStatusLine({ session }: { session: NonReadyEditorSession }) {
	if (session.status === "loading") {
		return (
			<p className="text-xs leading-5 text-muted-foreground">
				{session.draft.label}
			</p>
		);
	}

	if (session.status === "failure") {
		return (
			<Alert>
				<AlertTriangle aria-hidden="true" />
				<AlertTitle>{session.message}</AlertTitle>
				{session.technicalDetails ? (
					<AlertDescription>
						<details className="mt-2">
							<summary className="cursor-pointer font-medium">
								Technical details
							</summary>
							<p className="mt-2">{session.technicalDetails}</p>
						</details>
					</AlertDescription>
				) : null}
			</Alert>
		);
	}

	return null;
}
