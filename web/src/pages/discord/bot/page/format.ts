import { PAGE_MISSING_TEXT, type PageFormat } from "@shared/pages";

/** How the renderer shows a value (docs/design/pages.md §1, `Format`). Bot data is only ever turned into text here. */

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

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
 * thrown on, since bot data is whatever the bot returned.
 */
export function formatPageValue(value: unknown, format: PageFormat | undefined, locale: string, now = Date.now()): string {
  if (value === undefined) return PAGE_MISSING_TEXT;
  if (value === null) return "";
  if (format === "number" || format === "percent") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n)) return plain(value);
    // A percent is a fraction (0.25 is 25%), as Intl takes it.
    return new Intl.NumberFormat(locale, format === "percent" ? { style: "percent", maximumFractionDigits: 1 } : {}).format(n);
  }
  if (format === "date" || format === "datetime" || format === "relative") {
    const date = pageDate(value);
    if (!date) return plain(value);
    if (format === "relative") {
      const diff = date.getTime() - now;
      const abs = Math.abs(diff);
      const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [["day", DAY], ["hour", HOUR], ["minute", MINUTE]];
      const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
      for (const [unit, size] of units) if (abs >= size) return rtf.format(Math.round(diff / size), unit);
      return rtf.format(Math.round(diff / 1000), "second");
    }
    return new Intl.DateTimeFormat(locale, format === "date" ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" }).format(date);
  }
  if (format === "duration") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(n) ? durationText(n) : plain(value);
  }
  // "user": the server has already swapped the id for @name (or left the raw id), so it is shown as it came.
  return plain(value);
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
 * The URL an Image loads: always through our proxy (`/api/pages/img?u=`, which validates again), and only for an
 * allowed source. null for anything else. The design also allows our object-store image host; it is named in the
 * server's config, not in the doc, so it is not in this list yet.
 */
export function imageUrl(src: unknown): string | null {
  if (typeof src !== "string") return null;
  let url: URL;
  try { url = new URL(src); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!PAGE_IMAGE_HOSTS.includes(url.hostname)) return null;
  return `/api/pages/img?u=${encodeURIComponent(url.href)}`;
}
