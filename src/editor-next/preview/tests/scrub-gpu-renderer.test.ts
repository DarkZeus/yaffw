// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	acquireScrubSurfaceRenderer,
	resetScrubGpuProbeForTesting,
	warmScrubGpuDevice,
} from "../scrub/scrub-gpu-renderer";

function createMockVideoFrame(width = 1920, height = 1080) {
	return {
		close: vi.fn(),
		codedHeight: height,
		codedWidth: width,
		displayHeight: height,
		displayWidth: width,
	} as unknown as VideoFrame & { close: ReturnType<typeof vi.fn> };
}

function createMockBitmap(width = 640, height = 360) {
	return {
		close: vi.fn(),
		height,
		width,
	} as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };
}

describe("scrub GPU renderer (WebGPU -> WebGL2 -> 2D)", () => {
	beforeEach(() => {
		resetScrubGpuProbeForTesting();
	});

	afterEach(() => {
		resetScrubGpuProbeForTesting();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("activates WebGPU when available, uploads VideoFrame zero-copy via importExternalTexture, and caches GPUTextures", async () => {
		const createdTextures: Array<{
			createView: ReturnType<typeof vi.fn>;
			destroy: ReturnType<typeof vi.fn>;
			height: number;
			width: number;
		}> = [];
		const drawCalls: number[] = [];
		const writeBufferCalls: Uint32Array[] = [];
		const submit = vi.fn();
		const importExternalTexture = vi.fn(() => ({}));
		const copyExternalImageToTexture = vi.fn();

		const mockDevice = {
			createBindGroup: vi.fn(() => ({})),
			createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
			createCommandEncoder: vi.fn(() => ({
				beginRenderPass: vi.fn(() => ({
					draw: vi.fn((count: number) => {
						drawCalls.push(count);
					}),
					end: vi.fn(),
					setBindGroup: vi.fn(),
					setPipeline: vi.fn(),
				})),
				finish: vi.fn(() => ({})),
			})),
			createRenderPipeline: vi.fn(() => ({
				getBindGroupLayout: vi.fn(() => ({})),
			})),
			createSampler: vi.fn(() => ({})),
			createShaderModule: vi.fn(() => ({})),
			createTexture: vi.fn(({ size }: { size: [number, number] }) => {
				const tex = {
					createView: vi.fn(() => ({})),
					destroy: vi.fn(),
					height: size[1],
					width: size[0],
				};
				createdTextures.push(tex);
				return tex;
			}),
			importExternalTexture,
			queue: {
				copyExternalImageToTexture,
				submit,
				writeBuffer: vi.fn((_buf, _offset, data: ArrayBufferView) => {
					writeBufferCalls.push(
						new Uint32Array(
							data.buffer.slice(
								data.byteOffset,
								data.byteOffset + data.byteLength,
							),
						),
					);
				}),
			},
		};

		const gpuContext = {
			configure: vi.fn(),
			getCurrentTexture: vi.fn(() => ({
				createView: vi.fn(() => ({})),
				destroy: vi.fn(),
				height: 360,
				width: 640,
			})),
			unconfigure: vi.fn(),
		};

		vi.stubGlobal("navigator", {
			gpu: {
				getPreferredCanvasFormat: () => "bgra8unorm",
				requestAdapter: vi.fn(async () => ({
					requestDevice: vi.fn(async () => mockDevice),
				})),
			},
		});

		expect(await warmScrubGpuDevice()).toBe(true);

		const canvas = document.createElement("canvas");
		vi.spyOn(canvas, "getContext").mockImplementation((type: string) =>
			type === "webgpu" ? (gpuContext as unknown as RenderingContext) : null,
		);

		const renderer = acquireScrubSurfaceRenderer(canvas);
		expect(renderer.backend).toBe("webgpu");
		expect(canvas.dataset.scrubRenderer).toBe("webgpu");
		expect(gpuContext.configure).toHaveBeenCalledWith({
			alphaMode: "opaque",
			device: mockDevice,
			format: "bgra8unorm",
		});

		const videoFrame = createMockVideoFrame(1920, 1080);
		const presented = renderer.presentAndCache({
			actualDurationUs: 33_333,
			actualTimestampUs: 1_000_000,
			owned: true,
			requestTimestampUs: 1_000_000,
			source: {
				flip: true,
				height: 540,
				image: videoFrame,
				rotation: 90,
				width: 960,
			},
		});
		expect(presented).toBe(true);
		expect(importExternalTexture).toHaveBeenCalledWith({ source: videoFrame });
		expect(videoFrame.close).toHaveBeenCalledTimes(1);
		expect(createdTextures).toHaveLength(1);
		expect(createdTextures[0]).toMatchObject({ height: 540, width: 960 });
		// Last uniform write carried rotationSteps=1 (90deg) and flip=1.
		expect(writeBufferCalls.at(-1)?.[0]).toBe(1);
		expect(writeBufferCalls.at(-1)?.[1]).toBe(1);

		// Intra-frame hit skips draw because the exact frame is already presented.
		const submitsAfterFirst = submit.mock.calls.length;
		expect(renderer.drawCached(1_015_000)).toBe(1_000_000);
		expect(submit).toHaveBeenCalledTimes(submitsAfterFirst);

		// Uploading a second frame via ImageBitmap uses copyExternalImageToTexture and closes bitmap.
		const bitmap = createMockBitmap(960, 540);
		expect(
			renderer.presentAndCache({
				actualDurationUs: 33_333,
				actualTimestampUs: 2_000_000,
				owned: true,
				requestTimestampUs: 2_000_000,
				source: { height: 540, image: bitmap, width: 960 },
			}),
		).toBe(true);
		expect(copyExternalImageToTexture).toHaveBeenCalledTimes(1);
		expect(bitmap.close).toHaveBeenCalledTimes(1);

		// Switching back to frame 1 executes a single cached GPU blit pass.
		const submitsBeforeSwitch = submit.mock.calls.length;
		expect(renderer.drawCached(1_010_000)).toBe(1_000_000);
		expect(submit).toHaveBeenCalledTimes(submitsBeforeSwitch + 1);

		// Clearing cache destroys all GPU textures cleanly.
		renderer.clearCache();
		expect(createdTextures[0]?.destroy).toHaveBeenCalledTimes(1);
		expect(createdTextures[1]?.destroy).toHaveBeenCalledTimes(1);

		renderer.dispose();
		expect(gpuContext.unconfigure).toHaveBeenCalledTimes(1);
	});

	it("falls back to WebGL2 when WebGPU is unavailable and preserves texture lifecycle", () => {
		const deletedTextures: unknown[] = [];
		const uniforms = new Map<string, number>();
		const mockGl = {
			CLAMP_TO_EDGE: 33071,
			COLOR_ATTACHMENT0: 36064,
			COMPILE_STATUS: 35713,
			FRAGMENT_SHADER: 35632,
			FRAMEBUFFER: 36160,
			LINEAR: 9729,
			LINK_STATUS: 35714,
			RGBA: 6408,
			TEXTURE0: 33984,
			TEXTURE_2D: 3553,
			TEXTURE_MAG_FILTER: 10240,
			TEXTURE_MIN_FILTER: 10241,
			TEXTURE_WRAP_S: 10242,
			TEXTURE_WRAP_T: 10243,
			TRIANGLE_STRIP: 5,
			UNPACK_FLIP_Y_WEBGL: 37440,
			UNSIGNED_BYTE: 5121,
			VERTEX_SHADER: 35633,
			activeTexture: vi.fn(),
			attachShader: vi.fn(),
			bindFramebuffer: vi.fn(),
			bindTexture: vi.fn(),
			compileShader: vi.fn(),
			createFramebuffer: vi.fn(() => ({ id: "fbo" })),
			createProgram: vi.fn(() => ({ id: "prog" })),
			createShader: vi.fn(() => ({ id: "shader" })),
			createTexture: vi.fn(() => ({ id: Math.random() })),
			deleteFramebuffer: vi.fn(),
			deleteProgram: vi.fn(),
			deleteShader: vi.fn(),
			deleteTexture: vi.fn((tex: unknown) => {
				deletedTextures.push(tex);
			}),
			drawArrays: vi.fn(),
			framebufferTexture2D: vi.fn(),
			getProgramParameter: vi.fn(() => true),
			getShaderParameter: vi.fn(() => true),
			getUniformLocation: vi.fn((_prog: unknown, name: string) => name),
			isContextLost: vi.fn(() => false),
			linkProgram: vi.fn(),
			pixelStorei: vi.fn(),
			shaderSource: vi.fn(),
			texImage2D: vi.fn(),
			texParameteri: vi.fn(),
			uniform1i: vi.fn((loc: string, val: number) => {
				uniforms.set(loc, val);
			}),
			useProgram: vi.fn(),
			viewport: vi.fn(),
		};

		const canvas = document.createElement("canvas");
		vi.spyOn(canvas, "getContext").mockImplementation((type: string) =>
			type === "webgl2" ? (mockGl as unknown as RenderingContext) : null,
		);

		const renderer = acquireScrubSurfaceRenderer(canvas);
		expect(renderer.backend).toBe("webgl2");
		expect(canvas.dataset.scrubRenderer).toBe("webgl2");

		const videoFrame = createMockVideoFrame(1280, 720);
		expect(
			renderer.presentAndCache({
				actualDurationUs: 33_333,
				actualTimestampUs: 500_000,
				owned: true,
				requestTimestampUs: 500_000,
				source: {
					flip: false,
					height: 360,
					image: videoFrame,
					rotation: 180,
					width: 640,
				},
			}),
		).toBe(true);
		expect(videoFrame.close).toHaveBeenCalledTimes(1);
		// Final screen blit uses upright non-flipped uniforms (u_flipY=0, u_rotationSteps=0).
		expect(uniforms.get("u_flipY")).toBe(0);
		expect(uniforms.get("u_rotationSteps")).toBe(0);
		// 1 FBO upload draw + 1 screen blit draw.
		expect(mockGl.drawArrays).toHaveBeenCalledTimes(2);

		// Clearing cache deletes cached WebGLTexture.
		renderer.clearCache();
		expect(deletedTextures).toHaveLength(1);

		// Dispose deletes scratch texture as well.
		renderer.dispose();
		expect(deletedTextures).toHaveLength(2);
		expect(mockGl.deleteFramebuffer).toHaveBeenCalledTimes(1);
		expect(mockGl.deleteProgram).toHaveBeenCalledTimes(1);
	});
});
