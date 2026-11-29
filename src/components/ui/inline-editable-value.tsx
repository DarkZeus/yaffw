import { useEffect, useRef, useState } from "react";
import { clamp } from "@/lib/clamp";
import { cn } from "@/lib/utils";

const DRAG_THRESHOLD_PX = 4;
const DEFAULT_PIXELS_PER_STEP = 4;
const DEFAULT_FINE_PIXELS_PER_STEP = 10;
const WHEEL_PIXELS_MULTIPLIER = 2.5;
const WHEEL_SETTLE_MS = 140;

export type InlineScrubConfig = {
	/** Fast step when Shift is held during drag or arrow nudging. */
	coarseStep?: number;
	/** Default value restored on Cmd/Ctrl+click. */
	defaultValue?: number;
	/** Pixels of horizontal drag per fine step (Cmd/Ctrl held). */
	finePixelsPerStep?: number;
	/** Fine step when Cmd/Ctrl is held during drag or arrow nudging. */
	fineStep?: number;
	/** Format a numeric value into edit-input text (used for arrow-key nudging). */
	formatValue: (value: number) => string;
	/** Maximum clamped value. */
	max: number;
	/** Minimum clamped value. */
	min: number;
	/** Called if Escape cancels an active drag or arrow-nudged edit. */
	onScrubCancel?: (originalValue: number) => void;
	/** Live update while dragging. */
	onScrubChange: (value: number) => void;
	/** Final commit when drag finishes, arrow-nudges, or Cmd/Ctrl+click resets. */
	onScrubCommit?: (value: number) => void;
	/** Called once when a pointer drag crosses the movement threshold. */
	onScrubStart?: () => void;
	/** Parse draft input text into a numeric value (used for arrow-key nudging). */
	parseValue: (rawValue: string) => number | null;
	/** Pixels of horizontal drag per normal/coarse step. */
	pixelsPerStep?: number;
	/** Normal step size. */
	step: number;
	/** Current numeric value in domain units. */
	value: number;
};

export type InlineEditableValueProps = {
	ariaLabel: string;
	buttonClassName?: string;
	disabled?: boolean;
	displayValue: string;
	editValue?: string;
	inputClassName?: string;
	inputMode?: "decimal" | "numeric" | "text";
	onCommit: (rawValue: string) => void;
	scrub?: InlineScrubConfig;
	title?: string;
};

type ActiveDragState = {
	didDrag: boolean;
	lastClientX: number;
	lastEmittedValue: number;
	pointerId: number;
	startClientX: number;
	startValue: number;
	stepRemainder: number;
};

type ActiveWheelScrubState = {
	lastEmittedValue: number;
	settleTimer: ReturnType<typeof setTimeout> | null;
	stepRemainder: number;
};

/**
 * Adobe-style hot-text / scrubby inline value control:
 * - Click to switch into an auto-selected text input (Enter or blur commits, Escape cancels).
 * - Drag horizontally or two-finger swipe horizontally while hovered to scrub live
 *   (Shift = faster, Cmd/Ctrl = finer, Esc = cancel drag).
 * - Cmd/Ctrl+click resets to `scrub.defaultValue` when configured.
 * - Up/Down arrows while editing nudge the value live (Shift = faster, Cmd/Ctrl = finer).
 * - Option/Alt is intentionally left untouched so workspace panel dragging keeps working.
 */
export function InlineEditableValue({
	ariaLabel,
	buttonClassName,
	disabled = false,
	displayValue,
	editValue,
	inputClassName,
	inputMode = "text",
	onCommit,
	scrub,
	title,
}: InlineEditableValueProps) {
	const [editing, setEditing] = useState(false);
	const [scrubbing, setScrubbing] = useState(false);
	const [wheelScrubbing, setWheelScrubbing] = useState(false);
	const [draft, setDraft] = useState(editValue ?? displayValue);
	const buttonRef = useRef<HTMLButtonElement | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const settledRef = useRef(false);
	const dragRef = useRef<ActiveDragState | null>(null);
	const wheelRef = useRef<ActiveWheelScrubState | null>(null);
	const suppressNextClickRef = useRef(false);
	const editStartValueRef = useRef<number | null>(null);
	const didArrowNudgeRef = useRef(false);
	const scrubRef = useRef(scrub);
	scrubRef.current = scrub;
	const hasScrub = Boolean(scrub);

	useEffect(() => {
		if (!editing) return;
		const input = inputRef.current;
		if (!input) return;
		input.focus();
		input.select();
	}, [editing]);

	useEffect(() => {
		if (!scrubbing) return;
		const previousCursor = document.body.style.cursor;
		const previousUserSelect = document.body.style.userSelect;
		document.body.style.cursor = "ew-resize";
		document.body.style.userSelect = "none";

		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			const activeDrag = dragRef.current;
			if (!activeDrag || !activeDrag.didDrag) return;
			event.preventDefault();
			event.stopPropagation();

			dragRef.current = null;
			suppressNextClickRef.current = true;
			setScrubbing(false);
			try {
				buttonRef.current?.releasePointerCapture(activeDrag.pointerId);
			} catch {
				// Ignore if capture was already released.
			}

			const currentScrub = scrubRef.current;
			if (currentScrub) {
				if (currentScrub.onScrubCancel) {
					currentScrub.onScrubCancel(activeDrag.startValue);
				} else {
					(currentScrub.onScrubCommit ?? currentScrub.onScrubChange)(
						activeDrag.startValue,
					);
				}
			}
		};

		window.addEventListener("keydown", handleKeyDown, true);
		return () => {
			document.body.style.cursor = previousCursor;
			document.body.style.userSelect = previousUserSelect;
			window.removeEventListener("keydown", handleKeyDown, true);
		};
	}, [scrubbing]);

	function flushWheelScrub() {
		const activeWheel = wheelRef.current;
		if (!activeWheel) return;
		if (activeWheel.settleTimer !== null) {
			clearTimeout(activeWheel.settleTimer);
		}
		wheelRef.current = null;
		setWheelScrubbing(false);
		const currentScrub = scrubRef.current;
		if (currentScrub) {
			(currentScrub.onScrubCommit ?? currentScrub.onScrubChange)(
				activeWheel.lastEmittedValue,
			);
		}
	}

	useEffect(() => {
		if (disabled || editing || !hasScrub) return;
		const button = buttonRef.current;
		if (!button) return;

		const handleWheel = (event: WheelEvent) => {
			const currentScrub = scrubRef.current;
			if (!currentScrub || dragRef.current?.didDrag) return;
			// Leave pinch-to-zoom (ctrlKey + wheel) and Option/Alt panel gestures untouched.
			if (event.ctrlKey || event.altKey) return;

			const absX = Math.abs(event.deltaX);
			const absY = Math.abs(event.deltaY);
			// Only intercept horizontal swipes so normal vertical panel scrolling still works.
			if (absX === 0 || absX <= absY) return;

			event.preventDefault();
			event.stopPropagation();

			const deltaScale =
				event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
			// Negate deltaX so swiping two fingers right (negative deltaX under natural scroll)
			// increases the value, matching horizontal mouse dragging.
			const dx = -event.deltaX * deltaScale;

			let activeWheel = wheelRef.current;
			if (!activeWheel) {
				activeWheel = {
					lastEmittedValue: currentScrub.value,
					settleTimer: null,
					stepRemainder: 0,
				};
				wheelRef.current = activeWheel;
				setWheelScrubbing(true);
				currentScrub.onScrubStart?.();
			}

			const wheelModifiers = {
				ctrlKey: false,
				metaKey: event.metaKey,
				shiftKey: event.shiftKey,
			};
			const activeStep = resolveStep(currentScrub, wheelModifiers);
			const pixelsPerStep =
				resolvePixelsPerStep(currentScrub, wheelModifiers) *
				WHEEL_PIXELS_MULTIPLIER;

			const nextValue = stepScrubAccumulator(
				activeWheel,
				dx,
				activeStep,
				pixelsPerStep,
				currentScrub.min,
				currentScrub.max,
			);
			if (nextValue !== null) {
				currentScrub.onScrubChange(nextValue);
			}

			if (activeWheel.settleTimer !== null) {
				clearTimeout(activeWheel.settleTimer);
			}
			activeWheel.settleTimer = setTimeout(() => {
				const settled = wheelRef.current;
				if (!settled) return;
				wheelRef.current = null;
				setWheelScrubbing(false);
				const latestScrub = scrubRef.current;
				if (latestScrub) {
					(latestScrub.onScrubCommit ?? latestScrub.onScrubChange)(
						settled.lastEmittedValue,
					);
				}
			}, WHEEL_SETTLE_MS);
		};

		button.addEventListener("wheel", handleWheel, { passive: false });
		return () => {
			button.removeEventListener("wheel", handleWheel);
			const pending = wheelRef.current;
			if (pending?.settleTimer !== null && pending?.settleTimer !== undefined) {
				clearTimeout(pending.settleTimer);
			}
			wheelRef.current = null;
		};
	}, [disabled, editing, hasScrub]);

	function beginEdit() {
		if (disabled) return;
		settledRef.current = false;
		didArrowNudgeRef.current = false;
		editStartValueRef.current = scrub?.value ?? null;
		setDraft(editValue ?? displayValue);
		setEditing(true);
	}

	function commitEdit() {
		if (settledRef.current) return;
		settledRef.current = true;
		setEditing(false);
		onCommit(draft);
	}

	function cancelEdit() {
		if (settledRef.current) return;
		settledRef.current = true;
		setEditing(false);
		const currentScrub = scrubRef.current;
		if (
			didArrowNudgeRef.current &&
			currentScrub &&
			editStartValueRef.current !== null
		) {
			if (currentScrub.onScrubCancel) {
				currentScrub.onScrubCancel(editStartValueRef.current);
			} else {
				(currentScrub.onScrubCommit ?? currentScrub.onScrubChange)(
					editStartValueRef.current,
				);
			}
		}
	}

	function finishPointerDrag(commit: boolean) {
		const activeDrag = dragRef.current;
		if (!activeDrag) return;
		dragRef.current = null;

		try {
			buttonRef.current?.releasePointerCapture(activeDrag.pointerId);
		} catch {
			// Ignore if capture was already released.
		}

		if (!activeDrag.didDrag) {
			return;
		}

		suppressNextClickRef.current = true;
		setScrubbing(false);

		const currentScrub = scrubRef.current;
		if (!currentScrub) return;

		if (commit) {
			(currentScrub.onScrubCommit ?? currentScrub.onScrubChange)(
				activeDrag.lastEmittedValue,
			);
		} else if (currentScrub.onScrubCancel) {
			currentScrub.onScrubCancel(activeDrag.startValue);
		} else {
			(currentScrub.onScrubCommit ?? currentScrub.onScrubChange)(
				activeDrag.startValue,
			);
		}
	}

	const resolvedTitle =
		title ??
		(scrub
			? scrub.defaultValue !== undefined
				? "Drag or swipe horizontally to adjust · Click to edit · Shift faster · ⌘/Ctrl finer or click to reset"
				: "Drag or swipe horizontally to adjust · Click to edit · Shift faster · ⌘/Ctrl finer"
			: "Click to edit");

	if (disabled) {
		return (
			<span
				aria-label={ariaLabel}
				className={cn("tabular-nums", buttonClassName)}
			>
				{displayValue}
			</span>
		);
	}

	if (editing) {
		return (
			<input
				aria-label={ariaLabel}
				className={cn(
					"rounded-xs border border-workbench-selected bg-workbench-viewer px-1 py-0 text-inherit tabular-nums outline-none focus:ring-1 focus:ring-workbench-selected/40",
					inputClassName,
				)}
				inputMode={inputMode}
				onBlur={commitEdit}
				onChange={(event) => setDraft(event.currentTarget.value)}
				onClick={(event) => event.stopPropagation()}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (event.key === "Enter") {
						event.preventDefault();
						commitEdit();
					} else if (event.key === "Escape") {
						event.preventDefault();
						cancelEdit();
					} else if (
						scrub &&
						(event.key === "ArrowUp" || event.key === "ArrowDown")
					) {
						event.preventDefault();
						const parsed = scrub.parseValue(draft);
						const baseValue = parsed ?? scrub.value;
						const direction = event.key === "ArrowUp" ? 1 : -1;
						const stepSize = resolveStep(scrub, event);
						const nextValue = clamp(
							Math.round(baseValue + direction * stepSize),
							scrub.min,
							scrub.max,
						);
						if (!didArrowNudgeRef.current) {
							scrub.onScrubStart?.();
							didArrowNudgeRef.current = true;
						}
						setDraft(scrub.formatValue(nextValue));
						(scrub.onScrubCommit ?? scrub.onScrubChange)(nextValue);
					}
				}}
				onPointerDown={(event) => event.stopPropagation()}
				onPointerUp={(event) => event.stopPropagation()}
				ref={inputRef}
				type="text"
				value={draft}
			/>
		);
	}

	const isScrubbable = Boolean(scrub);
	const isActivelyScrubbing = scrubbing || wheelScrubbing;

	return (
		<button
			aria-label={ariaLabel}
			className={cn(
				"rounded-xs px-1 py-0 text-left tabular-nums transition-colors select-none hover:bg-workbench-hover focus-visible:ring-1 focus-visible:ring-workbench-focus focus-visible:outline-none",
				isScrubbable
					? "cursor-ew-resize text-workbench-selected underline decoration-workbench-selected/45 decoration-1 underline-offset-[3px] hover:decoration-workbench-selected"
					: "cursor-text",
				isActivelyScrubbing &&
					"bg-workbench-selected/15 decoration-workbench-selected",
				buttonClassName,
			)}
			data-scrubbable={isScrubbable ? "true" : undefined}
			data-scrubbing={isActivelyScrubbing ? "true" : undefined}
			onClick={(event) => {
				if (event.altKey) return;
				event.stopPropagation();
				flushWheelScrub();
				if (suppressNextClickRef.current) {
					suppressNextClickRef.current = false;
					return;
				}
				if (
					scrub &&
					scrub.defaultValue !== undefined &&
					(event.metaKey || event.ctrlKey)
				) {
					const resetValue = clamp(scrub.defaultValue, scrub.min, scrub.max);
					(scrub.onScrubCommit ?? scrub.onScrubChange)(resetValue);
					return;
				}
				beginEdit();
			}}
			onPointerCancel={(event) => {
				if (event.altKey) return;
				event.stopPropagation();
				finishPointerDrag(false);
			}}
			onPointerDown={(event) => {
				if (event.altKey) return;
				event.stopPropagation();
				if (!scrub || event.button !== 0) return;

				flushWheelScrub();
				suppressNextClickRef.current = false;
				dragRef.current = {
					didDrag: false,
					lastClientX: event.clientX,
					lastEmittedValue: scrub.value,
					pointerId: event.pointerId,
					startClientX: event.clientX,
					startValue: scrub.value,
					stepRemainder: 0,
				};
				try {
					event.currentTarget.setPointerCapture(event.pointerId);
				} catch {
					// Synthetic events in tests may not support pointer capture.
				}
			}}
			onPointerMove={(event) => {
				const activeDrag = dragRef.current;
				if (!activeDrag || !scrub || activeDrag.pointerId !== event.pointerId) {
					return;
				}
				event.stopPropagation();

				if (!activeDrag.didDrag) {
					const totalDx = event.clientX - activeDrag.startClientX;
					if (Math.abs(totalDx) < DRAG_THRESHOLD_PX) {
						return;
					}
					activeDrag.didDrag = true;
					activeDrag.lastClientX =
						activeDrag.startClientX + Math.sign(totalDx) * DRAG_THRESHOLD_PX;
					setScrubbing(true);
					scrub.onScrubStart?.();
				}

				const dx = event.clientX - activeDrag.lastClientX;
				activeDrag.lastClientX = event.clientX;
				if (dx === 0) return;

				const activeStep = resolveStep(scrub, event);
				const pixelsPerStep = resolvePixelsPerStep(scrub, event);
				const nextValue = stepScrubAccumulator(
					activeDrag,
					dx,
					activeStep,
					pixelsPerStep,
					scrub.min,
					scrub.max,
				);
				if (nextValue !== null) {
					scrub.onScrubChange(nextValue);
				}
			}}
			onPointerUp={(event) => {
				if (event.altKey) return;
				event.stopPropagation();
				finishPointerDrag(true);
			}}
			ref={buttonRef}
			title={resolvedTitle}
			type="button"
		>
			{displayValue}
		</button>
	);
}

function stepScrubAccumulator(
	state: { lastEmittedValue: number; stepRemainder: number },
	dx: number,
	activeStep: number,
	pixelsPerStep: number,
	min: number,
	max: number,
): number | null {
	state.stepRemainder += dx / pixelsPerStep;

	const wholeSteps = Math.trunc(
		state.stepRemainder + Math.sign(state.stepRemainder) * 1e-9,
	);
	if (wholeSteps === 0) return null;
	state.stepRemainder -= wholeSteps;
	if (Math.abs(state.stepRemainder) < 1e-9) {
		state.stepRemainder = 0;
	}

	const nextValue = clamp(
		Math.round(state.lastEmittedValue + wholeSteps * activeStep),
		min,
		max,
	);
	if (nextValue === min || nextValue === max) {
		state.stepRemainder = 0;
	}
	if (nextValue === state.lastEmittedValue) {
		return null;
	}
	state.lastEmittedValue = nextValue;
	return nextValue;
}

function resolveStep(
	scrub: InlineScrubConfig,
	modifiers: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
): number {
	if (modifiers.shiftKey) {
		return scrub.coarseStep ?? scrub.step * 10;
	}
	if (modifiers.metaKey || modifiers.ctrlKey) {
		return scrub.fineStep ?? scrub.step;
	}
	return scrub.step;
}

function resolvePixelsPerStep(
	scrub: InlineScrubConfig,
	modifiers: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
): number {
	const basePx = scrub.pixelsPerStep ?? DEFAULT_PIXELS_PER_STEP;
	if (modifiers.shiftKey) {
		return basePx;
	}
	if (modifiers.metaKey || modifiers.ctrlKey) {
		return scrub.finePixelsPerStep ?? DEFAULT_FINE_PIXELS_PER_STEP;
	}
	return basePx;
}
