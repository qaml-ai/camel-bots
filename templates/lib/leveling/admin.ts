// Staff commands. Slash commands have requires; the reset button checks Manage Server again. The plain functions
// (changeXp, resetEveryone, setLevelReward) are what the commands and the dashboard's methods both call.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { COLORS, card, formatNumber, isBusy, plural, privately, roleMention, userMention } from "../core/index.ts";
import { MAX_REWARDS, MAX_XP, MIN_CALLS_LEFT, MIN_TIME_LEFT_MS, POWERS, RESET_BATCH, TEXT, WALK_ROLES_A_RUN, say } from "./config.ts";
import type { LevelingCore } from "./settings.ts";
import { cleanBatch, countXp, getMember, listRewards, setReward, setXp, zeroBatch } from "./store.ts";
import { forgetRefused, saysWait, syncMember } from "./rewards.ts";
import { startWalk, type Walk } from "./walk.ts";
import { levelFor } from "./xp.ts";

export const RESET_ALL = "leveling:reset-all";

export type XpChange = { ok: true; xp: number; level: number } | { ok: false; problem: "badAmount" | "busy" };

/**
 * Give, take, set or reset one member's XP (`action` as /xp takes it: anything else sets 0), and their reward roles to
 * match. `name` is theirs when known, kept on their row.
 */
export async function changeXp(ctx: Ctx, core: LevelingCore, guild: string, member: string, action: string, amount: number | null, name: string | null): Promise<XpChange> {
  if (action !== "reset" && (amount === null || !Number.isInteger(amount) || amount < 0 || amount > MAX_XP)) return { ok: false, problem: "badAmount" };
  const rewards = await listRewards(ctx, guild);
  if (rewards.length && !await core.raid.get(guild)) {
    try { await core.member(guild, member); }
    catch (error) {
      if (!saysWait(error)) throw error;
      return { ok: false, problem: "busy" };
    }
  }
  const before = await getMember(ctx, guild, member);
  const had = before?.xp ?? 0, given = amount ?? 0;
  const xp = action === "give" ? Math.min(MAX_XP, had + given) : action === "take" ? Math.max(0, had - given) : action === "set" ? given : 0;
  const level = levelFor(xp);
  // Keep a zero row: a deferred removal still needs their current level when its heal timer fires.
  await setXp(ctx, guild, member, name, xp, level);
  const settings = await core.settings(guild);
  const take = action === "reset" || level < (before?.level ?? 0)
    ? rewards.filter(reward => reward.level > level).map(reward => reward.role_id) : [];
  await syncMember(ctx, core, guild, member, level, settings.rewardMode, take);
  return { ok: true, xp, level };
}

export async function xpCommand(event: CommandEvent, ctx: Ctx, core: LevelingCore) {
  const guild = event.guild;
  if (!guild) return ctx.reply(privately(TEXT.noGuildXp));
  const action = String(event.options.action ?? "");
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const amount = typeof event.options.amount === "number" ? event.options.amount : null;
  if (action === "reset" && !member) {
    await ctx.reply(card({
      title: TEXT.resetTitle, color: COLORS.bad, ephemeral: true, text: TEXT.resetText,
      rows: [{ type: "row", components: [{ type: "button", customId: RESET_ALL, label: TEXT.resetButton, style: "danger" }] }],
    }));
    return;
  }
  if (!member) return ctx.reply(privately(TEXT.pickMember));
  if (event.resolved?.users?.[member]?.bot) return ctx.reply(privately(TEXT.botsNoXp));
  const result = await changeXp(ctx, core, guild, member, action, amount, event.resolved?.users?.[member]?.name ?? null);
  if (!result.ok) return ctx.reply(privately(result.problem === "busy" ? TEXT.busy : say(TEXT.badAmount, { max: formatNumber(MAX_XP) })));
  await ctx.reply(privately(say(TEXT.xpResult, { user: userMention(member), xp: formatNumber(result.xp), level: result.level })));
}

/** What a server reset did in this event: how many had XP, how many still do (zeroing goes on), and whether roles come off. */
export type ResetDone = { count: number; remaining: number; taking: boolean };

/** Everyone back to level 0: one batch now, the rest and the reward roles by the walk. Null when nobody had XP. */
export async function resetEveryone(ctx: Ctx, core: LevelingCore, guild: string): Promise<ResetDone | null> {
  const count = await countXp(ctx, guild);
  if (!count) return null;
  const rewards = await listRewards(ctx, guild);
  const pending = await ctx.kv.get<Walk>(`leveling:walk:${guild}`);
  // A removed reward can still be held while its walk waits. Keep those members until it takes the role back.
  const taking = Boolean(rewards.length || pending?.take.length);
  if (core.callsLeft() >= MIN_CALLS_LEFT && core.timeLeft() >= MIN_TIME_LEFT_MS) await zeroBatch(ctx, guild);
  const remaining = await countXp(ctx, guild);
  if (remaining || taking) {
    await startWalk(ctx, core, guild, { reset: true, from: rewards[0]?.level ?? pending?.from ?? 0, take: rewards.map(reward => reward.role_id) });
  } else if (await cleanBatch(ctx, guild) === RESET_BATCH) {
    await startWalk(ctx, core, guild, { reset: true, from: 0, take: [] });
  }
  return { count, remaining, taking };
}

/** What a reset did, in words: the card's, and the page's (they hold no mention). */
export function resetWords(done: ResetDone): string {
  const text = say(done.remaining ? TEXT.resetGoing : TEXT.resetDone, { members: plural(done.count, TEXT.member) });
  return text + (done.taking ? ` ${say(TEXT.resetRoles, { rate: WALK_ROLES_A_RUN })}` : "");
}

export async function resetAll(event: InteractionEvent, ctx: Ctx, core: LevelingCore) {
  const guild = event.guild;
  if (!guild) return;
  try {
    if (!((await ctx.discord.memberPermissions(guild, event.user.id)) ?? []).includes("manageServer")) {
      return ctx.reply(privately(TEXT.onlyManageServer));
    }
  } catch (error) {
    if (!saysWait(error)) throw error;
    return ctx.reply(privately(TEXT.busy));
  }
  const done = await resetEveryone(ctx, core, guild);
  if (!done) return ctx.reply(privately(TEXT.nobodyToReset));
  // A timer cannot edit this ephemeral reply. Say only what has happened in this event, and edit last.
  const reply = card({ title: TEXT.resetDoneTitle, color: COLORS.good, text: resetWords(done) });
  if (event.message) await ctx.discord.edit(event.message.id, reply);
  else await ctx.reply({ ...reply, ephemeral: true });
}

/** Why a role can't be a reward, as TEXT names each (its words take the role). */
export type RoleProblem = "roleMissing" | "managedRole" | "aboveBot" | "belowYours" | "powersRole" | "staffRole" | "verifiedRole";

/**
 * One role list and the same hierarchy and gate checks as welcome's picks, and the bot's own role read as economy's
 * roleProblem reads it (ctx.discord.botRole): a role at or above it is one Discord would refuse to give.
 */
async function checkReward(ctx: Ctx, core: LevelingCore, guild: string, asker: string, id: string): Promise<{ name: string; problem: RoleProblem | null }> {
  const roles = await ctx.discord.listRoles(guild);
  const owner = (await ctx.discord.getServer(guild)).owner === asker;
  const held = owner ? [] : (await core.member(guild, asker))?.roles ?? [];
  const top = Math.max(0, ...roles.filter(role => held.includes(role.id)).map(role => role.position));
  const staff = await core.staffRoles(guild);
  const verified = await core.module("verification")?.verifiedRole(guild);
  const role = roles.find(role => role.id === id);
  const mine = role && !role.managed ? await ctx.discord.botRole(guild).catch(() => null) : null;
  const problem: RoleProblem | null = !role ? "roleMissing"
    : role.managed ? "managedRole"
    : mine && role.position >= mine.position ? "aboveBot"
    : !owner && role.position >= top ? "belowYours"
    : role.permissions.some(permission => POWERS.includes(permission)) ? "powersRole"
    : staff.includes(id) ? "staffRole"
    : verified === id ? "verifiedRole" : null;
  return { name: role?.name ?? "", problem };
}

/**
 * A reward change, done or why not. `name` is the role's name in Discord (a set, or the role a refusal is about), or
 * the stored name of the reward that already has the role (`rewardTaken`).
 */
export type RewardChange =
  | { ok: true; level: number; role: string | null; name: string; changed: boolean }
  | { ok: false; problem: "badLevel" | "everyoneRole" | "tooManyRewards" | "belowYoursOld" | "busy" }
  | { ok: false; problem: "rewardTaken"; role: string; name: string; level: number }
  | { ok: false; problem: RoleProblem; role: string; name: string };

/** Give `role` at `level`, or no role (null), as `asker` may: every check /level-reward makes, then the walk. */
export async function setLevelReward(ctx: Ctx, core: LevelingCore, guild: string, asker: string, level: number, role: string | null): Promise<RewardChange> {
  if (!Number.isInteger(level) || level < 1 || level > 1_000) return { ok: false, problem: "badLevel" };
  if (role === guild) return { ok: false, problem: "everyoneRole" };
  const before = await listRewards(ctx, guild);
  const taken = before.find(reward => role !== null && reward.role_id === role && reward.level !== level);
  if (taken) return { ok: false, problem: "rewardTaken", role: taken.role_id, name: taken.role_name, level: taken.level };
  if (role && before.length >= MAX_REWARDS && !before.some(reward => reward.level === level)) return { ok: false, problem: "tooManyRewards" };
  const replaced = before.find(reward => reward.level === level && reward.role_id !== role);
  if (replaced) {
    try {
      const roles = await ctx.discord.listRoles(guild);
      if ((await ctx.discord.getServer(guild)).owner !== asker) {
        const held = (await core.member(guild, asker))?.roles ?? [];
        const top = Math.max(0, ...roles.filter(one => held.includes(one.id)).map(one => one.position));
        const was = roles.find(one => one.id === replaced.role_id);
        if (was && was.position >= top) return { ok: false, problem: "belowYoursOld" };
      }
    } catch (error) {
      if (!isBusy(error)) throw error;
      return { ok: false, problem: "busy" };
    }
  }
  let name = "";
  if (role) {
    try {
      const checked = await checkReward(ctx, core, guild, asker, role);
      if (checked.problem) return { ok: false, problem: checked.problem, role, name: checked.name };
      name = checked.name;
    } catch (error) {
      if (!isBusy(error)) throw error;
      return { ok: false, problem: "busy" };
    }
  }
  await setReward(ctx, guild, level, role, name);
  const old = before.find(reward => reward.level === level);
  const changed = (old?.role_id ?? null) !== role;
  if (changed) {
    // A changed reward asks Discord for its roles again, even one it refused in the last 10 minutes.
    await forgetRefused(ctx, guild, [role, old?.role_id].filter((id): id is string => Boolean(id)));
    await startWalk(ctx, core, guild, { from: level, take: old ? [old.role_id] : [] });
  }
  return { ok: true, level, role, name, changed };
}

/** A refused reward change in the card's words. */
function rewardRefusal(result: Exclude<RewardChange, { ok: true }>): string {
  switch (result.problem) {
    case "badLevel": return TEXT.badLevel;
    case "everyoneRole": return TEXT.everyoneRole;
    case "tooManyRewards": return say(TEXT.tooManyRewards, { max: MAX_REWARDS });
    case "belowYoursOld": return TEXT.belowYoursOld;
    case "busy": return TEXT.busy;
    case "rewardTaken": return say(TEXT.rewardTaken, { role: roleMention(result.role), level: result.level });
    default: return say(TEXT[result.problem], { role: roleMention(result.role) });
  }
}

export async function rewardCommand(event: CommandEvent, ctx: Ctx, core: LevelingCore) {
  const guild = event.guild;
  if (!guild) return ctx.reply(privately(TEXT.noGuildRewards));
  const level = Number(event.options.level);
  const role = typeof event.options.role === "string" ? event.options.role : null;
  const result = await setLevelReward(ctx, core, guild, event.user.id, level, role);
  if (!result.ok) return ctx.reply(privately(rewardRefusal(result)));
  const said = say(role ? TEXT.rewardSet : TEXT.rewardCleared, { level, role: role ? roleMention(role) : "" });
  await ctx.reply(privately(said + (result.changed ? ` ${say(TEXT.rewardWalk, { rate: WALK_ROLES_A_RUN })}` : "")));
}
