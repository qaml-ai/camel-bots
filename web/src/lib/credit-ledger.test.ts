import { expect, test } from "vitest";
import { credits, historyName, resetsIn, signedCredits, timeLeft } from "./credit-ledger";

test("credits read as people read them: whole past 100, a decimal under, signed in the history", () => {
  expect([credits(1240.4), credits(12.46), credits(0.04), credits(-0.01)]).toEqual(["1,240", "12.5", "0", "0"]);
  expect([signedCredits(500), signedCredits(-100), signedCredits(0)]).toEqual(["+500", "−100", "0"]);
});

test("time left: minutes under an hour (rounded up, at least 1), else hours (rounded); no clock times", () => {
  const now = Date.parse("2026-11-03T19:00:00Z");
  expect(resetsIn("2026-11-04T00:00:00.000Z", now)).toBe("5h");
  expect(resetsIn("2026-11-04T00:00:00.000Z", Date.parse("2026-11-03T23:18:20Z"))).toBe("42m");
  expect([timeLeft(59 * 60_000), timeLeft(59 * 60_000 + 1), timeLeft(60 * 60_000), timeLeft(89 * 60_000), timeLeft(90 * 60_000), timeLeft(0), timeLeft(-5_000)]).toEqual(["59m", "1h", "1h", "1h", "2h", "1m", "1m"]);
  expect(timeLeft(23.4 * 3_600_000)).toBe("23h");
  expect(resetsIn("2026-12-01T00:00:00.000Z", Date.parse("2026-11-13T00:00:00Z"))).toBe("18d");
  expect(timeLeft(24 * 3_600_000)).toBe("1d");
});

test("numbers and dates take the chosen locale; names stay as they are", async () => {
  const { credits: amount, shortDate, resourceName } = await import("./credit-ledger");
  expect([amount(1240, "de"), amount(12.5, "de"), amount(1240, "hi")]).toEqual(["1.240", "12,5", "1,240"]);
  expect(shortDate("2026-12-01T00:00:00.000Z", "ja")).toBe("12月1日");
  expect([resourceName("ai"), resourceName("builder")]).toEqual(["AI replies", "camel-builder"]);
});

test("a plan's month in the history is named by its plan: Pro's as camelBot Pro, Plus's and older ones as camelBot Plus", () => {
  expect(historyName("plan", "camelBot Pro: 2200 credits for the month")).toBe("camelBot Pro");
  expect(historyName("plan", "camelBot Pro: 1200 upgrade credits for the month from 2026-11-29")).toBe("camelBot Pro");
  expect(historyName("plan", "camelBot Plus: 1000 credits for the month")).toBe("camelBot Plus");
  expect(historyName("plan", null)).toBe("camelBot Plus");
});
