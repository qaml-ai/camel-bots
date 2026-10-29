// What staff read about moderation as a whole: the Moderation page of /settings (panelText), today's numbers (also on
// /mod setup), and the AI pause card when the day's AI budget is used.
import type { Ctx } from "camel-bots";
import { COLORS, joinList, localDate, roleMention, userMention, zonedTime } from "../core/index.ts";
import { CARD, STATUS, PINGS } from "./copy.ts";
import { gentleUntil, pingList, rowOf, saveRow, type Server } from "./server.ts";
import { aiHeld, spendOf } from "./ai.ts";
import { alertsChannel, serverFacts } from "./cases.ts";
import { parseSteps, stepsWords } from "./strikes.ts";
import { AI_BUDGET_USD, AI_SAVE_AT } from "./config.ts";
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
    `${STATUS.today(today.removed, today.undone, today.unsure)} ${STATUS.steps(stepsWords(steps), settings.strikesLast)} ${STATUS.ai(settings.ai, gentleUntil(server))} ${pings.length ? PINGS.who(joinList(pings.map(userMention))) : ""} ${STATUS.rulesWhere}`.replace(/\s+/g, " "),
    ...bad.map(part => `⚠️ ${STATUS.steps_bad(part)}`),
    ...(pings.length || settings.pingRole ? [] : [`⚠️ ${PINGS.nobody}`]),
  ];
  if (settings.ai && spendOf(server).total >= AI_SAVE_AT * AI_BUDGET_USD) lines.push(`⚠️ ${STATUS.saving}`);
  if (settings.ai && aiHeld(server, { user: "0", text: "", replyTo: "" }) === "paused") lines.push(`⚠️ ${CARD.aiPaused(Math.max(rowOf<number>(server.bot, "ai_paused_until", 0), rowOf<number>(server.rows, "ai_paused_until", 0)))}`);
  if (settings.pingRole) {
    const role = (await ctx.discord.listRoles(server.guild).catch(() => [])).find(found => found.id === settings.pingRole);
    if (role && !role.mentionable) lines.push(`⚠️ ${STATUS.pingRoleMuted(roleMention(role.id))}`);
  }
  return lines.join("\n");
}

/** The AI pause card, once a day per server, and the `ai-budget` problem until it resumes. */
export async function aiPauseCard(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  if (rowOf<string>(server.rows, "pause_card", "") === day) return;
  await saveRow(ctx, server.guild, "pause_card", day);
  server.rows.set("pause_card", day);
  const until = rowOf<number>(server.bot, "ai_paused_until", Date.now());
  await core.problem(server.guild, "ai-budget", CARD.aiPaused(until));
  const channel = await alertsChannel(ctx, core, server, settings);
  await core.post({ guild: server.guild, channel, purpose: "alerts" }, { embeds: [{ title: "The AI check is paused", description: CARD.aiPaused(until), color: COLORS.warn }] });
}

/** The pause is over: its problem goes (once). */
export async function aiResumed(ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  if (!server.rows.has("pause_card") || rowOf<number>(server.bot, "ai_paused_until", 0) > Date.now()) return;
  await core.problem(server.guild, "ai-budget", null);
  await ctx.sql.exec("delete from moderation_server where guild_id = ? and key = 'pause_card'", server.guild);
  server.rows.delete("pause_card");
}
