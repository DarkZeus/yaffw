import { dbToLinear, linearToDb } from "./model";

export const DEFAULT_PEAK_CEILING_DBFS = -1;
export const BS1770_ABSOLUTE_GATE_LUFS = -70;
export const BS1770_RELATIVE_GATE_LU = -10;

export type LoudnessPresetId =
	| "off"
	| "peak-1"
	| "podcast-16"
	| "streaming-14"
	| "broadcast-23";

export type LoudnessPreset = {
	ceilingDbfs: number;
	description: string;
	id: LoudnessPresetId;
	label: string;
	mode: "off" | "peak" | "lufs";
	targetLufs: number | null;
};

export const LOUDNESS_PRESETS: ReadonlyArray<LoudnessPreset> = [
	{
		ceilingDbfs: DEFAULT_PEAK_CEILING_DBFS,
		description: "No gain adjustment.",
		id: "off",
		label: "Off",
		mode: "off",
		targetLufs: null,
	},
	{
		ceilingDbfs: -1,
		description: "Peak target −1 dBFS.",
		id: "peak-1",
		label: "Peak only (−1 dBFS)",
		mode: "peak",
		targetLufs: null,
	},
	{
		ceilingDbfs: -1,
		description: "Linear gain only, capped at −1 dBFS peak.",
		id: "podcast-16",
		label: "Podcast (−16 LUFS)",
		mode: "lufs",
		targetLufs: -16,
	},
	{
		ceilingDbfs: -1,
		description: "Linear gain only, capped at −1 dBFS peak.",
		id: "streaming-14",
		label: "Streaming (−14 LUFS)",
		mode: "lufs",
		targetLufs: -14,
	},
	{
		ceilingDbfs: -1,
		description: "Linear gain only, capped at −1 dBFS peak.",
		id: "broadcast-23",
		label: "Broadcast (−23 LUFS)",
		mode: "lufs",
		targetLufs: -23,
	},
];

export function getLoudnessPreset(presetId: LoudnessPresetId): LoudnessPreset {
	const found = LOUDNESS_PRESETS.find((preset) => preset.id === presetId);
	if (!found) {
		return LOUDNESS_PRESETS[0];
	}
	return found;
}

export type BiquadCoefficients = {
	a1: number;
	a2: number;
	b0: number;
	b1: number;
	b2: number;
};

export type KWeightingCoefficients = {
	highPass: BiquadCoefficients;
	preFilter: BiquadCoefficients;
};

/**
 * Computes ITU-R BS.1770-4 K-weighting two-stage biquad filter coefficients.
 * Uses exact ITU-R BS.1770-4 Table 1/2 constants at 48 kHz and bilinear transform
 * of the analog prototype for arbitrary sample rates.
 */
export function computeKWeightingCoefficients(
	sampleRate: number,
): KWeightingCoefficients {
	if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
		throw new Error(`Expected positive finite sample rate, got ${sampleRate}.`);
	}

	if (Math.round(sampleRate) === 48_000) {
		return {
			highPass: {
				a1: -1.99004745483398,
				a2: 0.99007225036621,
				b0: 1.0,
				b1: -2.0,
				b2: 1.0,
			},
			preFilter: {
				a1: -1.69065929318241,
				a2: 0.73248077421585,
				b0: 1.53512485958697,
				b1: -2.69169618940638,
				b2: 1.19839281085285,
			},
		};
	}

	// Stage 1: Acoustic head model high-shelf pre-filter.
	const db = 3.999843853973347;
	const f0Shelf = 1681.974450955533;
	const qShelf = 0.7071752369554196;
	const kShelf = Math.tan((Math.PI * f0Shelf) / sampleRate);
	const vh = 10 ** (db / 20);
	const vb = vh ** 0.4996667741545416;
	const a0Shelf = 1 + kShelf / qShelf + kShelf * kShelf;

	const preFilter: BiquadCoefficients = {
		a1: (2 * (kShelf * kShelf - 1)) / a0Shelf,
		a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0Shelf,
		b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
		b1: (2 * (kShelf * kShelf - vh)) / a0Shelf,
		b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
	};

	// Stage 2: RLB high-pass weighting filter.
	const f0Hp = 38.13547087602444;
	const qHp = 0.5003270373238773;
	const kHp = Math.tan((Math.PI * f0Hp) / sampleRate);
	const a0Hp = 1 + kHp / qHp + kHp * kHp;

	const highPass: BiquadCoefficients = {
		a1: (2 * (kHp * kHp - 1)) / a0Hp,
		a2: (1 - kHp / qHp + kHp * kHp) / a0Hp,
		b0: 1 / a0Hp,
		b1: -2 / a0Hp,
		b2: 1 / a0Hp,
	};

	return { highPass, preFilter };
}

/** ITU-R BS.1770-4 channel weighting factors G_i. */
export function bs1770ChannelWeights(channelCount: number): number[] {
	if (channelCount <= 0) {
		return [];
	}
	if (channelCount === 1) {
		return [1.0];
	}
	if (channelCount === 2) {
		return [1.0, 1.0];
	}
	if (channelCount === 3) {
		return [1.0, 1.0, 1.0];
	}
	if (channelCount === 4) {
		return [1.0, 1.0, 1.41, 1.41];
	}
	if (channelCount === 5) {
		return [1.0, 1.0, 1.0, 1.41, 1.41];
	}
	// 5.1 layout: L, R, C, LFE (excluded = 0), Ls, Rs; any extra channels weighted 1.0.
	const weights = [1.0, 1.0, 1.0, 0.0, 1.41, 1.41];
	while (weights.length < channelCount) {
		weights.push(1.0);
	}
	return weights;
}

export function powerToLufs(power: number): number {
	if (!Number.isFinite(power) || power <= 0) {
		return -Infinity;
	}
	return -0.691 + 10 * Math.log10(power);
}

/** Applies BS.1770-4 two-stage gating (-70 LUFS absolute, -10 LU relative) to 400 ms block powers. */
export function computeGatedIntegratedLufs(
	blockPowers: readonly number[],
): number {
	const aboveAbsolute: number[] = [];
	for (const power of blockPowers) {
		if (powerToLufs(power) > BS1770_ABSOLUTE_GATE_LUFS) {
			aboveAbsolute.push(power);
		}
	}
	if (aboveAbsolute.length === 0) {
		return -Infinity;
	}

	let absSum = 0;
	for (const power of aboveAbsolute) {
		absSum += power;
	}
	const relativeThreshold =
		powerToLufs(absSum / aboveAbsolute.length) + BS1770_RELATIVE_GATE_LU;

	let relSum = 0;
	let relCount = 0;
	for (const power of aboveAbsolute) {
		if (powerToLufs(power) > relativeThreshold) {
			relSum += power;
			relCount++;
		}
	}
	if (relCount === 0) {
		return -Infinity;
	}

	return powerToLufs(relSum / relCount);
}

type BiquadState = {
	z1: number;
	z2: number;
};

function runBiquadSample(
	x: number,
	coeff: BiquadCoefficients,
	state: BiquadState,
): number {
	const y = coeff.b0 * x + state.z1;
	state.z1 = coeff.b1 * x - coeff.a1 * y + state.z2;
	state.z2 = coeff.b2 * x - coeff.a2 * y;
	return y;
}

export type LoudnessMeasurement = {
	blockCount: number;
	integratedLufs: number;
	samplePeakDbfs: number;
	samplePeakLinear: number;
	sampleRate: number;
	totalFrames: number;
};

/**
 * Streaming ITU-R BS.1770-4 integrated loudness & sample-peak analyzer.
 * Accepts arbitrary chunk sizes (e.g. 5-second streaming windows) with O(1) memory per chunk
 * beyond one number per 100 ms hop.
 */
export class StreamingBs1770Meter {
	private readonly sampleRate: number;
	private readonly channelCount: number;
	private readonly weights: number[];
	private readonly coeffs: KWeightingCoefficients;
	private readonly preStates: BiquadState[];
	private readonly hpStates: BiquadState[];
	private readonly hopFrames: number;
	private readonly subBlockWindow = [0, 0, 0, 0];
	private subBlockCount = 0;
	private subBlockIndex = 0;
	private currentHopEnergy = 0;
	private currentHopFrames = 0;
	private totalWeightedEnergy = 0;
	private totalFrames = 0;
	private samplePeakLinear = 0;
	private readonly blockPowers: number[] = [];

	constructor(sampleRate: number, channelCount: number) {
		if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
			throw new Error(
				`Expected positive finite sample rate, got ${sampleRate}.`,
			);
		}
		if (!Number.isInteger(channelCount) || channelCount <= 0) {
			throw new Error(
				`Expected positive integer channel count, got ${channelCount}.`,
			);
		}
		this.sampleRate = sampleRate;
		this.channelCount = channelCount;
		this.weights = bs1770ChannelWeights(channelCount);
		this.coeffs = computeKWeightingCoefficients(sampleRate);
		this.preStates = Array.from({ length: channelCount }, () => ({
			z1: 0,
			z2: 0,
		}));
		this.hpStates = Array.from({ length: channelCount }, () => ({
			z1: 0,
			z2: 0,
		}));
		this.hopFrames = Math.max(1, Math.round(sampleRate * 0.1));
	}

	/** Feeds planar PCM channel arrays into the streaming analyzer. */
	push(channels: readonly Float32Array[], frameCount?: number): void {
		if (channels.length === 0) {
			return;
		}

		const activeChannels = Math.min(channels.length, this.channelCount);
		let frames = frameCount ?? channels[0].length;
		for (let ch = 0; ch < activeChannels; ch++) {
			frames = Math.min(frames, channels[ch].length);
		}
		if (frames <= 0) {
			return;
		}

		const { preFilter, highPass } = this.coeffs;

		for (let i = 0; i < frames; i++) {
			let frameWeightedSquare = 0;

			for (let ch = 0; ch < activeChannels; ch++) {
				const sample = channels[ch][i];
				const absSample = Math.abs(sample);
				if (absSample > this.samplePeakLinear) {
					this.samplePeakLinear = absSample;
				}

				const weight = this.weights[ch];
				if (weight === 0) {
					continue;
				}

				const s1 = runBiquadSample(sample, preFilter, this.preStates[ch]);
				const s2 = runBiquadSample(s1, highPass, this.hpStates[ch]);
				frameWeightedSquare += weight * s2 * s2;
			}

			this.currentHopEnergy += frameWeightedSquare;
			this.totalWeightedEnergy += frameWeightedSquare;
			this.currentHopFrames++;
			this.totalFrames++;

			if (this.currentHopFrames >= this.hopFrames) {
				const hopMeanSquare = this.currentHopEnergy / this.hopFrames;
				this.subBlockWindow[this.subBlockIndex] = hopMeanSquare;
				this.subBlockIndex = (this.subBlockIndex + 1) & 3;
				this.subBlockCount++;

				if (this.subBlockCount >= 4) {
					const blockPower =
						(this.subBlockWindow[0] +
							this.subBlockWindow[1] +
							this.subBlockWindow[2] +
							this.subBlockWindow[3]) *
						0.25;
					this.blockPowers.push(blockPower);
				}

				this.currentHopEnergy = 0;
				this.currentHopFrames = 0;
			}
		}
	}

	finalize(): LoudnessMeasurement {
		let integratedLufs = computeGatedIntegratedLufs(this.blockPowers);

		// Fallback for signals shorter than one full 400 ms gating block.
		if (this.blockPowers.length === 0 && this.totalFrames > 0) {
			const fallbackPower = this.totalWeightedEnergy / this.totalFrames;
			const fallbackLufs = powerToLufs(fallbackPower);
			integratedLufs =
				fallbackLufs > BS1770_ABSOLUTE_GATE_LUFS ? fallbackLufs : -Infinity;
		}

		return {
			blockCount: this.blockPowers.length,
			integratedLufs,
			samplePeakDbfs: linearToDb(this.samplePeakLinear),
			samplePeakLinear: this.samplePeakLinear,
			sampleRate: this.sampleRate,
			totalFrames: this.totalFrames,
		};
	}
}

export type LoudnessNormalizationPlan = {
	achievedLufs: number;
	achievedPeakDbfs: number;
	appliedGainDb: number;
	appliedGainLinear: number;
	clampedByCeiling: boolean;
	measuredLufs: number;
	measuredPeakDbfs: number;
	peakCeilingDbfs: number;
	presetId: LoudnessPresetId;
	requestedGainDb: number;
	targetLufs: number | null;
};

/**
 * Computes ceiling-clamped linear gain for a measured loudness & sample peak.
 * Never introduces a hidden limiter and never lets sample peak exceed peakCeilingDbfs (-1 dBFS).
 */
export function calculateLoudnessNormalization(
	measurement: Pick<LoudnessMeasurement, "integratedLufs" | "samplePeakDbfs">,
	presetId: LoudnessPresetId,
): LoudnessNormalizationPlan {
	const preset = getLoudnessPreset(presetId);
	const measuredLufs = measurement.integratedLufs;
	const measuredPeakDbfs = measurement.samplePeakDbfs;
	const peakCeilingDbfs = preset.ceilingDbfs;

	if (preset.mode === "off" || !Number.isFinite(measuredPeakDbfs)) {
		return {
			achievedLufs: measuredLufs,
			achievedPeakDbfs: measuredPeakDbfs,
			appliedGainDb: 0,
			appliedGainLinear: 1,
			clampedByCeiling: false,
			measuredLufs,
			measuredPeakDbfs,
			peakCeilingDbfs,
			presetId: preset.id,
			requestedGainDb: 0,
			targetLufs: preset.targetLufs,
		};
	}

	const maxAllowedGainDb = peakCeilingDbfs - measuredPeakDbfs;

	if (preset.mode === "peak") {
		const appliedGainDb = maxAllowedGainDb;
		return {
			achievedLufs: Number.isFinite(measuredLufs)
				? measuredLufs + appliedGainDb
				: -Infinity,
			achievedPeakDbfs: measuredPeakDbfs + appliedGainDb,
			appliedGainDb,
			appliedGainLinear: dbToLinear(appliedGainDb),
			clampedByCeiling: false,
			measuredLufs,
			measuredPeakDbfs,
			peakCeilingDbfs,
			presetId: preset.id,
			requestedGainDb: appliedGainDb,
			targetLufs: null,
		};
	}

	const targetLufs = preset.targetLufs as number;
	if (!Number.isFinite(measuredLufs)) {
		const appliedGainDb = Math.min(0, maxAllowedGainDb);
		return {
			achievedLufs: -Infinity,
			achievedPeakDbfs: measuredPeakDbfs + appliedGainDb,
			appliedGainDb,
			appliedGainLinear: dbToLinear(appliedGainDb),
			clampedByCeiling: appliedGainDb < 0,
			measuredLufs,
			measuredPeakDbfs,
			peakCeilingDbfs,
			presetId: preset.id,
			requestedGainDb: 0,
			targetLufs,
		};
	}

	const requestedGainDb = targetLufs - measuredLufs;
	const clampedByCeiling = requestedGainDb > maxAllowedGainDb + 1e-6;
	const appliedGainDb = clampedByCeiling ? maxAllowedGainDb : requestedGainDb;

	return {
		achievedLufs: measuredLufs + appliedGainDb,
		achievedPeakDbfs: measuredPeakDbfs + appliedGainDb,
		appliedGainDb,
		appliedGainLinear: dbToLinear(appliedGainDb),
		clampedByCeiling,
		measuredLufs,
		measuredPeakDbfs,
		peakCeilingDbfs,
		presetId: preset.id,
		requestedGainDb,
		targetLufs,
	};
}
