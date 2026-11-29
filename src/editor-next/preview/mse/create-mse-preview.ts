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
// Retain past GOPs in the SourceBuffer for instant loop wraps and short rewinds
// until approaching the quota budget.
const EVICTION_HIGH_WATER_RATIO = 0.75;
const APPEND_BYTES = 8 * MIB;
const MIN_APPEND_BYTES = MIB;
const LOOKAHEAD_SECONDS = 3.5;
const MAX_LOOKAHEAD_SECONDS = 10;
const RESYNC_BUFFER_SECONDS = 0.25;

type Fragment = { start: number; bytes: number };
type MediaIndex = {
	audioMime: string | null;
	videoMime: string;
	fragments: Fragment[];
	duration: number;
};
type FragmentPart = {
	buffer: ArrayBuffer;
	initBytes: number;
	mediaEnd: number;
	startTime: number;
};
type FragmentParts = { video: FragmentPart; audio: FragmentPart | null };
type WorkerResult = MediaIndex | FragmentParts;
type WorkerResponse = { result: WorkerResult } | { error: string };

export function createMsePreview({
	file,
	includeAudio = true,
}: {
	file: Blob;
	includeAudio?: boolean;
}) {
	const mediaSource = new MediaSource();
	const worker = new MseFragmentWorker();
	const controller = new AbortController();
	const { signal } = controller;
	const url = URL.createObjectURL(mediaSource);
	let pendingRequest: {
		resolve: (result: WorkerResult) => void;
		reject: (error: Error) => void;
	} | null = null;
	let workerError: Error | null = null;
	const fragmentWaiters = new Set<() => void>();
	function notifyFragmentWaiters() {
		if (fragmentWaiters.size === 0) return;
		for (const wake of fragmentWaiters) {
			fragmentWaiters.delete(wake);
			wake();
		}
	}
	worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
		const pending = pendingRequest;
		pendingRequest = null;
		if ("error" in data) pending?.reject(new Error(data.error));
		else pending?.resolve(data.result);
	};
	worker.onerror = (event) => {
		const error = new Error(event.message || "MSE fragment worker failed.");
		workerError = error;
		const pending = pendingRequest;
		pendingRequest = null;
		pending?.reject(error);
		notifyFragmentWaiters();
	};

	function request(
		message: { type: "open" } | { type: "fragment"; index: number },
	) {
		signal.throwIfAborted();
		if (workerError) return Promise.reject(workerError);
		return new Promise<WorkerResult>((resolve, reject) => {
			pendingRequest = { resolve, reject };
			worker.postMessage(
				message.type === "open" ? { ...message, file, includeAudio } : message,
			);
		});
	}

	function close() {
		if (signal.aborted) return;
		controller.abort();
		pendingRequest?.reject(new Error("Preview closed."));
		pendingRequest = null;
		notifyFragmentWaiters();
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
			await new Promise<void>((resolve) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const done = () => {
					if (timer !== undefined) {
						clearTimeout(timer);
						timer = undefined;
					}
					fragmentWaiters.delete(done);
					resolve();
				};
				fragmentWaiters.add(done);
				// Backup wake in case ownsPlayback() flips externally without an MSE event.
				timer = setTimeout(done, 50);
			});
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
		const { audioMime, videoMime, fragments, duration } = index;
		const videoBuffer = mediaSource.addSourceBuffer(videoMime);
		const audioBuffer =
			includeAudio && audioMime ? mediaSource.addSourceBuffer(audioMime) : null;
		const buffers = audioBuffer ? [videoBuffer, audioBuffer] : [videoBuffer];
		mediaSource.duration = duration;
		const appended = new Map<number, AppendedFragment>();
		let appendedVideoBytes = 0;
		let videoBudget = VIDEO_BUFFER_BYTES;
		let desiredSeek: number | null = null;
		let nextIndex = 0;
		let firstFragmentAfterSeek: number | null = null;
		let loadedEnd = 0;
		let ready = false;

		let wakeWaiter: (() => void) | null = null;
		function wakeLoop() {
			const resolve = wakeWaiter;
			wakeWaiter = null;
			resolve?.();
		}

		function waitForWake(allowIdleSleep: boolean) {
			if (signal.aborted || desiredSeek !== null) return Promise.resolve();
			return new Promise<void>((resolve) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const done = () => {
					if (timer !== undefined) {
						clearTimeout(timer);
						timer = undefined;
					}
					if (wakeWaiter === done) wakeWaiter = null;
					resolve();
				};
				wakeWaiter = done;
				if (!allowIdleSleep) {
					timer = setTimeout(done, 25);
				}
			});
		}

		const fragmentEnd = (position: number) =>
			fragments[position + 1]?.start ?? duration;
		isFragmentReady = (time) => {
			if (time >= duration) return true;
			const position = findFragment(fragments, time);
			return (
				desiredSeek === null && position < nextIndex && appended.has(position)
			);
		};

		signal.addEventListener("abort", wakeLoop, { once: true });
		video.addEventListener("play", wakeLoop, { signal });
		video.addEventListener("timeupdate", wakeLoop, { signal });
		video.addEventListener("ratechange", wakeLoop, { signal });
		video.addEventListener("error", wakeLoop, { signal });
		video.addEventListener(
			"seeking",
			() => {
				const position = video.currentTime;
				if (
					desiredSeek === null &&
					(isTimeInBufferedRanges(video.buffered, position) ||
						position >= duration)
				) {
					wakeLoop();
					return;
				}
				desiredSeek = position;
				wakeLoop();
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
			appendedVideoBytes = 0;
			appended.clear();
			nextIndex = findFragment(fragments, time);
			firstFragmentAfterSeek = nextIndex;
			loadedEnd = fragments[nextIndex].start;
		}

		async function evict() {
			if (appended.size === 0) return false;
			// A paused seek at the boundary must be able to buffer the next
			// fragment without consuming the guard interval through playback.
			const guardSeconds =
				video.paused || video.readyState < video.HAVE_FUTURE_DATA ? 0 : 0.045;
			const first = appended.values().next().value;
			if (
				!first ||
				first.position >= nextIndex ||
				first.endTime + guardSeconds > video.currentTime
			) {
				return false;
			}
			const plan = planMseVideoEviction({
				appended: appended.values(),
				nextIndex,
				currentTime: video.currentTime,
				guardSeconds,
			});
			if (!plan) return false;
			for (const position of plan.evictedPositions) appended.delete(position);
			await trim(videoBuffer, plan.removeEnd);
			if (audioBuffer && plan.removeEnd > 1)
				await trim(audioBuffer, plan.removeEnd - 1);
			appendedVideoBytes = Math.max(0, appendedVideoBytes - plan.bytesRemoved);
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
				if (isVideo && appendedVideoBytes + size > videoBudget) {
					await evict();
					const freeBytes = videoBudget - appendedVideoBytes;
					if (freeBytes < Math.min(size, MIN_APPEND_BYTES)) {
						await waitForWake(video.paused);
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
					const bytesBefore = appendedVideoBytes;
					const freed = await evict();
					if (isVideo) {
						if (freed) {
							videoBudget = Math.max(
								MIN_APPEND_BYTES,
								Math.min(videoBudget, bytesBefore),
							);
							continue;
						}
						if (size > MIN_APPEND_BYTES) {
							maxSliceBytes = Math.max(MIN_APPEND_BYTES, Math.floor(size / 2));
							continue;
						}
						if (appendedVideoBytes > 0 && !video.paused) {
							await waitForWake(false);
							continue;
						}
						throw error;
					}
					if (freed) continue;
					if (!video.paused) {
						await waitForWake(false);
						continue;
					}
					throw error;
				}
				if (buffer === videoBuffer) {
					appendedVideoBytes += size;
					const existing = appended.get(nextIndex);
					appended.set(nextIndex, {
						position: nextIndex,
						bytes: (existing?.bytes ?? 0) + size,
						startTime: existing
							? Math.min(existing.startTime, part.startTime)
							: part.startTime,
						endTime: fragmentEnd(nextIndex),
					});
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
			if (appendedVideoBytes >= videoBudget * EVICTION_HIGH_WATER_RATIO) {
				await evict();
			}
			const lookaheadSeconds = Math.min(
				MAX_LOOKAHEAD_SECONDS,
				LOOKAHEAD_SECONDS *
					Math.max(
						1,
						Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
					),
			);
			if (nextIndex === fragments.length) {
				if (mediaSource.readyState === "open") mediaSource.endOfStream();
				await waitForWake(video.paused);
				continue;
			}
			if (loadedEnd > video.currentTime + lookaheadSeconds) {
				await waitForWake(video.paused);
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
				fragmentEnd(nextIndex) <= video.currentTime + lookaheadSeconds
			) {
				prepared = prepareFragment(following);
			}
			if (desiredSeek !== null) continue;
			if (audioBuffer && parts.audio) await append(audioBuffer, parts.audio);
			await append(videoBuffer, parts.video);
			if (desiredSeek !== null) continue;
			loadedEnd = fragmentEnd(nextIndex++);
			firstFragmentAfterSeek = null;
			notifyFragmentWaiters();
			if (!ready) {
				ready = true;
				onReady?.();
			}
		}
	}

	return { url, play, close, waitForFragment, canResyncTo };
}

function findFragment(fragments: Fragment[], seconds: number) {
	let low = 0;
	let high = fragments.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >>> 1;
		if (fragments[mid].start <= seconds) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	return low;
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
