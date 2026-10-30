// Trivia's tables (append-only migrations), and the queries shared by its parts: points, periods, AI usage. A round's
// own queries are in rounds.ts, the daily question's in daily.ts, staff's in staff.ts.
import type { Ctx } from "camel-bots";
import { localDate } from "../core/index.ts";

export const MIGRATIONS = [
  `create table if not exists trivia_questions (guild_id text not null, id integer not null, source text not null, topic text not null default '',
    language text not null default '', category text not null default '', difficulty text not null, kind text not null, question text not null,
    answer text not null, also text not null default '[]', wrong text not null default '[]', why text not null default '', added_by text not null default '',
    at integer not null, used_at integer not null default 0, primary key (guild_id, id))`,
  "create index if not exists trivia_questions_topic on trivia_questions (guild_id, topic, language)",
  // The last id handed out to a server's questions (guild '': the AI cache): ids never come back, so a removed question's rows can't meet a new one.
  "create table if not exists trivia_ids (guild_id text not null, last integer not null, primary key (guild_id))",
  "create table if not exists trivia_seen (guild_id text not null, qkey text not null, at integer not null, primary key (guild_id, qkey))",
  "create table if not exists trivia_benched (guild_id text not null, qkey text not null, state text not null, primary key (guild_id, qkey))",
  "create table if not exists trivia_reports (guild_id text not null, qkey text not null, user_id text not null, reason text not null default '', at integer not null, primary key (guild_id, qkey, user_id))",
  `create table if not exists trivia_rounds (guild_id text not null, channel_id text not null, round_id text not null, started_by text not null,
    starter_name text not null, mode text not null, source text not null, category text not null, topic text not null default '', difficulty text not null,
    want integer not null, total integer not null, n integer not null default 0, state text not null, typed integer not null default 0,
    message_id text not null default '', lobby_id text not null default '', asked_at integer not null default 0, closes_at integer not null default 0,
    due_at integer not null, hinted_at integer not null default 0, quiet integer not null default 0, batches integer not null default 0,
    ai_note integer not null default 0, note text not null default '', blanks integer not null default 0, primary key (guild_id, channel_id))`,
  `create table if not exists trivia_round_questions (guild_id text not null, channel_id text not null, n integer not null, qkey text not null,
    snap text not null, asked_at integer not null default 0, closes_at integer not null default 0, time_ms integer not null default 0,
    revealed integer not null default 0, message_id text not null default '', primary key (guild_id, channel_id, n))`,
  `create table if not exists trivia_answers (guild_id text not null, channel_id text not null, n integer not null, user_id text not null,
    name text not null, pick text not null, correct integer not null, at integer not null, ord text not null default '', points integer not null default 0,
    streak integer not null default 0, awarded integer not null default 0, primary key (guild_id, channel_id, n, user_id))`,
  `create table if not exists trivia_guesses (guild_id text not null, message_id text not null, channel_id text not null, n integer not null,
    user_id text not null, name text not null, text text not null, norm text not null, at integer not null, state text not null, primary key (guild_id, message_id))`,
  "create index if not exists trivia_guesses_question on trivia_guesses (guild_id, channel_id, n, at)",
  `create table if not exists trivia_scores (guild_id text not null, user_id text not null, name text not null default '', points integer not null default 0,
    correct integer not null default 0, answered integer not null default 0, rounds integer not null default 0, wins integer not null default 0,
    best_streak integer not null default 0, daily_streak integer not null default 0, daily_best integer not null default 0, daily_last integer not null default 0,
    notify integer not null default 0, primary key (guild_id, user_id))`,
  "create index if not exists trivia_scores_points on trivia_scores (guild_id, points desc)",
  "create table if not exists trivia_periods (guild_id text not null, period text not null, user_id text not null, points integer not null default 0, primary key (guild_id, period, user_id))",
  "create index if not exists trivia_periods_points on trivia_periods (guild_id, period, points desc)",
  `create table if not exists trivia_daily (guild_id text not null, day integer not null, date text not null, qkey text not null, snap text not null,
    channel_id text not null, message_id text not null default '', posted_at integer not null, closes_at integer not null, primary key (guild_id, day))`,
  "create table if not exists trivia_daily_answers (guild_id text not null, day integer not null, user_id text not null, correct integer not null, at integer not null, primary key (guild_id, day, user_id))",
  "create table if not exists trivia_usage (guild_id text not null, date text not null, ai_rounds integer not null default 0, ai_checks integer not null default 0, primary key (guild_id, date))",
  "create table if not exists trivia_weeks (guild_id text not null, period text not null, posted integer not null default 0, winner_id text not null default '', primary key (guild_id, period))",
];

/** The ISO week ("w2026-44") and month ("m2026-10") a moment is in, in the server's time zone. */
export function periodsAt(at: number, zone: string): { week: string; month: string } {
  const date = localDate(at, zone);
  return { week: isoWeek(date), month: `m${date.slice(0, 7)}` };
}

/** "2026-10-29" → "w2026-44": weeks start on Monday, week 1 holds the year's first Thursday. */
export function isoWeek(date: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const thursday = new Date(Date.UTC(year, month - 1, day));
  thursday.setUTCDate(thursday.getUTCDate() - ((thursday.getUTCDay() + 6) % 7) + 3);
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / (7 * 86_400_000));
  return `w${thursday.getUTCFullYear()}-${String(week).padStart(2, "0")}`;
}

/**
 * Points (and right answers, answers) for people: all-time, this week and this month, one statement each whatever the
 * number of people (json_each turns the JSON array into rows). Points given are 0 or more.
 */
export async function addPoints(ctx: Ctx, guild: string, zone: string, at: number, rows: ReadonlyArray<{ user: string; name: string; points: number; right: number; answered: number }>): Promise<void> {
  if (!rows.length) return;
  const people = JSON.stringify(rows.map(row => ({ ...row, points: Math.max(0, row.points) })));
  await ctx.sql.exec(
    `insert into trivia_scores (guild_id, user_id, name, points, correct, answered)
     select ?, json_extract(value, '$.user'), json_extract(value, '$.name'), json_extract(value, '$.points'), json_extract(value, '$.right'), json_extract(value, '$.answered')
     from json_each(?) where true
     on conflict (guild_id, user_id) do update set name = excluded.name, points = points + excluded.points, correct = correct + excluded.correct, answered = answered + excluded.answered`,
    guild, people,
  );
  if (!rows.some(row => row.points > 0)) return;
  const { week, month } = periodsAt(at, zone);
  for (const period of [week, month]) {
    await ctx.sql.exec(
      `insert into trivia_periods (guild_id, period, user_id, points)
       select ?, ?, json_extract(value, '$.user'), json_extract(value, '$.points') from json_each(?) where json_extract(value, '$.points') > 0
       on conflict (guild_id, period, user_id) do update set points = points + excluded.points`,
      guild, period, people,
    );
  }
}

/** Today's AI use in a server (its local day). */
export async function usageToday(ctx: Ctx, guild: string, date: string): Promise<{ ai_rounds: number; ai_checks: number }> {
  const [row] = await ctx.sql.query<{ ai_rounds: number; ai_checks: number }>("select ai_rounds, ai_checks from trivia_usage where guild_id = ? and date = ?", guild, date);
  return row ?? { ai_rounds: 0, ai_checks: 0 };
}

export async function addUsage(ctx: Ctx, guild: string, date: string, rounds: number, checks: number): Promise<void> {
  await ctx.sql.exec(
    `insert into trivia_usage (guild_id, date, ai_rounds, ai_checks) values (?, ?, ?, ?)
     on conflict (guild_id, date) do update set ai_rounds = ai_rounds + excluded.ai_rounds, ai_checks = ai_checks + excluded.ai_checks`,
    guild, date, rounds, checks,
  );
}
