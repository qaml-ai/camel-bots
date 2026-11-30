import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterContextProvider } from "@tanstack/react-router";
import { expect, test, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
import { FREE_CREDIT_DAYS } from "@shared/rewards";
import { FREE_CREDITS_COPY } from "@/lib/free-credits-copy";
import { FreeCreditsView } from "./free-credits";
import type { Referrals, Rewards } from "@/api/types";

const invites: Referrals = { enabled: true, eligible: true, link: "https://bots.test/r/ABCD2345", waiting: 0, thisMonth: 3, cap: 10, totalCredits: 900, resetsOn: "2026-12-01",
  notifyReferrals: true, invitedBy: null, friends: [{ name: "Friend", status: "granted", credits: 100 }] };
const rewards: Rewards = { enabled: true, live: true, totalCredits: 420, waitingCredits: 0, resetsOn: "2026-12-01",
  people: { credits: 1, cap: 50, thisMonth: 37, earnedCredits: 37 },
  servers: { credits: 5, cap: 5, minMembers: 10, thisMonth: 1, earnedCredits: 5, recent: [{ name: "The Drawing Room", at: 1_793_500_000_000 }] },
  makers: { credits: 10, cap: 10, thisMonth: 0, earnedCredits: 0 }, friendBots: { credits: 25, earnedCredits: 0, recent: [] }, codes: { earnedCredits: 0 } };
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const render = (r: Rewards | null, i: Referrals | null) => {
  vi.stubGlobal("window", { location: { search: "?code=CAMEL50" } });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(RouterContextProvider, { router: router as never, children: createElement(FreeCreditsView, { rewards: r, referrals: i }) })))
    .replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&");
};

test("a redeemed code's confirmation gives the free-credit lifetime", () => {
  expect(FREE_CREDITS_COPY.code.added(50)).toBe(`50 credits added to your balance. They last ${FREE_CREDIT_DAYS} days.`);
});

test("every way to earn, with how far along they are", () => {
  const html = render(rewards, invites);
  for (const text of ["Get free credits", "You've earned 1,320 free credits so far.", "+25 each", "Friends this month: 3 (up to 10)", "See your friends (1)",
    "People this month: 37 (up to 50)", "Servers this month: 1 (up to 5)", "So far: The Drawing Room", "Inspire someone to make a bot", "Have a code?", "camelAI Discord", `Credits you earn here last ${FREE_CREDIT_DAYS} days and have no cash value.`]) expect(html).toContain(text);
  expect(html).toContain('value="CAMEL50"');
  expect(html).not.toContain("Publish your first bot");
});
test("before a first bot, says what unlocks it and shows no counts", () => {
  const html = render({ ...rewards, live: false, totalCredits: 0, people: { ...rewards.people, thisMonth: 0 }, servers: { ...rewards.servers, thisMonth: 0, recent: [] } }, { ...invites, eligible: false, link: null, totalCredits: 0, friends: [] });
  expect(html).toContain("Publish your first bot to start earning.");
  expect(html).not.toContain("People this month");
  expect(html).not.toContain("Copy invite");
  expect(html).toContain("Have a code?");
});
test("a full month and credits on the way say so", () => {
  const html = render({ ...rewards, waitingCredits: 70, people: { ...rewards.people, thisMonth: 50 }, servers: { ...rewards.servers, thisMonth: 5 } }, { ...invites, thisMonth: 10 });
  expect(html).toContain("70 more are on the way.");
  expect(html.match(/Your count starts again on December 1/g)?.length).toBe(3);
});
test("off for this person: a plain line", () => {
  expect(render(null, null)).toBe('<main class="p-6">Free credits aren\'t open yet.</main>');
  expect(render({ ...rewards, enabled: false }, { ...invites, enabled: false })).toContain("aren't open yet");
});
test("creator codes can be typed when invites are on and credit rewards are off", () => {
  for (const off of [null, { ...rewards, enabled: false }]) {
    const html = render(off, invites);
    expect(html).toContain("Have a code?");
    expect(html).toContain('value="CAMEL50"');
    expect(html).toContain('type="submit"');
  }
});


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

test("one earned free credit is singular, and pending friends are waiting", () => {
  const html = render({ ...rewards, totalCredits: 1 }, { ...invites, totalCredits: 0, friends: [{ name: "New friend", status: "pending", credits: 25 }] });
  expect(html).toContain("You've earned 1 free credit so far.");
  expect(html).toContain("You get 1 free credit the first time");
  expect(html).toContain("Waiting");
  expect(FREE_CREDITS_COPY.code.refused.code_monthly).toBe("You already used a code this month. You can use another one next month.");
});
