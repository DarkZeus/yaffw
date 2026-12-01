import { describe, expect, it } from "vitest";
import { planDefaultExportCapability } from "./export-capability";
import type {
	GeneratedMedia,
	MediaAssetDraft,
	OutputSettings,
	ReadyMediaAsset,
	Selection,
} from "./model";
import { createDefaultOutputSettings } from "./model";
import { resolveOutputPlan } from "./output-settings";
import { evaluateRuntimeSupport } from "./runtime-capabilities";
import {
	type EditorSessionState,
	type ReadySession,
	canChangeEditingDecisions,
	canCloseEditorSession,
	createInitialEditorSession,
	editorSessionReducer,
} from "./session";

describe("editor-next session runtime gate", () => {
	it("starts in unsupported-runtime when capabilities are missing and blocks import.started", () => {
		const unsupportedRuntime = evaluateRuntimeSupport({
			audioDecoder: true,
			audioEncoder: true,
			fileApi: true,
			mediaSource: true,
			objectUrl: true,
			offlineAudioContext: true,
			videoDecoder: false,
			videoEncoder: false,
		});
		const initial = createInitialEditorSession(unsupportedRuntime);

		expect(initial).toMatchObject({
			importEnabled: false,
			message: expect.any(String),
			status: "unsupported-runtime",
		});
		expect(
			editorSessionReducer(initial, {
				draft: localDraft,
				type: "import.started",
			}),
		).toBe(initial);
		expect(canChangeEditingDecisions(initial)).toBe(false);
		expect(canCloseEditorSession(initial)).toBe(false);
	});

	it("moves a supported session through loading, ready asset, failure, replacement, and confirmed close back to empty", () => {
		const empty = createInitialEditorSession(supportedRuntime);
		expect(empty).toMatchObject({ importEnabled: true, status: "empty" });

		const loading = editorSessionReducer(empty, {
			draft: localDraft,
			type: "import.started",
		});
		expect(loading).toMatchObject({
			draft: localDraft,
			importEnabled: false,
			status: "loading",
		});

		const ready = expectReady(
			editorSessionReducer(loading, {
				asset: readyAsset,
				draftId: localDraft.id,
				selection: defaultSelection,
				type: "asset.ready",
			}),
		);
		expect(ready.asset).toBe(readyAsset);
		expect(ready.selection).toBe(defaultSelection);

		const failed = editorSessionReducer(loading, {
			draftId: localDraft.id,
			message: "The media asset could not be analyzed.",
			technicalDetails: "No readable duration was found.",
			type: "import.failed",
		});
		expect(failed).toMatchObject({
			importEnabled: true,
			message: "The media asset could not be analyzed.",
			status: "failure",
			technicalDetails: "No readable duration was found.",
		});

		const retryLoading = editorSessionReducer(failed, {
			draft: localDraft,
			type: "import.started",
		});
		expect(retryLoading).toMatchObject({
			draft: localDraft,
			status: "loading",
		});

		const replacementDraft = { ...localDraft, id: "replacement-draft" };
		const replacement = editorSessionReducer(loading, {
			draft: replacementDraft,
			type: "import.started",
		});
		expect(replacement).toMatchObject({
			draft: replacementDraft,
			status: "loading",
		});
		expect(
			editorSessionReducer(replacement, {
				asset: readyAsset,
				draftId: localDraft.id,
				selection: defaultSelection,
				type: "asset.ready",
			}),
		).toBe(replacement);
		expect(
			editorSessionReducer(replacement, {
				draftId: localDraft.id,
				message: "A previous analysis failed.",
				type: "import.failed",
			}),
		).toBe(replacement);

		const closed = editorSessionReducer(ready, { type: "session.closed" });
		expect(closed).toMatchObject({ importEnabled: true, status: "empty" });
	});

	it.each([
		{
			expectedEndSelection: { endUs: 33_333, startUs: 0 },
			expectedStartSelection: { endUs: 823_333, startUs: 790_000 },
			frameTiming: readyAsset.frameTiming,
			label: "known 30fps frame duration",
		},
		{
			expectedEndSelection: { endUs: 42_553, startUs: 0 },
			expectedStartSelection: { endUs: 832_553, startUs: 790_000 },
			frameTiming: {
				analysis: {
					averageFrameRate: 22,
					frameRateIsConstant: false,
					maxFrameRate: 40,
					medianFrameRate: 23.5,
					minFrameRate: 12,
					probedPacketCount: 256,
					underlyingFrameRate: null,
				},
				fps: 23.5,
				frameDurationUs: 42_553,
				reason: "No consistent underlying frame rate was detected.",
				source: "estimated" as const,
			},
			label: "measured non-30 estimated frame duration",
		},
	])(
		"enforces minimum selection duration and atomic replacement using $label",
		({ expectedEndSelection, expectedStartSelection, frameTiming }) => {
			const ready = createReadySessionWithAsset(
				{ ...readyAsset, frameTiming },
				{ endUs: 800_000, startUs: 200_000 },
			);

			const startFromPlayhead = expectReady(
				editorSessionReducer(ready, {
					playheadUs: 790_000,
					type: "selection.start.setFromPlayhead",
				}),
			);
			expect(startFromPlayhead.selection).toEqual(expectedStartSelection);

			const endFromPlayhead = expectReady(
				editorSessionReducer(startFromPlayhead, {
					playheadUs: 0,
					type: "selection.end.setFromPlayhead",
				}),
			);
			expect(endFromPlayhead.selection).toEqual(expectedEndSelection);

			const clampedReplace = expectReady(
				editorSessionReducer(ready, {
					selection: { endUs: 1, startUs: 0 },
					type: "selection.replaced",
				}),
			);
			expect(clampedReplace.selection).toEqual(expectedEndSelection);

			const chapterJump = expectReady(
				editorSessionReducer(ready, {
					selection: { endUs: 900_000, startUs: 700_000 },
					type: "selection.replaced",
				}),
			);
			expect(chapterJump.selection).toEqual({
				endUs: 900_000,
				startUs: 700_000,
			});
		},
	);

	it("moves and resets the committed selection", () => {
		const ready = createReadySession({ endUs: 600_000, startUs: 200_000 });

		const moved = expectReady(
			editorSessionReducer(ready, {
				deltaUs: 700_000,
				type: "selection.range.moved",
			}),
		);
		expect(moved.selection).toEqual({ endUs: 1_000_000, startUs: 600_000 });

		const reset = expectReady(
			editorSessionReducer(moved, { type: "selection.reset" }),
		);
		expect(reset.selection).toEqual({ endUs: 1_000_000, startUs: 0 });
	});

	it("applies audio track include, channelMode, and volume mutations and resets settled exports to reviewing", () => {
		const ready = createReadySessionWithAsset(readyAssetWithAudio);

		const excluded = expectReady(
			editorSessionReducer(ready, {
				include: false,
				trackId: "audio-1",
				type: "audio.track.include.set",
			}),
		);
		expect(excluded.audioMix.tracks["audio-1"]?.include).toBe(false);

		const routed = expectReady(
			editorSessionReducer(excluded, {
				channelMode: "use-left-as-mono",
				trackId: "audio-1",
				type: "audio.track.channelMode.set",
			}),
		);
		expect(routed.audioMix.tracks["audio-1"]?.channelMode).toBe(
			"use-left-as-mono",
		);

		const boosted = expectReady(
			editorSessionReducer(routed, {
				trackId: "audio-1",
				type: "audio.track.volume.set",
				volumePercent: 142.4,
			}),
		);
		expect(boosted.audioMix.tracks["audio-1"]?.volumePercent).toBe(142);

		const maxBoosted = expectReady(
			editorSessionReducer(boosted, {
				trackId: "audio-1",
				type: "audio.track.volume.set",
				volumePercent: 242.4,
			}),
		);
		expect(maxBoosted.audioMix.tracks["audio-1"]?.volumePercent).toBe(200);
		// Volume is clamped to [0, 200]; setting above 200 again is a no-op.
		expect(
			editorSessionReducer(maxBoosted, {
				trackId: "audio-1",
				type: "audio.track.volume.set",
				volumePercent: 250,
			}),
		).toBe(maxBoosted);

		const attenuated = expectReady(
			editorSessionReducer(maxBoosted, {
				trackId: "audio-1",
				type: "audio.track.volume.set",
				volumePercent: 45.6,
			}),
		);
		expect(attenuated.audioMix.tracks["audio-1"]?.volumePercent).toBe(46);

		// Unknown track IDs are ignored without allocating new state.
		expect(
			editorSessionReducer(attenuated, {
				include: false,
				trackId: "missing-track",
				type: "audio.track.include.set",
			}),
		).toBe(attenuated);

		// Each settled export outcome resets to reviewing after an audio edit.
		const exporting = startExport(ready);
		const settledSessions = [
			expectReady(
				editorSessionReducer(exporting, {
					generatedMedia,
					jobId: "export-1",
					type: "export.succeeded",
				}),
			),
			expectReady(
				editorSessionReducer(exporting, {
					jobId: "export-1",
					message: "Export failed.",
					type: "export.failed",
				}),
			),
			expectReady(
				editorSessionReducer(exporting, {
					jobId: "export-1",
					type: "export.cancelled",
				}),
			),
		];
		const mutations = [
			{ include: false, trackId: "audio-1", type: "audio.track.include.set" },
			{
				channelMode: "average-to-mono",
				trackId: "audio-1",
				type: "audio.track.channelMode.set",
			},
			{ trackId: "audio-1", type: "audio.track.volume.set", volumePercent: 50 },
		] as const;

		settledSessions.forEach((settled, index) => {
			const updated = expectReady(
				editorSessionReducer(settled, mutations[index]),
			);
			expect(updated.export).toEqual({ status: "reviewing" });
		});

		// Audio edits are blocked while an export is running.
		for (const action of mutations) {
			expect(editorSessionReducer(exporting, action)).toBe(exporting);
		}
	});

	it("starts an export from a valid review, locks edits and close while running, and ignores late progress after cancellation request", () => {
		const ready = createReadySession({ endUs: 800_000, startUs: 200_000 });
		const exporting = startExport(ready);

		expect(exporting.export).toMatchObject({
			job: { cancellation: "available", id: "export-1" },
			status: "running",
		});
		expect(canChangeEditingDecisions(exporting)).toBe(false);
		expect(canCloseEditorSession(exporting)).toBe(false);
		expect(editorSessionReducer(exporting, { type: "session.closed" })).toBe(
			exporting,
		);

		const cancelling = expectReady(
			editorSessionReducer(exporting, {
				jobId: "export-1",
				type: "export.cancellation-requested",
			}),
		);
		expect(cancelling.export).toMatchObject({
			job: { cancellation: "requested" },
			status: "running",
		});
		expect(canChangeEditingDecisions(cancelling)).toBe(false);
		expect(canCloseEditorSession(cancelling)).toBe(false);
		expect(editorSessionReducer(cancelling, { type: "session.closed" })).toBe(
			cancelling,
		);
		expect(
			editorSessionReducer(cancelling, {
				playheadUs: 400_000,
				type: "selection.start.setFromPlayhead",
			}),
		).toBe(cancelling);
		expect(
			editorSessionReducer(cancelling, {
				jobId: "export-1",
				progress: { completedRatio: 0.8, phase: "encoding" },
				type: "export.progressed",
			}),
		).toBe(cancelling);
		expect(
			editorSessionReducer(cancelling, {
				generatedMedia,
				jobId: "export-1",
				type: "export.succeeded",
			}),
		).toBe(cancelling);
	});

	it("owns Output settings as editing decisions and blocks changes while export is running", () => {
		const ready = createReadySession();
		expect(ready.outputSettings).toEqual(createDefaultOutputSettings());

		const changedOutputSettings = downscaledOutputSettings();
		const changed = expectReady(
			editorSessionReducer(ready, {
				outputSettings: changedOutputSettings,
				type: "output-settings.applied",
			}),
		);
		expect(changed.outputSettings).toEqual(changedOutputSettings);
		expect(changed.export).toEqual({ status: "reviewing" });

		expect(
			editorSessionReducer(changed, {
				outputSettings: downscaledOutputSettings(),
				type: "output-settings.applied",
			}),
		).toBe(changed);

		const exporting = startExport(changed);
		expect(
			editorSessionReducer(exporting, {
				outputSettings: createDefaultOutputSettings(),
				type: "output-settings.applied",
			}),
		).toBe(exporting);
	});

	it("tracks export progress and successful generated media without automatic delivery", () => {
		const exporting = startExport(createReadySession());

		const progressed = expectReady(
			editorSessionReducer(exporting, {
				jobId: "export-1",
				progress: { completedRatio: 0.5, phase: "encoding" },
				type: "export.progressed",
			}),
		);
		expect(progressed.export).toMatchObject({
			job: { progress: { completedRatio: 0.5, phase: "encoding" } },
			status: "running",
		});

		const succeeded = expectReady(
			editorSessionReducer(progressed, {
				generatedMedia,
				jobId: "export-1",
				type: "export.succeeded",
			}),
		);
		expect(succeeded.export).toMatchObject({
			delivered: false,
			generatedMedia,
			status: "succeeded",
		});

		const delivered = expectReady(
			editorSessionReducer(succeeded, {
				generatedMediaId: generatedMedia.id,
				type: "generated-media.delivered",
			}),
		);
		expect(delivered.export).toMatchObject({
			delivered: true,
			status: "succeeded",
		});
	});

	it("keeps the active media asset and editing decisions after export failure or cancellation", () => {
		const ready = createReadySession({ endUs: 900_000, startUs: 300_000 });
		const exporting = startExport(ready);

		const failed = expectReady(
			editorSessionReducer(exporting, {
				jobId: "export-1",
				message: "Default export failed.",
				technicalDetails: "Encoder rejected the source video.",
				type: "export.failed",
			}),
		);
		expect(failed.asset).toBe(readyAsset);
		expect(failed.selection).toEqual({ endUs: 900_000, startUs: 300_000 });
		expect(failed.export).toMatchObject({
			message: "Default export failed.",
			status: "failed",
			technicalDetails: "Encoder rejected the source video.",
		});

		const cancelled = expectReady(
			editorSessionReducer(exporting, {
				jobId: "export-1",
				type: "export.cancelled",
			}),
		);
		expect(cancelled.asset).toBe(readyAsset);
		expect(cancelled.selection).toEqual({ endUs: 900_000, startUs: 300_000 });
		expect(cancelled.export).toMatchObject({ status: "cancelled" });
	});

	it("ignores stale export events after a failed job is retried", () => {
		const failed = expectReady(
			editorSessionReducer(startExport(createReadySession()), {
				jobId: "export-1",
				message: "Default export failed.",
				type: "export.failed",
			}),
		);
		const retrying = expectReady(
			editorSessionReducer(failed, {
				jobId: "export-2",
				review: reviewForSession(failed),
				type: "export.started",
			}),
		);
		expect(retrying.export).toMatchObject({
			job: { id: "export-2" },
			status: "running",
		});

		expect(
			editorSessionReducer(retrying, {
				jobId: "export-1",
				progress: { completedRatio: 0.95, phase: "muxing" },
				type: "export.progressed",
			}),
		).toBe(retrying);
		expect(
			editorSessionReducer(retrying, {
				generatedMedia,
				jobId: "export-1",
				type: "export.succeeded",
			}),
		).toBe(retrying);
		expect(
			editorSessionReducer(retrying, {
				jobId: "export-1",
				message: "Late failure from the previous export.",
				type: "export.failed",
			}),
		).toBe(retrying);
		expect(
			editorSessionReducer(retrying, {
				jobId: "export-1",
				type: "export.cancelled",
			}),
		).toBe(retrying);
	});

	it("does not start export from an invalid review", () => {
		const invalidReviewReady = createReadySession({
			endUs: 1_500_000,
			startUs: 100_000,
		});

		expect(
			editorSessionReducer(invalidReviewReady, {
				jobId: "export-invalid",
				review: reviewForSession(invalidReviewReady),
				type: "export.started",
			}),
		).toBe(invalidReviewReady);
	});

	it("short-circuits identical selection and audio track updates to preserve state identity", () => {
		const ready = createReadySessionWithAsset(readyAssetWithAudio, {
			endUs: 800_000,
			startUs: 200_000,
		});

		expect(
			editorSessionReducer(ready, {
				playheadUs: 200_000,
				type: "selection.start.setFromPlayhead",
			}),
		).toBe(ready);
		expect(
			editorSessionReducer(ready, {
				playheadUs: 800_000,
				type: "selection.end.setFromPlayhead",
			}),
		).toBe(ready);
		expect(
			editorSessionReducer(ready, {
				deltaUs: 0,
				type: "selection.range.moved",
			}),
		).toBe(ready);
		expect(
			editorSessionReducer(ready, {
				selection: { endUs: 800_000, startUs: 200_000 },
				type: "selection.replaced",
			}),
		).toBe(ready);
		const fullAssetReady = createReadySessionWithAsset(readyAssetWithAudio);
		expect(
			editorSessionReducer(fullAssetReady, {
				type: "selection.reset",
			}),
		).toBe(fullAssetReady);

		expect(
			editorSessionReducer(ready, {
				include: true,
				trackId: "audio-1",
				type: "audio.track.include.set",
			}),
		).toBe(ready);
		expect(
			editorSessionReducer(ready, {
				channelMode: "preserve",
				trackId: "audio-1",
				type: "audio.track.channelMode.set",
			}),
		).toBe(ready);
		expect(
			editorSessionReducer(ready, {
				trackId: "audio-1",
				type: "audio.track.volume.set",
				volumePercent: 100,
			}),
		).toBe(ready);
	});

	it("defaults audio-only Cut assets to the audio-only output profile", () => {
		const audioOnlyAsset: ReadyMediaAsset = {
			...readyAsset,
			label: "voice.wav",
			tracks: {
				audio: [
					{
						channels: 2,
						codec: "pcm-s16",
						id: "audio-1",
						kind: "audio",
						sampleRate: 48_000,
					},
				],
				video: [],
			},
		};
		const ready = createReadySessionWithAsset(audioOnlyAsset);
		expect(ready.outputSettings).toEqual(
			createDefaultOutputSettings(audioOnlyAsset),
		);
		expect(ready.outputSettings.audioCodec).toEqual({
			kind: "default-output-profile",
		});
		expect(ready.audioMix.tracks["audio-1"]).toMatchObject({
			include: true,
			volumePercent: 100,
		});
	});
});

function expectReady(state: EditorSessionState): ReadySession {
	expect(state.status).toBe("ready");
	if (state.status !== "ready") {
		throw new Error(`Expected ready, got ${state.status}`);
	}

	return state;
}

const localDraft = {
	id: "draft-1",
	kind: "local-file",
	label: "clip.mp4",
	provenance: {
		fileName: "clip.mp4",
		mimeType: "video/mp4",
		sizeBytes: 1_024,
	},
	source: {
		name: "clip.mp4",
		size: 1_024,
		type: "video/mp4",
	},
} satisfies MediaAssetDraft;

const readyAsset = {
	durationUs: 1_000_000,
	frameTiming: {
		analysis: {
			averageFrameRate: 30,
			frameRateIsConstant: true,
			maxFrameRate: 30,
			medianFrameRate: 30,
			minFrameRate: 30,
			probedPacketCount: 256,
			underlyingFrameRate: 30,
		},
		fps: 30,
		frameDurationUs: 33_333,
		source: "known",
	},
	id: "asset-1",
	label: "clip.mp4",
	provenance: localDraft.provenance,
	tracks: {
		audio: [],
		video: [
			{
				codec: "avc",
				height: 1080,
				id: "video-1",
				kind: "video",
				width: 1920,
			},
		],
	},
} satisfies ReadyMediaAsset;

const readyAssetWithAudio = {
	...readyAsset,
	tracks: {
		...readyAsset.tracks,
		audio: [
			{
				channels: 2,
				codec: "aac",
				id: "audio-1",
				kind: "audio" as const,
				sampleRate: 48_000,
			},
		],
	},
} satisfies ReadyMediaAsset;

const defaultSelection = {
	endUs: 1_000_000,
	startUs: 0,
} satisfies Selection;

const generatedMedia = {
	assetId: "asset-1",
	createdAtMs: 1_717_171_717,
	fileName: "clip-export.mp4",
	id: "generated-1",
	mimeType: "video/mp4",
	outputSettings: createDefaultOutputSettings(),
	resolvedOutput: {
		audioQuality: { kind: "preserve-source" },
		container: {
			fileExtension: ".mp4",
			id: "mp4",
			label: "MP4",
			mimeType: "video/mp4",
		},
		includedAudioTrackCount: 0,
		videoCodec: "avc",
		videoQuality: { kind: "preserve-source" },
	},
	selection: {
		endUs: 1_000_000,
		startUs: 0,
	},
	sizeBytes: 2_048,
} satisfies GeneratedMedia;

function downscaledOutputSettings(): OutputSettings {
	return {
		...createDefaultOutputSettings(),
		resolution: {
			height: 720,
			kind: "target-dimensions",
			width: 1280,
		},
	};
}

function createReadySession(selection: Selection = defaultSelection) {
	return createReadySessionWithAsset(readyAsset, selection);
}

function createReadySessionWithAsset(
	asset: ReadyMediaAsset,
	selection: Selection = defaultSelection,
) {
	return expectReady(
		editorSessionReducer(
			editorSessionReducer(createInitialEditorSession(supportedRuntime), {
				draft: localDraft,
				type: "import.started",
			}),
			{
				asset,
				draftId: localDraft.id,
				selection,
				type: "asset.ready",
			},
		),
	);
}

function startExport(ready: ReadySession) {
	const exporting = expectReady(
		editorSessionReducer(ready, {
			jobId: "export-1",
			review: reviewForSession(ready),
			type: "export.started",
		}),
	);
	if (exporting.export.status !== "running") {
		throw new Error(`Expected running, got ${exporting.export.status}`);
	}

	return exporting;
}

function reviewForSession(ready: ReadySession) {
	return planDefaultExportCapability({
		asset: ready.asset,
		output: resolveOutputPlan({
			asset: ready.asset,
			audioMix: ready.audioMix,
			outputSettings: ready.outputSettings,
			support: {
				containers: [
					{
						id: "mp4",
						label: "MP4",
						fileExtension: ".mp4",
						mimeType: "video/mp4",
						audioCodecs: ["aac"],
						videoCodecs: ["avc"],
					},
				],
			},
		}),
		outputSettings: ready.outputSettings,
		runtime: ready.runtime,
		selection: ready.selection,
	});
}

const supportedRuntime = evaluateRuntimeSupport({
	audioDecoder: true,
	audioEncoder: true,
	fileApi: true,
	mediaSource: true,
	objectUrl: true,
	offlineAudioContext: true,
	videoDecoder: true,
	videoEncoder: true,
});
