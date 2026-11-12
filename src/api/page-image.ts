import { limitHit } from "../ops/limit-hits.ts";
import { ApiError, badRequest } from "./http.ts";

let active = 0;
export const MAX_PAGE_IMAGES = 16;
export const MAX_VIEWER_PAGE_IMAGES = 4;
const viewers = new Map<string, number>();

const MAX_IMAGE = 5 * 1024 * 1024;
/** Only raster formats whose signature we recognize. SVG is active content, even with an image MIME type. */
function imageType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(bytes.toString("ascii", 8, 12))) return "image/avif";
  return null;
}

/** An independent fetch: never forwards the viewer's cookies, Authorization, Referer, or other headers. */
export async function pageImage(request: Request, objectHost?: string, fetcher: typeof fetch = fetch, viewer?: string): Promise<Response> {
  const count = viewer ? viewers.get(viewer) ?? 0 : 0;
  if (viewer && count >= MAX_VIEWER_PAGE_IMAGES) {
    limitHit("page_viewer_images_concurrent", null, viewer, MAX_VIEWER_PAGE_IMAGES);
    throw new ApiError(429, "page_rate_limited", "Too many images are loading; try again shortly", undefined, 1);
  }
  if (active >= MAX_PAGE_IMAGES) {
    limitHit("page_images_concurrent", null, null, MAX_PAGE_IMAGES);
    throw new ApiError(503, "page_unavailable", "Too many images are loading; try again shortly", undefined, 1);
  }
  active++;
  if (viewer) viewers.set(viewer, count + 1);
  try { return await fetchImage(request, objectHost, fetcher); }
  finally {
    active--;
    if (viewer) {
      const remaining = viewers.get(viewer)! - 1;
      if (remaining) viewers.set(viewer, remaining);
      else viewers.delete(viewer);
    }
  }
}

async function fetchImage(request: Request, objectHost: string | undefined, fetcher: typeof fetch): Promise<Response> {
  let url: URL;
  try { url = new URL(new URL(request.url).searchParams.get("u") ?? ""); }
  catch { throw badRequest("Choose an allowed HTTPS image URL"); }
  const hosts = ["cdn.discordapp.com", "media.discordapp.net", ...(objectHost ? [objectHost] : [])];
  if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) throw badRequest("Choose an allowed HTTPS image URL");
  // Do not follow even same-host redirects: the supplied URL is the whole allowed request.
  const response = await fetcher(url, { redirect: "error", credentials: "omit", headers: { accept: "image/*" }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.headers.get("content-type")?.toLowerCase().startsWith("image/")) throw badRequest("The URL did not return an image");
  if (Number(response.headers.get("content-length")) > MAX_IMAGE) { await response.body?.cancel(); throw badRequest("Images must be at most 5 MB"); }
  const reader = response.body?.getReader();
  if (!reader) throw badRequest("The image is empty");
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE) throw badRequest("Images must be at most 5 MB");
      parts.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  const bytes = Buffer.concat(parts);
  const type = imageType(bytes);
  if (!type) throw new ApiError(400, "invalid_image", "Use a PNG, JPEG, GIF, WebP or AVIF image");
  return new Response(bytes, { headers: { "content-type": type, "content-disposition": "inline", "x-content-type-options": "nosniff", "cache-control": `private, max-age=${isDiscordPicture(url) ? 86_400 : 300}` } });
}

/**
 * Whether this is a Discord avatar's address: a person's, theirs in one server, or a default one (the three that
 * avatarUrl in src/discord/api.ts builds). The picture's hash is in the path, so it never changes at that address
 * and the viewer's browser may keep it for a day: a table of people then asks for each picture once.
 */
const AVATAR_PATH = /^\/(?:avatars\/\d+\/\w+\.(?:png|jpg|webp|gif)|guilds\/\d+\/users\/\d+\/avatars\/\w+\.(?:png|jpg|webp|gif)|embed\/avatars\/\d+\.png)$/;
const EMOJI_PATH = /^\/emojis\/\d+\.(?:png|jpg|webp|gif|avif)$/;
const isDiscordPicture = (url: URL) => url.hostname === "cdn.discordapp.com" && (AVATAR_PATH.test(url.pathname) || EMOJI_PATH.test(url.pathname));
