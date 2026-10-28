// Earning XP: run for every message in the bot's channels, so it is kept cheap. A message costs one query here (after
// core's two for the whole event); with bonus or no-XP roles set, a query and a fetch of the member's roles, made only
// once their cooldown is over. A level-up adds a few: the level, its reward roles, the message, and
// `leveling:level-up` on the bus (economy pays for it; with no listener it costs nothing).
import type { Ctx, MessageEvent } from "camel-bots";
import { escapeMarkdown, fillTemplate, hasAnyRole, userMention } from "../core/index.ts";
import type { LevelingCore } from "./settings.ts";
import { addXp, onCooldown, setLevel } from "./store.ts";
import { syncMember } from "./rewards.ts";
import { levelFor, rollXp } from "./xp.ts";

export async function earnXp(event: MessageEvent, ctx: Ctx, core: LevelingCore): Promise<void> {
  const guild = event.guild;
  if (!guild) return;
  const settings = await core.settings(guild);
  if (settings.ignoredChannels.includes(event.channel)) return;
  const now = Date.now();
  let roles: string[] | undefined;
  if (settings.ignoredRoles.length || settings.bonusRoles.length) {
    if (await onCooldown(ctx, guild, event.user.id, now, settings.cooldown)) return;
    roles = (await ctx.discord.fetchMember(guild, event.user.id))?.roles ?? [];
    if (hasAnyRole(roles, settings.ignoredRoles)) return;
  }
  const multiplier = roles && hasAnyRole(roles, settings.bonusRoles) ? settings.bonusMultiplier : 1;
  const earned = await addXp(ctx, guild, event.user.id, event.user.name, rollXp(settings.xpMin, settings.xpMax, multiplier), now, settings.cooldown);
  if (!earned) return;
  const level = levelFor(earned.xp);
  if (level <= earned.level) return;

  // A new level: keep it, give its reward roles, and say so where the server chose.
  await setLevel(ctx, guild, event.user.id, level);
  await syncMember(ctx, core, guild, event.user.id, earned.level, level, settings.rewardMode, roles);
  await core.emit("leveling:level-up", { guild, user: event.user.id, name: event.user.name, level, from: earned.level });
  if (!settings.announce) return;
  const text = fillTemplate(settings.message, { user: userMention(event.user.id), name: escapeMarkdown(event.user.name), level });
  await core.post({ guild, channel: settings.channel ?? event.channel, purpose: "level-up" }, text);
}
