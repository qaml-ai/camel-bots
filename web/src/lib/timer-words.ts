import { translate } from "@/i18n";
import type { PreviewSchedule } from "@/api";
import { ago } from "./time";

/**
 * A test channel's timers in plain words (the ⏰ list): the bot's schedules and alarms, and its manifest's, each named
 * as a person would say it, with when it runs ("Every day at 9:00 AM"). A schedule's cron is in UTC, so its time and
 * weekday come from its next run, in the person's own time.
 */

/** A schedule as its manifest declares it. */
export interface ManifestSchedule {
  name: string;
  every: string | number;
}

export interface TimerRow {
  /** The bot's name for it: what Run now sends. */
  name: string;
  /** "daily-roll" as "Daily roll". */
  label: string;
  /** When it runs: "Every day at 9:00 AM", "Once, in 3 days", or "Runs by itself in 4 min" (an alarm due soon). */
  when: string;
  /** An alarm set to go off soon, which does by itself here. */
  auto: boolean;
}

/** "daily-roll" → "Daily roll". */
export function timerLabel(name: string): string {
  const words = name.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const time = (at: number, locale: string) => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
const weekday = (at: number, locale: string) => new Intl.DateTimeFormat(locale, { weekday: "long" }).format(at);

/** How often a schedule repeats, and when, in words. `nextAt` unknown (a manifest's, not set yet): how often only. */
export function repeatWords(every: string | number, nextAt: number | undefined, locale: string, now = Date.now()): string {
  if (typeof every === "number") {
    const minutes = Math.round(every / 60_000);
    if (minutes < 60) return minutes <= 1 ? translate("Every minute") : translate("Every {count} minutes", { count: minutes });
    const hours = Math.round(every / 3_600_000);
    if (hours < 24) return hours === 1 ? translate("Every hour") : translate("Every {count} hours", { count: hours });
    const days = Math.round(every / 86_400_000);
    return days === 1 ? translate("Every day") : translate("Every {count} days", { count: days });
  }
  const [minute = "", hour = "", day = "", month = "", week = ""] = every.trim().split(/\s+/);
  const fixed = (field: string) => /^\d+$/.test(field);
  const step = /^\*\/(\d+)$/.exec(minute);
  if (step && hour === "*" && day === "*" && month === "*" && week === "*") return translate("Every {count} minutes", { count: Number(step[1]) });
  if (minute === "*" && hour === "*" && day === "*" && month === "*" && week === "*") return translate("Every minute");
  if (fixed(minute) && hour === "*" && day === "*" && month === "*" && week === "*") {
    return nextAt === undefined ? translate("Every hour") : translate("Every hour, next {when}", { when: ago(nextAt, now, locale) });
  }
  if (fixed(minute) && fixed(hour) && day === "*" && month === "*") {
    if (week === "*") return nextAt === undefined ? translate("Every day") : translate("Every day at {time}", { time: time(nextAt, locale) });
    if (fixed(week)) return nextAt === undefined ? translate("Every week") : translate("Every {day} at {time}", { day: weekday(nextAt, locale), time: time(nextAt, locale) });
  }
  if (fixed(minute) && fixed(hour) && fixed(day) && month === "*" && week === "*") return translate("Every month");
  return nextAt === undefined ? translate("On a schedule") : translate("On a schedule, next {when}", { when: ago(nextAt, now, locale) });
}

/** The ⏰ list: what the bot set while it was tried, then its manifest's schedules it hasn't set yet. */
export function timerRows(schedules: readonly PreviewSchedule[], manifest: readonly ManifestSchedule[], locale: string, now = Date.now()): TimerRow[] {
  const set = new Set(schedules.map((entry) => entry.name));
  return [
    ...schedules.map((entry) => ({
      name: entry.name,
      label: timerLabel(entry.name),
      auto: entry.kind === "at" && !!entry.auto,
      when: entry.kind === "at"
        ? entry.auto ? translate("Runs by itself {when}", { when: ago(entry.nextAt, now, locale) }) : translate("Once, {when}", { when: ago(entry.nextAt, now, locale) })
        : repeatWords(entry.every ?? "", entry.nextAt, locale, now),
    })),
    ...manifest.filter((entry) => !set.has(entry.name)).map((entry) => ({ name: entry.name, label: timerLabel(entry.name), auto: false, when: repeatWords(entry.every, undefined, locale, now) })),
  ];
}
