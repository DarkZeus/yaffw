import { clamp } from "@/lib/clamp";
import type { FrameTiming, MediaTimeUs, Selection } from "./model";

export type SelectionCommandContext = {
	durationUs: MediaTimeUs;
	frameTiming: FrameTiming;
};

export function setSelectionStartFromPlayhead(
	selection: Selection,
	playheadUs: MediaTimeUs,
	context: SelectionCommandContext,
): Selection {
	const minimumDurationUs = minimumSelectionDurationUs(context);
	const startUs = clamp(
		Math.round(playheadUs),
		0,
		Math.max(0, context.durationUs - minimumDurationUs),
	);
	const endUs = clamp(
		Math.max(selection.endUs, startUs + minimumDurationUs),
		startUs + minimumDurationUs,
		context.durationUs,
	);

	return {
		endUs,
		startUs,
	};
}

export function setSelectionEndFromPlayhead(
	selection: Selection,
	playheadUs: MediaTimeUs,
	context: SelectionCommandContext,
): Selection {
	const minimumDurationUs = minimumSelectionDurationUs(context);
	const endUs = clamp(
		Math.round(playheadUs),
		minimumDurationUs,
		context.durationUs,
	);
	const startUs = clamp(
		Math.min(selection.startUs, endUs - minimumDurationUs),
		0,
		endUs - minimumDurationUs,
	);

	return {
		endUs,
		startUs,
	};
}

export function moveSelectionRangeByDelta(
	selection: Selection,
	deltaUs: MediaTimeUs,
	context: SelectionCommandContext,
): Selection {
	const minimumDurationUs = minimumSelectionDurationUs(context);
	const selectionDurationUs = clamp(
		selection.endUs - selection.startUs,
		minimumDurationUs,
		context.durationUs,
	);
	const startUs = clamp(
		Math.round(selection.startUs + deltaUs),
		0,
		context.durationUs - selectionDurationUs,
	);

	return {
		endUs: startUs + selectionDurationUs,
		startUs,
	};
}

export function replaceSelection(
	selection: Selection,
	context: SelectionCommandContext,
): Selection {
	const minimumDurationUs = minimumSelectionDurationUs(context);
	const startUs = clamp(
		Math.round(selection.startUs),
		0,
		Math.max(0, context.durationUs - minimumDurationUs),
	);
	const endUs = clamp(
		Math.round(selection.endUs),
		startUs + minimumDurationUs,
		context.durationUs,
	);

	return {
		endUs,
		startUs,
	};
}

export function resetSelection(context: SelectionCommandContext): Selection {
	return {
		endUs: context.durationUs,
		startUs: 0,
	};
}

export function selectionRangeForDuration(
	selection: Selection,
	targetDurationUs: MediaTimeUs,
	assetDurationUs: MediaTimeUs,
): Selection {
	const clampedDurationUs = clamp(
		Math.round(targetDurationUs),
		0,
		assetDurationUs,
	);
	if (selection.startUs + clampedDurationUs <= assetDurationUs) {
		return {
			startUs: selection.startUs,
			endUs: selection.startUs + clampedDurationUs,
		};
	}

	return {
		startUs: Math.max(0, assetDurationUs - clampedDurationUs),
		endUs: assetDurationUs,
	};
}

export function minimumSelectionDurationUs({
	durationUs,
	frameTiming,
}: SelectionCommandContext): MediaTimeUs {
	return Math.max(1, Math.min(frameTiming.frameDurationUs, durationUs));
}
