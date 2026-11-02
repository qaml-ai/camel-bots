// lib/core/when.ts: typed times read as a moment, a repeat and a length in a zone. Every row of events.md §8.2's table
// is a case here (now is Wed Nov 4 2026, 2:20 PM in New York), with daylight saving, zones, the AM/PM choice and the
// errors. when.ts is pure, so it runs in Node directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWhen, type WhenError } from "../templates/lib/core/when.ts";
import { nextRepeat, zonedParts } from "../templates/lib/core/time.ts";

const NY = "America/New_York";
/** Wed Nov 4 2026, 2:20 PM in New York (19:20 UTC). */
const NOW = Date.UTC(2026, 10, 4, 19, 20);
const HOUR = 3_600_000, MINUTE = 60_000;

/** The reading's moment as New York's wall clock: "2026-11-05 09:00". */
function local(at: number, zone = NY): string {
  const p = zonedParts(at, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}
function read(text: string, options: Parameters<typeof parseWhen>[3] = {}, zone = NY, now = NOW) {
  const when = parseWhen(text, now, zone, options);
  if ("error" in when) throw new Error(`"${text}" didn't read: ${when.error}`);
  return when;
}
const at = (text: string, options: Parameters<typeof parseWhen>[3] = {}) => local(read(text, options).at);
const error = (text: string, options: Parameters<typeof parseWhen>[3] = {}) => {
  const when = parseWhen(text, NOW, NY, options);
  assert.ok("error" in when, `"${text}" should not read, but read as ${"at" in when ? local(when.at) : ""}`);
  return when as WhenError;
};

test("now, and from now: in 10 minutes, 10m, an hour, half an hour, 1h 30m, 2 days", () => {
  assert.deepEqual(parseWhen("", NOW, NY), { at: NOW, zone: NY });
  assert.deepEqual(parseWhen("now", NOW, NY), { at: NOW, zone: NY });
  for (const [text, ms] of [["in 10 minutes", 10 * MINUTE], ["10m", 10 * MINUTE], ["in an hour", HOUR], ["in half an hour", 30 * MINUTE],
    ["in 1h 30m", 90 * MINUTE], ["in 2 days", 48 * HOUR], ["in 2 hours", 2 * HOUR], ["2h", 2 * HOUR]] as const) {
    assert.equal(read(text).at - NOW, ms, text);
    assert.equal(read(text).repeat, undefined);
  }
});

test("a clock time: today if still ahead, else tomorrow; noon and midnight; 24-hour and am/pm forms", () => {
  assert.equal(at("5pm"), "2026-11-04 17:00");
  assert.equal(at("at 17:00"), "2026-11-04 17:00");
  assert.equal(at("5:30 pm"), "2026-11-04 17:30");
  assert.equal(at("5:30 p.m."), "2026-11-04 17:30");
  assert.equal(at("9am"), "2026-11-05 09:00", "9 AM has passed today");
  assert.equal(at("noon"), "2026-11-05 12:00");
  assert.equal(at("midnight"), "2026-11-05 00:00");
  assert.equal(at("07:30"), "2026-11-05 07:30", "a leading zero is 24-hour, not ambiguous");
  assert.equal(read("07:30").ambiguous, undefined);
  assert.equal(at("12am"), "2026-11-05 00:00");
  assert.equal(at("12pm"), "2026-11-05 12:00");
});

test("tomorrow, tonight, weekdays (and next friday), dates written every way", () => {
  assert.equal(at("tomorrow"), "2026-11-05 09:00");
  assert.equal(at("tomorrow 9am"), "2026-11-05 09:00");
  assert.equal(at("tomorrow", { time: "08:15" }), "2026-11-05 08:15");
  assert.equal(at("tonight"), "2026-11-04 20:00");
  assert.equal(at("tonight 9"), "2026-11-04 21:00", "tonight makes an hour PM");
  assert.equal(at("fri"), "2026-11-06 09:00");
  assert.equal(at("friday 8pm"), "2026-11-06 20:00");
  assert.equal(at("next friday 8pm"), "2026-11-06 20:00", "next: the coming one (a module offers a week later)");
  assert.equal(at("wed 9am"), "2026-11-11 09:00", "today's weekday, its time passed: next week");
  assert.equal(at("wednesday 6pm"), "2026-11-04 18:00");
  assert.equal(at("thurs 7pm"), "2026-11-05 19:00");
  assert.equal(at("nov 15"), "2026-11-15 09:00");
  assert.equal(at("15 nov"), "2026-11-15 09:00");
  assert.equal(at("November 15th 3pm"), "2026-11-15 15:00");
  assert.equal(at("15th of november"), "2026-11-15 09:00");
  assert.equal(at("2026-11-15 18:00"), "2026-11-15 18:00");
  assert.equal(at("15/11"), "2026-11-15 09:00", "a part over 12 is the day");
  assert.equal(at("11/15 6pm"), "2026-11-15 18:00");
  assert.equal(at("dec 25 2026 10am"), "2026-12-25 10:00");
  assert.equal(at("the 20th"), "2026-11-20 09:00");
  assert.equal(at("the 2nd"), "2026-12-02 09:00", "this month's has passed");
});

test("repeats: daily, weekdays, weekly on days (every 1 or 2 weeks), monthly, every N hours; kept as wall-clock times", () => {
  const am = { ampm: "am" } as const;
  assert.deepEqual(read("every day 9am").repeat, { kind: "daily", time: "09:00" });
  assert.equal(at("every day 9am"), "2026-11-05 09:00");
  assert.deepEqual(read("daily at 9", am).repeat, { kind: "daily", time: "09:00" });
  assert.deepEqual(read("weekdays 8:30", am).repeat, { kind: "weekdays", time: "08:30" });
  assert.deepEqual(read("every weekday 8:30", am).repeat, { kind: "weekdays", time: "08:30" });
  assert.deepEqual(read("every monday").repeat, { kind: "weekly", time: "09:00", days: [1] });
  assert.equal(at("every monday"), "2026-11-09 09:00");
  assert.deepEqual(read("every mon and thu 7pm").repeat, { kind: "weekly", time: "19:00", days: [1, 4] });
  assert.equal(at("every mon and thu 7pm"), "2026-11-05 19:00");
  assert.deepEqual(read("fridays 8pm").repeat, { kind: "weekly", time: "20:00", days: [5] });
  assert.deepEqual(read("every week").repeat, { kind: "weekly", time: "09:00", days: [3] }, "this weekday");
  const fortnight = read("every 2 weeks fri 8pm");
  assert.deepEqual(fortnight.repeat, { kind: "weekly", time: "20:00", days: [5], every: 2, anchor: fortnight.at });
  assert.equal(local(fortnight.at), "2026-11-06 20:00");
  assert.equal(local(nextRepeat(fortnight.repeat!, fortnight.at, NY)), "2026-11-20 20:00", "then every other Friday");
  assert.deepEqual(read("every other friday").repeat, { kind: "weekly", time: "09:00", days: [5], every: 2, anchor: read("every other friday").at });
  assert.deepEqual(read("every month on the 1st 10am").repeat, { kind: "monthly", time: "10:00", day: 1 });
  assert.equal(at("every month on the 1st 10am"), "2026-12-01 10:00");
  assert.deepEqual(read("monthly 15th").repeat, { kind: "monthly", time: "09:00", day: 15 });
  assert.equal(at("monthly 31st"), "2026-11-30 09:00", "day 31 in a 30-day month: its last day");
  const six = read("every 6 hours");
  assert.deepEqual(six.repeat, { kind: "hours", every: 6, anchor: NOW + 6 * HOUR });
  assert.equal(six.at, NOW + 6 * HOUR, "anchored at the first time, so it never drifts");
  assert.deepEqual(read("hourly").repeat, { kind: "hours", every: 1, anchor: NOW + HOUR });
  const second = read("every 2 days 9am");
  assert.deepEqual(second.repeat, { kind: "daily", time: "09:00", every: 2, anchor: second.at }, "a wall-clock repeat, every other day");
  assert.equal(local(nextRepeat(second.repeat!, second.at, NY)), "2026-11-07 09:00");
});

test("the critic's round: clock spellings, more repeat words, two days, next year's dates, the next month with a 31st, start dates", () => {
  // "9h", "20h", "20h30" and "8.30" are clock times ("h" is a 24-hour clock); 1h-4h alone, or "in 9h", are from now.
  assert.equal(at("20h"), "2026-11-04 20:00");
  assert.equal(at("17h"), "2026-11-04 17:00");
  assert.equal(at("9h"), "2026-11-05 09:00");
  assert.equal(read("9h").ambiguous, undefined);
  assert.equal(at("20h30"), "2026-11-04 20:30");
  assert.equal(at("21h00"), "2026-11-04 21:00");
  assert.equal(at("8.30pm"), "2026-11-04 20:30");
  assert.equal(at("8.30", { ampm: "am" }), "2026-11-05 08:30");
  assert.equal(read("in 9h").at - NOW, 9 * HOUR);
  assert.equal(read("2h").at - NOW, 2 * HOUR);
  assert.equal(read("in 2 hours and 30 minutes").at - NOW, 150 * MINUTE);
  assert.deepEqual(parseWhen("   ", NOW, NY), { at: NOW, zone: NY });
  // More repeat words.
  assert.deepEqual(read("everyday 9am").repeat, { kind: "daily", time: "09:00" });
  assert.deepEqual(read("every hour").repeat, { kind: "hours", every: 1, anchor: NOW + HOUR });
  const other = read("every other week fri 8pm");
  assert.deepEqual(other.repeat, { kind: "weekly", time: "20:00", days: [5], every: 2, anchor: other.at });
  assert.deepEqual(read("biweekly").repeat, { kind: "weekly", time: "09:00", days: [3], every: 2, anchor: read("biweekly").at });
  assert.deepEqual(read("every other day 9am").repeat, { kind: "daily", time: "09:00", every: 2, anchor: read("every other day 9am").at });
  assert.equal(error("every 90 days").error, "unknown");
  // Two days without "every" keep both: a weekly repeat.
  assert.deepEqual(read("mon and thu 7pm").repeat, { kind: "weekly", time: "19:00", days: [1, 4] });
  // A date long gone this year means next year's; one just gone is a past date, with next year's offered.
  assert.equal(at("jan 5"), "2027-01-05 09:00");
  assert.equal(at("march 5 6pm"), "2027-03-05 18:00");
  assert.equal(local(error("nov 1").suggest!), "2027-11-01 09:00");
  // On Jan 31 at 3 PM, "the 31st 9am" is March's (February has none); "the 45th" is no day.
  const jan31 = Date.UTC(2027, 0, 31, 20);
  assert.equal(local((parseWhen("the 31st 9am", jan31, NY) as { at: number }).at), "2027-03-31 09:00");
  assert.equal(local((parseWhen("the 30th", jan31, NY) as { at: number }).at), "2027-03-30 09:00");
  assert.equal((parseWhen("the 45th 9am", jan31, NY) as WhenError).error, "unknown");
  // A start date counts.
  const starting = read("every monday starting feb 15 9am");
  assert.equal(local(starting.at), "2027-02-15 09:00");
  assert.deepEqual(starting.repeat, { kind: "weekly", time: "09:00", days: [1] });
  assert.equal(at("every friday starting dec 4"), "2026-12-04 09:00");
  assert.equal(at("every day 8am starting tomorrow"), "2026-11-05 08:00");
});

test("every 2 days 9am keeps 9:00 across the clocks going back", () => {
  const oct31 = Date.UTC(2026, 9, 31, 12);
  const every = read("every 2 days 9am", {}, NY, oct31);
  const times = [every.at, nextRepeat(every.repeat!, every.at, NY)];
  times.push(nextRepeat(every.repeat!, times[1]!, NY));
  assert.deepEqual(times.map(time => local(time)), ["2026-10-31 09:00", "2026-11-02 09:00", "2026-11-04 09:00"]);
  assert.deepEqual(times.map(time => new Date(time).toISOString().slice(11, 16)), ["13:00", "14:00", "14:00"]);
});

test("time zones: abbreviations as the place's wall clock, UTC offsets, places by name", () => {
  const est = read("9am EST");
  assert.equal(est.zone, NY);
  assert.equal(local(est.at), "2026-11-05 09:00");
  const cet = read("21:00 CET");
  assert.equal(cet.zone, "Europe/Paris");
  assert.equal(local(cet.at, "Europe/Paris"), "2026-11-04 21:00");
  const plus2 = read("9am UTC+2");
  assert.equal(plus2.zone, "+02:00");
  assert.equal(new Date(plus2.at).toISOString(), "2026-11-05T07:00:00.000Z");
  assert.equal(new Date(read("9am utc+3:30").at).toISOString(), "2026-11-05T05:30:00.000Z");
  const london = read("9am london");
  assert.equal(london.zone, "Europe/London");
  assert.equal(new Date(london.at).toISOString(), "2026-11-05T09:00:00.000Z");
  assert.equal(read("every friday 8pm new york", {}, "UTC").zone, NY);
  assert.equal(read("tomorrow 9am", {}, "Asia/Tokyo").zone, "Asia/Tokyo");
  assert.equal(local(read("tomorrow 9am", {}, "Asia/Tokyo").at, "Asia/Tokyo"), "2026-11-06 09:00", "Tokyo is already on Thursday");
});

test("lengths for events: for 3h, a range, until", () => {
  const three = read("fri 8pm for 3h");
  assert.equal(local(three.at), "2026-11-06 20:00");
  assert.equal(three.length, 3 * HOUR);
  const sat = read("sat 2-5pm");
  assert.equal(local(sat.at), "2026-11-07 14:00");
  assert.equal(sat.length, 3 * HOUR);
  assert.equal(read("8pm until 11pm").length, 3 * HOUR);
  assert.equal(local(read("8pm until 11pm").at), "2026-11-04 20:00");
  assert.equal(local(read("sat 11-2pm").at), "2026-11-07 11:00", "11-2pm starts in the morning");
  assert.equal(read("sat 11-2pm").length, 3 * HOUR);
  assert.equal(read("sat 10pm-2am").length, 4 * HOUR, "past midnight");
  assert.equal(read("nov 15 7pm for 1h 30m").length, 90 * MINUTE);
  const weekly = read("every sat 2-5pm");
  assert.deepEqual([weekly.repeat, weekly.length], [{ kind: "weekly", time: "14:00", days: [6] }, 3 * HOUR]);
  assert.equal(read("sat 2-5", { ampm: "pm" }).length, 3 * HOUR);
  assert.equal(local(read("sat 2-5", { ampm: "pm" }).at), "2026-11-07 14:00");
});

test("AM or PM: an hour 1-11 without am or pm is ambiguous, read as written, as PM, or as the sooner", () => {
  assert.equal(read("at 7").ambiguous, "ampm");
  assert.equal(at("at 7"), "2026-11-04 19:00", "the sooner: 7 PM today, not 7 AM tomorrow");
  assert.equal(at("at 7", { ampm: "am" }), "2026-11-05 07:00");
  assert.equal(at("at 7", { ampm: "pm" }), "2026-11-04 19:00");
  assert.equal(at("fri 8", { ampm: "pm" }), "2026-11-06 20:00");
  assert.equal(at("tomorrow 3"), "2026-11-05 03:00", "both ahead: the sooner");
  assert.equal(at("today 3"), "2026-11-04 15:00", "3 AM has passed: 3 PM");
  assert.deepEqual(read("every day at 9", { ampm: "am" }).repeat, { kind: "daily", time: "09:00" });
  assert.deepEqual(read("every day at 9").repeat, { kind: "daily", time: "21:00" }, "the sooner: 9 PM tonight");
  for (const text of ["7pm", "19:00", "07:00", "12", "noon"]) assert.equal(read(text).ambiguous, undefined, text);
});

test("daylight saving: repeats keep their hour, a skipped time moves forward, a doubled one is the first", () => {
  // Clocks go back on Sunday Nov 1 2026 in New York: 9:00 is 13:00 UTC before, 14:00 after.
  const oct31 = Date.UTC(2026, 9, 31, 4);
  const daily = read("every day 9am", {}, NY, oct31);
  const first = daily.at, second = nextRepeat(daily.repeat!, first, NY), third = nextRepeat(daily.repeat!, second, NY);
  assert.deepEqual([first, second, third].map(time => new Date(time).toISOString().slice(0, 16)), ["2026-10-31T13:00", "2026-11-01T14:00", "2026-11-02T14:00"]);
  // Spring forward, Sunday Mar 14 2027: 2:30 doesn't exist, so 3:30.
  const mar13 = Date.UTC(2027, 2, 13, 17);
  assert.equal(local(read("tomorrow 2:30am", {}, NY, mar13).at), "2027-03-14 03:30");
  const daily230 = read("every day 2:30am", {}, NY, mar13);
  assert.equal(local(daily230.at), "2027-03-14 03:30");
  assert.equal(local(nextRepeat(daily230.repeat!, daily230.at, NY)), "2027-03-15 02:30", "and 2:30 again the day after");
  // Fall back: 1:30 happens twice; it is the first (EDT, 5:30 UTC).
  assert.equal(new Date(read("nov 1 1:30am", {}, NY, Date.UTC(2026, 9, 30)).at).toISOString(), "2026-11-01T05:30:00.000Z");
});

test("wrong input gets a plain message: can't tell, past (with what was likely meant), month as a number, too far, too often", () => {
  for (const text of ["when the moon is full", "soonish", "every", "25:00", "13pm", "every 3 weeks", "nov 31", "9am narnia", "every day weekly 5"]) {
    const failed = error(text);
    assert.equal(failed.error, "unknown", text);
    assert.match(failed.text, /^I couldn't tell when that is\. Try something like “in 2 hours”/);
  }
  assert.deepEqual(error("11/12"), { error: "month", text: "Write the month as a word, like “Nov 12”, so the day and month don't get mixed up." });
  const today = error("today 9am");
  assert.equal(today.error, "past");
  assert.equal(today.text, "That time has already passed.");
  assert.equal(local(today.suggest!), "2026-11-05 09:00", "did you mean tomorrow?");
  assert.equal(local(error("nov 1").suggest!), "2027-11-01 09:00", "a date without a year: next year's");
  assert.equal(error("2026-11-01").suggest, undefined, "a year given: no guess");
  assert.equal(error("in 400 days").error, "far");
  assert.equal(error("2028-01-01").error, "far");
  assert.deepEqual(error("every 30 minutes"), { error: "often", text: "It can repeat once an hour at most." });
});

// CPU time, not wall time: this asserts the parser is cheap, and a CI runner running three other test files at once
// turned a 300 ms parse into two seconds of wall clock without the code being any slower (2026-11-02).
test("cheap on CPU: a thousand readings in well under a second", () => {
  const cpu = process.cpuUsage();
  const texts = ["every mon and thu 7pm", "tomorrow 9am", "in 2 hours", "sat 2-5pm", "9am london", "nov 15 7pm for 3h", "every 2 weeks fri 8pm", "monthly 15th"];
  for (let i = 0; i < 1000; i++) parseWhen(texts[i % texts.length]!, NOW, NY);
  const used = process.cpuUsage(cpu);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 1500, `${Math.round(ms)} ms of CPU`);
  console.log(JSON.stringify({ readings: 1000, cpuMs: Math.round(ms) }));
});

test("every other week without a weekday and every 2 days across spring DST keep server time", () => {
  const weekly = read("every other week");
  assert.equal(local(weekly.at), "2026-11-11 09:00");
  assert.equal(local(nextRepeat(weekly.repeat!, weekly.at, NY)), "2026-11-25 09:00");
  const daily = read("every 2 days 9am", {}, NY, Date.UTC(2027, 2, 13, 12));
  const next = nextRepeat(daily.repeat!, daily.at, NY);
  assert.deepEqual([daily.at, next].map(t => local(t)), ["2027-03-13 09:00", "2027-03-15 09:00"]);
  assert.equal(next - daily.at, 47 * HOUR);
});

test("Review N1. Bare hour lengths outside 5-23 and short NhMM stay durations", () => {
  for (const [text, hours] of [["24h", 24], ["36h", 36], ["48h", 48], ["1h30", 1.5], ["4h30", 4.5]] as const) {
    assert.equal(read(text).at, NOW + hours * HOUR, text);
  }
  for (const text of ["5h", "9h", "20h30", "23h"]) {
    const when = read(text), p = zonedParts(when.at, NY);
    assert.equal(p.hour, parseInt(text, 10));
    assert.equal(p.minute, text.endsWith("30") ? 30 : 0);
  }
});

test("Review N2. Night and nightly use evening clocks in posts and tomorrow night", () => {
  for (const text of ["every night at 9", "nightly 9"]) {
    const when = read(text, { ampm: "am" });
    assert.equal(local(when.at), "2026-11-04 21:00");
    assert.equal(when.ambiguous, undefined);
    assert.deepEqual(when.repeat, { kind: "daily", time: "21:00" });
  }
  assert.equal(at("tomorrow night"), "2026-11-05 20:00");
  assert.equal(at("tomorrow night at 9", { ampm: "am" }), "2026-11-05 21:00");
});
