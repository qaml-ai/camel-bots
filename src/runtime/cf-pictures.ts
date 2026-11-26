/**
 * Pure Cloudflare Workers picture redraw using the Cloudflare Images binding (`env.IMAGES`).
 *
 * Replaces `sharp`, `child_process`, `node:fs`, and the seccomp `PictureWorker` process
 * with Cloudflare's managed Images transform binding while preserving all `PICTURE_LIMITS`
 * and `PictureError` invariants.
 */

import { imageInfo } from "./image-info.ts";
import {
  checkPictureInput,
  PICTURE_LIMITS,
  PictureError,
  type RedrawnPicture,
} from "./picture.ts";

const MAX_OUTPUT_SIDE = 2048;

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

/**
 * Create a picture redraw function backed by Cloudflare's `env.IMAGES` binding.
 *
 * - Validates upload bytes via `checkPictureInput(bytes)` (<= 10 MiB, PNG/JPEG/GIF/WebP magic).
 * - Checks decoded dimensions via `imagesBinding.info(...)` against `PICTURE_LIMITS.pixels`.
 * - Re-encodes as JPEG (quality 85, `scale-down` within 2048x2048), stripping EXIF/XMP metadata.
 * - Verifies output size <= `PICTURE_LIMITS.outputBytes` (2 MiB) and valid JPEG magic/header.
 */
export function createCloudflareImagesRedraw(
  imagesBinding: CloudflareImagesBinding,
): (bytes: Uint8Array) => Promise<RedrawnPicture> {
  return async (bytes: Uint8Array): Promise<RedrawnPicture> => {
    checkPictureInput(bytes);

    let info: CloudflareImagesInfo;
    try {
      info = await imagesBinding.info(bytesToStream(bytes));
    } catch (error) {
      if (error instanceof PictureError) throw error;
      throw new PictureError("corrupt", { cause: error });
    }

    const inWidth = info?.width ?? 0;
    const inHeight = info?.height ?? 0;
    if (!Number.isInteger(inWidth) || !Number.isInteger(inHeight) || inWidth < 1 || inHeight < 1) {
      throw new PictureError("corrupt");
    }
    if (inWidth * inHeight > PICTURE_LIMITS.pixels) {
      throw new PictureError("pixels");
    }

    let outBytes: Uint8Array;
    try {
      const transformed = await imagesBinding
        .input(bytesToStream(bytes))
        .transform({ fit: "scale-down", width: MAX_OUTPUT_SIDE, height: MAX_OUTPUT_SIDE })
        .output({ format: "image/jpeg", quality: 85 });
      outBytes = await readTransformOutput(transformed);
    } catch (error) {
      if (error instanceof PictureError) throw error;
      const msg = error instanceof Error ? error.message : "";
      if (/pixel limit/i.test(msg)) throw new PictureError("pixels", { cause: error });
      throw new PictureError("corrupt", { cause: error });
    }

    if (outBytes.byteLength === 0) {
      throw new PictureError("corrupt");
    }
    if (outBytes.byteLength > PICTURE_LIMITS.outputBytes) {
      throw new PictureError("output");
    }
    if (
      outBytes.byteLength < 4 ||
      outBytes[0] !== 0xff ||
      outBytes[1] !== 0xd8 ||
      outBytes[2] !== 0xff
    ) {
      throw new PictureError("worker");
    }

    const outInfo = imageInfo(outBytes);
    if (
      outInfo?.format !== "jpeg" ||
      outInfo.width < 1 ||
      outInfo.width > MAX_OUTPUT_SIDE ||
      outInfo.height < 1 ||
      outInfo.height > MAX_OUTPUT_SIDE ||
      outInfo.width * outInfo.height > PICTURE_LIMITS.pixels
    ) {
      throw new PictureError("worker");
    }

    return {
      bytes: outBytes,
      width: outInfo.width,
      height: outInfo.height,
      format: "jpg",
    };
  };
}
