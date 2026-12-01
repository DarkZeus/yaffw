export const MICROSECONDS_PER_SECOND = 1_000_000;

export const AUDIO_WORKSPACE_FILE_ACCEPT =
	"audio/*,video/*,.wav,.mp3,.m4a,.aac,.flac,.ogg,.opus,.mp4,.mov,.mkv,.webm";

/** Formats integer microseconds as HH:MM:SS.mmm (or MM:SS.mmm when < 1 hour if compact). */
export function formatTimecode(us: number, includeHours = true): string {
	const totalMs = Math.max(0, Math.round(us / 1_000));
	const hours = Math.floor(totalMs / 3_600_000);
	const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
	const seconds = Math.floor((totalMs % 60_000) / 1_000);
	const millis = totalMs % 1_000;
	const mm = String(minutes).padStart(2, "0");
	const ss = String(seconds).padStart(2, "0");
	const mmm = String(millis).padStart(3, "0");
	if (includeHours || hours > 0) {
		return `${String(hours).padStart(2, "0")}:${mm}:${ss}.${mmm}`;
	}
	return `${mm}:${ss}.${mmm}`;
}

export function formatShortTime(us: number): string {
	const totalSec = Math.max(0, us) / MICROSECONDS_PER_SECOND;
	const minutes = Math.floor(totalSec / 60);
	const seconds = totalSec - minutes * 60;
	return `${minutes}:${seconds.toFixed(1).padStart(4, "0")}`;
}

export function formatDurationCompact(us: number): string {
	const clamped = Math.max(0, Math.round(us));
	if (clamped === 0) return "0 ms";
	if (clamped < 1_000_000) {
		return `${Math.round(clamped / 1_000)} ms`;
	}
	return `${(clamped / MICROSECONDS_PER_SECOND).toFixed(2)} s`;
}

export function formatDb(value: number, digits = 1): string {
	if (!Number.isFinite(value) || value <= -96) return "−∞";
	const rounded = Math.abs(value) < 0.05 ? 0 : value;
	const sign = rounded > 0 ? "+" : rounded < 0 ? "−" : "";
	return `${sign}${Math.abs(rounded).toFixed(digits)}`;
}

export function formatPan(pan: number): string {
	const clamped = Math.max(-1, Math.min(1, pan));
	const percent = Math.round(clamped * 100);
	if (Math.abs(percent) < 1) return "C";
	return percent < 0 ? `L${Math.abs(percent)}` : `R${percent}`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatSampleRate(sampleRate: number): string {
	if (!Number.isFinite(sampleRate) || sampleRate <= 0) return "—";
	return `${(sampleRate / 1000).toFixed(sampleRate % 1000 === 0 ? 0 : 1)} kHz`;
}

export function formatChannels(channels: number): string {
	if (channels === 1) return "Mono";
	if (channels === 2) return "Stereo";
	if (channels === 6) return "5.1";
	if (channels === 8) return "7.1";
	return `${channels} ch`;
}

export function trackLabel(index: number): string {
	return `A${index + 1}`;
}

export function dbToLinear(db: number, floorDb = -60): number {
	if (!Number.isFinite(db) || db <= floorDb) return 0;
	return 10 ** (db / 20);
}

export function linearToDb(linear: number): number {
	if (!Number.isFinite(linear) || linear <= 0) return Number.NEGATIVE_INFINITY;
	return 20 * Math.log10(linear);
}

export function isTypingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	return (
		/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
		target.isContentEditable ||
		target.closest('[contenteditable="true"]') !== null
	);
}

/** Strips file extension to derive a clean default export stem. */
export function stripExtension(fileName: string): string {
	const trimmed = fileName.trim();
	const dot = trimmed.lastIndexOf(".");
	if (dot <= 0) return trimmed || "audio-mix";
	return trimmed.slice(0, dot);
}
