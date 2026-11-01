import { REWARDS } from "@shared/rewards";
import type { Rewards } from "../types";
import { save, type MockState } from "./db";

/** ?mockRewards=on|off|empty|cap|waiting, kept while navigating between mock pages. */
export function mockRewards(state: MockState, search: string): Rewards {
  const requested = new URLSearchParams(search).get("mockRewards");
  if (requested) { state.rewardsMode = requested; save(state); }
  const mode = state.rewardsMode ?? "on", enabled = mode !== "off";
  const live = state.bots.some(entry => entry.bot.releasedVersion !== null);
  const now = new Date(), empty = !enabled || !live || mode === "empty";
  const people = empty ? 0 : mode === "cap" ? REWARDS.person.cap : 37;
  const servers = empty ? 0 : mode === "cap" ? REWARDS.server.cap : 2;
  const waiting = !empty && mode === "waiting" ? 70 : 0;
  const paidPeople = people * REWARDS.person.credits - (waiting ? 20 : 0);
  const paidServers = servers * REWARDS.server.credits - (waiting ? 50 : 0);
  return { enabled, live, totalCredits: paidPeople + paidServers, waitingCredits: waiting,
    resetsOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
    people: { ...REWARDS.person, thisMonth: people, earnedCredits: paidPeople },
    servers: { ...REWARDS.server, thisMonth: servers, earnedCredits: paidServers, recent: empty ? [] : [
      { name: "The Drawing Room", at: now.getTime() - 2 * 86_400_000 },
      { name: "Weekend Minecraft", at: now.getTime() - 5 * 86_400_000 },
    ] } };
}
