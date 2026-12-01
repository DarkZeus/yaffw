import {
	ALL_FORMATS,
	AudioBufferSource,
	type AudioCodec,
	BlobSource,
	BufferTarget,
	Conversion,
	ConversionCanceledError,
	type ConversionVideoOptions,
	type DiscardedTrack,
	Input,
	Output,
	type VideoCodec,
} from "mediabunny";
import {
	type ResolvedOutputPlan,
	isAudioOnlyOutputPlan,
} from "@/editor-core/model";
import {
	canStreamCopySingleAudioTrack,
	openBrowserAudioMixStream,
} from "../../audio/engine/browser-audio-mix";
import {
	type DisposableMediaCleanup,
	type DisposableMediaWorkScope,
	createDisposableMediaCleanup,
	withDisposableMediaWorkScope,
} from "../../media-work/scopes/disposable-media-work-scope";
import { ensureAudioCodecRegistered } from "../adapters/mediabunny-audio-encoders";
import {
	toMediabunnyAudioQuality,
	toMediabunnyQuality,
} from "../adapters/mediabunny-output-quality";
import { createMediabunnyOutputFormat } from "../adapters/mediabunny-output-support";
import type {
	DefaultExportRunner,
	DefaultExportRunnerRequest,
	DefaultExportRunnerResult,
} from "../types/default-export-runner.types";

export class DefaultExportCancelledError extends Error {
	constructor() {
		super("Default export was cancelled.");
		this.name = "DefaultExportCancelledError";
	}
}

export const browserDefaultExportRunner: DefaultExportRunner = {
	run: runBrowserDefaultExport,
};

export function isDefaultExportCancelledError(error: unknown): boolean {
	return (
		error instanceof DefaultExportCancelledError ||
		error instanceof ConversionCanceledError ||
		(error instanceof Error &&
			(error.name === "AbortError" || error.name === "ConversionCanceledError"))
	);
}

async function runBrowserDefaultExport({
	audioMix,
	onProgress,
	resolvedOutput,
	selection,
	signal,
	source,
}: DefaultExportRunnerRequest): Promise<DefaultExportRunnerResult> {
	throwIfAborted(signal);
	onProgress({ phase: "preparing" });

	return withDisposableMediaWorkScope(async (scope) => {
		const audioOnlyOutput = isAudioOnlyOutputPlan(resolvedOutput);
		if (resolvedOutput.audioCodec) {
			await ensureAudioCodecRegistered(resolvedOutput.audioCodec);
			throwIfAborted(signal);
		}

		const input = scope.registerDisposable(
			new Input({
				formats: ALL_FORMATS,
				source: new BlobSource(source, {
					handleUnhandledError: scope.handleUnhandledSourceError,
				}),
			}),
		);

		const copyableAudioTrack = await canStreamCopySingleAudioTrack({
			audioMix,
			input,
			resolvedOutput,
			selection,
			signal,
		});
		throwIfAborted(signal);

		if (copyableAudioTrack) {
			return runDirectConversionExport({
				audioOnlyOutput,
				copyAudioTrackId: String(copyableAudioTrack.id),
				input,
				onProgress,
				resolvedOutput,
				scope,
				selection,
				signal,
			});
		}

		if (resolvedOutput.audioCodec) {
			onProgress({ phase: "preparing", message: "Preparing audio mix." });
			const audioCodec = resolvedOutput.audioCodec as AudioCodec;
			const audioQuality = toMediabunnyAudioQuality({
				codec: audioCodec,
				quality: resolvedOutput.audioQuality,
			});
			const audioStream = await openBrowserAudioMixStream({
				audioCodec,
				audioMix,
				audioQuality,
				input,
				selection,
				signal,
			});
			throwIfAborted(signal);

			if (audioStream) {
				scope.registerCleanup(() => audioStream.dispose());
				if (audioOnlyOutput) {
					return runAudioOnlyMixedExport({
						audioCodec,
						audioQuality,
						audioStream,
						input,
						onProgress,
						resolvedOutput,
						scope,
						selection,
						signal,
					});
				}
				return runPacedMixedExport({
					audioCodec,
					audioQuality,
					audioStream,
					input,
					onProgress,
					resolvedOutput,
					scope,
					selection,
					signal,
				});
			}

			if (audioOnlyOutput) {
				throw new Error(
					"Audio-only export requires at least one included audio track.",
				);
			}
		} else if (audioOnlyOutput) {
			throw new Error("Audio-only export requires a resolved audio codec.");
		}

		return runDirectConversionExport({
			audioOnlyOutput: false,
			copyAudioTrackId: null,
			input,
			onProgress,
			resolvedOutput,
			scope,
			selection,
			signal,
		});
	});
}

async function runDirectConversionExport({
	audioOnlyOutput,
	copyAudioTrackId,
	input,
	onProgress,
	resolvedOutput,
	scope,
	selection,
	signal,
}: {
	audioOnlyOutput: boolean;
	copyAudioTrackId: string | null;
	input: Input;
	onProgress: DefaultExportRunnerRequest["onProgress"];
	resolvedOutput: ResolvedOutputPlan;
	scope: DisposableMediaWorkScope;
	selection: DefaultExportRunnerRequest["selection"];
	signal: AbortSignal;
}): Promise<DefaultExportRunnerResult> {
	const target = new BufferTarget();
	const output = new Output({
		format: createMediabunnyOutputFormat(resolvedOutput.container.id),
		target,
	});
	const outputCleanup = registerCancellableUntilSettled(scope, output);
	const videoOptions = audioOnlyOutput
		? undefined
		: createVideoConversionOptions(resolvedOutput);
	const conversion = await Conversion.init({
		audio: copyAudioTrackId
			? (track) =>
					String(track.id) === copyAudioTrackId
						? { codec: resolvedOutput.audioCodec as AudioCodec }
						: { discard: true }
			: { discard: true },
		copy: { shiftTolerance: 0 },
		input,
		output,
		showWarnings: false,
		trim: {
			end: selection.endUs / 1_000_000,
			start: selection.startUs / 1_000_000,
		},
		video:
			audioOnlyOutput || !videoOptions
				? { discard: true }
				: (_track, index) => (index === 1 ? videoOptions : { discard: true }),
	});
	const conversionCleanup = registerCancellableUntilSettled(scope, conversion);

	assertConversionValid(conversion, {
		requireAudio: copyAudioTrackId !== null,
		requireVideo: !audioOnlyOutput,
	});

	throwIfAborted(signal);
	conversion.onProgress = (completedRatio) => {
		const clamped = Math.max(0, Math.min(completedRatio, 1));
		onProgress({
			completedRatio: clamped,
			phase: clamped >= 1 ? "finalizing" : "encoding",
		});
	};

	await runCancellable(conversion.execute(), signal, () =>
		conversionCleanup.cancel(),
	);
	conversionCleanup.markSettled();
	outputCleanup.markSettled();

	return createRunnerResult(target, resolvedOutput);
}

async function runAudioOnlyMixedExport({
	audioCodec,
	audioQuality,
	audioStream,
	input,
	onProgress,
	resolvedOutput,
	scope,
	selection,
	signal,
}: {
	audioCodec: AudioCodec;
	audioQuality: ConstructorParameters<typeof AudioBufferSource>[0]["quality"];
	audioStream: NonNullable<
		Awaited<ReturnType<typeof openBrowserAudioMixStream>>
	>;
	input: Input;
	onProgress: DefaultExportRunnerRequest["onProgress"];
	resolvedOutput: ResolvedOutputPlan;
	scope: DisposableMediaWorkScope;
	selection: DefaultExportRunnerRequest["selection"];
	signal: AbortSignal;
}): Promise<DefaultExportRunnerResult> {
	const target = new BufferTarget();
	const output = new Output({
		format: createMediabunnyOutputFormat(resolvedOutput.container.id, {
			fastStart: true,
		}),
		target,
	});
	const outputCleanup = registerCancellableUntilSettled(scope, output);
	await copyMetadataTagsToComposableOutput(input, output);

	const audioSource = new AudioBufferSource({
		codec: audioCodec,
		...(audioQuality === undefined ? {} : { quality: audioQuality }),
	});
	const closeAudioSource = registerClosableCleanup(scope, audioSource);
	output.addAudioTrack(audioSource, { name: "Mixed audio" });

	throwIfAborted(signal);
	const selectionDurationSeconds = Math.max(
		1e-6,
		(selection.endUs - selection.startUs) / 1_000_000,
	);
	let lastReportedRatio = 0;

	await runCancellable(output.start(), signal, () => outputCleanup.cancel());

	let window = await audioStream.readNextWindow();
	while (window) {
		throwIfAborted(signal);
		const windowEndOutputSeconds = window.endOutputSeconds;
		await runCancellable(audioSource.add(window.audioBuffer), signal, () =>
			outputCleanup.cancel(),
		);
		lastReportedRatio = Math.max(
			lastReportedRatio,
			Math.min(0.99, windowEndOutputSeconds / selectionDurationSeconds),
		);
		onProgress({
			completedRatio: lastReportedRatio,
			phase: "encoding",
		});
		window = await audioStream.readNextWindow();
	}

	await closeAudioSource();

	onProgress({ completedRatio: 1, phase: "finalizing" });
	await runCancellable(output.finalize(), signal, () => outputCleanup.cancel());
	outputCleanup.markSettled();

	return createRunnerResult(target, resolvedOutput);
}

async function runPacedMixedExport({
	audioCodec,
	audioQuality,
	audioStream,
	input,
	onProgress,
	resolvedOutput,
	scope,
	selection,
	signal,
}: {
	audioCodec: AudioCodec;
	audioQuality: ConstructorParameters<typeof AudioBufferSource>[0]["quality"];
	audioStream: NonNullable<
		Awaited<ReturnType<typeof openBrowserAudioMixStream>>
	>;
	input: Input;
	onProgress: DefaultExportRunnerRequest["onProgress"];
	resolvedOutput: ResolvedOutputPlan;
	scope: DisposableMediaWorkScope;
	selection: DefaultExportRunnerRequest["selection"];
	signal: AbortSignal;
}): Promise<DefaultExportRunnerResult> {
	const target = new BufferTarget();
	const output = new Output({
		format: createMediabunnyOutputFormat(resolvedOutput.container.id, {
			fastStart: true,
		}),
		target,
	});
	const outputCleanup = registerCancellableUntilSettled(scope, output);
	const videoOptions = createVideoConversionOptions(resolvedOutput);
	const conversion = await Conversion.init({
		audio: { discard: true },
		composable: true,
		// Copied video must keep the Selection-relative timeline because the
		// mixed audio is a separate zero-based source outside this Conversion.
		copy: { shiftTolerance: 0 },
		input,
		output,
		showWarnings: false,
		trim: {
			end: selection.endUs / 1_000_000,
			start: selection.startUs / 1_000_000,
		},
		video: (_track, index) => (index === 1 ? videoOptions : { discard: true }),
	});
	const conversionCleanup = registerCancellableUntilSettled(scope, conversion);

	assertConversionValid(conversion, {
		requireAudio: false,
		requireVideo: true,
	});
	await copyMetadataTagsToComposableOutput(input, output);

	const audioSource = new AudioBufferSource({
		codec: audioCodec,
		...(audioQuality === undefined ? {} : { quality: audioQuality }),
	});
	const closeAudioSource = registerClosableCleanup(scope, audioSource);
	output.addAudioTrack(audioSource, { name: "Mixed audio" });

	throwIfAborted(signal);
	const selectionDurationSeconds = Math.max(
		1e-6,
		(selection.endUs - selection.startUs) / 1_000_000,
	);
	let progressCeiling = 1 / Math.max(1, audioStream.windowCount);
	let lastReportedRatio = 0;

	conversion.onProgress = (completedRatio) => {
		const clamped = Math.max(
			lastReportedRatio,
			Math.min(completedRatio, progressCeiling, 0.99),
		);
		lastReportedRatio = clamped;
		onProgress({
			completedRatio: clamped,
			phase: "encoding",
		});
	};

	const cancelUnsettledOutputWork = async () => {
		await Promise.allSettled([
			conversionCleanup.cancel(),
			outputCleanup.cancel(),
		]);
	};

	await runCancellable(output.start(), signal, cancelUnsettledOutputWork);

	let window = await audioStream.readNextWindow();
	while (window) {
		throwIfAborted(signal);
		const windowEndOutputSeconds = window.endOutputSeconds;
		progressCeiling = Math.min(
			0.99,
			windowEndOutputSeconds / selectionDurationSeconds,
		);
		const windowBuffer = window.audioBuffer;
		await runParallelCancellable(
			[
				conversion.execute({ until: windowEndOutputSeconds }),
				audioSource.add(windowBuffer),
			],
			signal,
			cancelUnsettledOutputWork,
		);
		lastReportedRatio = Math.max(lastReportedRatio, progressCeiling);
		onProgress({
			completedRatio: lastReportedRatio,
			phase: "encoding",
		});
		window = await audioStream.readNextWindow();
	}

	await closeAudioSource();
	await runCancellable(conversion.execute(), signal, cancelUnsettledOutputWork);
	conversionCleanup.markSettled();

	onProgress({ completedRatio: 1, phase: "finalizing" });
	await runCancellable(output.finalize(), signal, () => outputCleanup.cancel());
	outputCleanup.markSettled();

	return createRunnerResult(target, resolvedOutput);
}

function createVideoConversionOptions(
	resolvedOutput: ResolvedOutputPlan,
): ConversionVideoOptions {
	const mediabunnyVideoQuality = toMediabunnyQuality(
		resolvedOutput.videoQuality,
	);
	return {
		codec: resolvedOutput.videoCodec as VideoCodec,
		...(mediabunnyVideoQuality === undefined
			? {}
			: { quality: mediabunnyVideoQuality }),
		...(resolvedOutput.resolution?.kind === "target-dimensions"
			? {
					height: resolvedOutput.resolution.height,
					width: resolvedOutput.resolution.width,
					fit: "fill" as const,
				}
			: {}),
	};
}

function assertConversionValid(
	conversion: Conversion,
	{
		requireAudio,
		requireVideo = true,
	}: { requireAudio: boolean; requireVideo?: boolean },
) {
	const hasVideo = conversion.utilizedTracks.some(
		(track) => track.type === "video",
	);
	const hasAudio = conversion.utilizedTracks.some(
		(track) => track.type === "audio",
	);
	if (
		conversion.isValid !== false &&
		(!requireVideo || hasVideo) &&
		(!requireAudio || hasAudio)
	) {
		return;
	}

	const relevantDiscards = (conversion.discardedTracks ?? []).filter(
		(entry) => entry.reason !== "discarded_by_user",
	);
	if (relevantDiscards.length > 0) {
		throw new Error(formatDiscardedTracksError(relevantDiscards));
	}
	if (requireVideo && !hasVideo) {
		throw new Error(
			"Default export Conversion could not utilize a video track.",
		);
	}
	if (requireAudio && !hasAudio) {
		throw new Error(
			"Default export Conversion could not utilize the included audio track.",
		);
	}
	throw new Error(
		"Default export Conversion could not produce a valid output.",
	);
}

function formatDiscardedTracksError(discarded: DiscardedTrack[]): string {
	const details = discarded.map((entry) => {
		const requestedCodec = entry.trackOptions?.codec;
		switch (entry.reason) {
			case "no_encodable_target_codec":
				return requestedCodec
					? `this browser cannot encode ${entry.track.type} as '${requestedCodec}'`
					: `this browser cannot encode a compatible ${entry.track.type} codec`;
			case "undecodable_source_codec":
				return `the source ${entry.track.type} track cannot be decoded in this browser`;
			case "unknown_source_codec":
				return `the source ${entry.track.type} track uses an unrecognized codec`;
			default:
				return `${entry.track.type} track was discarded (${entry.reason})`;
		}
	});
	return `Export could not start: ${details.join("; ")}.`;
}

async function copyMetadataTagsToComposableOutput(
	input: Input,
	output: Output,
) {
	if (
		typeof input.getMetadataTags !== "function" ||
		typeof output.setMetadataTags !== "function"
	) {
		return;
	}
	try {
		const [rawInputTags, inputFormat] = await Promise.all([
			input.getMetadataTags(),
			typeof input.getFormat === "function" ? input.getFormat() : null,
		]);
		if (!rawInputTags) {
			return;
		}
		const outputTags = { ...rawInputTags };
		delete outputTags.creationTime;
		if (
			inputFormat &&
			inputFormat.mimeType !== output.format.mimeType &&
			outputTags.raw
		) {
			delete outputTags.raw;
		}
		if (Object.keys(outputTags).length > 0) {
			output.setMetadataTags(outputTags);
		}
	} catch {
		// Preserving optional container metadata tags should not block export.
	}
}

function createRunnerResult(
	target: BufferTarget,
	resolvedOutput: ResolvedOutputPlan,
): DefaultExportRunnerResult {
	if (!target.buffer) {
		throw new Error("Default export failed before producing generated media.");
	}

	return {
		blob: new Blob([target.buffer], {
			type: resolvedOutput.container.mimeType,
		}),
	};
}

function throwIfAborted(signal: AbortSignal) {
	if (signal.aborted) {
		throw new DefaultExportCancelledError();
	}
}

async function runParallelCancellable(
	promises: readonly Promise<unknown>[],
	signal: AbortSignal,
	cancel: DisposableMediaCleanup,
): Promise<void> {
	try {
		await runCancellable(Promise.all(promises), signal, cancel);
	} catch (error) {
		if (!isDefaultExportCancelledError(error)) {
			await Promise.resolve()
				.then(cancel)
				.catch(() => {});
			await Promise.race([
				Promise.allSettled(promises),
				new Promise((done) => globalThis.setTimeout(done, 50)),
			]);
		}
		throw error;
	}
}

function runCancellable<T>(
	work: Promise<T>,
	signal: AbortSignal,
	cancel: DisposableMediaCleanup,
): Promise<T> {
	if (signal.aborted) {
		return Promise.resolve()
			.then(cancel)
			.catch(() => {})
			.then(() => work.catch(() => {}))
			.then(() => {
				throw new DefaultExportCancelledError();
			});
	}

	return new Promise<T>((resolve, reject) => {
		let settled = false;

		function handleAbort() {
			if (settled) {
				return;
			}

			settled = true;
			const rejectCancelled = () => reject(new DefaultExportCancelledError());
			void Promise.resolve()
				.then(cancel)
				.catch(() => {})
				.then(() =>
					// Give cancelled work a brief chance to settle cleanly, without hanging
					// forever if an underlying promise never resolves after cancel().
					Promise.race([
						work.catch(() => {}),
						new Promise((done) => globalThis.setTimeout(done, 50)),
					]),
				)
				.then(rejectCancelled, rejectCancelled);
		}

		signal.addEventListener("abort", handleAbort, { once: true });
		work.then(
			(value) => {
				if (settled) {
					return;
				}

				settled = true;
				signal.removeEventListener("abort", handleAbort);
				resolve(value);
			},
			(error) => {
				if (settled) {
					return;
				}

				settled = true;
				signal.removeEventListener("abort", handleAbort);
				reject(error);
			},
		);
	});
}

function registerClosableCleanup<T extends { close: () => void }>(
	scope: DisposableMediaWorkScope,
	resource: T,
) {
	const close = createDisposableMediaCleanup(async () => {
		resource.close();
	});

	scope.registerCleanup(close);

	return close;
}

function registerCancellableUntilSettled<
	T extends { cancel: () => Promise<unknown> },
>(scope: DisposableMediaWorkScope, resource: T) {
	let settled = false;
	const cancel = createDisposableMediaCleanup(async () => {
		await resource.cancel();
	});

	scope.registerCleanup(async () => {
		if (!settled) {
			await cancel();
		}
	});

	return {
		cancel,
		markSettled() {
			settled = true;
		},
	};
}
