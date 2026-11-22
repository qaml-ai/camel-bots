// Host-side SVG -> PNG renderer using @resvg/resvg-wasm with static WASM module import.
// Zero runtime WebAssembly.compile(); enforces strict SSRF/XXE/LFI sanitization + pixel/byte caps.

import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "../node_modules/@resvg/resvg-wasm/index_bg.wasm";
import { getDefaultFontBytes } from "./font-data.ts";
import { checkDimension, IMAGE_RENDER_LIMITS, sanitizeSvg } from "./svg-sanitize.ts";

let initPromise: Promise<void> | null = null;

async function ensureResvgInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = initWasm(resvgWasm);
  }
  await initPromise;
}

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

export async function renderSvg(svg: string, opts: RenderSvgOptions = {}): Promise<RenderedPng> {
  const width = opts.width === undefined ? undefined : checkDimension(opts.width, "width");
  const height = opts.height === undefined ? undefined : checkDimension(opts.height, "height");
  let background: string | undefined;
  if (opts.background !== undefined) {
    if (
      typeof opts.background !== "string" ||
      !opts.background.trim() ||
      opts.background.length > IMAGE_RENDER_LIMITS.maxBackgroundChars
    ) {
      throw new TypeError(
        `background must be a CSS color string (up to ${IMAGE_RENDER_LIMITS.maxBackgroundChars} characters)`,
      );
    }
    background = opts.background.trim();
  }

  const sanitized = sanitizeSvg(svg);
  await ensureResvgInitialized();

  const fitTo =
    width !== undefined
      ? { mode: "width" as const, value: width }
      : height !== undefined
        ? { mode: "height" as const, value: height }
        : { mode: "original" as const };

  let resvg: InstanceType<typeof Resvg>;
  try {
    resvg = new Resvg(sanitized, {
      background,
      fitTo,
      font: {
        fontBuffers: [getDefaultFontBytes()],
        defaultFontFamily: "Noto Mono",
        sansSerifFamily: "Noto Mono",
        serifFamily: "Noto Mono",
        monospaceFamily: "Noto Mono",
        loadSystemFonts: false,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new TypeError(`Could not parse SVG: ${message}`);
  }

  try {
    const rendered = resvg.render();
    try {
      const outW = rendered.width;
      const outH = rendered.height;
      if (
        outW < 1 ||
        outH < 1 ||
        outW > IMAGE_RENDER_LIMITS.maxDimension ||
        outH > IMAGE_RENDER_LIMITS.maxDimension ||
        outW * outH > IMAGE_RENDER_LIMITS.maxPixels
      ) {
        throw new RangeError(
          `Rendered image ${outW}x${outH} exceeds the ${IMAGE_RENDER_LIMITS.maxDimension}x${IMAGE_RENDER_LIMITS.maxDimension} limit`,
        );
      }
      const pngBytes = rendered.asPng();
      if (pngBytes.byteLength > IMAGE_RENDER_LIMITS.maxOutputBytes) {
        throw new RangeError(
          `Rendered PNG is ${(pngBytes.byteLength / 1024 / 1024).toFixed(1)} MiB; at most ${IMAGE_RENDER_LIMITS.maxOutputBytes / 1024 / 1024} MiB`,
        );
      }
      // Copy out of WASM linear memory before freeing.
      return {
        data: new Uint8Array(pngBytes),
        width: outW,
        height: outH,
      };
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}
