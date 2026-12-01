/**
 * Shared dBFS metering scale, zone boundaries, and clip detection used across
 * Cut's `PreviewLevelMeter` and Audio's compact / vertical stereo peak meters.
 */

export const METER_CLIP_THRESHOLD_DBFS = -0.05;
export const METER_ZONE_YELLOW_DB = -20;
export const METER_ZONE_RED_DB = -9;
export const METER_CEILING_DB = 0;

export const COMPACT_METER_FLOOR_DB = -60;

export function isDbfsClipped(dbfs: number): boolean {
	return Number.isFinite(dbfs) && dbfs >= METER_CLIP_THRESHOLD_DBFS;
}

export function normalizeDbfsToRatio(
	dbfs: number,
	floorDb = COMPACT_METER_FLOOR_DB,
	ceilingDb = METER_CEILING_DB,
): number {
	if (!Number.isFinite(dbfs) || dbfs <= floorDb) return 0;
	if (dbfs >= ceilingDb) return 1;
	const span = ceilingDb - floorDb;
	if (span <= 0) return 0;
	return (dbfs - floorDb) / span;
}
