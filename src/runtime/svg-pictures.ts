import type { BotImageAssets } from "../api/image-assets.ts";
import type { PagePictures } from "../api/page-pictures.ts";
import { limitHit } from "../ops/limit-hits.ts";
import type { BotHost, SvgPicture, SvgPictureSize } from "../types.ts";
import { IMAGE_RENDER_LIMITS, RenderPlatformError, checkSvgBytes, checkSvgPictureFiles, waitForRender } from "./image-render.ts";
import { DEFAULT_AVATARS } from "./default-avatars.ts";
import { imageInfo } from "./image-info.ts";
import { pictureType } from "./picture.ts";
import { decodeXmlEntities, inlineImageData, svgHrefs } from "./svg-scan.ts";

export const SVG_PICTURE_LIMITS = Object.freeze({ refs: 16, bytes: 4 * 1024 * 1024, fetches: 16, resolveMs: 5_000, avatarBytes: 1024 * 1024, avatarMs: 3_000 });

type PictureSource = Pick<BotHost["images"], "asset" | "assetNames" | "picture" | "sizes" | "takeFetch">;
// As in src/api/image-assets.ts and src/api/page-pictures.ts, without loading the database here.
const ASSET_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PICTURE_ID = /^pic_[a-z2-7]{26}$/;
const CDN = "https://cdn.discordapp.com";
const avatar = /^\/avatars\/(\d{17,20})\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|jpeg|webp|gif)$/;
const guildAvatar = /^\/guilds\/\d{17,20}\/users\/(\d{17,20})\/avatars\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|jpeg|webp|gif)$/;
const icon = /^\/icons\/\d{17,20}\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|jpeg|webp|gif)$/;
const embed = /^\/embed\/avatars\/([0-5])\.png$/;
const EMBED = CDN + "/embed/avatars/";

/**
 * Discord's six default avatars (`/embed/avatars/N.png`), fetched from its CDN once per isolate and kept here. Only the
 * bytes are kept, never a fetch in flight: on Workers that belongs to the request that started it. A miss is one of the
 * event's 16 avatar fetches; a failed fetch draws the bundled placeholder (DEFAULT_AVATARS) and a later event tries again.
 */
const defaultAvatars: Array<SvgPicture | undefined> = [];
/** The default avatar for `index`: Discord's, once this isolate has it, else the bundled placeholder. */
const defaultAvatar = (index: number): SvgPicture => defaultAvatars[index] ?? DEFAULT_AVATARS[index]!;
const isDefaultAvatar = (picture: SvgPicture) => DEFAULT_AVATARS.includes(picture) || defaultAvatars.includes(picture);
let pausedUntil = 0;
let lastFailureLog = -Infinity;
let failures: Record<string, number> = {};

function avatarFailure(bot: string | null, reason: string): void {
  failures[reason] = (failures[reason] ?? 0) + 1;
  const now = Date.now();
  if (now - lastFailureLog < 60_000) return;
  console.error(JSON.stringify({ type: "svg_avatar_fetch_failed", bot, failures }));
  lastFailureLog = now;
  failures = {};
}

function pauseAvatarFetches(header: string | null): void {
  const now = Date.now(), value = header?.trim() ?? "";
  let ms = 60_000;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) ms = date - now;
  }
  pausedUntil = Math.max(pausedUntil, now + Math.min(60_000, Math.max(0, ms)));
}

/** Tests only: clear the isolate's avatar state. */
export function forgetDefaultAvatars(): void {
  defaultAvatars.length = 0;
  pausedUntil = 0;
  lastFailureLog = -Infinity;
  failures = {};
}

export function discordPictureUrl(raw: string): { url: string; fallback: number } | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "cdn.discordapp.com" || url.username || url.password || url.port) return null;
  // URL parsing can remove port 443, dot segments and backslashes. Check the spelling before the query too.
  const path = url.pathname;
  if (/^https:\/\/cdn\.discordapp\.com(\/[^?#]*)/i.exec(raw)?.[1] !== path) return null;
  const user = avatar.exec(path)?.[1] ?? guildAvatar.exec(path)?.[1];
  const defaultAvatar = embed.exec(path);
  if (!user && !defaultAvatar && !icon.test(path)) return null;
  const index = user ? Number((BigInt(user) >> 22n) % 6n) : Number(defaultAvatar?.[1] ?? 0);
  return { url: CDN + (defaultAvatar ? path : path.replace(/\.[^.]+$/, ".png?size=256")), fallback: index };
}

export async function fetchDiscordPicture(url: string, fetchImpl: typeof fetch, options: {
  bot: string | null; signal: AbortSignal; resolveTimeout?: AbortSignal;
}): Promise<SvgPicture | null> {
  const link = discordPictureUrl(url);
  if (!link) return null;
  const signals = [options.signal, AbortSignal.timeout(SVG_PICTURE_LIMITS.avatarMs)];
  if (options.resolveTimeout) signals.push(options.resolveTimeout);
  const signal = AbortSignal.any(signals);
  try {
    const response = await waitForRender(signal, () => fetchImpl(link.url, {
      redirect: "manual", headers: { accept: "image/png" }, signal,
    }));
    if (response.status !== 200 || !response.body) {
      if (response.status === 429) pauseAvatarFetches(response.headers.get("retry-after"));
      if (response.status !== 404) avatarFailure(options.bot, response.status === 200 ? "type" : String(response.status));
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await waitForRender(signal, () => reader.read());
        if (done) break;
        size += value.byteLength;
        if (size > SVG_PICTURE_LIMITS.avatarBytes) {
          limitHit("svg_avatar_bytes", options.bot, null, SVG_PICTURE_LIMITS.avatarBytes);
          void reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      if (signal.aborted) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, size);
    const contentType = pictureType(bytes);
    if (contentType !== "image/png" && contentType !== "image/jpeg") {
      avatarFailure(options.bot, "type");
      return null;
    }
    if (!link.url.startsWith(EMBED)) return { bytes, contentType };
    return defaultAvatars[link.fallback] ??= { bytes, contentType };
  } catch (error) {
    if (!options.signal.aborted) {
      avatarFailure(options.bot, signal.aborted || (error instanceof Error && error.name === "TimeoutError") ? "timeout" : "error");
    }
    return null;
  }
}

function pictureRef(value: string): { key: string; fallback?: number } | null {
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

/** One event's pictures, kept across its renders (renders run one at a time). */
export class SvgPictureCache {
  readonly #stored = new Map<string, SvgPicture>();
  #bytes = 0;
  readonly discord = new Map<string, SvgPicture>();
  get fetches() { return this.discord.size; }

  peek(key: string): SvgPicture | undefined { return this.#stored.get(key); }

  get(key: string): SvgPicture | undefined {
    const picture = this.#stored.get(key);
    if (picture) {
      this.#stored.delete(key);
      this.#stored.set(key, picture);
    }
    return picture;
  }

  keep(key: string, picture: SvgPicture): void {
    if (picture.bytes.byteLength > SVG_PICTURE_LIMITS.bytes) return;
    for (const [oldest, old] of this.#stored) {
      if (this.#bytes + picture.bytes.byteLength <= SVG_PICTURE_LIMITS.bytes) break;
      this.#stored.delete(oldest);
      this.#bytes -= old.bytes.byteLength;
    }
    this.#stored.set(key, picture);
    this.#bytes += picture.bytes.byteLength;
  }
}

type ReadPicture = <T>(ref: string, start: () => Promise<T>) => Promise<T>;

async function readStoredPicture(ref: string, source: PictureSource, read: ReadPicture): Promise<SvgPicture> {
  if (ref.startsWith("asset:")) {
    if (!source.asset) throw new TypeError("Saved images (asset:) aren't available here.");
    const name = ref.slice(6);
    const asset = await read(ref, () => source.asset!(name));
    if (asset) return asset;
    const names = source.assetNames ? await read(ref, () => source.assetNames!()) : [];
    throw new TypeError(names.length ? `No saved image named ${name}. This bot's saved images: ${names.join(", ")}.`
      : `No saved image named ${name}: this bot has no saved images yet.`);
  }
  if (!source.picture) throw new TypeError("Server pictures (pic_) aren't available here.");
  const picture = await read(ref, () => source.picture!(ref));
  if (!picture) throw new TypeError(`${ref} isn't a picture of this server for this bot. A pic_ id works only in events from the server it was picked in (in a test run, the test server's).`);
  return picture;
}

export interface ResolvedSvg {
  /** An image href holds its picture's key. Other markup stays as written. */
  svg: unknown;
  /** Extra bytes needed for longer keys when sanitizing. */
  addedBytes: number;
  /** Each distinct picture once, under the key used in the SVG. */
  pictures: ReadonlyMap<string, SvgPicture>;
  /** A rendered file that drew a pic_ belongs to the event's server. */
  server: boolean;
}

function picturePixels(picture: SvgPicture): number {
  const info = imageInfo(picture.bytes);
  return info ? info.width * info.height : 0;
}

function checkPictureBudget(bytes: number, pixels: number, bot: string | null) {
  if (bytes > SVG_PICTURE_LIMITS.bytes) {
    limitHit("svg_picture_bytes", bot, null, SVG_PICTURE_LIMITS.bytes);
    throw new RangeError("renderSvg's pictures add up to more than 4 MB in one SVG (each different picture counts once). Use smaller saved images.");
  }
  if (pixels > IMAGE_RENDER_LIMITS.maxPixels) {
    limitHit("svg_picture_pixels", bot, null, IMAGE_RENDER_LIMITS.maxPixels);
    throw new RangeError("renderSvg's pictures add up to more than 4,194,304 pixels in one SVG (each placement counts). Use smaller saved images or fewer pictures.");
  }
}

export async function resolveSvgPictures(svg: unknown, source: PictureSource, options: {
  bot?: string; fetch?: typeof fetch; cache?: SvgPictureCache; signal?: AbortSignal;
  /** Tests only: the resolve deadline in ms (default SVG_PICTURE_LIMITS.resolveMs). */
  resolveMs?: number;
} = {}): Promise<ResolvedSvg> {
  options.signal?.throwIfAborted();
  const pictures = new Map<string, SvgPicture>();
  const unchanged = { svg, addedBytes: 0, pictures, server: false };
  if (typeof svg !== "string") return unchanged;
  const originalBytes = checkSvgBytes(svg);
  const refs = new Map<string, { uses: number; fallback?: number; file: string }>();
  const inline = new Set<string>();
  const replacements: Array<{ start: number; end: number; key: string }> = [];
  for (const { tag, local, value, start, end, quoted, spaced } of svgHrefs(svg)) {
    const decoded = decodeXmlEntities(value).trim();
    if ((!quoted || !spaced) && (/^(?:asset:|pic_|https?:|\/\/)/i.test(decoded) || (!quoted && svg.startsWith("//", start)))) {
      throw new TypeError('SVG is XML: write each attribute value in quotes, with a space before each attribute, like <image x="0" href="asset:card"/>.');
    }
    if (!quoted) continue;
    const ref = pictureRef(decoded);
    const isImage = local === "image";
    if (!ref) {
      const data = isImage && inlineImageData(decoded);
      if (data) inline.add(data);
      continue;
    }
    if (!isImage) throw new TypeError(`asset:, pic_ ids and Discord links work only in <image href>, not in <${tag}>.`);
    const known = refs.get(ref.key);
    if (known) known.uses++;
    else refs.set(ref.key, { uses: 1, fallback: ref.fallback, file: "" });
    replacements.push({ start, end, key: ref.key });
  }
  const bot = options.bot ?? null;
  if (refs.size > SVG_PICTURE_LIMITS.refs) {
    limitHit("svg_picture_refs", bot, null, SVG_PICTURE_LIMITS.refs);
    throw new RangeError(`renderSvg takes at most 16 pictures (asset:, pic_ and Discord links) in one SVG; this one has ${refs.size}.`);
  }
  checkSvgPictureFiles(refs.size + inline.size, bot);
  if (!refs.size) return unchanged;

  const cache = options.cache ?? new SvgPictureCache();
  const newLinks = new Map<string, number>();
  for (const [key, ref] of refs) {
    if (ref.fallback === undefined || cache.discord.has(key) || (key.startsWith(EMBED) && defaultAvatars[ref.fallback])) continue;
    newLinks.set(key, ref.fallback);
  }
  const needed = newLinks.size;
  if (cache.fetches + needed > SVG_PICTURE_LIMITS.fetches) {
    limitHit("svg_avatar_fetches", bot, null, SVG_PICTURE_LIMITS.fetches);
    throw new RangeError(`renderSvg fetches at most 16 different Discord avatars and icons in one event; this event has fetched ${cache.fetches} and this SVG needs ${needed} more. Draw fewer avatars in one event.`);
  }

  const prefix = "ref_" + crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0") + "_";
  let bytes = 0, pixels = 0;
  let server = false;
  // A default avatar drawn for several links (failed ones fall back to it) is sent once.
  const defaults = new Map<SvgPicture, string>();
  function place(key: string, picture: SvgPicture) {
    const ref = refs.get(key)!;
    const previous = defaults.get(picture);
    if (!previous) bytes += picture.bytes.byteLength;
    pixels += picturePixels(picture) * ref.uses;
    checkPictureBudget(bytes, pixels, bot);
    if (previous) ref.file = previous;
    else {
      ref.file = prefix + pictures.size;
      pictures.set(ref.file, picture);
      if (isDefaultAvatar(picture)) defaults.set(picture, ref.file);
    }
  }

  const timeout = AbortSignal.timeout(options.resolveMs ?? SVG_PICTURE_LIMITS.resolveMs);
  const deadline = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  async function read<T>(ref: string, start: () => Promise<T>): Promise<T> {
    try { return await waitForRender(deadline, start); }
    catch (error) {
      deadline.throwIfAborted();
      console.error(JSON.stringify({ type: "svg_picture_read_failed", bot, ref, error: String(error) }));
      throw new RenderPlatformError(`renderSvg couldn't read ${ref} just now; the problem is on our side. Try again.`);
    }
  }

  async function checkSizes() {
    const missing: string[] = [];
    const counted = new Set<SvgPicture>();
    let knownBytes = 0, knownPixels = 0;
    for (const [key, ref] of refs) {
      const cached = ref.fallback === undefined ? cache.peek(key)
        : cache.discord.get(key) ?? (key.startsWith(EMBED) ? defaultAvatars[ref.fallback] : undefined);
      if (cached) {
        if (!counted.has(cached)) knownBytes += cached.bytes.byteLength;
        if (isDefaultAvatar(cached)) counted.add(cached);
        knownPixels += picturePixels(cached) * ref.uses;
      } else if (ref.fallback === undefined) missing.push(key);
    }
    if (source.sizes && missing.length) {
      const sizes = await read(missing.join(", "), () => source.sizes!(missing));
      for (const key of missing) {
        const size = sizes.get(key);
        if (size) {
          knownBytes += size.bytes;
          knownPixels += size.width * size.height * refs.get(key)!.uses;
        }
      }
    }
    checkPictureBudget(knownBytes, knownPixels, bot);
  }

  try {
    await checkSizes();
    for (const [key, ref] of refs) {
      if (ref.fallback === undefined) {
        let picture = cache.get(key);
        if (!picture) {
          picture = await readStoredPicture(key, source, read);
          cache.keep(key, picture);
        }
        place(key, picture);
        if (key.startsWith("pic_")) server = true;
      } else if (!newLinks.has(key)) {
        place(key, cache.discord.get(key) ?? defaultAvatar(ref.fallback));
      }
    }
    if (needed) {
      deadline.throwIfAborted();
      // Stop outstanding downloads on a budget refusal. Keep a result for every URL we requested.
      const batch = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, batch.signal]) : batch.signal;
      const downloads = [...newLinks].map(async ([url, fallback]) => {
        // Another event may have fetched this default while we read the stored pictures.
        const cached = url.startsWith(EMBED) && defaultAvatars[fallback];
        if (cached) return place(url, cached);
        let downloaded: SvgPicture | null = null;
        if (source.takeFetch && Date.now() >= pausedUntil) {
          if (!source.takeFetch()) limitHit("svg_avatar_minute", bot, null, 60);
          else downloaded = await fetchDiscordPicture(url, options.fetch ?? globalThis.fetch, { bot, signal, resolveTimeout: timeout });
        }
        const picture = downloaded ?? defaultAvatar(fallback);
        cache.discord.set(url, picture);
        if (!signal.aborted && !timeout.aborted) place(url, picture);
      });
      try { await Promise.all(downloads); }
      catch (error) {
        batch.abort();
        await Promise.allSettled(downloads);
        throw error;
      }
    }
    deadline.throwIfAborted();
  } catch (error) {
    options.signal?.throwIfAborted();
    if (timeout.aborted) throw new RenderPlatformError("renderSvg couldn't load its pictures in time. Try again.");
    throw error;
  }

  const parts: string[] = [];
  let pos = 0;
  for (const { start, end, key } of replacements) {
    parts.push(svg.slice(pos, start), refs.get(key)!.file);
    pos = end;
  }
  parts.push(svg.slice(pos));
  const out = parts.join("");
  return { svg: out, addedBytes: Math.max(0, Buffer.byteLength(out) - originalBytes), pictures, server };
}

export function svgPictureHost(bot: string, guild: string | null | undefined, preview: boolean,
  assets?: Pick<BotImageAssets, "read" | "names" | "sizes">, pictures?: Pick<PagePictures, "read" | "sizes">): PictureSource {
  const source: PictureSource = {};
  if (assets || pictures) {
    source.sizes = async refs => {
      const names = refs.filter(ref => ref.startsWith("asset:")).map(ref => ref.slice(6));
      const ids = refs.filter(ref => ref.startsWith("pic_"));
      const [saved, server] = await Promise.all([
        assets && names.length ? assets.sizes(bot, names) : [],
        pictures && guild && ids.length ? pictures.sizes({ bot, guild, preview }, ids) : [],
      ]);
      const sizes = new Map<string, SvgPictureSize>(server);
      for (const [name, size] of saved) sizes.set("asset:" + name, size);
      return sizes;
    };
  }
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
