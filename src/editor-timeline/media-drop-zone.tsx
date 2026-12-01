import { AlertCircle, FileCheck, Loader2, Upload } from "lucide-react";
import type { DragEvent, ReactNode } from "react";
import { cn } from "@/lib/utils";

export type MediaDropZoneState =
	| "idle"
	| "accepted"
	| "rejected"
	| "unverified";

export type MediaDropZoneProps = {
	title: string;
	description?: string | null;
	prompt: string;
	rejectedHint?: string;
	supportedFormats?: readonly string[];
	dragState: MediaDropZoneState;
	busy?: boolean;
	disabled?: boolean;
	headingLevel?: "h2" | "h3";
	/** Optional custom file input rendered inside a `<label>` drop surface (used by Cut). */
	fileInput?: ReactNode;
	inputHtmlFor?: string;
	/** Click handler when rendering as a `<button>` drop surface (used by Audio). */
	onClick?: () => void;
	onDragOver?: (event: DragEvent<HTMLElement>) => void;
	onDragLeave?: () => void;
	onDrop?: (event: DragEvent<HTMLElement>) => void;
	dropZoneTestId?: string;
	/** Optional footer below the drop surface (e.g. Insert Cut selection, status/error alerts). */
	footer?: ReactNode;
};

/**
 * Shared `.cinema-import` media drop surface used by both Cut and Audio empty states.
 */
export function MediaDropZone({
	title,
	description,
	prompt,
	rejectedHint,
	supportedFormats,
	dragState,
	busy = false,
	disabled = false,
	headingLevel = "h2",
	fileInput,
	inputHtmlFor,
	onClick,
	onDragOver,
	onDragLeave,
	onDrop,
	dropZoneTestId,
	footer,
}: MediaDropZoneProps) {
	const HeadingTag = headingLevel;
	const SubHeadingTag = headingLevel === "h2" ? "h3" : "h4";

	const surfaceClassName = cn(
		"relative grid min-h-48 w-full cursor-pointer overflow-hidden rounded-md border border-dashed border-workbench-border-strong bg-workbench-hover px-6 py-8 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-workbench-focus has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-workbench-focus",
		dragState === "accepted" &&
			"border-solid border-workbench-selected bg-workbench-selected/5",
		dragState === "rejected" &&
			"border-solid border-destructive bg-destructive/10",
		busy && "cursor-wait border-solid bg-workbench-disabled/25",
		!busy &&
			dragState === "idle" &&
			"hover:border-workbench-selected/70 hover:bg-workbench-hover/25",
	);

	const innerContent = (
		<div className="grid justify-items-start gap-4">
			<div
				className={cn(
					"grid size-9 place-items-center text-muted-foreground transition-[color,transform] duration-200",
					dragState === "rejected" && "text-destructive",
					dragState === "accepted" && "scale-[1.04] text-workbench-selected",
					busy && "text-workbench-selected",
				)}
			>
				{dragState === "rejected" ? (
					<AlertCircle aria-hidden="true" className="size-6" />
				) : dragState === "accepted" ? (
					<FileCheck aria-hidden="true" className="size-6" />
				) : busy ? (
					<Loader2 aria-hidden="true" className="size-6 animate-spin" />
				) : (
					<Upload aria-hidden="true" className="size-6" />
				)}
			</div>

			<div className="space-y-1.5">
				<SubHeadingTag
					aria-live="polite"
					className={cn(
						"text-sm font-semibold tracking-[-0.01em] transition-colors duration-200",
						dragState === "rejected" && "text-destructive",
						(dragState === "accepted" || busy) && "text-workbench-selected",
					)}
				>
					{prompt}
				</SubHeadingTag>
				{dragState === "rejected" && rejectedHint && (
					<p className="text-xs leading-5 text-muted-foreground">
						{rejectedHint}
					</p>
				)}
			</div>

			{!busy && supportedFormats && supportedFormats.length > 0 ? (
				<p className="text-[9px] font-medium tracking-[0.08em] text-muted-foreground tabular-nums">
					{supportedFormats.join("  ·  ")}
				</p>
			) : null}
		</div>
	);

	return (
		<div
			className="cinema-import"
			onDragOver={onDragOver}
			onDragLeave={onDragLeave}
			onDrop={onDrop}
		>
			<div className="flex w-full max-w-xl flex-col gap-8">
				<header className="grid max-w-xl gap-3 text-left">
					<HeadingTag className="text-3xl font-medium tracking-[-0.03em] sm:text-4xl">
						{title}
					</HeadingTag>
					{description && (
						<p className="text-xs leading-5 text-muted-foreground">
							{description}
						</p>
					)}
				</header>

				{fileInput ? (
					<label
						aria-disabled={disabled}
						aria-busy={busy}
						className={surfaceClassName}
						data-testid={dropZoneTestId}
						htmlFor={inputHtmlFor}
					>
						{fileInput}
						{innerContent}
					</label>
				) : (
					<button
						type="button"
						disabled={disabled || busy}
						aria-busy={busy}
						data-dragging={dragState === "accepted" ? "true" : undefined}
						data-testid={dropZoneTestId}
						className={surfaceClassName}
						onClick={onClick}
					>
						{innerContent}
					</button>
				)}

				{footer}
			</div>
		</div>
	);
}
