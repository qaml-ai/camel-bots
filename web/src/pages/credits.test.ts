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
import type { CreditLedger } from "@/api/types";

const ledger: CreditLedger = {
  balance: 1588, lots: [{ credits: 940, expiresAt: "2026-12-01T00:00:00.000Z", plan: true }, { credits: 648, expiresAt: null, plan: false }],
  expiring: { credits: 940, at: "2026-12-01T00:00:00.000Z" },
  pools: [{ id: "builder", kind: "builder", name: "camel-builder", deleted: false }, { id: "bot:b1", kind: "bot", name: "dice", deleted: false }, { id: "bot:gone", kind: "bot", name: "A deleted bot", deleted: true }],
  today: { day: "2026-11-03", resetsAt: "2026-11-04T00:00:00.000Z", pools: [
    { pool: "builder", freeCredits: 175, usedCredits: 78.75, leftCredits: 96.25, paidCredits: 0, decide: null },
    { pool: "bot:b1", freeCredits: 175, usedCredits: 175, leftCredits: 0, paidCredits: 42, decide: { freeCredits: 43.75, usedCredits: 6.5, leftCredits: 37.25 } },
  ] },
  spend: { range: "day", from: "2026-11-03T17:00:00.000Z", to: "2026-11-03T19:00:00.000Z", truncated: true, rows: [
    { at: "2026-11-03T17:00:00.000Z", pool: "bot:b1", resource: "voice", credits: 18 },
    { at: "2026-11-03T18:00:00.000Z", pool: "builder", resource: "builder", credits: 6 },
  ] },
  days: [],
  history: { rows: [
    { id: "w1", at: "2026-11-02T23:59:59.000Z", kind: "writeoff", credits: 3.2, label: null },
    { id: "7", at: "2026-10-30T15:12:00.000Z", kind: "plan", credits: 1250, label: "camelBot Plus: 1250 credits for the month from 2026-10-30" },
    { id: "6", at: "2026-10-30T14:12:00.000Z", kind: "expiry", credits: -212, label: "Plan credits expired" },
    { id: "5", at: "2026-10-25T15:12:00.000Z", kind: "spend", credits: -100, label: "No \"Made with camelAI\" on radio for 30 days" },
  ], next: 5 },
};
const render = (value: CreditLedger) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
  createElement(CreditsView, { ledger: value, range: "day", onRange: () => {}, older: [], onOlder: () => {}, now: Date.parse("2026-11-03T19:00:00Z") })))
  .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"");

test("the balance and its lots, what expires first, each free pool with its reset, spend by bot and resource, and the history", () => {
  const html = render(ledger);
  for (const text of [
    "1,588", "940 plan credits expire on Dec 1", "camelBot Plus", "expire Dec 1", "Bought and earned", "never expire",
    "Your free AI is always used first. After that, camelBot Plus credits go before bought and earned ones, because they end with the month.",
    "camel-builder and each bot get their own free AI every day. It is always used before your credits, Plus included.",
    "Back in 5 hours", "camel-builder", "96.3 of 175 left", "All 175 used · 42 from your credits", "Decisions (ctx.decide) have their own 43.8: 37.3 left",
    "Last 24 hours", "Voice 18", "camel-builder 6", "aren't counted here",
    " · camelBot Plus: 1250 credits", "+1,250", "Expired<", " · Plan credits expired", "−212", "Spent<", " · No \"Made with camelAI\" on radio", "−100", "AI past your credits, not charged", "Show older",
  ]) expect(html).toContain(text);
});

test("a camelRun without lots, an unread balance or day, and nothing spent: each says so", () => {
  const html = render({ ...ledger, balance: null, lots: null, expiring: null, today: null, spend: { ...ledger.spend!, truncated: false, rows: [] }, history: { rows: [], next: null } });
  for (const text of ["Your balance couldn't be read just now.", "Today's free AI couldn't be read just now.", "Nothing used AI in this window.", "Nothing yet"]) expect(html).toContain(text);
  expect(html).not.toContain("expire");
  expect(render({ ...ledger, balance: -40 })).toContain("You owe these from a refund");
});
