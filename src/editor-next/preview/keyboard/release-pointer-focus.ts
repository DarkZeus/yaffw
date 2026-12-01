import { useEffect } from "react";

const NON_TEXT_INPUT_TYPES = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"hidden",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

const POINTER_BLUR_ROLES = new Set([
	"checkbox",
	"radio",
	"slider",
	"switch",
	"tab",
]);

/**
 * True only for controls where the user actively types text (so global
 * editor shortcuts like Space / J / K / L / B / V must stand down).
 * Explicitly excludes non-text `<input>` types like `range` (volume sliders)
 * and `checkbox`.
 */
export function isTextEditableElement(target: Element | null): boolean {
	if (!target || !target.isConnected) {
		return false;
	}
	if (target.closest('[contenteditable="true"]')) {
		return true;
	}
	const tagName = target.tagName.toLowerCase();
	if (tagName === "textarea") {
		return true;
	}
	if (tagName === "input") {
		const type = (target as HTMLInputElement).type.toLowerCase();
		return !NON_TEXT_INPUT_TYPES.has(type);
	}
	return false;
}

/**
 * True when an element should release focus after a mouse/touch interaction so
 * global playback shortcuts (like Space) immediately work again without
 * interfering with keyboard Tab navigation.
 */
function shouldBlurAfterPointer(element: HTMLElement): boolean {
	if (!element.isConnected) {
		return false;
	}
	if (isTextEditableElement(element)) {
		return false;
	}
	if (
		element.closest(
			'[role="dialog"], dialog[open], [role="menu"], [role="listbox"]',
		)
	) {
		return false;
	}
	if (element.getAttribute("aria-expanded") === "true") {
		return false;
	}

	const tagName = element.tagName.toLowerCase();
	if (tagName === "select") {
		// Handled on `change` instead of `pointerup` so native dropdowns stay open.
		return false;
	}
	if (tagName === "button") {
		return true;
	}
	if (tagName === "input") {
		const type = (element as HTMLInputElement).type.toLowerCase();
		return (
			type === "range" ||
			type === "checkbox" ||
			type === "radio" ||
			type === "button"
		);
	}
	const role = element.getAttribute("role");
	return role !== null && POINTER_BLUR_ROLES.has(role);
}

/**
 * Releases focus from non-text UI controls (volume sliders, transport buttons,
 * playback speed selects, checkboxes, tabs) after pointer interaction so Space
 * and other playback hotkeys never get trapped on the last clicked control.
 * Keyboard Tab focus is completely unaffected.
 */
export function useReleasePointerFocus(enabled = true) {
	useEffect(() => {
		if (!enabled || typeof window === "undefined") {
			return;
		}

		let pointerActive = false;
		let pointerSelect: HTMLSelectElement | null = null;
		let pointerBlurTimer: ReturnType<typeof setTimeout> | null = null;
		let selectBlurTimer: ReturnType<typeof setTimeout> | null = null;

		const clearPointerBlurTimer = () => {
			if (pointerBlurTimer !== null) {
				clearTimeout(pointerBlurTimer);
				pointerBlurTimer = null;
			}
		};

		const clearSelectBlurTimer = () => {
			if (selectBlurTimer !== null) {
				clearTimeout(selectBlurTimer);
				selectBlurTimer = null;
			}
		};

		const handlePointerDown = (event: PointerEvent) => {
			clearPointerBlurTimer();
			pointerActive = true;
			const target = event.target instanceof Element ? event.target : null;
			const select = target?.closest("select");
			pointerSelect = select instanceof HTMLSelectElement ? select : null;
		};

		const handlePointerEnd = () => {
			if (!pointerActive) {
				return;
			}
			pointerActive = false;
			clearPointerBlurTimer();
			// Defer to the next macrotask so mouseup and click dispatch complete
			// before blurring (preventing onBlur-dismissed controls from unmounting
			// before their click handler runs).
			pointerBlurTimer = setTimeout(() => {
				pointerBlurTimer = null;
				const active = document.activeElement;
				if (active instanceof HTMLElement && shouldBlurAfterPointer(active)) {
					active.blur();
				}
			}, 0);
		};

		const handleChange = (event: Event) => {
			const target = event.target;
			if (
				pointerSelect &&
				target === pointerSelect &&
				target instanceof HTMLSelectElement
			) {
				const selectToBlur = pointerSelect;
				pointerSelect = null;
				clearSelectBlurTimer();
				// Defer to the next macrotask in bubble phase so native OS <select>
				// menus and React's onChange commit completely before blurring.
				selectBlurTimer = setTimeout(() => {
					selectBlurTimer = null;
					if (document.activeElement === selectToBlur) {
						selectToBlur.blur();
					}
				}, 0);
			}
		};

		const handleKeyDown = () => {
			clearPointerBlurTimer();
			pointerSelect = null;
		};

		window.addEventListener("pointerdown", handlePointerDown, true);
		window.addEventListener("pointerup", handlePointerEnd, true);
		window.addEventListener("pointercancel", handlePointerEnd, true);
		document.addEventListener("change", handleChange);
		window.addEventListener("keydown", handleKeyDown, true);

		return () => {
			clearPointerBlurTimer();
			clearSelectBlurTimer();
			window.removeEventListener("pointerdown", handlePointerDown, true);
			window.removeEventListener("pointerup", handlePointerEnd, true);
			window.removeEventListener("pointercancel", handlePointerEnd, true);
			document.removeEventListener("change", handleChange);
			window.removeEventListener("keydown", handleKeyDown, true);
		};
	}, [enabled]);
}
