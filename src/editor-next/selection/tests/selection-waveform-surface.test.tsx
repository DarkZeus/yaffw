/* @vitest-environment jsdom */

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	WaveformCanvas,
	WaveformSurface,
} from "../waveform/selection-waveform-surface";

afterEach(() => {
	cleanup();
	document.documentElement.className = "";
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function mockRect(
	element: HTMLElement,
	rect: { height: number; left: number; width: number },
) {
	vi.spyOn(element, "getBoundingClientRect").mockImplementation(
		() =>
			({
				bottom: rect.height,
				height: rect.height,
				left: rect.left,
				right: rect.left + rect.width,
				toJSON: () => ({}),
				top: 0,
				width: rect.width,
				x: rect.left,
				y: 0,
			}) as DOMRect,
	);
}

describe("WaveformSurface", () => {
	it("renders peaks on a canvas and exposes surface metadata", () => {
		const { container } = render(
			<WaveformSurface label="Voice" samples={[0.2, 0.7, 0.4]} />,
		);

		const surface = screen.getByLabelText("Voice waveform detail");
		expect(surface.getAttribute("data-renderer")).toBe("canvas");
		expect(surface.getAttribute("data-sample-count")).toBe("3");
		expect(container.querySelector("canvas")).not.toBeNull();
	});

	it("caches resolved CSS colors across resizes and repaints on theme changes until unmount", async () => {
		const resizeCallbacks: Array<() => void> = [];
		vi.stubGlobal(
			"ResizeObserver",
			class MockResizeObserver {
				constructor(callback: () => void) {
					resizeCallbacks.push(callback);
				}
				observe() {}
				disconnect() {}
			},
		);

		const computedStyleSpy = vi.spyOn(window, "getComputedStyle");
		const { container, unmount } = render(
			<WaveformSurface label="Voice" samples={[0.2, 0.7, 0.4]} />,
		);

		const canvas = container.querySelector("canvas");
		if (!canvas) throw new Error("Expected a waveform canvas");
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Expected a 2d canvas context");

		expect(computedStyleSpy).toHaveBeenCalledTimes(1);

		const clearRectSpy = vi.spyOn(context, "clearRect");
		act(() => {
			for (const callback of resizeCallbacks) callback();
		});
		expect(clearRectSpy).toHaveBeenCalledTimes(1);
		expect(computedStyleSpy).toHaveBeenCalledTimes(1);

		const color = "oklch(0.45 0.05 190)";
		canvas.style.setProperty("--workbench-waveform", color);
		act(() => document.documentElement.classList.add("light"));
		await waitFor(() => expect(clearRectSpy).toHaveBeenCalledTimes(2));
		expect(computedStyleSpy).toHaveBeenCalledTimes(2);
		expect(context.fillStyle).toBeTruthy();

		unmount();
		await act(async () => {
			document.documentElement.classList.replace("light", "dark");
			await Promise.resolve();
		});
		expect(clearRectSpy).toHaveBeenCalledTimes(2);
		expect(computedStyleSpy).toHaveBeenCalledTimes(2);
	});

	it("renders a sub-range slice of samples in WaveformCanvas", () => {
		const { container } = render(
			<WaveformCanvas
				samples={new Float32Array([0.1, 0.9, 0.2, 0.8])}
				sourceDurationUs={4_000_000}
				sourceEndUs={3_000_000}
				sourceStartUs={1_000_000}
			/>,
		);
		expect(container.querySelector("canvas")).not.toBeNull();
	});

	it("culls an ultra-wide zoomed waveform to the visible scroll viewport plus overscan and skips redraws inside overscan", () => {
		let scrollLeft = 10_000;
		const resizeCallbacks: Array<() => void> = [];
		vi.stubGlobal(
			"ResizeObserver",
			class MockResizeObserver {
				constructor(callback: () => void) {
					resizeCallbacks.push(callback);
				}
				observe() {}
				disconnect() {}
			},
		);
		const rafQueue: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		Object.defineProperty(window, "devicePixelRatio", {
			configurable: true,
			value: 2,
		});

		const scrollContainer = document.createElement("div");
		scrollContainer.style.overflowX = "auto";
		document.body.appendChild(scrollContainer);
		mockRect(scrollContainer, { height: 60, left: 0, width: 1_000 });

		const lane = document.createElement("div");
		scrollContainer.appendChild(lane);

		const samples = new Float32Array(8_192).fill(0.5);
		const { container } = render(<WaveformCanvas samples={samples} />, {
			container: lane,
		});

		const host = container.firstElementChild as HTMLDivElement;
		const canvas = container.querySelector("canvas")!;
		const context = canvas.getContext("2d")!;
		const clearRectSpy = vi.spyOn(context, "clearRect");

		// Simulate a 40,000px-wide lane scrolled to x = 10,000 inside a 1,000px viewport.
		vi.spyOn(host, "getBoundingClientRect").mockImplementation(
			() =>
				({
					bottom: 60,
					height: 60,
					left: -scrollLeft,
					right: 40_000 - scrollLeft,
					toJSON: () => ({}),
					top: 0,
					width: 40_000,
					x: -scrollLeft,
					y: 0,
				}) as DOMRect,
		);

		// Trigger resize so the observer picks up the real 40,000px layout.
		act(() => {
			for (const callback of resizeCallbacks) callback();
		});

		// Canvas covers [10_000 - 128, 11_000 + 128] = 1,256 CSS px (2,512 backing px at 2x DPR), never 80,000 px!
		expect(canvas.style.left).toBe("9872px");
		expect(canvas.style.width).toBe("1256px");
		expect(canvas.width).toBe(2512);
		expect(canvas.height).toBe(120);
		expect(clearRectSpy).toHaveBeenCalledTimes(1);

		// Small scroll within the 128px overscan margin must NOT trigger a redraw.
		scrollLeft = 10_060;
		act(() => {
			scrollContainer.dispatchEvent(new Event("scroll"));
			while (rafQueue.length > 0) rafQueue.shift()?.(16);
		});
		expect(clearRectSpy).toHaveBeenCalledTimes(1);

		// Scrolling past the overscan margin shifts and redraws the visible window.
		scrollLeft = 10_300;
		act(() => {
			scrollContainer.dispatchEvent(new Event("scroll"));
			while (rafQueue.length > 0) rafQueue.shift()?.(32);
		});
		expect(clearRectSpy).toHaveBeenCalledTimes(2);
		expect(canvas.style.left).toBe("10172px");
		expect(canvas.style.width).toBe("1256px");

		// Scrolling the clip completely off-screen shrinks canvas to 0x0 (0 GPU bytes).
		scrollLeft = 45_000;
		act(() => {
			scrollContainer.dispatchEvent(new Event("scroll"));
			while (rafQueue.length > 0) rafQueue.shift()?.(48);
		});
		expect(canvas.width).toBe(0);
		expect(canvas.height).toBe(0);
		expect(canvas.style.width).toBe("0px");

		scrollContainer.remove();
	});

	it("caps canvas backing width to stay safely under browser texture limits", () => {
		const resizeCallbacks: Array<() => void> = [];
		vi.stubGlobal(
			"ResizeObserver",
			class MockResizeObserver {
				constructor(callback: () => void) {
					resizeCallbacks.push(callback);
				}
				observe() {}
				disconnect() {}
			},
		);
		Object.defineProperty(window, "devicePixelRatio", {
			configurable: true,
			value: 3,
		});
		const scrollContainer = document.createElement("div");
		scrollContainer.style.overflowX = "auto";
		document.body.appendChild(scrollContainer);
		mockRect(scrollContainer, { height: 60, left: 0, width: 6_000 });

		const lane = document.createElement("div");
		scrollContainer.appendChild(lane);

		const { container } = render(
			<WaveformCanvas samples={new Float32Array(256).fill(0.5)} />,
			{ container: lane },
		);
		const host = container.firstElementChild as HTMLDivElement;
		const canvas = container.querySelector("canvas")!;
		mockRect(host, { height: 60, left: 0, width: 6_000 });

		act(() => {
			for (const callback of resizeCallbacks) callback();
		});

		expect(canvas.width).toBe(8192);
		expect(canvas.style.width).toBe("6000px");
		scrollContainer.remove();
	});
});
