// Role rewards: a role for reaching a level. In "stack" mode members keep every reward they earned; in "replace" mode
// only the highest. A level-up changes one member's roles at once; a change for many (a new reward, a reset) goes
// through the queue, one job per role given or taken, at the moderation cap (Discord's and camel's 30 a minute).
import type { Ctx } from "camel-bots";
import { errorText, roleMention, type Job } from "../core/index.ts";
import type { LevelingCore, RewardMode } from "./settings.ts";
import { listRewards, membersFrom, type Reward } from "./store.ts";

/** A role given or taken, as a queued job's data. */
type RoleJob = { user: string; role: string; add: boolean };

/** The reward roles a member at `level` has, by mode. */
export function rolesFor(rewards: readonly Reward[], level: number, mode: RewardMode): string[] {
  const earned = rewards.filter(reward => reward.level <= level).sort((a, b) => a.level - b.level);
  if (!earned.length) return [];
  return mode === "stack" ? earned.map(reward => reward.role_id) : [earned[earned.length - 1]!.role_id];
}

/**
 * What changes for a member going from `from` (with `before`'s rewards) to `to` (with `after`'s). With their roles
 * known (`roles`, from fetchMember) it compares with what they really have; else with what `from` earned them.
 */
export function roleChanges(before: readonly Reward[], after: readonly Reward[], from: number, to: number, mode: RewardMode, roles?: readonly string[]): { give: string[]; take: string[] } {
  const rewardRoles = new Set([...before, ...after].map(reward => reward.role_id));
  const want = new Set(rolesFor(after, to, mode));
  const had = new Set(roles ? roles.filter(role => rewardRoles.has(role)) : rolesFor(before, from, mode));
  return { give: [...want].filter(role => !had.has(role)), take: [...had].filter(role => !want.has(role)) };
}

/** Give and take one member's reward roles for going from level `from` to `to`, now. */
export async function syncMember(ctx: Ctx, core: LevelingCore, guild: string, user: string, from: number, to: number, mode: RewardMode, roles?: readonly string[]): Promise<void> {
  const rewards = await listRewards(ctx, guild);
  if (!rewards.length) return;
  const { give, take } = roleChanges(rewards, rewards, from, to, mode, roles);
  const later: RoleJob[] = [];
  for (const role of give) if ((await changeRole(ctx, core, guild, { user, role, add: true })) === "busy") later.push({ user, role, add: true });
  for (const role of take) if ((await changeRole(ctx, core, guild, { user, role, add: false })) === "busy") later.push({ user, role, add: false });
  if (later.length) await core.queue.add(guild, "role", later, "moderation");
}

/**
 * Queue the role changes for everyone a change of rewards touches (or, with `toLevel`, everyone going to that level:
 * 0 for a reset). How many roles will be given or taken.
 */
export async function queueRewardChanges(ctx: Ctx, core: LevelingCore, guild: string, before: readonly Reward[], after: readonly Reward[], mode: RewardMode, toLevel?: number): Promise<number> {
  const levels = [...before, ...after].map(reward => reward.level);
  if (!levels.length) return 0;
  const jobs: RoleJob[] = [];
  for (const member of await membersFrom(ctx, guild, Math.min(...levels))) {
    const { give, take } = roleChanges(before, after, member.level, toLevel ?? member.level, mode);
    for (const role of give) jobs.push({ user: member.user_id, role, add: true });
    for (const role of take) jobs.push({ user: member.user_id, role, add: false });
  }
  return core.queue.add(guild, "role", jobs, "moderation");
}

/** A queued role change. A cap reached throws, so the queue waits and tries it again. */
export async function roleJob(job: Job, ctx: Ctx, core: LevelingCore): Promise<void> {
  const data = job.data as RoleJob;
  if ((await changeRole(ctx, core, job.guild, data)) === "busy") throw new Error("slow down: the moderation cap");
}

/**
 * Give or take one role. Someone who left needs nothing; a refusal (the bot's role below the reward's, a missing
 * permission) is shown in /settings, as retrying won't fix it; a cap reached is "busy", for the queue.
 */
async function changeRole(ctx: Ctx, core: LevelingCore, guild: string, change: RoleJob): Promise<"done" | "busy"> {
  const reason = change.add ? "Leveling: level reward" : "Leveling: reward no longer earned";
  try {
    if (change.add) await ctx.discord.addRole(guild, change.user, change.role, { reason });
    else await ctx.discord.removeRole(guild, change.user, change.role, { reason });
  } catch (error) {
    const said = errorText(error);
    if (/slow down|rate.?limit/i.test(said)) return "busy";
    if (/isn't a member/.test(said)) return "done";
    core.log(`couldn't ${change.add ? "give" : "take"} role ${change.role}: ${said}`);
    await core.problem(guild, "level-roles", `Couldn't ${change.add ? "give" : "take back"} ${roleMention(change.role)}: the bot's role must be above it, with Manage Roles. ${said}`);
  }
  return "done";
}
