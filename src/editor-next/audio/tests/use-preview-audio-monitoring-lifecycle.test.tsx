/* @vitest-environment jsdom */

import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAudioMix } from "@/editor-core/audio-mix";
import type { AudioMix, MediaTimeUs } from "@/editor-core/model";
import {
	type ActiveMediaAssetCleanupScope,
	createActiveMediaAssetCleanupScopeController,
} from "../../media-work/scopes/active-media-asset-cleanup-scope";
import {
	type PreviewAudioEngineFactory,
	type PreviewAudioMonitoringSnapshot,
	usePreviewAudioMonitoringLifecycle,
} from "../engine/use-preview-audio-monitoring-lifecycle";
import type { PreviewAudioResourcesState } from "../engine/use-preview-audio-resources";
import type {
	PreviewAudioEngine,
	PreviewAudioEngineMeterSnapshot,
} from "../types/preview-audio-engine.types";
import type { PreviewAudioResource } from "../types/preview-audio-resources.types";
import {
	createPreviewAudioProviderStub,
	createReadyAudioAsset,
	deferred,
} from "./preview-audio-test-fixtures";

const createPreviewAudioEngineMock = vi.fn<PreviewAudioEngineFactory>();
const createdPreviewAudioEngines: PreviewAudioEngineSpy[] = [];
const DEFAULT_GET_PLAYBACK_RATE = () => 1;
const DEFAULT_GET_PLAYHEAD_US = () => 0;

beforeEach(() => {
	createdPreviewAudioEngines.length = 0;
	createPreviewAudioEngineMock.mockImplementation(async () => {
		const previewAudioEngine = createPreviewAudioEngineSpy();
		createdPreviewAudioEngines.push(previewAudioEngine);

		return previewAudioEngine;
	});
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("usePreviewAudioMonitoringLifecycle", () => {
	it("releases the established engine when the asset closes before the component unmounts", async () => {
		const scopes = createActiveMediaAssetCleanupScopeController();
		const scope = scopes.replaceCurrentScope(readyAssetWithAudio.id);
		const state = readyPreviewAudioResourcesState([
			createPreviewAudioResource("audio-1"),
		]);
		const { unmount } = render(
			<PreviewAudioMonitoringProbe
				activeMediaAssetCleanupScope={scope}
				state={state}
			/>,
		);
		await act(async () => {});
		const engine = createdPreviewAudioEngines[0];
		expect(engine.setOutputGain).toHaveBeenCalled();
		act(() => scopes.disposeCurrentScope());
		expect(createPreviewAudioEngineMock.mock.calls[0][0].signal?.aborted).toBe(
			true,
		);
		expect(engine.destroy).toHaveBeenCalledTimes(1);
		unmount();
		expect(engine.destroy).toHaveBeenCalledTimes(1);
	});

	it("publishes onStatusChange transitions across preparing, ready, failed, and closed states while applying controls", async () => {
		const transitions: PreviewAudioMonitoringSnapshot[] = [];
		const pendingEngine = deferred<PreviewAudioEngineSpy>();
		createPreviewAudioEngineMock.mockReturnValueOnce(
			pendingEngine.promise as ReturnType<PreviewAudioEngineFactory>,
		);

		const state = readyPreviewAudioResourcesState([
			createPreviewAudioResource("audio-1"),
		]);
		const { rerender } = render(
			<PreviewAudioMonitoringProbe
				onStatusChange={(snapshot) => transitions.push(snapshot)}
				state={state}
			/>,
		);

		expect(transitions).toEqual([
			{ engine: "unavailable", status: "preparing" },
		]);

		const engine = createPreviewAudioEngineSpy();
		await act(async () => {
			pendingEngine.resolve(engine);
			await pendingEngine.promise;
		});
		expect(transitions.at(-1)).toEqual({
			engine: "established",
			status: "ready",
		});

		const notify = engine.subscribe.mock.calls[0][0];
		engine.getStatus.mockReturnValue("preparing");
		act(() => notify());
		expect(transitions.at(-1)).toEqual({
			engine: "established",
			status: "preparing",
		});

		rerender(
			<PreviewAudioMonitoringProbe
				onStatusChange={(snapshot) => transitions.push(snapshot)}
				state={state}
				volume={0.4}
			/>,
		);
		expect(engine.setOutputGain).toHaveBeenLastCalledWith(0.4);

		engine.getStatus.mockReturnValue("failed");
		act(() => notify());
		expect(transitions.at(-1)).toEqual({
			engine: "established",
			status: "failed",
		});

		engine.getPlaybackState.mockReturnValue("closed");
		act(() => notify());
		expect(transitions.at(-1)).toEqual({
			engine: "closed",
			status: "failed",
		});
	});

	it("reports failed status when engine creation rejects", async () => {
		const transitions: PreviewAudioMonitoringSnapshot[] = [];
		createPreviewAudioEngineMock.mockRejectedValueOnce(
			new Error("AudioContext failed"),
		);

		render(
			<PreviewAudioMonitoringProbe
				onStatusChange={(snapshot) => transitions.push(snapshot)}
				state={readyPreviewAudioResourcesState([
					createPreviewAudioResource("audio-1"),
				])}
			/>,
		);
		await act(async () => {});

		expect(transitions).toEqual([
			{ engine: "unavailable", status: "preparing" },
			{ engine: "unavailable", status: "idle" },
			{ engine: "unavailable", status: "failed" },
		]);
	});

	it("destroys late async Preview audio engines after cleanup", async () => {
		const pending = deferred<PreviewAudioEngineSpy>();
		createPreviewAudioEngineMock.mockReturnValueOnce(
			pending.promise as ReturnType<PreviewAudioEngineFactory>,
		);
		const previewAudioEngine = createPreviewAudioEngineSpy();
		const { unmount } = render(
			<PreviewAudioMonitoringProbe
				state={readyPreviewAudioResourcesState([
					createPreviewAudioResource("audio-1"),
				])}
			/>,
		);

		unmount();
		pending.resolve(previewAudioEngine);
		await pending.promise;
		await Promise.resolve();

		expect(previewAudioEngine.destroy).toHaveBeenCalledTimes(1);
	});
});

function PreviewAudioMonitoringProbe({
	activeMediaAssetCleanupScope,
	audioMix = createDefaultAudioMix(readyAssetWithAudio),
	getPlaybackRate = DEFAULT_GET_PLAYBACK_RATE,
	getPlayheadUs = DEFAULT_GET_PLAYHEAD_US,
	muted = false,
	onStatusChange,
	soloedAudioTrackId = null,
	state,
	volume = 1,
}: {
	activeMediaAssetCleanupScope?: ActiveMediaAssetCleanupScope;
	audioMix?: AudioMix;
	getPlaybackRate?: () => number;
	getPlayheadUs?: () => MediaTimeUs;
	muted?: boolean;
	onStatusChange?: (snapshot: PreviewAudioMonitoringSnapshot) => void;
	soloedAudioTrackId?: string | null;
	state: PreviewAudioResourcesState;
	volume?: number;
}) {
	const previewAudioEngineRef = useRef<PreviewAudioEngine | null>(null);
	usePreviewAudioMonitoringLifecycle({
		activeMediaAssetCleanupScope,
		audioMix,
		previewAudioResources: state,
		createPreviewAudioEngine: createPreviewAudioEngineMock,
		getPlaybackRate,
		getPlayheadUs,
		muted,
		onStatusChange,
		previewAudioEngineRef,
		soloedAudioTrackId,
		volume,
	});

	return null;
}

function readyPreviewAudioResourcesState(
	resources: PreviewAudioResource[],
): PreviewAudioResourcesState {
	return {
		provider: createPreviewAudioProviderStub(
			resources.map((resource) => resource.trackId),
		),
		resources,
		status: "ready",
	};
}

function createPreviewAudioResource(trackId: string): PreviewAudioResource {
	return {
		numberOfChannels: 2,
		trackId,
	};
}

type PreviewAudioEngineSpy = ReturnType<typeof createPreviewAudioEngineSpy>;

function createPreviewAudioEngineSpy({
	status = "ready",
}: {
	status?: "degraded" | "ready" | "preparing" | "failed";
} = {}) {
	return {
		destroy: vi.fn(),
		getCurrentTime: vi.fn(() => 0),
		getStatus: vi.fn(() => status),
		getPlaybackState: vi.fn<PreviewAudioEngine["getPlaybackState"]>(
			() => "paused",
		),
		retryTrack: vi.fn(async () => {}),
		setPlaybackEnd: vi.fn(),
		subscribe: vi.fn((_listener: () => void) => vi.fn()),
		pause: vi.fn(),
		play: vi.fn(),
		readMeterSnapshot: vi.fn(() => emptyMeterSnapshot),
		setOutputGain: vi.fn(),
		setPlaybackRate: vi.fn(),
		setTime: vi.fn(),
		setTrackChannelMode: vi.fn(),
		setTrackGain: vi.fn(),
	};
}

const emptyMeterSnapshot: PreviewAudioEngineMeterSnapshot = {
	combinedState: {
		channels: [],
		partial: false,
		status: "ready",
	},
	trackStates: {},
};

const readyAssetWithAudio = createReadyAudioAsset({
	audioTracks: [
		{ codec: "aac", id: "audio-1", kind: "audio", label: "Voice" },
		{ codec: "aac", id: "audio-2", kind: "audio", label: "Desktop" },
	],
});
