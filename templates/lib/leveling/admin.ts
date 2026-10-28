// Staff's commands: change a member's XP (`level xp`), reset everyone's (with a confirm button), and set role rewards
// (`level level-reward`). Discord keeps both commands to staff (`requires` in index.ts); the confirm button is on a
// private reply only its staff member sees.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { COLORS, card, formatNumber, plural, privately, roleMention, userMention } from "../core/index.ts";
import type { LevelingCore } from "./settings.ts";
import { getMember, listRewards, resetMember, resetServer, setReward, setXp } from "./store.ts";
import { queueRewardChanges, syncMember } from "./rewards.ts";
import { levelFor } from "./xp.ts";

export const RESET_ALL = "leveling:reset-all";
const MAX_XP = 10_000_000;

export async function xpCommand(event: CommandEvent, ctx: Ctx, core: LevelingCore): Promise<void> {
  const guild = event.guild;
  if (!guild) {
    await ctx.reply(privately("XP is kept per server: use this in one."));
    return;
  }
  const action = String(event.options.action ?? "");
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const amount = typeof event.options.amount === "number" ? event.options.amount : null;
  if (action === "reset" && !member) {
    await ctx.reply(card({
      title: "Reset everyone's XP?", color: COLORS.bad, ephemeral: true,
      text: "Every member of this server goes back to level 0, and reward roles are taken back over the next minutes. This can't be undone.",
      rows: [{ type: "row", components: [{ type: "button", customId: RESET_ALL, label: "Reset everyone", style: "danger" }] }],
    }));
    return;
  }
  if (!member) {
    await ctx.reply(privately("Pick a member (Reset with nobody picked resets everyone)."));
    return;
  }
  if (event.resolved?.users?.[member]?.bot) {
    await ctx.reply(privately("Bots don't earn XP."));
    return;
  }
  if (action !== "reset" && (amount === null || !Number.isInteger(amount) || amount < 0 || amount > MAX_XP)) {
    await ctx.reply(privately(`amount: a whole number from 0 to ${formatNumber(MAX_XP)}.`));
    return;
  }
  const before = await getMember(ctx, guild, member);
  const had = before?.xp ?? 0;
  const given = amount ?? 0;
  const xp = action === "give" ? Math.min(MAX_XP, had + given) : action === "take" ? Math.max(0, had - given) : action === "set" ? given : 0;
  const level = levelFor(xp);
  if (action === "reset") await resetMember(ctx, guild, member);
  else await setXp(ctx, guild, member, event.resolved?.users?.[member]?.name ?? null, xp, level);
  const settings = await core.settings(guild);
  await syncMember(ctx, core, guild, member, before?.level ?? 0, level, settings.rewardMode);
  await ctx.reply(privately(`${userMention(member)} now has ${formatNumber(xp)} XP: level ${level}.`));
}

/** The confirm button of a reset of everyone. */
export async function resetAll(event: InteractionEvent, ctx: Ctx, core: LevelingCore): Promise<void> {
  const guild = event.guild;
  if (!guild) return;
  const settings = await core.settings(guild);
  const rewards = await listRewards(ctx, guild);
  // Their levels decide which roles to take back: read before they go.
  const roles = await queueRewardChanges(ctx, core, guild, rewards, rewards, settings.rewardMode, 0);
  const count = await resetServer(ctx, guild);
  const done = card({
    title: "XP reset", color: COLORS.good,
    text: `${plural(count, "member")} back to level 0.${roles ? ` Taking back ${plural(roles, "reward role")} over the next minutes.` : ""}`,
  });
  if (event.message) await ctx.discord.edit(event.message.id, done);
  else await ctx.reply({ ...done, ephemeral: true });
}

export async function rewardCommand(event: CommandEvent, ctx: Ctx, core: LevelingCore): Promise<void> {
  const guild = event.guild;
  if (!guild) {
    await ctx.reply(privately("Rewards are per server: use this in one."));
    return;
  }
  const level = Number(event.options.level);
  const role = typeof event.options.role === "string" ? event.options.role : null;
  if (!Number.isInteger(level) || level < 1 || level > 1_000) {
    await ctx.reply(privately("level: a whole number from 1 to 1,000."));
    return;
  }
  if (role === guild) {
    await ctx.reply(privately("@everyone has every member already: pick another role."));
    return;
  }
  const before = await listRewards(ctx, guild);
  const taken = before.find(reward => role !== null && reward.role_id === role && reward.level !== level);
  if (taken) {
    await ctx.reply(privately(`${roleMention(taken.role_id)} is level ${taken.level}'s reward already: remove that one first.`));
    return;
  }
  await setReward(ctx, guild, level, role);
  const after = await listRewards(ctx, guild);
  const settings = await core.settings(guild);
  // Members already past it get (or lose) it now, through the queue.
  const queued = await queueRewardChanges(ctx, core, guild, before, after, settings.rewardMode);
  const said = role ? `Members reaching level ${level} get ${roleMention(role)}.` : `Level ${level} gives no role now.`;
  await ctx.reply(privately(`${said}${queued ? ` Updating ${plural(queued, "role")} for members already past it, about 25 a minute.` : ""}`));
}
