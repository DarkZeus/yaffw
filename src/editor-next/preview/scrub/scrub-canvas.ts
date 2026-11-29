export type ScrubCanvas = HTMLCanvasElement | OffscreenCanvas;
export type ScrubFrameImage = ScrubCanvas | ImageBitmap;

export function createScrubCanvas(width: number, height: number): ScrubCanvas {
	if (typeof OffscreenCanvas !== "undefined") {
		return new OffscreenCanvas(width, height);
	}
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas;
}

export function isImageBitmap(value: unknown): value is ImageBitmap {
	return (
		typeof value === "object" &&
		value !== null &&
		"close" in value &&
		typeof (value as { close?: unknown }).close === "function" &&
		!("getContext" in value)
	);
}

export function closeScrubFrameImage(image: ScrubFrameImage) {
	if (isImageBitmap(image)) {
		image.close();
		return;
	}
	image.width = 0;
	image.height = 0;
}
