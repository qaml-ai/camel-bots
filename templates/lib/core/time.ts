// Times in a server's time zone (core.timezone): the wall clock there, the moment a wall-clock time happens, and the
// next time a repeat comes round, kept at the same local time across daylight-saving changes. The sandbox's V8 has ICU
// time zone data (Intl.DateTimeFormat with timeZone); tests/templates-core.test.ts pins it.
//
// Typed times ("in 2 hours", "every mon and thu 7pm") are read by when.ts (`parseWhen`), into a When as below.

/** A wall-clock moment: month 1-12, day 1-31, hour 0-23; weekday 0 (Sunday) to 6. */
export interface LocalTime { year: number; month: number; day: number; hour: number; minute: number; second?: number }

/** A repeat at a wall-clock time in a zone ("09:00"), or every N hours from an anchor (absolute, so it never drifts). */
export type Repeat =
  /** `every` 2-60: every so many days (2: every other day), counted from `anchor`'s day, at the same wall-clock time. */
  | { kind: "daily"; time: string; every?: number; anchor?: number }
  | { kind: "weekdays"; time: string }
  /** `days`: 0 (Sunday) to 6. `every` 2: every other week, counted from `anchor`'s week (epoch ms). */
  | { kind: "weekly"; time: string; days: readonly number[]; every?: 1 | 2; anchor?: number }
  /** `day` 1-31: a shorter month's last day. */
  | { kind: "monthly"; time: string; day: number }
  | { kind: "hours"; every: number; anchor: number };

/** What when.ts reads a typed time as: when, in which zone, how it repeats, how long it lasts, and whether AM or PM was a guess. */
export interface When { at: number; repeat?: Repeat; zone: string; ambiguous?: "ampm"; length?: number }

/** The IANA zone someone typed ("america/new_york", "UTC", "London", "new york"), as Intl names it; null when none. */
export function canonicalZone(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (/^(utc|gmt|z)$/i.test(text)) return "UTC";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: text }).resolvedOptions().timeZone;
  } catch {
    // A city alone: the zone it names.
  }
  const city = `/${text.toLowerCase().replace(/\s+/g, "_")}`;
  return Intl.supportedValuesOf("timeZone").find(zone => zone.toLowerCase().endsWith(city)) ?? null;
}

/** The wall clock in `zone` at `at` (epoch ms), with its weekday. */
export function zonedParts(at: number, zone: string): Required<LocalTime> & { weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short",
  }).formatToParts(at);
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? "";
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    hour: Number(get("hour")) % 24, minute: Number(get("minute")), second: Number(get("second")),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
  };
}

/** How far `zone`'s clock is ahead of UTC at `at`, in ms (New York in winter: -5 hours). */
export function zoneOffset(at: number, zone: string): number {
  const p = zonedParts(at, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (at - (((at % 1000) + 1000) % 1000));
}

/** "2026-11-04": the date in `zone` at `at` (what "today" is there). */
export function localDate(at: number, zone: string): string {
  const p = zonedParts(at, zone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * When a wall-clock time in `zone` happens (epoch ms). One that doesn't exist (2:30 on the spring-forward night) moves
 * forward by the gap (3:30); one that happens twice (1:30 on the fall-back night) is the first.
 */
export function zonedTime(local: LocalTime, zone: string): number {
  const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second ?? 0);
  const before = zoneOffset(wall - 12 * 3_600_000, zone);
  const after = zoneOffset(wall + 12 * 3_600_000, zone);
  const fits = [wall - before, wall - after].filter(at => {
    const p = zonedParts(at, zone);
    return p.year === local.year && p.month === local.month && p.day === local.day && p.hour === local.hour && p.minute === local.minute;
  });
  // None fits: a time the clocks skipped, read with the offset before the change.
  return fits.length ? Math.min(...fits) : wall - before;
}

/** "09:30" → [9, 30]. */
function clock(time: string): [number, number] {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error(`a repeat's time is "HH:MM" (24-hour): "${time}"`);
  return [Number(match[1]), Number(match[2])];
}

/** Days since 1970-01-01 of a calendar date (any zone's). */
const dayNumber = (year: number, month: number, day: number) => Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
/** A week's number, weeks starting on Sunday (1970-01-01 was a Thursday). */
const weekNumber = (days: number) => Math.floor((days + 4) / 7);

/** The first time `repeat` comes round after `after` (epoch ms), in `zone`: the same local time across DST changes. */
export function nextRepeat(repeat: Repeat, after: number, zone: string): number {
  if (repeat.kind === "hours") {
    const step = repeat.every * 3_600_000;
    if (!(step > 0)) throw new Error("a repeat's every is a positive number of hours");
    return repeat.anchor + Math.max(1, Math.floor((after - repeat.anchor) / step) + 1) * step;
  }
  const [hour, minute] = clock(repeat.time);
  const start = zonedParts(after, zone);
  // Every other week, or every N days: counted from the anchor's day (in the zone).
  const cycle = repeat.kind === "weekly" || repeat.kind === "daily" ? { every: repeat.every ?? 1, anchor: repeat.anchor } : { every: 1, anchor: undefined };
  const every = cycle.every > 1 && cycle.anchor !== undefined ? cycle.every : 0;
  const anchor = every ? zonedParts(cycle.anchor!, zone) : null;
  const anchorDay = anchor ? dayNumber(anchor.year, anchor.month, anchor.day) : 0;
  // Two months of days covers every rule (a monthly day 31, every other week, every 60 days).
  for (let offset = 0; offset < 64; offset++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const [year, month, day, weekday] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()];
    if (repeat.kind === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    if (repeat.kind === "daily" && every && (dayNumber(year, month, day) - anchorDay) % every !== 0) continue;
    if (repeat.kind === "weekly") {
      if (!repeat.days.includes(weekday)) continue;
      if (anchor && (weekNumber(dayNumber(year, month, day)) - weekNumber(anchorDay)) % every !== 0) continue;
    }
    if (repeat.kind === "monthly") {
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      if (day !== Math.min(repeat.day, last)) continue;
    }
    const at = zonedTime({ year, month, day, hour, minute }, zone);
    if (at > after) return at;
  }
  throw new Error(`no time in the next two months fits that repeat (${JSON.stringify(repeat)})`);
}
