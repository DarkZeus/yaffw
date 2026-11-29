import {
	type AudioMixPlanTrack,
	createAudioMixPlan,
} from "@/editor-core/audio-mix-plan";
import type { AudioMix, ReadyMediaAsset } from "@/editor-core/model";
import type {
	CreatePreviewAudioEngineOptions,
	PreviewAudioContextLike,
	PreviewAudioEngine,
} from "../types/preview-audio-engine.types";
import type { PreviewAudioResource } from "../types/preview-audio-resources.types";
import { createPreviewAudioGraph } from "./preview-audio-graph";
import { createPreviewAudioWindowController } from "./preview-audio-window-controller";
import {
	PREVIEW_AUDIO_WINDOW_HORIZON_SECONDS,
	PREVIEW_AUDIO_WINDOW_LOW_WATER_SECONDS,
} from "./preview-audio-window-policy";
import type { PreviewGainChangeMode } from "./preview-gain-transition";
import { createScheduledWindowEngine } from "./scheduled-window-engine";

const EMPTY_TRACK_FAILURES: ReadonlyMap<string, string> = new Map();

export function canUsePreviewAudioEngine(asset: ReadyMediaAsset) {
	return (
		asset.tracks.audio.length > 0 &&
		typeof window !== "undefined" &&
		typeof AudioContext !== "undefined" &&
		typeof AudioBuffer !== "undefined"
	);
}

export async function createPreviewAudioEngine({
	createAudioContext = () =>
		new AudioContext() as unknown as PreviewAudioContextLike,
	provider,
	outputChannels,
	resources,
	initialTimeSeconds = 0,
	initialPlaybackRate = 1,
	signal,
}: CreatePreviewAudioEngineOptions): Promise<PreviewAudioEngine> {
	if (signal?.aborted)
		throw new DOMException("Preview audio preparation aborted.", "AbortError");
	const audioContext = createAudioContext();
	let ownedGraph: ReturnType<typeof createPreviewAudioGraph> | null = null;
	let scheduler: ReturnType<typeof createScheduledWindowEngine>;
	try {
		ownedGraph = createPreviewAudioGraph(
			audioContext,
			resources,
			outputChannels,
		);
		scheduler = createScheduledWindowEngine({
			createAudioContext: () => audioContext,
			durationSeconds: provider.durationSeconds,
			horizonSeconds: PREVIEW_AUDIO_WINDOW_HORIZON_SECONDS,
			lowWaterSeconds: PREVIEW_AUDIO_WINDOW_LOW_WATER_SECONDS,
			trackIds: resources.map((resource) => resource.trackId),
			trackDestination: ownedGraph.destination,
		});
	} catch (error) {
		ownedGraph?.destroy();
		if (audioContext.state !== "closed") await audioContext.close?.();
		throw error;
	}
	const graph = ownedGraph;
	const controller = createPreviewAudioWindowController(
		provider,
		scheduler,
		initialPlaybackRate,
		audioContext,
		() => graph.settleGains(),
	);
	let destroyed = false;
	const unsubscribeGainLifecycle = controller.subscribe(() => {
		if (!scheduler.isPlaying()) graph.settleGains();
	});
	const gainChangeMode = (): PreviewGainChangeMode =>
		scheduler.isPlaying() ? "ramp" : "immediate";
	const destroy = () => {
		if (destroyed) return;
		destroyed = true;
		unsubscribeGainLifecycle();
		signal?.removeEventListener("abort", destroy);
		controller.destroy();
		graph.destroy();
	};
	signal?.addEventListener("abort", destroy, { once: true });
	try {
		scheduler.setPlaybackRate(initialPlaybackRate);
		await controller.initialize(initialTimeSeconds);
		if (destroyed)
			throw new DOMException(
				"Preview audio preparation aborted.",
				"AbortError",
			);
	} catch (error) {
		destroy();
		throw error;
	}
	return {
		destroy,
		getCurrentTime: controller.getCurrentTime,
		getStatus: scheduler.getStatus,
		getPlaybackState: controller.getPlaybackState,
		subscribe: (...args) => controller.subscribe(...args),
		pause: () => controller.pause(),
		play: (...args) => controller.play(...args),
		retryTrack: (...args) => controller.retryTrack(...args),
		setTime: (...args) => controller.setTime(...args),
		setPlaybackRate: (...args) => controller.setPlaybackRate(...args),
		setPlaybackEnd: scheduler.setPlaybackEnd,
		readMeterSnapshot(sampleSignal = true) {
			let failures: Map<string, string> | null = null;
			for (const trackId of provider.trackIds) {
				const readiness = scheduler.getTrackReadiness(trackId);
				if (readiness?.kind === "failure") {
					failures ??= new Map<string, string>();
					failures.set(trackId, readiness.reason);
				}
			}
			return graph.readMeterSnapshot(
				sampleSignal && scheduler.isPlaying(),
				failures ?? EMPTY_TRACK_FAILURES,
				controller.isTrackRetrying,
			);
		},
		setOutputGain(gain) {
			if (destroyed) return;
			graph.setOutputGain(gain, gainChangeMode());
		},
		setTrackGain(index, controls) {
			if (destroyed) return;
			graph.setTrackGain(index, controls, gainChangeMode());
		},
		setTrackChannelMode(index, mode) {
			if (destroyed) return;
			if (graph.setTrackChannelMode(index, mode))
				void controller.rebuildRouting();
		},
	};
}

function previewTrackMonitorGainForAudioMixPlanTrack({
	soloedAudioTrackId,
	trackPlan,
}: {
	soloedAudioTrackId?: string | null;
	trackPlan: AudioMixPlanTrack | undefined;
}) {
	if (soloedAudioTrackId && trackPlan?.trackId !== soloedAudioTrackId) {
		return 0;
	}

	if (!soloedAudioTrackId && trackPlan?.include === false) {
		return 0;
	}

	return 1;
}

export function applyPreviewAudioEngineMix({
	audioMix,
	muted,
	previewAudioEngine,
	soloedAudioTrackId,
	resources,
	volume,
}: {
	audioMix: AudioMix;
	muted: boolean;
	previewAudioEngine: PreviewAudioEngine;
	soloedAudioTrackId?: string | null;
	resources: PreviewAudioResource[];
	volume: number;
}) {
	previewAudioEngine.setOutputGain(muted ? 0 : volume);

	const mixPlan = createAudioMixPlan({
		audioMix,
		trackIds: resources.map((resource) => resource.trackId),
	});

	resources.forEach((resource, resourceIndex) => {
		const trackPlan = mixPlan.tracksById[resource.trackId];

		previewAudioEngine.setTrackChannelMode(
			resourceIndex,
			trackPlan?.channelMode ?? "preserve",
		);
		previewAudioEngine.setTrackGain(resourceIndex, {
			volumeGain: trackPlan?.trackVolumeGain ?? 1,
			monitorGain: previewTrackMonitorGainForAudioMixPlanTrack({
				soloedAudioTrackId,
				trackPlan,
			}),
		});
	});
}
