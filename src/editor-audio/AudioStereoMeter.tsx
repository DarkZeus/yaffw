import {
	COMPACT_METER_FLOOR_DB,
	METER_CEILING_DB,
	isDbfsClipped,
	normalizeDbfsToRatio,
} from "@/editor-timeline";
import { formatDb } from "./format";

export type StereoPeakPair = readonly [number, number];

function MeterChannelBar({
	dbfs,
	orientation,
}: {
	dbfs: number;
	orientation: "horizontal" | "vertical";
}) {
	const ratio = normalizeDbfsToRatio(
		dbfs,
		COMPACT_METER_FLOOR_DB,
		METER_CEILING_DB,
	);
	const clipped = isDbfsClipped(dbfs);
	const coverScale = Math.max(0, 1 - ratio);
	return (
		<span className="audio-meter-bar" data-orientation={orientation}>
			<span
				className="audio-meter-cover"
				style={{
					transform:
						orientation === "vertical"
							? `scaleY(${coverScale})`
							: `scaleX(${coverScale})`,
				}}
			/>
			{clipped && <span className="audio-meter-clip" />}
		</span>
	);
}

export function AudioStereoMeter({
	peaks,
	label,
	orientation = "horizontal",
}: {
	peaks: StereoPeakPair | undefined;
	label?: string;
	orientation?: "horizontal" | "vertical";
}) {
	const [left, right] = peaks ?? [
		Number.NEGATIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	];
	return (
		<span
			className="audio-stereo-meter"
			data-orientation={orientation}
			role={label ? "meter" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			aria-valuemin={label ? COMPACT_METER_FLOOR_DB : undefined}
			aria-valuemax={label ? METER_CEILING_DB : undefined}
			aria-valuenow={
				label
					? Number.isFinite(Math.max(left, right))
						? Math.round(Math.max(left, right) * 10) / 10
						: COMPACT_METER_FLOOR_DB
					: undefined
			}
		>
			<MeterChannelBar dbfs={left} orientation={orientation} />
			<MeterChannelBar dbfs={right} orientation={orientation} />
		</span>
	);
}

export function AudioMasterMeterStrip({
	peaks,
}: {
	peaks: StereoPeakPair | undefined;
}) {
	const [left, right] = peaks ?? [
		Number.NEGATIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	];
	const maxDb = Math.max(left, right);
	const clipped = isDbfsClipped(maxDb);
	return (
		<div
			className="audio-master-meter-wrap"
			title="Master stereo peak level (dBFS)"
		>
			<span className="audio-master-meter-label">Master</span>
			<AudioStereoMeter peaks={peaks} label="Master stereo level meter" />
			<span
				className="audio-master-meter-readout"
				data-clip={clipped ? "true" : undefined}
			>
				{Number.isFinite(maxDb) && maxDb > COMPACT_METER_FLOOR_DB
					? formatDb(maxDb, 1)
					: "−∞"}
			</span>
		</div>
	);
}
