import { ALL_FORMATS, BlobSource, Input } from "mediabunny";
import {
	type MediaSourceFailureBoundary,
	createMediaSourceFailureBoundary,
} from "../scopes/media-source-failure-boundary";

type CachedInputEntry<Prepared> = {
	activeJobs: number;
	disposed: boolean;
	idleTimer: ReturnType<typeof setTimeout> | null;
	input: Input;
	pendingDispose: boolean;
	prepared: Promise<Prepared>;
	sourceFailure: MediaSourceFailureBoundary;
};

const DEFAULT_MAX_CACHED_INPUTS = 4;
const DEFAULT_IDLE_DISPOSE_MS = 15_000;

export type WorkerInputCache<Prepared> = {
	disposeAll: () => void;
	release: (sourceId: number) => void;
	withInput: <T>(options: {
		run: (context: {
			input: Input;
			prepared: Prepared;
			sourceFailure: MediaSourceFailureBoundary;
		}) => Promise<T>;
		signal?: AbortSignal;
		source: Blob;
		sourceId?: number;
	}) => Promise<T>;
};

export function createWorkerInputCache<Prepared>({
	idleDisposeMs = DEFAULT_IDLE_DISPOSE_MS,
	maxEntries = DEFAULT_MAX_CACHED_INPUTS,
	prepare,
}: {
	idleDisposeMs?: number;
	maxEntries?: number;
	prepare: (input: Input) => Promise<Prepared>;
}): WorkerInputCache<Prepared> {
	const safeMaxEntries = Math.max(1, Math.floor(maxEntries));
	const entries = new Map<number, CachedInputEntry<Prepared>>();

	function clearIdleTimer(entry: CachedInputEntry<Prepared>) {
		if (entry.idleTimer !== null) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
	}

	function disposeEntryNow(entry: CachedInputEntry<Prepared>) {
		clearIdleTimer(entry);
		if (entry.disposed) return;
		entry.disposed = true;
		entry.input.dispose();
	}

	function evictEntry(sourceId: number, entry: CachedInputEntry<Prepared>) {
		if (entries.get(sourceId) === entry) {
			entries.delete(sourceId);
		}
		clearIdleTimer(entry);
		entry.pendingDispose = true;
		if (entry.activeJobs === 0) {
			disposeEntryNow(entry);
		}
	}

	function evictOverflowEntries() {
		if (entries.size <= safeMaxEntries) return;
		for (const [sourceId, entry] of Array.from(entries)) {
			if (entries.size <= safeMaxEntries) break;
			if (entry.activeJobs === 0) {
				evictEntry(sourceId, entry);
			}
		}
	}

	function scheduleIdleDispose(
		sourceId: number,
		entry: CachedInputEntry<Prepared>,
	) {
		clearIdleTimer(entry);
		if (
			entry.activeJobs > 0 ||
			entry.pendingDispose ||
			entries.get(sourceId) !== entry ||
			!Number.isFinite(idleDisposeMs) ||
			idleDisposeMs <= 0
		) {
			return;
		}
		entry.idleTimer = setTimeout(() => {
			entry.idleTimer = null;
			if (entry.activeJobs === 0 && entries.get(sourceId) === entry) {
				evictEntry(sourceId, entry);
			}
		}, idleDisposeMs);
	}

	function createEntry(
		sourceId: number,
		source: Blob,
	): CachedInputEntry<Prepared> {
		const sourceFailure = createMediaSourceFailureBoundary();
		let entry: CachedInputEntry<Prepared> | null = null;
		const input = new Input({
			formats: ALL_FORMATS,
			source: new BlobSource(source, {
				handleUnhandledError: (error) => {
					if (entry) {
						evictEntry(sourceId, entry);
					}
					sourceFailure.handleUnhandledError(error);
				},
			}),
		});
		const prepared = sourceFailure.run(prepare(input));
		// Prevent unhandled rejection noise when an evicting source fails before a caller awaits.
		prepared.catch(() => undefined);

		entry = {
			activeJobs: 0,
			disposed: false,
			idleTimer: null,
			input,
			pendingDispose: false,
			prepared,
			sourceFailure,
		};
		return entry;
	}

	function acquireEntry(
		sourceId: number,
		source: Blob,
	): CachedInputEntry<Prepared> {
		const existing = entries.get(sourceId);
		if (existing && !existing.pendingDispose && !existing.disposed) {
			// Refresh LRU position.
			entries.delete(sourceId);
			entries.set(sourceId, existing);
			clearIdleTimer(existing);
			return existing;
		}

		const created = createEntry(sourceId, source);
		entries.set(sourceId, created);
		evictOverflowEntries();
		return created;
	}

	return {
		disposeAll() {
			for (const [sourceId, entry] of Array.from(entries)) {
				evictEntry(sourceId, entry);
			}
		},

		release(sourceId) {
			const entry = entries.get(sourceId);
			if (!entry) return;
			evictEntry(sourceId, entry);
		},

		async withInput({ run, signal, source, sourceId }) {
			if (sourceId === undefined) {
				const sourceFailure = createMediaSourceFailureBoundary();
				const input = new Input({
					formats: ALL_FORMATS,
					source: new BlobSource(source, {
						handleUnhandledError: sourceFailure.handleUnhandledError,
					}),
				});
				let disposed = false;
				const disposeInput = () => {
					if (disposed) return;
					disposed = true;
					input.dispose();
				};
				signal?.addEventListener("abort", disposeInput, { once: true });
				try {
					const prepared = await sourceFailure.run(prepare(input));
					return await sourceFailure.run(
						run({ input, prepared, sourceFailure }),
					);
				} finally {
					signal?.removeEventListener("abort", disposeInput);
					disposeInput();
				}
			}

			const entry = acquireEntry(sourceId, source);
			entry.activeJobs += 1;
			try {
				const prepared = await entry.prepared;
				return await entry.sourceFailure.run(
					run({
						input: entry.input,
						prepared,
						sourceFailure: entry.sourceFailure,
					}),
				);
			} catch (error) {
				// If preparation failed (e.g. corrupt/transient source failure), do not keep a poisoned entry cached.
				let prepareRejected = false;
				await entry.prepared.catch(() => {
					prepareRejected = true;
				});
				if (prepareRejected) {
					evictEntry(sourceId, entry);
				}
				throw error;
			} finally {
				entry.activeJobs -= 1;
				if (entry.activeJobs === 0) {
					if (entry.pendingDispose) {
						disposeEntryNow(entry);
					} else {
						scheduleIdleDispose(sourceId, entry);
					}
				}
			}
		},
	};
}
