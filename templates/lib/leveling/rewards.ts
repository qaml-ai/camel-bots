// Real roles decide each change. A level-up does a few now; timers heal the rest. Bulk work lives in walk.ts.
import type { Ctx } from "camel-bots";
import { classifyRefusal, errorText, isBusy, roleMention } from "../core/index.ts";
import { DIRECT_ROLES, HEAL_MS, MIN_CALLS_LEFT, MIN_TIME_LEFT_MS, RAID_WAIT_MS, TEXT, WALK_START_MS, say } from "./config.ts";
import type { LevelingCore, RewardMode } from "./settings.ts";
import { getMember, listRewards, setLeft, setReward, type Reward } from "./store.ts";

type Outcome = "done" | "busy" | "gone" | "refused" | "left";
export const ROLE_PROBLEM = "Reward roles";
export const leftGuild = (error: unknown) => errorText(error).includes("a bot moderates and manages roles only in servers it is added to");
export const saysWait = (error: unknown) => isBusy(error) || classifyRefusal(errorText(error)) === "busy";
const problemKey = (guild: string) => `leveling:role-problem:${guild}`;
const healKey = (guild: string, user: string) => `leveling:heal:${guild}:${user}`;

export function rolesFor(rewards: readonly Reward[], level: number, mode: RewardMode): string[] {
  const earned = rewards.filter(reward => reward.level <= level).sort((a, b) => a.level - b.level);
  if (!earned.length) return [];
  return mode === "stack" ? earned.map(reward => reward.role_id) : [earned[earned.length - 1]!.role_id];
}

/** A higher reward given by staff stays unless this change explicitly takes it back. */
export function roleChanges(rewards: readonly Reward[], level: number, mode: RewardMode, held: readonly string[], alsoTake: readonly string[] = []): { give: string[]; take: string[] } {
  const want = new Set(rolesFor(rewards, level, mode));
  const removable = new Set([...rewards.filter(reward => reward.level <= level).map(reward => reward.role_id), ...alsoTake]);
  return { give: [...want].filter(role => !held.includes(role)), take: [...new Set(held)].filter(role => removable.has(role) && !want.has(role)) };
}

export async function roleProblem(ctx: Ctx, core: LevelingCore, guild: string, text: string, role: string): Promise<void> {
  await core.problem(guild, ROLE_PROBLEM, text);
  await ctx.kv.set(problemKey(guild), role);
}

/** No problem write on an ordinary successful level-up. */
async function clearProblem(ctx: Ctx, core: LevelingCore, guild: string, role: string): Promise<void> {
  if (await ctx.kv.get(problemKey(guild)) !== role) return;
  await core.problem(guild, ROLE_PROBLEM, null);
  await ctx.kv.delete(problemKey(guild));
  // A refusal stopped the walk, and this role works now, so it goes on.
  if (await ctx.kv.get(`leveling:walk:${guild}`)) await core.timers.set({ guild, kind: "walk", key: guild, when: WALK_START_MS });
}

async function changeRole(ctx: Ctx, core: LevelingCore, guild: string, user: string, role: string, add: boolean): Promise<Outcome> {
  try {
    if (add) await ctx.discord.addRole(guild, user, role, { reason: TEXT.giveReason });
    else await ctx.discord.removeRole(guild, user, role, { reason: TEXT.takeReason });
    return "done";
  } catch (error) {
    if (leftGuild(error)) throw error;
    const said = errorText(error);
    if (saysWait(error)) return "busy";
    if (/isn't a member/i.test(said)) {
      await setLeft(ctx, guild, user, Date.now());
      return "left";
    }
    if (/role isn't in this server|Unknown Role|\(10011\)/i.test(said)) return "gone";
    core.log(`couldn't ${add ? "give" : "take"} role ${role}: ${said}`);
    await roleProblem(ctx, core, guild, say(add ? TEXT.cantGive : TEXT.cantTake, { role: roleMention(role) }), role);
    return "refused";
  }
}

/** Shared by the direct path and the walk. Give first; a refused or busy give leaves the old reward in place. */
export async function applyRoles(ctx: Ctx, core: LevelingCore, guild: string, user: string, level: number, mode: RewardMode,
  rewards: Reward[], roles: readonly string[], alsoTake: readonly string[], limit: number,
): Promise<{ status: "done" | "busy" | "more" | "refused"; changed: number }> {
  let held = [...roles], changed = 0;
  const refused = new Set<string>();
  while (true) {
    const planned = roleChanges(rewards, level, mode, held, alsoTake);
    const give = planned.give.filter(role => !refused.has(role));
    const role = give[0] ?? (refused.size ? undefined : planned.take[0]);
    if (!role) return { status: refused.size ? "refused" : "done", changed };
    if (changed >= limit || core.callsLeft() < MIN_CALLS_LEFT || core.timeLeft() < MIN_TIME_LEFT_MS) return { status: "more", changed };
    const add = give.length > 0;
    const result = await changeRole(ctx, core, guild, user, role, add);
    changed++;
    if (result === "busy") return { status: "busy", changed };
    if (result === "refused") {
      if (!add) return { status: "refused", changed };
      refused.add(role);
      continue;
    }
    if (result === "left") return { status: "done", changed };
    if (result === "gone") {
      const reward = rewards.find(one => one.role_id === role);
      if (reward) {
        await setReward(ctx, guild, reward.level, null);
        rewards.splice(rewards.indexOf(reward), 1);
        await core.problem(guild, ROLE_PROBLEM, say(TEXT.rewardGone, { level: reward.level }));
      }
      held = held.filter(id => id !== role);
    } else {
      held = add ? [...held, role] : held.filter(id => id !== role);
      await clearProblem(ctx, core, guild, role);
    }
  }
}

/** Keep explicit removals through retries, but decide whether they are still earned when the timer fires. */
export async function healLater(ctx: Ctx, core: LevelingCore, guild: string, user: string, alsoTake: readonly string[] = [], delay?: number): Promise<void> {
  if (alsoTake.length) {
    const before = await ctx.kv.get<string[]>(healKey(guild, user)) ?? [];
    await ctx.kv.set(healKey(guild, user), [...new Set([...before, ...alsoTake])]);
  }
  await core.timers.set({ guild, kind: "heal", key: user, when: delay ?? HEAL_MS + Math.floor(Math.random() * HEAL_MS) });
}

/** Busy member reads throw so a message's XP and new level roll back together. */
export async function syncMember(ctx: Ctx, core: LevelingCore, guild: string, user: string, level: number, mode: RewardMode, alsoTake: readonly string[] = []): Promise<boolean> {
  const rewards = await listRewards(ctx, guild);
  if (!rewards.length) return true;
  if (await core.raid.get(guild)) {
    await healLater(ctx, core, guild, user, alsoTake);
    return false;
  }
  const member = await core.member(guild, user);
  if (!member) {
    await setLeft(ctx, guild, user, Date.now());
    return true;
  }
  const result = await applyRoles(ctx, core, guild, user, level, mode, rewards, member.roles, alsoTake, DIRECT_ROLES);
  if (result.status === "busy" || result.status === "more") await healLater(ctx, core, guild, user, alsoTake);
  return result.status === "done";
}

export async function healMember(ctx: Ctx, core: LevelingCore, guild: string, user: string): Promise<void> {
  if (await core.raid.get(guild)) {
    await healLater(ctx, core, guild, user, [], RAID_WAIT_MS);
    return;
  }
  const member = await getMember(ctx, guild, user);
  if (!member || member.left_at) {
    await ctx.kv.delete(healKey(guild, user));
    return;
  }
  const take = await ctx.kv.get<string[]>(healKey(guild, user)) ?? [];
  try {
    const settings = await core.settings(guild);
    if (await syncMember(ctx, core, guild, user, member.level, settings.rewardMode, take)) {
      if (take.length) await ctx.kv.delete(healKey(guild, user));
    }
  } catch (error) {
    if (leftGuild(error)) {
      await ctx.kv.delete(healKey(guild, user));
      return;
    }
    if (!saysWait(error)) throw error;
    await healLater(ctx, core, guild, user);
  }
}
