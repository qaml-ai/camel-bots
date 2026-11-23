import { translate as translateText } from "@/i18n";
/** "just now", "5 min ago", "yesterday". */
export function ago(at: number, now = Date.now(), locale = "en"): string {
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: locale === "en" ? "long" : "short" });
  const seconds = Math.round((at - now) / 1000);
  if (Math.abs(seconds) < 45) return locale === "en" ? "just now" : rtf.format(0, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return locale === "en" ? rtf.format(minutes, "minute").replace("minutes", "min").replace("minute", "min") : rtf.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return rtf.format(hours, "hour");
  return rtf.format(Math.round(hours / 24), "day");
}

/** "Today at 3:04 PM", "Yesterday at 9:05 PM", as Discord shows it. */
export function discordTime(at: number, now = Date.now(), locale = "en"): string {
  if (locale !== "en") return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const day = new Date(at).toDateString();
  if (day === new Date(now).toDateString()) return translateText("Today at {value1}", { value1: String(time) });
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return day === yesterday.toDateString() ? translateText("Yesterday at {value1}", { value1: String(time) }) : `${new Date(at).toLocaleDateString("en-US")} ${time}`;
}

/** fullTime's formatters, one a language and with or without seconds: making one costs far more than using it. */
const FULL_TIMES = new Map<string, Intl.DateTimeFormat>();

/**
 * "Saturday, November 22, 2026 at 3:04 PM": the whole date and time, as Discord's tooltip on a message's time.
 * `seconds` adds them ("3:04:05 PM"), where two things a moment apart need telling apart.
 */
export function fullTime(at: number | Date, locale = "en-US", seconds = false): string {
  const key = `${locale}|${seconds}`;
  let format = FULL_TIMES.get(key);
  if (!format) FULL_TIMES.set(key, format = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: seconds ? "medium" : "short" }));
  return format.format(at);
}

export function clock(at: number, locale = "en-US"): string {
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(at);
}
