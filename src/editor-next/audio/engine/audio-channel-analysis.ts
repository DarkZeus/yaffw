import type { AudioTrackChannelMode } from "@/editor-core/model";

const ONE_SIDED_ACTIVE_PEAK_THRESHOLD = 0.001;
const ONE_SIDED_ACTIVE_RMS_THRESHOLD = 0.0001;
const ONE_SIDED_RELATIVE_SILENCE_RATIO = 0.01;

export type ChannelAnalysis = {
	channels: { peak: number; rms: number }[];
	oneSidedStereo: "left-active" | "right-active" | null;
};

export type ResolvedChannelTransform = {
	analysis: ChannelAnalysis | null;
	resolvedMode: Exclude<AudioTrackChannelMode, "auto-one-sided-stereo">;
};

export type ChannelActivityAccumulator = {
	addChannelData: (channelIndex: number, data: Float32Array) => void;
	finalize: (requestedMode: AudioTrackChannelMode) => ResolvedChannelTransform;
};

export function createChannelActivityAccumulator(
	numberOfChannels: number,
): ChannelActivityAccumulator {
	const peaks = new Float64Array(numberOfChannels);
	const squareSums = new Float64Array(numberOfChannels);
	const counts = new Float64Array(numberOfChannels);

	return {
		addChannelData(channelIndex, data) {
			if (channelIndex < 0 || channelIndex >= numberOfChannels) {
				return;
			}
			let peak = peaks[channelIndex];
			let squareSum = squareSums[channelIndex];
			for (let index = 0; index < data.length; index += 1) {
				const sample = data[index];
				const abs = Math.abs(sample);
				if (abs > peak) {
					peak = abs;
				}
				squareSum += sample * sample;
			}
			peaks[channelIndex] = peak;
			squareSums[channelIndex] = squareSum;
			counts[channelIndex] += data.length;
		},
		finalize(requestedMode) {
			if (requestedMode === "preserve" || requestedMode === "average-to-mono") {
				return {
					analysis: null,
					resolvedMode: requestedMode,
				};
			}

			const channels = Array.from({ length: numberOfChannels }, (_, index) => ({
				peak: peaks[index],
				rms: Math.sqrt(squareSums[index] / Math.max(1, counts[index])),
			}));
			const analysis = classifyChannelActivity(channels);
			return resolveFromChannelAnalysis(analysis, requestedMode);
		},
	};
}

export function resolveChannelTransform(
	audioBuffer: AudioBuffer,
	requestedMode: AudioTrackChannelMode,
): ResolvedChannelTransform {
	if (requestedMode === "preserve" || requestedMode === "average-to-mono") {
		return {
			analysis: null,
			resolvedMode: requestedMode,
		};
	}

	const accumulator = createChannelActivityAccumulator(
		audioBuffer.numberOfChannels,
	);
	for (let channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) {
		accumulator.addChannelData(channel, audioBuffer.getChannelData(channel));
	}
	return accumulator.finalize(requestedMode);
}

function resolveFromChannelAnalysis(
	analysis: ChannelAnalysis,
	requestedMode: Exclude<AudioTrackChannelMode, "preserve" | "average-to-mono">,
): ResolvedChannelTransform {
	if (requestedMode !== "auto-one-sided-stereo") {
		return {
			analysis,
			resolvedMode: requestedMode,
		};
	}

	if (analysis.oneSidedStereo === "left-active") {
		return {
			analysis,
			resolvedMode: "use-left-as-mono",
		};
	}

	if (analysis.oneSidedStereo === "right-active") {
		return {
			analysis,
			resolvedMode: "use-right-as-mono",
		};
	}

	return {
		analysis,
		resolvedMode: "preserve",
	};
}

function classifyChannelActivity(
	channels: { peak: number; rms: number }[],
): ChannelAnalysis {
	if (channels.length < 2) {
		return {
			channels,
			oneSidedStereo: null,
		};
	}

	const left = channels[0];
	const right = channels[1];
	const leftActive = isChannelActive(left);
	const rightActive = isChannelActive(right);

	if (leftActive && isChannelSilentComparedTo(right, left)) {
		return {
			channels,
			oneSidedStereo: "left-active",
		};
	}

	if (rightActive && isChannelSilentComparedTo(left, right)) {
		return {
			channels,
			oneSidedStereo: "right-active",
		};
	}

	return {
		channels,
		oneSidedStereo: null,
	};
}

export function resolveOneSidedChannelCompensationGain({
	channelTransform,
	inputChannelCount,
	outputChannelCount,
}: {
	channelTransform: ResolvedChannelTransform;
	inputChannelCount: number;
	outputChannelCount: number;
}): number {
	if (channelTransform.analysis === null) {
		return 1;
	}

	const resolvedMode = channelTransform.resolvedMode;
	const sourceChannel =
		resolvedMode === "use-left-as-mono" ||
		resolvedMode === "duplicate-left-to-stereo"
			? 0
			: resolvedMode === "use-right-as-mono" ||
				  resolvedMode === "duplicate-right-to-stereo"
				? Math.min(1, inputChannelCount - 1)
				: null;
	if (sourceChannel === null) {
		return 1;
	}

	const activeInputChannelCount = channelTransform.analysis.channels.filter(
		(channel) => isChannelActive(channel),
	).length;
	const effectiveOutputChannelCount = Math.max(2, outputChannelCount);
	const shouldCompensate =
		channelTransform.analysis.oneSidedStereo !== null &&
		activeInputChannelCount === 1 &&
		effectiveOutputChannelCount > activeInputChannelCount;

	return shouldCompensate
		? Math.sqrt(activeInputChannelCount / effectiveOutputChannelCount)
		: 1;
}

export function isChannelActive(channel: {
	peak: number;
	rms: number;
}): boolean {
	return (
		channel.peak >= ONE_SIDED_ACTIVE_PEAK_THRESHOLD ||
		channel.rms >= ONE_SIDED_ACTIVE_RMS_THRESHOLD
	);
}

function isChannelSilentComparedTo(
	candidate: { peak: number; rms: number },
	reference: { peak: number; rms: number },
): boolean {
	return (
		candidate.peak <=
			Math.max(
				ONE_SIDED_ACTIVE_PEAK_THRESHOLD,
				reference.peak * ONE_SIDED_RELATIVE_SILENCE_RATIO,
			) &&
		candidate.rms <=
			Math.max(
				ONE_SIDED_ACTIVE_RMS_THRESHOLD,
				reference.rms * ONE_SIDED_RELATIVE_SILENCE_RATIO,
			)
	);
}
