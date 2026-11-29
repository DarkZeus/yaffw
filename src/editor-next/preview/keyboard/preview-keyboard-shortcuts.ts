import { useCallback, useEffect } from "react";
import type { MediaTimeUs } from "@/editor-core/model";
import {
	isTextEditableElement,
	useReleasePointerFocus,
} from "./release-pointer-focus";

const SHORT_SEEK_DELTA_US = 1_000_000;
const LARGE_SEEK_DELTA_US = 10_000_000;

export type UsePreviewKeyboardShortcutsOptions = PreviewShortcutHandlers & {
	shortcutsDisabled?: boolean;
};

export type PreviewShortcutSuppressionOptions = {
	event: KeyboardEvent;
	shortcutsDisabled?: boolean;
};

export type PreviewShortcutHandlers = {
	getPlayheadUs: () => MediaTimeUs;
	onFrameStep: (direction: -1 | 1) => void;
	onSeekBy: (deltaUs: MediaTimeUs) => void;
	onSelectionEndRequested: (playheadUs: MediaTimeUs) => void;
	onSelectionStartRequested: (playheadUs: MediaTimeUs) => void;
	onTogglePlayback: () => void;
};

export function usePreviewKeyboardShortcuts({
	getPlayheadUs,
	onFrameStep,
	onSeekBy,
	onSelectionEndRequested,
	onSelectionStartRequested,
	onTogglePlayback,
	shortcutsDisabled = false,
}: UsePreviewKeyboardShortcutsOptions) {
	const handleKeyDown = useCallback(
		(event: KeyboardEvent) => {
			if (
				isPreviewShortcutSuppressed({
					event,
					shortcutsDisabled,
				})
			) {
				return;
			}

			const handled = dispatchPreviewKeyboardShortcut(event, {
				getPlayheadUs,
				onFrameStep,
				onSeekBy,
				onSelectionEndRequested,
				onSelectionStartRequested,
				onTogglePlayback,
			});

			if (handled) {
				event.preventDefault();
			}
		},
		[
			getPlayheadUs,
			onFrameStep,
			onSeekBy,
			onSelectionEndRequested,
			onSelectionStartRequested,
			onTogglePlayback,
			shortcutsDisabled,
		],
	);

	useReleasePointerFocus(!shortcutsDisabled);

	useEffect(() => {
		window.addEventListener("keydown", handleKeyDown);

		return () => {
			window.removeEventListener("keydown", handleKeyDown);
		};
	}, [handleKeyDown]);
}

function dispatchPreviewKeyboardShortcut(
	event: KeyboardEvent,
	handlers: PreviewShortcutHandlers,
): boolean {
	if (event.shiftKey && event.code === "ArrowLeft") {
		handlers.onFrameStep(-1);
		return true;
	}

	if (event.shiftKey && event.code === "ArrowRight") {
		handlers.onFrameStep(1);
		return true;
	}

	switch (event.code) {
		case "ArrowLeft":
			handlers.onSeekBy(-SHORT_SEEK_DELTA_US);
			return true;
		case "ArrowRight":
			handlers.onSeekBy(SHORT_SEEK_DELTA_US);
			return true;
		case "BracketLeft":
			handlers.onSelectionStartRequested(handlers.getPlayheadUs());
			return true;
		case "BracketRight":
			handlers.onSelectionEndRequested(handlers.getPlayheadUs());
			return true;
		case "KeyJ":
			handlers.onSeekBy(-LARGE_SEEK_DELTA_US);
			return true;
		case "KeyK":
		case "Space":
			handlers.onTogglePlayback();
			return true;
		case "KeyL":
			handlers.onSeekBy(LARGE_SEEK_DELTA_US);
			return true;
		default:
			return false;
	}
}

function isPreviewShortcutSuppressed({
	event,
	shortcutsDisabled = false,
}: PreviewShortcutSuppressionOptions): boolean {
	if (shortcutsDisabled || event.defaultPrevented) {
		return true;
	}

	const target =
		event.target instanceof Element ? event.target : document.activeElement;

	if (target?.isConnected && isEditableTarget(target)) {
		return true;
	}

	if (
		(event.code === "ArrowLeft" || event.code === "ArrowRight") &&
		target?.isConnected &&
		isSliderTarget(target)
	) {
		return true;
	}

	if (
		event.code === "Space" &&
		target?.isConnected &&
		(target.closest("button, a") !== null || isCheckableInput(target))
	) {
		return true;
	}

	return document.querySelector('[role="dialog"]') !== null;
}

function isEditableTarget(target: Element): boolean {
	if (isTextEditableElement(target)) {
		return true;
	}
	return target.tagName.toLowerCase() === "select";
}

function isSliderTarget(target: Element): boolean {
	if (target.closest('[role="slider"]')) {
		return true;
	}
	return (
		target.tagName.toLowerCase() === "input" &&
		(target as HTMLInputElement).type.toLowerCase() === "range"
	);
}

function isCheckableInput(target: Element): boolean {
	if (target.tagName.toLowerCase() !== "input") {
		return false;
	}
	const type = (target as HTMLInputElement).type.toLowerCase();
	return type === "checkbox" || type === "radio";
}
