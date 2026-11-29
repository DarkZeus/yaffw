/* @vitest-environment jsdom */

import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMediaAssetInspection } from "@/editor-core/local-file-analysis";
import { evaluateRuntimeSupport } from "@/editor-core/runtime-capabilities";
import type {
	DefaultExportRunner,
	DefaultExportRunnerResult,
} from "../../export/types/default-export-runner.types";
import type { WorkbenchInspectorPanels } from "../../workbench/frame/workbench-layout-model";
import { EditorNextRouteTestHarness } from "./editor-next-route-test-harness";

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

const previewRenderStats = vi.hoisted(() => ({
	audioPanelRenderCount: 0,
	nativePreviewRenderCount: 0,
}));

vi.mock("../../preview/player/native-preview-player", async () => {
	const React = await import("react");
	const { EditorWorkbenchLayout } =
		await import("../../workbench/frame/editor-workbench-layout");

	return {
		NativePreviewPlayer: React.memo(function MockNativePreviewPlayer(props: {
			asset: { label: string };
			inspector?: WorkbenchInspectorPanels;
		}) {
			previewRenderStats.nativePreviewRenderCount += 1;
			const [playheadUs, setPlayheadUs] = React.useState(0);

			return React.createElement(
				"section",
				{ "aria-label": `Preview for ${props.asset.label}` },
				React.createElement(EditorWorkbenchLayout, {
					viewer: null,
					transport: null,
					selection: null,
					inspector: props.inspector,
				}),
				React.createElement(
					"output",
					{ "aria-label": "Preview playhead" },
					playheadUs,
				),
				React.createElement(
					"button",
					{
						onClick: () => {
							setPlayheadUs(1_000_000);
						},
						type: "button",
					},
					"Report preview playhead",
				),
			);
		}),
	};
});

vi.mock("../../audio/panel/audio-panel", async () => {
	const React = await import("react");

	return {
		AudioPanel: React.memo(function MockAudioPanel() {
			previewRenderStats.audioPanelRenderCount += 1;

			return React.createElement("section", {
				"aria-label": "Audio panel",
			});
		}),
	};
});

beforeEach(() => {
	previewRenderStats.audioPanelRenderCount = 0;
	previewRenderStats.nativePreviewRenderCount = 0;
	Object.defineProperty(URL, "createObjectURL", {
		configurable: true,
		value: vi.fn(() => "blob:editor-next-preview"),
	});
	Object.defineProperty(URL, "revokeObjectURL", {
		configurable: true,
		value: vi.fn(),
	});
});

afterEach(() => {
	cleanup();
	window.localStorage.clear();
	vi.restoreAllMocks();
	restoreObjectUrl("createObjectURL", originalCreateObjectURL);
	restoreObjectUrl("revokeObjectURL", originalRevokeObjectURL);
});

describe("EditorNextRoute preview render isolation", () => {
	it("keeps playhead updates inside the preview without re-rendering the Audio panel", async () => {
		render(
			<EditorNextRouteTestHarness
				createAssetId={() => "asset-preview-render-isolation"}
				createDraftId={() => "draft-preview-render-isolation"}
				initialRuntime={supportedRuntime}
				inspectLocalAsset={async () => supportedInspection}
			/>,
		);

		fireEvent.change(screen.getByLabelText("Local media file"), {
			target: {
				files: [
					new File(["video"], "render-isolation.mp4", {
						type: "video/mp4",
					}),
				],
			},
		});

		await waitFor(() => {
			expect(
				screen.getByLabelText("Preview for render-isolation.mp4"),
			).toBeTruthy();
		});

		openAudioTab();
		await waitFor(() => {
			expect(screen.getByLabelText("Audio panel")).toBeTruthy();
		});

		const nativePreviewRenderCount =
			previewRenderStats.nativePreviewRenderCount;
		const audioPanelRenderCount = previewRenderStats.audioPanelRenderCount;

		fireEvent.click(
			screen.getByRole("button", { name: "Report preview playhead" }),
		);

		await waitFor(() => {
			expect(screen.getByLabelText("Preview playhead").textContent).toContain(
				"1000000",
			);
		});

		expect(previewRenderStats.nativePreviewRenderCount).toBe(
			nativePreviewRenderCount + 1,
		);
		expect(previewRenderStats.audioPanelRenderCount).toBe(
			audioPanelRenderCount,
		);
	});

	it("does not re-render NativePreviewPlayer or AudioPanel on export progress ticks", async () => {
		let resolveExport: (value: DefaultExportRunnerResult) => void = () => {};
		const exportRun = vi.fn<DefaultExportRunner["run"]>(
			() =>
				new Promise<DefaultExportRunnerResult>((resolve) => {
					resolveExport = resolve;
				}),
		);

		render(
			<EditorNextRouteTestHarness
				createAssetId={() => "asset-export-progress-isolation"}
				createDraftId={() => "draft-export-progress-isolation"}
				createExportJobId={() => "export-progress-isolation"}
				defaultExportRunner={{ run: exportRun }}
				initialRuntime={supportedRuntime}
				inspectLocalAsset={async () => supportedInspection}
			/>,
		);

		fireEvent.change(screen.getByLabelText("Local media file"), {
			target: {
				files: [
					new File(["video"], "export-progress.mp4", { type: "video/mp4" }),
				],
			},
		});

		await waitFor(() => {
			expect(
				screen.getByLabelText("Preview for export-progress.mp4"),
			).toBeTruthy();
		});

		const exportTab = screen.getByRole("tab", { name: "Export" });
		fireEvent.mouseDown(exportTab, { button: 0, ctrlKey: false });
		fireEvent.click(exportTab);
		fireEvent.click(screen.getByRole("button", { name: "Start export" }));

		const request = exportRun.mock.calls[0]?.[0];
		expect(request).toBeTruthy();

		const nativePreviewRenderCount =
			previewRenderStats.nativePreviewRenderCount;
		const audioPanelRenderCount = previewRenderStats.audioPanelRenderCount;

		act(() => {
			request?.onProgress({ completedRatio: 0.25, phase: "encoding" });
			request?.onProgress({ completedRatio: 0.5, phase: "encoding" });
			request?.onProgress({ completedRatio: 0.75, phase: "encoding" });
		});

		expect(
			screen
				.getByRole("progressbar", { name: "Export progress" })
				.getAttribute("aria-valuenow"),
		).toBe("75");
		expect(previewRenderStats.nativePreviewRenderCount).toBe(
			nativePreviewRenderCount,
		);
		expect(previewRenderStats.audioPanelRenderCount).toBe(
			audioPanelRenderCount,
		);

		await act(async () => {
			resolveExport({ blob: new Blob(["done"], { type: "video/mp4" }) });
		});
	});
});

const supportedRuntime = evaluateRuntimeSupport({
	fileApi: true,
	mediaSource: true,
	objectUrl: true,
	videoDecoder: true,
	videoEncoder: true,
});

const supportedInspection = {
	audioTracks: [
		{
			channels: 2,
			codec: "aac",
			id: "audio-1",
			language: "eng",
			label: "Voice",
			sampleRate: 48_000,
		},
	],
	durationUs: 12_000_000,
	frameTiming: {
		analysis: {
			averageFrameRate: 30,
			frameRateIsConstant: true,
			maxFrameRate: 30,
			medianFrameRate: 30,
			minFrameRate: 30,
			probedPacketCount: 256,
			underlyingFrameRate: 30,
		},
		fps: 30,
		frameDurationUs: 33_333,
		source: "known",
	},
	videoTracks: [
		{
			codec: "avc",
			height: 1080,
			id: "video-1",
			label: "Main",
			width: 1920,
		},
	],
} satisfies LocalMediaAssetInspection;

function openAudioTab() {
	const tab = screen.getByRole("tab", { name: "Audio" });
	fireEvent.mouseDown(tab, { button: 0, ctrlKey: false });
	fireEvent.click(tab);
}

function restoreObjectUrl(
	key: "createObjectURL" | "revokeObjectURL",
	value: typeof URL.createObjectURL | typeof URL.revokeObjectURL | undefined,
) {
	if (value) {
		Object.defineProperty(URL, key, {
			configurable: true,
			value,
		});
		return;
	}

	delete URL[key];
}
