import { describe, expect, it } from "vitest";
import { planDefaultExportCapability } from "./export-capability";
import { createDefaultOutputSettings } from "./model";
import {
	type BrowserLocalOutputSupport,
	formatOutputCodec,
	getOutputResolutionChoices,
	isOutputSettings,
	resolveOutputAudioProfile,
	resolveOutputPlan,
	resolveOutputQuality,
	resolveOutputResolution,
	resolveOutputVideoProfile,
} from "./output-settings";
import { evaluateRuntimeSupport } from "./runtime-capabilities";

describe("Output settings resolution choices", () => {
	it("offers Preserve source and aspect-correct downscales below the active source dimensions", () => {
		expect(
			getOutputResolutionChoices({
				tracks: {
					audio: [],
					video: [
						{
							height: 2160,
							id: "video-1",
							kind: "video",
							width: 3840,
						},
					],
				},
			}),
		).toEqual([
			{
				label: "Preserve source (3840x2160)",
				setting: { kind: "preserve-source" },
			},
			{
				label: "2560x1440",
				setting: { height: 1440, kind: "target-dimensions", width: 2560 },
			},
			{
				label: "1920x1080",
				setting: { height: 1080, kind: "target-dimensions", width: 1920 },
			},
			{
				label: "1280x720",
				setting: { height: 720, kind: "target-dimensions", width: 1280 },
			},
			{
				label: "854x480",
				setting: { height: 480, kind: "target-dimensions", width: 854 },
			},
			{
				label: "640x360",
				setting: { height: 360, kind: "target-dimensions", width: 640 },
			},
		]);
	});

	it("offers short-edge portrait downscale choices for vertical video", () => {
		expect(
			getOutputResolutionChoices({
				tracks: {
					audio: [],
					video: [
						{
							height: 1920,
							id: "video-1",
							kind: "video",
							width: 1080,
						},
					],
				},
			}),
		).toEqual([
			{
				label: "Preserve source (1080x1920)",
				setting: { kind: "preserve-source" },
			},
			{
				label: "720x1280",
				setting: { height: 1280, kind: "target-dimensions", width: 720 },
			},
			{
				label: "480x854",
				setting: { height: 854, kind: "target-dimensions", width: 480 },
			},
			{
				label: "360x640",
				setting: { height: 640, kind: "target-dimensions", width: 360 },
			},
		]);
	});

	it("rejects target dimensions that would upscale the active source", () => {
		expect(
			resolveOutputResolution({
				asset: {
					tracks: {
						audio: [],
						video: [
							{
								height: 720,
								id: "video-1",
								kind: "video",
								width: 1280,
							},
						],
					},
				},
				setting: {
					height: 1080,
					kind: "target-dimensions",
					width: 1920,
				},
			}),
		).toEqual({
			error:
				"Target output dimensions must be positive whole pixels no larger than the active source resolution.",
			kind: "invalid",
		});
	});
});

describe("Output settings video profile resolution", () => {
	it("replaces an incompatible preserved source codec in documented order", () => {
		const outputSettings = createDefaultOutputSettings();
		outputSettings.container = {
			container: "webm",
			kind: "documented-container",
		};
		outputSettings.videoCodec = { kind: "preserve-source" };

		const result = resolveOutputVideoProfile({
			asset: {
				tracks: {
					audio: [],
					video: [{ codec: "avc", id: "video-1", kind: "video" }],
				},
			},
			outputSettings,
			support,
		});

		expect(result).toMatchObject({
			automaticReplacement: {
				requestedCodec: "avc",
				videoCodec: "vp9",
			},
			container: { id: "webm" },
			kind: "resolved",
			videoCodec: "vp9",
		});
	});

	it("rejects an explicit incompatible documented video codec without auto-replacing", () => {
		const outputSettings = createDefaultOutputSettings();
		outputSettings.container = {
			container: "webm",
			kind: "documented-container",
		};
		outputSettings.videoCodec = {
			codec: "avc",
			kind: "documented-codec",
		};

		expect(
			resolveOutputVideoProfile({
				asset: {
					tracks: {
						audio: [],
						video: [{ codec: "vp9", id: "video-1", kind: "video" }],
					},
				},
				outputSettings,
				support,
			}),
		).toEqual({
			error:
				"No documented video codec can satisfy the selected WebM container.",
			kind: "invalid",
		});
	});

	it.each([
		["avc1.640028", "mp4", "avc"],
		["avc3.640028", "mp4", "avc"],
		[" H264 ", "mp4", "avc"],
		["hvc1.1.6.L93.B0", "mp4", "hevc"],
		["hev1.1.6.L93.B0", "mp4", "hevc"],
		["h265", "mp4", "hevc"],
		["vp09.00.10.08", "webm", "vp9"],
		["vp08.00.10.08", "webm", "vp8"],
		["av01.0.04M.08", "webm", "av1"],
		["apch", "mp4", "prores"],
	])(
		"normalizes video codec string %s to %s in %s",
		(rawCodec, container, expectedCodec) => {
			const outputSettings = createDefaultOutputSettings();
			outputSettings.container = { container, kind: "documented-container" };
			outputSettings.videoCodec = { kind: "preserve-source" };

			expect(
				resolveOutputVideoProfile({
					asset: {
						tracks: {
							audio: [],
							video: [{ codec: rawCodec, id: "video-1", kind: "video" }],
						},
					},
					outputSettings,
					support,
				}),
			).toMatchObject({
				kind: "resolved",
				videoCodec: expectedCodec,
			});
		},
	);

	it("rejects a container that has no documented compatible video codec", () => {
		const outputSettings = createDefaultOutputSettings();
		outputSettings.container = {
			container: "empty",
			kind: "documented-container",
		};
		outputSettings.videoCodec = { kind: "preserve-source" };

		expect(
			resolveOutputVideoProfile({
				asset: {
					tracks: {
						audio: [],
						video: [{ codec: "avc", id: "video-1", kind: "video" }],
					},
				},
				outputSettings,
				support: {
					containers: [
						{
							audioCodecs: [],
							fileExtension: ".empty",
							id: "empty",
							label: "Empty",
							mimeType: "video/empty",
							videoCodecs: [],
						},
					],
				},
			}),
		).toEqual({
			error:
				"No documented video codec can satisfy the selected Empty container.",
			kind: "invalid",
		});
	});
});

describe("Output settings generated audio mix resolution", () => {
	it("preserves the first included source audio track codec", () => {
		const outputSettings = createDefaultOutputSettings();
		outputSettings.container = {
			container: "webm",
			kind: "documented-container",
		};
		outputSettings.audioCodec = { kind: "preserve-source" };

		expect(
			resolveOutputAudioProfile({
				asset: {
					tracks: {
						audio: [
							{ codec: "aac", id: "audio-1", kind: "audio" },
							{ codec: "opus", id: "audio-2", kind: "audio" },
						],
						video: [],
					},
				},
				audioMix: {
					finalPeakGuardDb: -1,
					outputChannels: 2,
					tracks: {
						"audio-1": {
							channelMode: "preserve",
							include: false,
							trackId: "audio-1",
							volumePercent: 100,
						},
						"audio-2": {
							channelMode: "preserve",
							include: true,
							trackId: "audio-2",
							volumePercent: 100,
						},
					},
				},
				outputSettings,
				support,
			}),
		).toMatchObject({
			audioCodec: "opus",
			includedTrackCount: 1,
			kind: "resolved",
		});
	});

	it.each([
		[" MP4A.40.2 ", "aac"],
		["mp4a.6b", "mp3"],
		["mp4a.69", "mp3"],
		["ac-3", "ac3"],
		["ec-3", "eac3"],
		["dtsc", "dts"],
		["mlpa", "truehd"],
	])(
		"normalizes audio codec string %s to %s without misclassifying MP3 in MP4",
		(rawCodec, expectedCodec) => {
			const outputSettings = createDefaultOutputSettings();
			outputSettings.container = {
				container: "mp4",
				kind: "documented-container",
			};
			outputSettings.audioCodec = { kind: "preserve-source" };

			expect(
				resolveOutputAudioProfile({
					asset: {
						tracks: {
							audio: [{ codec: rawCodec, id: "audio-1", kind: "audio" }],
							video: [],
						},
					},
					audioMix: includedSingleAudioMix,
					outputSettings,
					support,
				}),
			).toMatchObject({
				audioCodec: expectedCodec,
				includedTrackCount: 1,
				kind: "resolved",
			});
		},
	);

	it("replaces an incompatible preserved codec in documented order", () => {
		const outputSettings = createDefaultOutputSettings();
		outputSettings.container = {
			container: "webm",
			kind: "documented-container",
		};
		outputSettings.audioCodec = { kind: "preserve-source" };

		expect(
			resolveOutputAudioProfile({
				asset: singleAacAudioAsset,
				audioMix: includedSingleAudioMix,
				outputSettings,
				support,
			}),
		).toMatchObject({
			audioCodec: "opus",
			automaticReplacement: {
				audioCodec: "opus",
				requestedCodec: "aac",
			},
			kind: "resolved",
		});
	});

	it("rejects an explicit incompatible documented audio codec without auto-replacing", () => {
		const outputSettings = createDefaultOutputSettings();
		outputSettings.container = {
			container: "webm",
			kind: "documented-container",
		};
		outputSettings.audioCodec = {
			codec: "aac",
			kind: "documented-codec",
		};

		expect(
			resolveOutputAudioProfile({
				asset: singleAacAudioAsset,
				audioMix: includedSingleAudioMix,
				outputSettings,
				support,
			}),
		).toEqual({
			error:
				"No documented audio codec can satisfy the selected WebM container.",
			kind: "invalid",
		});
	});

	it("plans no output audio track when every source audio track is excluded", () => {
		expect(
			resolveOutputAudioProfile({
				asset: singleAacAudioAsset,
				audioMix: {
					...includedSingleAudioMix,
					tracks: {
						"audio-1": {
							...includedSingleAudioMix.tracks["audio-1"],
							include: false,
						},
					},
				},
				outputSettings: createDefaultOutputSettings(),
				support,
			}),
		).toMatchObject({
			audioCodec: undefined,
			includedTrackCount: 0,
			kind: "resolved",
		});
	});
});

describe("resolveOutputQuality", () => {
	it("accepts preserve-source, documented subjective quality, and positive whole-number bitrates", () => {
		expect(
			resolveOutputQuality({
				mediaKind: "video",
				setting: { kind: "preserve-source" },
			}),
		).toEqual({ kind: "preserve-source" });
		expect(
			resolveOutputQuality({
				mediaKind: "video",
				setting: { kind: "subjective-quality", quality: "high" },
			}),
		).toEqual({ kind: "subjective-quality", quality: "high" });
		expect(
			resolveOutputQuality({
				mediaKind: "audio",
				setting: { bitrateBps: 192_000, kind: "custom-bitrate" },
			}),
		).toEqual({ bitrateBps: 192_000, kind: "custom-bitrate" });
	});

	it("rejects undocumented subjective qualities and non-positive or non-integer bitrates", () => {
		expect(
			resolveOutputQuality({
				mediaKind: "video",
				setting: {
					kind: "subjective-quality",
					quality: "ultra" as never,
				},
			}),
		).toEqual({
			error: "Select a documented Mediabunny Subjective quality for video.",
			kind: "invalid",
		});

		for (const bitrateBps of [0, -128_000, 128_000.5, Number.NaN, Infinity]) {
			expect(
				resolveOutputQuality({
					mediaKind: "audio",
					setting: { bitrateBps, kind: "custom-bitrate" },
				}),
			).toEqual({
				error:
					"Enter a positive whole-number audio bitrate in bits per second.",
				kind: "invalid",
			});
		}
	});
});

describe("isOutputSettings", () => {
	it("accepts valid default and fully customized output settings", () => {
		expect(isOutputSettings(createDefaultOutputSettings())).toBe(true);
		expect(
			isOutputSettings({
				audioCodec: { kind: "no-audio" },
				audioQuality: { bitrateBps: 128_000, kind: "custom-bitrate" },
				container: { container: "webm", kind: "documented-container" },
				resolution: { height: 720, kind: "target-dimensions", width: 1280 },
				videoCodec: { codec: "vp9", kind: "documented-codec" },
				videoQuality: { kind: "subjective-quality", quality: "very-high" },
			}),
		).toBe(true);
	});

	it.each([
		["null", null],
		["array", []],
		[
			"empty container id",
			{ container: { container: "", kind: "documented-container" } },
		],
		[
			"empty video codec",
			{ videoCodec: { codec: "", kind: "documented-codec" } },
		],
		["unknown audio codec kind", { audioCodec: { kind: "unknown" } }],
		[
			"non-integer resolution",
			{
				resolution: { height: 720.5, kind: "target-dimensions", width: 1280 },
			},
		],
		[
			"zero resolution width",
			{ resolution: { height: 720, kind: "target-dimensions", width: 0 } },
		],
		[
			"invalid video subjective quality",
			{ videoQuality: { kind: "subjective-quality", quality: "ultra" } },
		],
		[
			"non-positive audio bitrate",
			{ audioQuality: { bitrateBps: 0, kind: "custom-bitrate" } },
		],
		["missing fields", { container: { kind: "default-output-profile" } }],
	])("rejects malformed input (%s)", (_label, override) => {
		const candidate =
			override && typeof override === "object" && !Array.isArray(override)
				? "missing" === _label.split(" ")[0]
					? override
					: { ...createDefaultOutputSettings(), ...override }
				: override;
		expect(isOutputSettings(candidate)).toBe(false);
	});
});

describe("planDefaultExportCapability and codec labels", () => {
	const runtime = evaluateRuntimeSupport({
		audioDecoder: true,
		audioEncoder: true,
		fileApi: true,
		mediaSource: true,
		objectUrl: true,
		offlineAudioContext: true,
		videoDecoder: true,
		videoEncoder: true,
	});

	it("distinguishes copy-eligible full-file export from forced video re-encodes", () => {
		const asset = {
			durationUs: 10_000_000,
			tracks: {
				audio: [{ codec: "aac", id: "audio-1", kind: "audio" as const }],
				video: [
					{
						codec: "avc1.640028",
						height: 1080,
						id: "video-1",
						kind: "video" as const,
						width: 1920,
					},
				],
			},
		};
		const fullSelection = { endUs: 10_000_000, startUs: 0 };

		const defaultSettings = createDefaultOutputSettings();
		const copyReview = planDefaultExportCapability({
			asset,
			output: resolveOutputPlan({
				asset,
				audioMix: includedSingleAudioMix,
				outputSettings: defaultSettings,
				support,
			}),
			outputSettings: defaultSettings,
			runtime,
			selection: fullSelection,
		});
		expect(copyReview).toMatchObject({
			method: { key: "fast" },
			plannedOutput: { label: "MP4 / H.264 video / AAC audio" },
			supported: true,
		});

		const webmSettings = {
			...defaultSettings,
			container: { container: "webm", kind: "documented-container" as const },
			videoCodec: { codec: "vp9", kind: "documented-codec" as const },
			audioCodec: { codec: "opus", kind: "documented-codec" as const },
		};
		const transcodeReview = planDefaultExportCapability({
			asset,
			output: resolveOutputPlan({
				asset,
				audioMix: includedSingleAudioMix,
				outputSettings: webmSettings,
				support,
			}),
			outputSettings: webmSettings,
			runtime,
			selection: fullSelection,
		});
		expect(transcodeReview).toMatchObject({
			method: { key: "re-encode" },
			plannedOutput: { label: "WebM / VP9 video / Opus audio" },
			supported: true,
		});
		expect(formatOutputCodec("avc")).toBe("H.264");
		expect(formatOutputCodec("hevc")).toBe("H.265");
		expect(formatOutputCodec("opus")).toBe("Opus");
		expect(formatOutputCodec("ac-3")).toBe("AC-3");
		expect(formatOutputCodec("pcm-s16")).toBe("PCM 16-bit");
		expect(formatOutputCodec("pcm-s24")).toBe("PCM 24-bit");
		expect(formatOutputCodec("pcm-f32")).toBe("PCM 32-bit float");
		expect(formatOutputCodec(null)).toBe("Audio only");
	});

	it("defaults audio-only Cut assets to M4A (AAC) with videoCodec=null and supports all 6 audio-only containers", () => {
		const defaultSettings = createDefaultOutputSettings(audioOnlyWavAsset);
		const planResult = resolveOutputPlan({
			asset: audioOnlyWavAsset,
			audioMix: includedSingleAudioMix,
			outputSettings: defaultSettings,
			support,
		});
		expect(planResult).toMatchObject({
			kind: "resolved",
			plan: {
				audioCodec: "aac",
				container: { id: "m4a", fileExtension: ".m4a", mimeType: "audio/mp4" },
				includedAudioTrackCount: 1,
				resolution: undefined,
				videoCodec: null,
			},
		});

		const review = planDefaultExportCapability({
			asset: audioOnlyWavAsset,
			output: planResult,
			outputSettings: defaultSettings,
			runtime,
			selection: { endUs: 10_000_000, startUs: 0 },
		});
		expect(review).toMatchObject({
			method: { key: "re-encode" },
			plannedOutput: {
				audioCodec: "aac",
				container: "m4a",
				label: "M4A / AAC audio",
				videoCodec: null,
			},
			supported: true,
		});

		for (const [container, expectedCodec] of [
			["m4a", "aac"],
			["wav", "pcm-s16"],
			["mp3", "mp3"],
			["flac", "flac"],
			["ogg", "opus"],
			["adts", "aac"],
		] as const) {
			const settings = {
				...defaultSettings,
				container: { container, kind: "documented-container" as const },
			};
			const resolved = resolveOutputPlan({
				asset: audioOnlyWavAsset,
				audioMix: includedSingleAudioMix,
				outputSettings: settings,
				support,
			});
			expect(resolved).toMatchObject({
				kind: "resolved",
				plan: {
					audioCodec: expectedCodec,
					container: { id: container },
					videoCodec: null,
				},
			});
		}

		// Audio-only assets cannot target a video container.
		expect(
			resolveOutputPlan({
				asset: audioOnlyWavAsset,
				audioMix: includedSingleAudioMix,
				outputSettings: {
					...defaultSettings,
					container: { container: "mp4", kind: "documented-container" },
				},
				support,
			}),
		).toMatchObject({
			kind: "invalid",
		});
	});

	it("allows video Cut sessions to extract audio to any audio-only container when audio is included", () => {
		const videoWithAudio = {
			durationUs: 10_000_000,
			tracks: singleAacAudioAsset.tracks,
		};
		const wavSettings = {
			...createDefaultOutputSettings(),
			container: { container: "wav", kind: "documented-container" as const },
			resolution: {
				height: 720,
				kind: "target-dimensions" as const,
				width: 1280,
			},
		};
		const resolved = resolveOutputPlan({
			asset: videoWithAudio,
			audioMix: includedSingleAudioMix,
			outputSettings: wavSettings,
			support,
		});
		expect(resolved).toMatchObject({
			kind: "resolved",
			plan: {
				audioCodec: "pcm-s16",
				container: { id: "wav" },
				includedAudioTrackCount: 1,
				resolution: undefined,
				videoCodec: null,
			},
		});

		// Reject No audio on audio-only container.
		expect(
			resolveOutputPlan({
				asset: videoWithAudio,
				audioMix: includedSingleAudioMix,
				outputSettings: {
					...wavSettings,
					audioCodec: { kind: "no-audio" },
				},
				support,
			}),
		).toMatchObject({ kind: "invalid" });

		// Reject when every source audio track is excluded on audio-only container.
		expect(
			resolveOutputPlan({
				asset: videoWithAudio,
				audioMix: {
					...includedSingleAudioMix,
					tracks: {
						"audio-1": {
							...includedSingleAudioMix.tracks["audio-1"],
							include: false,
						},
					},
				},
				outputSettings: wavSettings,
				support,
			}),
		).toMatchObject({ kind: "invalid" });
	});
});

const singleAacAudioAsset = {
	tracks: {
		audio: [{ codec: "aac", id: "audio-1", kind: "audio" as const }],
		video: [{ codec: "avc", id: "video-1", kind: "video" as const }],
	},
};

const audioOnlyWavAsset = {
	durationUs: 10_000_000,
	tracks: {
		audio: [
			{
				channels: 2,
				codec: "pcm-s16",
				id: "audio-1",
				kind: "audio" as const,
				sampleRate: 48_000,
			},
		],
		video: [],
	},
};

const includedSingleAudioMix = {
	finalPeakGuardDb: -1,
	outputChannels: 2 as const,
	tracks: {
		"audio-1": {
			channelMode: "preserve" as const,
			include: true,
			trackId: "audio-1",
			volumePercent: 100,
		},
	},
};

const support = {
	containers: [
		{
			audioCodecs: [
				"aac",
				"opus",
				"mp3",
				"flac",
				"ac3",
				"eac3",
				"dts",
				"truehd",
			],
			fileExtension: ".mp4",
			id: "mp4",
			label: "MP4",
			mimeType: "video/mp4",
			videoCodecs: ["avc", "hevc", "vp9", "prores"],
		},
		{
			audioCodecs: ["opus", "vorbis"],
			fileExtension: ".webm",
			id: "webm",
			label: "WebM",
			mimeType: "video/webm",
			videoCodecs: ["vp9", "av1", "vp8"],
		},
		{
			audioCodecs: ["aac"],
			fileExtension: ".m4a",
			id: "m4a",
			label: "M4A",
			mimeType: "audio/mp4",
			videoCodecs: [],
		},
		{
			audioCodecs: ["pcm-s16", "pcm-s24", "pcm-f32"],
			fileExtension: ".wav",
			id: "wav",
			label: "WAV",
			mimeType: "audio/wav",
			videoCodecs: [],
		},
		{
			audioCodecs: ["mp3"],
			fileExtension: ".mp3",
			id: "mp3",
			label: "MP3",
			mimeType: "audio/mpeg",
			videoCodecs: [],
		},
		{
			audioCodecs: ["flac"],
			fileExtension: ".flac",
			id: "flac",
			label: "FLAC",
			mimeType: "audio/flac",
			videoCodecs: [],
		},
		{
			audioCodecs: ["opus"],
			fileExtension: ".ogg",
			id: "ogg",
			label: "OGG",
			mimeType: "audio/ogg",
			videoCodecs: [],
		},
		{
			audioCodecs: ["aac"],
			fileExtension: ".aac",
			id: "adts",
			label: "AAC (ADTS)",
			mimeType: "audio/aac",
			videoCodecs: [],
		},
	],
} satisfies BrowserLocalOutputSupport;
