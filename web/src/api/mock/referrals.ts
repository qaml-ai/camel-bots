import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { ApiError, type Referrals } from "../types";
import { ME, save, type MockState } from "./db";

/** ?mockReferrals=on|off|ineligible|cap|pending|granted|deferred|waiting exercises the referral screens. */
export function mockReferrals(state: MockState, search: string): Referrals {
  const mode = mockReferralsMode(state, search);
  const enabled = !!mode && mode !== "off";
  const eligible = enabled && mode !== "ineligible" && state.bots.some(entry => entry.bot.releasedVersion !== null);
  const invitedBy: Referrals["invitedBy"] = mode === "pending" || mode === "granted" || mode === "deferred" || mode === "waiting" ? { name: "Alex", amount: REFERRAL_CREDITS, credits: mode } : null;
  const now = new Date();
  return { enabled, eligible, link: ["approved", "ended"].includes(state.creatorStatus ?? "") ? `https://bots.camelai.com/r/${state.creator?.code ?? "SKY"}` : eligible ? "https://bots.camelai.com/r/MOCK2345" : null, waiting: enabled ? 1 : 0,
    thisMonth: mode === "cap" ? 10 : 0, cap: 10, totalCredits: mode === "cap" ? 10 * REFERRAL_CREDITS : 0,
    resetsOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
    friends: enabled ? [{ name: "Alex", credits: REFERRAL_CREDITS, status: "pending" }] : [], invitedBy, notifyReferrals: ME.notifyReferrals ?? true };
}
/** The mode ?mockReferrals asks for, kept for the next pages; whether they're open is /api/me's `referrals`. */
export function mockReferralsMode(state: MockState, search: string) {
  const requested = new URLSearchParams(search).get("mockReferrals");
  if (requested) { state.referralsMode = requested; save(state); }
  return state.referralsMode;
}
export function mockReferralInvite(code: string) {
  if (code.toUpperCase() === "UNKNOWN") throw new ApiError(404, "not_found", "This invite link doesn't work any more. You can still sign up, free.");
  return { referrer: { name: "Alex" }, rewards: code.toUpperCase() !== "OFF", creator: code.toUpperCase() === "SKY" };
}
