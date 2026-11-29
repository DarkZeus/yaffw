import {
	type ChangeEvent,
	createContext,
	useCallback,
	useContext,
	useMemo,
} from "react";
import type { RuntimeSupport } from "@/editor-core/runtime-capabilities";
import {
	type ExportSessionState,
	canCloseEditorSession,
} from "@/editor-core/session";
import { PreviewAudioMonitoringProvider } from "../../audio/engine/preview-audio-monitoring-provider";
import { PreviewMeteringProvider } from "../../audio/meters/preview-metering-provider";
import { AudioPanel } from "../../audio/panel/audio-panel";
import {
	ExportInspectorPanel,
	type ExportInspectorPanelProps,
} from "../../export/inspector/export-inspector";
import { MediaAssetContextPanel } from "../../media-asset/panel/media-asset-context";
import { NativePreviewPlayer } from "../../preview/player/native-preview-player";
import {
	EditorSessionShell,
	EditorWorkbenchFrame,
	UnsupportedRuntimeState,
} from "../../workbench/frame/editor-workbench";
import type { SingleAssetEditingSession } from "../session/use-single-asset-editing-session";

const ReadyExportStateContext = createContext<ExportSessionState | null>(null);

export function EditorNextRouteComposition({
	editingSession: { commands, localFileInputKey, preview, session },
	runtime,
}: {
	editingSession: SingleAssetEditingSession;
	runtime: RuntimeSupport;
}) {
	function handleLocalFileSelected(event: ChangeEvent<HTMLInputElement>) {
		const file = event.currentTarget.files?.[0];

		if (!file) {
			return;
		}

		event.currentTarget.blur();
		void commands.importLocalFile(file);
	}

	function handleLocalFileDropped(file: File) {
		void commands.importLocalFile(file);
	}

	const handleStartExport = useCallback(() => {
		void commands.startDefaultExport();
	}, [commands]);

	const readySession = session.status === "ready" ? session : null;
	const readyAsset = readySession?.asset ?? null;
	const readySelection = readySession?.selection ?? null;
	const readyAudioMix = readySession?.audioMix ?? null;
	const readyExport = readySession?.export ?? null;
	const readyOutputSettings = readySession?.outputSettings ?? null;
	const readyRuntime = readySession?.runtime ?? null;
	const selectionEditingDisabled = readyExport?.status === "running";

	const readyMediaAssetContext = useMemo(
		() =>
			readyAsset && readySelection ? (
				<MediaAssetContextPanel
					asset={readyAsset}
					onSelectionEndCommitRequested={commands.setSelectionEndFromPlayhead}
					onSelectionReplaceRequested={commands.setSelectionRange}
					onSelectionStartCommitRequested={
						commands.setSelectionStartFromPlayhead
					}
					selection={readySelection}
					selectionEditingDisabled={selectionEditingDisabled}
				/>
			) : null,
		[readyAsset, readySelection, selectionEditingDisabled, commands],
	);
	const readyAudioPanel = useMemo(
		() =>
			readyAsset && readyAudioMix ? (
				<AudioPanel
					asset={readyAsset}
					audioEditingDisabled={selectionEditingDisabled}
					audioMix={readyAudioMix}
					onAudioTrackChannelModeChange={commands.setAudioTrackChannelMode}
					onAudioTrackIncludedChange={commands.setAudioTrackIncluded}
					onAudioTrackVolumePercentChange={commands.setAudioTrackVolumePercent}
				/>
			) : null,
		[readyAsset, readyAudioMix, selectionEditingDisabled, commands],
	);
	const readyExportInspector = useMemo(
		() =>
			readyAsset &&
			readyAudioMix &&
			readyOutputSettings &&
			readyRuntime &&
			readySelection ? (
				<ConnectedExportInspectorPanel
					asset={readyAsset}
					audioMix={readyAudioMix}
					onCancelExport={commands.cancelDefaultExport}
					onDownloadGeneratedMedia={commands.downloadGeneratedMedia}
					onApplyOutputSettings={commands.applyOutputSettings}
					onStartExport={handleStartExport}
					outputSettings={readyOutputSettings}
					runtime={readyRuntime}
					selection={readySelection}
				/>
			) : null,
		[
			readyAsset,
			readyAudioMix,
			readyOutputSettings,
			readyRuntime,
			readySelection,
			commands,
			handleStartExport,
		],
	);
	const isReady = readySession !== null;
	const readyInspector = useMemo(
		() =>
			isReady
				? {
						media: readyMediaAssetContext,
						audio: readyAudioPanel,
						export: readyExportInspector,
					}
				: undefined,
		[isReady, readyMediaAssetContext, readyAudioPanel, readyExportInspector],
	);
	const readyPreviewPlayer =
		session.status === "ready" && preview ? (
			<NativePreviewPlayer
				closeFileDisabled={!canCloseEditorSession(session)}
				onCloseFileRequested={commands.requestCloseFile}
				inspector={readyInspector}
				activeMediaAssetCleanupScope={preview.cleanupScope}
				asset={session.asset}
				audioMix={session.audioMix}
				onAudioTrackIncludedChange={commands.setAudioTrackIncluded}
				onSelectionEndRequested={commands.setSelectionEndFromPlayhead}
				onSelectionRangeMoveRequested={commands.moveSelectionRange}
				onSelectionReplaceRequested={commands.setSelectionRange}
				onSelectionResetRequested={commands.resetSelection}
				onSelectionStartRequested={commands.setSelectionStartFromPlayhead}
				selection={session.selection}
				selectionEditingDisabled={selectionEditingDisabled}
				shortcutsDisabled={selectionEditingDisabled}
				source={preview.source}
			/>
		) : null;

	const editorWorkbench = (
		<EditorWorkbenchFrame
			activeAsset={session.status === "ready" ? session.asset : null}
			runtime={runtime}
		>
			{session.status === "unsupported-runtime" ? (
				<UnsupportedRuntimeState session={session} />
			) : (
				<EditorSessionShell
					localFileInputKey={localFileInputKey}
					onLocalFileDropped={handleLocalFileDropped}
					onLocalFileSelected={handleLocalFileSelected}
					previewPlayer={readyPreviewPlayer}
					session={session}
				/>
			)}
		</EditorWorkbenchFrame>
	);

	return session.status === "ready" ? (
		<ReadyExportStateContext value={readyExport}>
			<PreviewAudioMonitoringProvider
				key={session.asset.id}
				assetId={session.asset.id}
			>
				<PreviewMeteringProvider asset={session.asset}>
					{editorWorkbench}
				</PreviewMeteringProvider>
			</PreviewAudioMonitoringProvider>
		</ReadyExportStateContext>
	) : (
		editorWorkbench
	);
}

function ConnectedExportInspectorPanel(
	props: Omit<ExportInspectorPanelProps, "exportState">,
) {
	const exportState = useContext(ReadyExportStateContext);
	if (!exportState) return null;
	return <ExportInspectorPanel {...props} exportState={exportState} />;
}
