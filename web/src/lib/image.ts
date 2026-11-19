import { translate as translateText } from "@/i18n";
/** The largest picture file read at all. */
const MAX_FILE = 10 * 1024 * 1024;

/**
 * An image file, scaled down to fit `width`×`height` (never up) and encoded as a data: URI small enough for the
 * server (700 KB): PNG when it fits, else WebP (or `fallback`: JPEG where only PNG, JPEG and GIF are taken). Animated
 * GIFs come out still.
 */
export async function imageDataUri(file: File, width: number, height: number, maxBytes = 700 * 1024, fallback: "image/webp" | "image/jpeg" = "image/webp"): Promise<string> {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw new Error(translateText("Pick a PNG, JPEG, GIF or WebP image."));
  // Not decoded at all past this: a huge image can take the page's memory.
  if (file.size > MAX_FILE) throw new Error(translateText("That picture is too big. Pick one under 10 MB."));
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, width / bitmap.width, height / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const bytes = (uri: string) => Math.floor(((uri.length - uri.indexOf(",") - 1) * 3) / 4);
  let uri = canvas.toDataURL("image/png");
  for (const quality of [0.92, 0.8, 0.65]) {
    if (bytes(uri) <= maxBytes) break;
    uri = canvas.toDataURL(fallback, quality);
  }
  if (bytes(uri) > maxBytes) throw new Error(translateText("That image is too large even after shrinking it. Try a smaller one."));
  return uri;
}

/** The most a page picture is sent at (spec-pictures.md): the server redraws it at this size too. */
export const PICTURE_SIDE = 2048;
/** The most a page picture's upload may be: the server's body limit. */
const PICTURE_BYTES = 10 * 1024 * 1024;
/**
 * The largest file a page's picture field reads at all (security review, round 3): a phone's photo is often over the
 * server's 10 MB, and the browser shrinks it to 2,048 px before it is sent, so the server's limit applies to what is
 * sent, not to the file picked. Past this, it isn't decoded (a huge picture can take the page's memory).
 */
export const PICTURE_FILE_MOST = 40 * 1024 * 1024;

/**
 * Kit 5: a picture for a page's picture field, shrunk on a canvas first so its longest side is at most 2,048 px (never
 * up), as `imageDataUri` does for a bot's picture, and sent as the server takes it: a JPEG as JPEG, anything else as
 * PNG (its see-through parts kept), or JPEG past the server's 10 MB. The first frame of an animation. A file up to
 * 40 MB is read (`PICTURE_FILE_MOST`); what is sent stays under the server's 10 MB. The server redraws and checks it
 * again: this only saves the upload.
 */
export async function pictureBlob(file: File, side = PICTURE_SIDE): Promise<{ blob: Blob; width: number; height: number }> {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw new Error(translateText("Pick a PNG, JPEG, GIF or WebP image."));
  if (file.size > PICTURE_FILE_MOST) throw new Error(translateText("That picture is too big. Pick one under 40 MB."));
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, side / bitmap.width, side / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const encode = (type: string, quality?: number) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality));
  let blob = file.type === "image/jpeg" ? await encode("image/jpeg", 0.92) : await encode("image/png");
  for (const quality of [0.9, 0.8]) {
    if (blob && blob.size <= PICTURE_BYTES) break;
    blob = await encode("image/jpeg", quality);
  }
  if (!blob || blob.size > PICTURE_BYTES) throw new Error(translateText("That image is too large even after shrinking it. Try a smaller one."));
  return { blob, width: canvas.width, height: canvas.height };
}

/**
 * An emoji on a colour, as a square PNG data: URI: a preset picture for a bot's own Discord app, which Discord takes as
 * an image (and shows round). The emoji is drawn in the device's own emoji font.
 */
export function emojiPicture(emoji: string, color: string, size = 256): string {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, size, size);
  context.font = `${Math.round(size * 0.56)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(emoji, size / 2, size * 0.54);
  return canvas.toDataURL("image/png");
}
