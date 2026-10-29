// Reading the typed end time of `giveaway start`. A stand-in for core's typed-time parser (`lib/core/when.ts`,
// events.md §8.2), which is being added to core: it has that parser's shape (text, now and a zone in; a `When` or an
// error out), so switching is this one file. TO SWITCH, once lib/core/when.ts exists, make this file:
//   export { <core's parser> as readWhen } from "../core/when.ts";
// (or a one-line wrapper if its arguments come in another order). start.ts reads only `at`, refuses a `repeat`, and
// shows its own sentence for an error, so nothing else changes.
//
// Until then it reads lengths of time ("30m", "2h", "3d", "1h 30m", "1 hour", "in 2 days", through core's
// parseDuration) and a date and time in the server's zone ("2026-12-01 18:00").
import { parseDuration, zonedTime, type When } from "../core/index.ts";

export function readWhen(text: string, now: number, zone: string): When | { error: string } {
  const typed = text.trim().toLowerCase().replace(/^in\s+/, "");
  const date = /^(\d{4})-(\d{1,2})-(\d{1,2})[ t](\d{1,2}):(\d{2})$/.exec(typed);
  if (date) {
    const [year, month, day, hour, minute] = date.slice(1).map(Number) as [number, number, number, number, number];
    const real = new Date(Date.UTC(year, month - 1, day));
    if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day || hour > 23 || minute > 59) return { error: "no such date" };
    return { at: zonedTime({ year, month, day, hour, minute }, zone), zone };
  }
  const ms = parseDuration(typed);
  return ms !== null && ms > 0 ? { at: now + ms, zone } : { error: "not a time" };
}
