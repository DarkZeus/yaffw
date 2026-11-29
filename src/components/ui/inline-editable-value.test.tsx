// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineEditableValue } from "./inline-editable-value";

afterEach(cleanup);

describe("InlineEditableValue", () => {
	it("switches to an auto-focused input on click and commits on Enter", () => {
		const onCommit = vi.fn();
		render(
			<InlineEditableValue
				ariaLabel="Volume value"
				displayValue="80%"
				editValue="80"
				onCommit={onCommit}
			/>,
		);

		const button = screen.getByRole("button", { name: "Volume value" });
		expect(button.textContent).toBe("80%");

		fireEvent.click(button);
		const input = screen.getByRole("textbox", {
			name: "Volume value",
		}) as HTMLInputElement;
		expect(document.activeElement).toBe(input);
		expect(input.value).toBe("80");

		fireEvent.change(input, { target: { value: "65" } });
		fireEvent.keyDown(input, { key: "Enter" });

		expect(onCommit).toHaveBeenCalledTimes(1);
		expect(onCommit).toHaveBeenCalledWith("65");
		expect(
			screen.getByRole("button", { name: "Volume value" }).textContent,
		).toBe("80%");
	});

	it("commits once on blur and cancels without committing on Escape", () => {
		const onCommit = vi.fn();
		render(
			<InlineEditableValue
				ariaLabel="Playhead time"
				displayValue="00:00:02.000"
				onCommit={onCommit}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Playhead time" }));
		const input = screen.getByRole("textbox", { name: "Playhead time" });
		fireEvent.change(input, { target: { value: "5" } });
		fireEvent.keyDown(input, { key: "Escape" });

		expect(onCommit).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Playhead time" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Playhead time" }));
		const inputAgain = screen.getByRole("textbox", { name: "Playhead time" });
		fireEvent.change(inputAgain, { target: { value: "7.5" } });
		fireEvent.blur(inputAgain);

		expect(onCommit).toHaveBeenCalledTimes(1);
		expect(onCommit).toHaveBeenCalledWith("7.5");
	});

	it("stops pointer and keydown propagation so parent shortcuts and containers ignore edits", () => {
		const parentKeyDown = vi.fn();
		const parentPointerUp = vi.fn();
		const onCommit = vi.fn();

		render(
			<div
				onKeyDown={parentKeyDown}
				onPointerUp={parentPointerUp}
				role="toolbar"
				tabIndex={-1}
			>
				<InlineEditableValue
					ariaLabel="Timecode"
					displayValue="00:00:01.000"
					onCommit={onCommit}
				/>
			</div>,
		);

		const button = screen.getByRole("button", { name: "Timecode" });
		fireEvent.pointerUp(button);
		expect(parentPointerUp).not.toHaveBeenCalled();

		fireEvent.click(button);
		const input = screen.getByRole("textbox", { name: "Timecode" });
		fireEvent.keyDown(input, { key: " " });
		expect(parentKeyDown).not.toHaveBeenCalled();
	});

	it("renders a non-interactive span when disabled", () => {
		render(
			<InlineEditableValue
				ariaLabel="Disabled readout"
				disabled
				displayValue="50%"
				onCommit={vi.fn()}
			/>,
		);

		expect(
			screen.queryByRole("button", { name: "Disabled readout" }),
		).toBeNull();
		expect(screen.getByLabelText("Disabled readout").textContent).toBe("50%");
	});

	it("scrubs horizontally with normal, Shift (coarse), and Cmd/Ctrl (fine) steps without opening edit mode", () => {
		const onCommit = vi.fn();
		const onScrubChange = vi.fn();
		const onScrubCommit = vi.fn();

		render(
			<InlineEditableValue
				ariaLabel="Scrub volume"
				displayValue="50%"
				editValue="50"
				onCommit={onCommit}
				scrub={{
					coarseStep: 10,
					defaultValue: 100,
					finePixelsPerStep: 10,
					fineStep: 1,
					formatValue: String,
					max: 100,
					min: 0,
					onScrubChange,
					onScrubCommit,
					parseValue: (raw) => Number.parseFloat(raw),
					pixelsPerStep: 4,
					step: 1,
					value: 50,
				}}
			/>,
		);

		const button = screen.getByRole("button", { name: "Scrub volume" });
		expect(button.getAttribute("data-scrubbable")).toBe("true");
		expect(button.className).toContain("text-workbench-selected");
		expect(button.className).toContain("underline");
		expect(button.className).toContain("cursor-ew-resize");

		fireEvent.pointerDown(button, { button: 0, clientX: 100, pointerId: 1 });
		// Move 12px right: 4px threshold + 8px (= 2 normal steps -> 52)
		fireEvent.pointerMove(button, { clientX: 112, pointerId: 1 });
		expect(onScrubChange).toHaveBeenLastCalledWith(52);
		expect(button.getAttribute("data-scrubbing")).toBe("true");

		// Switch to Shift mid-drag: +4px = +10 -> 62 (no jump from earlier distance)
		fireEvent.pointerMove(button, {
			clientX: 116,
			pointerId: 1,
			shiftKey: true,
		});
		expect(onScrubChange).toHaveBeenLastCalledWith(62);

		// Switch to Cmd/Ctrl fine mid-drag: +10px = +1 -> 63
		fireEvent.pointerMove(button, {
			clientX: 126,
			metaKey: true,
			pointerId: 1,
		});
		expect(onScrubChange).toHaveBeenLastCalledWith(63);

		fireEvent.pointerUp(button, { clientX: 126, pointerId: 1 });
		// Trailing browser click after drag must be suppressed (do not enter edit mode)
		fireEvent.click(button);

		expect(onScrubCommit).toHaveBeenCalledTimes(1);
		expect(onScrubCommit).toHaveBeenCalledWith(63);
		expect(onCommit).not.toHaveBeenCalled();
		expect(screen.queryByRole("textbox", { name: "Scrub volume" })).toBeNull();
	});

	it("cancels an active drag on Escape and restores the starting value", () => {
		const onScrubChange = vi.fn();
		const onScrubCancel = vi.fn();

		render(
			<InlineEditableValue
				ariaLabel="Scrub cancel"
				displayValue="40%"
				onCommit={vi.fn()}
				scrub={{
					formatValue: String,
					max: 100,
					min: 0,
					onScrubCancel,
					onScrubChange,
					parseValue: (raw) => Number.parseFloat(raw),
					pixelsPerStep: 4,
					step: 1,
					value: 40,
				}}
			/>,
		);

		const button = screen.getByRole("button", { name: "Scrub cancel" });
		fireEvent.pointerDown(button, { button: 0, clientX: 100, pointerId: 1 });
		fireEvent.pointerMove(button, { clientX: 124, pointerId: 1 });
		expect(onScrubChange).toHaveBeenLastCalledWith(45);

		fireEvent.keyDown(window, { key: "Escape" });
		expect(onScrubCancel).toHaveBeenCalledTimes(1);
		expect(onScrubCancel).toHaveBeenCalledWith(40);
		expect(button.getAttribute("data-scrubbing")).toBeNull();
	});

	it("resets to defaultValue on Cmd/Ctrl+click and leaves Alt/Option untouched for panel dragging", () => {
		const onScrubCommit = vi.fn();
		const parentAltPointerDown = vi.fn();

		render(
			<div onPointerDown={parentAltPointerDown} role="toolbar" tabIndex={-1}>
				<InlineEditableValue
					ariaLabel="Resettable volume"
					displayValue="35%"
					onCommit={vi.fn()}
					scrub={{
						defaultValue: 100,
						formatValue: String,
						max: 100,
						min: 0,
						onScrubChange: vi.fn(),
						onScrubCommit,
						parseValue: (raw) => Number.parseFloat(raw),
						step: 1,
						value: 35,
					}}
				/>
			</div>,
		);

		const button = screen.getByRole("button", { name: "Resettable volume" });

		// Alt+pointerdown must bubble untouched so workbench panel drag works.
		fireEvent.pointerDown(button, {
			altKey: true,
			button: 0,
			clientX: 50,
			pointerId: 1,
		});
		expect(parentAltPointerDown).toHaveBeenCalledTimes(1);

		// Cmd+click resets to defaultValue without opening input.
		fireEvent.click(button, { metaKey: true });
		expect(onScrubCommit).toHaveBeenCalledWith(100);
		expect(
			screen.queryByRole("textbox", { name: "Resettable volume" }),
		).toBeNull();
	});

	it("nudges live with ArrowUp/ArrowDown while editing and restores on Escape", () => {
		const onScrubCommit = vi.fn();
		const onScrubCancel = vi.fn();

		render(
			<InlineEditableValue
				ariaLabel="Arrow volume"
				displayValue="50%"
				editValue="50"
				onCommit={vi.fn()}
				scrub={{
					coarseStep: 10,
					fineStep: 1,
					formatValue: String,
					max: 100,
					min: 0,
					onScrubCancel,
					onScrubChange: vi.fn(),
					onScrubCommit,
					parseValue: (raw) => Number.parseFloat(raw),
					step: 2,
					value: 50,
				}}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Arrow volume" }));
		const input = screen.getByRole("textbox", {
			name: "Arrow volume",
		}) as HTMLInputElement;

		fireEvent.keyDown(input, { key: "ArrowUp" });
		expect(input.value).toBe("52");
		expect(onScrubCommit).toHaveBeenLastCalledWith(52);

		fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
		expect(input.value).toBe("62");
		expect(onScrubCommit).toHaveBeenLastCalledWith(62);

		fireEvent.keyDown(input, { ctrlKey: true, key: "ArrowDown" });
		expect(input.value).toBe("61");
		expect(onScrubCommit).toHaveBeenLastCalledWith(61);

		fireEvent.keyDown(input, { key: "Escape" });
		expect(onScrubCancel).toHaveBeenCalledWith(50);
	});

	it("scrubs on horizontal two-finger wheel swipe while leaving vertical scroll and pinch untouched", () => {
		vi.useFakeTimers();
		try {
			const onScrubChange = vi.fn();
			const onScrubCommit = vi.fn();

			render(
				<InlineEditableValue
					ariaLabel="Swipe volume"
					displayValue="50%"
					onCommit={vi.fn()}
					scrub={{
						coarseStep: 5,
						finePixelsPerStep: 10,
						fineStep: 1,
						formatValue: String,
						max: 100,
						min: 0,
						onScrubChange,
						onScrubCommit,
						parseValue: (raw) => Number.parseFloat(raw),
						pixelsPerStep: 4,
						step: 1,
						value: 50,
					}}
				/>,
			);

			const button = screen.getByRole("button", { name: "Swipe volume" });

			// Vertical scroll must NOT be intercepted.
			const verticalWheel = new WheelEvent("wheel", {
				bubbles: true,
				cancelable: true,
				deltaX: 2,
				deltaY: 40,
			});
			button.dispatchEvent(verticalWheel);
			expect(verticalWheel.defaultPrevented).toBe(false);
			expect(onScrubChange).not.toHaveBeenCalled();

			// Trackpad pinch (ctrlKey + wheel) must NOT be intercepted.
			const pinchWheel = new WheelEvent("wheel", {
				bubbles: true,
				cancelable: true,
				ctrlKey: true,
				deltaX: -30,
				deltaY: 0,
			});
			button.dispatchEvent(pinchWheel);
			expect(pinchWheel.defaultPrevented).toBe(false);
			expect(onScrubChange).not.toHaveBeenCalled();

			// Horizontal swipe right (deltaX = -20 -> dx = +20; 4 * 2.5 = 10px/step -> +2 -> 52).
			const swipeRight = new WheelEvent("wheel", {
				bubbles: true,
				cancelable: true,
				deltaX: -20,
				deltaY: 0,
			});
			button.dispatchEvent(swipeRight);
			expect(swipeRight.defaultPrevented).toBe(true);
			expect(onScrubChange).toHaveBeenLastCalledWith(52);
			expect(onScrubCommit).not.toHaveBeenCalled();

			// Shift + swipe right (deltaX = -10 -> +1 coarseStep = +5 -> 57).
			const shiftSwipe = new WheelEvent("wheel", {
				bubbles: true,
				cancelable: true,
				deltaX: -10,
				deltaY: 0,
				shiftKey: true,
			});
			button.dispatchEvent(shiftSwipe);
			expect(onScrubChange).toHaveBeenLastCalledWith(57);

			// Commits once after settle delay.
			vi.advanceTimersByTime(150);
			expect(onScrubCommit).toHaveBeenCalledTimes(1);
			expect(onScrubCommit).toHaveBeenCalledWith(57);
		} finally {
			vi.useRealTimers();
		}
	});
});
