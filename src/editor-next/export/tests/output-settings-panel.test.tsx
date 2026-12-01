/* @vitest-environment jsdom */
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createDefaultOutputSettings,
	type ReadyMediaAsset,
} from "@/editor-core/model";
import { ExportInspectorPanel } from "../inspector/export-inspector";
import { OutputSettingsPanel } from "../inspector/output-settings-panel";
import {
	EXPORT_PRESET_STORAGE_KEY,
	readExportPresetDocument,
} from "../presets/export-preset-store";

const asset: ReadyMediaAsset = {
	durationUs: 1_000_000,
	frameTiming: {
		analysis: null,
		fps: 30,
		frameDurationUs: 33_333,
		reason: "No frame timing sample.",
		source: "estimated",
	},
	id: "test-asset",
	label: "clip.mp4",
	provenance: { fileName: "clip.mp4", mimeType: "video/mp4", sizeBytes: 1024 },
	tracks: {
		audio: [],
		video: [
			{ codec: "avc", height: 1080, id: "video-1", kind: "video", width: 1920 },
		],
	},
};

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function click(name: string | RegExp, container = document.body) {
	fireEvent.click(within(container).getByRole("button", { name }));
}

function openOutputSettings() {
	const onApply = vi.fn(() => true);
	render(
		<OutputSettingsPanel
			asset={asset}
			audioMix={{ finalPeakGuardDb: -1, outputChannels: 2, tracks: {} }}
			exportRunning={false}
			onApplyOutputSettings={onApply}
			outputSettings={createDefaultOutputSettings()}
		/>,
	);
	click("Output settings");
	return onApply;
}

function saveNewPreset(name: string) {
	fireEvent.change(screen.getByLabelText("Export preset name"), {
		target: { value: name },
	});
	click("Save preset");
}

function readPresets() {
	return readExportPresetDocument(window.localStorage).userPresets;
}

describe("Export preset confirmations in Output settings", () => {
	it("saves a new name and requires confirmation for both overwrite paths", () => {
		const onApply = openOutputSettings();
		click("Presets");
		saveNewPreset("  Web sharing  ");
		const original = readPresets();
		expect(original.map((preset) => preset.name)).toEqual(["Web sharing"]);
		expect(screen.getByText("Web sharing saved.")).toBeTruthy();
		fireEvent.change(screen.getByLabelText("Container"), {
			target: { value: "webm" },
		});

		click("Update");
		expect(readPresets()).toEqual(original);
		const updateConfirmation = screen.getByRole("dialog", {
			name: "Overwrite Export preset",
		});
		click("Cancel", updateConfirmation);
		expect(readPresets()).toEqual(original);

		click("Save preset");
		const saveConfirmation = screen.getByRole("dialog", {
			name: "Overwrite Export preset",
		});
		click("Overwrite", saveConfirmation);
		expect(readPresets()).toEqual([
			expect.objectContaining({
				name: "Web sharing",
				outputSettings: expect.objectContaining({
					container: { container: "webm", kind: "documented-container" },
				}),
			}),
		]);
		expect(screen.getByText("Web sharing updated.")).toBeTruthy();
		expect(onApply).not.toHaveBeenCalled();
	});

	it("preserves the selected preset when deletion fails and supports retry", () => {
		openOutputSettings();
		click("Presets");
		saveNewPreset("Web sharing");
		const original = readPresets();
		click("Delete selected Export preset");
		expect(readPresets()).toEqual(original);
		const confirm = () =>
			screen.getByRole("dialog", { name: "Delete Export preset" });
		click("Cancel", confirm());
		expect(readPresets()).toEqual(original);
		click("Delete selected Export preset");
		vi.spyOn(window.localStorage, "setItem").mockImplementationOnce(() => {
			throw new Error("Quota exceeded");
		});
		click("Delete", confirm());
		expect(readPresets()).toEqual(original);
		expect(screen.getByRole("alert").textContent).toBe(
			"The Export preset could not be deleted.",
		);
		expect(
			screen.getByRole<HTMLOptionElement>("option", { name: "Web sharing" })
				.selected,
		).toBe(true);

		click("Delete selected Export preset");
		click("Delete", confirm());
		expect(readPresets()).toEqual([]);
		expect(screen.queryByRole("option", { name: "Web sharing" })).toBeNull();
		expect(screen.getByText("Web sharing deleted.")).toBeTruthy();
	});

	it("loads a saved preset into the draft and applies it only on Apply", () => {
		const onApply = openOutputSettings();
		fireEvent.change(screen.getByLabelText("Container"), {
			target: { value: "webm" },
		});
		click("Presets");
		saveNewPreset("Web sharing");
		fireEvent.change(screen.getByLabelText("Container"), {
			target: { value: "default-output-profile" },
		});
		click("Load");
		expect(screen.getByLabelText<HTMLSelectElement>("Container").value).toBe(
			"webm",
		);
		expect(onApply).not.toHaveBeenCalled();
		click("Apply");
		expect(onApply).toHaveBeenCalledExactlyOnceWith(
			readPresets()[0].outputSettings,
		);
	});

	it("reports unreadable stored presets and preserves the original data", () => {
		const unsupported = '{"version":2,"userPresets":[]}';
		window.localStorage.setItem(EXPORT_PRESET_STORAGE_KEY, unsupported);
		openOutputSettings();
		click("Presets");
		expect(screen.getByRole("alert").textContent).toContain(
			"could not be read",
		);
		saveNewPreset("Web sharing");
		expect(screen.getByRole("alert").textContent).toContain(
			"could not be read",
		);
		expect(window.localStorage.getItem(EXPORT_PRESET_STORAGE_KEY)).toBe(
			unsupported,
		);
	});
});

describe("Output settings draft transaction", () => {
	it("resets to the applied opening snapshot and discards edits on dismissal", () => {
		const applied = createDefaultOutputSettings();
		applied.videoQuality = { kind: "subjective-quality", quality: "high" };
		const onApply = vi.fn(() => true);
		render(
			<OutputSettingsPanel
				asset={asset}
				audioMix={{ finalPeakGuardDb: -1, outputChannels: 2, tracks: {} }}
				exportRunning={false}
				onApplyOutputSettings={onApply}
				outputSettings={applied}
			/>,
		);
		click("Output settings");
		fireEvent.click(screen.getByRole("tab", { name: "Video" }));
		const quality = screen.getByLabelText<HTMLSelectElement>("Video quality");
		expect(quality.value).toBe("high");
		fireEvent.change(quality, { target: { value: "low" } });
		click("Reset");
		expect(
			screen.getByRole("dialog", { name: "Output settings" }),
		).toBeTruthy();
		expect(quality.value).toBe("high");
		fireEvent.change(quality, { target: { value: "medium" } });
		click("Cancel");
		click("Output settings");
		fireEvent.click(screen.getByRole("tab", { name: "Video" }));
		expect(
			screen.getByLabelText<HTMLSelectElement>("Video quality").value,
		).toBe("high");
		expect(onApply).not.toHaveBeenCalled();
	});

	it("commits the same draft at most once before the dialog closes", () => {
		const onApply = openOutputSettings();
		const apply = screen.getByRole<HTMLButtonElement>("button", {
			name: "Apply",
		});
		act(() => {
			apply.click();
			apply.click();
		});
		expect(onApply).toHaveBeenCalledTimes(1);
	});

	it("blocks invalid drafts and preserves a draft when the session rejects Apply", () => {
		const onApply = openOutputSettings();
		fireEvent.click(screen.getByRole("tab", { name: "Video" }));
		fireEvent.change(screen.getByLabelText("Video quality"), {
			target: { value: "custom-bitrate" },
		});
		const bitrate = screen.getByLabelText<HTMLInputElement>(
			"Custom video quality bitrate in Mbps",
		);
		fireEvent.change(bitrate, { target: { value: "" } });
		const apply = screen.getByRole<HTMLButtonElement>("button", {
			name: "Apply",
		});
		expect(apply.disabled).toBe(true);
		fireEvent.click(apply);
		expect(onApply).not.toHaveBeenCalled();

		fireEvent.change(bitrate, { target: { value: "3" } });
		onApply.mockReturnValueOnce(false);
		fireEvent.click(apply);
		expect(
			screen.getByRole("dialog", { name: "Output settings" }),
		).toBeTruthy();
		expect(bitrate.value).toBe("3");
		expect(window.localStorage.getItem(EXPORT_PRESET_STORAGE_KEY)).toBeNull();
		fireEvent.click(apply);
		expect(
			readExportPresetDocument(window.localStorage).lastUsedSettings
				?.videoQuality,
		).toEqual({ kind: "custom-bitrate", bitrateBps: 3_000_000 });
	});

	it("keeps an invalid audio bitrate editable and blocks Apply with No audio selected", () => {
		const onApply = openOutputSettings();
		fireEvent.click(screen.getByRole("tab", { name: "Audio" }));
		fireEvent.change(screen.getByLabelText("Audio quality"), {
			target: { value: "custom-bitrate" },
		});
		const bitrate = screen.getByLabelText<HTMLInputElement>(
			"Custom audio bitrate in Kbps",
		);
		fireEvent.change(bitrate, { target: { value: "" } });
		fireEvent.change(screen.getByLabelText("Audio codec"), {
			target: { value: "no-audio" },
		});
		const apply = screen.getByRole<HTMLButtonElement>("button", {
			name: "Apply",
		});
		expect(apply.disabled).toBe(true);
		expect(bitrate.disabled).toBe(false);
		expect(onApply).not.toHaveBeenCalled();
		fireEvent.change(bitrate, { target: { value: "192" } });
		expect(apply.disabled).toBe(false);
	});

	it("auto-replaces an explicit incompatible codec when switching containers", () => {
		openOutputSettings();
		fireEvent.click(screen.getByRole("tab", { name: "Video" }));
		fireEvent.change(screen.getByLabelText("Video codec"), {
			target: { value: "avc" },
		});
		fireEvent.click(screen.getByRole("tab", { name: "General" }));
		fireEvent.change(screen.getByLabelText("Container"), {
			target: { value: "webm" },
		});
		expect(
			screen.getByText(/H\.264 is not supported in WebM\. VP9 was selected/i),
		).toBeTruthy();
		fireEvent.click(screen.getByRole("tab", { name: "Video" }));
		expect(screen.getByLabelText<HTMLSelectElement>("Video codec").value).toBe(
			"vp9",
		);
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled,
		).toBe(false);
	});
});

describe("Audio-only Output settings and Export review UX", () => {
	const audioOnlyAsset: ReadyMediaAsset = {
		durationUs: 2_000_000,
		frameTiming: {
			analysis: null,
			fps: 30,
			frameDurationUs: 33_333,
			reason: "Audio-only media asset.",
			source: "estimated",
		},
		id: "audio-only-asset",
		label: "voice.wav",
		provenance: {
			fileName: "voice.wav",
			mimeType: "audio/wav",
			sizeBytes: 4096,
		},
		tracks: {
			audio: [
				{
					channels: 2,
					codec: "pcm-s16",
					id: "audio-1",
					kind: "audio",
					sampleRate: 48_000,
				},
			],
			video: [],
		},
	};

	const videoWithAudioAsset: ReadyMediaAsset = {
		...asset,
		tracks: {
			audio: [
				{
					channels: 2,
					codec: "aac",
					id: "audio-1",
					kind: "audio",
					sampleRate: 48_000,
				},
			],
			video: asset.tracks.video,
		},
	};

	const includedAudioMix = {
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

	it("disables Video tab and exposes all 6 audio-only formats for audio-only assets", () => {
		const onApply = vi.fn(() => true);
		render(
			<OutputSettingsPanel
				asset={audioOnlyAsset}
				audioMix={includedAudioMix}
				exportRunning={false}
				onApplyOutputSettings={onApply}
				outputSettings={createDefaultOutputSettings(audioOnlyAsset)}
			/>,
		);
		click("Output settings");

		const videoTab = screen.getByRole("tab", { name: "Video" });
		expect(videoTab.getAttribute("aria-disabled")).toBe("true");
		const containerSelect =
			screen.getByLabelText<HTMLSelectElement>("Container");
		const optionValues = Array.from(containerSelect.options).map(
			(option) => option.value,
		);
		expect(optionValues).toEqual([
			"default-output-profile",
			"m4a",
			"wav",
			"mp3",
			"flac",
			"ogg",
			"adts",
		]);
		expect(containerSelect.options[0]?.textContent).toBe(
			"Default output profile (M4A)",
		);

		fireEvent.change(containerSelect, { target: { value: "wav" } });
		fireEvent.click(screen.getByRole("tab", { name: "Audio" }));
		const audioCodecSelect =
			screen.getByLabelText<HTMLSelectElement>("Audio codec");
		const codecValues = Array.from(audioCodecSelect.options).map(
			(option) => option.value,
		);
		expect(codecValues).toContain("pcm-s16");
		expect(codecValues).toContain("pcm-s24");
		expect(codecValues).toContain("pcm-f32");
		expect(codecValues).not.toContain("no-audio");
		expect(
			screen.getByText(/Lossless and uncompressed PCM codecs ignore bitrate/i),
		).toBeTruthy();

		click("Apply");
		expect(onApply).toHaveBeenCalledOnce();
	});

	it("supports video-to-audio extraction by selecting an audio-only container and auto-re-enabling audio", () => {
		const onApply = vi.fn(() => true);
		const noAudioSettings = createDefaultOutputSettings(videoWithAudioAsset);
		noAudioSettings.audioCodec = { kind: "no-audio" };

		render(
			<OutputSettingsPanel
				asset={videoWithAudioAsset}
				audioMix={includedAudioMix}
				exportRunning={false}
				onApplyOutputSettings={onApply}
				outputSettings={noAudioSettings}
			/>,
		);
		click("Output settings");

		fireEvent.change(screen.getByLabelText("Container"), {
			target: { value: "mp3" },
		});
		expect(
			screen.getByRole("tab", { name: "Video" }).getAttribute("aria-disabled"),
		).toBe("true");
		expect(
			screen.getByText(/Audio export was re-enabled automatically/i),
		).toBeTruthy();
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled,
		).toBe(false);

		click("Apply");
		expect(onApply).toHaveBeenCalledOnce();
	});

	it("renders audio-only Export review and Generated media summary without video fields or Unknown codec", () => {
		const settings = createDefaultOutputSettings(audioOnlyAsset);
		render(
			<ExportInspectorPanel
				asset={audioOnlyAsset}
				audioMix={includedAudioMix}
				exportState={{
					delivered: false,
					generatedMedia: {
						assetId: audioOnlyAsset.id,
						createdAtMs: 1,
						fileName: "voice-export.m4a",
						id: "gen-1",
						mimeType: "audio/mp4",
						outputSettings: settings,
						resolvedOutput: {
							audioCodec: "aac",
							audioQuality: { kind: "preserve-source" },
							container: {
								fileExtension: ".m4a",
								id: "m4a",
								label: "M4A (AAC)",
								mimeType: "audio/mp4",
							},
							includedAudioTrackCount: 1,
							videoCodec: null,
							videoQuality: { kind: "preserve-source" },
						},
						selection: { endUs: 2_000_000, startUs: 0 },
						sizeBytes: 24_000,
					},
					job: {
						cancellation: "available",
						id: "job-1",
						progress: { completedRatio: 1, phase: "finalizing" },
					},
					status: "succeeded",
				}}
				onApplyOutputSettings={() => true}
				onCancelExport={() => {}}
				onDownloadGeneratedMedia={() => true}
				onStartExport={() => {}}
				outputSettings={settings}
				runtime={{
					capabilities: {
						audioDecoder: true,
						audioEncoder: true,
						fileApi: true,
						mediaSource: true,
						objectUrl: true,
						offlineAudioContext: true,
						videoDecoder: true,
						videoEncoder: true,
					},
					missing: [],
					supported: true,
				}}
				selection={{ endUs: 2_000_000, startUs: 0 }}
			/>,
		);

		expect(screen.queryByText("Resolution")).toBeNull();
		expect(screen.queryByText("Video quality")).toBeNull();
		expect(screen.getByLabelText("Generated media output").textContent).toBe(
			"M4A (AAC) · AAC · 24.0 KB",
		);
	});
});
