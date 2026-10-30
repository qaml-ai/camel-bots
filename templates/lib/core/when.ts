// Typed times read as a moment, a repeat and a length in a time zone (events.md §8.2): "in 2 hours", "tomorrow 9am",
// "fri 8pm for 3h", "every mon and thu 7pm", "nov 15", "9am EST". Pure and English only: text, now and a zone in, a
// When or a WhenError out. It takes the parts it knows out of the text one by one (a length, a zone, a date, a repeat,
// a clock time); what is left must be a place ("9am london"), or it can't tell. Repeats are wall-clock times in a named
// zone (time.ts's Repeat), so they keep their hour across daylight saving.
import { parseDuration } from "./text.ts";
import { canonicalZone, nextRepeat, zonedParts, zonedTime, type Repeat, type When } from "./time.ts";

/** Why a time couldn't be read: `text` says it plainly (a module may show its own words instead). */
export interface WhenError {
  error: "unknown" | "past" | "month" | "far" | "often";
  text: string;
  /** For "past": the same time a day or a year later, still ahead ("Did you mean …?"). */
  suggest?: number;
}

export interface WhenOptions {
  /** An hour 1-11 with no am, pm or leading zero: "am" reads it as written, "pm" adds 12, "soon" (the default) takes the sooner. */
  ampm?: "am" | "pm" | "soon";
  /** The time of a day named without one ("tomorrow", "nov 15"): "09:00" by default. */
  time?: string;
}

const ERRORS: Record<WhenError["error"], string> = {
  unknown: "I couldn't tell when that is. Try something like “in 2 hours”, “tomorrow 9am” or “every friday 6pm”.",
  past: "That time has already passed.",
  month: "Write the month as a word, like “Nov 12”, so the day and month don't get mixed up.",
  far: "That's more than a year away.",
  often: "It can repeat once an hour at most.",
};
/** Zone abbreviations by the zone they mean, read as its wall clock: EST and EDT are both New York, so "9am EST" is 9:00 there all year. */
const ABBREVIATIONS = [
  "UTC utc gmt", "America/New_York est edt et", "America/Chicago cst cdt", "America/Denver mst mdt", "America/Los_Angeles pst pdt pt",
  "America/Anchorage akst", "Pacific/Honolulu hst", "America/Sao_Paulo brt", "Europe/London bst", "Europe/Paris cet cest", "Europe/Athens eet eest",
  "Europe/Moscow msk", "Asia/Kolkata ist", "Asia/Karachi pkt", "Asia/Jakarta wib", "Asia/Singapore sgt", "Asia/Hong_Kong hkt", "Asia/Tokyo jst",
  "Asia/Seoul kst", "Australia/Sydney aest aedt", "Pacific/Auckland nzst nzdt",
];
/** A weekday, its name in full or short ("thurs"), and an s for "fridays" (a repeat). */
const DAY = "\\b(sun|mon|tue|wed|thu|fri|sat)(?:day|s(?!d)|sday|nesday|rs?|rsday|urday)?(s?)\\b";
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
/** A clock time: 9, 9:30, 9pm, 9 pm, 9p, 21:00. Groups: hour, minute, am or pm. */
const CLOCK = "(\\d{1,2})(?::(\\d{2}))?(?: ?([ap])m\\b|([ap])\\b)?(?![\\d:])";
const DAY_MS = 86_400_000;
const YEAR_MS = 366 * DAY_MS;

type Clock = { hour: number; minute: number; ambiguous: boolean };

/** Read `typed` at `now` (epoch ms) in `zone` (IANA): when it is, how it repeats, how long it lasts, or why not. */
export function parseWhen(typed: string, now: number, zone: string, options: WhenOptions = {}): When | WhenError {
  let s = ` ${typed.toLowerCase().replace(/([ap])\.m\.?/g, "$1m").replace(/[,!?]|\bo'clock\b/g, " ").replace(/\bhalf an? hour\b/g, "30 minutes")
    .replace(/\ban? (?=(min|hour|day|week|sec))/g, "1 ").replace(/\s+/g, " ")} `;
  const fail = (error: WhenError["error"], suggest?: number): WhenError => ({ error, text: ERRORS[error], ...(suggest ? { suggest } : {}) });
  /** The first match of `pattern`, taken out of the text. */
  const take = (pattern: string) => {
    const found = new RegExp(pattern).exec(s);
    if (found) s = `${s.slice(0, found.index)} ${s.slice(found.index + found[0].length)}`.replace(/ {2,}/g, " ");
    return found;
  };
  if (/^\s*(right\s+)?(now)?\s*$/.test(s)) return { at: now, zone };

  // From now: "in 10 minutes", "10m", "in 1h 30m", "2 hours and 30 minutes". A bare number is a clock time, and so is
  // "9h", "20h" or "20h30" (how 24-hour clocks are written in much of the world); "in 9h" is from now.
  const relative = /^ (in )?(.+?) $/.exec(s)!;
  const clockLike = /^(\d{1,2})h(\d{2})?$/.exec(relative[2]!);
  if (relative[1] || (/^\d[\d.]* ?[a-z]/.test(relative[2]!) && !(clockLike && +clockLike[1]! >= 5 && +clockLike[1]! <= 23))) {
    const ms = parseDuration(relative[2]!.replace(/ and /g, " ").replace(/h(\d{2})$/, "h$1m"));
    if (ms !== null) return ms <= 0 ? fail("unknown") : ms > YEAR_MS ? fail("far") : { at: now + ms, zone };
  }

  const span = take(" for (\\d[\\d.]* ?[a-z]+(?: \\d[\\d.]* ?[a-z]+)*) ");
  const length = span ? parseDuration(span[1]!) : undefined;
  if (length === null || length === 0) return fail("unknown");
  let z = zone;
  const offset = take(" (?:utc|gmt) ?([+-]) ?(\\d{1,2})(?::?(\\d{2}))? ");
  if (offset) z = `${offset[1]}${offset[2]!.padStart(2, "0")}:${offset[3] ?? "00"}`;
  const abbreviation = take(` (${ABBREVIATIONS.map(line => line.split(" ").slice(1).join("|")).join("|")}) `);
  if (abbreviation) z = ABBREVIATIONS.find(line => line.split(" ").includes(abbreviation[1]!))!.split(" ")[0]!;

  // The day: a date, today or tomorrow, a weekday, the 15th.
  let date: { year?: number; month: number; day: number } | undefined;
  const iso = take("\\b(\\d{4})-(\\d{1,2})-(\\d{1,2})\\b");
  if (iso) date = { year: +iso[1]!, month: +iso[2]!, day: +iso[3]! };
  const slash = !date && take("\\b(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?\\b");
  if (slash) {
    const [a, b, year] = [+slash[1]!, +slash[2]!, slash[3] ? +slash[3] : 0];
    if (a <= 12 && b <= 12 && a !== b) return fail("month");
    date = { month: a > 12 ? b : a, day: a > 12 ? a : b, ...(year ? { year: year < 100 ? 2000 + year : year } : {}) };
  }
  const named = !date && (take(`\\b${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?: (\\d{4}))?\\b`) || take(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH}(?: (\\d{4}))?\\b`));
  if (named) {
    const [month, day] = /^\d/.test(named[1]!) ? [named[2]!, named[1]!] : [named[1]!, named[2]!];
    date = { month: "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(month) / 3 + 1, day: +day, ...(named[3] ? { year: +named[3] } : {}) };
  }
  const near = take("\\b(today|tonight|tomorrow|tmrw?|tmr)\\b")?.[1];

  // A repeat: every day, weekdays, every week, every other week, every month, every N hours, fridays.
  let repeat: Repeat["kind"] | undefined;
  let every = 1, mixed = false;
  /** A repeat word. Two that disagree ("every day weekly") can't be read. */
  const repeats = (kind: Repeat["kind"], times = every) => {
    mixed ||= repeat !== undefined && (repeat !== kind || times !== every);
    [repeat, every] = [kind, times];
  };
  const often = take("\\bevery (\\d+) ?(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)\\b");
  if (often) {
    const [count, unit] = [+often[1]!, often[2]![0]];
    if (unit === "m" || count < 1) return fail("often");
    if ((unit === "w" && count > 2) || (unit === "d" && count > 60)) return fail("unknown");
    [repeat, every] = unit === "w" ? ["weekly", count] : unit === "d" ? ["daily", count] : ["hours", count];
  }
  if (take("\\bevery other week\\b|\\b(?:bi|fort)(?:weekly|nightly)\\b")) repeats("weekly", 2);
  if (take("\\bevery other day\\b")) repeats("daily", 2);
  if (take("\\bevery other\\b")) repeats("weekly", 2);
  if (take("\\bhourly\\b|\\bevery hour\\b")) repeats("hours");
  if (take("\\b(?:every |each |on )?weekdays?\\b")) repeats("weekdays");
  if (take("\\b(?:every|each) (?:day|night)\\b|\\b(?:daily|nightly|everyday)\\b")) repeats("daily");
  if (take("\\bevery week\\b|\\bweekly\\b")) repeats("weekly");
  if (take("\\bevery month\\b|\\bmonthly\\b")) repeats("monthly");
  const days: number[] = [];
  for (let found = take(`(?:next |this )?${DAY}`); found; found = take(`(?:next |this )?${DAY}`)) {
    days.push(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(found[1]!));
    if (found[2]) repeats("weekly");
  }
  if (take("\\b(?:every|each)\\b")) {
    if (!days.length) return fail("unknown");
    repeats("weekly");
  }
  // "mon and thu 7pm": two days or more mean a weekly repeat on both.
  if (days.length > 1 && !repeat) repeats("weekly");
  if (mixed) return fail("unknown");
  const ordinal = take("\\b(?:the )?(\\d{1,2})(?:st|nd|rd|th)\\b");
  if (ordinal && (+ordinal[1]! < 1 || +ordinal[1]! > 31)) return fail("unknown");

  // The time: noon, midnight, 9pm, 21:00, at 9, or a range (2-5pm, 8pm until 11pm) that also gives the length. "9h",
  // "20h30" and "8.30" are written as 09:00, 20:30 and 8:30 first ("h" is a 24-hour clock, so 9h is 9 AM).
  s = s.replace(/\b(\d{1,2})h(\d{2})?\b/g, (_, hour: string, minute?: string) => `${hour.padStart(2, "0")}:${minute ?? "00"}`).replace(/\b(\d{1,2})\.(\d{2})(?!\d)/g, "$1:$2");
  const evening = near === "tonight" || !!take("\\b(?:night|nightly)\\b") || /\b(?:every|each) night\b|\bnightly\b/.test(typed.toLowerCase());
  let clock: Clock | null | undefined;
  let end: Clock | null | undefined;
  const range = take(`\\b${CLOCK} ?(?:-|–|to|until|till) ?${CLOCK}`);
  if (range) {
    const endHalf = range[7] ?? range[8];
    // "2-5pm" is 2 PM, "11-2pm" 11 AM: a start without am or pm takes the end's, or the other when it's later on the clock.
    const startHalf = range[3] ?? range[4] ?? (endHalf && (+range[1]! % 12 <= +range[5]! % 12 ? endHalf : endHalf === "p" ? "a" : "p"));
    [clock, end] = [readClock(range[1]!, range[2], startHalf, evening), readClock(range[5]!, range[6], endHalf, false)];
  } else {
    const single = take(`\\b(?:at )?${CLOCK}`);
    const word = !single && take("\\b(noon|midday|midnight)\\b");
    clock = single ? readClock(single[1]!, single[2], single[3] ?? single[4], evening) : word ? { hour: word[1] === "midnight" ? 0 : 12, minute: 0, ambiguous: false } : undefined;
  }
  if (clock === null || end === null) return fail("unknown");
  s = s.replace(/\b(at|on|the|of|and|from|starting|in)\b/g, " ").trim();
  if (s) {
    const place = canonicalZone(s);
    if (!place) return fail("unknown");
    z = place;
  }
  try { zonedParts(now, z); } catch { return fail("unknown"); }

  const today = zonedParts(now, z);
  const [hour0, minute] = clock ? [clock.hour, clock.minute] : (evening ? "20:00" : options.time ?? "09:00").split(":").map(Number) as [number, number];
  /** When `hour`:`minute` is on a day `plus` days after a date (today by default) in the zone. */
  const dayAt = (plus: number, hour: number, year = today.year, month = today.month, day = today.day) => {
    const d = new Date(Date.UTC(year, month - 1, day + plus));
    return zonedTime({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour, minute }, z);
  };
  const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
  /** The year a date means: the one given; else this year, or next year once this year's is more than a month gone ("jan 5" in November). */
  const yearOf = (on: { year?: number; month: number; day: number }) =>
    on.year ?? (dayAt(0, 23, today.year, on.month, Math.min(on.day, daysIn(today.year, on.month))) < now - 30 * DAY_MS ? today.year + 1 : today.year);
  /** A one-off at `hour`: today or the next day it fits, or an error (past, with what was likely meant). */
  const oneOff = (hour: number): number | WhenError => {
    let at: number;
    if (date) {
      const year = yearOf(date);
      if (date.month < 1 || date.month > 12 || date.day < 1 || date.day > daysIn(year, date.month)) return fail("unknown");
      at = dayAt(0, hour, year, date.month, date.day);
      if (at <= now) return fail("past", date.year ? undefined : dayAt(0, hour, year + 1, date.month, date.day));
    } else if (near) {
      at = dayAt(near === "today" || near === "tonight" ? 0 : 1, hour);
      if (at <= now) return fail("past", dayAt(1, hour));
    } else if (days.length) {
      const ahead = (days[0]! - today.weekday + 7) % 7;
      at = dayAt(ahead, hour);
      if (at <= now) at = dayAt(ahead + 7, hour);
    } else if (ordinal) {
      // "the 31st": this month's if still ahead, else the next month that has one.
      const day = +ordinal[1]!;
      at = 0;
      for (let ahead = 0; ahead < 13 && at <= now; ahead++) {
        const month = new Date(Date.UTC(today.year, today.month - 1 + ahead, 1));
        if (day <= daysIn(month.getUTCFullYear(), month.getUTCMonth() + 1)) at = dayAt(0, hour, month.getUTCFullYear(), month.getUTCMonth() + 1, day);
      }
    } else {
      at = dayAt(0, hour);
      if (at <= now) at = dayAt(1, hour);
    }
    return at - now > YEAR_MS ? fail("far") : at;
  };
  /** The whole reading with the start at `hour`. */
  const read = (hour: number): When | WhenError => {
    const lasts = end ? endLength(hour * 60 + minute, end) : length;
    const done = (at: number, rule?: Repeat): When => ({
      at, zone: z, ...(rule ? { repeat: rule } : {}), ...(clock?.ambiguous ? { ambiguous: "ampm" as const } : {}), ...(lasts ? { length: lasts } : {}),
    });
    if (repeat === "hours") {
      const first = clock || date || near ? oneOff(hour) : now + every * 3_600_000;
      return typeof first === "number" ? done(first, { kind: "hours", every, anchor: first }) : first;
    }
    if (!repeat) {
      const at = oneOff(hour);
      return typeof at === "number" ? done(at) : at;
    }
    const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    const weekdays = days.length ? days : [date ? zonedParts(dayAt(0, 12, yearOf(date), date.month, date.day), z).weekday : today.weekday];
    const day = ordinal ? +ordinal[1]! : date?.day ?? today.day;
    const rule: Repeat = repeat === "weekly" ? { kind: "weekly", time, days: [...new Set(weekdays)].sort() } : repeat === "monthly" ? { kind: "monthly", time, day } : { kind: repeat, time };
    // A start date counts ("every monday starting feb 15"): the first one on or after it.
    const from = date ? dayAt(0, 0, yearOf(date), date.month, date.day) - 1 : near && near !== "today" && near !== "tonight" ? dayAt(1, 0) - 1 : now;
    const first = nextRepeat(rule, Math.max(now, from), z);
    if (first - now > YEAR_MS) return fail("far");
    return done(first, every > 1 && (rule.kind === "weekly" || rule.kind === "daily") ? { ...rule, every: every as 2, anchor: first } : rule);
  };
  if (!clock?.ambiguous || options.ampm === "am") return read(hour0);
  if (options.ampm === "pm") return read(hour0 + 12);
  const [morning, later] = [read(hour0), read(hour0 + 12)];
  if ("error" in morning) return later;
  return "error" in later || morning.at <= later.at ? morning : later;
}

/** A clock time as typed, or null when it isn't one. `evening`: an hour without am or pm is PM ("tonight 9"). */
function readClock(hourText: string, minuteText: string | undefined, half: string | undefined, evening: boolean): Clock | null {
  const typed = +hourText, minute = minuteText ? +minuteText : 0;
  if (minute > 59 || typed > 23 || (half && (typed > 12 || typed === 0))) return null;
  const hour = half ? (typed % 12) + (half === "p" ? 12 : 0) : typed;
  const ambiguous = !half && hour >= 1 && hour <= 11 && !hourText.startsWith("0");
  return ambiguous && evening ? { hour: hour + 12, minute, ambiguous: false } : { hour, minute, ambiguous };
}

/** From a start (minutes into its day) to an end time: an end without am or pm is the first one after the start. */
function endLength(start: number, end: Clock): number {
  let at = end.hour * 60 + end.minute;
  while (at <= start) at += end.ambiguous ? 720 : 1440;
  return (at - start) * 60_000;
}
