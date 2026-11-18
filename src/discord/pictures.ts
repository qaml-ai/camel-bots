import { PICTURE_ID, type PagePictures, type PictureScope } from "../api/page-pictures.ts";
import type { OutgoingMessage } from "../types.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { checkFiles, FILE_LIMITS } from "./files.ts";
import { mapPictureMedia } from "./picture-media.ts";

/** Resolve for each post, from storage. The map only deduplicates repeated slots within this message. */
export async function attachPictures(message: OutgoingMessage | string, pictures: Pick<PagePictures, "read"> | undefined,
  scope: PictureScope, warn: (message: string) => void): Promise<OutgoingMessage | string> {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const ids = new Set<string>();
  mapPictureMedia(message, url => {
    if (typeof url === "string" && url.startsWith("pic_")) ids.add(url);
    return url;
  });
  // Ordinary messages must reach validation unchanged, including its warnings and their order.
  if (!ids.size) return message;
  const files = message.files === undefined ? [] : checkFiles(message.files);
  let bytes = files.reduce((total, file) => total + file.data.byteLength, 0);
  const urls = new Map<string, string>();
  let missing = false;
  for (const id of ids) {
    const found = PICTURE_ID.test(id) && scope.guild && pictures ? await pictures.read(scope, id) : null;
    if (!found) { missing = true; continue; }
    const name = `${id}.${found.row.format}`;
    files.push({ name, data: found.bytes, contentType: found.row.format === "png" ? "image/png" : "image/jpeg" });
    bytes += found.bytes.byteLength;
    // Pictures share the existing ten-file and total request-byte checks with the bot's own files.
    if (files.length > FILE_LIMITS.files) limitHit("picture_attachment_count", scope.bot, null, FILE_LIMITS.files);
    else if (bytes > FILE_LIMITS.totalBytes) limitHit("picture_attachment_bytes", scope.bot, null, FILE_LIMITS.totalBytes);
    checkFiles(files);
    urls.set(id, `attachment://${name}`);
  }
  const result = mapPictureMedia(message, url => url === "" || url === null ? undefined
    : typeof url === "string" && ids.has(url) ? urls.get(url) : url) as OutgoingMessage;
  if (urls.size) result.files = files;
  if (missing) {
    warn("A picture was removed.");
    // An image-only message still goes when its last picture is gone.
    if (result.layout && !result.layout.length) result.layout = [{ type: "text", content: "A picture was removed." }];
    else if (!result.layout && !result.content && !result.embeds?.length && !result.components?.length && !result.files?.length) result.content = "A picture was removed.";
  }
  return result;
}
