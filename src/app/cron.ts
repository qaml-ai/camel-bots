/**
 * Five-field cron (minute hour day-of-month month day-of-week), in UTC: `*`, lists, ranges and steps (`*\/15`, `1-5`,
 * `0,30`). As in cron, when both day fields are restricted a day matching either runs. No names (MON, JAN) or macros.
 */
export interface Cron { minute: Set<number>; hour: Set<number>; day: Set<number>; month: Set<number>; weekday: Set<number>; anyDay: boolean; anyWeekday: boolean }

const FIELDS: Array<[keyof Omit<Cron, "anyDay" | "anyWeekday">, number, number]> = [["minute", 0, 59], ["hour", 0, 23], ["day", 1, 31], ["month", 1, 12], ["weekday", 0, 7]];

export function parseCron(spec: string): Cron {
  const parts = spec.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`A cron schedule has five fields (minute hour day month weekday): "${spec}"`);
  const cron = {} as Cron;
  FIELDS.forEach(([name, min, max], index) => {
    const values = new Set<number>();
    for (const item of parts[index].split(",")) {
      const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!match) throw new Error(`Invalid cron field "${item}" in "${spec}"`);
      const from = match[1] === "*" ? min : Number(match[2]);
      const to = match[1] === "*" ? max : match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : from;
      const step = match[4] !== undefined ? Number(match[4]) : 1;
      if (from < min || to > max || from > to || step < 1 || !Number.isSafeInteger(step)) throw new Error(`Cron field "${item}" is outside ${min}-${max} in "${spec}"`);
      for (let value = from; value <= to; value += step) values.add(name === "weekday" && value === 7 ? 0 : value);
    }
    cron[name] = values;
  });
  cron.anyDay = parts[2].split(",").some(item => item === "*" || item.startsWith("*/"));
  cron.anyWeekday = parts[4].split(",").some(item => item === "*" || item.startsWith("*/"));
  return cron;
}

/**
 * The first minute after `after` that `cron` matches (within 40 years, covering a full 28-year
 * Gregorian weekday/leap-year cycle plus century non-leap skips such as 2096 -> 2104).
 */
export function nextCron(cron: Cron, after: Date): Date {
  const at = new Date(after);
  at.setUTCSeconds(0, 0);
  at.setUTCMinutes(at.getUTCMinutes() + 1);
  const limit = after.getTime() + 40 * 366 * 24 * 3600_000;
  while (at.getTime() <= limit) {
    if (!cron.month.has(at.getUTCMonth() + 1)) {
      at.setUTCMonth(at.getUTCMonth() + 1, 1);
      at.setUTCHours(0, 0);
      continue;
    }
    const day = cron.day.has(at.getUTCDate()), weekday = cron.weekday.has(at.getUTCDay());
    const dayMatches = (cron.anyDay || cron.anyWeekday) ? (day && weekday) : (day || weekday);
    if (!dayMatches) {
      at.setUTCDate(at.getUTCDate() + 1);
      at.setUTCHours(0, 0);
      continue;
    }
    if (!cron.hour.has(at.getUTCHours())) {
      at.setUTCHours(at.getUTCHours() + 1, 0);
      continue;
    }
    if (cron.minute.has(at.getUTCMinutes())) return at;
    at.setUTCMinutes(at.getUTCMinutes() + 1);
  }
  throw new Error("This cron schedule never runs");
}
