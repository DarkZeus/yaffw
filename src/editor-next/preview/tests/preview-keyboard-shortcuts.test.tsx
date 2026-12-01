/* @vitest-environment jsdom */

import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePreviewKeyboardShortcuts } from "../keyboard/preview-keyboard-shortcuts";

afterEach(() => {
	cleanup();
	document.body.replaceChildren();
});

function handlers() {
	return {
		getPlayheadUs: () => 1_250_000,
		onFrameStep: vi.fn(),
		onSeekBy: vi.fn(),
		onSelectionEndRequested: vi.fn(),
		onSelectionStartRequested: vi.fn(),
		onTogglePlayback: vi.fn(),
	};
}

describe("Preview shortcut ownership", () => {
	it("leaves editable fields and modal dialogs in control of keyboard input", () => {
		const commands = handlers();
		renderHook(() => usePreviewKeyboardShortcuts(commands));
		const editable = document.createElement("div");
		editable.contentEditable = "true";
		editable.setAttribute("contenteditable", "true");
		const child = editable.appendChild(document.createElement("span"));
		for (const target of [
			document.createElement("input"),
			document.createElement("textarea"),
			document.createElement("select"),
			child,
		]) {
			document.body.append(target === child ? editable : target);
			expect(fireEvent.keyDown(target, { code: "Space" })).toBe(true);
			expect(fireEvent.keyDown(target, { code: "BracketLeft" })).toBe(true);
		}
		const button = document.body.appendChild(document.createElement("button"));
		expect(fireEvent.keyDown(button, { code: "Space" })).toBe(true);
		expect(commands.onTogglePlayback).not.toHaveBeenCalled();
		button.remove();

		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		document.body.append(dialog);
		fireEvent.keyDown(window, { code: "Space" });
		fireEvent.keyDown(window, { code: "BracketLeft" });
		expect(commands.onTogglePlayback).not.toHaveBeenCalled();
		expect(commands.onSelectionStartRequested).not.toHaveBeenCalled();
		dialog.remove();
		expect(fireEvent.keyDown(window, { code: "BracketLeft" })).toBe(false);
		expect(commands.onSelectionStartRequested).toHaveBeenCalledExactlyOnceWith(
			1_250_000,
		);
	});

	it("blocks shortcuts while export locks editing and respects an already handled event", () => {
		const commands = handlers();
		const { rerender } = renderHook(
			({ disabled }) =>
				usePreviewKeyboardShortcuts({
					...commands,
					shortcutsDisabled: disabled,
				}),
			{ initialProps: { disabled: true } },
		);
		fireEvent.keyDown(window, { code: "BracketRight" });
		fireEvent.keyDown(window, { code: "Space" });
		expect(commands.onSelectionEndRequested).not.toHaveBeenCalled();
		expect(commands.onTogglePlayback).not.toHaveBeenCalled();
		rerender({ disabled: false });
		const handled = new KeyboardEvent("keydown", {
			code: "Space",
			cancelable: true,
		});
		handled.preventDefault();
		window.dispatchEvent(handled);
		expect(commands.onTogglePlayback).not.toHaveBeenCalled();
		fireEvent.keyDown(window, { code: "Space" });
		expect(commands.onTogglePlayback).toHaveBeenCalledTimes(1);
	});

	it("uses current callbacks and removes global shortcuts on unmount", () => {
		const previous = handlers();
		const current = { ...handlers(), getPlayheadUs: () => 2_500_000 };
		const { rerender, unmount } = renderHook(usePreviewKeyboardShortcuts, {
			initialProps: previous,
		});
		rerender(current);
		fireEvent.keyDown(window, { code: "BracketLeft" });
		expect(previous.onSelectionStartRequested).not.toHaveBeenCalled();
		expect(current.onSelectionStartRequested).toHaveBeenCalledExactlyOnceWith(
			2_500_000,
		);
		unmount();
		fireEvent.keyDown(window, { code: "BracketLeft" });
		expect(current.onSelectionStartRequested).toHaveBeenCalledTimes(1);
	});

	it("releases focus from range sliders, buttons, and selects after pointer use so Space plays immediately", async () => {
		const commands = handlers();
		renderHook(() => usePreviewKeyboardShortcuts(commands));

		// 1. Range slider (e.g. volume): pointer drag releases focus on pointerup,
		// and Space works even while focused on a range slider.
		const slider = document.createElement("input");
		slider.type = "range";
		document.body.append(slider);
		slider.focus();
		expect(document.activeElement).toBe(slider);
		fireEvent.keyDown(slider, { code: "Space" });
		expect(commands.onTogglePlayback).toHaveBeenCalledTimes(1);
		// Keyboard-focused slider still keeps ArrowRight for adjusting volume.
		fireEvent.keyDown(slider, { code: "ArrowRight" });
		expect(commands.onSeekBy).not.toHaveBeenCalled();

		// Pointer interaction on slider blurs it after pointerup.
		fireEvent.pointerDown(slider);
		fireEvent.pointerUp(window);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.activeElement).not.toBe(slider);
		fireEvent.keyDown(window, { code: "ArrowRight" });
		expect(commands.onSeekBy).toHaveBeenCalledTimes(1);

		// 2. Button (e.g. Mute / Loop / Step): does not blur between pointerup and
		// click (so onBlur-dismissed menus still receive click), then releases focus
		// so Space plays.
		const button = document.createElement("button");
		document.body.append(button);
		button.focus();
		fireEvent.pointerDown(button);
		fireEvent.pointerUp(window);
		await Promise.resolve();
		expect(document.activeElement).toBe(button);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.activeElement).not.toBe(button);
		fireEvent.keyDown(window, { code: "Space" });
		expect(commands.onTogglePlayback).toHaveBeenCalledTimes(2);

		// 3. Select (e.g. Playback speed): keeps focus on pointerup (so dropdown stays open)
		// and blurs on change so Space plays right after picking an option.
		const select = document.createElement("select");
		document.body.append(select);
		select.focus();
		fireEvent.pointerDown(select);
		fireEvent.pointerUp(window);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.activeElement).toBe(select);
		fireEvent.change(select);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.activeElement).not.toBe(select);

		// 4. Text input keeps focus after pointer click so typing Space does not toggle playback.
		const textInput = document.createElement("input");
		textInput.type = "text";
		document.body.append(textInput);
		textInput.focus();
		fireEvent.pointerDown(textInput);
		fireEvent.pointerUp(window);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(document.activeElement).toBe(textInput);
		fireEvent.keyDown(textInput, { code: "Space" });
		expect(commands.onTogglePlayback).toHaveBeenCalledTimes(2);
	});
});
