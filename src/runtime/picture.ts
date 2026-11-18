import { imageInfo } from "./image-info.ts";

/** The upload wire and decoder bounds, shared with the worker without loading sharp in the HTTP process. */
export const PICTURE_LIMITS = Object.freeze({ inputBytes: 10 * 1024 * 1024, pixels: 16_777_216,
  outputBytes: 2 * 1024 * 1024, queue: 4, wallMs: 10_000, memoryMb: 128 });
// One JSON frame holds the largest input in base64, plus its object wrapper.
export const PICTURE_FRAME_BYTES = 4 * Math.ceil(PICTURE_LIMITS.inputBytes / 3) + 64;

export const PICTURE_WORDS = Object.freeze({
  type: "Use a PNG, JPG, WebP or GIF picture.",
  input: "Use a picture smaller than 10 MB.",
  pixels: "Use a picture of at most 4096 by 4096 pixels.",
  corrupt: "This picture couldn't be read. Try another picture.",
  output: "This picture is still too big. Try a smaller picture.",
  busy: "Lots of uploads right now. Try again in a moment.",
  worker: "Couldn't prepare this picture. Try again in a moment.",
  scan: "Couldn't check this picture. Try again in a few minutes.",
  refused: "This picture can't be used here.",
});
export type PictureFailure = keyof typeof PICTURE_WORDS;
export class PictureError extends Error {
  readonly code: PictureFailure;
  constructor(code: PictureFailure, options?: ErrorOptions) { super(PICTURE_WORDS[code], options); this.code = code; }
}
export type RedrawnPicture = { bytes: Uint8Array; width: number; height: number; format: "jpg" };
export type PictureResponse = { result: Omit<RedrawnPicture, "bytes"> & { bytes: string } } | { error: PictureFailure };

/** The decoder is untrusted. Check its wire result without decoding pixels in the app process. */
export function readPictureResponse(message: unknown): RedrawnPicture {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  if (!object(message)) throw new PictureError("worker");
  if (Object.hasOwn(message, "error")) {
    if (Object.keys(message).length !== 1 || typeof message.error !== "string"
      || !["type", "input", "pixels", "corrupt", "output", "worker"].includes(message.error)) throw new PictureError("worker");
    throw new PictureError(message.error as PictureFailure);
  }
  const result = message.result;
  if (Object.keys(message).length !== 1 || !object(result) || Object.keys(result).length !== 4
    || result.format !== "jpg" || !Number.isInteger(result.width) || !Number.isInteger(result.height)
    || (result.width as number) < 1 || (result.width as number) > 2048 || (result.height as number) < 1 || (result.height as number) > 2048
    || typeof result.bytes !== "string" || !result.bytes.length
    || result.bytes.length > 4 * Math.ceil(PICTURE_LIMITS.outputBytes / 3)) throw new PictureError("worker");
  const bytes = Buffer.from(result.bytes, "base64");
  if (!bytes.length || bytes.length > PICTURE_LIMITS.outputBytes || bytes.toString("base64") !== result.bytes) throw new PictureError("worker");
  const info = imageInfo(bytes);
  if (info?.format !== "jpeg" || info.width !== result.width || info.height !== result.height
    || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw new PictureError("worker");
  return { bytes, width: info.width, height: info.height, format: "jpg" };
}

export function pictureType(input: Uint8Array): string | null {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}
export const pictureContentType = (type: string | null) => /^(image\/(?:png|jpeg|webp|gif))$/i.test(type?.split(";", 1)[0].trim() ?? "");
export function checkPictureInput(bytes: Uint8Array): void {
  if (bytes.byteLength > PICTURE_LIMITS.inputBytes) throw new PictureError("input");
  if (!pictureType(bytes)) throw new PictureError("type");
}

/** The HTTP listener's larger body allowance applies only to this raw image route. */
export const PICTURE_UPLOAD = /^\/api\/servers\/[^/?]+\/bots\/[^/?]+\/pictures(?:\?|$)/;
export function pictureBodyLimit(url: string, headers: Headers): number | undefined {
  return PICTURE_UPLOAD.test(url)
    && pictureContentType(headers.get("content-type")) ? PICTURE_LIMITS.inputBytes : undefined;
}
