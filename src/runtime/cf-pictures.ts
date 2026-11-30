/**
 * Pure Cloudflare Workers picture redraw using the Cloudflare Images binding (`env.IMAGES`).
 *
 * Replaces `sharp`, `child_process`, `node:fs`, and the seccomp `PictureWorker` process
 * with Cloudflare's managed Images transform binding while preserving all `PICTURE_LIMITS`
 * and `PictureError` invariants.
 */

import {
  ASSET_PICTURE,
  checkPictureInput,
  PAGE_PICTURE_SIDES,
  PICTURE_LIMITS,
  PictureError,
  pngHasAlpha,
  redrawnPictureInfo,
  type RedrawnAsset,
  type RedrawnPicture,
} from "./picture.ts";

export interface CloudflareImagesTransformResult {
  response?(): Response;
  image?(): ReadableStream<Uint8Array>;
  contentType?(): string;
}

export interface CloudflareImagesTransformer {
  transform(options: {
    fit?: "scale-down" | "contain" | "cover" | "crop" | "pad" | "squeeze";
    width?: number;
    height?: number;
    background?: string;
  }): CloudflareImagesTransformer;
  output(options: {
    format: string;
    quality?: number;
  }): Promise<CloudflareImagesTransformResult | Response | Uint8Array> | CloudflareImagesTransformResult | Response | Uint8Array;
}

export interface CloudflareImagesInfo {
  width?: number;
  height?: number;
  format: string;
  fileSize?: number;
}

export interface CloudflareImagesBinding {
  input(stream: ReadableStream<Uint8Array>): CloudflareImagesTransformer;
  info(stream: ReadableStream<Uint8Array>): Promise<CloudflareImagesInfo>;
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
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

async function readTransformOutput(result: unknown): Promise<Uint8Array> {
  if (result instanceof Uint8Array) return result;
  if (result instanceof Response) return new Uint8Array(await result.arrayBuffer());
  if (result && typeof result === "object") {
    const r = result as CloudflareImagesTransformResult;
    if (typeof r.response === "function") {
      return new Uint8Array(await r.response().arrayBuffer());
    }
    if (typeof r.image === "function") {
      return readStreamBytes(r.image());
    }
  }
  throw new PictureError("worker");
}

export function createCloudflareImagesRedraw(images: CloudflareImagesBinding): (bytes: Uint8Array) => Promise<RedrawnPicture> {
  return async bytes => {
    checkPictureInput(bytes);
    return redraw(images, bytes, PAGE_PICTURE_SIDES, PICTURE_LIMITS.outputBytes, "jpg", 85);
  };
}

export function createCloudflareImagesAssetRedraw(images: CloudflareImagesBinding): (bytes: Uint8Array) => Promise<RedrawnAsset> {
  return async bytes => {
    checkPictureInput(bytes, "asset");
    return redraw(images, bytes, ASSET_PICTURE.sides, ASSET_PICTURE.outputBytes, pngHasAlpha(bytes) ? "png" : "jpg", ASSET_PICTURE.jpegQuality);
  };
}

async function redraw<F extends RedrawnAsset["format"]>(images: CloudflareImagesBinding, bytes: Uint8Array,
  sides: readonly number[], maxBytes: number, format: F, jpegQuality: number) {
  let info: CloudflareImagesInfo;
  try {
    info = await images.info(bytesToStream(bytes));
  } catch (error) {
    if (error instanceof PictureError) throw error;
    throw new PictureError("corrupt", { cause: error });
  }
  const inWidth = info?.width ?? 0, inHeight = info?.height ?? 0;
  if (!Number.isInteger(inWidth) || !Number.isInteger(inHeight) || inWidth < 1 || inHeight < 1) throw new PictureError("corrupt");
  if (inWidth * inHeight > PICTURE_LIMITS.pixels) throw new PictureError("pixels");

  const alpha = format === "png";
  for (const side of sides) {
    let output: Uint8Array;
    try {
      // Cloudflare defaults transparent pixels to white. Setting quality on a PNG selects palette PNG8.
      const transformed = await images.input(bytesToStream(bytes))
        .transform({ fit: "scale-down", width: side, height: side, ...(alpha ? { background: "rgba(0,0,0,0)" } : {}) })
        .output(alpha ? { format: "image/png" } : { format: "image/jpeg", quality: jpegQuality });
      output = await readTransformOutput(transformed);
    } catch (error) {
      if (error instanceof PictureError) throw error;
      if (error instanceof Error && /pixel limit/i.test(error.message)) throw new PictureError("pixels", { cause: error });
      throw new PictureError("corrupt", { cause: error });
    }
    if (!output.byteLength) throw new PictureError("corrupt");
    if (output.byteLength > maxBytes) continue;
    const size = redrawnPictureInfo(output, format, side);
    if (!size) throw new PictureError("worker");
    const { width, height } = size;
    if (alpha && !pngHasAlpha(output)) console.log(JSON.stringify({ type: "image_asset_alpha_dropped", width, height }));
    return { bytes: output, width, height, format };
  }
  throw new PictureError("output");
}
