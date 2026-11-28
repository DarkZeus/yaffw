import { useEffect, useState } from "react";
import type { ActiveMediaAssetCleanupScope } from "../../media-work/scopes/active-media-asset-cleanup-scope";
import { createMsePreview } from "./create-mse-preview";

type PreviewSource = {
	url: string;
	waitForFragment?: ReturnType<typeof createMsePreview>["waitForFragment"];
	canResyncTo?: ReturnType<typeof createMsePreview>["canResyncTo"];
};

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
	const codec = asset.tracks.video[0]?.codec;
	const audioCodec = asset.tracks.audio[0]?.codec;

	useEffect(() => {
		if (!video) return;
		const nativeUrl = URL.createObjectURL(file);
		let mse: ReturnType<typeof createMsePreview> | undefined;
		if (
			/^avc[13]\./i.test(codec ?? "") &&
			(!includeAudio || !audioCodec || /^mp4a\.40\./i.test(audioCodec)) &&
			typeof MediaSource !== "undefined" &&
			typeof Worker !== "undefined" &&
			MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`)
		) {
			try {
				mse = createMsePreview({ file, includeAudio });
			} catch {
				// The original file URL is immediately available as a fallback.
			}
		}

		let disposed = false;
		function dispose() {
			disposed = true;
			mse?.close();
			URL.revokeObjectURL(nativeUrl);
		}
		const registration = cleanupScope?.registerCleanup(dispose);
		if (!disposed) {
			setPreview(
				mse
					? {
							url: mse.url,
							waitForFragment: mse.waitForFragment,
							canResyncTo: mse.canResyncTo,
						}
					: { url: nativeUrl },
			);
			if (mse && video) {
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
			}
		}
		return registration?.dispose ?? dispose;
	}, [audioCodec, cleanupScope, codec, file, includeAudio, video]);

	return preview;
}
