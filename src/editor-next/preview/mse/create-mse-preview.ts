import {
	type AppendedFragment,
	hasUnbufferedPlaybackHole,
	isTimeInBufferedRanges,
	planMseVideoEviction,
} from "./mse-buffer-policy";
import MseFragmentWorker from "./mse-fragment.worker.js?worker";

const MIB = 1024 * 1024;
// Keep the accounted video payload below Chromium's default SourceBuffer quota.
const VIDEO_BUFFER_BYTES = 148 * MIB;
const APPEND_BYTES = 8 * MIB;
const MIN_APPEND_BYTES = MIB;
const LOOKAHEAD_SECONDS = 3.5;
const RESYNC_BUFFER_SECONDS = 0.25;

type Fragment = { start: number; bytes: number };
type MediaIndex = {
	audioMime: string | null;
	videoMime: string;
	fragments: Fragment[];
	duration: number;
	videoDuration: number;
};
type FragmentPart = {
	buffer: ArrayBuffer;
	initBytes: number;
	mediaEnd: number;
	packetCount: number;
	startTime: number;
};
type FragmentParts = { video: FragmentPart; audio: FragmentPart | null };
type WorkerResult = MediaIndex | FragmentParts;
type WorkerResponse = { result: WorkerResult } | { error: string };

export type MsePreviewStats = {
	videoBudget: number;
	maxAppendedVideoBytes: number;
	maxFragmentBytes: number;
	appendedVideoBytes: number;
	evictions: number;
	fragmentsBuilt: number;
	verifiedVideoPackets: number;
	verifiedAudioPackets: number;
	coldSeeks: number;
	duration?: number;
	videoDuration?: number;
	fragmentCount?: number;
	maxInputVideoPayload?: number;
	error: string | null;
};

export function createMsePreview({
	file,
	includeAudio = true,
	verifyPackets = false,
}: {
	file: Blob;
	includeAudio?: boolean;
	verifyPackets?: boolean;
}) {
	const mediaSource = new MediaSource();
	const worker = new MseFragmentWorker();
	const controller = new AbortController();
	const { signal } = controller;
	const url = URL.createObjectURL(mediaSource);
	const stats: MsePreviewStats = {
		videoBudget: VIDEO_BUFFER_BYTES,
		maxAppendedVideoBytes: 0,
		maxFragmentBytes: 0,
		appendedVideoBytes: 0,
		evictions: 0,
		fragmentsBuilt: 0,
		verifiedVideoPackets: 0,
		verifiedAudioPackets: 0,
		coldSeeks: 0,
		error: null,
	};
	let pendingRequest: {
		resolve: (result: WorkerResult) => void;
		reject: (error: Error) => void;
	} | null = null;
	worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
		const pending = pendingRequest;
		pendingRequest = null;
		if ("error" in data) pending?.reject(new Error(data.error));
		else pending?.resolve(data.result);
	};
	worker.onerror = (event) => pendingRequest?.reject(new Error(event.message));

	function request(
		message: { type: "open" } | { type: "fragment"; index: number },
	) {
		signal.throwIfAborted();
		return new Promise<WorkerResult>((resolve, reject) => {
			pendingRequest = { resolve, reject };
			worker.postMessage(
				message.type === "open"
					? { ...message, file, includeAudio, verify: verifyPackets }
					: message,
			);
		});
	}

	function close() {
		if (signal.aborted) return;
		controller.abort();
		pendingRequest?.reject(new Error("Preview closed."));
		pendingRequest = null;
		worker.terminate();
		URL.revokeObjectURL(url);
	}

	let isFragmentReady: ((time: number) => boolean) | undefined;
	let player: HTMLVideoElement | undefined;

	function canResyncTo(time: number) {
		return (
			player !== undefined &&
			!player.seeking &&
			player.readyState >= player.HAVE_FUTURE_DATA &&
			isTimeInBufferedRanges(player.buffered, time, RESYNC_BUFFER_SECONDS)
		);
	}

	async function waitForFragment(time: number, ownsPlayback: () => boolean) {
		while (!signal.aborted && ownsPlayback() && !isFragmentReady?.(time)) {
			await waitForPlayback();
		}
	}

	async function play(video: HTMLVideoElement, onReady?: () => void) {
		player = video;
		const [index] = await Promise.all([
			request({ type: "open" }),
			mediaSource.readyState === "closed"
				? waitForMediaEvent(mediaSource, "sourceopen", signal)
				: Promise.resolve(),
		]);
		if (!("fragments" in index)) throw new Error("Expected a media index.");
		const { audioMime, videoMime, fragments, duration, videoDuration } = index;
		const videoBuffer = mediaSource.addSourceBuffer(videoMime);
		const audioBuffer =
			includeAudio && audioMime ? mediaSource.addSourceBuffer(audioMime) : null;
		const buffers = audioBuffer ? [videoBuffer, audioBuffer] : [videoBuffer];
		mediaSource.duration = duration;
		stats.duration = duration;
		stats.videoDuration = videoDuration;
		stats.fragmentCount = fragments.length;
		stats.maxInputVideoPayload = fragments.reduce(
			(max, fragment) => Math.max(max, fragment.bytes),
			0,
		);
		const appended = new Map<number, AppendedFragment>();
		let videoBudget = VIDEO_BUFFER_BYTES;
		let desiredSeek: number | null = null;
		let nextIndex = 0;
		let firstFragmentAfterSeek: number | null = null;
		let loadedEnd = 0;
		let ready = false;

		const fragmentEnd = (position: number) =>
			fragments[position + 1]?.start ?? duration;
		isFragmentReady = (time) => {
			if (time >= duration) return true;
			const position = findFragment(fragments, time);
			return (
				desiredSeek === null && position < nextIndex && appended.has(position)
			);
		};

		video.addEventListener(
			"seeking",
			() => {
				const position = video.currentTime;
				if (
					desiredSeek === null &&
					(isTimeInBufferedRanges(video.buffered, position) ||
						position >= duration)
				)
					return;
				desiredSeek = position;
				stats.coldSeeks++;
			},
			{ signal },
		);

		async function trim(buffer: SourceBuffer, end: number) {
			if (buffer.buffered.length === 0) return;
			await waitForMediaEvent(buffer, "updateend", signal, () =>
				buffer.remove(0, end),
			);
		}

		async function reset(time: number) {
			for (const buffer of buffers) {
				if (mediaSource.readyState === "open") buffer.abort();
				await trim(buffer, duration);
			}
			stats.appendedVideoBytes = 0;
			appended.clear();
			nextIndex = findFragment(fragments, time);
			firstFragmentAfterSeek = nextIndex;
			loadedEnd = fragments[nextIndex].start;
		}

		async function evict() {
			// A paused seek at the boundary must be able to buffer the next
			// fragment without consuming the guard interval through playback.
			const guardSeconds =
				video.paused || video.readyState < video.HAVE_FUTURE_DATA ? 0 : 0.045;
			const plan = planMseVideoEviction({
				appended: Array.from(appended.values()),
				nextIndex,
				currentTime: video.currentTime,
				guardSeconds,
			});
			if (!plan) return false;
			for (const position of plan.evictedPositions) appended.delete(position);
			await trim(videoBuffer, plan.removeEnd);
			if (audioBuffer && plan.removeEnd > 1)
				await trim(audioBuffer, plan.removeEnd - 1);
			stats.appendedVideoBytes = Math.max(
				0,
				stats.appendedVideoBytes - plan.bytesRemoved,
			);
			stats.evictions++;
			return true;
		}

		const initialized = new Set<SourceBuffer>();
		async function append(buffer: SourceBuffer, part: FragmentPart) {
			const bytes = new Uint8Array(part.buffer);
			if (!initialized.has(buffer)) {
				await waitForMediaEvent(buffer, "updateend", signal, () =>
					buffer.appendBuffer(bytes.subarray(0, part.initBytes)),
				);
				initialized.add(buffer);
			}
			let maxSliceBytes = APPEND_BYTES;
			for (let offset = part.initBytes; offset < part.mediaEnd;) {
				if (signal.aborted || desiredSeek !== null) return;
				const isVideo = buffer === videoBuffer;
				let size =
					nextIndex === firstFragmentAfterSeek && maxSliceBytes === APPEND_BYTES
						? part.mediaEnd - offset
						: Math.min(maxSliceBytes, part.mediaEnd - offset);
				if (isVideo && stats.appendedVideoBytes + size > videoBudget) {
					await evict();
					const freeBytes = videoBudget - stats.appendedVideoBytes;
					if (freeBytes < Math.min(size, MIN_APPEND_BYTES)) {
						await waitForPlayback();
						continue;
					}
					size = Math.min(size, freeBytes);
				}
				const end = offset + size;
				try {
					await waitForMediaEvent(buffer, "updateend", signal, () =>
						buffer.appendBuffer(bytes.subarray(offset, end)),
					);
				} catch (error) {
					if (!isQuotaExceededError(error)) throw error;
					const bytesBefore = stats.appendedVideoBytes;
					const freed = await evict();
					if (isVideo) {
						if (freed) {
							videoBudget = Math.max(
								MIN_APPEND_BYTES,
								Math.min(videoBudget, bytesBefore),
							);
							stats.videoBudget = videoBudget;
							continue;
						}
						if (size > MIN_APPEND_BYTES) {
							maxSliceBytes = Math.max(MIN_APPEND_BYTES, Math.floor(size / 2));
							continue;
						}
						if (stats.appendedVideoBytes > 0 && !video.paused) {
							await waitForPlayback();
							continue;
						}
						throw error;
					}
					if (freed) continue;
					if (!video.paused) {
						await waitForPlayback();
						continue;
					}
					throw error;
				}
				if (buffer === videoBuffer) {
					stats.appendedVideoBytes += size;
					const existing = appended.get(nextIndex);
					appended.set(nextIndex, {
						position: nextIndex,
						bytes: (existing?.bytes ?? 0) + size,
						startTime: existing
							? Math.min(existing.startTime, part.startTime)
							: part.startTime,
						endTime: fragmentEnd(nextIndex),
					});
					stats.maxAppendedVideoBytes = Math.max(
						stats.maxAppendedVideoBytes,
						stats.appendedVideoBytes,
					);
				}
				offset = end;
			}
		}

		// Keep one remux in flight while the previous fragment waits for room
		// in the SourceBuffer. Always finish that request before posting another.
		function prepareFragment(index: number) {
			return {
				index,
				result: request({ type: "fragment", index }).then(
					(result) => ({ result }),
					(error: unknown) => ({ error }),
				),
			};
		}
		let prepared: ReturnType<typeof prepareFragment> | undefined;

		while (!signal.aborted) {
			if (video.error) throw new Error(video.error.message);
			if (desiredSeek !== null) {
				const time = desiredSeek;
				desiredSeek = null;
				await reset(time);
				continue;
			}
			if (
				ready &&
				!video.seeking &&
				hasUnbufferedPlaybackHole({
					buffered: videoBuffer.buffered,
					currentFragmentIndex: findFragment(fragments, video.currentTime),
					currentTime: video.currentTime,
					duration,
					nextIndex,
				})
			) {
				await reset(video.currentTime);
				continue;
			}
			await evict();
			if (nextIndex === fragments.length) {
				if (mediaSource.readyState === "open") mediaSource.endOfStream();
				await waitForPlayback();
				continue;
			}
			if (loadedEnd > video.currentTime + LOOKAHEAD_SECONDS) {
				await waitForPlayback();
				continue;
			}

			prepared ??= prepareFragment(nextIndex);
			const index = prepared.index;
			const outcome = await prepared.result;
			prepared = undefined;
			if (signal.aborted) break;
			if (desiredSeek !== null || nextIndex !== index) continue;
			if ("error" in outcome) throw outcome.error;
			const parts = outcome.result;
			if (!("video" in parts)) throw new Error("Expected a media fragment.");
			const following = nextIndex + 1;
			if (
				following < fragments.length &&
				fragmentEnd(nextIndex) <= video.currentTime + LOOKAHEAD_SECONDS
			) {
				prepared = prepareFragment(following);
			}
			stats.fragmentsBuilt++;
			stats.maxFragmentBytes = Math.max(
				stats.maxFragmentBytes,
				parts.video.mediaEnd - parts.video.initBytes,
			);
			if (verifyPackets) {
				stats.verifiedVideoPackets += parts.video.packetCount;
				stats.verifiedAudioPackets += parts.audio?.packetCount ?? 0;
			}
			if (desiredSeek !== null) continue;
			if (audioBuffer && parts.audio) await append(audioBuffer, parts.audio);
			await append(videoBuffer, parts.video);
			if (desiredSeek !== null) continue;
			loadedEnd = fragmentEnd(nextIndex++);
			firstFragmentAfterSeek = null;
			if (!ready) {
				ready = true;
				onReady?.();
			}
		}
	}

	return { url, play, close, stats, waitForFragment, canResyncTo };
}

function findFragment(fragments: Fragment[], seconds: number) {
	let index = fragments.length - 1;
	while (index > 0 && fragments[index].start > seconds) index--;
	return index;
}

function isQuotaExceededError(error: unknown): boolean {
	return error instanceof DOMException && error.name === "QuotaExceededError";
}

function waitForMediaEvent(
	target: EventTarget,
	name: "sourceopen" | "updateend",
	signal: AbortSignal,
	operation?: () => void,
) {
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const listeners = new AbortController();
		const options = { once: true, signal: listeners.signal };
		function finish(error?: unknown) {
			listeners.abort();
			if (error) reject(error);
			else resolve();
		}
		target.addEventListener(name, () => finish(), options);
		target.addEventListener(
			"error",
			() => finish(new Error(`Error waiting for ${name}.`)),
			options,
		);
		signal.addEventListener(
			"abort",
			() => finish(new Error("Preview closed.")),
			options,
		);
		try {
			operation?.();
		} catch (error) {
			finish(error);
		}
	});
}

function waitForPlayback() {
	return new Promise<void>((resolve) => setTimeout(resolve, 25));
}
