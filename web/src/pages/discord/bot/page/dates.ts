import { pageDate } from "./format";

/**
 * Days and times for a page's `date` and `datetime` fields (kit 3). A `date` is a day on the calendar, "YYYY-MM-DD",
 * the same for everyone. A `datetime` is a moment: the person picks a day and a time on their own clock (their
 * browser's time zone), and the method gets the moment in UTC, "2026-11-12T15:00:00.000Z". Every conversion goes
 * through `Intl` with the zone named, so a test can fix it.
 */

/** A day on the calendar. `m` is 1 to 12. */
export interface Day { y: number; m: number; d: number }
/** A time on a clock: `h` 0 to 23, `min` 0 to 59. */
export interface Clock { h: number; min: number }

const MINUTE = 60_000, DAY_MS = 86_400_000;
const pad = (n: number, size = 2) => String(n).padStart(size, "0");

/** The person's own time zone, as their browser has it. UTC when it can't say. */
export function localZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

export const dayText = (day: Day) => `${pad(day.y, 4)}-${pad(day.m)}-${pad(day.d)}`;
export const clockText = (clock: Clock) => `${pad(clock.h)}:${pad(clock.min)}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** "YYYY-MM-DD" as a day; null when it isn't one (a 31st of a 30-day month included). */
export function parseDay(text: unknown): Day | null {
  if (typeof text !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m) ? { y, m, d } : null;
}
/** "HH:MM" as a clock; null when it isn't one. */
export function parseClock(text: unknown): Clock | null {
  if (typeof text !== "string") return null;
  const match = /^(\d{2}):(\d{2})$/.exec(text);
  if (!match) return null;
  const [h, min] = [Number(match[1]), Number(match[2])];
  return h <= 23 && min <= 59 ? { h, min } : null;
}

const partsFormat = new Map<string, Intl.DateTimeFormat>();
/** What a moment reads as on a clock in `zone`: its day and its time. */
export function zonedParts(ms: number, zone: string): { day: Day; clock: Clock } {
  let format = partsFormat.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    partsFormat.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(ms).map(part => [part.type, part.value]));
  // An older engine writes midnight as "24".
  return { day: { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) }, clock: { h: Number(parts.hour) % 24, min: Number(parts.minute) } };
}

/** How far `zone`'s clock is ahead of UTC at a moment, in ms (to the minute). */
function offsetAt(ms: number, zone: string): number {
  const { day, clock } = zonedParts(ms, zone);
  return Date.UTC(day.y, day.m - 1, day.d, clock.h, clock.min) - Math.floor(ms / MINUTE) * MINUTE;
}

/**
 * The moment a day and a time on `zone`'s clock are, in UTC ms. A time the clocks skip (spring forward) is taken on
 * the clock from before the change, so it lands as far after the gap as it was into it. A time the clocks show twice
 * (fall back) is the first of the two.
 */
export function zonedToUtc(day: Day, clock: Clock, zone: string): number {
  const wall = Date.UTC(day.y, day.m - 1, day.d, clock.h, clock.min);
  const before = offsetAt(wall - DAY_MS, zone), after = offsetAt(wall + DAY_MS, zone);
  const fits = [...new Set([before, after])].map(offset => wall - offset).filter(at => offsetAt(at, zone) === wall - at);
  return fits.length ? Math.min(...fits) : wall - before;
}

/** A field's day and time as the method gets them: the moment in UTC, as ISO. */
export const utcIso = (day: Day, clock: Clock, zone: string) => new Date(zonedToUtc(day, clock, zone)).toISOString();

/**
 * A `date` field's first value from its `default`: "YYYY-MM-DD" as written; an ISO time or epoch ms as the day it is
 * on the person's clock. "" for anything else.
 */
export function dayFrom(value: unknown, zone: string): string {
  if (typeof value === "string" && parseDay(value)) return value.trim();
  const date = pageDate(value);
  return date ? dayText(zonedParts(date.getTime(), zone).day) : "";
}
/**
 * A `datetime` field's first value from its `default` (an ISO time or epoch ms): "YYYY-MM-DDTHH:MM" on the person's
 * clock. "" for anything else. A bare "YYYY-MM-DD" is a day with no time yet.
 */
export function wallFrom(value: unknown, zone: string): string {
  if (typeof value === "string" && parseDay(value)) return `${value.trim()}T`;
  const date = pageDate(value);
  if (!date) return "";
  const { day, clock } = zonedParts(date.getTime(), zone);
  return `${dayText(day)}T${clockText(clock)}`;
}
/** A `datetime` field's value as it is held while it is edited: its day part and its time part, either "" while unpicked. */
export function splitWall(value: string): { day: string; time: string } {
  const at = value.indexOf("T");
  return at < 0 ? { day: value, time: "" } : { day: value.slice(0, at), time: value.slice(at + 1) };
}
export const joinWall = (day: string, time: string) => (day || time ? `${day}T${time}` : "");

/** The day after or before, `n` days on. */
export function addDays(day: Day, n: number): Day {
  const at = new Date(Date.UTC(day.y, day.m - 1, day.d + n));
  return { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate() };
}
/** The same day `n` months on, or the month's last day when it is shorter. */
export function addMonths(day: Day, n: number): Day {
  const index = day.y * 12 + (day.m - 1) + n;
  const y = Math.floor(index / 12), m = (index % 12) + 1;
  return { y, m, d: Math.min(day.d, daysIn(y, m)) };
}
export const sameDay = (a: Day | null, b: Day | null) => !!a && !!b && a.y === b.y && a.m === b.m && a.d === b.d;
/** 0 for Sunday to 6 for Saturday. */
export const weekdayOf = (day: Day) => new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay();

/**
 * The first day of the week where the person's language is spoken, 0 for Sunday to 6 for Saturday: what `Intl` says
 * when the browser knows, else Monday for the languages of Europe and Sunday for the rest.
 */
export function weekStart(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const first = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    if (typeof first === "number") return first % 7;
  } catch { /* An engine without week data. */ }
  return ["fr", "de", "es", "it", "nl", "pl", "ru", "sv"].includes(locale.split("-")[0]!) ? 1 : 0;
}

/** A month as the calendar shows it: the weeks it needs (four to six) of seven days, from the week the 1st is in. */
export function monthGrid(y: number, m: number, firstDay: number): Day[][] {
  const first = { y, m, d: 1 };
  const before = (weekdayOf(first) - firstDay + 7) % 7;
  const start = addDays(first, -before);
  const weeks = Math.ceil((before + daysIn(y, m)) / 7);
  return Array.from({ length: weeks }, (_, week) => Array.from({ length: 7 }, (_, at) => addDays(start, week * 7 + at)));
}

/** A day as a Date for `Intl` to write in UTC (it is a calendar day: no zone moves it). */
export const dayDate = (day: Day) => new Date(Date.UTC(day.y, day.m - 1, day.d, 12));
/** A clock time as a Date for `Intl` to write in UTC. */
export const clockDate = (clock: Clock) => new Date(Date.UTC(2000, 0, 1, clock.h, clock.min));

/** A time as the person's language writes one: "3:00 PM", "15:00". */
export const clockLabel = (clock: Clock, locale: string) => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(clockDate(clock));
/** A day as the field shows it, short enough for a phone's half line: "Nov 12, 2026", "12 nov. 2026", "2026/11/12". */
export const dayLabel = (day: Day, locale: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(dayDate(day));
/** Whether the language writes the time on a 24-hour clock ("18:30"), so a time field needs less room. */
export function clock24(locale: string): boolean {
  const cycle = new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hourCycle;
  return cycle === "h23" || cycle === "h24";
}
/** A day in full, as a screen reader hears a day of the calendar: "Thursday, November 12, 2026". */
export const dayLong = (day: Day, locale: string) => new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: "UTC" }).format(dayDate(day));
/** The calendar's heading: "November 2026", "Novembre 2026", "2026年11月". */
export function monthLabel(y: number, m: number, locale: string): string {
  const words = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(dayDate({ y, m, d: 1 }));
  return words.charAt(0).toLocaleUpperCase(locale) + words.slice(1);
}
/** The seven days' short names, from the week's first day. */
export function weekdayNames(locale: string, firstDay: number, width: "short" | "long" = "short"): string[] {
  const format = new Intl.DateTimeFormat(locale, { weekday: width, timeZone: "UTC" });
  // 2026-11-01 is a Sunday.
  return Array.from({ length: 7 }, (_, at) => format.format(dayDate({ y: 2026, m: 11, d: 1 + ((firstDay + at) % 7) })));
}

/**
 * A zone's name in the person's language, the way its people say it: "Central European Time", "Eastern Time",
 * "heure d’Europe centrale", "日本標準時". The zone's own id when the browser has no name for it.
 */
export function zoneName(zone: string, locale: string, at = Date.now()): string {
  for (const timeZoneName of ["longGeneric", "long"] as const) {
    try {
      const name = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName }).formatToParts(at).find(part => part.type === "timeZoneName")?.value;
      if (name && !/^GMT[+-−]/.test(name)) return name;
    } catch { /* An engine without this name. */ }
  }
  return zone.replace(/_/g, " ");
}

/**
 * A zone's short name, the same in every language: "UTC", or its city ("Paris", "New York", "Tokyo"), as the time
 * zone settings of most apps name one.
 */
export function zoneShort(zone: string): string {
  if (/^(Etc\/)?(UTC|GMT|Universal|Zulu)$/i.test(zone)) return "UTC";
  const city = zone.split("/").pop() ?? zone;
  return city.replace(/_/g, " ");
}

/** The next half hour on `zone`'s clock after `ms`: the time a picked day starts with, as Discord's events do. */
export function nextHalfHour(ms: number, zone: string): Clock {
  const { clock } = zonedParts(ms, zone);
  const next = ((Math.floor((clock.h * 60 + clock.min) / 30) + 1) * 30) % (24 * 60);
  return { h: Math.floor(next / 60), min: next % 60 };
}

/**
 * A `duration` field (kit 3): an amount and a unit, as Discord's own timeout and invite pickers say a length of time
 * ("3 days", "3 jours", "3 日"), never "3d". The field holds "3|day"; the method gets whole milliseconds.
 */
export type DurationUnit = "second" | "minute" | "hour" | "day" | "week";
const UNIT_MS: Readonly<Record<DurationUnit, number>> = { second: 1000, minute: MINUTE, hour: 60 * MINUTE, day: DAY_MS, week: 7 * DAY_MS };
/** The units a field offers, shortest first. Seconds only for a length that needs them. */
export const DURATION_UNITS: readonly DurationUnit[] = ["minute", "hour", "day", "week"];
const BIG_FIRST: readonly DurationUnit[] = ["week", "day", "hour", "minute", "second"];

export const durationValue = (amount: string, unit: DurationUnit) => `${amount}|${unit}`;
/** A length in ms as the field first shows it: in the largest unit it is a whole number of ("3 days", "90 minutes"). */
export function durationOf(ms: number): string {
  const unit = BIG_FIRST.find(one => ms > 0 && ms % UNIT_MS[one] === 0) ?? (ms % 1000 === 0 || ms === 0 ? "minute" : "second");
  return durationValue(ms === 0 ? "0" : String(Math.round((ms / UNIT_MS[unit]) * 1000) / 1000), unit);
}
/** What a field holds, read: its amount as typed and its unit. */
export function readDuration(value: string): { amount: string; unit: DurationUnit } {
  const [amount = "", unit = "minute"] = value.split("|");
  return { amount, unit: (BIG_FIRST as readonly string[]).includes(unit) ? unit as DurationUnit : "minute" };
}
/** The most characters an amount is read from: a length of time is a few digits. */
export const DURATION_CHARS = 16;
/**
 * The amount as a number ("1,5" too); null when it isn't one, is below 0, or is longer than DURATION_CHARS. The pattern
 * runs in a time linear in its length (security re-review b2, item 4).
 */
export function durationAmount(amount: string): number | null {
  if (amount.length > DURATION_CHARS * 4) return null;
  const text = amount.trim().replace(",", ".");
  if (!text || text.length > DURATION_CHARS || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return null;
  return Number(text);
}
/** What the method gets: whole milliseconds; null when the amount can't be read. */
export function durationMs(value: string): number | null {
  const { amount, unit } = readDuration(value);
  const n = durationAmount(amount);
  return n === null ? null : Math.round(n * UNIT_MS[unit]);
}
/** A unit's word for an amount, in the person's language: "days", "jours", "日"; the plural one for no amount. */
export function unitWord(unit: DurationUnit, amount: number | null, locale: string): string {
  const parts = new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).formatToParts(amount ?? 2);
  return parts.filter(part => part.type === "unit").map(part => part.value).join("").trim() || unit;
}
/** A length in words, in its largest unit: "1 hour", "3 days", "1,5 heure". For "Enter 1 hour or more." */
export function durationWords(ms: number, locale: string): string {
  const unit = BIG_FIRST.find(one => ms >= UNIT_MS[one]) ?? "second";
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long", maximumFractionDigits: 1 }).format(ms / UNIT_MS[unit]);
}

/** The times the time list offers: every half hour of the day. */
export const HALF_HOURS: readonly Clock[] = Array.from({ length: 48 }, (_, at) => ({ h: Math.floor(at / 2), min: (at % 2) * 30 }));
/** Kit 4's time field: every quarter hour of the day. */
export const QUARTER_HOURS: readonly Clock[] = Array.from({ length: 96 }, (_, at) => ({ h: Math.floor(at / 4), min: (at % 4) * 15 }));

/**
 * A time as typed, in any of the ways people write one: "3", "3pm", "3:30 PM", "15:30", "15h30", "15.30", "午後3時30分".
 * null when it can't be read as a time. Without a mark for the afternoon, an hour up to 12 is read as written.
 */
export function parseTypedClock(text: string, locale: string): Clock | null {
  const typed = text.trim().toLocaleLowerCase(locale).replace(/\s+/g, " ");
  if (!typed) return null;
  // The language's own words for morning and afternoon (AM, PM, 午前, 午後, …), and the usual Latin ones.
  const marks = new Intl.DateTimeFormat(locale, { hour: "numeric", hour12: true, timeZone: "UTC" });
  const word = (h: number) => marks.formatToParts(clockDate({ h, min: 0 })).find(part => part.type === "dayPeriod")?.value.toLocaleLowerCase(locale).replace(/\./g, "").trim();
  const am = [word(9), "am", "a"].filter(Boolean) as string[], pm = [word(15), "pm", "p"].filter(Boolean) as string[];
  const bare = typed.replace(/\./g, (_dot, at: number) => (/\d/.test(typed[at - 1] ?? "") && /\d/.test(typed[at + 1] ?? "") ? ":" : ""));
  const has = (words: string[]) => words.some(mark => mark.length > 1 ? bare.includes(mark) : new RegExp(`(^|[\\d\\s])${mark}m?$`).test(bare));
  const afternoon = has(pm), morning = !afternoon && has(am);
  const digits = /(\d{1,2})(?:\s*[:h時]\s*(\d{2}))?/.exec(bare.replace(/(\d{1,2})(\d{2})(?!\d)/, "$1:$2"));
  if (!digits) return null;
  let h = Number(digits[1]);
  const min = digits[2] === undefined ? 0 : Number(digits[2]);
  if (min > 59) return null;
  if (afternoon || morning) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (afternoon ? 12 : 0);
  } else if (h > 23) return null;
  return { h, min };
}
