// The leaderboard (this week, this month, all time; 10 a page) and My stats. Weeks and months are the server's own
// (core's time zone), keyed by period, so nothing resets them: a new week is a new key.
import type { Ctx, LayoutMessage, Row } from "camel-bots";
import { card, escapeMarkdown, pager, zonedParts } from "../core/index.ts";
import { COPY } from "./copy.ts";
import type { TriviaCore } from "./settings.ts";
import { periodsAt } from "./store.ts";

export type Which = "w" | "m" | "a";
export const PAGE_SIZE = 10;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The period key a board shows: this week's, this month's, or all time (null). */
async function periodOf(core: TriviaCore, guild: string, which: Which): Promise<string | null> {
  if (which === "a") return null;
  const periods = periodsAt(Date.now(), await core.timezone(guild));
  return which === "w" ? periods.week : periods.month;
}

/** One page of a board: names and points, best first, and how many have points. */
async function boardRows(ctx: Ctx, guild: string, period: string | null, page: number): Promise<{ rows: Array<{ name: string; points: number }>; count: number }> {
  if (period === null) {
    const [count] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_scores where guild_id = ? and points > 0", guild);
    const rows = await ctx.sql.query<{ name: string; points: number }>("select name, points from trivia_scores where guild_id = ? and points > 0 order by points desc, user_id limit ? offset ?", guild, PAGE_SIZE, page * PAGE_SIZE);
    return { rows, count: count?.count ?? 0 };
  }
  const [count] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_periods where guild_id = ? and period = ? and points > 0", guild, period);
  const rows = await ctx.sql.query<{ name: string; points: number }>(
    `select coalesce(s.name, '') as name, p.points from trivia_periods p left join trivia_scores s on s.guild_id = p.guild_id and s.user_id = p.user_id
     where p.guild_id = ? and p.period = ? and p.points > 0 order by p.points desc, p.user_id limit ? offset ?`, guild, period, PAGE_SIZE, page * PAGE_SIZE);
  return { rows, count: count?.count ?? 0 };
}

/** The leaderboard card: `trivia scores` (public) and the Leaderboard button (private); its buttons edit it in place. */
export async function boardCard(ctx: Ctx, core: TriviaCore, guild: string, which: Which, page: number, ephemeral = false): Promise<LayoutMessage> {
  const period = await periodOf(core, guild, which);
  const pages = Math.max(1, Math.ceil((await boardRows(ctx, guild, period, 0)).count / PAGE_SIZE));
  const at = Math.min(Math.max(0, page), pages - 1);
  const { rows, count } = await boardRows(ctx, guild, period, at);
  const since = which === "m" ? COPY.boardSince.m(MONTHS[zonedParts(Date.now(), await core.timezone(guild)).month - 1]!) : COPY.boardSince[which];
  const lines = rows.map((row, index) => COPY.boardLine(at * PAGE_SIZE + index + 1, escapeMarkdown(row.name || "Someone"), row.points));
  const periods: Row = {
    type: "row", components: (["w", "m", "a"] as const).map(shown => ({
      type: "button" as const, customId: `trivia:top:${shown}:0`, label: COPY.boardButtons[shown],
      style: shown === which ? "primary" as const : "secondary" as const, ...(shown === which ? { disabled: true } : {}),
    })),
  };
  const stats: Row = { type: "row", components: [{ type: "button", customId: "trivia:me", label: COPY.myStatsButton, style: "secondary" }] };
  return card({
    title: COPY.boardTitle, text: [since, lines.length ? lines.join("\n") : COPY.boardEmpty(which, core.command("play"))],
    rows: [periods, pager(`trivia:top:${which}`, at, pages), stats], footer: COPY.boardCount(count, which), ephemeral,
  });
}

/** My stats: this week's and all-time points with ranks, answers right, best streaks. Private. */
export async function statsCard(ctx: Ctx, core: TriviaCore, guild: string, user: string): Promise<LayoutMessage> {
  const [me] = await ctx.sql.query<{ points: number; correct: number; answered: number; best_streak: number; daily_streak: number; daily_best: number; daily_last: number }>(
    "select points, correct, answered, best_streak, daily_streak, daily_best, daily_last from trivia_scores where guild_id = ? and user_id = ?", guild, user);
  if (!me || (!me.points && !me.answered && !me.daily_best)) return card({ title: COPY.statsTitle, text: COPY.statsNone(core.command("play")), ephemeral: true });
  const week = (await periodOf(core, guild, "w"))!;
  const [mine] = await ctx.sql.query<{ points: number }>("select points from trivia_periods where guild_id = ? and period = ? and user_id = ?", guild, week, user);
  const weekPoints = mine?.points ?? 0;
  const [weekRank] = await ctx.sql.query<{ rank: number; count: number }>(
    "select sum(points > ?) + 1 as rank, sum(points > 0) as count from trivia_periods where guild_id = ? and period = ?", weekPoints, guild, week);
  const [allRank] = await ctx.sql.query<{ rank: number }>("select count(*) + 1 as rank from trivia_scores where guild_id = ? and points > ?", guild, me.points);
  // A daily streak is alive until a day is missed: the latest question's day or the one before it was answered.
  const [latest] = await ctx.sql.query<{ day: number | null }>("select max(day) as day from trivia_daily where guild_id = ?", guild);
  const streak = me.daily_last >= (latest?.day ?? 0) - 1 ? me.daily_streak : 0;
  return card({
    title: COPY.statsTitle, ephemeral: true,
    text: [
      weekPoints > 0 ? COPY.statsPoints(weekPoints, weekRank?.rank ?? 1, Math.max(weekRank?.count ?? 0, 1), me.points, allRank?.rank ?? 1)
        : me.points > 0 ? COPY.statsNoWeek(me.points, allRank?.rank ?? 1) : COPY.statsNoPoints,
      COPY.statsRight(me.correct, me.answered, me.best_streak),
      me.daily_best ? COPY.statsDaily(streak, me.daily_best) : "",
    ],
  });
}
