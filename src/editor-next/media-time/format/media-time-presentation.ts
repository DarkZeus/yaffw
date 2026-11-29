import type { MediaTimeUs } from "@/editor-core/model";

export function formatMediaTime(timeUs: MediaTimeUs): string {
	const totalMilliseconds = Math.floor(timeUs / 1_000);
	const milliseconds = totalMilliseconds % 1_000;
	const totalSeconds = Math.floor(totalMilliseconds / 1_000);
	const seconds = totalSeconds % 60;
	const totalMinutes = Math.floor(totalSeconds / 60);
	const minutes = totalMinutes % 60;
	const hours = Math.floor(totalMinutes / 60);

	return `${padTime(hours)}:${padTime(minutes)}:${padTime(seconds)}.${String(
		milliseconds,
	).padStart(3, "0")}`;
}

function padTime(value: number): string {
	return String(value).padStart(2, "0");
}

/**
 * Parses flexible human-entered media timecodes into microseconds.
 * Accepts:
 * - Plain seconds (e.g. "45", "12.5", "12.5s", "12,5")
 * - MM:SS or MM:SS.mmm (e.g. "1:23", "01:23.450")
 * - HH:MM:SS or HH:MM:SS.mmm (e.g. "00:01:23.450")
 * Returns null if the input is empty, negative, or malformed.
 */
export function parseMediaTimeInput(raw: string): MediaTimeUs | null {
	const normalized = raw.trim().replace(/,/g, ".").replace(/s$/i, "").trim();
	if (!normalized || normalized.startsWith("-")) {
		return null;
	}

	const parts = normalized.split(":");
	if (parts.length > 3) {
		return null;
	}

	let totalSeconds = 0;
	if (parts.length === 1) {
		const seconds = parseNonNegativeDecimal(parts[0]);
		if (seconds === null) return null;
		totalSeconds = seconds;
	} else if (parts.length === 2) {
		const minutes = parseNonNegativeInteger(parts[0]);
		const seconds = parseNonNegativeDecimal(parts[1]);
		if (minutes === null || seconds === null) return null;
		totalSeconds = minutes * 60 + seconds;
	} else {
		const hours = parseNonNegativeInteger(parts[0]);
		const minutes = parseNonNegativeInteger(parts[1]);
		const seconds = parseNonNegativeDecimal(parts[2]);
		if (hours === null || minutes === null || seconds === null) return null;
		totalSeconds = hours * 3600 + minutes * 60 + seconds;
	}

	if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
		return null;
	}
	return Math.round(totalSeconds * 1_000_000);
}

function parseNonNegativeInteger(value: string): number | null {
	if (!/^\d+$/.test(value)) {
		return null;
	}
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseNonNegativeDecimal(value: string): number | null {
	if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
		return null;
	}
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
