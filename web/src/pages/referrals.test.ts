import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: { signIn: vi.fn() } }));
import { ReferralLandingView } from "./referrals";
import { FREE_CREDIT_DAYS } from "@shared/rewards";
import { referralNotice } from "@/lib/referral-notice";
import { signInUrl } from "@/lib/sign-in";

const plain = (html: string) => html.replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&");

test("landing handles rewards, attribution without rewards, invalid links, and signed-in users", () => {
  const landing = (signedIn: boolean, invite: { referrer: { name: string }; rewards: boolean } | null) => plain(renderToStaticMarkup(createElement(ReferralLandingView, { code: "ABCD2345", signedIn, invite })));
  expect(landing(false, { referrer: { name: "Alex" }, rewards: true })).toContain("Alex invited you to camelBot");
  expect(landing(false, { referrer: { name: "Alex" }, rewards: false })).not.toContain("100 credits");
  expect(landing(false, null)).toContain("This invite link doesn't work any more.");
  expect(landing(true, null)).toContain("You already have a camelBot account");
  expect(landing(true, null)).not.toContain("Sign in with Discord");
  expect(landing(false, null)).toContain("By signing in, you agree to our");
});
test("referral sign-in keeps the code, return marker and agreement; plain sign-in has no code", () => {
  const url = new URL(signInUrl({ pathname: "/r/ABCD2345", search: "" }, { referral: "ABCD2345", agree: "2026-10-21" }), "https://bots.test");
  expect(url.searchParams.get("referral")).toBe("ABCD2345");
  expect(url.searchParams.get("next")).toBe("/?referred=1");
  expect(url.searchParams.get("agree")).toBe("2026-10-21");
  expect(signInUrl({ pathname: "/", search: "" })).toBe("/auth/discord");
});
test("welcome copy follows the friend's grant state; refused claims show nothing", () => {
  expect(referralNotice(null)).toBeNull();
  expect(referralNotice({ name: "Alex", amount: 500, credits: "granted" })).toBe(`Welcome! Alex's invite added 500 credits to your balance. They last ${FREE_CREDIT_DAYS} days.`);
  expect(referralNotice({ name: "Alex", amount: 100, credits: "granted" })).toBe(`Welcome! Alex's invite added 100 credits to your balance. They last ${FREE_CREDIT_DAYS} days.`);
  expect(referralNotice({ name: "Alex", amount: 100, credits: "waiting" })).toBe("Welcome! Your 100 credits from Alex's invite arrive next month.");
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

test("pending invite welcome explains the first-message step", () => {
  expect(referralNotice({ name: "Alex", amount: REFERRAL_CREDITS, credits: "pending" })).toBe(`Welcome! You and Alex each get ${REFERRAL_CREDITS} credits when you send your first message to camel-builder.`);
});
