import {
	type ReactNode,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	Separator,
	type TabNode,
	type TabRenderProps,
	Workspace,
	type WorkspaceChangedMeta,
	useWorkspaceRef,
} from "react-resizable-panels";
import { useWorkspacePointer } from "./use-workspace-pointer";
import {
	type AudioWorkbenchInspectorPanels,
	type EditingPanel,
	type WorkbenchInspectorPanels,
	type WorkbenchLayoutModel,
	type WorkbenchPanelId,
	createNarrowWorkbenchLayout,
	isWorkbenchInspectorTab,
	readWorkbenchLayout,
	rememberNarrowInspectorTab,
	saveWorkbenchLayout,
	workbenchTabsets,
} from "./workbench-layout-model";
import {
	WorkbenchPanel,
	WorkbenchPanelsProvider,
	WorkbenchTab,
} from "./workbench-panel";

const narrowQuery = "(max-width: 760px)";
function isNarrow() {
	return window.matchMedia(narrowQuery).matches;
}
function subscribeToViewport(listener: () => void) {
	const media = window.matchMedia(narrowQuery);
	media.addEventListener("change", listener);
	return () => media.removeEventListener("change", listener);
}

const workspaceClasses = {
	tabset: "workbench-tabset",
	header: "workbench-tabset-header",
	tabList: "workbench-tab-list",
	tab: "workbench-panel-tab",
	tabPanels: "workbench-tab-panels",
	tabContent: "workbench-panel-content",
	dropIndicator: "workbench-drop-indicator",
	dragPreview: "workbench-drag-preview",
};

/** Workspace owns placement; preview and editing state stay with their adapters. */
export function EditorWorkbenchLayout(
	props:
		| {
				viewer: ReactNode;
				transport: ReactNode;
				selection: ReactNode;
				timeline?: never;
				inspector?: WorkbenchInspectorPanels;
				audioInspector?: never;
		  }
		| {
				viewer: ReactNode;
				transport: ReactNode;
				timeline: ReactNode;
				selection?: never;
				inspector?: WorkbenchInspectorPanels;
				audioInspector?: never;
		  }
		| {
				viewer?: never;
				transport: ReactNode;
				timeline: ReactNode;
				selection?: never;
				inspector?: never;
				audioInspector: AudioWorkbenchInspectorPanels;
		  },
) {
	const { viewer, transport, selection, timeline, inspector, audioInspector } =
		props;
	const narrow = useSyncExternalStore(
		subscribeToViewport,
		isNarrow,
		() => false,
	);
	const viewport = narrow ? "narrow" : "desktop";
	const editingPanel: EditingPanel = audioInspector
		? "audio-timeline"
		: timeline !== undefined
			? "timeline"
			: "selection";
	const withInspector = Boolean(inspector || audioInspector);
	const workspaceRef = useWorkspaceRef<null>();
	const workspaceElement = useRef<HTMLDivElement>(null);
	const cancelWorkspacePointer = useWorkspacePointer(workspaceElement, !narrow);
	useLayoutEffect(() => {
		const element = workspaceElement.current;
		if (!element) return;
		if (narrow) {
			element.removeAttribute("data-layout-drag-ready");
			return;
		}
		let dragReady = false;
		function setDragReady(next: boolean) {
			if (next === dragReady) return;
			dragReady = next;
			if (next) {
				element?.setAttribute("data-layout-drag-ready", "");
			} else {
				element?.removeAttribute("data-layout-drag-ready");
			}
		}
		function syncModifier(event: KeyboardEvent | globalThis.PointerEvent) {
			setDragReady(event.altKey);
		}
		function clearModifier() {
			setDragReady(false);
		}
		// Pointer events reconcile modifier changes made outside this window.
		window.addEventListener("keydown", syncModifier, true);
		window.addEventListener("keyup", syncModifier, true);
		window.addEventListener("pointermove", syncModifier, true);
		window.addEventListener("blur", clearModifier);
		document.addEventListener("visibilitychange", clearModifier);
		return () => {
			element.removeAttribute("data-layout-drag-ready");
			window.removeEventListener("keydown", syncModifier, true);
			window.removeEventListener("keyup", syncModifier, true);
			window.removeEventListener("pointermove", syncModifier, true);
			window.removeEventListener("blur", clearModifier);
			document.removeEventListener("visibilitychange", clearModifier);
		};
	}, [narrow]);
	const [initial] = useState(() => {
		const desktop = readWorkbenchLayout(withInspector, editingPanel);
		return {
			viewport,
			desktop,
			model: narrow
				? createNarrowWorkbenchLayout(withInspector, desktop, editingPanel)
				: desktop,
		};
	});
	const layout = useRef({
		viewport: initial.viewport,
		desktop: initial.desktop,
	});
	const panels = useMemo(
		() => ({
			...(viewer !== undefined ? { preview: viewer } : {}),
			transport,
			[editingPanel === "selection" ? "selection" : "timeline"]:
				timeline ?? selection,
			...inspector,
			...audioInspector,
		}),
		[
			viewer,
			transport,
			timeline,
			selection,
			editingPanel,
			inspector,
			audioInspector,
		],
	);

	useLayoutEffect(() => {
		const active = layout.current;
		const workspace = workspaceRef.current;
		if (!workspace || active.viewport === viewport) return;
		if (viewport === "narrow") cancelWorkspacePointer();
		// setModel moves the existing portals; switching viewport never remounts media.
		workspace.setModel(
			viewport === "narrow"
				? createNarrowWorkbenchLayout(
						withInspector,
						active.desktop,
						editingPanel,
					)
				: active.desktop,
		);
		active.viewport = viewport;
	}, [
		cancelWorkspacePointer,
		viewport,
		withInspector,
		workspaceRef,
		editingPanel,
	]);

	function handleModelChange(
		model: WorkbenchLayoutModel,
		{ reason }: WorkspaceChangedMeta,
	) {
		const active = layout.current;
		// The model replacement during a viewport switch is not a layout edit.
		if (active.viewport !== viewport) return;
		if (viewport === "narrow") {
			if (reason !== "select") return;
			const desktop = rememberNarrowInspectorTab(active.desktop, model);
			if (!desktop) return;
			active.desktop = desktop;
		} else {
			let narrowInspectorTab = active.desktop.narrowInspectorTab;
			if (reason === "set-model") narrowInspectorTab = undefined;
			if (reason === "select") {
				const previousSelections = new Set(
					workbenchTabsets(active.desktop.root).map(
						(group) => group.selectedId,
					),
				);
				const selectedTab = workbenchTabsets(model.root)
					.map((group) => group.selectedId)
					.find((id) => !previousSelections.has(id));
				if (isWorkbenchInspectorTab(selectedTab))
					narrowInspectorTab = selectedTab;
			}
			active.desktop = narrowInspectorTab
				? { ...model, narrowInspectorTab }
				: model;
		}
		saveWorkbenchLayout(active.desktop, editingPanel);
	}

	return (
		<WorkbenchPanelsProvider
			panels={panels}
			disabled={narrow}
			editingPanel={editingPanel}
			withInspector={withInspector}
		>
			<Workspace
				aria-label="Editor workbench layout"
				className="workbench-workspace"
				classNames={workspaceClasses}
				defaultModel={initial.model}
				disableDrop={narrow}
				disabled={narrow}
				elementRef={workspaceElement}
				hiddenTabBehavior="keep-mounted"
				onModelChanged={handleModelChange}
				renderSeparator={renderSeparator}
				renderTab={renderTab}
				renderTabContent={renderTabContent}
				tabsetMinHeight="48px"
				tabsetMinWidth="200px"
				workspaceRef={workspaceRef}
			/>
		</WorkbenchPanelsProvider>
	);
}

function renderTabContent(tab: TabNode<null>) {
	return <WorkbenchPanel id={tab.id as WorkbenchPanelId} />;
}
function renderTab(tab: TabNode<null>, props: TabRenderProps) {
	return <WorkbenchTab tab={tab} tabProps={props} />;
}
function renderSeparator() {
	return <Separator className="workbench-panel-separator" />;
}
