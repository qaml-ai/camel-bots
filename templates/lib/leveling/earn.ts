// Most messages cost one XP upsert after core's two queries. Role flags add a read, and refresh from Discord only
// after 15 minutes. Level-ups with rewards read real roles once, even without bonus or no-XP roles.
import type { Ctx, MessageEvent } from "camel-bots";
import { escapeMarkdown, fillTemplate, hasAnyRole, userMention } from "../core/index.ts";
import { ROLES_FRESH_MS } from "./config.ts";
import type { LevelingCore } from "./settings.ts";
import { addXp, listRewards, roleFlags, saveFlags, setLeft, setLevel } from "./store.ts";
import { syncMember } from "./rewards.ts";
import { noPings } from "./views.ts";
import { levelFor, rollXp } from "./xp.ts";

export async function earnXp(event: MessageEvent, ctx: Ctx, core: LevelingCore): Promise<void> {
  const guild = event.guild;
  if (!guild) return;
  const settings = await core.settings(guild);
  if (settings.ignoredChannels.includes(event.channel)) return;
  const now = Date.now();
  let bonus = false;
  if (settings.ignoredRoles.length || settings.bonusRoles.length) {
    const flags = await roleFlags(ctx, guild, event.user.id);
    if (flags && flags.last_at > now - settings.cooldown) return;
    if (flags && flags.roles_at > now - ROLES_FRESH_MS) {
      if (flags.no_xp) return;
      bonus = !!flags.bonus;
    } else {
      const member = await core.member(guild, event.user.id);
      if (!member) {
        await setLeft(ctx, guild, event.user.id, now);
        return;
      }
      const noXp = hasAnyRole(member.roles, settings.ignoredRoles);
      bonus = hasAnyRole(member.roles, settings.bonusRoles);
      await saveFlags(ctx, guild, event.user.id, now, noXp, bonus);
      if (noXp) return;
    }
  }
  const earned = await addXp(ctx, guild, event.user.id, event.user.name, rollXp(settings.xpMin, settings.xpMax, bonus ? settings.bonusMultiplier : 1), now, settings.cooldown);
  if (!earned) return;
  const level = levelFor(earned.xp);
  if (level < earned.level) await setLevel(ctx, guild, event.user.id, level);
  if (level <= earned.level) return;

  await setLevel(ctx, guild, event.user.id, level);
  await syncMember(ctx, core, guild, event.user.id, level, settings.rewardMode);
  await core.emit("leveling:level-up", { guild, user: event.user.id, name: event.user.name, level, from: earned.level });
  if (!settings.announce) return;
  if (settings.announceLevels === "five" && Math.floor(level / 5) === Math.floor(earned.level / 5)) return;
  if (settings.announceLevels === "rewards" && !(await listRewards(ctx, guild)).some(reward => reward.level > earned.level && reward.level <= level)) return;
  const text = fillTemplate(settings.message, { user: userMention(event.user.id), name: noPings(escapeMarkdown(event.user.name)), level });
  const channel = settings.channel ?? event.channel;
  const result = await core.post({ guild, channel, purpose: "level-up" }, text);
  if (!result.ok && result.problem === "busy") await core.queue.add(guild, "say", [{ channel, text }], "send");
}
