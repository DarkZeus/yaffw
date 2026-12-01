// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	COMPACT_METER_FLOOR_DB,
	METER_CEILING_DB,
	MediaDropZone,
	PlayheadCenterButton,
	TrackResizeHandle,
	isDbfsClipped,
	normalizeDbfsToRatio,
	useTimelinePinchZoom,
} from "./index";

afterEach(cleanup);

describe("level-meter-scale", () => {
	it("normalizes dBFS values smoothly within the compact floor..ceiling range", () => {
		expect(normalizeDbfsToRatio(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(normalizeDbfsToRatio(COMPACT_METER_FLOOR_DB)).toBe(0);
		expect(normalizeDbfsToRatio(METER_CEILING_DB)).toBe(1);
		expect(normalizeDbfsToRatio(-30)).toBeCloseTo(0.5, 5);
		expect(isDbfsClipped(-0.1)).toBe(false);
		expect(isDbfsClipped(-0.02)).toBe(true);
	});
});

describe("TrackResizeHandle", () => {
	it("resizes via keyboard, resets on double-click, and clamps to bounds", () => {
		const onHeightChange = vi.fn();
		const onReset = vi.fn();
		render(
			<TrackResizeHandle
				ariaLabel="Resize Track 1 height"
				defaultHeight={96}
				height={96}
				maxHeight={160}
				minHeight={64}
				onHeightChange={onHeightChange}
				onReset={onReset}
			/>,
		);

		const handle = screen.getByRole("button", {
			name: "Resize Track 1 height",
		});

		fireEvent.keyDown(handle, { key: "ArrowDown" });
		expect(onHeightChange).toHaveBeenLastCalledWith(104);

		fireEvent.keyDown(handle, { key: "ArrowUp", shiftKey: true });
		expect(onHeightChange).toHaveBeenLastCalledWith(76);

		fireEvent.keyDown(handle, { key: "Home" });
		expect(onHeightChange).toHaveBeenLastCalledWith(64);

		fireEvent.keyDown(handle, { key: "End" });
		expect(onHeightChange).toHaveBeenLastCalledWith(160);

		fireEvent.doubleClick(handle);
		expect(onReset).toHaveBeenCalledTimes(1);
	});

	it("cancels an active pointer drag when Escape is pressed", () => {
		const onHeightChange = vi.fn();
		render(
			<TrackResizeHandle
				ariaLabel="Resize Track A"
				defaultHeight={80}
				height={80}
				maxHeight={180}
				minHeight={40}
				onHeightChange={onHeightChange}
			/>,
		);

		const handle = screen.getByRole("button", { name: "Resize Track A" });
		fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 1 });
		fireEvent.pointerMove(window, { clientY: 140, pointerId: 1 });
		expect(onHeightChange).toHaveBeenLastCalledWith(120);

		fireEvent.keyDown(window, { key: "Escape" });
		expect(onHeightChange).toHaveBeenLastCalledWith(80);

		fireEvent.pointerUp(window, { pointerId: 1 });
	});
});

describe("useTimelinePinchZoom", () => {
	function Harness({ active }: { active: boolean }) {
		const ref = useRef<HTMLDivElement>(null);
		const [zoom, setZoom] = useState(2);
		useTimelinePinchZoom({
			active,
			scrollContainerRef: ref,
			headerWidthPx: 160,
			zoom,
			minZoom: 1,
			maxZoom: 8,
			pxPerUnit: 100 * zoom,
			playheadUnit: 2,
			onZoomChange: setZoom,
		});
		return (
			<div ref={ref} data-testid="zoom-readout">
				{zoom.toFixed(2)}
			</div>
		);
	}

	it("intercepts Ctrl+wheel to zoom the timeline and respects active=false", () => {
		const { rerender } = render(<Harness active={true} />);
		const readout = screen.getByTestId("zoom-readout");
		expect(Number(readout.textContent)).toBe(2);

		const zoomInEvent = new WheelEvent("wheel", {
			ctrlKey: true,
			deltaY: -60,
			cancelable: true,
		});
		act(() => {
			window.dispatchEvent(zoomInEvent);
		});
		expect(zoomInEvent.defaultPrevented).toBe(true);
		expect(Number(readout.textContent)).toBeGreaterThan(2);

		const frozenValue = Number(readout.textContent);
		rerender(<Harness active={false} />);

		const inactiveEvent = new WheelEvent("wheel", {
			ctrlKey: true,
			deltaY: 60,
			cancelable: true,
		});
		act(() => {
			window.dispatchEvent(inactiveEvent);
		});
		expect(inactiveEvent.defaultPrevented).toBe(false);
		expect(Number(readout.textContent)).toBe(frozenValue);
	});
});

describe("PlayheadCenterButton and MediaDropZone", () => {
	it("toggles aria-pressed on PlayheadCenterButton", () => {
		const onToggle = vi.fn();
		render(<PlayheadCenterButton onToggle={onToggle} pressed={true} />);
		const button = screen.getByRole("button", {
			name: "Keep playhead centered",
		});
		expect(button.getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(button);
		expect(onToggle).toHaveBeenCalledTimes(1);
	});

	it("renders MediaDropZone in both button mode and label+fileInput mode", () => {
		const onClick = vi.fn();
		const { rerender } = render(
			<MediaDropZone
				title="Open audio files"
				prompt="Drop audio files"
				dragState="idle"
				supportedFormats={["WAV", "MP3"]}
				onClick={onClick}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: /Drop audio files/i }));
		expect(onClick).toHaveBeenCalledTimes(1);

		rerender(
			<MediaDropZone
				title="Open a media file"
				prompt="Invalid file type"
				rejectedHint="Choose a video or audio file."
				dragState="rejected"
				headingLevel="h3"
				dropZoneTestId="drop-zone"
				inputHtmlFor="media-file"
				fileInput={<input id="media-file" type="file" />}
			/>,
		);

		expect(screen.getByTestId("drop-zone").tagName).toBe("LABEL");
		expect(screen.getByText("Choose a video or audio file.")).toBeTruthy();
	});
});
