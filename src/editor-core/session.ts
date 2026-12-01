import {
	createDefaultAudioMix,
	normalizeAudioTrackVolumePercent,
} from "./audio-mix";
import type { ExportCapabilityReview } from "./export-capability";
import {
	type AudioMix,
	type AudioTrackChannelMode,
	type ExportProgress,
	type GeneratedMedia,
	type MediaAssetDraft,
	type MediaTimeUs,
	type OutputSettings,
	type ReadyMediaAsset,
	type Selection,
	areOutputSettingsEqual,
	createDefaultOutputSettings,
} from "./model";
import type { RuntimeSupport } from "./runtime-capabilities";
import {
	moveSelectionRangeByDelta,
	replaceSelection,
	resetSelection,
	setSelectionEndFromPlayhead,
	setSelectionStartFromPlayhead,
} from "./selection";

type BaseSessionState = {
	runtime: RuntimeSupport;
};

export type UnsupportedRuntimeSession = {
	importEnabled: false;
	message: string;
	status: "unsupported-runtime";
} & BaseSessionState;

export type EmptySession = {
	importEnabled: true;
	status: "empty";
} & BaseSessionState;

export type LoadingSession = {
	draft: MediaAssetDraft;
	importEnabled: false;
	status: "loading";
} & BaseSessionState;

export type ExportJob = {
	cancellation: "available" | "requested";
	id: string;
	progress: ExportProgress;
};

export type ExportSessionState =
	| {
			status: "reviewing";
	  }
	| {
			job: ExportJob;
			status: "running";
	  }
	| {
			delivered: boolean;
			generatedMedia: GeneratedMedia;
			job: ExportJob;
			status: "succeeded";
	  }
	| {
			job: ExportJob;
			message: string;
			status: "failed";
			technicalDetails?: string;
	  }
	| {
			job: ExportJob;
			status: "cancelled";
	  };

export type ReadySession = {
	audioMix: AudioMix;
	asset: ReadyMediaAsset;
	export: ExportSessionState;
	importEnabled: false;
	outputSettings: OutputSettings;
	selection: Selection;
	status: "ready";
} & BaseSessionState;

export type FailureSession = {
	importEnabled: true;
	message: string;
	status: "failure";
	technicalDetails?: string;
} & BaseSessionState;

export type EditorSessionState =
	| EmptySession
	| FailureSession
	| LoadingSession
	| ReadySession
	| UnsupportedRuntimeSession;

export type EditorSessionAction =
	| {
			draft: MediaAssetDraft;
			type: "import.started";
	  }
	| {
			asset: ReadyMediaAsset;
			draftId: string;
			selection: Selection;
			type: "asset.ready";
	  }
	| {
			draftId: string;
			message: string;
			technicalDetails?: string;
			type: "import.failed";
	  }
	| {
			playheadUs: MediaTimeUs;
			type: "selection.start.setFromPlayhead";
	  }
	| {
			playheadUs: MediaTimeUs;
			type: "selection.end.setFromPlayhead";
	  }
	| {
			deltaUs: MediaTimeUs;
			type: "selection.range.moved";
	  }
	| {
			selection: Selection;
			type: "selection.replaced";
	  }
	| {
			type: "selection.reset";
	  }
	| {
			include: boolean;
			trackId: string;
			type: "audio.track.include.set";
	  }
	| {
			channelMode: AudioTrackChannelMode;
			trackId: string;
			type: "audio.track.channelMode.set";
	  }
	| {
			trackId: string;
			type: "audio.track.volume.set";
			volumePercent: number;
	  }
	| {
			outputSettings: OutputSettings;
			type: "output-settings.applied";
	  }
	| {
			jobId: string;
			review: ExportCapabilityReview;
			type: "export.started";
	  }
	| {
			jobId: string;
			progress: ExportProgress;
			type: "export.progressed";
	  }
	| {
			generatedMedia: GeneratedMedia;
			jobId: string;
			type: "export.succeeded";
	  }
	| {
			jobId: string;
			message: string;
			technicalDetails?: string;
			type: "export.failed";
	  }
	| {
			jobId: string;
			type: "export.cancellation-requested" | "export.cancelled";
	  }
	| {
			generatedMediaId: string;
			type: "generated-media.delivered";
	  }
	| {
			type: "session.closed";
	  };

export function createInitialEditorSession(
	runtime: RuntimeSupport,
): EditorSessionState {
	if (!runtime.supported) {
		return {
			importEnabled: false,
			message: runtime.reason,
			runtime,
			status: "unsupported-runtime",
		};
	}

	return {
		importEnabled: true,
		runtime,
		status: "empty",
	};
}

export function editorSessionReducer(
	state: EditorSessionState,
	action: EditorSessionAction,
): EditorSessionState {
	switch (action.type) {
		case "import.started":
			if (!state.importEnabled && state.status !== "loading") {
				return state;
			}

			return {
				draft: action.draft,
				importEnabled: false,
				runtime: state.runtime,
				status: "loading",
			};
		case "asset.ready":
			if (state.status !== "loading" || state.draft.id !== action.draftId) {
				return state;
			}

			return {
				audioMix: createDefaultAudioMix(action.asset),
				asset: action.asset,
				export: {
					status: "reviewing",
				},
				importEnabled: false,
				outputSettings: createDefaultOutputSettings(action.asset),
				selection: action.selection,
				runtime: state.runtime,
				status: "ready",
			};
		case "import.failed":
			if (state.status !== "loading" || state.draft.id !== action.draftId) {
				return state;
			}

			return {
				importEnabled: true,
				message: action.message,
				runtime: state.runtime,
				status: "failure",
				technicalDetails: action.technicalDetails,
			};
		case "selection.start.setFromPlayhead":
			return updateReadySelection(state, (ready) =>
				setSelectionStartFromPlayhead(ready.selection, action.playheadUs, {
					durationUs: ready.asset.durationUs,
					frameTiming: ready.asset.frameTiming,
				}),
			);
		case "selection.end.setFromPlayhead":
			return updateReadySelection(state, (ready) =>
				setSelectionEndFromPlayhead(ready.selection, action.playheadUs, {
					durationUs: ready.asset.durationUs,
					frameTiming: ready.asset.frameTiming,
				}),
			);
		case "selection.range.moved":
			return updateReadySelection(state, (ready) =>
				moveSelectionRangeByDelta(ready.selection, action.deltaUs, {
					durationUs: ready.asset.durationUs,
					frameTiming: ready.asset.frameTiming,
				}),
			);
		case "selection.replaced":
			return updateReadySelection(state, (ready) =>
				replaceSelection(action.selection, {
					durationUs: ready.asset.durationUs,
					frameTiming: ready.asset.frameTiming,
				}),
			);
		case "selection.reset":
			return updateReadySelection(state, (ready) =>
				resetSelection({
					durationUs: ready.asset.durationUs,
					frameTiming: ready.asset.frameTiming,
				}),
			);
		case "audio.track.include.set": {
			if (!canChangeEditingDecisions(state)) {
				return state;
			}

			const track = state.audioMix.tracks[action.trackId];
			if (!track || track.include === action.include) {
				return state;
			}

			return {
				...state,
				audioMix: {
					...state.audioMix,
					tracks: {
						...state.audioMix.tracks,
						[action.trackId]: {
							...track,
							include: action.include,
						},
					},
				},
				export: resetExportReviewAfterEditingDecision(state.export),
			};
		}
		case "audio.track.channelMode.set": {
			if (!canChangeEditingDecisions(state)) {
				return state;
			}

			const track = state.audioMix.tracks[action.trackId];
			if (!track || track.channelMode === action.channelMode) {
				return state;
			}

			return {
				...state,
				audioMix: {
					...state.audioMix,
					tracks: {
						...state.audioMix.tracks,
						[action.trackId]: {
							...track,
							channelMode: action.channelMode,
						},
					},
				},
				export: resetExportReviewAfterEditingDecision(state.export),
			};
		}
		case "audio.track.volume.set": {
			if (!canChangeEditingDecisions(state)) {
				return state;
			}

			const track = state.audioMix.tracks[action.trackId];
			if (!track) {
				return state;
			}

			const volumePercent = normalizeAudioTrackVolumePercent(
				action.volumePercent,
			);
			if (track.volumePercent === volumePercent) {
				return state;
			}

			return {
				...state,
				audioMix: {
					...state.audioMix,
					tracks: {
						...state.audioMix.tracks,
						[action.trackId]: {
							...track,
							volumePercent,
						},
					},
				},
				export: resetExportReviewAfterEditingDecision(state.export),
			};
		}
		case "output-settings.applied":
			if (!canChangeEditingDecisions(state)) {
				return state;
			}

			if (areOutputSettingsEqual(state.outputSettings, action.outputSettings)) {
				return state;
			}

			return {
				...state,
				export: resetExportReviewAfterEditingDecision(state.export),
				outputSettings: action.outputSettings,
			};
		case "export.started": {
			if (state.status !== "ready" || state.export.status === "running") {
				return state;
			}

			if (!action.review.supported) {
				return state;
			}

			return {
				...state,
				export: {
					job: {
						cancellation: "available",
						id: action.jobId,
						progress: {
							phase: "preparing",
						},
					},
					status: "running",
				},
			};
		}
		case "export.progressed": {
			if (
				state.status !== "ready" ||
				state.export.status !== "running" ||
				state.export.job.id !== action.jobId ||
				state.export.job.cancellation === "requested"
			) {
				return state;
			}

			const currentProgress = state.export.job.progress;
			if (
				currentProgress.phase === action.progress.phase &&
				currentProgress.completedRatio === action.progress.completedRatio &&
				currentProgress.message === action.progress.message
			) {
				return state;
			}

			return {
				...state,
				export: {
					...state.export,
					job: {
						...state.export.job,
						progress: action.progress,
					},
				},
			};
		}
		case "export.succeeded": {
			if (
				state.status !== "ready" ||
				state.export.status !== "running" ||
				state.export.job.id !== action.jobId ||
				state.export.job.cancellation === "requested"
			) {
				return state;
			}

			return {
				...state,
				export: {
					delivered: false,
					generatedMedia: action.generatedMedia,
					job: {
						...state.export.job,
						progress: {
							phase: "finalizing",
						},
					},
					status: "succeeded",
				},
			};
		}
		case "export.failed": {
			if (
				state.status !== "ready" ||
				state.export.status !== "running" ||
				state.export.job.id !== action.jobId
			) {
				return state;
			}

			return {
				...state,
				export: {
					job: state.export.job,
					message: action.message,
					status: "failed",
					technicalDetails: action.technicalDetails,
				},
			};
		}
		case "export.cancellation-requested": {
			if (
				state.status !== "ready" ||
				state.export.status !== "running" ||
				state.export.job.id !== action.jobId ||
				state.export.job.cancellation !== "available"
			) {
				return state;
			}

			return {
				...state,
				export: {
					...state.export,
					job: { ...state.export.job, cancellation: "requested" },
				},
			};
		}
		case "export.cancelled": {
			if (
				state.status !== "ready" ||
				state.export.status !== "running" ||
				state.export.job.id !== action.jobId
			) {
				return state;
			}

			return {
				...state,
				export: {
					job: state.export.job,
					status: "cancelled",
				},
			};
		}
		case "generated-media.delivered":
			if (
				state.status !== "ready" ||
				state.export.status !== "succeeded" ||
				state.export.generatedMedia.id !== action.generatedMediaId ||
				state.export.delivered
			) {
				return state;
			}

			return {
				...state,
				export: {
					...state.export,
					delivered: true,
				},
			};
		case "session.closed":
			if (!canCloseEditorSession(state)) {
				return state;
			}

			return {
				importEnabled: true,
				runtime: state.runtime,
				status: "empty",
			};
	}
}

export function canChangeEditingDecisions(
	state: EditorSessionState,
): state is ReadySession {
	return state.status === "ready" && state.export.status !== "running";
}

export function canCloseEditorSession(state: EditorSessionState): boolean {
	return state.status === "ready" && state.export.status !== "running";
}

export function shouldProtectEditorBeforeUnload(
	state: EditorSessionState,
): boolean {
	return state.status === "ready";
}

function updateReadySelection(
	state: EditorSessionState,
	computeNextSelection: (ready: ReadySession) => Selection,
): EditorSessionState {
	if (!canChangeEditingDecisions(state)) {
		return state;
	}

	const selection = computeNextSelection(state);
	if (
		selection.startUs === state.selection.startUs &&
		selection.endUs === state.selection.endUs
	) {
		return state;
	}

	return {
		...state,
		export: resetExportReviewAfterEditingDecision(state.export),
		selection,
	};
}

function resetExportReviewAfterEditingDecision(
	exportState: ExportSessionState,
): ExportSessionState {
	if (exportState.status === "running" || exportState.status === "reviewing") {
		return exportState;
	}

	return {
		status: "reviewing",
	};
}
