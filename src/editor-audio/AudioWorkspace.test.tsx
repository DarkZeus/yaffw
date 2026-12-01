// @vitest-environment jsdom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadyMediaAsset } from "@/editor-core/model";
import { AudioWorkspace } from "./AudioWorkspace";
import { AudioMediaSourcePool } from "./media-source-pool";

afterEach(() => {
	cleanup();
	localStorage.clear();
});

function createTestPool() {
	return new AudioMediaSourcePool({
		waveformLoader: async () => ({
			status: "ready",
			samples: new Float32Array([0.2, 0.6, 0.9, 0.4]),
		}),
		inspectFile: async (file) => ({
			hasVideo: file.name.endsWith(".mp4"),
			durationUs: 4_000_000,
			streams: file.name.includes("multi")
				? [
						{
							streamId: "s1",
							trackIndex: 0,
							name: "Mic",
							codec: "aac",
							sampleRate: 48_000,
							channels: 1,
							durationUs: 4_000_000,
						},
						{
							streamId: "s2",
							trackIndex: 1,
							name: "Desktop",
							codec: "aac",
							sampleRate: 48_000,
							channels: 2,
							durationUs: 4_000_000,
						},
					]
				: [
						{
							streamId: "s1",
							trackIndex: 0,
							name: file.name,
							codec: "pcm-s16",
							sampleRate: 48_000,
							channels: 2,
							durationUs: 4_000_000,
						},
					],
		}),
	});
}

describe("AudioWorkspace UI", () => {
	it("renders a clean empty drop zone with no demo audio and shows Insert Cut selection when audio handoff is provided", () => {
		const pool = createTestPool();
		const { rerender } = render(
			<AudioWorkspace active cutSelectionHandoff={null} sourcePool={pool} />,
		);

		expect(screen.getByText(/Drop audio or video files/i)).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: /Insert Cut selection/i }),
		).toBeNull();
		// Empty Cinema import state hides editing chrome (no disabled Export or Play buttons)
		expect(screen.queryByRole("button", { name: /Export mix/i })).toBeNull();
		expect(
			screen.queryByRole("button", { name: /Play \(Space\)/i }),
		).toBeNull();
		expect(screen.getByLabelText("Appearance")).toBeTruthy();
		// Standardize on "Export mix", never "Bounce"
		expect(screen.queryByText(/Bounce/i)).toBeNull();

		const cutAsset: ReadyMediaAsset = {
			id: "asset-1",
			label: "interview.wav",
			durationUs: 6_000_000,
			frameTiming: {
				analysis: null,
				fps: 30,
				frameDurationUs: 33_333,
				reason: "Audio-only asset",
				source: "estimated",
			},
			provenance: {
				fileName: "interview.wav",
				sizeBytes: 1024,
			},
			tracks: {
				video: [],
				audio: [
					{
						id: "a1",
						kind: "audio",
						codec: "pcm-s16",
						sampleRate: 48_000,
						channels: 2,
					},
				],
			},
		};

		rerender(
			<AudioWorkspace
				active
				cutSelectionHandoff={{
					asset: cutAsset,
					file: new File([new Uint8Array(8)], "interview.wav", {
						type: "audio/wav",
					}),
					selection: { startUs: 1_000_000, endUs: 3_500_000 },
				}}
				sourcePool={pool}
			/>,
		);

		expect(
			screen.getAllByRole("button", { name: /Insert Cut selection/i }).length,
		).toBeGreaterThanOrEqual(1);

		pool.dispose();
	});

	it("imports multiple files sequentially on A1, auto-makes room for a 0-handle seam crossfade, and exposes docked Files and Export panels", async () => {
		const pool = createTestPool();
		const addEventSpy = vi.spyOn(window, "addEventListener");

		render(
			<AudioWorkspace active cutSelectionHandoff={null} sourcePool={pool} />,
		);

		const input = screen.getByLabelText("Import audio or video files");
		const fileA = new File([new Uint8Array(8)], "clip-a.wav", {
			type: "audio/wav",
		});
		const fileB = new File([new Uint8Array(8)], "clip-b.wav", {
			type: "audio/wav",
		});

		fireEvent.change(input, { target: { files: [fileA, fileB] } });

		await waitFor(() => {
			expect(screen.getByLabelText("Add crossfade at this seam")).toBeTruthy();
		});

		// Verify the draggable playhead cap is present and scrubs the playhead on drag
		const playheadCap = screen.getByRole("button", { name: "Drag playhead" });
		fireEvent.pointerDown(playheadCap, {
			clientX: 224,
			button: 0,
			pointerId: 1,
		});
		fireEvent.pointerMove(window, { clientX: 380, pointerId: 1 });
		fireEvent.pointerUp(window, { clientX: 380, pointerId: 1 });
		expect(
			screen.getByLabelText("Playhead timecode").textContent,
		).not.toContain("00:00:00.000 /");

		// Unload protection listener should now be registered
		expect(
			addEventSpy.mock.calls.some(([event]) => event === "beforeunload"),
		).toBe(true);

		// Click '+' on the 0-handle seam: auto-runs Make room so effective crossfade > 0 ms!
		fireEvent.pointerDown(screen.getByLabelText("Add crossfade at this seam"));

		await waitFor(() => {
			expect(screen.getByRole("heading", { name: "Crossfade" })).toBeTruthy();
		});
		expect(
			screen
				.getByRole("button", { name: "Equal power (+3 dB)" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(screen.getByRole("button", { name: "Dip to silence" })).toBeTruthy();

		// Switch crossfade curve to Dip to silence
		fireEvent.click(screen.getByRole("button", { name: "Dip to silence" }));
		expect(
			screen
				.getByRole("button", { name: "Dip to silence" })
				.getAttribute("aria-pressed"),
		).toBe("true");

		// Switch workbench inspector to Files tab and verify both imported files appear
		fireEvent.click(screen.getByRole("tab", { name: "Files" }));
		expect(
			screen.getByRole("button", { name: "Place stream clip-a.wav on A1" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Place stream clip-b.wav on A1" }),
		).toBeTruthy();

		// Switch workbench inspector to docked Export tab and verify all 6 formats & loudness presets exist
		fireEvent.click(screen.getByRole("tab", { name: "Export" }));
		await waitFor(() => {
			expect(screen.getByRole("heading", { name: "Export mix" })).toBeTruthy();
		});
		const formatSelect = screen.getByLabelText("Format");
		expect(formatSelect.querySelectorAll("option")).toHaveLength(6);
		const loudnessSelect = screen.getByLabelText("Loudness target");
		expect(loudnessSelect.querySelectorAll("option")).toHaveLength(5);

		addEventSpy.mockRestore();
		pool.dispose();
	});

	it("expands multi-stream video files onto sibling tracks A1 and A2 and supports keyboard tool shortcuts", async () => {
		const pool = createTestPool();
		render(
			<AudioWorkspace active cutSelectionHandoff={null} sourcePool={pool} />,
		);

		const input = screen.getByLabelText("Import audio or video files");
		const multiFile = new File([new Uint8Array(16)], "multi-capture.mp4", {
			type: "video/mp4",
		});

		fireEvent.change(input, { target: { files: [multiFile] } });

		await waitFor(() => {
			expect(screen.getByText("A1")).toBeTruthy();
			expect(screen.getByText("A2")).toBeTruthy();
		});

		// Test scoped keyboard shortcuts V / B / R
		fireEvent.keyDown(window, { key: "b" });
		expect(
			screen
				.getByRole("button", { name: /Blade/i })
				.getAttribute("aria-pressed"),
		).toBe("true");
		fireEvent.keyDown(window, { key: "r" });
		expect(
			screen
				.getByRole("button", { name: /^Range/i })
				.getAttribute("aria-pressed"),
		).toBe("true");
		fireEvent.keyDown(window, { key: "v" });
		expect(
			screen
				.getByRole("button", { name: /Select/i })
				.getAttribute("aria-pressed"),
		).toBe("true");

		// Undo removes the imported tracks and returns to empty drop zone; Redo restores them
		fireEvent.keyDown(window, { key: "z", metaKey: true });
		await waitFor(() => {
			expect(screen.getByText(/Drop audio or video files/i)).toBeTruthy();
		});
		fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
		await waitFor(() => {
			expect(screen.getByText("A1")).toBeTruthy();
			expect(screen.getByText("A2")).toBeTruthy();
		});

		// Clicking mid-timeline on the ruler seeks to an interior timestamp, not totalUs (00:00:04.000)
		const ruler = document.querySelector(".audio-ruler") as HTMLElement;
		expect(ruler).toBeTruthy();
		// inner left is 0 in jsdom, HEADER_WIDTH_PX is 236, default viewport 960 -> pxPerSecond = (960-236-16)/20 = 35.4 px/s
		// clientX = 236 + 71 => ~2.0 s (well inside [0, 4.0s], definitely not 4.0s)
		fireEvent.pointerDown(ruler, { button: 0, clientX: 236 + 71 });
		const timecode = screen
			.getByLabelText("Playhead timecode")
			.querySelector("strong")?.textContent;
		expect(timecode).not.toBe("00:00:00.000");
		expect(timecode).not.toBe("00:00:04.000");

		pool.dispose();
	});

	it("starts and pauses playback under React StrictMode with a suspended AudioContext", async () => {
		const originalAudioContext = globalThis.AudioContext;
		const startedSources: number[] = [];

		class FakeAudioContext {
			state: AudioContextState = "suspended";
			currentTime = 0;
			destination = {};
			resume = vi.fn(async () => {
				this.state = "running";
			});
			close = vi.fn(async () => undefined);
			createGain = () => ({
				gain: {
					value: 1,
					cancelAndHoldAtTime: vi.fn(),
					cancelScheduledValues: vi.fn(),
					linearRampToValueAtTime: vi.fn(),
					setValueAtTime: vi.fn(),
				},
				connect: vi.fn(),
				disconnect: vi.fn(),
			});
			createStereoPanner = () => ({
				pan: {
					value: 0,
					cancelAndHoldAtTime: vi.fn(),
					cancelScheduledValues: vi.fn(),
					linearRampToValueAtTime: vi.fn(),
					setValueAtTime: vi.fn(),
				},
				connect: vi.fn(),
				disconnect: vi.fn(),
			});
			createChannelSplitter = () => ({
				connect: vi.fn(),
				disconnect: vi.fn(),
			});
			createAnalyser = () => ({
				fftSize: 1024,
				getFloatTimeDomainData: vi.fn((arr: Float32Array) => arr.fill(0)),
			});
			createBuffer = (numCh: number, length: number, sampleRate: number) => {
				const channels = Array.from(
					{ length: numCh },
					() => new Float32Array(length),
				);
				return {
					numberOfChannels: numCh,
					length,
					sampleRate,
					duration: length / sampleRate,
					getChannelData: (c: number) => channels[c]!,
				};
			};
			createBufferSource = () => ({
				buffer: null as { duration: number } | null,
				onended: null as (() => void) | null,
				connect: vi.fn(),
				disconnect: vi.fn(),
				start: vi.fn((when = 0) => {
					startedSources.push(when);
				}),
				stop: vi.fn(),
			});
		}

		globalThis.AudioContext =
			FakeAudioContext as unknown as typeof AudioContext;

		const pool = new AudioMediaSourcePool({
			waveformLoader: async () => ({
				status: "ready",
				samples: new Float32Array([0.3, 0.7]),
			}),
			inspectFile: async (file) => ({
				hasVideo: false,
				durationUs: 4_000_000,
				streams: [
					{
						streamId: "s1",
						trackIndex: 0,
						name: file.name,
						codec: "pcm-s16",
						sampleRate: 48_000,
						channels: 2,
						durationUs: 4_000_000,
					},
				],
			}),
			readWindow: async ({ startUs, endUs }) => {
				const sr = 48_000;
				const frames = Math.round(((endUs - startUs) / 1_000_000) * sr);
				return {
					left: new Float32Array(frames).fill(0.25),
					right: new Float32Array(frames).fill(0.25),
					sampleRate: sr,
					frameCount: frames,
					startUs,
					endUs,
				};
			},
		});

		try {
			render(
				<StrictMode>
					<AudioWorkspace active cutSelectionHandoff={null} sourcePool={pool} />
				</StrictMode>,
			);

			const input = screen.getByLabelText("Import audio or video files");
			fireEvent.change(input, {
				target: {
					files: [
						new File([new Uint8Array(8)], "tone.wav", { type: "audio/wav" }),
					],
				},
			});

			await waitFor(() => {
				expect(
					(screen.getByLabelText("Play (Space)") as HTMLButtonElement).disabled,
				).toBe(false);
			});

			fireEvent.click(screen.getByLabelText("Play (Space)"));

			await waitFor(() => {
				expect(screen.getByLabelText("Pause (Space)")).toBeTruthy();
				expect(startedSources.length).toBeGreaterThanOrEqual(1);
			});

			fireEvent.click(screen.getByLabelText("Pause (Space)"));
			expect(screen.getByLabelText("Play (Space)")).toBeTruthy();
		} finally {
			globalThis.AudioContext = originalAudioContext;
			pool.dispose();
		}
	});

	it("supports ghost new-track drops, Files panel drops, per-track height resize, and track Mute visual state", async () => {
		const pool = createTestPool();
		render(
			<AudioWorkspace active cutSelectionHandoff={null} sourcePool={pool} />,
		);

		const input = screen.getByLabelText("Import audio or video files");
		fireEvent.change(input, {
			target: {
				files: [
					new File([new Uint8Array(8)], "first.wav", { type: "audio/wav" }),
				],
			},
		});

		await waitFor(() => {
			expect(screen.getByText("A1")).toBeTruthy();
		});

		// 1. Toggle Mute on A1 and verify aria-pressed + data-muted on row
		const muteBtn = screen.getByRole("button", { name: /^Mute /i });
		fireEvent.click(muteBtn);
		expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
		expect(
			document.querySelector(".audio-tl-row")?.getAttribute("data-muted"),
		).toBe("true");

		// 2. Resize A1 vertically ONLY via its left track header bottom resize handle and reset on double-click
		const resizeHandle = screen.getByRole("button", {
			name: /Resize .* height/i,
		});
		expect(resizeHandle.closest(".audio-tl-head")).toBeTruthy();
		expect(resizeHandle.closest(".audio-tl-lane")).toBeNull();
		fireEvent.pointerDown(resizeHandle, {
			clientY: 200,
			button: 0,
			pointerId: 1,
		});
		fireEvent.pointerMove(window, { clientY: 260, pointerId: 1 });
		fireEvent.pointerUp(window, { clientY: 260, pointerId: 1 });
		expect(resizeHandle.getAttribute("data-track-height")).toBe("156");
		fireEvent.doubleClick(resizeHandle);
		expect(resizeHandle.getAttribute("data-track-height")).toBe("96");

		// 2b. Verify Add files is not in the timeline toolbar, Keep playhead centered toggles, and window pinch-zoom zooms timeline
		const timelineToolbar = screen.getByLabelText("Audio timeline tools");
		expect(timelineToolbar.textContent).not.toContain("Add files");
		const centerBtn = screen.getByRole("button", {
			name: "Keep playhead centered",
		});
		expect(centerBtn.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(centerBtn);
		expect(centerBtn.getAttribute("aria-pressed")).toBe("true");

		const zoomInput = screen.getByLabelText(
			"Horizontal timeline zoom",
		) as HTMLInputElement;
		const beforeZoom = Number(zoomInput.value);
		const wheelEvent = new WheelEvent("wheel", {
			ctrlKey: true,
			deltaY: -60,
			cancelable: true,
		});
		window.dispatchEvent(wheelEvent);
		expect(wheelEvent.defaultPrevented).toBe(true);
		await waitFor(() => {
			expect(Number(zoomInput.value)).toBeGreaterThan(beforeZoom);
		});

		// 3. Drag external file below existing tracks -> shows ghost track A2 -> drop creates A2
		const belowArea = document.querySelector(".audio-tl-below") as HTMLElement;
		expect(belowArea).toBeTruthy();
		const droppedFile = new File([new Uint8Array(8)], "second.wav", {
			type: "audio/wav",
		});
		fireEvent.dragEnter(belowArea, {
			dataTransfer: { types: ["Files"] },
		});
		fireEvent.dragOver(belowArea, {
			clientX: 280,
			dataTransfer: { types: ["Files"], dropEffect: "copy" },
		});
		expect(screen.getByTestId("audio-ghost-track")).toBeTruthy();
		fireEvent.drop(belowArea, {
			clientX: 280,
			dataTransfer: {
				types: ["Files"],
				files: [droppedFile],
				getData: () => "",
			},
		});
		await waitFor(() => {
			expect(screen.getByText("A2")).toBeTruthy();
		});

		// 4. Switch to Files tab and drop a media file directly onto the Files panel
		fireEvent.click(screen.getByRole("tab", { name: "Files" }));
		const filesRegion = screen.getByRole("region", { name: "Audio files" });
		const filesDropTarget = filesRegion.firstElementChild as HTMLElement;
		const binFile = new File([new Uint8Array(8)], "sfx.wav", {
			type: "audio/wav",
		});
		fireEvent.dragEnter(filesDropTarget, {
			dataTransfer: { types: ["Files"] },
		});
		expect(filesRegion.getAttribute("data-dragging-files")).toBe("true");
		fireEvent.drop(filesDropTarget, {
			dataTransfer: { types: ["Files"], files: [binFile] },
		});
		await waitFor(() => {
			expect(screen.getByText("sfx.wav")).toBeTruthy();
		});
		const sfxCard = within(filesRegion).getByText("sfx.wav").closest("li");
		expect(sfxCard?.getAttribute("data-source-status")).toBe("new");
		expect(sfxCard?.textContent).toContain("New");
		const firstCard = within(filesRegion).getByText("first.wav").closest("li");
		expect(firstCard?.getAttribute("data-source-status")).toBe("used");
		expect(firstCard?.textContent).toContain("1 clip");

		pool.dispose();
	});

	it("drags fade-in and fade-out handles without trimming and resets on double-click", async () => {
		const pool = createTestPool();
		render(
			<AudioWorkspace active cutSelectionHandoff={null} sourcePool={pool} />,
		);

		const input = screen.getByLabelText("Import audio or video files");
		fireEvent.change(input, {
			target: {
				files: [
					new File([new Uint8Array(8)], "fade-test.wav", { type: "audio/wav" }),
				],
			},
		});

		await waitFor(() => {
			expect(
				document.querySelector('.audio-fade-handle[data-edge="in"]'),
			).toBeTruthy();
		});

		const fadeInHandle = document.querySelector(
			'.audio-fade-handle[data-edge="in"]',
		) as HTMLElement;
		const fadeOutHandle = document.querySelector(
			'.audio-fade-handle[data-edge="out"]',
		) as HTMLElement;

		fireEvent.pointerDown(fadeInHandle, {
			button: 0,
			clientX: 100,
			pointerId: 1,
		});
		fireEvent.pointerMove(window, { clientX: 160, pointerId: 1 });
		fireEvent.pointerUp(window, { pointerId: 1 });

		expect(fadeInHandle.getAttribute("data-active")).toBe("true");
		expect(fadeInHandle.getAttribute("title")).not.toContain("Fade in 0 ms");

		fireEvent.pointerDown(fadeOutHandle, {
			button: 0,
			clientX: 300,
			pointerId: 2,
		});
		fireEvent.pointerMove(window, { clientX: 240, pointerId: 2 });
		fireEvent.pointerUp(window, { pointerId: 2 });

		expect(fadeOutHandle.getAttribute("data-active")).toBe("true");
		expect(fadeOutHandle.getAttribute("title")).not.toContain("Fade out 0 ms");

		fireEvent.doubleClick(fadeInHandle);
		expect(fadeInHandle.getAttribute("data-active")).toBeNull();
		expect(fadeInHandle.getAttribute("title")).toContain("Fade in 0 ms");

		pool.dispose();
	});
});
