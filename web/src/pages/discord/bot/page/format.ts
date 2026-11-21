import { PAGE_MISSING_TEXT, type PageFormat } from "@shared/pages";
import { pageImagePath } from "@/api/runtime";

/** How the renderer shows a value (docs/design/pages.md §1, `Format`). Bot data is only ever turned into text here. */

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/*
 * Formatters, made once for each language and kind and kept: building one costs far more than using it, and a page of
 * messages and rows asks for the same few thousands of times (security review b2, finding 2).
 */
const dateFormats = new Map<string, Intl.DateTimeFormat>();
/** A cached `Intl.DateTimeFormat` for this language and these options. */
export function dateFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = dateFormats.get(key);
  if (!format) dateFormats.set(key, format = new Intl.DateTimeFormat(locale, options));
  return format;
}
const numberFormats = new Map<string, Intl.NumberFormat>();
/** A cached `Intl.NumberFormat` for this language and these options. */
export function numberFormat(locale: string, options: Intl.NumberFormatOptions = {}): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = numberFormats.get(key);
  if (!format) numberFormats.set(key, format = new Intl.NumberFormat(locale, options));
  return format;
}
const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();
/** A cached `Intl.RelativeTimeFormat`. */
export function relativeFormat(locale: string, numeric: "always" | "auto"): Intl.RelativeTimeFormat {
  const key = `${locale}|${numeric}`;
  let format = relativeFormats.get(key);
  if (!format) relativeFormats.set(key, format = new Intl.RelativeTimeFormat(locale, { numeric }));
  return format;
}

/**
 * A clock in the viewer's language as Discord writes it: "8:49 PM" where the day has twelve hours, "00:09" where it
 * has twenty-four (the hour with two digits, as Discord's French and Japanese do).
 */
export function clockOf(locale: string, seconds = false): Intl.DateTimeFormat {
  const twelve = dateFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 !== false;
  return dateFormat(locale, { hour: twelve ? "numeric" : "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
}

/**
 * A time as Discord's chat says it beside a name: "Today at 3:04 PM", "Yesterday at …", "Tomorrow at …" (a message
 * still to be sent), else the date and time ("11/14/2026 8:49 PM"), in the viewer's language. The one form for a
 * Message's head and a Person's time. `t`: the page's own words.
 */
export function chatTime(at: number, now: number, locale: string, t: (source: string, values?: Record<string, string | number>) => string): string {
  const time = clockOf(locale).format(at);
  const start = (ms: number) => { const day = new Date(ms); day.setHours(0, 0, 0, 0); return day.getTime(); };
  const days = Math.round((start(now) - start(at)) / DAY);
  if (days === 0) return t("Today at {value1}", { value1: time });
  if (days === 1) return t("Yesterday at {value1}", { value1: time });
  if (days === -1) return t("Tomorrow at {value1}", { value1: time });
  return `${dateFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).format(at)} ${time}`;
}

/** A date from an ISO string or epoch ms; null when it isn't one. */
export function pageDate(value: unknown): Date | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  // A numeric string is a date's epoch ms only when it looks like one; everything else goes through Date's parser.
  const date = new Date(typeof value === "string" && /^-?\d{10,}$/.test(value) ? Number(value) : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Milliseconds as "2h 5m", "47m", "12s" or "300ms": the two largest units. */
export function durationText(ms: number): string {
  const sign = ms < 0 ? "-" : "";
  const abs = Math.abs(ms);
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
  const parts: string[] = [];
  let rest = Math.round(abs / 1000);
  for (const [unit, seconds] of [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]] as const) {
    const n = Math.floor(rest / seconds);
    rest -= n * seconds;
    if (n) parts.push(`${n}${unit}`);
  }
  return sign + parts.slice(0, 2).join(" ");
}

/**
 * A value as text. `undefined` (a missing field) is "—"; anything the format can't use is shown as written, never
 * thrown on, since bot data is whatever the bot returned. Kit 5: `zone`, the clock a date or a date and time is shown
 * on (a zone the browser knows, `knownZone`), else the viewer's own.
 */
export function formatPageValue(value: unknown, format: PageFormat | undefined, locale: string, now = Date.now(), zone?: string): string {
  if (value === undefined) return PAGE_MISSING_TEXT;
  if (value === null) return "";
  if (format === "number" || format === "percent") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n)) return plain(value);
    // A percent is a fraction (0.25 is 25%), as Intl takes it.
    return numberFormat(locale, format === "percent" ? { style: "percent", maximumFractionDigits: 1 } : {}).format(n);
  }
  if (format === "date" || format === "datetime" || format === "relative") {
    const date = pageDate(value);
    if (!date) return plain(value);
    if (format === "relative") {
      const diff = date.getTime() - now;
      const abs = Math.abs(diff);
      const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [["day", DAY], ["hour", HOUR], ["minute", MINUTE]];
      const rtf = relativeFormat(locale, "auto");
      for (const [unit, size] of units) if (abs >= size) return rtf.format(Math.round(diff / size), unit);
      return rtf.format(Math.round(diff / 1000), "second");
    }
    const on = zone ? { timeZone: zone } : {};
    return dateFormat(locale, format === "date" ? { dateStyle: "medium", ...on } : { dateStyle: "medium", timeStyle: "short", ...on }).format(date);
  }
  if (format === "duration") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(n) ? durationText(n) : plain(value);
  }
  // "user": the server has already swapped the id for @name (or left the raw id), so it is shown as it came.
  return plain(value);
}

/**
 * Kit 5: a zone a page names for its times (`zone`, a Field's too): an IANA name the browser knows, as it names it,
 * else nothing, and the time is the viewer's own (as an older tab shows it).
 */
export function knownZone(zone: unknown): string | undefined {
  if (typeof zone !== "string" || !zone.trim() || zone.length > 64) return undefined;
  try { return new Intl.DateTimeFormat("en-US", { timeZone: zone.trim() }).resolvedOptions().timeZone; } catch { return undefined; }
}

/** Any value as text: strings as they are, objects as JSON (never as HTML). */
export function plain(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return PAGE_MISSING_TEXT;
  if (value === null) return "";
  if (typeof value === "object") {
    try { return JSON.stringify(value); } catch { return PAGE_MISSING_TEXT; }
  }
  return String(value);
}

/** A table column's dotted key ("a.b.0") as a path. */
export function keyPath(key: string): Array<string | number> {
  return key.split(".").map(part => (/^\d+$/.test(part) ? Number(part) : part));
}

/** Image sources the renderer shows (docs/design/pages.md §7, "Images"): https, from Discord's two image hosts. */
export const PAGE_IMAGE_HOSTS: readonly string[] = ["cdn.discordapp.com", "media.discordapp.net"];

/**
 * The URL an Image loads: always through our proxy (`/api/pages/img?u=`, which validates again; in the Discord
 * Activity with its key, runtime.ts), and only for an allowed source. null for anything else. The configured
 * object-store image host is supplied by the running server.
 */
export function imageUrl(src: unknown, objectHost?: string): string | null {
  if (typeof src !== "string") return null;
  let url: URL;
  try { url = new URL(src); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!PAGE_IMAGE_HOSTS.includes(url.hostname) && url.hostname !== objectHost) return null;
  return pageImagePath(url.href);
}

/** A Discord id from a bot's data: digits only, 17 to 20 of them, as text (a number that long has lost its last digits). */
export const isDiscordId = (value: unknown): value is string => typeof value === "string" && /^\d{17,20}$/.test(value);

/** Discord's three avatar paths (src/discord/api.ts `avatarUrl`): a user's, a server member's, Discord's default one. */
const AVATAR_PATHS = [
  /^\/avatars\/\d{17,20}\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|webp|gif)$/,
  /^\/guilds\/\d{17,20}\/users\/\d{17,20}\/avatars\/(?:a_)?[0-9a-f]{32}\.(?:png|jpg|webp|gif)$/,
  /^\/embed\/avatars\/\d\.png$/,
];

/**
 * The URL a person's picture loads (docs/design/pages.md, Kit 2; spec 4.5): only Discord's own avatar addresses on
 * cdn.discordapp.com, at 64px, and always through our image proxy, which checks again. null for anything else, and
 * the person gets the first letter of their name instead. `media.discordapp.net` and the object store are fine for an
 * Image, never for an avatar.
 */
export function avatarUrl(src: unknown): string | null {
  if (typeof src !== "string") return null;
  let url: URL;
  try { url = new URL(src); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "cdn.discordapp.com" || url.username || url.password || url.port) return null;
  // The path as written: a ".." or an escape the URL parser would have folded away is refused, not tidied.
  const written = /^https:\/\/cdn\.discordapp\.com(\/[^?#]*)/.exec(src)?.[1];
  if (!written || written !== url.pathname || !AVATAR_PATHS.some(path => path.test(url.pathname))) return null;
  return pageImagePath(`https://cdn.discordapp.com${url.pathname}?size=64`);
}

/**
 * Where a link into Discord goes (spec 4.4), made by us from ids: a channel, a message in it, or a person's profile.
 * The server is the one the page is open in, never one from the bot's data. null (no link, plain words) when there is
 * no server, or an id is not one. A message that is missing or empty links to its channel.
 */
export function discordUrl(to: { channel?: unknown; message?: unknown; user?: unknown }, guild: string | null): string | null {
  if (!isDiscordId(guild)) return null;
  if (to.channel !== undefined && to.channel !== null) {
    if (!isDiscordId(to.channel)) return null;
    if (to.message === undefined || to.message === null || to.message === "") return `https://discord.com/channels/${guild}/${to.channel}`;
    return isDiscordId(to.message) ? `https://discord.com/channels/${guild}/${to.channel}/${to.message}` : null;
  }
  return isDiscordId(to.user) ? `https://discord.com/users/${to.user}` : null;
}

/** The first letter of a name, for a person with no picture. */
export function initialOf(name: string): string {
  const first = [...name.trim().replace(/^[@#]/, "")][0];
  return first ? first.toLocaleUpperCase() : "?";
}

/** The colour behind that letter: one of the app's own, the same for a name every time. */
export function tintOf(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return `var(${["--brand", "--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"][hash % 6]})`;
}

/**
 * Whether a `when` shows its part (docs/design/pages.md, Kit 2): false, 0, "", null, a missing field and an empty list
 * are nothing; everything else is something.
 */
export const isSomething = (value: unknown): boolean => !(value === undefined || value === null || value === false || value === 0 || value === "" || (Array.isArray(value) && value.length === 0) || Number.isNaN(value));
