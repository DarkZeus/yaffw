import { Loader2 } from "lucide-react";
import { Activity, lazy, Suspense, useEffect, useMemo, useState } from "react";
import { detectRuntimeSupport } from "@/editor-core/runtime-capabilities";
import { useSingleAssetEditingSession } from "../session/use-single-asset-editing-session";
import { EditorNextRouteComposition } from "./editor-next-route-composition";

const loadAudioWorkspace = () => import("@/editor-audio/AudioWorkspace");
const AudioWorkspace = lazy(loadAudioWorkspace);
const WORKSPACE_STORAGE_KEY = "yaffw-last-workspace";
const WORKSPACES = ["Cut", "Audio"] as const;
type Workspace = (typeof WORKSPACES)[number];

function WorkspaceLoadingFallback({ label }: { label: string }) {
	return (
		<output
			aria-live="polite"
			className="workbench cinema-workbench flex items-center justify-center bg-workbench text-muted-foreground"
		>
			<span className="inline-flex items-center gap-2 text-xs">
				<Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
				<span>{label}</span>
			</span>
		</output>
	);
}

function lastWorkspace(): Workspace {
	try {
		const saved = localStorage.getItem(WORKSPACE_STORAGE_KEY);
		if (saved === "Audio") return saved;
	} catch {
		// Browser preferences can be unavailable.
	}
	return "Cut";
}

export function EditorNextRoute() {
	const runtime = useMemo(() => detectRuntimeSupport(), []);
	const editingSession = useSingleAssetEditingSession({ runtime });
	const [workspace, setWorkspace] = useState(lastWorkspace);
	const [openedAudio, setOpenedAudio] = useState(workspace === "Audio");

	// Warm lazy workspace chunks during idle time so switching tabs is instant
	useEffect(() => {
		const prefetch = () => {
			void loadAudioWorkspace();
		};
		if (typeof window !== "undefined" && "requestIdleCallback" in window) {
			const id = window.requestIdleCallback(prefetch, { timeout: 1500 });
			return () => window.cancelIdleCallback(id);
		}
		const timer = setTimeout(prefetch, 600);
		return () => clearTimeout(timer);
	}, []);
	const { session, preview } = editingSession;
	const cutSelectionHandoff = useMemo(
		() =>
			session.status === "ready" &&
			preview &&
			session.asset.tracks.audio.length > 0
				? {
						asset: session.asset,
						file: preview.source,
						selection: session.selection,
					}
				: null,
		[preview, session],
	);

	return (
		<div className="editor-pages">
			<nav
				aria-label="Editor workspace"
				className="workbench flex h-9 items-center gap-1 border-b border-workbench-border bg-workbench px-2 text-xs"
			>
				{WORKSPACES.map((page) => (
					<button
						type="button"
						key={page}
						aria-pressed={workspace === page}
						className="rounded px-4 py-1 text-muted-foreground aria-pressed:bg-workbench-hover aria-pressed:text-workbench-foreground"
						onPointerEnter={() => {
							if (page === "Audio") void loadAudioWorkspace();
						}}
						onFocus={() => {
							if (page === "Audio") void loadAudioWorkspace();
						}}
						onClick={() => {
							if (page === "Audio") setOpenedAudio(true);
							setWorkspace(page);
							try {
								localStorage.setItem(WORKSPACE_STORAGE_KEY, page);
							} catch {
								// Workspace switching still works for this tab.
							}
						}}
					>
						{page}
					</button>
				))}
			</nav>
			<Activity mode={workspace === "Cut" ? "visible" : "hidden"}>
				<EditorNextRouteComposition
					editingSession={editingSession}
					runtime={runtime}
				/>
			</Activity>
			{openedAudio && (
				<Suspense
					fallback={<WorkspaceLoadingFallback label="Opening Audio…" />}
				>
					<AudioWorkspace
						active={workspace === "Audio"}
						cutSelectionHandoff={cutSelectionHandoff}
					/>
				</Suspense>
			)}
		</div>
	);
}
