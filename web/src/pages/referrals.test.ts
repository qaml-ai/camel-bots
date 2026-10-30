import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: { signIn: vi.fn() } }));
import { ReferralLandingView, ReferralsView } from "./referrals";
import { referralNotice } from "@/lib/referral-notice";
import { signInUrl } from "@/lib/sign-in";
import type { Referrals } from "@/api/types";

const data: Referrals = { enabled: true, eligible: true, link: "https://bots.test/r/ABCD2345", waiting: 2, thisMonth: 3,
  cap: 10, totalCredits: 2000, resetsOn: "2026-11-01", notifyReferrals: true, invitedBy: null,
  friends: ["pending", "granted", "waiting_budget", "capped", "expired"].map((status, i) => ({ name: `Friend ${i}`, status: status as Referrals["friends"][number]["status"] })) };
const render = (overrides: Partial<Referrals> = {}) => renderToStaticMarkup(createElement(ReferralsView, { data: { ...data, ...overrides } }));
const plain = (html: string) => html.replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&");

test("referrals show counts, link, every status, cap reset and terms", () => {
  const html = plain(render({ thisMonth: 10 }));
  for (const text of ["Invite friends", "Waiting: 2", "Earned this month: 10 of 10", "Earned in total: 2000 credits", "Signed up", "Earned you 500 credits", "Earned (paid next month)", "Past this month's 10", "Didn't get started in 14 days", "November 1", "https://camelai.com/bot/referral-terms"]) expect(html).toContain(text);
});
test("disabled view shows only the neutral message, and ineligible/empty views use approved copy", () => {
  expect(plain(render({ enabled: false }))).toBe("<main class=\"p-6\">Invites aren't open yet.</main>");
  const ineligible = plain(render({ eligible: false }));
  expect(ineligible).toContain("Publish a bot first"); expect(ineligible).toContain("Go to my bots"); expect(ineligible).not.toContain("Copy link");
  expect(render({ friends: [] })).toContain("Nobody has used your link yet.");
});
test("landing handles rewards, attribution without rewards, invalid links, and signed-in users", () => {
  const landing = (signedIn: boolean, invite: { referrer: { name: string }; rewards: boolean } | null) => plain(renderToStaticMarkup(createElement(ReferralLandingView, { code: "ABCD2345", signedIn, invite })));
  expect(landing(false, { referrer: { name: "Alex" }, rewards: true })).toContain("Alex invited you to camelBot");
  expect(landing(false, { referrer: { name: "Alex" }, rewards: false })).not.toContain("500 credits");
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
  expect(referralNotice({ name: "Alex", credits: "granted" })).toBe("Welcome! Alex's invite added 500 credits to your balance.");
  expect(referralNotice({ name: "Alex", credits: "deferred" })).toContain("once your bots are used by 3 people");
  expect(referralNotice({ name: "Alex", credits: "waiting" })).toContain("arrive in a few days");
});
