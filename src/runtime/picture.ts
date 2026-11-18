/** The upload wire and decoder bounds, shared with the worker without loading sharp in the HTTP process. */
export const PICTURE_LIMITS = Object.freeze({ inputBytes: 10 * 1024 * 1024, pixels: 50_000_000,
  outputBytes: 2 * 1024 * 1024, queue: 4, wallMs: 10_000, memoryMb: 128 });

export const PICTURE_WORDS = Object.freeze({
  type: "Use a PNG, JPG, WebP or GIF picture.",
  // Copy question for the caller: the spec gives no words for input/pixel/output size, corrupt files or worker failure.
  input: "Use a picture smaller than 10 MB.",
  pixels: "Use a picture with fewer than 50 million pixels.",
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
export type RedrawnPicture = { bytes: Uint8Array; width: number; height: number; format: "jpg" | "png" };
export type PictureResponse = { result: RedrawnPicture } | { error: PictureFailure };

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
export function pictureBodyLimit(url: string, headers: Headers): number | undefined {
  return /^\/api\/servers\/[^/?]+\/bots\/[^/?]+\/pictures(?:\?|$)/.test(url)
    && pictureContentType(headers.get("content-type")) ? PICTURE_LIMITS.inputBytes : undefined;
}
