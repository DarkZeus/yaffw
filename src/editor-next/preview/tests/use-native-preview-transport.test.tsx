/* @vitest-environment jsdom */

import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { useRef, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Selection } from "@/editor-core/model";
import type {
	PreviewAudioEngine,
	PreviewAudioEngineMeterSnapshot,
	PreviewAudioPlaybackState,
} from "../../audio/types/preview-audio-engine.types";
import type { PreviewClockMode } from "../transport/preview-clock-mode";
import { useNativePreviewTransport } from "../transport/use-native-preview-transport";
import { stubNativeMediaPlayback } from "./native-media-playback-fixture";

const play = vi.fn().mockResolvedValue(undefined);
const pause = vi.fn();
let nativePaused: WeakMap<HTMLMediaElement, boolean>;

beforeEach(() => {
	nativePaused = stubNativeMediaPlayback(play, pause);
	play.mockReset().mockResolvedValue(undefined);
	pause.mockClear();
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("useNativePreviewTransport (React wiring)", () => {
	it("flushes deferred playback when previewClockMode transitions from pending to audio-master", async () => {
		const engine = createPreviewAudioEngineSpy();
		const { rerender } = render(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				previewClockMode="audio-master-pending"
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Toggle playback" }));
		expect(readState()).toContain("requested:true");
		expect(engine.play).not.toHaveBeenCalled();

		rerender(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				previewClockMode="audio-master"
			/>,
		);
		await waitFor(() => expect(engine.play).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(readState()).toContain("playing:true"));
	});

	it("re-attaches the muted follower when previewUrl changes mid-playback", async () => {
		const engine = createPreviewAudioEngineSpy({
			setTimeUpdatesCurrentTime: true,
		});
		const { rerender } = render(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				previewUrl="blob:mse-preview"
			/>,
		);
		const video = screen.getByLabelText("Preview video") as HTMLVideoElement;

		fireEvent.click(screen.getByRole("button", { name: "Toggle playback" }));
		await waitFor(() => expect(readState()).toContain("playing:true"));
		expect(play).toHaveBeenCalledTimes(1);

		engine.setCurrentTimeSeconds(5.4);
		nativePaused.set(video, true);
		video.currentTime = 0;
		rerender(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				previewUrl="blob:direct-file"
			/>,
		);

		await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
		expect(video.currentTime).toBeCloseTo(5.4, 3);
		expect(readState()).toContain("playing:true");
	});

	it("syncs selection changes, drives rAF sampling while playing, and cleans up on source change or unmount", async () => {
		const { cancelAnimationFrame, frameCallbacks, requestAnimationFrame } =
			stubPreviewAnimationFrames();
		const engine = createPreviewAudioEngineSpy({
			setTimeUpdatesCurrentTime: true,
		});
		const { rerender, unmount } = render(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				selection={{ endUs: 8_000_000, startUs: 2_000_000 }}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Toggle loop" }));
		fireEvent.click(screen.getByRole("button", { name: "Toggle playback" }));
		await waitFor(() => expect(readState()).toContain("playing:true"));
		expect(requestAnimationFrame).toHaveBeenCalled();

		// Selection prop updates re-sync the audio loop boundary.
		rerender(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				selection={{ endUs: 6_000_000, startUs: 2_000_000 }}
			/>,
		);
		expect(engine.setPlaybackEnd).toHaveBeenLastCalledWith(6);

		// rAF tick advances playhead from the active audio clock.
		engine.setCurrentTimeSeconds(3.5);
		act(() => {
			frameCallbacks.shift()?.(200);
		});
		expect(readState()).toContain("playhead:3500000");

		// Replacing source resets loop & playhead and pauses previous playback.
		const nextSource = new File(["next"], "next.mp4", { type: "video/mp4" });
		rerender(
			<NativePreviewTransportProbe
				previewAudioEngine={engine}
				source={nextSource}
			/>,
		);
		await waitFor(() => {
			expect(readState()).toContain("loop:false");
			expect(readState()).toContain("playhead:0");
			expect(readState()).toContain("playing:false");
		});
		expect(cancelAnimationFrame).toHaveBeenCalled();

		// Unmount disposes the controller and pauses the audio engine.
		engine.pause.mockClear();
		unmount();
		expect(engine.pause).toHaveBeenCalled();
	});

	it("registers and cancels requestVideoFrameCallback while audio-master is playing", async () => {
		const engine = createPreviewAudioEngineSpy();
		let vfcCallback:
			| ((
					now: number,
					metadata: { mediaTime: number; presentedFrames: number },
			  ) => void)
			| null = null;
		const requestVfc = vi.fn((cb) => {
			vfcCallback = cb;
			return 42;
		});
		const cancelVfc = vi.fn();

		const { unmount } = render(
			<NativePreviewTransportProbe previewAudioEngine={engine} />,
		);
		const video = screen.getByLabelText("Preview video") as HTMLVideoElement & {
			cancelVideoFrameCallback?: (id: number) => void;
			requestVideoFrameCallback?: (
				cb: (
					now: number,
					metadata: { mediaTime: number; presentedFrames: number },
				) => void,
			) => number;
		};
		video.requestVideoFrameCallback = requestVfc;
		video.cancelVideoFrameCallback = cancelVfc;

		fireEvent.click(screen.getByRole("button", { name: "Toggle playback" }));
		await waitFor(() => expect(requestVfc).toHaveBeenCalledTimes(1));

		act(() => {
			vfcCallback?.(100, { mediaTime: 0.5, presentedFrames: 1 });
		});
		expect(requestVfc).toHaveBeenCalledTimes(2);

		unmount();
		expect(cancelVfc).toHaveBeenCalledWith(42);
	});
});

function NativePreviewTransportProbe({
	previewAudioEngine = createPreviewAudioEngineSpy(),
	previewClockMode = "audio-master",
	previewUrl,
	selection = defaultSelection,
	source = previewSource,
}: {
	previewAudioEngine?: ReturnType<typeof createPreviewAudioEngineSpy>;
	previewClockMode?: PreviewClockMode;
	previewUrl?: string;
	selection?: Selection;
	source?: Blob;
}) {
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const previewAudioEngineRef = useRef<PreviewAudioEngine | null>(
		previewAudioEngine as unknown as PreviewAudioEngine,
	);
	const transport = useNativePreviewTransport({
		durationUs: 12_000_000,
		frameDurationUs: 33_333,
		previewAudioEngineRef,
		previewClockMode,
		previewUrl,
		selection,
		source,
		videoRef,
	});
	const playheadUs = useSyncExternalStore(
		transport.subscribePlayheadUs,
		transport.getCommittedPlayheadUs,
		transport.getCommittedPlayheadUs,
	);

	return (
		<div>
			<video
				aria-label="Preview video"
				onEnded={transport.handleEnded}
				onPause={transport.handleNativePause}
				onPlay={transport.handleNativePlay}
				onPlaying={transport.handleNativePlaying}
				onWaiting={transport.handleNativeWaiting}
				onSeeked={() => transport.syncPlayheadWithNativeVideo()}
				onTimeUpdate={() => transport.syncPlayheadWithNativeVideo()}
				ref={videoRef}
			>
				<track kind="captions" />
			</video>
			<output aria-label="transport state">
				{[
					`playing:${transport.isPlaying}`,
					`requested:${transport.playbackRequested}`,
					`playhead:${playheadUs}`,
					`loop:${transport.selectionLoopEnabled}`,
				].join("|")}
			</output>
			<button onClick={() => void transport.togglePlayback()} type="button">
				Toggle playback
			</button>
			<button onClick={transport.toggleSelectionLoop} type="button">
				Toggle loop
			</button>
		</div>
	);
}

function createPreviewAudioEngineSpy({
	currentTimeSeconds = 0,
	setTimeUpdatesCurrentTime = false,
}: {
	currentTimeSeconds?: number;
	setTimeUpdatesCurrentTime?: boolean;
} = {}) {
	let currentTime = currentTimeSeconds;
	let state: PreviewAudioPlaybackState = "paused";
	const listeners = new Set<() => void>();
	const setPlaybackState = (next: PreviewAudioPlaybackState) => {
		state = next;
		for (const listener of listeners) listener();
	};
	return {
		getCurrentTime: vi.fn(() => currentTime),
		getPlaybackState: () => state,
		pause: vi.fn(() => setPlaybackState("paused")),
		play: vi.fn(async () => setPlaybackState("playing")),
		readMeterSnapshot: vi.fn(() => emptyMeterSnapshot),
		setCurrentTimeSeconds(next: number) {
			currentTime = next;
		},
		setOutputGain: vi.fn(),
		setPlaybackEnd: vi.fn(),
		setPlaybackRate: vi.fn(),
		setPlaybackState,
		setTime: vi.fn((next: number) => {
			if (setTimeUpdatesCurrentTime) currentTime = next;
		}),
		setTrackChannelMode: vi.fn(),
		setTrackGain: vi.fn(),
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

function readState() {
	return screen.getByLabelText("transport state").textContent ?? "";
}

const emptyMeterSnapshot: PreviewAudioEngineMeterSnapshot = {
	combinedState: {
		channels: [],
		partial: false,
		status: "ready",
	},
	trackStates: {},
};

function stubPreviewAnimationFrames() {
	const frameCallbacks: FrameRequestCallback[] = [];
	const pendingCallbacks = new Map<number, FrameRequestCallback>();
	let nextFrameId = 0;
	const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
		const frameId = ++nextFrameId;
		const pendingCallback: FrameRequestCallback = (timestampMs) => {
			pendingCallbacks.delete(frameId);
			callback(timestampMs);
		};
		pendingCallbacks.set(frameId, pendingCallback);
		frameCallbacks.push(pendingCallback);
		return frameId;
	});
	const cancelAnimationFrame = vi.fn((frameId: number) => {
		const callback = pendingCallbacks.get(frameId);
		if (!callback) return;
		pendingCallbacks.delete(frameId);
		const index = frameCallbacks.indexOf(callback);
		if (index !== -1) frameCallbacks.splice(index, 1);
	});
	vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);
	vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame);

	return {
		cancelAnimationFrame,
		frameCallbacks,
		requestAnimationFrame,
	};
}

const previewSource = new File(["video"], "clip.mp4", { type: "video/mp4" });
const defaultSelection = { endUs: 12_000_000, startUs: 0 } satisfies Selection;
