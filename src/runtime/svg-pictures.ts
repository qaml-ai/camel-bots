import type { BotImageAssets } from "../api/image-assets.ts";
import type { PagePictures } from "../api/page-pictures.ts";
import { limitHit } from "../ops/limit-hits.ts";
import type { BotHost, SvgPicture } from "../types.ts";
import { IMAGE_RENDER_LIMITS, checkSvgBytes, decodeXmlEntities } from "./image-render.ts";
import { imageInfo } from "./image-info.ts";
import { pictureType } from "./picture.ts";

export const SVG_PICTURE_LIMITS = Object.freeze({ refs: 16, bytes: 8 * 1024 * 1024, avatarBytes: 1024 * 1024, avatarMs: 3_000 });

type PictureSource = Pick<BotHost["images"], "asset" | "assetNames" | "picture">;
// As in src/api/image-assets.ts and src/api/page-pictures.ts, without loading the database here.
const ASSET_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PICTURE_ID = /^pic_[a-z2-7]{26}$/;
const CDN = "https://cdn.discordapp.com";
const avatar = /^\/avatars\/(\d{17,20})\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|jpeg|webp|gif)$/;
const guildAvatar = /^\/guilds\/\d{17,20}\/users\/(\d{17,20})\/avatars\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|jpeg|webp|gif)$/;
const icon = /^\/icons\/\d{17,20}\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|jpeg|webp|gif)$/;
const embed = /^\/embed\/avatars\/[0-5]\.png$/;

export function discordPictureUrl(raw: string): { url: string; fallback: string } | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "cdn.discordapp.com" || url.username || url.password || url.port) return null;
  // URL parsing can remove port 443, dot segments and backslashes. Check the spelling before the query too.
  const path = url.pathname;
  if (/^https:\/\/cdn\.discordapp\.com(\/[^?#]*)/i.exec(raw)?.[1] !== path) return null;
  const user = avatar.exec(path)?.[1] ?? guildAvatar.exec(path)?.[1];
  const isEmbed = embed.test(path);
  if (!user && !isEmbed && !icon.test(path)) return null;
  const index = user ? Number((BigInt(user) >> 22n) % 6n) : 0;
  return { url: CDN + (isEmbed ? path : path.replace(/\.[^.]+$/, ".png?size=256")), fallback: `${CDN}/embed/avatars/${index}.png` };
}

export async function fetchDiscordPicture(url: string, fetchImpl: typeof fetch): Promise<SvgPicture | null> {
  try {
    const link = discordPictureUrl(url);
    if (!link) return null;
    const response = await fetchImpl(link.url, {
      redirect: "manual", headers: { accept: "image/png" }, signal: AbortSignal.timeout(SVG_PICTURE_LIMITS.avatarMs),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > SVG_PICTURE_LIMITS.avatarBytes) {
          limitHit("svg_avatar_bytes", null, null, SVG_PICTURE_LIMITS.avatarBytes);
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = Buffer.concat(chunks, size);
    const contentType = pictureType(bytes);
    return contentType === "image/png" || contentType === "image/jpeg" ? { bytes, contentType } : null;
  } catch { return null; }
}

// One opaque gray pixel when Discord can't serve either avatar.
const GRAY_PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaOkDAAMaAZMGJ77KAAAAAElFTkSuQmCC";

function afterMarkup(svg: string, pos: number, declaration: boolean): number {
  let brackets = 0;
  while (pos < svg.length) {
    const ch = svg[pos++];
    if (ch === '"' || ch === "'") {
      const end = svg.indexOf(ch, pos);
      if (end < 0) break;
      pos = end + 1;
    } else if (declaration && ch === "[") brackets++;
    else if (declaration && ch === "]" && brackets) brackets--;
    else if (ch === ">" && !brackets) return pos;
  }
  return svg.length;
}

/** Quoted href values, with offsets into the original SVG. sanitizeSvg checks the markup itself. */
export function* svgHrefs(svg: string) {
  const tagName = /<([A-Za-z0-9_.:-]+)/y;
  const attribute = /\s+([^\s=/>"'<]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|[^\s"'<>]+))?/y;
  let pos = 0;
  while ((pos = svg.indexOf("<", pos)) !== -1) {
    const terminator = svg.startsWith("<!--", pos) ? "-->" : svg.startsWith("<![CDATA[", pos) ? "]]>" : svg.startsWith("<?", pos) ? "?>" : null;
    if (terminator) {
      const end = svg.indexOf(terminator, pos + (terminator === "-->" ? 4 : 2));
      if (end < 0) return;
      pos = end + terminator.length;
      continue;
    }
    tagName.lastIndex = pos;
    const tag = tagName.exec(svg)?.[1];
    if (!tag) {
      pos = afterMarkup(svg, pos + 1, svg[pos + 1] === "!");
      continue;
    }
    pos = tagName.lastIndex;
    attribute.lastIndex = pos;
    let attr: RegExpExecArray | null;
    while ((attr = attribute.exec(svg)) !== null) {
      pos = attribute.lastIndex;
      const value = attr[2] ?? attr[3];
      if (value !== undefined && /(?:^|:)href$/.test(attr[1])) {
        yield { tag, value, start: pos - 1 - value.length, end: pos - 1 };
      }
    }
    pos = afterMarkup(svg, pos, false);
  }
}

function pictureRef(value: string): { key: string; fallback?: string } | null {
  if (value.startsWith("asset:")) {
    const name = value.slice(6);
    if (!ASSET_NAME.test(name)) throw new TypeError(`asset:${name} isn't a saved image name: lowercase letters, digits, - and _.`);
  } else if (/^(?:https?:|\/\/)/i.test(value)) {
    const link = discordPictureUrl(value);
    if (link) return { key: link.url, fallback: link.fallback };
    let host = "that link";
    try { host = new URL(value.startsWith("//") ? "https:" + value : value).host || host; } catch { /* malformed link */ }
    throw new TypeError(`renderSvg can't load pictures from ${host}. An <image href> takes asset:NAME (a saved image), a pic_ id (a picture of this server), a Discord avatar or server icon link (like event.user.avatar), or a data:image/png or jpeg base64 URI.`);
  } else if (!PICTURE_ID.test(value)) return null;
  return { key: value };
}

async function readStoredPicture(key: string, source: PictureSource): Promise<SvgPicture> {
  if (key.startsWith("asset:")) {
    if (!source.asset) throw new TypeError("Saved images (asset:) aren't available here.");
    const name = key.slice(6);
    const asset = await source.asset(name);
    if (asset) return asset;
    const names = await source.assetNames?.() ?? [];
    throw new TypeError(names.length ? `No saved image named ${name}. This bot's saved images: ${names.join(", ")}.`
      : `No saved image named ${name}: this bot has no saved images yet.`);
  }
  if (!source.picture) throw new TypeError("Server pictures (pic_) aren't available here.");
  const picture = await source.picture(key);
  if (!picture) throw new TypeError(`${key} isn't a picture of this server for this bot. A pic_ id works only in events from the server it was picked in (in a test run, the test server's).`);
  return picture;
}

export async function resolveSvgPictures(svg: unknown, source: PictureSource, options: { bot?: string; fetch?: typeof fetch } = {}): Promise<{ svg: unknown; addedBytes: number }> {
  if (typeof svg !== "string") return { svg, addedBytes: 0 };
  const originalBytes = checkSvgBytes(svg);
  const refs = new Map<string, { uses: number; fallback?: string; uri: string }>();
  const replacements: Array<{ start: number; end: number; key: string }> = [];
  for (const { tag, value, start, end } of svgHrefs(svg)) {
    const ref = pictureRef(decodeXmlEntities(value).trim());
    if (!ref) continue;
    if (tag.split(":").pop() !== "image") throw new TypeError(`asset:, pic_ ids and Discord links work only in <image href>, not in <${tag}>.`);
    const known = refs.get(ref.key);
    if (known) known.uses++;
    else refs.set(ref.key, { uses: 1, fallback: ref.fallback, uri: "" });
    replacements.push({ start, end, key: ref.key });
  }
  if (!refs.size) return { svg, addedBytes: 0 };
  const bot = options.bot ?? null;
  if (refs.size > SVG_PICTURE_LIMITS.refs) {
    limitHit("svg_picture_refs", bot, null, SVG_PICTURE_LIMITS.refs);
    throw new RangeError(`renderSvg takes at most 16 pictures (asset:, pic_ and Discord links) in one SVG; this one has ${refs.size}.`);
  }

  let bytes = 0, pixels = 0;
  const inline = (key: string, picture: SvgPicture) => {
    const ref = refs.get(key)!;
    // Read a picture once, but each placement copies its bytes into the SVG.
    bytes += picture.bytes.byteLength * ref.uses;
    if (bytes > SVG_PICTURE_LIMITS.bytes) {
      limitHit("svg_picture_bytes", bot, null, SVG_PICTURE_LIMITS.bytes);
      throw new RangeError("renderSvg's pictures add up to more than 8 MB in one SVG. Use smaller saved images.");
    }
    // The renderer decodes each placement, within 4,194,304 pixels in all: say so here, in words, and alike on Node.
    const info = imageInfo(picture.bytes);
    pixels += (info ? info.width * info.height : 0) * ref.uses;
    if (pixels > IMAGE_RENDER_LIMITS.maxPixels) {
      limitHit("svg_picture_pixels", bot, null, IMAGE_RENDER_LIMITS.maxPixels);
      throw new RangeError("renderSvg's pictures add up to more than 4,194,304 pixels in one SVG (each placement counts). Use smaller saved images or fewer pictures.");
    }
    const { buffer, byteOffset, byteLength } = picture.bytes;
    ref.uri = `data:${picture.contentType};base64,${Buffer.from(buffer, byteOffset, byteLength).toString("base64")}`;
  };
  const discord: Array<{ url: string; fallback: string }> = [];
  for (const [key, ref] of refs) {
    if (ref.fallback) discord.push({ url: key, fallback: ref.fallback });
    else inline(key, await readStoredPicture(key, source));
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const avatars = await Promise.all(discord.map(async ({ url, fallback }) => {
    const picture = await fetchDiscordPicture(url, fetchImpl) ?? await fetchDiscordPicture(fallback, fetchImpl);
    return { url, picture };
  }));
  for (const { url, picture } of avatars) {
    inline(url, picture ?? { bytes: Buffer.from(GRAY_PIXEL, "base64"), contentType: "image/png" });
  }

  const parts: string[] = [];
  let pos = 0;
  for (const { start, end, key } of replacements) {
    parts.push(svg.slice(pos, start), refs.get(key)!.uri);
    pos = end;
  }
  parts.push(svg.slice(pos));
  const out = parts.join("");
  return { svg: out, addedBytes: Math.max(0, Buffer.byteLength(out) - originalBytes) };
}

export function svgPictureHost(bot: string, guild: string | null | undefined, preview: boolean,
  assets?: Pick<BotImageAssets, "read" | "names">, pictures?: Pick<PagePictures, "read">): PictureSource {
  const source: PictureSource = {};
  if (assets) {
    source.asset = async name => {
      const asset = await assets.read(bot, name);
      return asset && { bytes: asset.bytes, contentType: asset.contentType };
    };
    source.assetNames = () => assets.names(bot);
  }
  if (pictures) {
    source.picture = async id => {
      const picture = guild ? await pictures.read({ bot, guild, preview }, id) : null;
      return picture && { bytes: picture.bytes, contentType: "image/jpeg" };
    };
  }
  return source;
}
