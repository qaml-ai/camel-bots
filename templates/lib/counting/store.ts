// Counting's tables and every query on them. One row per counting channel holds the whole game; members have their
// counts for the top counters. No message text is kept, only the last counted message's id.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  `create table if not exists counting_channels (guild_id text not null, channel_id text not null, current integer not null default 0,
    last_user_id text not null default '', last_name text not null default '', last_message_id text not null default '', last_at integer not null default 0,
    best integer not null default 0, best_at integer not null default 0, beaten integer not null default 1, saves integer not null default 0,
    runs integer not null default 0, looked_at integer not null default 0, blanks integer not null default 0, guard_id text not null default '',
    primary key (guild_id, channel_id))`,
  "create table if not exists counting_members (guild_id text not null, user_id text not null, name text not null default '', counts integer not null default 0, mistakes integer not null default 0, primary key (guild_id, user_id))",
  "create index if not exists counting_members_counts on counting_members (guild_id, counts desc)",
];

/** A counting channel's row. `beaten`: this run has no best left to pass (its 🏆 was given, or it is the first run). `blanks`: blank messages in a row. `guard_id`: the newest message already judged (a number no newer is not judged again). */
export interface Channel {
  current: number; last_user_id: string; last_name: string; last_message_id: string; last_at: number;
  best: number; best_at: number; beaten: number; saves: number; runs: number; looked_at: number; blanks: number; guard_id: string;
}

/** The channel's row, made (at 0) when it has none. */
export async function getChannel(ctx: Ctx, guild: string, channel: string): Promise<Channel> {
  const row = await findChannel(ctx, guild, channel);
  if (row) return row;
  await ctx.sql.exec("insert into counting_channels (guild_id, channel_id) values (?, ?) on conflict do nothing", guild, channel);
  return { current: 0, last_user_id: "", last_name: "", last_message_id: "", last_at: 0, best: 0, best_at: 0, beaten: 1, saves: 0, runs: 0, looked_at: 0, blanks: 0, guard_id: '' };
}

/** The channel's row, or null before anyone counted there (stats, /settings). */
export async function findChannel(ctx: Ctx, guild: string, channel: string): Promise<Channel | null> {
  const [row] = await ctx.sql.query<Channel>("select * from counting_channels where guild_id = ? and channel_id = ?", guild, channel);
  return row ?? null;
}

/** Write a channel's row whole (its row as read, with what changed). */
export async function saveChannel(ctx: Ctx, guild: string, channel: string, row: Channel): Promise<void> {
  await ctx.sql.exec(
    `update counting_channels set current = ?, last_user_id = ?, last_name = ?, last_message_id = ?, last_at = ?, best = ?, best_at = ?, beaten = ?,
       saves = ?, runs = ?, looked_at = ?, blanks = ?, guard_id = ? where guild_id = ? and channel_id = ?`,
    row.current, row.last_user_id, row.last_name, row.last_message_id, row.last_at, row.best, row.best_at, row.beaten,
    row.saves, row.runs, row.looked_at, row.blanks, row.guard_id, guild, channel,
  );
}

/** A message with no text (an own app without the Message Content intent sends them all blank): how many in a row. */
export async function countBlank(ctx: Ctx, guild: string, channel: string): Promise<number> {
  const [row] = await ctx.sql.query<{ blanks: number }>("update counting_channels set blanks = blanks + 1 where guild_id = ? and channel_id = ? returning blanks", guild, channel);
  return row?.blanks ?? 0;
}

/** Set the blank-message run (0 after a look at the channel shows text can be read). */
export async function setBlanks(ctx: Ctx, guild: string, channel: string, blanks: number): Promise<void> {
  await ctx.sql.exec("update counting_channels set blanks = ? where guild_id = ? and channel_id = ?", blanks, guild, channel);
}

/** Count `numbers` right numbers (and `mistakes` wrong ones) for a member. */
export async function addToMember(ctx: Ctx, guild: string, user: string, name: string, numbers: number, mistakes = 0): Promise<void> {
  await ctx.sql.exec(
    `insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set name = excluded.name, counts = counts + excluded.counts, mistakes = mistakes + excluded.mistakes`,
    guild, user, name, numbers, mistakes,
  );
}

export async function topCounters(ctx: Ctx, guild: string, limit: number): Promise<Array<{ name: string; counts: number }>> {
  return ctx.sql.query("select name, counts from counting_members where guild_id = ? and counts > 0 order by counts desc, user_id limit ?", guild, limit);
}

export interface Counter { user_id: string; name: string; counts: number; mistakes: number }

/** Members who have counted at least once, across this server's counting channels. */
export async function countCounters(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ total: number }>("select count(*) as total from counting_members where guild_id = ? and counts > 0", guild);
  return row?.total ?? 0;
}

/** A page of counters and its total. Only the known sort column enters SQL; the search is literal, bound text. `place` is the real rank among all counters, not the place in the search's results. */
export async function listCounters(ctx: Ctx, guild: string, offset: number, limit: number, q: string, order: "counts" | "mistakes"): Promise<{ rows: Array<Counter & { place: number }>; total: number }> {
  // Fixed statements with bound values only: the search is an optional literal LIKE, the sort a bound choice.
  const like = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : "";
  const [total] = await ctx.sql.query<{ total: number }>(
    "select count(*) as total from counting_members where guild_id = ? and counts + mistakes > 0 and (? = '' or name like ? escape '\\')", guild, like, like);
  // Without a search the place is the position in the page. With one, it is the real rank, counted over everyone.
  const rows = q === ""
    ? (await ctx.sql.query<Counter>(
      `select user_id, name, counts, mistakes from counting_members where guild_id = ? and counts + mistakes > 0
       order by case when ? = 'mistakes' then mistakes else counts end desc, name, user_id limit ? offset ?`, guild, order, limit, offset))
      .map((row, index) => ({ ...row, place: offset + index + 1 }))
    : await ctx.sql.query<Counter & { place: number }>(
      `select * from (select user_id, name, counts, mistakes,
         row_number() over (order by case when ? = 'mistakes' then mistakes else counts end desc, name, user_id) as place
         from counting_members where guild_id = ? and counts + mistakes > 0) ranked
       where name like ? escape '\\' order by place limit ? offset ?`, order, guild, like, limit, offset);
  return { rows, total: total?.total ?? 0 };
}
