import { useEffect, useState } from "react";
import type { ActiveMediaAssetCleanupScope } from "../../media-work/scopes/active-media-asset-cleanup-scope";
import { createMsePreview } from "./create-mse-preview";

type PreviewSource = {
	url: string;
	waitForFragment?: ReturnType<typeof createMsePreview>["waitForFragment"];
	canResyncTo?: ReturnType<typeof createMsePreview>["canResyncTo"];
};

const ISOBMFF_LEADING_BOX_TYPES = new Set([
	"free",
	"mdat",
	"moov",
	"skip",
	"wide",
]);

/**
 * Checks whether the leading bytes of a file match an MP4 container rather than
 * QuickTime (`qt  `) or another container such as Matroska/WebM. Prevents the
 * MP4-only MSE worker from starting and swapping `<video src>` mid-playback on
 * non-MP4 files that happen to carry AVC/AAC streams.
 */
export function isMp4ContainerHeader(bytes: Uint8Array): boolean {
	if (bytes.byteLength < 8) {
		return false;
	}
	const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
	if (boxType === "ftyp") {
		if (bytes.byteLength < 12) {
			return false;
		}
		const majorBrand = String.fromCharCode(
			bytes[8],
			bytes[9],
			bytes[10],
			bytes[11],
		);
		return majorBrand !== "qt  ";
	}
	return ISOBMFF_LEADING_BOX_TYPES.has(boxType);
}

async function isMp4Blob(file: Blob): Promise<boolean> {
	if (typeof file.slice !== "function") {
		return false;
	}
	const head = file.slice(0, 12);
	if (typeof head.arrayBuffer !== "function") {
		return false;
	}
	try {
		return isMp4ContainerHeader(new Uint8Array(await head.arrayBuffer()));
	} catch {
		return false;
	}
}

export function usePreviewVideoSource({
	asset,
	cleanupScope,
	file,
	includeAudio = true,
	video,
}: {
	asset: {
		tracks: {
			video: readonly { codec?: string }[];
			audio: readonly { codec?: string }[];
		};
	};
	cleanupScope?: ActiveMediaAssetCleanupScope;
	file: Blob;
	includeAudio?: boolean;
	video: HTMLVideoElement | null;
}) {
	const [preview, setPreview] = useState<PreviewSource>({
		url: "",
	});
	const hasVideoTrack = asset.tracks.video.length > 0;
	const codec = asset.tracks.video[0]?.codec;
	const audioCodec = asset.tracks.audio[0]?.codec;

	useEffect(() => {
		if (!hasVideoTrack || !video) {
			setPreview((current) => (current.url ? { url: "" } : current));
			return;
		}
		const nativeUrl = URL.createObjectURL(file);
		let mse: ReturnType<typeof createMsePreview> | undefined;
		let disposed = false;
		function dispose() {
			disposed = true;
			mse?.close();
			URL.revokeObjectURL(nativeUrl);
		}
		const registration = cleanupScope?.registerCleanup(dispose);
		const canUseMse =
			/^avc[13]\./i.test(codec ?? "") &&
			(!includeAudio || !audioCodec || /^mp4a\.40\./i.test(audioCodec)) &&
			typeof MediaSource !== "undefined" &&
			typeof Worker !== "undefined" &&
			MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`);

		const startNative = () => {
			if (!disposed) {
				setPreview({ url: nativeUrl });
			}
		};

		if (!canUseMse) {
			startNative();
		} else {
			// Clear any previous revoked/closed URL while probing the container header.
			setPreview((current) => (current.url ? { url: "" } : current));
			void isMp4Blob(file).then((isMp4) => {
				if (disposed) return;
				if (!isMp4) {
					startNative();
					return;
				}
				try {
					mse = createMsePreview({ file, includeAudio });
				} catch {
					startNative();
					return;
				}
				if (disposed) {
					mse.close();
					return;
				}
				setPreview({
					url: mse.url,
					waitForFragment: mse.waitForFragment,
					canResyncTo: mse.canResyncTo,
				});
				const fallback = (error: unknown) => {
					if (disposed) return;
					console.warn(
						"MSE preview unavailable; falling back to direct file.",
						error,
					);
					mse?.close();
					setPreview({ url: nativeUrl });
				};
				void mse.play(video).catch(fallback);
			});
		}
		return registration?.dispose ?? dispose;
	}, [
		audioCodec,
		cleanupScope,
		codec,
		file,
		hasVideoTrack,
		includeAudio,
		video,
	]);

	return preview;
}
