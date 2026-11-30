import type sharp from "sharp";
import type { SvgPicture } from "../types.ts";
import { FILE_LIMITS } from "../discord/files.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { decodeXmlEntities, inlineSvgPictures, localName, scanSvg, SVG_DECLARATION_ERROR, type SvgAttribute } from "./svg-scan.ts";

export { decodeXmlEntities } from "./svg-scan.ts";

/** Limits for deterministic local image rendering (`ctx.images.renderSvg` and `ctx.images.encodePng`). */
export const IMAGE_RENDER_LIMITS = Object.freeze({
  /** Maximum UTF-8 byte length of an SVG input string (256 KiB). */
  svgBytes: 256 * 1024,
  /** Maximum number of <use> elements in one SVG. */
  useElements: 256,
  /** Maximum total characters of text in all <style> elements. */
  styleCharacters: 64 * 1024,
  /** Maximum width or height in pixels for rendered/encoded PNGs. */
  maxDimension: 2048,
  /** Maximum pixel count (2048 * 2048). */
  maxPixels: 4_194_304,
  /** Maximum encoded PNG size in bytes (8 MiB, readable via ctx.files.read). */
  maxOutputBytes: 8 * 1024 * 1024,
  /** Maximum local renders/encodes per event (shared between renderSvg and encodePng). */
  perEvent: 16,
  /** Maximum length of a CSS background color string. */
  maxBackgroundChars: 64,
});

export interface RenderSvgOptions {
  width?: number;
  height?: number;
  background?: string;
  name?: string;
}

export interface RenderedPng {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface RenderInternal {
  maxSvgBytes?: number;
  pictures?: ReadonlyMap<string, SvgPicture>;
  signal?: AbortSignal;
}

/** A renderSvg failure on our side (storage or renderer). The event marks it as a platform fault. */
export class RenderPlatformError extends Error {
  override name = "RenderPlatformError";
}

/** Stop waiting even for storage and service bindings that ignore the signal. */
export async function waitForRender<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      start().then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function checkSvgPictureFiles(count: number, bot: string | null = null): void {
  if (count > 16) {
    limitHit("svg_picture_files", bot, null, 16);
    throw new RangeError(`renderSvg draws at most 16 different pictures in one SVG, counting asset:, pic_ and Discord links and its own data: images together; this one has ${count}.`);
  }
}

/**
 * Optional pure-Workers / custom backend override for `renderSvgToPng` and `encodeRgbaToPng`.
 * When registered (e.g. via `cf-image-render.ts` in Cloudflare Workers), native `sharp` is never loaded.
 */
export interface ImageRenderOverride {
  /** Gets the SVG unsanitized: it must sanitize with the byte allowance and picture keys, as createCfSvgRenderer does. */
  renderSvgToPng?: (svg: string, options?: RenderSvgOptions, internal?: RenderInternal) => Promise<RenderedPng>;
  encodeRgbaToPng?: (rgba: Uint8Array, width: number, height: number) => Promise<RenderedPng>;
}

let imageRenderOverride: ImageRenderOverride | null = null;

/** Register (or clear with `null`) a pure-Workers image rendering backend override. */
export function registerImageRenderer(override: ImageRenderOverride | null): void {
  imageRenderOverride = override;
}

let sharpModule: Promise<typeof sharp> | undefined;
async function getSharp(): Promise<typeof sharp> {
  if (!sharpModule) {
    sharpModule = import("sharp").then(mod => {
      const s = mod.default;
      // Keep native rendering bounded in threads and memory; do not retain decoded pixels between events.
      s.concurrency(1);
      s.cache(false);
      return s;
    });
  }
  return sharpModule;
}

const PNG_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** Validate and normalize an optional output `.png` file name (matches src/discord/files.ts rules). */
export function normalizePngName(name: unknown, fallback: string): string {
  if (name === undefined || name === null) return fallback;
  if (typeof name !== "string") throw new TypeError("name must be a string");
  const trimmed = name.trim();
  if (!trimmed) throw new TypeError("name must not be empty");
  const withExt = trimmed.includes(".") ? trimmed : `${trimmed}.png`;
  if (withExt.length > FILE_LIMITS.name || !PNG_NAME.test(withExt)) {
    throw new TypeError(`name must be up to ${FILE_LIMITS.name} letters, digits, ".", "_" or "-", ending in .png`);
  }
  if (!withExt.toLowerCase().endsWith(".png")) {
    throw new TypeError("name must end with .png");
  }
  return withExt;
}

/** Strip CSS comments and decode CSS backslash escapes so `u\72l(...)` or `@\69mport` cannot bypass checks. */
function normalizeCss(css: string): string {
  const parts: string[] = [];
  let pos = 0;
  for (;;) {
    const start = css.indexOf("/*", pos);
    if (start < 0) break;
    const end = css.indexOf("*/", start + 2);
    if (end < 0) break;
    parts.push(css.slice(pos, start));
    pos = end + 2;
  }
  parts.push(css.slice(pos));
  return parts.join("")
    .replace(/\\(?:\r\n|[\r\n\f])/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([\s\S])/g, (_whole, hex?: string, literal?: string) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
      }
      return literal ?? "";
    });
}

const SAFE_FRAGMENT = /^#[A-Za-z0-9_.:-]+$/;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * Strict allowlist for SVG resource references (`href`, `*:href`, `src`, CSS `url(...)`).
 * Only local `#fragment` references and inline base64 raster images (`png`, `jpeg`, `webp`, `gif`) are permitted.
 * Everything else (`http:`, `https:`, `file:`, `ftp:`, `//`, relative paths, `data:image/svg+xml`, etc.) is rejected.
 */
export function isSafeSvgRef(raw: string): boolean {
  return isSafeDecodedSvgRef(decodeXmlEntities(raw));
}

function isSafeDecodedSvgRef(value: string): boolean {
  const decoded = value.trim();
  if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return false;
  if (SAFE_FRAGMENT.test(decoded)) return true;
  if (SAFE_DATA_IMAGE.test(decoded)) return true;
  return false;
}

const FORBIDDEN_ELEMENTS = new Set([
  "script", "foreignobject", "iframe", "embed", "object", "audio", "video", "include",
]);

function checkCssBlock(value: string, where: string): void {
  const css = normalizeCss(value);
  if (/@import\b/i.test(css)) {
    throw new TypeError(`${where} must not use @import`);
  }
  checkCssUrls(css, where);
}

function checkCssUrls(css: string, where: string): void {
  const url = /\burl\s*\(\s*/gi;
  const next = new Map<string, number>();
  // A quoted target can contain ')'. Keep each lookahead until the cursor passes it.
  function findNext(ch: string, from: number): number {
    const cached = next.get(ch);
    if (cached !== undefined && cached >= from) return cached;
    const found = css.indexOf(ch, from);
    const end = found < 0 ? css.length : found;
    next.set(ch, end);
    return end;
  }

  while (url.exec(css)) {
    let start = url.lastIndex;
    let end = findNext(")", start);
    let close = end;
    const quote = css[start];
    if (quote === '"' || quote === "'") {
      const quoteEnd = findNext(quote, start + 1);
      let afterQuote = quoteEnd + 1;
      while (afterQuote < css.length && /\s/.test(css[afterQuote]!)) afterQuote++;
      if (css[afterQuote] === ")") {
        start++;
        end = quoteEnd;
        close = afterQuote;
      }
    }
    if (!isSafeDecodedSvgRef(css.slice(start, end))) {
      throw new TypeError(`${where} must not reference external resources: only #fragment and inline data:image/(png|jpeg|webp|gif);base64,... are allowed`);
    }
    url.lastIndex = close + 1;
  }
}

function checkAttribute(attr: SvgAttribute, local: string, imageKeys?: ReadonlySet<string>): void {
  const { name: rawName, value: rawValue } = attr;
  const lower = rawName.toLowerCase();

  // XML namespace declarations (`xmlns` / `xmlns:*`) are identifiers, never fetched.
  if (lower === "xmlns" || lower.startsWith("xmlns:")) return;

  if (lower === "xml:base") {
    throw new TypeError("svg must not use xml:base");
  }

  if (local === "href" || local === "src") {
    if (local === "href" && attr.local === "image" && imageKeys?.has(decodeXmlEntities(rawValue).trim())) return;
    if (!isSafeSvgRef(rawValue)) {
      const hint = local === "href" ? " (asset:NAME, pic_ ids and Discord avatar links work in <image href>)" : "";
      throw new TypeError(`svg ${rawName} must only reference #fragment or inline data:image/(png|jpeg|webp|gif);base64,... data URIs${hint}`);
    }
    return;
  }

  if (local === "style") {
    checkCssBlock(decodeXmlEntities(rawValue), "svg style attribute");
    return;
  }

  // Presentation attributes like fill="url(#grad)", clip-path="url(#c)", filter="url(#f)".
  if (rawValue.includes("(") || rawValue.includes("\\") || rawValue.includes("&#")) {
    const normalized = normalizeCss(decodeXmlEntities(rawValue));
    checkCssUrls(normalized, `svg ${rawName}`);
  }
}

export function checkSvgBytes(svg: string | number, maxBytes: number = IMAGE_RENDER_LIMITS.svgBytes): number {
  const bytes = typeof svg === "number" ? svg : Buffer.byteLength(svg, "utf8");
  if (bytes > maxBytes) {
    const size = maxBytes === IMAGE_RENDER_LIMITS.svgBytes ? " (256 KiB)" : "";
    throw new RangeError(`svg is ${bytes} bytes; at most ${maxBytes} bytes${size}`);
  }
  return bytes;
}

interface SvgElementSpan {
  local: string;
  start: number;
  end: number;
  firstUse: number;
  afterUse: number;
}

interface SvgId {
  elements: SvgElementSpan[];
  uses: number[];
}

function checkUseCopies(ids: Map<string, SvgId>, useCount: number): void {
  const lengths = new Array<number>(useCount).fill(0);
  let nestedId: string | undefined;
  for (const [id, { elements, uses }] of ids) {
    if (!uses.length) continue;
    let longest = 0;
    let ref = 0;
    for (const element of elements) {
      // Scanner offsets measure UTF-16 string length, including the closing tag.
      longest = Math.max(longest, element.end - element.start);
      if (element.firstUse === element.afterUse) continue;
      nestedId ??= id;
      // Both lists are in opening order, even when several elements have this id.
      while (ref < uses.length && uses[ref] < element.firstUse) ref++;
      if (ref < uses.length && uses[ref] < element.afterUse) {
        throw new TypeError(`svg <use href="#${id}"> copies an element that holds it: a <use> can't copy itself.`);
      }
    }
    // Each <use> copies one target. Count the longest match across its hrefs.
    for (const use of uses) lengths[use] = Math.max(lengths[use], longest);
  }
  if (nestedId !== undefined) {
    throw new TypeError(`svg <use href="#${nestedId}"> copies an element that holds a <use>: a <use> can't copy another <use>. Point it at the shapes themselves.`);
  }
  if (lengths.reduce((total, length) => total + length, 0) > IMAGE_RENDER_LIMITS.svgBytes) {
    limitHit("svg_use_copies", null, null, IMAGE_RENDER_LIMITS.svgBytes);
    throw new RangeError("svg <use> elements copy more than 256 KiB of SVG in all; copy smaller parts, or fewer.");
  }
}

/**
 * Validate and sanitize an SVG string before handing it to sharp/librsvg.
 * Uses a quote-aware scanner (no naive regex tag matching) to prevent SSRF, LFI, XXE, and DoS.
 * Returns UTF-8 bytes with XML comments stripped.
 */
export function sanitizeSvg(svg: string, options: { maxBytes?: number; imageKeys?: ReadonlySet<string> } = {}): Buffer {
  if (typeof svg !== "string") throw new TypeError("svg must be a string");
  if (svg.includes("\0")) throw new TypeError("svg must not contain null bytes");
  if (!svg.trim()) throw new TypeError("svg must not be empty");
  checkSvgBytes(svg, options.maxBytes ?? IMAGE_RENDER_LIMITS.svgBytes);

  const out: string[] = [];
  let copyFrom = 0;
  let hasSvgRoot = false;
  let style: string[] | undefined;
  let styleCharacters = 0;
  const stack: SvgElementSpan[] = [];
  const ids = new Map<string, SvgId>();
  let useCount = 0;

  function idEntry(id: string): SvgId {
    let entry = ids.get(id);
    if (!entry) {
      entry = { elements: [], uses: [] };
      ids.set(id, entry);
    }
    return entry;
  }

  function closeElement(end: number) {
    const element = stack.pop()!;
    element.end = end;
    element.afterUse = useCount;
  }

  for (const token of scanSvg(svg)) {
    switch (token.kind) {
      case "error":
        throw new TypeError(token.message);
      case "declaration":
        throw new TypeError(SVG_DECLARATION_ERROR);
      case "instruction":
        if (!/^xml(?:\s|$)/i.test(svg.slice(token.start, token.end))) {
          throw new TypeError("svg must not contain XML processing instructions (such as xml-stylesheet)");
        }
        break;
      case "comment": {
        const before = svg.slice(copyFrom, token.start);
        // Removing a comment must not finish an XML entity across two CSS text tokens.
        out.push(style ? before.replace(/&(#x[\da-f]*|#\d*|[a-z]*)$/i, "&amp;$1") : before);
        copyFrom = token.end;
        break;
      }
      case "text":
      case "cdata":
        if (style) {
          styleCharacters += token.end - token.start;
          if (styleCharacters > IMAGE_RENDER_LIMITS.styleCharacters) {
            limitHit("svg_style_characters", null, null, IMAGE_RENDER_LIMITS.styleCharacters);
            throw new RangeError(`svg <style> text is ${styleCharacters} characters; at most ${IMAGE_RENDER_LIMITS.styleCharacters} (64 KiB) in one SVG`);
          }
          const value = svg.slice(token.start, token.end);
          style.push(token.kind === "text" ? decodeXmlEntities(value) : value);
        }
        break;
      case "open":
        if (style) throw new TypeError("svg <style> must hold only CSS text: no elements inside it");
        if (FORBIDDEN_ELEMENTS.has(token.local)) throw new TypeError(`svg element <${token.tag}> is not allowed`);
        if (token.local === "svg") hasSvgRoot = true;
        stack.push({ local: token.local, start: token.start, end: 0, firstUse: useCount, afterUse: 0 });
        if (token.local === "use") {
          useCount++;
          if (useCount > IMAGE_RENDER_LIMITS.useElements) {
            limitHit("svg_use_elements", null, null, IMAGE_RENDER_LIMITS.useElements);
            throw new RangeError(`svg has more than ${IMAGE_RENDER_LIMITS.useElements} <use> elements; draw repeated parts directly, or fewer of them.`);
          }
        }
        break;
      case "attribute": {
        const attr = token.attribute;
        const local = localName(attr.name);
        checkAttribute(attr, local, options.imageKeys);
        if (local === "id") {
          idEntry(decodeXmlEntities(attr.value).trim()).elements.push(stack[stack.length - 1]);
        } else if (attr.local === "use" && local === "href") {
          const ref = decodeXmlEntities(attr.value).trim();
          if (ref.startsWith("#")) idEntry(ref.slice(1)).uses.push(useCount - 1);
        }
        break;
      }
      case "endOpen":
        if (token.selfClosing) closeElement(token.end);
        else if (token.local === "style") style = [];
        break;
      case "close": {
        const element = stack[stack.length - 1];
        if (!element) throw new TypeError("svg contains malformed tag markup");
        if (token.local !== element.local) throw new TypeError(`svg closes <${token.local}> while <${element.local}> is open`);
        closeElement(token.end);
        if (style) {
          checkCssBlock(style.join(""), "svg <style>");
          style = undefined;
        }
        break;
      }
    }
  }

  if (style) checkCssBlock(style.join(""), "svg <style>");
  if (!hasSvgRoot) throw new TypeError("svg must contain an <svg> root element");
  while (stack.length) closeElement(svg.length);
  checkUseCopies(ids, useCount);
  out.push(svg.slice(copyFrom));
  return Buffer.from(out.join(""), "utf8");
}

function checkDimension(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > IMAGE_RENDER_LIMITS.maxDimension) {
    throw new RangeError(`${name} must be an integer from 1 to ${IMAGE_RENDER_LIMITS.maxDimension}`);
  }
  return value;
}

/** renderSvg's width, height and background, checked as both renderers check them: before any picture is read. */
export function checkRenderOptions(options: { width?: unknown; height?: unknown; background?: unknown }):
  { width?: number; height?: number; background?: string } {
  const width = options.width === undefined ? undefined : checkDimension(options.width, "width");
  const height = options.height === undefined ? undefined : checkDimension(options.height, "height");
  if (width !== undefined && height !== undefined && width * height > IMAGE_RENDER_LIMITS.maxPixels) {
    throw new RangeError(`Rendered image ${width}x${height} exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} limit`);
  }
  let background: string | undefined;
  if (options.background !== undefined) {
    if (typeof options.background !== "string" || !options.background.trim() || options.background.length > IMAGE_RENDER_LIMITS.maxBackgroundChars) {
      throw new TypeError(`background must be a CSS color string (up to ${IMAGE_RENDER_LIMITS.maxBackgroundChars} characters)`);
    }
    background = options.background.trim();
  }

  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(background !== undefined ? { background } : {}),
  };
}

/** Render a sanitized SVG string to a PNG buffer with strict size, pixel, and security bounds. */
export async function renderSvgToPng(svg: string, options: RenderSvgOptions = {}, internal: RenderInternal = {}): Promise<RenderedPng> {
  const checked = checkRenderOptions(options);
  internal.signal?.throwIfAborted();
  // The override sanitizes the SVG itself (createCfSvgRenderer does).
  if (imageRenderOverride?.renderSvgToPng) {
    return imageRenderOverride.renderSvgToPng(svg, {
      ...checked,
      ...(options.name !== undefined ? { name: options.name } : {}),
    }, internal);
  }
  const { width, height, background } = checked;
  const clean = sanitizeSvg(svg, { maxBytes: internal.maxSvgBytes, imageKeys: new Set(internal.pictures?.keys()) });
  const sanitized = internal.pictures?.size ? Buffer.from(inlineSvgPictures(clean.toString("utf8"), internal.pictures)) : clean;
  const s = await getSharp();

  let meta: sharp.Metadata;
  try {
    meta = await s(sanitized, { limitInputPixels: IMAGE_RENDER_LIMITS.maxPixels, failOn: "error" }).metadata();
  } catch (error) {
    const message = (error as Error).message || "Invalid SVG";
    if (/pixel limit/i.test(message)) {
      throw new RangeError(`SVG exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} pixel limit`);
    }
    throw new TypeError(`Could not parse SVG: ${message}`);
  }

  const intrinsicW = meta.width ?? 0;
  const intrinsicH = meta.height ?? 0;
  if (!intrinsicW || !intrinsicH) {
    throw new TypeError("SVG has no readable width or height (set width/height or viewBox on <svg>)");
  }

  // Determine target dimensions and validate bounds before rasterizing.
  let targetW: number;
  let targetH: number;
  if (width !== undefined && height !== undefined) {
    targetW = width;
    targetH = height;
  } else if (width !== undefined) {
    targetW = width;
    targetH = Math.max(1, Math.round((intrinsicH * width) / intrinsicW));
  } else if (height !== undefined) {
    targetH = height;
    targetW = Math.max(1, Math.round((intrinsicW * height) / intrinsicH));
  } else {
    targetW = intrinsicW;
    targetH = intrinsicH;
  }

  if (targetW > IMAGE_RENDER_LIMITS.maxDimension || targetH > IMAGE_RENDER_LIMITS.maxDimension || targetW * targetH > IMAGE_RENDER_LIMITS.maxPixels) {
    throw new RangeError(`Rendered image ${targetW}x${targetH} exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} limit`);
  }

  // Scale rasterization density so upscaled SVGs render crisply without exceeding the pixel cap.
  let density = 72;
  if (width !== undefined || height !== undefined) {
    const scale = Math.max(targetW / intrinsicW, targetH / intrinsicH);
    if (scale > 1) {
      const maxScale = Math.min(
        IMAGE_RENDER_LIMITS.maxDimension / intrinsicW,
        IMAGE_RENDER_LIMITS.maxDimension / intrinsicH,
        Math.sqrt(IMAGE_RENDER_LIMITS.maxPixels / (intrinsicW * intrinsicH)),
      );
      density = Math.max(72, Math.min(2400, Math.floor(72 * Math.min(scale, maxScale))));
    }
  }

  try {
    let pipeline = s(sanitized, { limitInputPixels: IMAGE_RENDER_LIMITS.maxPixels, density, failOn: "error" });
    if (width !== undefined && height !== undefined) {
      pipeline = pipeline.resize(width, height, { fit: "fill" });
    } else if (width !== undefined || height !== undefined) {
      pipeline = pipeline.resize(targetW, targetH, { fit: "inside" });
    }
    if (background !== undefined) {
      pipeline = pipeline.flatten({ background });
    }
    const { data, info } = await pipeline.png().toBuffer({ resolveWithObject: true });
    if (info.width > IMAGE_RENDER_LIMITS.maxDimension || info.height > IMAGE_RENDER_LIMITS.maxDimension || info.width * info.height > IMAGE_RENDER_LIMITS.maxPixels) {
      throw new RangeError(`Rendered image ${info.width}x${info.height} exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} limit`);
    }
    if (data.byteLength > IMAGE_RENDER_LIMITS.maxOutputBytes) {
      throw new RangeError(`Rendered PNG is ${(data.byteLength / 1024 / 1024).toFixed(1)} MiB; at most ${IMAGE_RENDER_LIMITS.maxOutputBytes / 1024 / 1024} MiB`);
    }
    return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height };
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) throw error;
    const message = (error as Error).message || "SVG render failed";
    if (/Unable to parse color/i.test(message)) throw new TypeError(`Invalid background color "${background}": ${message}`);
    if (/pixel limit/i.test(message)) throw new RangeError(`SVG exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} pixel limit`);
    throw new Error(`Could not render SVG: ${message}`);
  }
}

/** Encode raw RGBA8 pixel bytes (`width * height * 4` bytes) to a PNG buffer natively via sharp. */
export async function encodeRgbaToPng(rgba: Uint8Array, widthInput: unknown, heightInput: unknown): Promise<RenderedPng> {
  const width = checkDimension(widthInput, "width");
  const height = checkDimension(heightInput, "height");
  if (width * height > IMAGE_RENDER_LIMITS.maxPixels) {
    throw new RangeError(`Image ${width}x${height} exceeds the ${IMAGE_RENDER_LIMITS.maxPixels} pixel limit`);
  }
  const expected = width * height * 4;
  if (!(rgba instanceof Uint8Array)) throw new TypeError("rgba must be a Uint8Array or ArrayBuffer");
  if (rgba.byteLength !== expected) {
    throw new RangeError(`rgba byteLength is ${rgba.byteLength}; expected ${expected} (${width} * ${height} * 4 for RGBA8)`);
  }
  if (imageRenderOverride?.encodeRgbaToPng) {
    return imageRenderOverride.encodeRgbaToPng(rgba, width, height);
  }
  const s = await getSharp();
  const buf = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const { data, info } = await s(buf, {
    raw: { width, height, channels: 4 },
    limitInputPixels: IMAGE_RENDER_LIMITS.maxPixels,
  }).png().toBuffer({ resolveWithObject: true });
  if (data.byteLength > IMAGE_RENDER_LIMITS.maxOutputBytes) {
    throw new RangeError(`Encoded PNG is ${(data.byteLength / 1024 / 1024).toFixed(1)} MiB; at most ${IMAGE_RENDER_LIMITS.maxOutputBytes / 1024 / 1024} MiB`);
  }
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height };
}
