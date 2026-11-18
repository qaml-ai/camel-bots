import { PICTURE_ID, type PagePictures, type PictureScope } from "../api/page-pictures.ts";
import type { OutgoingMessage } from "../types.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { checkFiles, FILE_LIMITS } from "./files.ts";
import { mapPictureMedia } from "./picture-media.ts";

export const PICTURE_READ_LIMIT = 10;
export const PICTURE_SERVER_WARNING = "A picture can only be posted in its own server.";
export const PICTURE_READ_WARNING = "This event has read 10 pictures. Extra pictures were left out; post fewer pictures per event.";

/** One per live or preview event, including missing reads and messages the bot catches and retries. */
export class PictureReads {
  private reads = 0;
  take(bot: string): boolean {
    if (this.reads >= PICTURE_READ_LIMIT) {
      limitHit("pictures_event_reads", bot, null, PICTURE_READ_LIMIT);
      return false;
    }
    this.reads++;
    return true;
  }
}

export function pictureIds(message: OutgoingMessage | string): Set<string> {
  const ids = new Set<string>();
  if (message && typeof message === "object" && !Array.isArray(message)) mapPictureMedia(message, url => {
    if (typeof url === "string" && url.startsWith("pic_")) ids.add(url);
    return url;
  });
  return ids;
}

/** Resolve for each post, from storage. The map only deduplicates repeated slots within this message. */
export async function attachPictures(message: OutgoingMessage | string, pictures: Pick<PagePictures, "read"> | undefined,
  scope: PictureScope, warn: (message: string) => void,
  options: { targetGuild?: string | null | (() => Promise<string | null>); reads?: PictureReads } = {}): Promise<OutgoingMessage | string> {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const ids = pictureIds(message);
  // Ordinary messages must reach validation unchanged, including its warnings and their order.
  if (!ids.size) return message;
  const files = message.files === undefined ? [] : checkFiles(message.files);
  let bytes = files.reduce((total, file) => total + file.data.byteLength, 0);
  const urls = new Map<string, string>();
  const targetGuild = typeof options.targetGuild === "function" ? await options.targetGuild()
    : options.targetGuild === undefined ? scope.guild : options.targetGuild;
  const reads = options.reads ?? new PictureReads();
  const warnings = new Set<string>();
  for (const id of ids) {
    if (!targetGuild || targetGuild !== scope.guild) { warnings.add(PICTURE_SERVER_WARNING); continue; }
    if (PICTURE_ID.test(id) && scope.guild && pictures && !reads.take(scope.bot)) { warnings.add(PICTURE_READ_WARNING); continue; }
    const found = PICTURE_ID.test(id) && scope.guild && pictures ? await pictures.read(scope, id) : null;
    if (!found) { warnings.add("A picture was removed."); continue; }
    const name = `${id}.${found.row.format}`;
    files.push({ name, data: found.bytes, contentType: "image/jpeg" });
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
  if (warnings.size) {
    for (const warning of warnings) warn(warning);
    const fallback = [...warnings][0];
    // An image-only message still goes when its last picture is gone.
    if (result.layout && !result.layout.length) result.layout = [{ type: "text", content: fallback }];
    else if (!result.layout && !result.content && !result.embeds?.length && !result.components?.length && !result.files?.length) result.content = fallback;
  }
  return result;
}
