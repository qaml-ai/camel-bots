import { imageInfo } from "./image-info.ts";

/** The upload wire and decoder bounds, shared with the worker without loading sharp in the HTTP process. */
export const PICTURE_LIMITS = Object.freeze({ inputBytes: 10 * 1024 * 1024, pixels: 4_194_304,
  outputBytes: 2 * 1024 * 1024, queue: 4, wallMs: 10_000, memoryMb: 128 });
export const PAGE_PICTURE_SIDES = [2048, 1600, 1280] as const;
// A saved image's stored redraw: at most 3 MiB, under a render's 4 MiB of pictures (SVG_PICTURE_LIMITS.bytes).
export const ASSET_PICTURE = Object.freeze({ outputBytes: 3 * 1024 * 1024, sides: [2048, 1600, 1280, 1024], jpegQuality: 90 });
// One JSON frame holds the largest input in base64, plus its object wrapper.
export const PICTURE_FRAME_BYTES = 4 * Math.ceil(PICTURE_LIMITS.inputBytes / 3) + 64;

export const PICTURE_WORDS = Object.freeze({
  type: "Use a PNG, JPG, WebP or GIF picture.",
  input: "Use a picture smaller than 10 MB.",
  pixels: "Use a picture of at most 2048 by 2048 pixels.",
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
export type RedrawnAsset = { bytes: Uint8Array; width: number; height: number; format: "png" | "jpg" };
export type PictureResponse = { result: Omit<RedrawnAsset, "bytes"> & { bytes: string } } | { error: PictureFailure };

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

/** Check the output header, dimensions and end marker without decoding pixels. */
export function redrawnPictureInfo(bytes: Uint8Array, format: RedrawnAsset["format"], side = 2048) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format !== "png" && format !== "jpg") return;
  const encoding = format === "png" ? "png" : "jpeg";
  const complete = format === "png" ? data.subarray(-12).equals(PNG_END) : data.at(-2) === 0xff && data.at(-1) === 0xd9;
  if (!complete || pictureType(data) !== "image/" + encoding) return;
  const info = imageInfo(data);
  if (info?.format === encoding && info.width <= side && info.height <= side
    && info.width * info.height <= PICTURE_LIMITS.pixels) return info;
}

/** The decoder is untrusted. Check its wire result without decoding pixels in the app process. */
export function readPictureResponse(message: unknown, kind?: "picture"): RedrawnPicture;
export function readPictureResponse(message: unknown, kind: "picture" | "asset"): RedrawnAsset;
export function readPictureResponse(message: unknown, kind: "picture" | "asset" = "picture"): RedrawnAsset {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  if (!object(message)) throw new PictureError("worker");
  if (Object.hasOwn(message, "error")) {
    if (Object.keys(message).length !== 1 || typeof message.error !== "string"
      || !["type", "input", "pixels", "corrupt", "output", "worker"].includes(message.error)) throw new PictureError("worker");
    throw new PictureError(message.error as PictureFailure);
  }
  const result = message.result;
  const maxBytes = kind === "asset" ? ASSET_PICTURE.outputBytes : PICTURE_LIMITS.outputBytes;
  if (Object.keys(message).length !== 1 || !object(result) || Object.keys(result).length !== 4
    || (result.format !== "jpg" && !(kind === "asset" && result.format === "png"))
    || !Number.isInteger(result.width) || !Number.isInteger(result.height)
    || (result.width as number) < 1 || (result.width as number) > 2048 || (result.height as number) < 1 || (result.height as number) > 2048
    || typeof result.bytes !== "string" || !result.bytes.length
    || result.bytes.length > 4 * Math.ceil(maxBytes / 3)) throw new PictureError("worker");
  const bytes = Buffer.from(result.bytes, "base64");
  if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64") !== result.bytes) throw new PictureError("worker");
  const info = redrawnPictureInfo(bytes, result.format);
  if (!info || info.width !== result.width || info.height !== result.height) throw new PictureError("worker");
  return { bytes, width: info.width, height: info.height, format: result.format };
}

export function pictureType(input: Uint8Array): string | null {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export function pngHasAlpha(input: Uint8Array): boolean {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let alpha = false;
  const colour = bytes[25];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8);
    if (at + 12 + length > bytes.length || !/^[A-Za-z]{4}$/.test(type)) return false;
    if (at === 8) {
      if (type !== "IHDR" || length !== 13 || ![0, 2, 3, 4, 6].includes(colour)
        || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false;
      alpha = colour === 4 || colour === 6;
    } else if (type === "IDAT") return alpha;
    else if (type === "IEND" || type === "IHDR") return false;
    else if (type === "tRNS") {
      if (alpha || (colour === 0 && length !== 2) || (colour === 2 && length !== 6)
        || (colour === 3 && (length < 1 || length > 256))) return false;
      alpha = true;
    }
    at += 12 + length;
  }
  return false;
}

export const pictureContentType = (type: string | null) => /^(image\/(?:png|jpeg|webp|gif))$/i.test(type?.split(";", 1)[0].trim() ?? "");
export function checkPictureInput(bytes: Uint8Array, kind: "picture" | "asset" = "picture"): void {
  if (bytes.byteLength > PICTURE_LIMITS.inputBytes) throw new PictureError("input");
  const type = pictureType(bytes);
  if (!type || (kind === "asset" && type !== "image/png" && type !== "image/jpeg")) throw new PictureError("type");
}

/** The HTTP listener's larger body allowance applies only to this raw image route. */
export const PICTURE_UPLOAD = /^\/api\/servers\/[^/?]+\/bots\/[^/?]+\/pictures(?:\?|$)/;
export function pictureBodyLimit(url: string, headers: Headers): number | undefined {
  return PICTURE_UPLOAD.test(url)
    && pictureContentType(headers.get("content-type")) ? PICTURE_LIMITS.inputBytes : undefined;
}
