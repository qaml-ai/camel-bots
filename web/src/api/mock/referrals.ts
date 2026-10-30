import { ApiError, type Referrals } from "../types";
import { ME, save, type MockState } from "./db";

/** ?mockReferrals=on|off|ineligible|cap|granted|deferred|waiting exercises the referral screens. */
export function mockReferrals(state: MockState, search: string): Referrals {
  const requested = new URLSearchParams(search).get("mockReferrals");
  if (requested) { state.referralsMode = requested; save(state); }
  const mode = state.referralsMode;
  const enabled = !!mode && mode !== "off";
  const eligible = enabled && mode !== "ineligible" && state.bots.some(entry => entry.bot.releasedVersion !== null);
  const invitedBy: Referrals["invitedBy"] = mode === "granted" || mode === "deferred" || mode === "waiting" ? { name: "Alex", credits: mode } : null;
  const now = new Date();
  return { enabled, eligible, link: eligible ? "https://bots.camelai.com/r/MOCK2345" : null, waiting: enabled ? 1 : 0,
    thisMonth: mode === "cap" ? 10 : 0, cap: 10, totalCredits: mode === "cap" ? 5000 : 0,
    resetsOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
    friends: enabled ? [{ name: "Alex", status: "pending" }] : [], invitedBy, notifyReferrals: ME.notifyReferrals ?? true };
}
export function mockReferralInvite(code: string) {
  if (code.toUpperCase() === "UNKNOWN") throw new ApiError(404, "not_found", "This invite link doesn't work any more. You can still sign up, free.");
  return { referrer: { name: "Alex" }, rewards: code.toUpperCase() !== "OFF" };
}
