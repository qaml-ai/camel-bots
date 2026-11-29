import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { TIER_LIMITS } from "@shared/tiers";
import type { Me } from "@/api/types";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) =>
    createElement("a", { href: to, className }, children),
}));
vi.mock("@/api", async () => ({
  ...(await import("@/api/types")),
  api: {
    paywallEvent: vi.fn().mockResolvedValue(undefined),
    referrals: vi.fn().mockResolvedValue({
      enabled: true,
      eligible: true,
      link: "https://bots.camelai.com/?ref=abc",
      waiting: 0,
      thisMonth: 0,
      cap: 10,
      totalCredits: 0,
      resetsOn: "2026-12-01",
      notifyReferrals: true,
      friends: [],
      invitedBy: null,
    }),
  },
}));
vi.mock("@/i18n", async (original) => {
  const actual = await original<typeof import("@/i18n")>();
  return {
    ...actual,
    useI18n: () => ({
      locale: "en",
      t: actual.formatMessage,
      number: (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat("en", options).format(value),
      date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en", options).format(new Date(value)),
    }),
    T: ({ source }: { source: string }) => source,
  };
});

import { Dialog } from "@/components/ui/dialog";
import { PaywallBody } from "./paywall-dialog";

const store = "https://discord.com/application-directory/1/store";

function makeMe(tier: "free" | "plus" | "pro"): Me {
  return {
    id: "u1",
    name: "Ana",
    avatarUrl: null,
    email: null,
    sharedActivity: false,
    termsAgreed: true,
    termsChanged: false,
    announcements: [],
    rewards: true,
    referrals: true,
    tier,
    tierLimits: TIER_LIMITS[tier],
    credits: {
      balance: tier === "free" ? 0 : tier === "plus" ? 1000 : 2200,
      plan: tier === "free" ? null : { tier, provider: "discord", left: tier === "plus" ? 1000 : 2200, renewsAt: "2026-12-30T00:00:00Z", endsAt: null },
      store,
      products: {
        pack500: `${store}/500`,
        pack1000: `${store}/1000`,
        pack2500: `${store}/2500`,
        plan: `${store}/plan`,
        pro: `${store}/pro`,
      },
    },
  };
}

function renderBody(me: Me, trigger: Parameters<typeof PaywallBody>[0]["trigger"], tierLimit?: Parameters<typeof PaywallBody>[0]["tierLimit"]) {
  const client = new QueryClient();
  client.setQueryData(["referrals"], {
    enabled: true,
    eligible: true,
    link: "https://bots.camelai.com/?ref=abc",
    waiting: 0,
    thisMonth: 0,
    cap: 10,
    totalCredits: 0,
    resetsOn: "2026-12-01",
    notifyReferrals: true,
    friends: [],
    invitedBy: null,
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(Dialog, { open: true }, createElement(PaywallBody, { me, trigger, tierLimit })),
    ),
  )
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/<!-- -->/g, "");
}

describe("PaywallBody", () => {
  it("shows Plus and Pro side-by-side plus top-up packs on hard paywalls, without a competing Invite box", () => {
    const html = renderBody(makeMe("free"), "out");
    for (const text of [
      "You're out of free AI for today",
      "camelBot Plus", "$9.99", "3 live bots", "1 custom Discord app (BYOB)", "Bot capacity: High",
      "camelBot Pro", "$19.99", "10 live bots", "5 custom Discord apps (BYOB)", "Unlimited servers per bot & public install links", "Bot capacity: Scale",
      "One-time top-up credits", "$4.99", "$24.99",
      "Looking for free credits?", 'href="/free-credits"', "See ways to earn",
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Invite a friend who's new here");
    expect(html).not.toMatch(/durable object|sqlite/i);
  });

  it("shows contextual tier-limit copy and highlights the required tier", () => {
    const html = renderBody(makeMe("free"), "bot_limit", {
      resource: "bot",
      tier: "free",
      requiredTier: "plus",
      limit: 1,
      current: 1,
      message: "You've reached your Free plan limit of 1 live bot. Existing bots stay online — upgrade to camelBot Plus for up to 3 bots, or camelBot Pro for up to 10.",
    });
    expect(html).toContain("Live bot limit reached");
    expect(html).toContain("Existing bots stay online");
    expect(html).not.toContain("Invite a friend who's new here");

    const pubHtml = renderBody(makeMe("plus"), "public_link_limit");
    expect(pubHtml).toContain("Share your bot with a public install link");
    expect(pubHtml).toContain("Current plan");
    expect(pubHtml).toContain("Upgrade to Pro");
  });

  it("marks Pro as current plan and Plus as included for Pro subscribers", () => {
    const html = renderBody(makeMe("pro"), "menu");
    expect(html).toContain("Current plan");
    expect(html).toContain("Included in Pro");
  });

  it("keeps the invite flow when opened from the explicit gift announcement", () => {
    const html = renderBody(makeMe("free"), "gift");
    expect(html).toContain("Invite a friend");
  });
});
