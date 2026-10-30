// Real roles decide each change. A level-up does a few now; timers heal the rest. Bulk work lives in walk.ts.
import type { Ctx } from "camel-bots";
import { classifyRefusal, errorText, isBusy, roleMention } from "../core/index.ts";
import { DIRECT_ROLES, HEAL_MS, MIN_CALLS_LEFT, MIN_TIME_LEFT_MS, RAID_WAIT_MS, TEXT, say } from "./config.ts";
import type { LevelingCore, RewardMode } from "./settings.ts";
import { getMember, listRewards, setLeft, setReward, type Reward } from "./store.ts";

type Outcome = "done" | "busy" | "gone" | "refused" | "left";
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

export async function roleProblem(ctx: Ctx, core: LevelingCore, guild: string, text: string): Promise<void> {
  await core.problem(guild, "level-roles", text);
  await ctx.kv.set(problemKey(guild), true);
}

/** No problem write on an ordinary successful level-up. */
async function clearProblem(ctx: Ctx, core: LevelingCore, guild: string): Promise<void> {
  if (!await ctx.kv.get(problemKey(guild))) return;
  await core.problem(guild, "level-roles", null);
  await ctx.kv.delete(problemKey(guild));
}

async function changeRole(ctx: Ctx, core: LevelingCore, guild: string, user: string, role: string, add: boolean): Promise<Outcome> {
  try {
    if (add) await ctx.discord.addRole(guild, user, role, { reason: TEXT.giveReason });
    else await ctx.discord.removeRole(guild, user, role, { reason: TEXT.takeReason });
    return "done";
  } catch (error) {
    const said = errorText(error);
    if (isBusy(error) || classifyRefusal(said) === "busy") return "busy";
    if (/isn't a member/i.test(said)) {
      await setLeft(ctx, guild, user, Date.now());
      return "left";
    }
    if (/role isn't in this server|Unknown Role|\(10011\)/i.test(said)) return "gone";
    core.log(`couldn't ${add ? "give" : "take"} role ${role}: ${said}`);
    await roleProblem(ctx, core, guild, say(add ? TEXT.cantGive : TEXT.cantTake, { role: roleMention(role) }));
    return "refused";
  }
}

/** Shared by the direct path and the walk. Give first; a refused or busy give leaves the old reward in place. */
export async function applyRoles(ctx: Ctx, core: LevelingCore, guild: string, user: string, level: number, mode: RewardMode,
  rewards: Reward[], roles: readonly string[], alsoTake: readonly string[], limit: number,
): Promise<{ status: "done" | "busy" | "more" | "refused"; changed: number }> {
  let held = [...roles], changed = 0, cleared = false;
  while (true) {
    const { give, take } = roleChanges(rewards, level, mode, held, alsoTake);
    const role = give[0] ?? take[0];
    if (!role) return { status: "done", changed };
    if (changed >= limit || core.callsLeft() < MIN_CALLS_LEFT || core.timeLeft() < MIN_TIME_LEFT_MS) return { status: "more", changed };
    const add = give.length > 0;
    const result = await changeRole(ctx, core, guild, user, role, add);
    changed++;
    if (result === "busy" || result === "refused") return { status: result, changed };
    if (result === "left") return { status: "done", changed };
    if (result === "gone") {
      const reward = rewards.find(one => one.role_id === role);
      if (reward) {
        await setReward(ctx, guild, reward.level, null);
        rewards.splice(rewards.indexOf(reward), 1);
        await roleProblem(ctx, core, guild, say(TEXT.rewardGone, { level: reward.level }));
      }
      held = held.filter(id => id !== role);
    } else {
      held = add ? [...held, role] : held.filter(id => id !== role);
      if (!cleared) {
        await clearProblem(ctx, core, guild);
        cleared = true;
      }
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
  if (!member || member.left_at) return;
  const take = await ctx.kv.get<string[]>(healKey(guild, user)) ?? [];
  try {
    const settings = await core.settings(guild);
    if (await syncMember(ctx, core, guild, user, member.level, settings.rewardMode, take)) {
      if (take.length) await ctx.kv.delete(healKey(guild, user));
    }
  } catch (error) {
    if (!isBusy(error)) throw error;
    await healLater(ctx, core, guild, user);
  }
}
