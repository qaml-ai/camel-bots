import { expect, it } from "vitest";
import { repeatWords, timerLabel, timerRows } from "./timer-words";

const now = new Date(2026, 10, 3, 12, 0).getTime();
const at = (hours: number, minutes = 0, days = 0) => new Date(2026, 10, 3 + days, hours, minutes).getTime();

it("names a timer as a person would say it", () => {
  expect(timerLabel("daily-roll")).toBe("Daily roll");
  expect(timerLabel("weekly_leaderboard")).toBe("Weekly leaderboard");
  expect(timerLabel("remind")).toBe("Remind");
  expect(timerLabel("--")).toBe("--");
});

it("says how often a schedule repeats, its time and weekday in the person's own time", () => {
  expect(repeatWords("0 9 * * *", at(9, 0, 1), "en", now)).toBe("Every day at 9:00 AM");
  expect(repeatWords("30 18 * * 1", at(18, 30, 6), "en", now)).toBe("Every Monday at 6:30 PM");
  expect(repeatWords("*/5 * * * *", at(12, 5), "en", now)).toBe("Every 5 minutes");
  expect(repeatWords("* * * * *", at(12, 1), "en", now)).toBe("Every minute");
  expect(repeatWords("15 * * * *", at(12, 15), "en", now)).toBe("Every hour, next in 15 min");
  expect(repeatWords("0 9 1 * *", at(9, 0, 28), "en", now)).toBe("Every month");
  expect(repeatWords("0 9 * * 1-5", at(9, 0, 1), "en", now)).toBe("On a schedule, next in 21 hours");
  // In ms.
  expect(repeatWords(60_000, undefined, "en", now)).toBe("Every minute");
  expect(repeatWords(10 * 60_000, undefined, "en", now)).toBe("Every 10 minutes");
  expect(repeatWords(3_600_000, undefined, "en", now)).toBe("Every hour");
  expect(repeatWords(6 * 3_600_000, undefined, "en", now)).toBe("Every 6 hours");
  expect(repeatWords(86_400_000, undefined, "en", now)).toBe("Every day");
  expect(repeatWords(7 * 86_400_000, undefined, "en", now)).toBe("Every 7 days");
  // A manifest's, not set yet: how often only.
  expect(repeatWords("0 9 * * *", undefined, "en", now)).toBe("Every day");
  expect(repeatWords("0 9 * * 3", undefined, "en", now)).toBe("Every week");
});

it("lists what the bot set, then its manifest's it hasn't", () => {
  const rows = timerRows(
    [
      { name: "daily-roll", kind: "every", every: "0 9 * * *", nextAt: at(9, 0, 1), code: "saved", actor: "person" },
      { name: "remind", kind: "at", nextAt: at(12, 4), code: "saved", actor: "person", auto: true },
      { name: "raffle-end", kind: "at", nextAt: at(12, 0, 3), code: "saved", actor: "person" },
    ],
    [{ name: "daily-roll", every: "0 9 * * *" }, { name: "cleanup", every: 3_600_000 }],
    "en",
    now,
  );
  expect(rows.map((row) => [row.label, row.when])).toEqual([
    ["Daily roll", "Every day at 9:00 AM"],
    ["Remind", "Runs by itself in 4 min"],
    ["Raffle end", "Once, in 3 days"],
    ["Cleanup", "Every hour"],
  ]);
});
