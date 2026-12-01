export type CrossfadeCurveKind = "equal-power" | "linear" | "dip-to-silence";

export type FadeShapeKind = "equal-power" | "linear";

/**
 * Evaluates a fade-in/out gain multiplier for normalized progress `t` in `[0, 1]`.
 * For fade-in, pass `t = 0 -> 1`; for fade-out, pass `1 - t` (`1 -> 0`).
 */
export function evaluateFadeGain(t: number, curve: FadeShapeKind): number {
	const clamped = Math.max(0, Math.min(1, t));
	if (curve === "equal-power") {
		return Math.sin((clamped * Math.PI) / 2);
	}
	return clamped;
}

/**
 * Evaluates outgoing and incoming gains across a seam crossfade at normalized
 * progress `t` in `[0, 1]`.
 */
export function evaluateCrossfadeGains(
	t: number,
	curve: CrossfadeCurveKind,
): { outGain: number; inGain: number } {
	const clamped = Math.max(0, Math.min(1, t));
	if (curve === "equal-power") {
		const angle = (clamped * Math.PI) / 2;
		return {
			outGain: Math.cos(angle),
			inGain: Math.sin(angle),
		};
	}
	if (curve === "linear") {
		return {
			outGain: 1 - clamped,
			inGain: clamped,
		};
	}
	// dip-to-silence: outgoing fades to 0 in first half [0, 0.5], incoming fades from 0 in second half [0.5, 1]
	if (clamped <= 0.5) {
		const p = clamped * 2; // 0 -> 1
		return {
			outGain: Math.cos((p * Math.PI) / 2),
			inGain: 0,
		};
	}
	const p = (clamped - 0.5) * 2; // 0 -> 1
	return {
		outGain: 0,
		inGain: Math.sin((p * Math.PI) / 2),
	};
}

/**
 * Standard equal-power stereo pan law matching Web Audio `StereoPannerNode` for stereo signals.
 * Given stereo input `(L, R)` and `pan` in `[-1, 1]`:
 *   - pan <= 0: mixes right into left as pan moves left
 *   - pan > 0:  mixes left into right as pan moves right
 */
export function applyStereoPanSample(
	left: number,
	right: number,
	pan: number,
): [number, number] {
	const p = Math.max(-1, Math.min(1, pan));
	if (Math.abs(p) < 1e-6) {
		return [left, right];
	}
	if (p <= 0) {
		const x = p + 1; // 0 at L100, 1 at C
		const gainL = Math.cos((x * Math.PI) / 2);
		const gainR = Math.sin((x * Math.PI) / 2);
		return [left + right * gainL, right * gainR];
	}
	const x = p; // 0 at C, 1 at R100
	const gainL = Math.cos((x * Math.PI) / 2);
	const gainR = Math.sin((x * Math.PI) / 2);
	return [left * gainL, right + left * gainR];
}

/**
 * Generates SVG polyline points (in `0..100` viewBox coordinates) for rendering a crossfade curve.
 */
export function crossfadeSvgPoints(
	direction: "out" | "in",
	curve: CrossfadeCurveKind,
	width = 100,
	height = 100,
	padX = 0,
	padY = 4,
): string {
	const steps = 32;
	const innerW = width - padX * 2;
	const innerH = height - padY * 2;
	const points: string[] = [];
	for (let i = 0; i <= steps; i += 1) {
		const t = i / steps;
		const { outGain, inGain } = evaluateCrossfadeGains(t, curve);
		const value = direction === "out" ? outGain : inGain;
		const px = padX + t * innerW;
		const py = padY + (1 - value) * innerH;
		points.push(`${px.toFixed(1)},${py.toFixed(1)}`);
	}
	return points.join(" ");
}
