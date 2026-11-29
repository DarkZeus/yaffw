import {
	type ReactNode,
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { ReadyMediaAsset } from "@/editor-core/model";
import type {
	LivePreviewMeteringClock,
	LivePreviewMeteringState,
} from "./preview-metering-live";
import { useLivePreviewMetering } from "./use-live-preview-metering";

export type PreviewMeteringSource = LivePreviewMeteringClock & {
	retryTrack: (trackId: string) => void;
};

type PreviewMeteringDisplay = LivePreviewMeteringState & {
	controlled: true;
	retryTrack?: (trackId: string) => void;
};

type RegisterPreviewMeteringSource = (
	source: PreviewMeteringSource,
) => () => void;

type RegisterPreviewMeteringConsumer = () => () => void;

const PreviewMeteringSourceContext =
	createContext<RegisterPreviewMeteringSource | null>(null);
const PreviewMeteringConsumerContext =
	createContext<RegisterPreviewMeteringConsumer | null>(null);
const PreviewMeteringDisplayContext =
	createContext<PreviewMeteringDisplay | null>(null);

export function PreviewMeteringProvider({
	asset,
	children,
}: {
	asset: ReadyMediaAsset;
	children: ReactNode;
}) {
	const [source, setSource] = useState<PreviewMeteringSource | null>(null);
	const [consumerCount, setConsumerCount] = useState(0);
	const knownTrackIds = useMemo(
		() => asset.tracks.audio.map((track) => track.id),
		[asset.tracks.audio],
	);
	const meteringState = useLivePreviewMetering({
		clock: source,
		enabled: consumerCount > 0,
		knownTrackIds,
	});
	const sourceRef = useRef(source);
	const trackStatesRef = useRef(meteringState.trackStates);
	sourceRef.current = source;
	trackStatesRef.current = meteringState.trackStates;
	const registerSource = useCallback<RegisterPreviewMeteringSource>(
		(nextSource) => {
			setSource(nextSource);

			return () => {
				setSource((currentSource) =>
					currentSource === nextSource ? null : currentSource,
				);
			};
		},
		[],
	);
	const registerConsumer = useCallback<RegisterPreviewMeteringConsumer>(() => {
		setConsumerCount((count) => count + 1);

		return () => {
			setConsumerCount((count) => Math.max(0, count - 1));
		};
	}, []);
	const retryUnavailableTrack = useCallback((trackId: string) => {
		const track = trackStatesRef.current[trackId];
		if (track?.status !== "unavailable" || track.retryStatus !== "available") {
			return;
		}

		sourceRef.current?.retryTrack(trackId);
	}, []);
	const display = useMemo<PreviewMeteringDisplay>(
		() => ({
			...meteringState,
			controlled: true,
			retryTrack: source ? retryUnavailableTrack : undefined,
		}),
		[meteringState, retryUnavailableTrack, source],
	);

	return (
		<PreviewMeteringSourceContext.Provider value={registerSource}>
			<PreviewMeteringConsumerContext.Provider value={registerConsumer}>
				<PreviewMeteringDisplayContext.Provider value={display}>
					{children}
				</PreviewMeteringDisplayContext.Provider>
			</PreviewMeteringConsumerContext.Provider>
		</PreviewMeteringSourceContext.Provider>
	);
}

export function usePreviewMeteringSource(source: PreviewMeteringSource) {
	const registerSource = useContext(PreviewMeteringSourceContext);

	useEffect(() => {
		if (!registerSource) {
			return;
		}

		return registerSource(source);
	}, [registerSource, source]);
}

export function usePreviewMeteringDisplay(): PreviewMeteringDisplay | null {
	const registerConsumer = useContext(PreviewMeteringConsumerContext);
	const display = useContext(PreviewMeteringDisplayContext);

	useEffect(() => {
		if (!registerConsumer) {
			return;
		}

		return registerConsumer();
	}, [registerConsumer]);

	return display;
}
