// What staff read about moderation as a whole: the Moderation page of /settings (panelText), today's numbers (also on
// /mod setup), and the AI pause card when the bot is out of AI.
import type { Ctx } from "camel-bots";
import { COLORS, joinList, localDate, roleMention, userMention, zonedTime } from "../core/index.ts";
import { CARD, STATUS, PINGS } from "./copy.ts";
import { gentleUntil, pingList, rowOf, saveRow, type Server } from "./server.ts";
import { budgetPaused } from "./ai.ts";
import { serverFacts, slash } from "./cases.ts";
import { parseSteps, stepsWords } from "./strikes.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** Today's numbers, in the server's time zone: removed, undone, unsure, raids. */
export async function todayNumbers(ctx: Ctx, core: ModCore, guild: string): Promise<{ removed: number; undone: number; unsure: number; raids: number }> {
  const zone = await core.timezone(guild);
  const [year, month, day] = localDate(Date.now(), zone).split("-").map(Number);
  const since = zonedTime({ year: year!, month: month!, day: day!, hour: 0, minute: 0 }, zone);
  const [row] = await ctx.sql.query<{ removed: number; undone: number; unsure: number }>(
    "select sum(kind in ('remove', 'urgent')) as removed, sum(status = 'undone') as undone, sum(kind = 'unsure') as unsure from moderation_cases where guild_id = ? and at >= ? and by_id = ''", guild, since);
  const [raids] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_raids where guild_id = ? and started_at >= ?", guild, since);
  return { removed: row?.removed ?? 0, undone: row?.undone ?? 0, unsure: row?.unsure ?? 0, raids: raids?.n ?? 0 };
}

/** The Moderation page's lines (core shows its problems above them). */
export async function panelText(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings): Promise<string> {
  const today = await todayNumbers(ctx, core, server.guild);
  const { steps, bad } = parseSteps(settings.steps);
  const pings = pingList(server, (await serverFacts(ctx, server)).owner);
  const lines = [
    `${STATUS.today(today.removed, today.undone, today.unsure)} ${STATUS.steps(stepsWords(steps), settings.strikesLast)} ${STATUS.ai(settings.ai, gentleUntil(server))} ${pings.length ? PINGS.who(joinList(pings.map(userMention))) : ""} ${STATUS.rulesWhere(slash(core, "rules"))}`.replace(/\s+/g, " "),
    ...bad.map(part => `⚠️ ${STATUS.steps_bad(part)}`),
    ...(pings.length || settings.pingRole ? [] : [`⚠️ ${PINGS.nobody}`]),
  ];
  if (settings.ai && (budgetPaused(server) || server.rows.has("pause_card"))) {
    lines.push(`⚠️ ${CARD.aiPaused(rowOf<string>(server.bot, "ai_budget_why", ""))}`);
  }
  if (settings.pingRole) {
    const role = (await ctx.discord.listRoles(server.guild).catch(() => [])).find(found => found.id === settings.pingRole);
    if (role && !role.mentionable) lines.push(`⚠️ ${STATUS.pingRoleMuted(roleMention(role.id))}`);
  }
  return lines.join("\n");
}

/** The AI pause card, once per server while the bot is out of AI, and the `ai-budget` problem until it resumes. */
export async function aiPauseCard(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings): Promise<void> {
  if (server.rows.has("pause_card")) return;
  const now = Date.now();
  await saveRow(ctx, server.guild, "pause_card", now);
  server.rows.set("pause_card", now);
  const description = CARD.aiPaused(rowOf<string>(server.bot, "ai_budget_why", ""));
  await core.problem(server.guild, "ai-budget", description);
  // Only where staff already look: a pause removed nothing, so it never makes #mod-alerts or tells the owner it can't. The problem shows either way.
  if (settings.alertChannel) await core.post({ guild: server.guild, channel: settings.alertChannel, purpose: "alerts" }, { embeds: [{ title: "The AI check is paused", description, color: COLORS.warn }] });
}

/** The AI answered or the server turned its check off. Clear its problem and pause card marker. */
export async function aiResumed(ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  if (!server.rows.has("pause_card")) return;
  await core.problem(server.guild, "ai-budget", null);
  await ctx.sql.exec("delete from moderation_server where guild_id = ? and key = 'pause_card'", server.guild);
  server.rows.delete("pause_card");
}
