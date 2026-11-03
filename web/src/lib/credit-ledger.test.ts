import { expect, test } from "vitest";
import type { CreditLedger } from "@/api/types";
import { credits, expiringLine, lotLine, resetsIn, signedCredits, spendColumns, spendTotals } from "./credit-ledger";

const spend: NonNullable<CreditLedger["spend"]> = {
  range: "day", from: "2026-11-03T00:00:00.000Z", to: "2026-11-03T03:00:00.000Z", truncated: false,
  rows: [
    { at: "2026-11-03T00:00:00.000Z", pool: "bot:b1", resource: "voice", credits: 10 },
    { at: "2026-11-03T00:00:00.000Z", pool: "bot:b1", resource: "agent", credits: 2.5 },
    { at: "2026-11-03T02:00:00.000Z", pool: "builder", resource: "builder", credits: 8.75 },
    { at: "2026-11-03T02:00:00.000Z", pool: "bot:b1", resource: "voice", credits: 1 },
  ],
};

test("credits read as people read them: whole past 100, a decimal under, signed in the history", () => {
  expect([credits(1240.4), credits(12.46), credits(0.04), credits(-0.01)]).toEqual(["1,240", "12.5", "0", "0"]);
  expect([signedCredits(500), signedCredits(-100), signedCredits(0)]).toEqual(["+500", "−100", "0"]);
});

test("the free day comes back at midnight UTC, said in hours or minutes", () => {
  const now = Date.parse("2026-11-03T19:00:00Z");
  expect(resetsIn("2026-11-04T00:00:00.000Z", now)).toBe("in 5 hours");
  expect(resetsIn("2026-11-04T00:00:00.000Z", Date.parse("2026-11-03T23:20:00Z"))).toBe("in 40 minutes");
});

test("lots and their expiry: the plan's say when, the rest never expire", () => {
  expect(expiringLine({ expiring: { credits: 940, at: "2026-12-01T00:00:00.000Z" } })).toBe("940 plan credits expire on Dec 1");
  expect(expiringLine({ expiring: null })).toBeNull();
  expect(lotLine({ credits: 940, expiresAt: "2026-12-01T00:00:00.000Z", plan: true })).toEqual({ name: "camelBot Plus", credits: "940", when: "expire Dec 1" });
  expect(lotLine({ credits: 648, expiresAt: null, plan: false })).toEqual({ name: "Bought and earned", credits: "648", when: "never expire" });
});

test("spend: a column per hour of the window (empty ones too), its resources in their fixed order; totals per bot", () => {
  const columns = spendColumns(spend, null);
  expect(columns.map(column => [column.at.slice(11, 16), column.total, column.parts.map(part => part.resource)])).toEqual([
    ["00:00", 12.5, ["agent", "voice"]], ["01:00", 0, []], ["02:00", 9.75, ["voice", "builder"]],
  ]);
  expect(spendColumns(spend, "builder").map(column => column.total)).toEqual([0, 0, 8.75]);
  expect(spendTotals(spend)).toEqual([
    { pool: "bot:b1", total: 13.5, parts: [{ resource: "agent", credits: 2.5 }, { resource: "voice", credits: 11 }] },
    { pool: "builder", total: 8.75, parts: [{ resource: "builder", credits: 8.75 }] },
  ]);
});

test("numbers and dates take the chosen locale; names stay as they are", async () => {
  const { credits: amount, shortDate, lotLine, columnLabel, resourceName } = await import("./credit-ledger");
  expect([amount(1240, "de"), amount(12.5, "de"), amount(1240, "hi")]).toEqual(["1.240", "12,5", "1,240"]);
  expect(shortDate("2026-12-01T00:00:00.000Z", "ja")).toBe("12月1日");
  expect(columnLabel("2026-11-03T14:00:00.000Z", "day", "fr")).toBe("14:00");
  expect(lotLine({ credits: 940, expiresAt: "2026-12-01T00:00:00.000Z", plan: true }, "ja").name).toBe("camelBot Plus");
  expect([resourceName("ai"), resourceName("builder")]).toEqual(["ctx.ai", "camel-builder"]);
});
