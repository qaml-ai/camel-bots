// Reading the typed end time of `giveaway start`. A stand-in for core's typed-time parser (`lib/core/when.ts`,
// events.md §8.2), which is being added to core: it has that parser's shape (text, now and a zone in; a `When` or an
// error out), so switching is this one file. TO SWITCH, once lib/core/when.ts exists, make this file:
//   export { <core's parser> as readWhen } from "../core/when.ts";
// (or a one-line wrapper if its arguments come in another order). start.ts reads only `at`, refuses a `repeat`, and
// shows its own sentence for an error, so nothing else changes.
//
// Until then it reads lengths of time only ("30m", "2h", "3d", "1h 30m", "1 hour", "in 2 days"), through core's
// parseDuration; dates and times ("2026-12-01 18:00", in the server's zone) come with core's parser.
import { parseDuration, type When } from "../core/index.ts";

export function readWhen(text: string, now: number, zone: string): When | { error: string } {
  const ms = parseDuration(text.trim().replace(/^in\s+/i, ""));
  return ms !== null && ms > 0 ? { at: now + ms, zone } : { error: "not a length of time" };
}
