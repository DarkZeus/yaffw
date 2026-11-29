/* @vitest-environment jsdom */

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WaveformSurface } from "../waveform/selection-waveform-surface";

afterEach(() => {
	cleanup();
	document.documentElement.className = "";
	vi.restoreAllMocks();
});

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
		vi.unstubAllGlobals();
	});
});
