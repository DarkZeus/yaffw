import type { MediaTimeUs } from "@/editor-core/model";
import {
	type ScrubFrameImage,
	closeScrubFrameImage,
	isImageBitmap,
} from "./scrub-canvas";

export type ScrubFrameRotation = 0 | 90 | 180 | 270;
export type ScrubSurfaceBackend = "2d" | "webgl2" | "webgpu";

export type ScrubFrameUploadSource = {
	flip?: boolean;
	height?: number;
	image: ScrubFrameImage | VideoFrame;
	rotation?: ScrubFrameRotation;
	width?: number;
};

export type ScrubSurfacePresentParams = {
	actualDurationUs: MediaTimeUs;
	actualTimestampUs: MediaTimeUs;
	owned: boolean;
	requestTimestampUs: MediaTimeUs;
	source: ScrubFrameUploadSource;
};

export type ScrubSurfaceRenderer = {
	readonly backend: ScrubSurfaceBackend;
	clearCache: () => void;
	dispose: () => void;
	drawCached: (requestTimestampUs: MediaTimeUs) => MediaTimeUs | null;
	presentAndCache: (params: ScrubSurfacePresentParams) => boolean;
	resetPresented: () => void;
};

const DEFAULT_GPU_CACHE_BUDGET_BYTES = 128 * 1024 * 1024;
const DEFAULT_2D_CACHE_BUDGET_BYTES = 64 * 1024 * 1024;
const MAX_SCRUB_FRAME_ALIASES = 256;

// Minimal WebGPU structural types so we stay dependency-free without @webgpu/types.
type GpuTextureUsageFlags = number;
type GpuBufferUsageFlags = number;

interface MinimalGpuTextureView {}

interface MinimalGpuTexture {
	createView(): MinimalGpuTextureView;
	destroy(): void;
	readonly height: number;
	readonly width: number;
}

interface MinimalGpuExternalTexture {}
interface MinimalGpuSampler {}
interface MinimalGpuBindGroupLayout {}
interface MinimalGpuBindGroup {}
interface MinimalGpuBuffer {
	destroy(): void;
}
interface MinimalGpuShaderModule {}
interface MinimalGpuRenderPipeline {
	getBindGroupLayout(index: number): MinimalGpuBindGroupLayout;
}
interface MinimalGpuRenderPassEncoder {
	draw(vertexCount: number): void;
	end(): void;
	setBindGroup(index: number, bindGroup: MinimalGpuBindGroup): void;
	setPipeline(pipeline: MinimalGpuRenderPipeline): void;
}
interface MinimalGpuCommandBuffer {}
interface MinimalGpuCommandEncoder {
	beginRenderPass(descriptor: {
		colorAttachments: Array<{
			clearValue?: { a: number; b: number; g: number; r: number };
			loadOp: "clear" | "load";
			storeOp: "discard" | "store";
			view: MinimalGpuTextureView;
		}>;
	}): MinimalGpuRenderPassEncoder;
	finish(): MinimalGpuCommandBuffer;
}
interface MinimalGpuQueue {
	copyExternalImageToTexture(
		source: { source: ScrubFrameImage | VideoFrame },
		destination: { texture: MinimalGpuTexture },
		copySize: [number, number],
	): void;
	submit(commandBuffers: MinimalGpuCommandBuffer[]): void;
	writeBuffer(
		buffer: MinimalGpuBuffer,
		bufferOffset: number,
		data: ArrayBufferView,
	): void;
}
interface MinimalGpuDevice {
	createBindGroup(descriptor: {
		entries: Array<{
			binding: number;
			resource:
				| MinimalGpuExternalTexture
				| MinimalGpuSampler
				| MinimalGpuTextureView
				| { buffer: MinimalGpuBuffer };
		}>;
		layout: MinimalGpuBindGroupLayout;
	}): MinimalGpuBindGroup;
	createBuffer(descriptor: {
		size: number;
		usage: GpuBufferUsageFlags;
	}): MinimalGpuBuffer;
	createCommandEncoder(): MinimalGpuCommandEncoder;
	createRenderPipeline(descriptor: {
		fragment: {
			entryPoint: string;
			module: MinimalGpuShaderModule;
			targets: Array<{ format: string }>;
		};
		layout: "auto";
		primitive: { topology: "triangle-strip" };
		vertex: { entryPoint: string; module: MinimalGpuShaderModule };
	}): MinimalGpuRenderPipeline;
	createSampler(descriptor: {
		addressModeU: "clamp-to-edge";
		addressModeV: "clamp-to-edge";
		magFilter: "linear";
		minFilter: "linear";
	}): MinimalGpuSampler;
	createShaderModule(descriptor: { code: string }): MinimalGpuShaderModule;
	createTexture(descriptor: {
		format: string;
		size: [number, number];
		usage: GpuTextureUsageFlags;
	}): MinimalGpuTexture;
	importExternalTexture(descriptor: {
		source: VideoFrame;
	}): MinimalGpuExternalTexture;
	readonly lost?: Promise<unknown>;
	readonly queue: MinimalGpuQueue;
}
interface MinimalGpuAdapter {
	requestDevice(): Promise<MinimalGpuDevice | null>;
}
interface MinimalGpuNavigator {
	getPreferredCanvasFormat(): string;
	requestAdapter(options?: {
		powerPreference?: "high-performance" | "low-power";
	}): Promise<MinimalGpuAdapter | null>;
}
interface MinimalGpuCanvasContext {
	configure(configuration: {
		alphaMode?: "opaque" | "premultiplied";
		device: MinimalGpuDevice;
		format: string;
	}): void;
	getCurrentTexture(): MinimalGpuTexture;
	unconfigure?: () => void;
}

// Standard WebGPU bitflag constants (avoid relying on global GPUTextureUsage / GPUBufferUsage in SSR/tests).
const GPU_TEXTURE_USAGE_COPY_DST = 0x02;
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;
const GPU_BUFFER_USAGE_UNIFORM = 0x40;
const GPU_BUFFER_USAGE_COPY_DST = 0x08;

type SharedWebGpuState = {
	device: MinimalGpuDevice;
	format: string;
	lost: boolean;
};

let sharedWebGpuState: SharedWebGpuState | null = null;
let sharedWebGpuProbe: Promise<SharedWebGpuState | null> | null = null;

const canvasRenderers = new WeakMap<HTMLCanvasElement, ScrubSurfaceRenderer>();

/**
 * Starts probing for a shared WebGPU device in the background so it is ready
 * before the first scrub frame arrives. Never touches any canvas context.
 */
export function warmScrubGpuDevice(): Promise<boolean> {
	return probeSharedWebGpuDevice().then((state) =>
		Boolean(state && !state.lost),
	);
}

export function resetScrubGpuProbeForTesting() {
	sharedWebGpuState = null;
	sharedWebGpuProbe = null;
}

/**
 * Acquires or reuses the GPU-accelerated scrub renderer bound to `canvas`.
 * Preference order: WebGPU -> WebGL2 -> 2D Canvas.
 */
export function acquireScrubSurfaceRenderer(
	canvas: HTMLCanvasElement,
): ScrubSurfaceRenderer {
	const existing = canvasRenderers.get(canvas);
	if (existing) {
		return existing;
	}

	const created =
		tryCreateWebGpuRenderer(canvas) ??
		tryCreateWebGl2Renderer(canvas) ??
		createCanvas2dRenderer(canvas);
	canvas.dataset.scrubRenderer = created.backend;
	canvasRenderers.set(canvas, created);
	return created;
}

export function isVideoFrame(value: unknown): value is VideoFrame {
	return (
		typeof value === "object" &&
		value !== null &&
		"codedWidth" in value &&
		"codedHeight" in value &&
		"close" in value &&
		typeof (value as { close?: unknown }).close === "function"
	);
}

export function closeScrubUploadImage(image: ScrubFrameImage | VideoFrame) {
	if (isVideoFrame(image)) {
		image.close();
		return;
	}
	closeScrubFrameImage(image);
}

function probeSharedWebGpuDevice(): Promise<SharedWebGpuState | null> {
	if (sharedWebGpuState && !sharedWebGpuState.lost) {
		return Promise.resolve(sharedWebGpuState);
	}
	if (sharedWebGpuProbe) {
		return sharedWebGpuProbe;
	}

	const gpu = getNavigatorGpu();
	if (!gpu) {
		return Promise.resolve(null);
	}

	let probe: Promise<SharedWebGpuState | null> | null = null;
	probe = (async (): Promise<SharedWebGpuState | null> => {
		try {
			const adapter = await gpu.requestAdapter({
				powerPreference: "high-performance",
			});
			if (!adapter) {
				return null;
			}
			const device = await adapter.requestDevice();
			if (!device) {
				return null;
			}
			const format = gpu.getPreferredCanvasFormat();
			const state: SharedWebGpuState = {
				device,
				format,
				lost: false,
			};
			sharedWebGpuState = state;
			void device.lost?.then(() => {
				state.lost = true;
				if (sharedWebGpuState === state) {
					sharedWebGpuState = null;
					sharedWebGpuProbe = null;
				}
			});
			return state;
		} catch {
			return null;
		} finally {
			if (sharedWebGpuProbe === probe && !sharedWebGpuState) {
				sharedWebGpuProbe = null;
			}
		}
	})();
	sharedWebGpuProbe = probe;
	return probe;
}

function getNavigatorGpu(): MinimalGpuNavigator | null {
	if (typeof navigator === "undefined") {
		return null;
	}
	const gpu = (navigator as Navigator & { gpu?: MinimalGpuNavigator }).gpu;
	if (
		!gpu ||
		typeof gpu.requestAdapter !== "function" ||
		typeof gpu.getPreferredCanvasFormat !== "function"
	) {
		return null;
	}
	return gpu;
}

// ---------------------------------------------------------------------------
// Generic interval-indexed LRU frame cache shared across all 3 backends
// ---------------------------------------------------------------------------

type IntervalCacheEntry<T> = {
	byteSize: number;
	durationUs: MediaTimeUs;
	value: T;
};

type IntervalCacheMatch<T> = {
	actualTimestampUs: MediaTimeUs;
	value: T;
};

type IntervalLruCache<T> = {
	clear: () => void;
	get: (requestTimestampUs: MediaTimeUs) => IntervalCacheMatch<T> | null;
	set: (
		requestTimestampUs: MediaTimeUs,
		actualTimestampUs: MediaTimeUs,
		durationUs: MediaTimeUs,
		byteSize: number,
		value: T,
	) => boolean;
};

function createIntervalLruCache<T>({
	byteBudget,
	isValid,
	release,
}: {
	byteBudget: number;
	isValid?: (value: T) => boolean;
	release: (value: T) => void;
}): IntervalLruCache<T> {
	const frames = new Map<MediaTimeUs, IntervalCacheEntry<T>>();
	const aliases = new Map<MediaTimeUs, MediaTimeUs>();
	let retainedBytes = 0;

	function deleteFrame(actualTimestampUs: MediaTimeUs) {
		const existing = frames.get(actualTimestampUs);
		if (!existing) return;
		frames.delete(actualTimestampUs);
		retainedBytes -= existing.byteSize;
		release(existing.value);
	}

	function touch(
		actualTimestampUs: MediaTimeUs,
		entry: IntervalCacheEntry<T>,
	): IntervalCacheMatch<T> | null {
		if (isValid && !isValid(entry.value)) {
			deleteFrame(actualTimestampUs);
			return null;
		}
		frames.delete(actualTimestampUs);
		frames.set(actualTimestampUs, entry);
		return { actualTimestampUs, value: entry.value };
	}

	return {
		clear() {
			for (const entry of frames.values()) {
				release(entry.value);
			}
			frames.clear();
			aliases.clear();
			retainedBytes = 0;
		},
		get(requestTimestampUs) {
			const aliasedTimestampUs = aliases.get(requestTimestampUs);
			if (aliasedTimestampUs !== undefined) {
				const aliasedEntry = frames.get(aliasedTimestampUs);
				if (aliasedEntry) {
					const match = touch(aliasedTimestampUs, aliasedEntry);
					if (match) {
						aliases.delete(requestTimestampUs);
						aliases.set(requestTimestampUs, aliasedTimestampUs);
						return match;
					}
				}
				aliases.delete(requestTimestampUs);
			}

			const exact = frames.get(requestTimestampUs);
			if (exact) {
				return touch(requestTimestampUs, exact);
			}

			let matchedTimestampUs: MediaTimeUs | null = null;
			let matchedEntry: IntervalCacheEntry<T> | null = null;
			for (const [entryTimestampUs, entry] of frames) {
				if (
					entry.durationUs > 0 &&
					entryTimestampUs <= requestTimestampUs &&
					requestTimestampUs < entryTimestampUs + entry.durationUs &&
					(matchedTimestampUs === null || entryTimestampUs > matchedTimestampUs)
				) {
					matchedTimestampUs = entryTimestampUs;
					matchedEntry = entry;
				}
			}
			if (matchedTimestampUs === null || !matchedEntry) {
				return null;
			}
			return touch(matchedTimestampUs, matchedEntry);
		},
		set(requestTimestampUs, actualTimestampUs, durationUs, byteSize, value) {
			if (byteSize <= 0 || byteSize > byteBudget) {
				return false;
			}

			const safeDurationUs =
				typeof durationUs === "number" &&
				Number.isFinite(durationUs) &&
				durationUs > 0
					? Math.round(durationUs)
					: 0;

			const existing = frames.get(actualTimestampUs);
			if (existing) {
				if (existing.value === value) {
					if (safeDurationUs > 0 && existing.durationUs === 0) {
						existing.durationUs = safeDurationUs;
					}
					frames.delete(actualTimestampUs);
					frames.set(actualTimestampUs, existing);
				} else {
					deleteFrame(actualTimestampUs);
					frames.set(actualTimestampUs, {
						byteSize,
						durationUs: safeDurationUs,
						value,
					});
					retainedBytes += byteSize;
				}
			} else {
				frames.set(actualTimestampUs, {
					byteSize,
					durationUs: safeDurationUs,
					value,
				});
				retainedBytes += byteSize;
			}

			aliases.delete(requestTimestampUs);
			aliases.set(requestTimestampUs, actualTimestampUs);
			while (aliases.size > MAX_SCRUB_FRAME_ALIASES) {
				const oldestAlias = aliases.keys().next().value;
				if (oldestAlias === undefined) break;
				aliases.delete(oldestAlias);
			}

			while (retainedBytes > byteBudget) {
				const oldestKey = frames.keys().next().value;
				if (oldestKey === undefined) break;
				deleteFrame(oldestKey);
			}

			return true;
		},
	};
}

// ---------------------------------------------------------------------------
// Backend 1: WebGPU (zero-copy importExternalTexture + cached GPUTextures)
// ---------------------------------------------------------------------------

const WEBGPU_VERTEX_WGSL = /* wgsl */ `
struct TransformUniforms {
	rotationSteps: u32,
	flip: u32,
	_pad0: u32,
	_pad1: u32,
};

@group(0) @binding(2) var<uniform> transform: TransformUniforms;

struct VertexOut {
	@builtin(position) position: vec4<f32>,
	@location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOut {
	var positions = array<vec2<f32>, 4>(
		vec2<f32>(-1.0,  1.0),
		vec2<f32>( 1.0,  1.0),
		vec2<f32>(-1.0, -1.0),
		vec2<f32>( 1.0, -1.0),
	);
	var uvs = array<vec2<f32>, 4>(
		vec2<f32>(0.0, 0.0),
		vec2<f32>(1.0, 0.0),
		vec2<f32>(0.0, 1.0),
		vec2<f32>(1.0, 1.0),
	);

	let uv = uvs[idx];
	let x = select(uv.x, 1.0 - uv.x, transform.flip != 0u);
	let y = uv.y;
	var su = x;
	var sv = y;
	if (transform.rotationSteps == 1u) {
		su = y;
		sv = 1.0 - x;
	} else if (transform.rotationSteps == 2u) {
		su = 1.0 - x;
		sv = 1.0 - y;
	} else if (transform.rotationSteps == 3u) {
		su = 1.0 - y;
		sv = x;
	}

	var out: VertexOut;
	out.position = vec4<f32>(positions[idx], 0.0, 1.0);
	out.uv = vec2<f32>(su, sv);
	return out;
}
`;

const WEBGPU_BLIT_WGSL = /* wgsl */ `
${WEBGPU_VERTEX_WGSL}

@group(0) @binding(0) var uSampler: sampler;
@group(0) @binding(1) var uTexture: texture_2d<f32>;

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
	return textureSample(uTexture, uSampler, in.uv);
}
`;

const WEBGPU_EXTERNAL_WGSL = /* wgsl */ `
${WEBGPU_VERTEX_WGSL}

@group(0) @binding(0) var uSampler: sampler;
@group(0) @binding(1) var uTexture: texture_external;

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
	return textureSampleBaseClampToEdge(uTexture, uSampler, in.uv);
}
`;

type CachedWebGpuFrame = {
	bindGroup: MinimalGpuBindGroup;
	height: number;
	texture: MinimalGpuTexture;
	width: number;
};

function tryCreateWebGpuRenderer(
	canvas: HTMLCanvasElement,
): ScrubSurfaceRenderer | null {
	const maybeGpuState = sharedWebGpuState;
	if (!maybeGpuState || maybeGpuState.lost) {
		return null;
	}
	const activeGpuState: SharedWebGpuState = maybeGpuState;
	const rawContext = canvas.getContext("webgpu" as unknown as "2d") as unknown;
	if (!isValidWebGpuCanvasContext(rawContext)) {
		return null;
	}
	const context = rawContext;
	const { device, format } = activeGpuState;

	try {
		context.configure({
			alphaMode: "opaque",
			device,
			format,
		});
	} catch {
		return null;
	}

	const sampler = device.createSampler({
		addressModeU: "clamp-to-edge",
		addressModeV: "clamp-to-edge",
		magFilter: "linear",
		minFilter: "linear",
	});
	const identityUniformBuffer = device.createBuffer({
		size: 16,
		usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
	});
	device.queue.writeBuffer(identityUniformBuffer, 0, new Uint32Array(4));

	const transformUniformBuffer = device.createBuffer({
		size: 16,
		usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
	});
	const transformScratch = new Uint32Array(4);

	const blitModule = device.createShaderModule({ code: WEBGPU_BLIT_WGSL });
	const blitPipeline = device.createRenderPipeline({
		fragment: {
			entryPoint: "fs_main",
			module: blitModule,
			targets: [{ format }],
		},
		layout: "auto",
		primitive: { topology: "triangle-strip" },
		vertex: { entryPoint: "vs_main", module: blitModule },
	});
	const blitLayout = blitPipeline.getBindGroupLayout(0);

	const externalModule = device.createShaderModule({
		code: WEBGPU_EXTERNAL_WGSL,
	});
	const externalPipeline = device.createRenderPipeline({
		fragment: {
			entryPoint: "fs_main",
			module: externalModule,
			targets: [{ format }],
		},
		layout: "auto",
		primitive: { topology: "triangle-strip" },
		vertex: { entryPoint: "vs_main", module: externalModule },
	});
	const externalLayout = externalPipeline.getBindGroupLayout(0);

	const cache = createIntervalLruCache<CachedWebGpuFrame>({
		byteBudget: DEFAULT_GPU_CACHE_BUDGET_BYTES,
		release: (entry) => {
			entry.texture.destroy();
		},
	});

	let lastPresentedTimestampUs: MediaTimeUs | null = null;
	let disposed = false;

	function drawCachedTexture(entry: CachedWebGpuFrame): boolean {
		if (disposed || activeGpuState.lost) {
			return false;
		}
		try {
			if (canvas.width !== entry.width) {
				canvas.width = entry.width;
			}
			if (canvas.height !== entry.height) {
				canvas.height = entry.height;
			}
			const swapView = context.getCurrentTexture().createView();
			const encoder = device.createCommandEncoder();
			const pass = encoder.beginRenderPass({
				colorAttachments: [
					{
						clearValue: { a: 1, b: 0, g: 0, r: 0 },
						loadOp: "clear",
						storeOp: "store",
						view: swapView,
					},
				],
			});
			pass.setPipeline(blitPipeline);
			pass.setBindGroup(0, entry.bindGroup);
			pass.draw(4);
			pass.end();
			device.queue.submit([encoder.finish()]);
			return true;
		} catch {
			return false;
		}
	}

	function uploadToCachedTexture(
		source: ScrubFrameUploadSource,
	): CachedWebGpuFrame | null {
		if (disposed || activeGpuState.lost) {
			return null;
		}
		const sourceWidth = measureUploadDimension(source.image, "width");
		const sourceHeight = measureUploadDimension(source.image, "height");
		const targetWidth = normalizePositiveDimension(source.width) ?? sourceWidth;
		const targetHeight =
			normalizePositiveDimension(source.height) ?? sourceHeight;
		if (
			sourceWidth <= 0 ||
			sourceHeight <= 0 ||
			targetWidth <= 0 ||
			targetHeight <= 0
		) {
			return null;
		}

		const rotation = source.rotation ?? 0;
		const flip = Boolean(source.flip);
		const targetTexture = device.createTexture({
			format,
			size: [targetWidth, targetHeight],
			usage:
				GPU_TEXTURE_USAGE_COPY_DST |
				GPU_TEXTURE_USAGE_TEXTURE_BINDING |
				GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
		});

		try {
			if (isVideoFrame(source.image)) {
				transformScratch[0] = rotationToSteps(rotation);
				transformScratch[1] = flip ? 1 : 0;
				device.queue.writeBuffer(transformUniformBuffer, 0, transformScratch);

				const externalTexture = device.importExternalTexture({
					source: source.image,
				});
				const uploadBindGroup = device.createBindGroup({
					entries: [
						{ binding: 0, resource: sampler },
						{ binding: 1, resource: externalTexture },
						{ binding: 2, resource: { buffer: transformUniformBuffer } },
					],
					layout: externalLayout,
				});
				const encoder = device.createCommandEncoder();
				const pass = encoder.beginRenderPass({
					colorAttachments: [
						{
							clearValue: { a: 1, b: 0, g: 0, r: 0 },
							loadOp: "clear",
							storeOp: "store",
							view: targetTexture.createView(),
						},
					],
				});
				pass.setPipeline(externalPipeline);
				pass.setBindGroup(0, uploadBindGroup);
				pass.draw(4);
				pass.end();
				device.queue.submit([encoder.finish()]);
			} else if (
				rotation === 0 &&
				!flip &&
				sourceWidth === targetWidth &&
				sourceHeight === targetHeight
			) {
				device.queue.copyExternalImageToTexture(
					{ source: source.image },
					{ texture: targetTexture },
					[targetWidth, targetHeight],
				);
			} else {
				const staging = device.createTexture({
					format,
					size: [sourceWidth, sourceHeight],
					usage:
						GPU_TEXTURE_USAGE_COPY_DST |
						GPU_TEXTURE_USAGE_TEXTURE_BINDING |
						GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
				});
				try {
					device.queue.copyExternalImageToTexture(
						{ source: source.image },
						{ texture: staging },
						[sourceWidth, sourceHeight],
					);
					transformScratch[0] = rotationToSteps(rotation);
					transformScratch[1] = flip ? 1 : 0;
					device.queue.writeBuffer(transformUniformBuffer, 0, transformScratch);
					const uploadBindGroup = device.createBindGroup({
						entries: [
							{ binding: 0, resource: sampler },
							{ binding: 1, resource: staging.createView() },
							{ binding: 2, resource: { buffer: transformUniformBuffer } },
						],
						layout: blitLayout,
					});
					const encoder = device.createCommandEncoder();
					const pass = encoder.beginRenderPass({
						colorAttachments: [
							{
								clearValue: { a: 1, b: 0, g: 0, r: 0 },
								loadOp: "clear",
								storeOp: "store",
								view: targetTexture.createView(),
							},
						],
					});
					pass.setPipeline(blitPipeline);
					pass.setBindGroup(0, uploadBindGroup);
					pass.draw(4);
					pass.end();
					device.queue.submit([encoder.finish()]);
				} finally {
					staging.destroy();
				}
			}

			const bindGroup = device.createBindGroup({
				entries: [
					{ binding: 0, resource: sampler },
					{ binding: 1, resource: targetTexture.createView() },
					{ binding: 2, resource: { buffer: identityUniformBuffer } },
				],
				layout: blitLayout,
			});
			return {
				bindGroup,
				height: targetHeight,
				texture: targetTexture,
				width: targetWidth,
			};
		} catch {
			targetTexture.destroy();
			return null;
		}
	}

	return {
		backend: "webgpu",
		clearCache() {
			cache.clear();
			lastPresentedTimestampUs = null;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			cache.clear();
			lastPresentedTimestampUs = null;
			identityUniformBuffer.destroy();
			transformUniformBuffer.destroy();
			context.unconfigure?.();
			canvasRenderers.delete(canvas);
		},
		drawCached(requestTimestampUs) {
			const match = cache.get(requestTimestampUs);
			if (!match) {
				return null;
			}
			if (lastPresentedTimestampUs === match.actualTimestampUs) {
				return match.actualTimestampUs;
			}
			if (!drawCachedTexture(match.value)) {
				return null;
			}
			lastPresentedTimestampUs = match.actualTimestampUs;
			return match.actualTimestampUs;
		},
		presentAndCache({
			actualDurationUs,
			actualTimestampUs,
			owned,
			requestTimestampUs,
			source,
		}) {
			let uploaded: CachedWebGpuFrame | null = null;
			try {
				uploaded = uploadToCachedTexture(source);
			} finally {
				if (owned) {
					closeScrubUploadImage(source.image);
				}
			}
			if (!uploaded) {
				return false;
			}
			const drawn = drawCachedTexture(uploaded);
			const byteSize = uploaded.width * uploaded.height * 4;
			const retained = cache.set(
				requestTimestampUs,
				actualTimestampUs,
				actualDurationUs,
				byteSize,
				uploaded,
			);
			if (!retained) {
				uploaded.texture.destroy();
			}
			if (drawn) {
				lastPresentedTimestampUs = actualTimestampUs;
			}
			return drawn;
		},
		resetPresented() {
			lastPresentedTimestampUs = null;
		},
	};
}

// ---------------------------------------------------------------------------
// Backend 2: WebGL2 (GPU->GPU texImage2D + FBO scale/orient + cached textures)
// ---------------------------------------------------------------------------

const WEBGL2_VERTEX_GLSL = `#version 300 es
precision highp float;

uniform int u_rotationSteps;
uniform int u_flip;
uniform int u_flipY;

out vec2 v_uv;

void main() {
	float ySign = u_flipY != 0 ? -1.0 : 1.0;
	vec2 pos = vec2(
		(gl_VertexID & 1) == 0 ? -1.0 : 1.0,
		((gl_VertexID & 2) == 0 ? 1.0 : -1.0) * ySign
	);
	vec2 uv = vec2(
		(gl_VertexID & 1) == 0 ? 0.0 : 1.0,
		(gl_VertexID & 2) == 0 ? 0.0 : 1.0
	);

	float x = u_flip != 0 ? 1.0 - uv.x : uv.x;
	float y = uv.y;
	vec2 sampled = vec2(x, y);
	if (u_rotationSteps == 1) {
		sampled = vec2(y, 1.0 - x);
	} else if (u_rotationSteps == 2) {
		sampled = vec2(1.0 - x, 1.0 - y);
	} else if (u_rotationSteps == 3) {
		sampled = vec2(1.0 - y, x);
	}

	v_uv = sampled;
	gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const WEBGL2_FRAGMENT_GLSL = `#version 300 es
precision mediump float;

uniform sampler2D u_texture;
in vec2 v_uv;
out vec4 outColor;

void main() {
	outColor = texture(u_texture, v_uv);
}
`;

type CachedWebGl2Frame = {
	height: number;
	texture: WebGLTexture;
	width: number;
};

function tryCreateWebGl2Renderer(
	canvas: HTMLCanvasElement,
): ScrubSurfaceRenderer | null {
	const rawGl = canvas.getContext("webgl2", {
		alpha: false,
		antialias: false,
		depth: false,
		powerPreference: "high-performance",
		preserveDrawingBuffer: true,
		stencil: false,
	}) as unknown;
	if (!isValidWebGl2Context(rawGl)) {
		return null;
	}
	const gl = rawGl;

	const program = createWebGl2Program(
		gl,
		WEBGL2_VERTEX_GLSL,
		WEBGL2_FRAGMENT_GLSL,
	);
	if (!program) {
		return null;
	}

	const uRotationSteps = gl.getUniformLocation(program, "u_rotationSteps");
	const uFlip = gl.getUniformLocation(program, "u_flip");
	const uFlipY = gl.getUniformLocation(program, "u_flipY");
	const uTexture = gl.getUniformLocation(program, "u_texture");
	const scratchTexture = createConfiguredWebGl2Texture(gl);
	const uploadFramebuffer = gl.createFramebuffer();
	if (!scratchTexture || !uploadFramebuffer) {
		if (scratchTexture) gl.deleteTexture(scratchTexture);
		if (uploadFramebuffer) gl.deleteFramebuffer(uploadFramebuffer);
		gl.deleteProgram(program);
		return null;
	}

	gl.useProgram(program);
	gl.uniform1i(uTexture, 0);
	gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

	const cache = createIntervalLruCache<CachedWebGl2Frame>({
		byteBudget: DEFAULT_GPU_CACHE_BUDGET_BYTES,
		release: (entry) => {
			gl.deleteTexture(entry.texture);
		},
	});

	let lastPresentedTimestampUs: MediaTimeUs | null = null;
	let disposed = false;

	const handleContextLost = (event: Event) => {
		event.preventDefault();
		cache.clear();
		lastPresentedTimestampUs = null;
	};
	canvas.addEventListener("webglcontextlost", handleContextLost);

	function drawCachedTexture(entry: CachedWebGl2Frame): boolean {
		if (disposed || gl.isContextLost()) {
			return false;
		}
		if (canvas.width !== entry.width) {
			canvas.width = entry.width;
		}
		if (canvas.height !== entry.height) {
			canvas.height = entry.height;
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, entry.width, entry.height);
		gl.useProgram(program);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, entry.texture);
		gl.uniform1i(uRotationSteps, 0);
		gl.uniform1i(uFlip, 0);
		gl.uniform1i(uFlipY, 0);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		return true;
	}

	function uploadToCachedTexture(
		source: ScrubFrameUploadSource,
	): CachedWebGl2Frame | null {
		if (disposed || gl.isContextLost()) {
			return null;
		}
		const sourceWidth = measureUploadDimension(source.image, "width");
		const sourceHeight = measureUploadDimension(source.image, "height");
		const targetWidth = normalizePositiveDimension(source.width) ?? sourceWidth;
		const targetHeight =
			normalizePositiveDimension(source.height) ?? sourceHeight;
		if (
			sourceWidth <= 0 ||
			sourceHeight <= 0 ||
			targetWidth <= 0 ||
			targetHeight <= 0
		) {
			return null;
		}

		const texture = createConfiguredWebGl2Texture(gl);
		if (!texture) {
			return null;
		}

		const rotation = source.rotation ?? 0;
		const flip = Boolean(source.flip);
		try {
			if (
				!isVideoFrame(source.image) &&
				rotation === 0 &&
				!flip &&
				sourceWidth === targetWidth &&
				sourceHeight === targetHeight
			) {
				gl.activeTexture(gl.TEXTURE0);
				gl.bindTexture(gl.TEXTURE_2D, texture);
				gl.texImage2D(
					gl.TEXTURE_2D,
					0,
					gl.RGBA,
					gl.RGBA,
					gl.UNSIGNED_BYTE,
					source.image as TexImageSource,
				);
			} else {
				// Allocate target RGBA texture, upload raw VideoFrame/bitmap into reusable
				// scratch texture, and render-pass orient + bilinear downsample into target.
				gl.activeTexture(gl.TEXTURE0);
				gl.bindTexture(gl.TEXTURE_2D, texture);
				gl.texImage2D(
					gl.TEXTURE_2D,
					0,
					gl.RGBA,
					targetWidth,
					targetHeight,
					0,
					gl.RGBA,
					gl.UNSIGNED_BYTE,
					null,
				);

				gl.bindTexture(gl.TEXTURE_2D, scratchTexture);
				gl.texImage2D(
					gl.TEXTURE_2D,
					0,
					gl.RGBA,
					gl.RGBA,
					gl.UNSIGNED_BYTE,
					source.image as TexImageSource,
				);

				gl.bindFramebuffer(gl.FRAMEBUFFER, uploadFramebuffer);
				gl.framebufferTexture2D(
					gl.FRAMEBUFFER,
					gl.COLOR_ATTACHMENT0,
					gl.TEXTURE_2D,
					texture,
					0,
				);
				gl.viewport(0, 0, targetWidth, targetHeight);
				gl.useProgram(program);
				gl.uniform1i(uRotationSteps, rotationToSteps(rotation));
				gl.uniform1i(uFlip, flip ? 1 : 0);
				// WebGL2 FBO row 0 sits at NDC y=-1, while screen blit expects row 0 at top.
				gl.uniform1i(uFlipY, 1);
				gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
				gl.framebufferTexture2D(
					gl.FRAMEBUFFER,
					gl.COLOR_ATTACHMENT0,
					gl.TEXTURE_2D,
					null,
					0,
				);
				gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			}
			return { height: targetHeight, texture, width: targetWidth };
		} catch {
			gl.deleteTexture(texture);
			return null;
		}
	}

	return {
		backend: "webgl2",
		clearCache() {
			cache.clear();
			lastPresentedTimestampUs = null;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			canvas.removeEventListener("webglcontextlost", handleContextLost);
			cache.clear();
			lastPresentedTimestampUs = null;
			gl.deleteTexture(scratchTexture);
			gl.deleteFramebuffer(uploadFramebuffer);
			gl.deleteProgram(program);
			canvasRenderers.delete(canvas);
		},
		drawCached(requestTimestampUs) {
			const match = cache.get(requestTimestampUs);
			if (!match) {
				return null;
			}
			if (lastPresentedTimestampUs === match.actualTimestampUs) {
				return match.actualTimestampUs;
			}
			if (!drawCachedTexture(match.value)) {
				return null;
			}
			lastPresentedTimestampUs = match.actualTimestampUs;
			return match.actualTimestampUs;
		},
		presentAndCache({
			actualDurationUs,
			actualTimestampUs,
			owned,
			requestTimestampUs,
			source,
		}) {
			let uploaded: CachedWebGl2Frame | null = null;
			try {
				uploaded = uploadToCachedTexture(source);
			} finally {
				if (owned) {
					closeScrubUploadImage(source.image);
				}
			}
			if (!uploaded) {
				return false;
			}
			const drawn = drawCachedTexture(uploaded);
			const byteSize = uploaded.width * uploaded.height * 4;
			const retained = cache.set(
				requestTimestampUs,
				actualTimestampUs,
				actualDurationUs,
				byteSize,
				uploaded,
			);
			if (!retained) {
				gl.deleteTexture(uploaded.texture);
			}
			if (drawn) {
				lastPresentedTimestampUs = actualTimestampUs;
			}
			return drawn;
		},
		resetPresented() {
			lastPresentedTimestampUs = null;
		},
	};
}

// ---------------------------------------------------------------------------
// Backend 3: 2D Canvas fallback (JSDOM, software environments, mocked tests)
// ---------------------------------------------------------------------------

type Cached2dFrame = {
	image: ScrubFrameImage;
	owned: boolean;
};

function createCanvas2dRenderer(
	canvas: HTMLCanvasElement,
): ScrubSurfaceRenderer {
	const cache = createIntervalLruCache<Cached2dFrame>({
		byteBudget: DEFAULT_2D_CACHE_BUDGET_BYTES,
		isValid: (entry) =>
			measureUploadDimension(entry.image, "width") > 0 &&
			measureUploadDimension(entry.image, "height") > 0,
		release: (entry) => {
			if (entry.owned) {
				closeScrubFrameImage(entry.image);
			}
		},
	});

	let lastPresentedTimestampUs: MediaTimeUs | null = null;

	function draw2dImage(
		image: ScrubFrameImage | VideoFrame,
		targetWidth: number,
		targetHeight: number,
		rotation: ScrubFrameRotation,
		flip: boolean,
	): boolean {
		if (targetWidth <= 0 || targetHeight <= 0) {
			return false;
		}
		if (canvas.width !== targetWidth) {
			canvas.width = targetWidth;
		}
		if (canvas.height !== targetHeight) {
			canvas.height = targetHeight;
		}
		const context = canvas.getContext("2d");
		if (!context) {
			return false;
		}
		context.clearRect(0, 0, targetWidth, targetHeight);
		if (rotation === 0 && !flip) {
			context.drawImage(
				image as CanvasImageSource,
				0,
				0,
				targetWidth,
				targetHeight,
			);
			return true;
		}
		context.save();
		context.translate(targetWidth / 2, targetHeight / 2);
		if (flip) {
			context.scale(-1, 1);
		}
		context.rotate((rotation * Math.PI) / 180);
		const drawWidth = rotation % 180 === 0 ? targetWidth : targetHeight;
		const drawHeight = rotation % 180 === 0 ? targetHeight : targetWidth;
		context.drawImage(
			image as CanvasImageSource,
			-drawWidth / 2,
			-drawHeight / 2,
			drawWidth,
			drawHeight,
		);
		context.restore();
		return true;
	}

	function snapshotVideoFrameTo2dImage(
		frame: VideoFrame,
		targetWidth: number,
		targetHeight: number,
		rotation: ScrubFrameRotation,
		flip: boolean,
	): ScrubFrameImage | null {
		if (typeof OffscreenCanvas === "undefined") {
			return null;
		}
		const offscreen = new OffscreenCanvas(targetWidth, targetHeight);
		const ctx = offscreen.getContext("2d");
		if (!ctx) {
			offscreen.width = 0;
			offscreen.height = 0;
			return null;
		}
		if (rotation === 0 && !flip) {
			ctx.drawImage(frame, 0, 0, targetWidth, targetHeight);
		} else {
			ctx.save();
			ctx.translate(targetWidth / 2, targetHeight / 2);
			if (flip) ctx.scale(-1, 1);
			ctx.rotate((rotation * Math.PI) / 180);
			const drawWidth = rotation % 180 === 0 ? targetWidth : targetHeight;
			const drawHeight = rotation % 180 === 0 ? targetHeight : targetWidth;
			ctx.drawImage(
				frame,
				-drawWidth / 2,
				-drawHeight / 2,
				drawWidth,
				drawHeight,
			);
			ctx.restore();
		}
		if (typeof offscreen.transferToImageBitmap === "function") {
			return offscreen.transferToImageBitmap();
		}
		return offscreen;
	}

	return {
		backend: "2d",
		clearCache() {
			cache.clear();
			lastPresentedTimestampUs = null;
		},
		dispose() {
			cache.clear();
			lastPresentedTimestampUs = null;
			canvasRenderers.delete(canvas);
		},
		drawCached(requestTimestampUs) {
			const match = cache.get(requestTimestampUs);
			if (!match) {
				return null;
			}
			if (lastPresentedTimestampUs === match.actualTimestampUs) {
				return match.actualTimestampUs;
			}
			const width = measureUploadDimension(match.value.image, "width");
			const height = measureUploadDimension(match.value.image, "height");
			if (!draw2dImage(match.value.image, width, height, 0, false)) {
				return null;
			}
			lastPresentedTimestampUs = match.actualTimestampUs;
			return match.actualTimestampUs;
		},
		presentAndCache({
			actualDurationUs,
			actualTimestampUs,
			owned,
			requestTimestampUs,
			source,
		}) {
			const sourceWidth = measureUploadDimension(source.image, "width");
			const sourceHeight = measureUploadDimension(source.image, "height");
			const targetWidth =
				normalizePositiveDimension(source.width) ?? sourceWidth;
			const targetHeight =
				normalizePositiveDimension(source.height) ?? sourceHeight;
			const rotation = source.rotation ?? 0;
			const flip = Boolean(source.flip);

			if (isVideoFrame(source.image)) {
				let drawn = false;
				let snapshot: ScrubFrameImage | null = null;
				try {
					drawn = draw2dImage(
						source.image,
						targetWidth,
						targetHeight,
						rotation,
						flip,
					);
					snapshot = snapshotVideoFrameTo2dImage(
						source.image,
						targetWidth,
						targetHeight,
						rotation,
						flip,
					);
				} finally {
					if (owned) {
						source.image.close();
					}
				}
				if (snapshot) {
					const retained = cache.set(
						requestTimestampUs,
						actualTimestampUs,
						actualDurationUs,
						targetWidth * targetHeight * 4,
						{ image: snapshot, owned: true },
					);
					if (!retained) {
						closeScrubFrameImage(snapshot);
					}
				}
				if (drawn) {
					lastPresentedTimestampUs = actualTimestampUs;
				}
				return drawn;
			}

			const drawn = draw2dImage(
				source.image,
				targetWidth,
				targetHeight,
				rotation,
				flip,
			);
			const retained = cache.set(
				requestTimestampUs,
				actualTimestampUs,
				actualDurationUs,
				targetWidth * targetHeight * 4,
				{ image: source.image, owned },
			);
			if (!retained && owned) {
				closeScrubFrameImage(source.image);
			}
			if (drawn) {
				lastPresentedTimestampUs = actualTimestampUs;
			}
			return drawn;
		},
		resetPresented() {
			lastPresentedTimestampUs = null;
		},
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createConfiguredWebGl2Texture(
	gl: WebGL2RenderingContext,
): WebGLTexture | null {
	const texture = gl.createTexture();
	if (!texture) {
		return null;
	}
	gl.bindTexture(gl.TEXTURE_2D, texture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	return texture;
}

function createWebGl2Program(
	gl: WebGL2RenderingContext,
	vertexSource: string,
	fragmentSource: string,
): WebGLProgram | null {
	const vertexShader = compileWebGl2Shader(gl, gl.VERTEX_SHADER, vertexSource);
	if (!vertexShader) return null;
	const fragmentShader = compileWebGl2Shader(
		gl,
		gl.FRAGMENT_SHADER,
		fragmentSource,
	);
	if (!fragmentShader) {
		gl.deleteShader(vertexShader);
		return null;
	}
	const program = gl.createProgram();
	if (!program) {
		gl.deleteShader(vertexShader);
		gl.deleteShader(fragmentShader);
		return null;
	}
	gl.attachShader(program, vertexShader);
	gl.attachShader(program, fragmentShader);
	gl.linkProgram(program);
	gl.deleteShader(vertexShader);
	gl.deleteShader(fragmentShader);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		gl.deleteProgram(program);
		return null;
	}
	return program;
}

function compileWebGl2Shader(
	gl: WebGL2RenderingContext,
	type: number,
	source: string,
): WebGLShader | null {
	const shader = gl.createShader(type);
	if (!shader) return null;
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		gl.deleteShader(shader);
		return null;
	}
	return shader;
}

function isValidWebGpuCanvasContext(
	value: unknown,
): value is MinimalGpuCanvasContext {
	return (
		typeof value === "object" &&
		value !== null &&
		"configure" in value &&
		typeof (value as { configure?: unknown }).configure === "function" &&
		"getCurrentTexture" in value &&
		typeof (value as { getCurrentTexture?: unknown }).getCurrentTexture ===
			"function"
	);
}

function isValidWebGl2Context(value: unknown): value is WebGL2RenderingContext {
	return (
		typeof value === "object" &&
		value !== null &&
		"createShader" in value &&
		typeof (value as { createShader?: unknown }).createShader === "function" &&
		"texImage2D" in value &&
		typeof (value as { texImage2D?: unknown }).texImage2D === "function" &&
		"createFramebuffer" in value &&
		typeof (value as { createFramebuffer?: unknown }).createFramebuffer ===
			"function"
	);
}

function rotationToSteps(rotation: ScrubFrameRotation): number {
	switch (rotation) {
		case 90:
			return 1;
		case 180:
			return 2;
		case 270:
			return 3;
		default:
			return 0;
	}
}

function normalizePositiveDimension(value: number | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: null;
}

function measureUploadDimension(
	source: ScrubFrameImage | VideoFrame,
	dimension: "height" | "width",
): number {
	if (isVideoFrame(source)) {
		const display =
			dimension === "width" ? source.displayWidth : source.displayHeight;
		const coded =
			dimension === "width" ? source.codedWidth : source.codedHeight;
		const value = display > 0 ? display : coded;
		return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
	}
	if (isImageBitmap(source)) {
		return Math.max(0, Math.floor(source[dimension]));
	}
	const value = source[dimension];
	return typeof value === "number" ? Math.max(0, Math.floor(value)) : 0;
}
