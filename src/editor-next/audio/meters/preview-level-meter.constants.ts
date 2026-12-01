import {
	METER_CEILING_DB,
	METER_ZONE_RED_DB,
	METER_ZONE_YELLOW_DB,
} from "@/editor-timeline";
import type {
	PreviewLevelMeterVisualRange,
	PreviewLevelMeterZone,
} from "../types/preview-level-meter.types";

export const previewPeakMeterVisualRange = {
	ceilingDb: METER_CEILING_DB,
	floorDb: -90,
} satisfies PreviewLevelMeterVisualRange;

export const previewPeakMeterZones = [
	{
		className: "bg-emerald-500/80",
		fromDb: -90,
		id: "green",
		label: "Green",
		toDb: METER_ZONE_YELLOW_DB,
	},
	{
		className: "bg-yellow-400/85",
		fromDb: METER_ZONE_YELLOW_DB,
		id: "yellow",
		label: "Yellow",
		toDb: METER_ZONE_RED_DB,
	},
	{
		className: "bg-red-500/85",
		fromDb: METER_ZONE_RED_DB,
		id: "red",
		label: "Red",
		toDb: METER_CEILING_DB,
	},
] satisfies PreviewLevelMeterZone[];
