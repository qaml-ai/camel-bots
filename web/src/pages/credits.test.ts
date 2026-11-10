import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
// These isolated view tests use English; the provider and language handoff run in localization-mobile.spec.ts.
vi.mock("@/i18n", async (original) => {
  const actual = await original<typeof import("@/i18n")>();
  return {
    ...actual,
    useI18n: () => ({
      locale: "en", t: actual.formatMessage,
      number: (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat("en", options).format(value),
      date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en", options).format(new Date(value)),
    }),
    T: ({ source }: { source: string }) => source,
  };
});
import { CreditsView } from "./credits";
import type { CreditLedger, CreditsToday } from "@/api/types";

const ledger: CreditLedger = {
  balance: 1588, lots: [{ credits: 940, expiresAt: "2026-12-01T00:00:00.000Z", plan: true }, { credits: 648, expiresAt: null, plan: false }],
  expiring: { credits: 940, at: "2026-12-01T00:00:00.000Z" },
  pools: [{ id: "builder", kind: "builder", name: "camel-builder", deleted: false }, { id: "bot:b1", kind: "bot", name: "dice", deleted: false }, { id: "bot:gone", kind: "bot", name: "A deleted bot", deleted: true }],
  today: { day: "2026-11-03", resetsAt: "2026-11-04T00:00:00.000Z", pools: [
    { pool: "builder", freeCredits: 175, usedCredits: 78.75, leftCredits: 96.25, paidCredits: 0, decide: null },
    { pool: "bot:b1", freeCredits: 175, usedCredits: 175, leftCredits: 0, paidCredits: 42, decide: { freeCredits: 43.75, usedCredits: 6.5, leftCredits: 37.25 } },
    { pool: "bot:gone", freeCredits: 175, usedCredits: 0, leftCredits: 175, paidCredits: 0, decide: null },
  ] },
  spend: { range: "day", from: "2026-11-02T19:00:00.000Z", to: "2026-11-03T19:00:00.000Z", truncated: false, rows: [
    { at: "2026-11-02T22:00:00.000Z", pool: "bot:b1", resource: "images", credits: 5 },
    { at: "2026-11-03T17:00:00.000Z", pool: "bot:b1", resource: "voice", credits: 160 },
    { at: "2026-11-03T17:00:00.000Z", pool: "bot:b1", resource: "ai", credits: 57 },
    { at: "2026-11-03T18:00:00.000Z", pool: "builder", resource: "builder", credits: 78.75 },
  ] },
  days: [
    { day: "2026-11-03", pool: "bot:b1", freeCredits: 175, paidCredits: 42 }, { day: "2026-11-01", pool: "bot:b1", freeCredits: 175, paidCredits: 268 },
    { day: "2026-11-03", pool: "builder", freeCredits: 78.75, paidCredits: 0 }, { day: "2026-10-20", pool: "builder", freeCredits: 900, paidCredits: 0 },
  ],
  history: { rows: [
    { id: "w1", at: "2026-11-02T23:59:59.000Z", kind: "writeoff", credits: 3.2, label: null },
    { id: "7", at: "2026-10-30T15:12:00.000Z", kind: "plan", credits: 1250, label: "camelBot Plus: 1250 credits for the month from 2026-10-30" },
    { id: "6", at: "2026-10-30T14:12:00.000Z", kind: "expiry", credits: -212, label: "Plan credits expired" },
    { id: "5", at: "2026-10-25T15:12:00.000Z", kind: "spend", credits: -100, label: "No \"Made with camelAI\" on radio for 30 days" },
  ], next: 5 },
};
const NOW = Date.parse("2026-11-03T19:00:00Z");
const today = (patch: Partial<CreditsToday> = {}): CreditsToday => ({
  day: "2026-11-03", resetsAt: "2026-11-04T00:00:00.000Z", balance: 1588, pools: [], pace: 30, forecast: { fraction: 1, lastsUntilReset: true, runsOutAt: null }, low: false, ...patch,
});
const render = (value: CreditLedger, day: CreditsToday | null = null) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
  createElement(CreditsView, { ledger: value, today: day, older: [], onOlder: () => {}, now: NOW })))
  .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");

test("the balance by lot, each pool's free AI today (the one on credits open), the last 7 days and the history", () => {
  const html = render(ledger, today());
  for (const text of [
    "camel-builder and each bot get 175 credits of free AI a day. After that, they use your credits.",
    "1,588", "Shared by all your bots", "camelBot Plus", "940", "Used after free AI. Ends Dec 1.", "Bought and earned", "648", "Used last. Never expire.",
    "DM me when my credits run low", "A DM from camelBot when your credits won't last until free AI resets.",
    "Resets in 5h", "camel-builder", "96 of 175 left", "79 used", "0 of 175 left.", "42 from your credits.", "217 used",
    "Used today", "Voice calls", "AI replies", "217 in all. The first 175 were free. Then 42 came from your credits. At today's pace, your credits should last until the reset.",
    "Decisions (ctx.decide) get their own 44 credits of free AI a day. 37 left.",
    "Last 7 days", "From your credits", "660", "310 from your credits",
    "Nov 2", "AI past your credits, not charged", " · camelBot Plus: 1250 credits", "+1,250", "Expired", " · Plan credits expired", "−212", "Spent", "−100", "Show older",
  ]) expect(html).toContain(text);
  // Only today's spend; a deleted bot that used nothing today isn't listed; the old chart is gone.
  expect(html).not.toContain("Images");
  expect(html).not.toContain("A deleted bot");
  expect(html).not.toContain("What used them");
  // The open row is the one on credits; the others are closed.
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(1);
});

test("at today's pace the credits run out before the reset; out of them, the row says so", () => {
  expect(render(ledger, today({ balance: 120, forecast: { fraction: 0.38, lastsUntilReset: false, runsOutAt: "2026-11-03T21:18:00.000Z" }, low: true })))
    .toContain("At today's pace, your credits run out in about 2h.");
  const out = render({ ...ledger, balance: 0, lots: [] });
  expect(out).toContain("Out of credits.");
  expect(out).not.toContain("At today's pace");
});

test("the free-credit legend names only the credits ending on the earliest date", () => {
  const html = render({ ...ledger, balance: ledger.balance! + 150, lots: [...ledger.lots!,
    { credits: 100, expiresAt: "2026-12-10T00:00:00.000Z", plan: false },
    { credits: 40, expiresAt: "2026-12-01T00:00:00.000Z", plan: false },
    { credits: 10, expiresAt: "2026-12-01T00:00:00.000Z", plan: false },
  ] });
  for (const text of ["Free credits", "150", "50 end Dec 1.", "camelBot Plus", "Used after free AI. Ends Dec 1.", "Bought and earned", "Used last. Never expire."]) expect(html).toContain(text);
  expect(html).not.toContain("150 end Dec 1.");
});

test("a camelRun without lots, an unread balance or day, and nothing yet: each says so", () => {
  const html = render({ ...ledger, balance: null, lots: null, expiring: null, today: null, spend: null, days: [], history: { rows: [], next: null } });
  for (const text of ["Your balance couldn't be read just now.", "Today's free AI couldn't be read just now.", "Nothing yet. Purchases, your plan's months, rewards and what you spend credits on show here."]) expect(html).toContain(text);
  expect(html).not.toContain("Ends");
  expect(html).not.toContain("Last 7 days");
  expect(render({ ...ledger, balance: -40 })).toContain("You owe these from a refund. Your next purchase pays them first.");
});
