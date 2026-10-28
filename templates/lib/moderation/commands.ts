// Staff's commands (group `mod`), each kept to its Discord permission by `requires` (index.ts) and answered privately.
// One on a member checks the moderator may (mayActOn: not themselves, not the owner, only below their own role), does
// it with the reason in the server's audit log, tells the member by DM (when the server wants), answers, and logs it.
import type { CommandEvent, Ctx, FetchedMessage } from "camel-bots";
import { COLORS, card, errorText, escapeMarkdown, fillTemplate, fitText, formatDuration, parseDuration, plural, privately, timestamp, userMention } from "../core/index.ts";
import { MESSAGES, NO_REASON } from "./config.ts";
import type { ModerationCore, ModerationSettings } from "./settings.ts";
import { clearWarnings, countActive, listActive, removeWarning } from "./store.ts";
import { activeSince, stepText, strike, strikeNote } from "./strikes.ts";
import { auditReason, mayActOn, punish, refusalText, serverName, tell, type Person, type Punishment } from "./actions.ts";
import { modLog } from "./log.ts";

/** Discord's longest timeout. */
const MAX_TIMEOUT_MS = 28 * 86_400_000;
/** Discord bulk-deletes only messages under 14 days old (a minute kept spare). */
const BULK_DELETE_MS = 14 * 86_400_000 - 60_000;

export type CommandHandler = (event: CommandEvent, ctx: Ctx, core: ModerationCore) => Promise<void>;

/** The member a command names (its `member` option), with their name when Discord gave it. */
function memberOf(event: CommandEvent): Person | null {
  const id = typeof event.options.member === "string" ? event.options.member : null;
  return id ? { id, name: event.resolved?.users?.[id]?.name ?? "that member" } : null;
}

function moderatorOf(event: CommandEvent): Person {
  return { id: event.user.id, name: event.user.name };
}

function reasonOf(event: CommandEvent): string {
  return (typeof event.options.reason === "string" ? event.options.reason.trim() : "") || NO_REASON;
}

/**
 * What a command on a member starts with: a server, the member, and (given `verb`) that the moderator may do it to
 * them. Null once it has answered why not.
 */
async function begin(event: CommandEvent, ctx: Ctx, core: ModerationCore, verb?: string): Promise<{ guild: string; member: Person; settings: ModerationSettings } | null> {
  const guild = event.guild;
  const member = memberOf(event);
  if (!guild || !member) {
    await ctx.reply(privately(guild ? "Pick a member." : "Moderation is per server: use this in one."));
    return null;
  }
  const refused = verb ? await mayActOn(ctx, guild, event.user.id, member.id, verb) : null;
  if (refused) {
    await ctx.reply(privately(refused));
    return null;
  }
  return { guild, member, settings: await core.settings(guild) };
}

export const warnCommand: CommandHandler = async (event, ctx, core) => {
  if (event.resolved?.users?.[String(event.options.member)]?.bot) {
    await ctx.reply(privately("Bots don't get warnings."));
    return;
  }
  const started = await begin(event, ctx, core, "warn");
  if (!started) return;
  const { guild, member, settings } = started;
  const reason = reasonOf(event);
  const by = moderatorOf(event);
  const struck = await strike(ctx, core, guild, settings, { member, by, reason, rule: "" });
  const step = !struck.step ? "" : struck.refused
    ? ` At ${plural(struck.active, "warning")} they'd be ${stepText(struck.step)}, but: ${struck.refused}`
    : ` At ${plural(struck.active, "warning")}: ${stepText(struck.step)}.`;
  await ctx.reply(privately(`Warned ${userMention(member.id)}: warning #${struck.number}, ${plural(struck.active, "active warning")}.${step}`));
  await modLog(core, guild, settings.logChannel, { title: "Warned", color: COLORS.warn, member, by, reason, notes: [strikeNote(struck)] });
};

export const warningsCommand: CommandHandler = async (event, ctx, core) => {
  const started = await begin(event, ctx, core);
  if (!started) return;
  const { guild, member, settings } = started;
  const since = activeSince(settings);
  const total = await countActive(ctx, guild, member.id, since);
  if (!total) {
    await ctx.reply(privately(`${userMention(member.id)} has no active warnings.`));
    return;
  }
  const shown = await listActive(ctx, guild, member.id, since);
  const lines = shown.map(warning => `**#${warning.id}** ${timestamp(warning.at)} · ${warning.moderator_id ? userMention(warning.moderator_id) : "Automod"}: ${fitText(warning.reason, 150)}`);
  if (total > shown.length) lines.push(`-# and ${plural(total - shown.length, "older one")}`);
  const lasts = settings.warnExpiry ? `Warnings last ${formatDuration(settings.warnExpiry)}.` : "Warnings never expire.";
  await ctx.reply(card({ title: `${escapeMarkdown(member.name)}: ${plural(total, "active warning")}`, text: lines.join("\n"), footer: `${lasts} \`mod unwarn\` removes one.`, ephemeral: true }));
};

export const unwarnCommand: CommandHandler = async (event, ctx, core) => {
  const started = await begin(event, ctx, core, "unwarn");
  if (!started) return;
  const { guild, member, settings } = started;
  const number = typeof event.options.number === "number" ? event.options.number : null;
  const removed = number === null ? await clearWarnings(ctx, guild, member.id) : Number(await removeWarning(ctx, guild, member.id, number));
  if (!removed) {
    await ctx.reply(privately(number === null ? `${userMention(member.id)} has no warnings.` : `${userMention(member.id)} has no warning #${number}: \`mod warnings\` lists theirs.`));
    return;
  }
  const said = number === null ? `${plural(removed, "warning")} removed` : `Warning #${number} removed`;
  await ctx.reply(privately(`${said} from ${userMention(member.id)}.`));
  await modLog(core, guild, settings.logChannel, { title: said, color: COLORS.good, member, by: moderatorOf(event), reason: NO_REASON });
};

export const timeoutCommand: CommandHandler = async (event, ctx, core) => {
  const ms = parseDuration(String(event.options.duration ?? ""));
  if (ms === null || ms > MAX_TIMEOUT_MS) {
    await ctx.reply(privately("duration: a time like 10m, 2h or 1d, 28d at most (0 lifts a timeout)."));
    return;
  }
  const started = await begin(event, ctx, core, "time out");
  if (!started) return;
  const { guild, member, settings } = started;
  const reason = reasonOf(event);
  const by = moderatorOf(event);
  const what: Punishment = ms === 0 ? { action: "untimeout" } : { action: "timeout", ms };
  const refused = await punish(ctx, guild, member, what, auditReason(reason, by));
  if (refused) {
    await ctx.reply(privately(refused));
    return;
  }
  if (ms && settings.dmMembers) await tell(ctx, member.id, fillTemplate(MESSAGES.timedOut, { server: await serverName(ctx, guild), reason, duration: formatDuration(ms) }));
  await ctx.reply(privately(ms ? `Timed out ${userMention(member.id)} for ${formatDuration(ms)}.` : `Lifted ${userMention(member.id)}'s timeout.`));
  await modLog(core, guild, settings.logChannel, { title: ms ? `Timed out for ${formatDuration(ms)}` : "Timeout lifted", color: ms ? COLORS.warn : COLORS.good, member, by, reason });
};

export const kickCommand: CommandHandler = async (event, ctx, core) => {
  const started = await begin(event, ctx, core, "kick");
  if (!started) return;
  const { guild, member, settings } = started;
  const reason = reasonOf(event);
  const by = moderatorOf(event);
  // Told first: once they're out they share no server with the bot, and Discord won't deliver the DM.
  if (settings.dmMembers) await tell(ctx, member.id, fillTemplate(MESSAGES.kicked, { server: await serverName(ctx, guild), reason }));
  const refused = await punish(ctx, guild, member, { action: "kick" }, auditReason(reason, by));
  if (refused) {
    await ctx.reply(privately(refused));
    return;
  }
  await ctx.reply(privately(`Kicked ${userMention(member.id)}.`));
  await modLog(core, guild, settings.logChannel, { title: "Kicked", color: COLORS.bad, member, by, reason });
};

export const banCommand: CommandHandler = async (event, ctx, core) => {
  const days = event.options.days === undefined ? 0 : Number(event.options.days);
  if (!Number.isInteger(days) || days < 0 || days > 7) {
    await ctx.reply(privately("days: a whole number from 0 to 7."));
    return;
  }
  const started = await begin(event, ctx, core, "ban");
  if (!started) return;
  const { guild, member, settings } = started;
  const reason = reasonOf(event);
  const by = moderatorOf(event);
  if (settings.dmMembers) await tell(ctx, member.id, fillTemplate(MESSAGES.banned, { server: await serverName(ctx, guild), reason }));
  const refused = await punish(ctx, guild, member, { action: "ban", deleteDays: days }, auditReason(reason, by));
  if (refused) {
    await ctx.reply(privately(refused));
    return;
  }
  const deleted = days ? `, deleting their messages of the last ${plural(days, "day")}` : "";
  await ctx.reply(privately(`Banned ${userMention(member.id)}${deleted}.`));
  await modLog(core, guild, settings.logChannel, { title: "Banned", color: COLORS.bad, member, by, reason, ...(days ? { notes: [`Their messages of the last ${plural(days, "day")} deleted`] } : {}) });
};

export const unbanCommand: CommandHandler = async (event, ctx, core) => {
  const started = await begin(event, ctx, core);
  if (!started) return;
  const { guild, member, settings } = started;
  const reason = reasonOf(event);
  const by = moderatorOf(event);
  const refused = await punish(ctx, guild, member, { action: "unban" }, auditReason(reason, by));
  if (refused) {
    await ctx.reply(privately(refused));
    return;
  }
  await ctx.reply(privately(`Unbanned ${userMention(member.id)}.`));
  await modLog(core, guild, settings.logChannel, { title: "Unbanned", color: COLORS.good, member, by, reason });
};

/** The newest `count` of the last 100 messages here (a member's only, with `member`); bots' and those over 14 days old are left. */
export const purgeCommand: CommandHandler = async (event, ctx, core) => {
  const guild = event.guild;
  const count = Number(event.options.count);
  if (!guild || !Number.isInteger(count) || count < 1 || count > 100) {
    await ctx.reply(privately(guild ? "count: a whole number from 1 to 100." : "Moderation is per server: use this in one."));
    return;
  }
  const member = memberOf(event);
  let recent: FetchedMessage[];
  try {
    recent = await ctx.discord.fetchMessages(event.channel, { limit: 100 });
  } catch (error) {
    await ctx.reply(privately(`The bot can't read this channel, so it can't purge here: add it to this channel first. (${fitText(errorText(error), 200)})`));
    return;
  }
  const since = Date.now() - BULK_DELETE_MS;
  const picked = recent.filter(message => !message.author.bot && (!member || message.author.id === member.id) && message.at > since).slice(-count);
  if (!picked.length) {
    await ctx.reply(privately(`Nothing to delete${member ? ` of ${userMention(member.id)}` : ""} in the last 100 messages here (bots' messages, and those over 14 days old, are left).`));
    return;
  }
  const by = moderatorOf(event);
  try {
    await ctx.discord.deleteMessages(picked.map(message => message.id), event.channel, { reason: fitText(auditReason(`purge of ${plural(picked.length, "message")}`, by), 300) });
  } catch (error) {
    await ctx.reply(privately(refusalText(error, "delete", "this channel")));
    return;
  }
  const settings = await core.settings(guild);
  const said = `Deleted ${plural(picked.length, "message")}${member ? ` of ${userMention(member.id)}` : ""}`;
  await ctx.reply(privately(`${said}.`));
  await modLog(core, guild, settings.logChannel, { title: `Purged ${plural(picked.length, "message")}`, color: COLORS.warn, ...(member ? { member } : {}), by, reason: NO_REASON, channel: event.channel });
};
