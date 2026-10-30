// Staff commands. Slash commands have requires; the reset button checks Manage Server again.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { COLORS, card, formatNumber, isBusy, plural, privately, roleMention, userMention } from "../core/index.ts";
import { MAX_REWARDS, MAX_XP, MIN_CALLS_LEFT, MIN_TIME_LEFT_MS, POWERS, RESET_BATCH, TEXT, WALK_ROLES_A_RUN, say } from "./config.ts";
import type { LevelingCore } from "./settings.ts";
import { cleanBatch, countXp, getMember, listRewards, setReward, setXp, zeroBatch } from "./store.ts";
import { saysWait, syncMember } from "./rewards.ts";
import { startWalk, type Walk } from "./walk.ts";
import { levelFor } from "./xp.ts";

export const RESET_ALL = "leveling:reset-all";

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
  if (action !== "reset" && (amount === null || !Number.isInteger(amount) || amount < 0 || amount > MAX_XP)) {
    return ctx.reply(privately(say(TEXT.badAmount, { max: formatNumber(MAX_XP) })));
  }
  const rewards = await listRewards(ctx, guild);
  if (rewards.length && !await core.raid.get(guild)) {
    try { await core.member(guild, member); }
    catch (error) {
      if (!saysWait(error)) throw error;
      return ctx.reply(privately(TEXT.busy));
    }
  }
  const before = await getMember(ctx, guild, member);
  const had = before?.xp ?? 0, given = amount ?? 0;
  const xp = action === "give" ? Math.min(MAX_XP, had + given) : action === "take" ? Math.max(0, had - given) : action === "set" ? given : 0;
  const level = levelFor(xp);
  // Keep a zero row: a deferred removal still needs their current level when its heal timer fires.
  await setXp(ctx, guild, member, event.resolved?.users?.[member]?.name ?? null, xp, level);
  const settings = await core.settings(guild);
  const take = action === "reset" || level < (before?.level ?? 0)
    ? rewards.filter(reward => reward.level > level).map(reward => reward.role_id) : [];
  await syncMember(ctx, core, guild, member, level, settings.rewardMode, take);
  await ctx.reply(privately(say(TEXT.xpResult, { user: userMention(member), xp: formatNumber(xp), level })));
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
  const count = await countXp(ctx, guild);
  if (!count) return ctx.reply(privately(TEXT.nobodyToReset));
  const rewards = await listRewards(ctx, guild);
  const pending = await ctx.kv.get<Walk>(`leveling:walk:${guild}`);
  // A removed reward can still be held while its walk waits. Keep those members until it takes the role back.
  const taking = rewards.length || pending?.take.length;
  if (core.callsLeft() >= MIN_CALLS_LEFT && core.timeLeft() >= MIN_TIME_LEFT_MS) await zeroBatch(ctx, guild);
  const remaining = await countXp(ctx, guild);
  if (remaining || taking) {
    await startWalk(ctx, core, guild, { reset: true, from: rewards[0]?.level ?? pending?.from ?? 0, take: rewards.map(reward => reward.role_id) });
  } else if (await cleanBatch(ctx, guild) === RESET_BATCH) {
    await startWalk(ctx, core, guild, { reset: true, from: 0, take: [] });
  }
  // A timer cannot edit this ephemeral reply. Say only what has happened in this event, and edit last.
  const text = say(remaining ? TEXT.resetGoing : TEXT.resetDone, { members: plural(count, TEXT.member) });
  const done = card({ title: TEXT.resetDoneTitle, color: COLORS.good, text: text + (taking ? ` ${say(TEXT.resetRoles, { rate: WALK_ROLES_A_RUN })}` : "") });
  if (event.message) await ctx.discord.edit(event.message.id, done);
  else await ctx.reply({ ...done, ephemeral: true });
}

/** One role list and the same hierarchy and gate checks as welcome's picks. */
async function checkReward(ctx: Ctx, core: LevelingCore, guild: string, asker: string, id: string): Promise<{ name: string; problem: string | null }> {
  const roles = await ctx.discord.listRoles(guild);
  const owner = (await ctx.discord.getServer(guild)).owner === asker;
  const held = owner ? [] : (await core.member(guild, asker))?.roles ?? [];
  const top = Math.max(0, ...roles.filter(role => held.includes(role.id)).map(role => role.position));
  const staff = await core.staffRoles(guild);
  const verified = await core.module("verification")?.verifiedRole(guild);
  const role = roles.find(role => role.id === id);
  const problem = !role ? TEXT.roleMissing
    : role.managed ? TEXT.managedRole
    : !owner && role.position >= top ? TEXT.belowYours
    : role.permissions.some(permission => POWERS.includes(permission)) ? TEXT.powersRole
    : staff.includes(id) ? TEXT.staffRole
    : verified === id ? TEXT.verifiedRole : null;
  return { name: role?.name ?? "", problem: problem && say(problem, { role: roleMention(id) }) };
}

export async function rewardCommand(event: CommandEvent, ctx: Ctx, core: LevelingCore) {
  const guild = event.guild;
  if (!guild) return ctx.reply(privately(TEXT.noGuildRewards));
  const level = Number(event.options.level);
  const role = typeof event.options.role === "string" ? event.options.role : null;
  if (!Number.isInteger(level) || level < 1 || level > 1_000) return ctx.reply(privately(TEXT.badLevel));
  if (role === guild) return ctx.reply(privately(TEXT.everyoneRole));
  const before = await listRewards(ctx, guild);
  const taken = before.find(reward => role !== null && reward.role_id === role && reward.level !== level);
  if (taken) return ctx.reply(privately(say(TEXT.rewardTaken, { role: roleMention(taken.role_id), level: taken.level })));
  if (role && before.length >= MAX_REWARDS && !before.some(reward => reward.level === level)) {
    return ctx.reply(privately(say(TEXT.tooManyRewards, { max: MAX_REWARDS })));
  }
  const replaced = before.find(reward => reward.level === level && reward.role_id !== role);
  if (replaced) {
    try {
      const roles = await ctx.discord.listRoles(guild);
      if ((await ctx.discord.getServer(guild)).owner !== event.user.id) {
        const held = (await core.member(guild, event.user.id))?.roles ?? [];
        const top = Math.max(0, ...roles.filter(one => held.includes(one.id)).map(one => one.position));
        const was = roles.find(one => one.id === replaced.role_id);
        if (was && was.position >= top) return ctx.reply(privately(TEXT.belowYoursOld));
      }
    } catch (error) {
      if (!isBusy(error)) throw error;
      return ctx.reply(privately(TEXT.busy));
    }
  }
  let name = "";
  if (role) {
    try {
      const checked = await checkReward(ctx, core, guild, event.user.id, role);
      if (checked.problem) return ctx.reply(privately(checked.problem));
      name = checked.name;
    } catch (error) {
      if (!isBusy(error)) throw error;
      return ctx.reply(privately(TEXT.busy));
    }
  }
  await setReward(ctx, guild, level, role, name);
  const old = before.find(reward => reward.level === level);
  const changed = (old?.role_id ?? null) !== role;
  if (changed) await startWalk(ctx, core, guild, { from: level, take: old ? [old.role_id] : [] });
  const said = say(role ? TEXT.rewardSet : TEXT.rewardCleared, { level, role: role ? roleMention(role) : "" });
  await ctx.reply(privately(said + (changed ? ` ${say(TEXT.rewardWalk, { rate: WALK_ROLES_A_RUN })}` : "")));
}
