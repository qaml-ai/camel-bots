import { translate as translateText } from "@/i18n";
/** The largest picture file read at all. */
const MAX_FILE = 10 * 1024 * 1024;

/**
 * An image file, scaled down to fit `width`×`height` (never up) and encoded as a data: URI small enough for the
 * server (700 KB): PNG when it fits, else WebP (or `fallback`: JPEG where only PNG, JPEG and GIF are taken). Animated
 * GIFs come out still.
 */
export async function imageDataUri(file: File, width: number, height: number, maxBytes = 700 * 1024, fallback: "image/webp" | "image/jpeg" = "image/webp"): Promise<string> {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw new Error("Pick a PNG, JPEG, GIF or WebP image.");
  // Not decoded at all past this: a huge image can take the page's memory.
  if (file.size > MAX_FILE) throw new Error("That picture is too big. Pick one under 10 MB.");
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
  if (bytes(uri) > maxBytes) throw new Error("That image is too large even after shrinking it. Try a smaller one.");
  return uri;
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
  context.font = translateText("{value1}px \"Apple Color Emoji\", \"Segoe UI Emoji\", \"Noto Color Emoji\", sans-serif", { value1: String(Math.round(size * 0.56)) });
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(emoji, size / 2, size * 0.54);
  return canvas.toDataURL("image/png");
}
