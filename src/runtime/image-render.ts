import type sharp from "sharp";
import { FILE_LIMITS } from "../discord/files.ts";

/** Limits for deterministic local image rendering (`ctx.images.renderSvg` and `ctx.images.encodePng`). */
export const IMAGE_RENDER_LIMITS = Object.freeze({
  /** Maximum UTF-8 byte length of an SVG input string (256 KiB). */
  svgBytes: 256 * 1024,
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

/**
 * Optional pure-Workers / custom backend override for `renderSvgToPng` and `encodeRgbaToPng`.
 * When registered (e.g. via `cf-image-render.ts` in Cloudflare Workers), native `sharp` is never loaded.
 */
export interface ImageRenderOverride {
  /** Gets the SVG unsanitized: it must run sanitizeSvg itself (with `internal.maxSvgBytes`), as createCfSvgRenderer does. */
  renderSvgToPng?: (svg: string, options?: RenderSvgOptions, internal?: { maxSvgBytes?: number }) => Promise<RenderedPng>;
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

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  colon: ":", tab: "\t", newline: "\n", nbsp: " ",
};

/** Decode XML numeric and common named character references (used to prevent entity-obfuscated URLs). */
export function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));/g, (whole, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return named && Object.hasOwn(NAMED_ENTITIES, named.toLowerCase()) ? NAMED_ENTITIES[named.toLowerCase()]! : whole;
  });
}

/** Strip CSS comments and decode CSS backslash escapes so `u\72l(...)` or `@\69mport` cannot bypass checks. */
function normalizeCss(css: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return withoutComments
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
  const decoded = decodeXmlEntities(raw).trim();
  if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return false;
  if (SAFE_FRAGMENT.test(decoded)) return true;
  if (SAFE_DATA_IMAGE.test(decoded)) return true;
  return false;
}

const FORBIDDEN_ELEMENTS = new Set([
  "script", "foreignobject", "iframe", "embed", "object", "audio", "video", "include",
]);

function checkCssBlock(rawCss: string, where: string): void {
  const css = normalizeCss(decodeXmlEntities(rawCss));
  if (/@import\b/i.test(css)) {
    throw new TypeError(`${where} must not use @import`);
  }
  const urlRe = /\burl\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(css)) !== null) {
    const target = match[1] ?? match[2] ?? match[3] ?? "";
    if (!isSafeSvgRef(target)) {
      throw new TypeError(`${where} must not reference external resources: only #fragment and inline data:image/(png|jpeg|webp|gif);base64,... are allowed`);
    }
  }
}

function checkAttribute(rawName: string, rawValue: string): void {
  const lower = rawName.toLowerCase();
  const colon = lower.lastIndexOf(":");
  const local = colon >= 0 ? lower.slice(colon + 1) : lower;

  // XML namespace declarations (`xmlns` / `xmlns:*`) are identifiers, never fetched.
  if (lower === "xmlns" || lower.startsWith("xmlns:")) return;

  if (lower === "xml:base") {
    throw new TypeError("svg must not use xml:base");
  }

  if (local === "href" || local === "src") {
    if (!isSafeSvgRef(rawValue)) {
      const hint = local === "href" ? " (asset:NAME, pic_ ids and Discord avatar links work in <image href>)" : "";
      throw new TypeError(`svg ${rawName} must only reference #fragment or inline data:image/(png|jpeg|webp|gif);base64,... data URIs${hint}`);
    }
    return;
  }

  if (local === "style") {
    checkCssBlock(rawValue, "svg style attribute");
    return;
  }

  // Presentation attributes like fill="url(#grad)", clip-path="url(#c)", filter="url(#f)".
  if (rawValue.includes("(") || rawValue.includes("\\") || rawValue.includes("&#")) {
    const normalized = normalizeCss(decodeXmlEntities(rawValue));
    const urlRe = /\burl\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
    let match: RegExpExecArray | null;
    while ((match = urlRe.exec(normalized)) !== null) {
      const target = match[1] ?? match[2] ?? match[3] ?? "";
      if (!isSafeSvgRef(target)) {
        throw new TypeError(`svg ${rawName} must not reference external resources: only #fragment and inline data:image/(png|jpeg|webp|gif);base64,... are allowed`);
      }
    }
  }
}

export function checkSvgBytes(svg: string, maxBytes: number = IMAGE_RENDER_LIMITS.svgBytes): number {
  const bytes = Buffer.byteLength(svg, "utf8");
  if (bytes > maxBytes) {
    const size = maxBytes === IMAGE_RENDER_LIMITS.svgBytes ? " (256 KiB)" : "";
    throw new RangeError(`svg is ${bytes} bytes; at most ${maxBytes} bytes${size}`);
  }
  return bytes;
}

/**
 * Validate and sanitize an SVG string before handing it to sharp/librsvg.
 * Uses a quote-aware scanner (no naive regex tag matching) to prevent SSRF, LFI, XXE, and DoS.
 * Returns UTF-8 bytes with XML comments stripped.
 */
export function sanitizeSvg(svg: string, options: { maxBytes?: number } = {}): Buffer {
  if (typeof svg !== "string") throw new TypeError("svg must be a string");
  if (svg.includes("\0")) throw new TypeError("svg must not contain null bytes");
  if (!svg.trim()) throw new TypeError("svg must not be empty");
  checkSvgBytes(svg, options.maxBytes ?? IMAGE_RENDER_LIMITS.svgBytes);

  const out: string[] = [];
  const len = svg.length;
  let i = 0;
  let hasSvgRoot = false;
  let inStyle = false;
  let styleBuf = "";

  const push = (chunk: string) => {
    out.push(chunk);
    if (inStyle) styleBuf += chunk;
  };

  while (i < len) {
    const lt = svg.indexOf("<", i);
    if (lt === -1) {
      push(svg.slice(i));
      break;
    }
    if (lt > i) push(svg.slice(i, lt));
    i = lt;

    // Comment: <!-- ... -->
    if (svg.startsWith("<!--", i)) {
      const end = svg.indexOf("-->", i + 4);
      if (end === -1) throw new TypeError("svg contains an unclosed XML comment");
      i = end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (svg.startsWith("<![CDATA[", i)) {
      const end = svg.indexOf("]]>", i + 9);
      if (end === -1) throw new TypeError("svg contains an unclosed CDATA section");
      const content = svg.slice(i + 9, end);
      out.push(svg.slice(i, end + 3));
      if (inStyle) styleBuf += content;
      i = end + 3;
      continue;
    }

    // DTD / ENTITY / other `<!...` declarations: always refused (prevents XXE & billion-laughs).
    if (svg.startsWith("<!", i)) {
      throw new TypeError("svg must not contain DOCTYPE, ENTITY, or DTD declarations");
    }

    // Processing instructions: only `<?xml ...?>` is permitted (reject `<?xml-stylesheet ...?>` etc.).
    if (svg.startsWith("<?", i)) {
      const end = svg.indexOf("?>", i + 2);
      if (end === -1) throw new TypeError("svg contains an unclosed processing instruction");
      const body = svg.slice(i + 2, end);
      if (!/^xml(?:\s|$)/i.test(body)) {
        throw new TypeError("svg must not contain XML processing instructions (such as xml-stylesheet)");
      }
      out.push(svg.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    // Closing tag: </name>
    if (svg.startsWith("</", i)) {
      const end = svg.indexOf(">", i + 2);
      if (end === -1) throw new TypeError("svg contains an unclosed closing tag");
      const closeName = svg.slice(i + 2, end).trim().toLowerCase();
      const colon = closeName.lastIndexOf(":");
      const local = colon >= 0 ? closeName.slice(colon + 1) : closeName;
      if (inStyle && local === "style") {
        checkCssBlock(styleBuf, "svg <style>");
        inStyle = false;
        styleBuf = "";
      }
      out.push(svg.slice(i, end + 1));
      i = end + 1;
      continue;
    }

    // Opening or self-closing tag: scan quote-aware to its closing `>`.
    let cursor = i + 1;
    while (cursor < len && /[\s]/.test(svg[cursor]!)) cursor++;
    const nameStart = cursor;
    while (cursor < len && /[A-Za-z0-9_.:-]/.test(svg[cursor]!)) cursor++;
    const tagName = svg.slice(nameStart, cursor);
    if (!tagName) throw new TypeError("svg contains malformed tag markup");

    const lowerTag = tagName.toLowerCase();
    const colon = lowerTag.lastIndexOf(":");
    const localTag = colon >= 0 ? lowerTag.slice(colon + 1) : lowerTag;
    if (FORBIDDEN_ELEMENTS.has(localTag)) {
      throw new TypeError(`svg element <${tagName}> is not allowed`);
    }
    if (localTag === "svg") hasSvgRoot = true;

    let selfClosing = false;
    while (cursor < len) {
      while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
      if (cursor >= len) throw new TypeError(`svg tag <${tagName}> is not closed`);
      if (svg[cursor] === ">") { cursor++; break; }
      if (svg[cursor] === "/" && svg[cursor + 1] === ">") { selfClosing = true; cursor += 2; break; }

      // Attribute name
      const attrStart = cursor;
      while (cursor < len && /[^\s=/>"'<]/.test(svg[cursor]!)) cursor++;
      const attrName = svg.slice(attrStart, cursor);
      if (!attrName) throw new TypeError(`svg tag <${tagName}> has malformed attributes`);

      while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
      let attrValue = "";
      if (svg[cursor] === "=") {
        cursor++;
        while (cursor < len && /\s/.test(svg[cursor]!)) cursor++;
        if (cursor >= len) throw new TypeError(`svg attribute ${attrName} is missing a value`);
        const quote = svg[cursor];
        if (quote === '"' || quote === "'") {
          cursor++;
          const valStart = cursor;
          const valEnd = svg.indexOf(quote, cursor);
          if (valEnd === -1) throw new TypeError(`svg attribute ${attrName} has an unclosed quote`);
          attrValue = svg.slice(valStart, valEnd);
          cursor = valEnd + 1;
        } else {
          const valStart = cursor;
          while (cursor < len && /[^\s/>]/.test(svg[cursor]!)) cursor++;
          attrValue = svg.slice(valStart, cursor);
        }
      }
      checkAttribute(attrName, attrValue);
    }

    if (inStyle) {
      // Nested tag inside <style> shouldn't happen in valid SVG; check any accumulated CSS.
      checkCssBlock(styleBuf, "svg <style>");
    }
    if (localTag === "style" && !selfClosing) {
      inStyle = true;
      styleBuf = "";
    }
    out.push(svg.slice(i, cursor));
    i = cursor;
  }

  if (inStyle) checkCssBlock(styleBuf, "svg <style>");
  if (!hasSvgRoot) throw new TypeError("svg must contain an <svg> root element");
  return Buffer.from(out.join(""), "utf8");
}

function checkDimension(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > IMAGE_RENDER_LIMITS.maxDimension) {
    throw new RangeError(`${name} must be an integer from 1 to ${IMAGE_RENDER_LIMITS.maxDimension}`);
  }
  return value;
}

/** Render a sanitized SVG string to a PNG buffer with strict size, pixel, and security bounds. */
export async function renderSvgToPng(svg: string, options: RenderSvgOptions = {}, internal: { maxSvgBytes?: number } = {}): Promise<RenderedPng> {
  const width = options.width === undefined ? undefined : checkDimension(options.width, "width");
  const height = options.height === undefined ? undefined : checkDimension(options.height, "height");
  let background: string | undefined;
  if (options.background !== undefined) {
    if (typeof options.background !== "string" || !options.background.trim() || options.background.length > IMAGE_RENDER_LIMITS.maxBackgroundChars) {
      throw new TypeError(`background must be a CSS color string (up to ${IMAGE_RENDER_LIMITS.maxBackgroundChars} characters)`);
    }
    background = options.background.trim();
  }

  // The override sanitizes the SVG itself (createCfSvgRenderer does): once is enough for an SVG of inlined pictures.
  if (imageRenderOverride?.renderSvgToPng) {
    return imageRenderOverride.renderSvgToPng(svg, {
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
    }, internal);
  }
  const sanitized = sanitizeSvg(svg, { maxBytes: internal.maxSvgBytes });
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
