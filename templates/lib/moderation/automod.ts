// Automod: every person's message in the bot's channels, in a server, outside the channels it skips. In order:
//   1. the cheap checks, in code (rules.ts): scam links, invites, links, blocked words, mass mentions, all caps;
//   2. repeats: the same text again (one query);
//   3. the AI check (ai.ts), one ctx.decide call, for messages long enough to be worth it.
// The first rule that catches a message decides. Staff, trusted roles and bots are let be, which is checked only then
// (it costs Discord calls). A caught message is logged; when its rule says so it is deleted, and maybe a warning given
// (strikes.ts); a deleted one returns STOP, so later modules (leveling) don't count it. A clean message costs one query
// here (repeats) and, with the AI check on, one decide.
import type { Ctx, MessageEvent } from "camel-bots";
import { COLORS, STOP, channelMention, errorText, fitText, formatDuration, hasAnyRole, type Stop } from "../core/index.ts";
import { AI_MIN_LENGTH, BLOCKED_WORDS, RULE_REASONS } from "./config.ts";
import type { ModerationCore, ModerationSettings, RuleAction } from "./settings.ts";
import { capsShare, countMentions, findInvite, findLink, findScam, findWord, listOf, textKey } from "./rules.ts";
import { noteRepeat } from "./store.ts";
import { judge, type Verdict } from "./ai.ts";
import { strike, strikeNote } from "./strikes.ts";
import { modLog } from "./log.ts";

/** What caught a message: its rule, what that rule's setting says to do, and what it found ("discord.gg/abc"). */
export type Caught = { rule: string; action: RuleAction; found: string };

export async function automod(event: MessageEvent, ctx: Ctx, core: ModerationCore): Promise<void | Stop> {
  const guild = event.guild;
  const text = event.message.content;
  // Bots' and webhooks' messages come only when a module asks for them (hearBots): automod leaves them be.
  if (!guild || event.message.fromBot || !text.trim()) return;
  const settings = await core.settings(guild);
  if (settings.freeChannels.includes(event.channel)) return;
  const caught = cheapCheck(text, settings) ?? (await repeatCheck(event, ctx, settings)) ?? (await aiCheck(text, ctx, core, settings));
  if (!caught || (await letBe(event, ctx, core, settings))) return;
  return act(event, ctx, core, settings, caught);
}

/** The first cheap rule that catches the text, in order, skipping rules that are off. */
export function cheapCheck(text: string, settings: ModerationSettings): Caught | null {
  const allowed = listOf(settings.allowedLinks);
  const rules: Array<[string, RuleAction, () => string | null]> = [
    ["scam", settings.scam, () => findScam(text)],
    ["invites", settings.invites, () => findInvite(text, allowed)],
    ["links", settings.links, () => findLink(text, allowed)],
    ["words", settings.words, () => findWord(text, [...BLOCKED_WORDS, ...listOf(settings.blockedWords)])],
    ["mentions", settings.mentions, () => {
      const count = countMentions(text);
      return count > settings.mentionLimit ? `${count} mentions` : null;
    }],
    ["caps", settings.caps, () => {
      const share = capsShare(text);
      return share !== null && share * 100 >= settings.capsPercent ? `${Math.round(share * 100)}% capitals` : null;
    }],
  ];
  for (const [rule, action, check] of rules) {
    if (action === "off") continue;
    const found = check();
    if (found) return { rule, action, found };
  }
  return null;
}

/** The same text from the same member `repeatCount` times in a row within `repeatWindow`. */
async function repeatCheck(event: MessageEvent, ctx: Ctx, settings: ModerationSettings): Promise<Caught | null> {
  if (settings.repeats === "off") return null;
  const count = await noteRepeat(ctx, event.guild!, event.user.id, textKey(event.message.content), Date.now(), settings.repeatWindow);
  return count >= settings.repeatCount ? { rule: "repeats", action: settings.repeats, found: `${count} times within ${formatDuration(settings.repeatWindow)}` } : null;
}

/** The AI check: acted on as its setting says at "AI: act at" or surer, only logged from "AI: log at". */
async function aiCheck(text: string, ctx: Ctx, core: ModerationCore, settings: ModerationSettings): Promise<Caught | null> {
  if (settings.ai === "off" || text.trim().length < AI_MIN_LENGTH) return null;
  let verdict: Verdict | null | undefined;
  try {
    [verdict] = await judge(ctx, [text]);
  } catch (error) {
    core.log(`the AI check failed, so a message wasn't judged: ${errorText(error)}`);
    return null;
  }
  if (!verdict) return null;
  const sure = verdict.score >= settings.aiActAt;
  if (!sure && verdict.score < settings.aiLogAt) return null;
  return { rule: verdict.rule, action: sure ? settings.ai : "log", found: `${verdict.rule} ${verdict.score.toFixed(2)}` };
}

/** Whether to leave a caught member be: a bot, a trusted role, staff (General page) or the server's owner. */
async function letBe(event: MessageEvent, ctx: Ctx, core: ModerationCore, settings: ModerationSettings): Promise<boolean> {
  const guild = event.guild!;
  const member = await core.member(guild, event.user.id);
  if (member?.bot || (member && hasAnyRole(member.roles, settings.trustedRoles))) return true;
  return core.isStaff(guild, event.user.id, member?.roles ?? []);
}

/** Do what the rule's setting says: log it, delete it, or delete it and warn them. */
async function act(event: MessageEvent, ctx: Ctx, core: ModerationCore, settings: ModerationSettings, caught: Caught): Promise<void | Stop> {
  const guild = event.guild!;
  const reason = `Automod: ${RULE_REASONS[caught.rule] ?? caught.rule} (${fitText(caught.found, 80)})`;
  const entry = { member: event.user, by: null, reason, channel: event.channel, text: event.message.content };
  if (caught.action === "log") {
    const link = `https://discord.com/channels/${guild}/${event.channel}/${event.message.id}`;
    await modLog(core, guild, settings.logChannel, { ...entry, title: "Automod flagged a message", color: COLORS.warn, notes: [`[Jump to it](${link}) (kept)`] });
    return;
  }
  try {
    await ctx.discord.deleteMessage(event.message.id, event.channel, { reason });
  } catch (error) {
    // Most likely Manage Messages missing in that channel: shown on Moderation's page of /settings.
    const why = `Couldn't delete a message in ${channelMention(event.channel)}: the bot needs Manage Messages there. ${fitText(errorText(error), 200)}`;
    core.log(why);
    await core.problem(guild, "automod-delete", why);
    await modLog(core, guild, settings.logChannel, { ...entry, title: "Automod couldn't delete a message", color: COLORS.warn, notes: [why] });
    return;
  }
  const notes: string[] = [];
  if (caught.action === "strike") notes.push(strikeNote(await strike(ctx, core, guild, settings, { member: event.user, by: null, reason, rule: caught.rule })));
  await modLog(core, guild, settings.logChannel, { ...entry, title: caught.action === "strike" ? "Automod deleted a message and warned them" : "Automod deleted a message", color: COLORS.bad, notes });
  return STOP;
}
