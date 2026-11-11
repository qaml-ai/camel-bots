import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Bot, CreditsToday, Me } from "@/api/types";
import { mockCredits } from "@/api/mock/credits";
import { mockBuilderBudget, mockCreditsToday, USAGE_SCENARIOS } from "@/api/mock/usage";
import { aiTodayLine } from "@/lib/credits";
import { botsUsage } from "@/lib/usage";
import { UsageRing } from "./usage-ring";
import { BotsUsageCard, BotUsageTile } from "./usage-card";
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
