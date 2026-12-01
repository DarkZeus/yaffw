/* @vitest-environment jsdom */

import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioCutSelectionHandoff } from "@/editor-audio/AudioWorkspace";
import {
	type ReadyMediaAsset,
	type Selection,
	createDefaultOutputSettings,
} from "@/editor-core/model";
import { evaluateRuntimeSupport } from "@/editor-core/runtime-capabilities";
import { EditorNextRoute } from "../entry/EditorNextRoute";
import type { SingleAssetEditingSession } from "../session/use-single-asset-editing-session";

const routeMockState = vi.hoisted(() => ({
	audioWorkspaceProps: [] as Array<{
		active: boolean;
		cutSelectionHandoff: AudioCutSelectionHandoff | null;
	}>,
	editingSession: null as SingleAssetEditingSession | null,
}));

vi.mock("@/editor-core/runtime-capabilities", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/editor-core/runtime-capabilities")>();
	return {
		...actual,
		detectRuntimeSupport: () =>
			evaluateRuntimeSupport({
				audioDecoder: true,
				audioEncoder: true,
				fileApi: true,
				mediaSource: true,
				objectUrl: true,
				offlineAudioContext: true,
				videoDecoder: true,
				videoEncoder: true,
			}),
	};
});

vi.mock("../session/use-single-asset-editing-session", () => ({
	useSingleAssetEditingSession: () => {
		if (!routeMockState.editingSession) {
			throw new Error("Missing mock editing session");
		}
		return routeMockState.editingSession;
	},
}));

vi.mock("../entry/editor-next-route-composition", () => ({
	EditorNextRouteComposition: () => (
		<div data-testid="mock-cut-composition">Cut workbench</div>
	),
}));

vi.mock("@/editor-audio/AudioWorkspace", () => ({
	default: function MockAudioWorkspace({
		active,
		cutSelectionHandoff,
	}: {
		active: boolean;
		cutSelectionHandoff: AudioCutSelectionHandoff | null;
	}) {
		const [counter, setCounter] = useState(0);
		routeMockState.audioWorkspaceProps.push({ active, cutSelectionHandoff });
		if (!active) return null;
		return (
			<div data-testid="mock-audio-workspace">
				<span data-testid="audio-handoff-label">
					{cutSelectionHandoff ? cutSelectionHandoff.asset.label : "none"}
				</span>
				<button onClick={() => setCounter((value) => value + 1)} type="button">
					Audio state {counter}
				</button>
			</div>
		);
	},
}));

function createMockEditingSession(options?: {
	asset?: ReadyMediaAsset;
	file?: File;
	selection?: Selection;
}): SingleAssetEditingSession {
	const runtime = evaluateRuntimeSupport({
		audioDecoder: true,
		audioEncoder: true,
		fileApi: true,
		mediaSource: true,
		objectUrl: true,
		offlineAudioContext: true,
		videoDecoder: true,
		videoEncoder: true,
	});
	const commands = {
		applyOutputSettings: vi.fn(() => true),
		cancelDefaultExport: vi.fn(),
		downloadGeneratedMedia: vi.fn(() => true),
		importLocalFile: vi.fn(async () => {}),
		moveSelectionRange: vi.fn(),
		requestCloseFile: vi.fn(),
		resetSelection: vi.fn(),
		setAudioTrackChannelMode: vi.fn(),
		setAudioTrackIncluded: vi.fn(),
		setAudioTrackVolumePercent: vi.fn(),
		setSelectionEndFromPlayhead: vi.fn(),
		setSelectionRange: vi.fn(),
		setSelectionStartFromPlayhead: vi.fn(),
		startDefaultExport: vi.fn(async () => {}),
	};

	if (!options?.asset) {
		return {
			commands,
			localFileInputKey: 0,
			preview: null,
			session: {
				importEnabled: true,
				runtime,
				status: "empty",
			},
		};
	}

	const file =
		options.file ??
		new File(["media"], options.asset.label, {
			type: options.asset.provenance.mimeType ?? "audio/wav",
		});
	const selection = options.selection ?? {
		endUs: options.asset.durationUs,
		startUs: 0,
	};

	return {
		commands,
		localFileInputKey: 0,
		preview: {
			asset: options.asset,
			cleanupScope: {
				assetId: options.asset.id,
				dispose: () => {},
				isCurrent: () => true,
				registerCleanup: () => ({ dispose: () => {} }),
			},
			source: file,
		},
		session: {
			asset: options.asset,
			audioMix: {
				finalPeakGuardDb: -1,
				outputChannels: 2,
				tracks: {},
			},
			export: {
				status: "reviewing",
			},
			importEnabled: false,
			outputSettings: createDefaultOutputSettings(options.asset),
			runtime,
			selection,
			status: "ready",
		},
	};
}

const audioBearingAsset: ReadyMediaAsset = {
	durationUs: 10_000_000,
	frameTiming: {
		analysis: null,
		fps: 30,
		frameDurationUs: 33_333,
		reason: "No video track",
		source: "estimated",
	},
	id: "asset-audio-handoff",
	label: "voiceover.wav",
	provenance: {
		fileName: "voiceover.wav",
		mimeType: "audio/wav",
		sizeBytes: 2_048,
	},
	tracks: {
		audio: [
			{
				channels: 2,
				codec: "pcm-s16",
				id: "audio-1",
				kind: "audio",
				label: "Voice",
				sampleRate: 48_000,
			},
		],
		video: [],
	},
};

const silentVideoAsset: ReadyMediaAsset = {
	...audioBearingAsset,
	id: "asset-silent-video",
	label: "silent.mp4",
	provenance: {
		fileName: "silent.mp4",
		mimeType: "video/mp4",
		sizeBytes: 4_096,
	},
	tracks: {
		audio: [],
		video: [
			{ codec: "avc1", height: 720, id: "video-1", kind: "video", width: 1280 },
		],
	},
};

beforeEach(() => {
	window.localStorage.clear();
	window.history.replaceState(null, "", "/");
	routeMockState.audioWorkspaceProps.length = 0;
	routeMockState.editingSession = createMockEditingSession();
});

afterEach(() => {
	cleanup();
	window.localStorage.clear();
	window.history.replaceState(null, "", "/");
});

describe("EditorNextRoute Cut | Audio workspace tabs", () => {
	it("renders Cut and Audio tabs, persists workspace selection, and keeps Audio session alive across switches", async () => {
		const cutFile = new File(["audio"], "voiceover.wav", {
			type: "audio/wav",
		});
		const selection: Selection = { endUs: 7_500_000, startUs: 1_500_000 };
		routeMockState.editingSession = createMockEditingSession({
			asset: audioBearingAsset,
			file: cutFile,
			selection,
		});

		render(<EditorNextRoute />);
		const nav = screen.getByRole("navigation", { name: "Editor workspace" });
		const buttons = within(nav).getAllByRole("button");
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Cut",
			"Audio",
		]);
		expect(
			within(nav)
				.getByRole("button", { name: "Cut" })
				.getAttribute("aria-pressed"),
		).toBe("true");

		fireEvent.click(within(nav).getByRole("button", { name: "Audio" }));
		expect(window.localStorage.getItem("yaffw-last-workspace")).toBe("Audio");
		expect(window.location.hash).toBe("#audio");

		await waitFor(() => {
			expect(screen.getByTestId("mock-audio-workspace")).toBeTruthy();
		});
		expect(screen.getByTestId("audio-handoff-label").textContent).toBe(
			"voiceover.wav",
		);
		expect(routeMockState.audioWorkspaceProps.at(-1)).toEqual({
			active: true,
			cutSelectionHandoff: {
				asset: audioBearingAsset,
				file: cutFile,
				selection,
			},
		});

		// Mutate Audio workspace state, switch to Cut and back, and verify session survived.
		fireEvent.click(screen.getByRole("button", { name: "Audio state 0" }));
		expect(screen.getByRole("button", { name: "Audio state 1" })).toBeTruthy();

		fireEvent.click(within(nav).getByRole("button", { name: "Cut" }));
		expect(window.localStorage.getItem("yaffw-last-workspace")).toBe("Cut");
		expect(window.location.hash).toBe("#cut");
		expect(screen.queryByTestId("mock-audio-workspace")).toBeNull();
		expect(routeMockState.audioWorkspaceProps.at(-1)?.active).toBe(false);

		fireEvent.click(within(nav).getByRole("button", { name: "Audio" }));
		expect(window.location.hash).toBe("#audio");
		await waitFor(() => {
			expect(
				screen.getByRole("button", { name: "Audio state 1" }),
			).toBeTruthy();
		});
	});

	it("restores persisted Audio tab on reload and passes null cutSelectionHandoff for silent video assets", async () => {
		window.localStorage.setItem("yaffw-last-workspace", "Audio");
		routeMockState.editingSession = createMockEditingSession({
			asset: silentVideoAsset,
		});

		render(<EditorNextRoute />);
		await waitFor(() => {
			expect(screen.getByTestId("mock-audio-workspace")).toBeTruthy();
		});

		expect(screen.getByTestId("audio-handoff-label").textContent).toBe("none");
		expect(routeMockState.audioWorkspaceProps.at(-1)).toEqual({
			active: true,
			cutSelectionHandoff: null,
		});
	});

	it("opens the workspace matching the URL hash (#audio, #cut) and responds to hashchange", async () => {
		window.localStorage.setItem("yaffw-last-workspace", "Cut");
		window.history.replaceState(null, "", "/#audio");

		render(<EditorNextRoute />);
		await waitFor(() => {
			expect(screen.getByTestId("mock-audio-workspace")).toBeTruthy();
		});

		// Navigate via hashchange back to Cut
		window.history.replaceState(null, "", "/#cut");
		window.dispatchEvent(new HashChangeEvent("hashchange"));
		await waitFor(() => {
			expect(screen.queryByTestId("mock-audio-workspace")).toBeNull();
		});
		const nav = screen.getByRole("navigation", { name: "Editor workspace" });
		expect(
			within(nav)
				.getByRole("button", { name: "Cut" })
				.getAttribute("aria-pressed"),
		).toBe("true");

		// Unknown hash leaves current workspace intact on reload fallback
		cleanup();
		window.localStorage.setItem("yaffw-last-workspace", "Audio");
		window.history.replaceState(null, "", "/#cut");
		render(<EditorNextRoute />);
		expect(screen.queryByTestId("mock-audio-workspace")).toBeNull();
	});
});
