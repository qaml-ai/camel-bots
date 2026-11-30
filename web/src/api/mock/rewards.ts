import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { REWARDS } from "@shared/rewards";
import { ApiError, type Rewards } from "../types";
import { save, type MockState } from "./db";

/** ?mockRewards=on|off|empty|cap|waiting, kept while navigating between mock pages. Off unless asked for, as referrals are. */
export function mockRewards(state: MockState, search: string): Rewards {
  const requested = new URLSearchParams(search).get("mockRewards");
  if (requested) { state.rewardsMode = requested; save(state); }
  const mode = state.rewardsMode ?? "off", enabled = mode !== "off";
  const live = state.bots.some(entry => entry.bot.releasedVersion !== null);
  const now = new Date(), empty = !enabled || !live || mode === "empty";
  const people = empty ? 0 : mode === "cap" ? REWARDS.person.cap : Math.min(8, REWARDS.person.cap);
  const servers = empty ? 0 : mode === "cap" ? REWARDS.server.cap : Math.min(2, REWARDS.server.cap);
  const waiting = !empty && mode === "waiting" ? 7 : 0;
  const paidPeople = Math.max(0, people * REWARDS.person.credits - (waiting ? 5 : 0));
  const paidServers = Math.max(0, servers * REWARDS.server.credits - (waiting ? 2 : 0));
  const codeCredits = (state.redeemedCodes?.length ?? 0) * REWARDS.code.credits;
  return { enabled, live, totalCredits: paidPeople + paidServers + codeCredits, waitingCredits: waiting,
    resetsOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
    makers: { ...REWARDS.maker, thisMonth: 0, earnedCredits: 0 },
    friendBots: { ...REWARDS.friend_bot, earnedCredits: 0, recent: [] }, codes: { earnedCredits: codeCredits },
    people: { ...REWARDS.person, thisMonth: people, earnedCredits: paidPeople },
    servers: { ...REWARDS.server, thisMonth: servers, earnedCredits: paidServers, recent: empty ? [] : [
      { name: "The Drawing Room", at: now.getTime() - 2 * 86_400_000 },
      { name: "Weekend Minecraft", at: now.getTime() - 5 * 86_400_000 },
    ] } };
}

export function mockRedeemCode(state: MockState, input: string) {
  const code = input.trim().toUpperCase();
  if (code === "OLD") throw new ApiError(409, "code_new_accounts", "Creator codes are for new accounts.");
  if (code === "SKY") {
    if (state.creatorReferred) throw new ApiError(409, "code_already_referred", "You already used an invite or creator code.");
    state.creatorReferred = true; save(state); return { credits: REFERRAL_CREDITS, waiting: false };
  }
  if (code === "USED" || state.redeemedCodes?.includes(code)) throw new ApiError(409, "already_redeemed", "Code already redeemed.");
  if (!["CAMEL50", "CAMEL25"].includes(code)) throw new ApiError(404, "unknown_code", "Code not found.");
  const month = new Date().toISOString().slice(0, 7);
  if (state.redeemedCodeMonth === month) throw new ApiError(409, "code_monthly", "You already used a code this month. You can use another one next month.");
  (state.redeemedCodes ??= []).push(code);
  state.redeemedCodeMonth = month;
  save(state);
  return { credits: REWARDS.code.credits, waiting: false };
}
