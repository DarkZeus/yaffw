import { describe, expect, it } from "vitest";
import { isMp4ContainerHeader } from "../mse/use-preview-video-source";

function bytesFromAscii(prefix: number[], text: string): Uint8Array {
	return Uint8Array.from([
		...prefix,
		...Array.from(text, (char) => char.charCodeAt(0)),
	]);
}

describe("isMp4ContainerHeader", () => {
	it("accepts standard MP4 ftyp headers", () => {
		expect(
			isMp4ContainerHeader(bytesFromAscii([0, 0, 0, 24], "ftypisom")),
		).toBe(true);
		expect(
			isMp4ContainerHeader(bytesFromAscii([0, 0, 0, 24], "ftypmp42")),
		).toBe(true);
	});

	it("rejects QuickTime MOV ftyp headers", () => {
		expect(
			isMp4ContainerHeader(bytesFromAscii([0, 0, 0, 20], "ftypqt  ")),
		).toBe(false);
	});

	it("rejects Matroska/WebM EBML headers and other non-MP4 containers", () => {
		const ebml = Uint8Array.from([
			0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f,
		]);
		expect(isMp4ContainerHeader(ebml)).toBe(false);
		expect(
			isMp4ContainerHeader(bytesFromAscii([], "OggS\x00\x02\x00\x00")),
		).toBe(false);
		expect(isMp4ContainerHeader(new Uint8Array(4))).toBe(false);
	});
});
