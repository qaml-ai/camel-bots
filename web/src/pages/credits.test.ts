// @vitest-environment jsdom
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
vi.mock("@/lib/billing", async (original) => ({
  ...await original<typeof import("@/lib/billing")>(),
  useBillingConfig: () => ({ enabled: false, hasPortal: false }),
  openBillingPortal: vi.fn(),
}));
import { openBillingPortal } from "@/lib/billing";
import { renderWithClient } from "@/test/render";
import { CreditsView, PoolDetail } from "./credits";
import { usageOf } from "@/lib/usage";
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
  day: "2026-11-03", resetsAt: "2026-11-04T00:00:00.000Z", balance: 1588, pools: [], botsPool: { freeCredits: 175, usedCredits: 175, leftCredits: 0, heldCredits: 0 }, bots: [{ bot: "b1", freeCredits: 175, paidCredits: 42, usesAi: true }], botsForecast: { poolRunsOutAt: new Date(NOW).toISOString(), repliesStopAt: null, lastsUntilReset: true }, pace: 30, forecast: { fraction: 1, lastsUntilReset: true, runsOutAt: null }, low: false, ...patch,
});
const render = (value: CreditLedger, day: CreditsToday | null = null) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
  createElement(CreditsView, { ledger: value, today: day, older: [], onOlder: () => {}, now: NOW })))
  .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");

test("the balance by lot, each pool's free AI today (the one on credits open), the last 7 days and the history", () => {
  const html = render(ledger, today());
  for (const text of [
    "The standard free AI is 60 credits a day for camel-builder and 45 shared by all your bots. After that, they use your credits.",
    "1,588", "Shared by all your bots", "camelBot Plus", "940", "Used after free AI. Ends Dec 1.", "Bought", "648", "Used last. Never expire.",
    "DM me when my credits run low", "A DM from camelBot when your credits are about to run out.",
    "AI today", "Resets in 5h", "camel-builder", "96 of 175 left", "79 used", "0 of 175 left", "175 free, then 42 from your credits.", "217 used", "Your bots",
    "Last 7 days", "From your credits", "660", "310 from your credits",
    "Nov 2", "AI past your credits, not charged", " · camelBot Plus: 1250 credits", "+1,250", "Expired", " · Plan credits expired", "−212", "Spent", "−100", "Show older",
  ]) expect(html).toContain(text);
  // Only today's spend; a deleted bot that used nothing today isn't listed; the old chart is gone.
  expect(html).not.toContain("Images");
  expect(html).not.toContain("A deleted bot");
  expect(html).not.toContain("What used them");
  expect(html).not.toContain("Free AI back in");
  expect(html).not.toContain("Free AI refills in");
  // The open row is the one on credits; the others are closed.
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(1);
});

test("at this pace the credits run out before the reset; out of them, the row says so", () => {
  expect(render(ledger, today({ balance: 120, forecast: { fraction: 0.38, lastsUntilReset: false, runsOutAt: "2026-11-03T21:18:00.000Z" }, low: true, botsForecast: { poolRunsOutAt: new Date(NOW).toISOString(), repliesStopAt: "2026-11-03T21:18:00.000Z", lastsUntilReset: false } })))
    .toContain("AI replies stop in about 2h.");
  const out = render({ ...ledger, balance: 0, lots: [] }, today({ balance: 0, botsForecast: { poolRunsOutAt: new Date(NOW).toISOString(), repliesStopAt: new Date(NOW).toISOString(), lastsUntilReset: false } }));
  expect(out).toContain("Out of credits");
  expect(out).not.toContain("At this pace");
});

test("the free-credit legend names only the credits ending on the earliest date", () => {
  const html = render({ ...ledger, balance: ledger.balance! + 150, lots: [...ledger.lots!,
    { credits: 100, expiresAt: "2026-12-10T00:00:00.000Z", plan: false },
    { credits: 40, expiresAt: "2026-12-01T00:00:00.000Z", plan: false },
    { credits: 10, expiresAt: "2026-12-01T00:00:00.000Z", plan: false },
  ] });
  for (const text of ["Free credits", "150", "50 end Dec 1.", "camelBot Plus", "Used after free AI. Ends Dec 1.", "Bought", "Used last. Never expire."]) expect(html).toContain(text);
  expect(html).not.toContain("150 end Dec 1.");
});

test("a camelRun without lots, an unread balance or day, and nothing yet: each says so", () => {
  const html = render({ ...ledger, balance: null, lots: null, expiring: null, today: null, spend: null, days: [], history: { rows: [], next: null } });
  for (const text of ["Your balance couldn't be read just now.", "Today's free AI couldn't be read just now.", "Nothing yet. Purchases, your plan's months, rewards and what you spend credits on show here."]) expect(html).toContain(text);
  expect(html).not.toContain("Ends");
  expect(html).not.toContain("Last 7 days");
  expect(render({ ...ledger, balance: -40 })).toContain("You owe these from a refund. Your next purchase pays them first.");
});

test("the monthly pool names camel-builder and shows which bots used none this month", () => {
  const day = today({
    period: "month", resetsAt: "2026-12-01T00:00:00Z",
    botsPool: { freeCredits: 100, leftCredits: 80, usedCredits: 20, heldCredits: 0 },
    bots: [{ bot: "b1", freeCredits: 0, paidCredits: 0, usesAi: true }],
  });
  const html = render({ ...ledger, today: { ...ledger.today!, period: day.period, resetsAt: day.resetsAt, pools: [
    { pool: "builder", freeCredits: 100, leftCredits: 80, usedCredits: 20, paidCredits: 0, decide: null },
  ] } }, day);
  // The shared pool is said once, in the card's header; each row says how its own use was paid.
  for (const line of ["Free AI this month", " · 80 of 100 left", "All free", "dice used none this month."]) expect(html).toContain(line);
  expect(html.match(/80 of 100 left/g)).toHaveLength(1);
  expect(render({ ...ledger, today: null }, day)).toContain("This month's free AI couldn't be read just now.");
});

test.each([0, 7])("the monthly builder detail totals its own free spend plus %i paid credits", paidCredits => {
  const row = { pool: "builder", freeCredits: 100, usedCredits: 30, leftCredits: 0, paidCredits, decide: null };
  const day = today({ period: "month", resetsAt: "2026-12-01T00:00:00Z" });
  const monthlyLedger = { ...ledger, today: { ...day, pools: [row] } };
  const usage = usageOf(row, day, NOW)!;
  const html = renderToStaticMarkup(createElement(PoolDetail, { id: "builder", ledger: monthlyLedger, row, usage, used: usage.used }));
  const sum = paidCredits ? "37 in all this month. The first 30 were free. Then 7 came from your credits." : "30 in all this month.";
  expect(html).toContain(sum);
  expect(html).toContain("Used today");
  expect(html).toContain("At this pace, your credits should last until the reset.");
});

for (const balance of [180, 0]) test(`the bots row warns while free AI remains, with ${balance} credits`, () => {
  const html = render(ledger, today({
    balance, botsPool: { freeCredits: 45, usedCredits: 39, leftCredits: 6, heldCredits: 0 },
    bots: [{ bot: "b1", freeCredits: 39, paidCredits: 0, usesAi: true }],
    botsForecast: { poolRunsOutAt: "2026-11-03T19:09:00.000Z", repliesStopAt: balance ? "2026-11-03T23:30:00.000Z" : "2026-11-03T19:09:00.000Z", lastsUntilReset: false },
  }));
  expect(html).toContain(balance ? "AI replies stop in about 5h." : "AI replies stop in about 9m.");
  expect(html).toContain("Resets in 5h");
  expect(html).not.toContain("Free AI refills in");
  expect(html).toContain('data-slot="usage-middle" class="text-dc-subtle max-md:col-start-3 max-md:row-start-2">All free</span>');
  if (balance) {
    expect(html).toContain("Free AI is gone in about 9m, then your 180 credits run out too.");
    expect(html).toContain("That leaves about 30m with no AI replies before free AI is back.");
  }
  expect(html.match(/>Buy credits</g)).toHaveLength(2); // Balance and the shared pool row.
  expect(html.match(/>39 used</g)).toHaveLength(2); // Pool and bot have the same unit.
});

test("renders compact plan summary with progressive disclosure, keeping AI usage front and center with zero jargon", () => {
  const freeHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CreditsView, { ledger, today: null, tier: "free", older: [], onOlder: () => {}, now: NOW })))
    .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");
  for (const text of ["Your plan", "Free", "Free forever", "1 live bot · Up to 10 servers per bot · Standard bot capacity", "See all limits", "Upgrade plan"]) {
    expect(freeHtml).toContain(text);
  }
  expect(freeHtml).not.toContain("Compare everything included");
  expect(freeHtml).not.toMatch(/durable object|sqlite|shard|entitlement|\bbyob\b/i);

  const plusHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CreditsView, { ledger, today: null, tier: "plus", older: [], onOlder: () => {}, now: NOW })))
    .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");
  for (const text of ["camelBot Plus", "Up to 3 live bots · Unlimited servers · High bot capacity", "Upgrade to Pro"]) {
    expect(plusHtml).toContain(text);
  }

  const proHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CreditsView, { ledger, today: null, tier: "pro", older: [], onOlder: () => {}, now: NOW })))
    .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");
  for (const text of ["camelBot Pro", "Up to 10 live bots · Unlimited servers · Scale bot capacity"]) {
    expect(proHtml).toContain(text);
  }
  expect(proHtml).not.toContain("Upgrade plan");
  expect(proHtml).not.toContain("Upgrade to Pro");

  const monthlyHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CreditsView, {
      ledger: { ...ledger, today: { ...ledger.today!, resetsAt: "2026-12-01T00:00:00.000Z", period: "month" } },
      today: null,
      tier: "plus",
      older: [],
      onOlder: () => {},
      now: Date.parse("2026-11-13T00:00:00Z"),
    })))
    .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");
  // A plan in place of free AI: its own words, and no free AI anywhere on the page's usage.
  for (const text of ["camelBot Plus includes 1,000 AI credits a month for camel-builder and your bots.", "Monthly plan credits. Ends Dec 1."]) {
    expect(monthlyHtml).toContain(text);
  }
  const freeHtml2 = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CreditsView, {
      ledger: { ...ledger, today: { ...ledger.today!, resetsAt: "2026-12-01T00:00:00.000Z", period: "month" } },
      today: null, tier: "free", older: [], onOlder: () => {}, now: Date.parse("2026-11-13T00:00:00Z"),
    }))).replace(/&#x27;|&#39;/g, "'").replace(/<!-- -->/g, "");
  for (const text of ["Free AI this month", "Resets in 18d", "Free accounts include 100 AI credits a month", "New accounts also get 125 welcome credits that last 14 days."]) {
    expect(freeHtml2).toContain(text);
  }
});


test("Upgrade to Pro opens the Stripe subscriber's customer portal", () => {
  const view = renderWithClient(createElement(CreditsView, {
    ledger, tier: "plus", older: [], onOlder: () => {}, now: NOW,
    credits: { balance: 1000, plan: { tier: "plus", provider: "stripe", left: 1000, renewsAt: null, endsAt: null }, store: "", products: null },
  }));
  const button = [...view.querySelectorAll("button")].find(button => button.textContent === "Upgrade to Pro");
  expect(button).toBeDefined();
  button!.click();
  expect(openBillingPortal).toHaveBeenCalledExactlyOnceWith({ returnPath: "/settings/credits" });
});

test("a founder's account (unlimited) says so: no plan limits, nothing to upgrade, and no free AI amount", () => {
  const huge = { ...ledger, today: { ...ledger.today!, pools: [{ pool: "builder", freeCredits: 175_000_000, usedCredits: 188, leftCredits: 174_999_812, paidCredits: 0, decide: { freeCredits: 175_000_000, usedCredits: 3, leftCredits: 174_999_997 } }] } };
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(CreditsView, { ledger: huge, today: null, tier: "plus", unlimited: true, older: [], onOlder: () => {}, now: NOW })))
    .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/<!-- -->/g, "");
  for (const text of ["Your plan", "Unlimited", "No limits on bots, servers or AI.", "188 used"]) expect(html).toContain(text);
  for (const text of ["camelBot Plus</span>", "See all limits", "Upgrade to Pro", "Upgrade plan", "175,000,000", "174,999,812", "Up to 3 live bots"]) expect(html).not.toContain(text);
});
