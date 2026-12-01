import { LocateFixed } from "lucide-react";
import { type RefObject, memo, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type UsePlayheadFollowOptions = {
	scrollContainerRef: RefObject<HTMLElement | null>;
	headerWidthPx: number;
	playheadPx: number;
	playing: boolean;
	followEnabled: boolean;
	suspendedRef?: RefObject<boolean>;
};

/**
 * Keeps the playhead horizontally centered when `followEnabled` is active, or
 * softly scrolled into view during playback when follow is off. Stands down
 * while the user is actively dragging/scrubbing the playhead.
 */
export function usePlayheadFollow({
	scrollContainerRef,
	headerWidthPx,
	playheadPx,
	playing,
	followEnabled,
	suspendedRef,
}: UsePlayheadFollowOptions): void {
	useEffect(() => {
		const el = scrollContainerRef.current;
		if (!el || suspendedRef?.current) return;
		const visible = el.clientWidth - headerWidthPx;
		if (visible <= 0) return;
		if (followEnabled) {
			el.scrollLeft = Math.max(0, playheadPx - visible / 2);
			return;
		}
		if (!playing) return;
		if (
			playheadPx < el.scrollLeft ||
			playheadPx > el.scrollLeft + visible - 48
		) {
			el.scrollLeft = Math.max(0, playheadPx - visible * 0.15);
		}
	}, [
		followEnabled,
		headerWidthPx,
		playheadPx,
		playing,
		scrollContainerRef,
		suspendedRef,
	]);
}

export const PlayheadCenterButton = memo(function PlayheadCenterButton({
	pressed,
	onToggle,
	className,
}: {
	pressed: boolean;
	onToggle: () => void;
	className?: string;
}) {
	return (
		<Button
			aria-label="Keep playhead centered"
			aria-pressed={pressed}
			className={cn(
				"cinema-toggle-button inline-flex size-8 rounded border-workbench-border bg-workbench-viewer text-muted-foreground hover:bg-workbench-hover hover:text-foreground sm:size-7",
				className,
			)}
			onClick={onToggle}
			size="icon"
			title="Keep playhead centered"
			type="button"
			variant="outline"
		>
			<LocateFixed className="size-3.5" data-icon="inline-start" />
		</Button>
	);
});
