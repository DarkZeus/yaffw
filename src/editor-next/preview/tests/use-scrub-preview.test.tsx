// @vitest-environment jsdom

import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadyMediaAsset } from "@/editor-core/model";
import type {
	ScrubFrame,
	ScrubFrameProviderRequest,
} from "../scrub/mediabunny-scrub-frame-provider";
import { useScrubPreview } from "../scrub/use-scrub-preview";

const providerMockState = vi.hoisted(() => ({
	instances: [] as Array<{
		dispose: ReturnType<typeof vi.fn>;
		nextRequestId: number;
		options: ScrubFrameProviderRequest;
		requestFrame: ReturnType<typeof vi.fn>;
		setMaxOutputDimensionPx: ReturnType<typeof vi.fn>;
		warm: ReturnType<typeof vi.fn>;
	}>,
}));

vi.mock("../scrub/mediabunny-scrub-frame-provider", () => ({
	createMediabunnyScrubFrameProvider: (options: ScrubFrameProviderRequest) => {
		const instance = {
			dispose: vi.fn(),
			nextRequestId: 0,
			options,
			requestFrame: vi.fn(() => {
				instance.nextRequestId += 1;
				return instance.nextRequestId;
			}),
			setMaxOutputDimensionPx: vi.fn(),
			warm: vi.fn(),
		};
		providerMockState.instances.push(instance);
		return {
			dispose: instance.dispose,
			requestFrame: instance.requestFrame,
			setMaxOutputDimensionPx: instance.setMaxOutputDimensionPx,
			warm: instance.warm,
		};
	},
}));

const testAsset = {
	tracks: {
		audio: [],
		video: [{ height: 1080, width: 1920 }],
	},
} as unknown as ReadyMediaAsset;

function createMockBitmap(width = 640, height = 360) {
	return {
		close: vi.fn(),
		height,
		width,
	} as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };
}

describe("useScrubPreview", () => {
	let drawContext: {
		clearRect: ReturnType<typeof vi.fn>;
		drawImage: ReturnType<typeof vi.fn>;
	};
	let getContextSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		providerMockState.instances = [];
		drawContext = {
			clearRect: vi.fn(),
			drawImage: vi.fn(),
		};
		getContextSpy = vi
			.spyOn(HTMLCanvasElement.prototype, "getContext")
			.mockReturnValue(drawContext as unknown as CanvasRenderingContext2D);
	});

	afterEach(() => {
		getContextSpy.mockRestore();
		vi.unstubAllGlobals();
	});

	it("hits interval-cached frames synchronously without messaging the worker or redrawing the same frame", () => {
		const source = new Blob(["video"]);
		let latestPreview: ReturnType<typeof useScrubPreview> | null = null;

		function Harness() {
			const preview = useScrubPreview({ asset: testAsset, source });
			latestPreview = preview;
			return (
				<div data-testid="host">
					<canvas ref={preview.canvasRef} />
				</div>
			);
		}

		render(<Harness />);
		const provider = providerMockState.instances[0]!;

		// Initial request misses main cache and calls worker provider.
		act(() => {
			latestPreview!.requestFrame(5_000_000, { priority: "interactive" });
		});
		expect(provider.requestFrame).toHaveBeenCalledTimes(1);

		const frameA = createMockBitmap();
		act(() => {
			provider.options.onFrame({
				actualDurationUs: 33_333,
				actualTimestampUs: 5_000_000,
				canvas: frameA,
				owned: true,
				requestId: 1,
				requestedAtMs: 0,
				timestampUs: 5_000_000,
			} satisfies ScrubFrame);
		});
		expect(drawContext.drawImage).toHaveBeenCalledTimes(1);
		expect(latestPreview!.visible).toBe(true);
		drawContext.drawImage.mockClear();
		drawContext.clearRect.mockClear();

		// Wiggling inside the exact same frame interval [5_000_000, 5_033_333)
		// hits synchronously with zero worker request and zero canvas redraw.
		act(() => {
			latestPreview!.requestFrame(5_014_200, { priority: "interactive" });
			latestPreview!.requestFrame(5_033_332, { priority: "interactive" });
		});
		expect(provider.requestFrame).toHaveBeenCalledTimes(1);
		expect(drawContext.drawImage).not.toHaveBeenCalled();
		expect(drawContext.clearRect).not.toHaveBeenCalled();

		// Moving to an uncached frame triggers worker request #2.
		act(() => {
			latestPreview!.requestFrame(6_000_000, { priority: "interactive" });
		});
		expect(provider.requestFrame).toHaveBeenCalledTimes(2);

		// Before request #2 completes, jumping back inside frameA's interval draws
		// frameA synchronously (no new worker request) and invalidates request #2.
		act(() => {
			latestPreview!.requestFrame(5_020_000, { priority: "interactive" });
		});
		expect(provider.requestFrame).toHaveBeenCalledTimes(2);
		expect(drawContext.drawImage).not.toHaveBeenCalled();

		// When stale request #2 eventually arrives from the worker, it must be closed and ignored.
		const staleFrameB = createMockBitmap();
		act(() => {
			provider.options.onFrame({
				actualDurationUs: 33_333,
				actualTimestampUs: 6_000_000,
				canvas: staleFrameB,
				owned: true,
				requestId: 2,
				requestedAtMs: 0,
				timestampUs: 6_000_000,
			} satisfies ScrubFrame);
		});
		expect(staleFrameB.close).toHaveBeenCalledTimes(1);
		expect(drawContext.drawImage).not.toHaveBeenCalled();
	});

	it("scales maxOutputDimensionPx to the viewer container and updates on resize buckets", () => {
		const resizeCallbacks: ResizeObserverCallback[] = [];
		class StubResizeObserver {
			observe = vi.fn();
			disconnect = vi.fn();
			unobserve = vi.fn();

			constructor(callback: ResizeObserverCallback) {
				resizeCallbacks.push(callback);
			}
		}
		vi.stubGlobal("ResizeObserver", StubResizeObserver);
		vi.stubGlobal("devicePixelRatio", 1);

		let hostWidth = 600;
		const rectSpy = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(function (this: HTMLElement) {
				if (this.dataset.testid === "host") {
					return {
						bottom: 338,
						height: 338,
						left: 0,
						right: hostWidth,
						toJSON: () => ({}),
						top: 0,
						width: hostWidth,
						x: 0,
						y: 0,
					};
				}
				return {
					bottom: 0,
					height: 0,
					left: 0,
					right: 0,
					toJSON: () => ({}),
					top: 0,
					width: 0,
					x: 0,
					y: 0,
				};
			});

		try {
			const source = new Blob(["video"]);
			function Harness() {
				const preview = useScrubPreview({ asset: testAsset, source });
				return (
					<div data-testid="host">
						<canvas ref={preview.canvasRef} />
					</div>
				);
			}

			render(<Harness />);
			const provider = providerMockState.instances[0]!;
			expect(provider.options.maxOutputDimensionPx).toBe(640);

			// Small resize within same 64px bucket is a no-op.
			hostWidth = 620;
			act(() => {
				for (const cb of resizeCallbacks) {
					cb([], {} as ResizeObserver);
				}
			});
			expect(provider.setMaxOutputDimensionPx).not.toHaveBeenCalled();

			// Large resize updates to the new bucket without recreating provider.
			hostWidth = 1000;
			act(() => {
				for (const cb of resizeCallbacks) {
					cb([], {} as ResizeObserver);
				}
			});
			expect(provider.setMaxOutputDimensionPx).toHaveBeenCalledWith(1024);
			expect(providerMockState.instances).toHaveLength(1);
		} finally {
			rectSpy.mockRestore();
		}
	});

	it("skips Mediabunny scrub provider and GPU initialization for audio-only assets", () => {
		const audioOnlyAsset = {
			tracks: {
				audio: [{ channels: 2, codec: "aac", id: "audio-1", kind: "audio" }],
				video: [],
			},
		} as unknown as ReadyMediaAsset;
		const source = new Blob(["audio"]);
		let latestPreview: ReturnType<typeof useScrubPreview> | null = null;

		function Harness() {
			const preview = useScrubPreview({ asset: audioOnlyAsset, source });
			latestPreview = preview;
			return <div data-testid="audio-host" />;
		}

		render(<Harness />);
		expect(providerMockState.instances).toHaveLength(0);

		act(() => {
			latestPreview!.requestFrame(1_000_000, { priority: "interactive" });
		});
		expect(latestPreview!.visible).toBe(false);
		expect(latestPreview!.hasTarget()).toBe(false);
	});
});
