import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Bot, CreditsToday, Me } from "@/api/types";
import { mockCredits } from "@/api/mock/credits";
import { mockBuilderBudget, mockCreditsToday, USAGE_SCENARIOS } from "@/api/mock/usage";
import { aiTodayLine } from "@/lib/credits";
import { botsUsage, poolUsage } from "@/lib/usage";
import { UsageRing } from "./usage-ring";
import { BotsUsageCard, BotUsageCard, BotUsageTile, UsageCard } from "./usage-card";
import { Rail } from "./rail";
import { TooltipProvider } from "@/components/ui/tooltip";

const fixture = vi.hoisted(() => ({ bots: [] as Bot[], today: undefined as CreditsToday | undefined }));
vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ locale: "en", t: actual.formatMessage }), T: ({ source }: { source: string }) => source };
});
vi.mock("@tanstack/react-router", () => ({ Link: ({ children, onClick, className, ...props }: any) => <a href="#" aria-label={props["aria-label"]} data-slot={props["data-slot"]} className={className} onClick={onClick}>{children}</a>, useMatchRoute: () => () => false }));
vi.mock("@/pages/settings/settings-page", () => ({ settingsLink: () => ({ to: "/credits" }) }));
vi.mock("@/api/queries", () => ({ useBots: () => ({ data: fixture.bots }), useCreditsToday: () => ({ data: fixture.today }), useAppGuilds: () => ({ data: [] }) }));
vi.mock("./account-menu", () => ({ AccountMenu: () => null }));
vi.mock("./use-get-help", () => ({ useGetHelp: () => ({ trigger: {}, dialog: null, open: false }) }));
vi.mock("@/lib/paywall", () => ({ usePaywall: () => ({ trigger: null }), openPaywall: vi.fn() }));

const NOW = Date.parse("2026-11-11T15:00:00Z");
const bots = ["mochi", "quizzy", "welcomer", "pebble", "remindy"].map((name, i) => ({ id: name, name, status: i === 4 ? "draft" : "live", bindings: i === 4 ? [] : [{ guildId: "g", channelId: "c", channelName: "general", camelInstalled: true }], app: null, avatarEmoji: "🎲", avatarColor: "#7b61d9", picture: null })) as unknown as Bot[];
const state = { bots: bots.map(bot => ({ bot })) } as unknown as Parameters<typeof mockCreditsToday>[0];
const snapshot = (moment: string) => mockCreditsToday(state, `?mockUsage=${moment}`, undefined, NOW);
const text = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/<!-- -->/g, "");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); fixture.bots = bots; });
afterEach(() => vi.useRealTimers());

for (const [moment, head, next] of [
  ["moment1", "41 of 45 free AI left today.", "When it runs out, your 180 credits keep your bots going."],
  ["moment2", "AI replies stop in about 5h.", "Free AI is gone in about 9m, then your 180 credits run out too.That leaves about 4h with no AI replies before free AI is back."],
  ["moment3", "AI replies stop in about 2h.", "Your bots would go about 5h without AI replies before free AI is back. More credits keep them going."],
  ["moment4", "Out of credits. No AI replies.", "Your bots are still online, and anything that doesn't use AI still works. Buying credits turns their AI back on right away. camel-builder still has its own free AI."],
  ["no-credits", "AI replies stop in about 9m.", "After that, no AI replies until free AI is back."],
]) test(`the bolt card's approved sentences: ${moment}`, () => {
  const today = snapshot(moment!);
  const html = text(renderToStaticMarkup(<BotsUsageCard today={today} bots={bots} usage={botsUsage(today, NOW)!} onBuy={() => {}} />));
  expect(html).toContain(head);
  expect(html).toContain(next);
  for (const sentence of ["Your bots' AI", "Shared by all 5 bots", "Used most today", "See every bot ›", "Buy credits"]) expect(html).toContain(sentence);
  expect(html).not.toContain("$");
  const usage = botsUsage(today, NOW)!;
  expect(html.split(usage.state === "free" ? `Free AI refills in ${usage.resetsIn}` : `Free AI back in ${usage.resetsIn}`)).toHaveLength(2);
  if (moment === "moment2" || moment === "no-credits") {
    expect(html).toContain("mochi used most of it.");
    expect(html).toContain("6 of 45 left");
    expect(html).not.toContain("6 of 45 free AI left");
  }
});

test("one ring: none with plenty, blue plus its track when low, full gold despite a short forecast, red with a clock when out", () => {
  const render = (moment: string) => renderToStaticMarkup(<UsageRing usage={botsUsage(snapshot(moment), NOW)} avatar={32} gap={1.5} thickness={3} pill><span /></UsageRing>);
  expect(render("moment1")).not.toContain("<svg");
  expect(render("moment2")).toContain("stroke-dasharray");
  expect(render("moment2")).toContain("var(--brand) 30%");
  expect(render("moment2")).toContain("lucide-triangle-alert");
  expect(text(render("moment2"))).toContain("5h");
  expect(text(render("no-credits"))).toContain("9m");
  expect(render("moment3").match(/stroke="var\(--gold\)"/g)).toHaveLength(1);
  expect(render("moment3")).not.toContain("stroke-dasharray");
  expect(render("moment4")).toContain("lucide-clock");
  expect(text(render("moment4"))).toContain("5h");
});

const monthly = (): CreditsToday => ({
  ...snapshot("moment2"), period: "month", resetsAt: "2026-12-01T00:00:00Z",
  pools: [{ pool: "builder", freeCredits: 100, leftCredits: 20, usedCredits: 41, paidCredits: 0 }],
  botsPool: { freeCredits: 100, usedCredits: 80, leftCredits: 20, heldCredits: 0 },
  botsForecast: { poolRunsOutAt: null, repliesStopAt: null, lastsUntilReset: true },
});

test("the builder card describes monthly free AI and skips the exhausted allowance line when there was none", () => {
  const today = monthly();
  const render = (day: CreditsToday) => text(renderToStaticMarkup(<UsageCard name="camel-builder" usage={poolUsage(day, "builder", NOW)!} onBuy={() => {}} />));
  expect(render(today)).toContain("20 of this month's free AI left.");
  expect(render(today)).toContain("Free AI this month");

  const paid = { ...today, pools: [{ ...today.pools[0]!, leftCredits: 0, paidCredits: 7 }],
    forecast: { fraction: 1, lastsUntilReset: true, runsOutAt: null } };
  const html = render(paid);
  expect(html).toContain("Used up this month's free AI.");
  expect(html).toContain("7 from your credits so far this month.");
  expect(html).toContain("At this pace, your credits should last until the reset.");
  const noAllowance = { ...paid, pools: [{ ...paid.pools[0]!, freeCredits: 0, usedCredits: 0 }] };
  expect(render(noAllowance)).toContain("7 from your credits so far this month.");
  expect(render(noAllowance)).not.toContain("Used up this month's free AI.");
  expect(render({ ...noAllowance, period: "day" })).not.toContain("Used up its free AI for today.");
});

test("monthly cards describe the shared pool and each bot's own spend", () => {
  const today = monthly();
  const renderPool = (visibleBots: Bot[]) => text(renderToStaticMarkup(<BotsUsageCard today={today} bots={visibleBots} usage={botsUsage(today, NOW)!} onBuy={() => {}} />));
  const html = renderPool(bots);
  for (const line of ["Shared with camel-builder", "Free AI this month", "Used most this month", "At this pace, your credits should last until the reset."]) expect(html).toContain(line);
  expect(renderPool([])).toContain("20 of 100 free AI left this month.");
  // camel-builder spends the same pool, so the top bot isn't said to have used most of it.
  expect(html).toContain("20 of 100 free AI left this month.");
  expect(html).not.toContain("used most of it.");

  const botCard = (bot: Bot, day: CreditsToday) => text(renderToStaticMarkup(<BotUsageCard bot={bot} sub="" today={day} />));
  expect(botCard(bots[0]!, today)).toContain("Used 34 of your free AI this month.");
  expect(botCard(bots[4]!, today)).toContain("Hasn’t used any AI this month.");
  const paid = { ...today, botsPool: { ...today.botsPool!, usedCredits: 100, leftCredits: 0 }, bots: snapshot("moment3").bots };
  expect(botCard(bots[0]!, paid)).toContain("Used 91 this month, 52 from your credits.");
});

test("the monthly tile gives camel-builder its own segment after the other bots", () => {
  const today = monthly();
  const tile = (day: CreditsToday) => renderToStaticMarkup(<BotUsageTile bot={bots[0]!} today={day} />);
  const markup = tile(today);
  for (const line of ["AI this month", "Your free AI", "mochi used the most this month.", "Left 20mochi 34Other bots 5camel-builder 41"]) expect(text(markup)).toContain(line);
  expect(markup).toMatch(/bg-\[#555762\]" style="flex:5".*bg-\[#80848e\]" style="flex:41"/);
  const fractional = today.bots.map((row, i) => ({ ...row, freeCredits: [0.1, 0.2, 0.3][i] ?? 0 }));
  const used = fractional.reduce((sum, row) => sum + row.freeCredits, 0);
  const botsOnly = tile({ ...today, bots: fractional, botsPool: { ...today.botsPool!, usedCredits: used, leftCredits: 100 - used } });
  expect(botsOnly).not.toContain("bg-[#80848e]");
  expect(text(botsOnly)).not.toContain("camel-builder");
});

test("the rail has one bolt, no bot rings, keeps four green dots and badges only three AI bots when out", () => {
  fixture.today = snapshot("out");
  const html = renderToStaticMarkup(<TooltipProvider><Rail me={{ credits: { balance: 0 } } as Me} /></TooltipProvider>);
  expect(html.match(/data-slot="bots-bolt"/g)).toHaveLength(1);
  expect(html.match(/data-slot="ai-off-badge"/g)).toHaveLength(3);
  expect(html.match(/data-dot="green"/g)).toHaveLength(4);
  expect(html.match(/data-slot="usage-ring"/g)).toHaveLength(2); // builder low, plus the bots pool
  fixture.bots = [];
  expect(renderToStaticMarkup(<TooltipProvider><Rail me={{} as Me} /></TooltipProvider>)).not.toContain('data-slot="bots-bolt"');
});

for (const [moment, used, split, refill, warning] of [
  ["moment1", "3 used", "All free", "Free AI refills in 18h", null],
  ["moment2", "34 used", "All free", "Free AI refills in 9h", "AI replies stop in about 5h."],
  ["moment3", "91 used", "39 free, then 52 from your credits.", "Free AI back in 7h", "AI replies stop in about 2h."],
  ["moment4", "189 used", "39 free, then 150 from your credits.", "Free AI back in 5h", null],
  ["no-credits", "34 used", "All free", "Free AI refills in 9h", "AI replies stop in about 9m."],
] as const) test(`the bot tile uses the same pool forecast and its own AI use: ${moment}`, () => {
  const html = text(renderToStaticMarkup(<BotUsageTile bot={bots[0]!} today={snapshot(moment)} />));
  for (const line of ["AI today", used, split, refill]) expect(html).toContain(line);
  if (warning) {
    expect(html).toContain(warning);
    expect(html.indexOf(warning)).toBeLessThan(html.indexOf(split));
    expect(html).toContain("Buy credits");
  } else expect(html).not.toContain("AI replies stop in about");
  if (moment === "moment4") {
    expect(html).toContain(`${used}Out of credits. No AI replies.${split}`);
    const markup = renderToStaticMarkup(<BotUsageTile bot={bots[0]!} today={snapshot(moment)} />);
    expect(markup).toContain('class="text-xs text-dc-red-soft">Out of credits. No AI replies.');
  }
  if (moment === "moment2") {
    expect(html).toContain("Free AI is gone in about 9m, then your 180 credits run out too.");
    expect(html).toContain("That leaves about 4h with no AI replies before free AI is back.");
    expect(html.indexOf("Left 6")).toBeLessThan(html.indexOf("mochi 34"));
    expect(html.indexOf("mochi 34")).toBeLessThan(html.indexOf("Other bots 5"));
    const markup = renderToStaticMarkup(<BotUsageTile bot={bots[0]!} today={snapshot(moment)} />);
    expect(markup.indexOf('bg-brand" style="flex:6"')).toBeLessThan(markup.indexOf('bg-[#b5bac1]" style="flex:34"'));
    expect(markup.indexOf('bg-[#b5bac1]" style="flex:34"')).toBeLessThan(markup.indexOf('bg-[#555762]" style="flex:5"'));
  }
  expect(html).not.toContain(`${used.split(" ")[0]} credits`);
});

for (const moment of USAGE_SCENARIOS) test(`mock amounts and runway reconcile across the ledger and pool: ${moment}`, () => {
  const today = snapshot(moment);
  const ledger = mockCredits(state, `?mockUsage=${moment}`);
  const pool = today.botsPool!;
  const builder = ledger.today!.pools.find(row => row.pool === "builder")!;
  expect(aiTodayLine(mockBuilderBudget(`?mockUsage=${moment}`)!)).toBe(`AI today: ${builder.usedCredits} of ${builder.freeCredits} credits`);
  expect(ledger.balance).toBe(today.balance);
  expect(ledger.today?.resetsAt).toBe(today.resetsAt);
  expect(today.bots.reduce((sum, row) => sum + row.freeCredits, 0)).toBe(pool.usedCredits);
  expect(pool.usedCredits + pool.leftCredits).toBe(pool.freeCredits);
  for (const row of today.bots) {
    expect(ledger.today?.pools.find(pool => pool.pool === `bot:${row.bot}`)).toMatchObject({ usedCredits: row.freeCredits, paidCredits: row.paidCredits });
    expect(row.freeCredits).toBeLessThanOrEqual(pool.usedCredits);
  }
  const forecast = today.botsForecast!;
  if (forecast.poolRunsOutAt && forecast.repliesStopAt && today.balance! > 0) {
    const freeHours = (Date.parse(forecast.poolRunsOutAt) - NOW) / 3_600_000;
    const paidHours = (Date.parse(forecast.repliesStopAt) - Date.parse(forecast.poolRunsOutAt)) / 3_600_000;
    const botPace = freeHours > 0 ? pool.leftCredits / freeHours : today.pace!;
    expect(today.balance! / paidHours).toBeCloseTo(botPace, 3);
  }
  if (["moment1", "moment2", "moment3", "moment4", "out"].includes(moment)) {
    expect(today.balance! + today.bots.reduce((sum, row) => sum + row.paidCredits, 0)).toBe(180);
  }
});

test("the pool scene uses its builder budget; ordinary mock previews retain their running budget", () => {
  expect(mockBuilderBudget("?mock=pool")).not.toBeNull();
  expect(mockBuilderBudget("?mock=seeded")).toBeNull();
  expect(mockBuilderBudget("?mockUsage=unknown")).toBeNull();
});

test("a plan in place of free AI shows its credits and renewal, never free AI", () => {
  const plus = mockCreditsToday(state, "?mockMonth=plus", undefined, NOW);
  const builder = poolUsage(plus, "builder", NOW)!;
  const card = text(renderToStaticMarkup(<UsageCard name="camel-builder" usage={builder} onBuy={() => {}} />));
  for (const line of ["600 plan credits left. Your plan renews on Nov 26.", "140 from your credits so far this month.",
    "At this pace, your credits should last until your plan renews.", "Plan renews in 14d", "Your credits600"]) expect(card).toContain(line);
  expect(card).not.toMatch(/free AI|Free AI/);
  const pool = text(renderToStaticMarkup(<BotsUsageCard today={plus} bots={bots} usage={botsUsage(plus, NOW)!} onBuy={() => {}} />));
  for (const line of ["Uses your credits", "Your bots are using your credits.", "Plan renews in 14d", "Used most this month"]) expect(pool).toContain(line);
  expect(pool).not.toMatch(/free AI|Free AI/);
  const bot = text(renderToStaticMarkup(<BotUsageCard bot={bots[0]!} sub="" today={plus} />));
  expect(bot).toContain("Used 110 of your credits this month.");
  expect(bot).not.toContain("free, then");
  const tile = text(renderToStaticMarkup(<BotUsageTile bot={bots[0]!} today={plus} />));
  expect(tile).toContain("Plan renews in 14d");
  expect(tile).not.toMatch(/free AI|Free AI|Other bots|All free/);
  // No gold ring while the plan's credits last; red when they're out, with the time to the renewal.
  expect(renderToStaticMarkup(<UsageRing usage={builder} avatar={32} gap={1.5} thickness={3} pill><span /></UsageRing>)).not.toContain("<svg");
  const out = { ...plus, balance: 0, forecast: { fraction: 0, lastsUntilReset: false, runsOutAt: new Date(NOW).toISOString() } };
  expect(text(renderToStaticMarkup(<UsageRing usage={poolUsage(out, "builder", NOW)} avatar={32} gap={1.5} thickness={3} pill><span /></UsageRing>))).toContain("14d");
  expect(text(renderToStaticMarkup(<UsageCard name="camel-builder" usage={poolUsage(out, "builder", NOW)!} onBuy={() => {}} />))).toContain("Your credits are used up.It can't reply until your plan renews.");
});
