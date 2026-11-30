/**
 * Pure JavaScript / Cloudflare Workers image encoding and SVG rendering.
 *
 * Replaces native `sharp` / `librsvg` dependencies with:
 * 1. A 100% pure-JS RGBA8 -> PNG encoder using Web `CompressionStream("deflate")`
 *    (with a lazy `node:zlib` fallback) and IEEE 802.3 CRC32.
 * 2. An SVG -> PNG renderer that enforces `sanitizeSvg` and `IMAGE_RENDER_LIMITS`,
 *    delegating rasterization either to a Cloudflare Worker service binding
 *    (e.g. `env.SVG_RENDERER` via `POST /render`) or pure WASM (`@resvg/resvg-wasm`).
 */

import { imageInfo } from "./image-info.ts";
import { decodeXmlEntities, inlineImageData, inlineSvgPictures, svgHrefs } from "./svg-scan.ts";
import {
  checkRenderOptions,
  checkSvgPictureFiles,
  RenderPlatformError,
  waitForRender,
  type RenderInternal,
  IMAGE_RENDER_LIMITS,
  normalizePngName,
  sanitizeSvg,
  type RenderSvgOptions,
  type RenderedPng,
} from "./image-render.ts";

export {
  IMAGE_RENDER_LIMITS,
  normalizePngName,
  sanitizeSvg,
  type RenderSvgOptions,
  type RenderedPng,
};

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_SVG_SERVICE_URL = "https://svg-renderer.internal/render";
const RESVG_WASM_SPECIFIER = "@resvg/resvg-wasm";

// Precompute IEEE 802.3 CRC32 lookup table (polynomial 0xEDB88320).
const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[n] = c >>> 0;
}

/** Compute standard PNG / IEEE 802.3 CRC32 checksum as an unsigned 32-bit integer. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function checkDimension(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > IMAGE_RENDER_LIMITS.maxDimension) {
    throw new RangeError(`${name} must be an integer from 1 to ${IMAGE_RENDER_LIMITS.maxDimension}`);
  }
  return value;
}

function makePngChunk(type: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  view.setUint32(0, payload.byteLength, false);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(payload, 8);
  const checksum = crc32(chunk.subarray(4, 8 + payload.byteLength));
  view.setUint32(8 + payload.byteLength, checksum, false);
  return chunk;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Compress bytes into RFC 1950 zlib format for PNG IDAT chunks. */
async function compressZlib(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  if (typeof CompressionStream === "function") {
    const cs = new CompressionStream("deflate");
    const writer = cs.writable.getWriter();
    const writeAll = (async () => {
      try {
        await writer.write(data);
        await writer.close();
      } finally {
        writer.releaseLock();
      }
    })();
    const [compressed] = await Promise.all([readStreamBytes(cs.readable), writeAll]);
    return compressed;
  }

  // Fallback for Node runtimes without global Web CompressionStream.
  const zlibModName = "node:zlib";
  const zlib = (await import(zlibModName)) as { deflateSync(input: Uint8Array): Uint8Array };
  const compressed = zlib.deflateSync(data);
  return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
}

export interface EncodeRgbaToPngInput {
  width: number;
  height: number;
  rgba: Uint8Array | number[];
  name?: string;
}

/**
 * Encode raw RGBA8 pixel bytes (`width * height * 4` bytes) to a PNG buffer in pure JS.
 * Uses Web `CompressionStream("deflate")` (or `node:zlib` fallback) and enforces `IMAGE_RENDER_LIMITS`.
 */
export async function encodeRgbaToPng(input: EncodeRgbaToPngInput): Promise<RenderedPng> {
  if (!input || typeof input !== "object") {
    throw new TypeError("input must be an object with width, height, and rgba");
  }
  const width = checkDimension(input.width, "width");
  const height = checkDimension(input.height, "height");
  if (width * height > IMAGE_RENDER_LIMITS.maxPixels) {
    throw new RangeError(`Image ${width}x${height} exceeds the ${IMAGE_RENDER_LIMITS.maxPixels} pixel limit`);
  }
  if (input.name !== undefined) {
    normalizePngName(input.name, "image.png");
  }

  const expected = width * height * 4;
  let rgbaBytes: Uint8Array;
  if (input.rgba instanceof Uint8Array) {
    if (input.rgba.byteLength !== expected) {
      throw new RangeError(
        `rgba byteLength is ${input.rgba.byteLength}; expected ${expected} (${width} * ${height} * 4 for RGBA8)`,
      );
    }
    rgbaBytes = input.rgba;
  } else if (Array.isArray(input.rgba)) {
    if (input.rgba.length !== expected) {
      throw new RangeError(
        `rgba length is ${input.rgba.length}; expected ${expected} (${width} * ${height} * 4 for RGBA8)`,
      );
    }
    rgbaBytes = Uint8Array.from(input.rgba);
  } else {
    throw new TypeError("rgba must be a Uint8Array or number[]");
  }

  // Build PNG scanlines: 1 filter byte (0 = None) + width * 4 RGBA bytes per row.
  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const scanlines = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const dst = y * stride;
    scanlines[dst] = 0;
    scanlines.set(rgbaBytes.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
  }

  const compressed = await compressZlib(scanlines);

  // IHDR: width (4), height (4), bitDepth=8 (1), colorType=6/RGBA (1), compression=0, filter=0, interlace=0.
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const ihdr = makePngChunk("IHDR", ihdrData);
  const idat = makePngChunk("IDAT", compressed);
  const iend = makePngChunk("IEND", new Uint8Array(0));

  const totalLength = PNG_SIGNATURE.byteLength + ihdr.byteLength + idat.byteLength + iend.byteLength;
  if (totalLength > IMAGE_RENDER_LIMITS.maxOutputBytes) {
    throw new RangeError(
      `Encoded PNG is ${(totalLength / 1024 / 1024).toFixed(1)} MiB; at most ${IMAGE_RENDER_LIMITS.maxOutputBytes / 1024 / 1024} MiB`,
    );
  }

  const data = new Uint8Array(totalLength);
  let offset = 0;
  data.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.byteLength;
  data.set(ihdr, offset);
  offset += ihdr.byteLength;
  data.set(idat, offset);
  offset += idat.byteLength;
  data.set(iend, offset);

  return { data, width, height };
}

export interface SvgRendererServiceBinding {
  fetch(req: Request): Promise<Response>;
}

export interface ResvgRenderedImageLike {
  readonly width: number;
  readonly height: number;
  asPng(): Uint8Array;
  free?(): void;
}

export interface ResvgInstanceLike {
  readonly width: number;
  readonly height: number;
  render(): ResvgRenderedImageLike;
  free?(): void;
}

export type ResvgRenderOptionsLike = {
  fitTo?:
    | { mode: "original" }
    | { mode: "width"; value: number }
    | { mode: "height"; value: number }
    | { mode: "zoom"; value: number };
  background?: string;
  font?: { loadSystemFonts?: boolean; fontBuffers?: Uint8Array[] };
};

export type ResvgConstructorLike = new (
  svg: Uint8Array | string,
  options?: ResvgRenderOptionsLike,
) => ResvgInstanceLike;

export interface CfSvgRendererOptions {
  /** Optional Cloudflare Worker service binding (e.g. `env.SVG_RENDERER`) accepting `POST /render`. */
  serviceBinding?: SvgRendererServiceBinding;
  /** Optional URL sent to `serviceBinding.fetch` (defaults to `https://svg-renderer.internal/render`). */
  serviceUrl?: string;
  /** Service binding deadline, including reading the PNG. Defaults to 15 seconds. */
  timeoutMs?: number;
  /**
   * Optional initializer for `@resvg/resvg-wasm` (called lazily once).
   * May return `void` (after calling `initWasm`), a `{ Resvg }` module object, or a `Resvg` constructor.
   */
  resvgInit?: () => Promise<unknown>;
  /** Optional explicit `Resvg` constructor if already imported. */
  Resvg?: ResvgConstructorLike;
}

export interface PureRenderSvgOptions extends RenderSvgOptions, CfSvgRendererOptions {}

export interface CfSvgRenderer {
  (svg: string, options?: RenderSvgOptions, internal?: RenderInternal): Promise<RenderedPng>;
  renderSvg(svg: string, options?: RenderSvgOptions, internal?: RenderInternal): Promise<RenderedPng>;
}

interface PreparedSvg extends Pick<RenderInternal, "pictures" | "signal"> {
  sanitizedSvg: string;
  width?: number;
  height?: number;
  background?: string;
}

function prepareSvgRender(svg: string, options: RenderSvgOptions, internal?: RenderInternal): PreparedSvg {
  const checked = checkRenderOptions(options);
  if (options.name !== undefined) {
    normalizePngName(options.name, "render.png");
  }

  const sanitizedBytes = sanitizeSvg(svg, { maxBytes: internal?.maxSvgBytes, imageKeys: new Set(internal?.pictures?.keys()) });
  const sanitizedSvg = new TextDecoder().decode(sanitizedBytes);
  return { sanitizedSvg, ...checked, pictures: internal?.pictures, signal: internal?.signal };
}

function validateRenderedPng(pngBytes: Uint8Array): RenderedPng {
  if (pngBytes.byteLength > IMAGE_RENDER_LIMITS.maxOutputBytes) {
    throw new RangeError(
      `Rendered PNG is ${(pngBytes.byteLength / 1024 / 1024).toFixed(1)} MiB; at most ${IMAGE_RENDER_LIMITS.maxOutputBytes / 1024 / 1024} MiB`,
    );
  }
  const info = imageInfo(pngBytes);
  if (info?.format !== "png") {
    throw new Error("SVG renderer did not return a valid PNG image");
  }
  if (
    info.width > IMAGE_RENDER_LIMITS.maxDimension ||
    info.height > IMAGE_RENDER_LIMITS.maxDimension ||
    info.width * info.height > IMAGE_RENDER_LIMITS.maxPixels
  ) {
    throw new RangeError(
      `Rendered image ${info.width}x${info.height} exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} limit`,
    );
  }
  return { data: pngBytes, width: info.width, height: info.height };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseSvgLength(value: string | undefined): number {
  if (!value) return 0;
  const trimmed = value.trim();
  return /^(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/i.test(trimmed) ? Number.parseFloat(trimmed) : 0;
}

function adaptSvgForServiceBinding(prepared: PreparedSvg): {
  svg: string;
  files: Map<string, string | Uint8Array>;
} {
  // 1. Strip XML processing instructions (e.g. `<?xml version="1.0"?>`) which strict SVG services reject.
  let svg = prepared.sanitizedSvg.replace(/^\s*<\?xml\b[\s\S]*?\?>\s*/i, "");

  // 2. Apply explicit width / height / background onto the root <svg> element so services that
  //    read dimensions solely from SVG markup (like `camelrun-v2-svg-renderer`) honor options.
  const rootMatch = /<svg\b([^>]*?)(\/?)>/i.exec(svg);
  if (rootMatch && (prepared.width !== undefined || prepared.height !== undefined || prepared.background !== undefined)) {
    let attrs = rootMatch[1] ?? "";
    const selfClosing = rootMatch[2] === "/";

    const readAttr = (name: string): string | undefined => {
      const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs);
      return m ? (m[1] ?? m[2]) : undefined;
    };
    const setAttr = (name: string, value: string): void => {
      const re = new RegExp(`(\\b${name}\\s*=\\s*)(?:"[^"]*"|'[^']*')`, "i");
      if (re.test(attrs)) {
        attrs = attrs.replace(re, `$1"${escapeXmlAttr(value)}"`);
      } else {
        attrs = `${attrs} ${name}="${escapeXmlAttr(value)}"`;
      }
    };

    if (prepared.width !== undefined || prepared.height !== undefined) {
      const rawW = parseSvgLength(readAttr("width"));
      const rawH = parseSvgLength(readAttr("height"));
      const viewBoxRaw = readAttr("viewBox");
      const vbParts = viewBoxRaw?.trim().split(/[\s,]+/).map(Number);
      const vbW = vbParts?.length === 4 && Number.isFinite(vbParts[2]) && vbParts[2]! > 0 ? vbParts[2]! : 0;
      const vbH = vbParts?.length === 4 && Number.isFinite(vbParts[3]) && vbParts[3]! > 0 ? vbParts[3]! : 0;
      const intrinsicW = rawW || vbW;
      const intrinsicH = rawH || vbH;

      // Preserve the original coordinate space via viewBox before overriding width/height.
      if (!viewBoxRaw && intrinsicW > 0 && intrinsicH > 0) {
        setAttr("viewBox", `0 0 ${intrinsicW} ${intrinsicH}`);
      }

      let targetW = prepared.width;
      let targetH = prepared.height;
      if (targetW !== undefined && targetH === undefined && intrinsicW > 0 && intrinsicH > 0) {
        targetH = Math.max(1, Math.round((intrinsicH * targetW) / intrinsicW));
      } else if (targetH !== undefined && targetW === undefined && intrinsicW > 0 && intrinsicH > 0) {
        targetW = Math.max(1, Math.round((intrinsicW * targetH) / intrinsicH));
      }
      if (targetW !== undefined) setAttr("width", String(targetW));
      if (targetH !== undefined) setAttr("height", String(targetH));
    }

    const bgRect = prepared.background !== undefined
      ? `<rect width="100%" height="100%" fill="${escapeXmlAttr(prepared.background)}"/>`
      : "";
    const replacement = selfClosing
      ? (bgRect ? `<svg${attrs}>${bgRect}</svg>` : `<svg${attrs}/>`)
      : `<svg${attrs}>${bgRect}`;
    svg = svg.slice(0, rootMatch.index) + replacement + svg.slice(rootMatch.index + rootMatch[0].length);
  }

  // 3. Extract inline raster `data:image/(png|jpeg|jpg);base64,...` inside `<image>` elements into `files`
  //    so `camelrun-v2-svg-renderer`'s strict `<image href="name">` file map works seamlessly.
  //    The same picture placed twice is one file (the renderer takes 16 files).
  const files = new Map<string, string | Uint8Array>();
  const keys = new Map<string, string>();
  const parts: string[] = [];
  let pos = 0;
  for (const { local, value, start, end, quoted } of svgHrefs(svg)) {
    if (!quoted || local !== "image") continue;
    // As sanitizeSvg read it: entities decoded, trimmed.
    const data = inlineImageData(decodeXmlEntities(value).trim());
    if (!data) continue;
    let key = keys.get(data);
    if (!key) {
      key = `img_${keys.size}`;
      keys.set(data, key);
      files.set(key, data);
    }
    parts.push(svg.slice(pos, start), key);
    pos = end;
  }
  if (keys.size) {
    parts.push(svg.slice(pos));
    svg = parts.join("");
  }
  for (const [key, picture] of prepared.pictures ?? []) files.set(key, picture.bytes);
  checkSvgPictureFiles(files.size);
  return { svg, files };
}

/**
 * The request's JSON, written once into one buffer of its exact length: each resolved picture is base64-encoded straight
 * into it, 48 KiB at a time, so no whole-picture base64 string or whole-body string is ever made.
 */
function renderRequestBody(prepared: PreparedSvg): ReadableStream<Uint8Array> {
  const { svg, files } = adaptSvgForServiceBinding(prepared);
  const parts: (string | Uint8Array)[] = ['{"svg":', JSON.stringify(svg)];
  if (files.size) {
    parts.push(',"files":{');
    let comma = "";
    for (const [key, data] of files) {
      parts.push(comma, JSON.stringify(key), ':{"data":"', data, '"}');
      comma = ",";
    }
    parts.push("}");
  }
  for (const field of ["width", "height", "background"] as const) {
    if (prepared[field] !== undefined) parts.push(`,"${field}":`, JSON.stringify(prepared[field]));
  }
  parts.push("}");

  let length = 0;
  for (const part of parts) length += typeof part === "string" ? Buffer.byteLength(part) : 4 * Math.ceil(part.byteLength / 3);
  const body = new Uint8Array(length);
  const out = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  let offset = 0;
  const chunkBytes = 48 * 1024; // A multiple of three: only the last chunk has padding.
  for (const part of parts) {
    if (typeof part === "string") {
      offset += out.write(part, offset);
    } else {
      const bytes = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
      for (let start = 0; start < bytes.length; start += chunkBytes) {
        offset += out.write(bytes.toString("base64", start, start + chunkBytes), offset, "ascii");
      }
    }
  }
  // As a stream, the request reads this buffer itself: given a typed array, Node's Request keeps a copy too. The
  // voice worker streams request bodies the same way (duplex: "half").
  return new ReadableStream({ start(controller) { controller.enqueue(body); controller.close(); } });
}

async function renderViaServiceBinding(
  binding: SvgRendererServiceBinding,
  serviceUrl: string,
  prepared: PreparedSvg,
  timeoutMs: number,
): Promise<RenderedPng> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = prepared.signal ? AbortSignal.any([prepared.signal, timeout]) : timeout;
  try {
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: renderRequestBody(prepared),
      signal,
      duplex: "half",
    };
    const response = await waitForRender(signal, () => binding.fetch(new Request(serviceUrl, init)));
    const scripts = response.headers.get("x-fallback-scripts");
    if (scripts) console.log(JSON.stringify({ type: "svg_fallback_scripts", scripts: scripts.slice(0, 200) }));
    if (!response.ok) {
      const detail = (await waitForRender(signal, () => response.text().catch(() => ""))).slice(0, 512).trim();
      const message = `SVG renderer service returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
      throw response.status >= 500 ? new RenderPlatformError(message) : new Error(message);
    }
    const pngBytes = new Uint8Array(await waitForRender(signal, () => response.arrayBuffer()));
    return validateRenderedPng(pngBytes);
  } catch (error) {
    prepared.signal?.throwIfAborted();
    if (timeout.aborted) throw new RenderPlatformError(`renderSvg's renderer didn't answer in ${+(timeoutMs / 1000).toFixed(1)} seconds. Try again.`);
    throw error;
  }
}

async function resolveResvgCtor(
  initResult: unknown,
  explicitCtor?: ResvgConstructorLike,
): Promise<ResvgConstructorLike> {
  if (explicitCtor) return explicitCtor;
  if (typeof initResult === "function") {
    return initResult as ResvgConstructorLike;
  }
  if (initResult && typeof initResult === "object" && typeof (initResult as { Resvg?: unknown }).Resvg === "function") {
    return (initResult as { Resvg: ResvgConstructorLike }).Resvg;
  }
  const mod = (await import(RESVG_WASM_SPECIFIER)) as { Resvg?: ResvgConstructorLike };
  if (typeof mod.Resvg !== "function") {
    throw new Error(`@resvg/resvg-wasm module did not export a Resvg constructor`);
  }
  return mod.Resvg;
}

function renderViaResvg(ResvgCtor: ResvgConstructorLike, prepared: PreparedSvg): RenderedPng {
  const renderOpts: ResvgRenderOptionsLike = {
    font: { loadSystemFonts: false },
  };
  if (prepared.width !== undefined) {
    renderOpts.fitTo = { mode: "width", value: prepared.width };
  } else if (prepared.height !== undefined) {
    renderOpts.fitTo = { mode: "height", value: prepared.height };
  } else {
    renderOpts.fitTo = { mode: "original" };
  }
  if (prepared.background !== undefined) {
    renderOpts.background = prepared.background;
  }

  const instance = new ResvgCtor(inlineSvgPictures(prepared.sanitizedSvg, prepared.pictures), renderOpts);
  try {
    const w = instance.width;
    const h = instance.height;
    if (!w || !h) {
      throw new TypeError("SVG has no readable width or height (set width/height or viewBox on <svg>)");
    }
    if (w > IMAGE_RENDER_LIMITS.maxDimension || h > IMAGE_RENDER_LIMITS.maxDimension || w * h > IMAGE_RENDER_LIMITS.maxPixels) {
      throw new RangeError(
        `Rendered image ${w}x${h} exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} limit`,
      );
    }
    const rendered = instance.render();
    try {
      // Copy PNG bytes out of WASM linear memory before freeing the handle.
      const pngBytes = new Uint8Array(rendered.asPng());
      return validateRenderedPng(pngBytes);
    } finally {
      rendered.free?.();
    }
  } finally {
    instance.free?.();
  }
}

/**
 * Create a Cloudflare Workers–compatible SVG renderer backed by either a Worker service binding
 * (`POST /render`) or pure WASM (`@resvg/resvg-wasm` via `resvgInit`).
 */
export function createCfSvgRenderer(options: CfSvgRendererOptions = {}): CfSvgRenderer {
  const { serviceBinding, serviceUrl = DEFAULT_SVG_SERVICE_URL, timeoutMs = 15_000, resvgInit, Resvg } = options;
  let resvgReady: Promise<ResvgConstructorLike> | undefined;

  const getResvg = (): Promise<ResvgConstructorLike> => {
    if (!resvgReady) {
      resvgReady = (async () => {
        const initResult = resvgInit ? await resvgInit() : undefined;
        return resolveResvgCtor(initResult, Resvg);
      })().catch(error => {
        resvgReady = undefined;
        throw error;
      });
    }
    return resvgReady;
  };

  const renderSvg = async (svg: string, renderOptions: RenderSvgOptions = {}, internal?: RenderInternal): Promise<RenderedPng> => {
    internal?.signal?.throwIfAborted();
    const prepared = prepareSvgRender(svg, renderOptions, internal);

    if (serviceBinding) {
      return renderViaServiceBinding(serviceBinding, serviceUrl, prepared, timeoutMs);
    }

    if (resvgInit || Resvg) {
      const ResvgCtor = await getResvg();
      return renderViaResvg(ResvgCtor, prepared);
    }

    throw new Error(
      "SVG rendering is not configured: pass a Cloudflare Worker serviceBinding (e.g. env.SVG_RENDERER) or resvgInit (@resvg/resvg-wasm)",
    );
  };

  return Object.assign(renderSvg, { renderSvg });
}

/**
 * Pure SVG-to-PNG entrypoint for Cloudflare Workers.
 * Sanitizes the SVG via `sanitizeSvg`, enforces `IMAGE_RENDER_LIMITS`, and renders via
 * `options.serviceBinding` or `options.resvgInit` / `options.Resvg`.
 */
export async function renderSvgToPngPure(svg: string, options: PureRenderSvgOptions = {}): Promise<RenderedPng> {
  const { serviceBinding, serviceUrl, timeoutMs, resvgInit, Resvg, ...renderOptions } = options;
  const renderer = createCfSvgRenderer({ serviceBinding, serviceUrl, timeoutMs, resvgInit, Resvg });
  return renderer.renderSvg(svg, renderOptions);
}
