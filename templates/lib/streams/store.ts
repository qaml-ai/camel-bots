// Stream alerts' table, and every query on it: one row per server and channel followed (Twitch login or YouTube channel
// id), with its own destination and ping role, and its current or last stream and alert. A change to a row is made on
// the row object, then saved whole with `saveRow` (one statement). ctx.shared.kv keeps the rest (youtube.ts, members.ts).
import type { Ctx } from "camel-bots";
import { errorText } from "../core/index.ts";
import { FEATURED, HANDLES, LEFT_CHECKS, LOOKUPS, OTHERS_SHARE, UNREACHABLE_DAYS } from "./config.ts";

export const MIGRATIONS = [
  `create table if not exists streams_channels (guild_id text not null, platform text not null, key text not null, ext_id text,
    name text not null default '', url text not null default '', avatar text, source text not null default 'staff', member_id text,
    post_channel text, ping_role text, message text, state text not null default 'on', added_by text, added_at integer not null default 0,
    live integer not null default 0, stream_id text, started_at integer, ended_at integer, back_at integer, title text, game text,
    checked_at integer, alert_id text, alert_channel text, alert_line text, last_ping_at integer, burst_at integer, burst_n integer not null default 0,
    burst_message text, skipped text, shorts integer not null default 0, primary key (guild_id, platform, key))`,
  "create index if not exists streams_channels_key on streams_channels (platform, key)",
  "create index if not exists streams_channels_member on streams_channels (guild_id, member_id)",
];

export type Platform = "twitch" | "youtube";
/**
 * One channel a server follows. `source`: staff added it, a member linked it, or it is in FEATURED (config). `state`:
 * on, gone (Twitch can't find it), or blocked (a member's channel staff removed: kept with its key and member, and
 * `added_at` the time it was blocked). `skipped`: why a member's last stream was held back.
 */
export interface Channel {
  guild_id: string; platform: Platform; key: string; ext_id: string | null; name: string; url: string; avatar: string | null;
  source: "staff" | "member" | "config"; member_id: string | null; post_channel: string | null; ping_role: string | null; message: string | null;
  state: "on" | "gone" | "blocked"; added_by: string | null; added_at: number;
  live: number; stream_id: string | null; started_at: number | null; ended_at: number | null; back_at: number | null;
  title: string | null; game: string | null; checked_at: number | null;
  /** The live alert: its message, channel and first line (kept as posted, so edits never ping). */
  alert_id: string | null; alert_channel: string | null; alert_line: string | null;
  last_ping_at: number | null; burst_at: number | null; burst_n: number; burst_message: string | null;
  skipped: "unsafe" | "topic" | "mature" | "role" | "unchecked" | null; shorts: number;
}

/** A new row, before it is saved. */
export function newRow(guild: string, platform: Platform, key: string, fields: Partial<Channel>): Channel {
  return {
    guild_id: guild, platform, key, ext_id: null, name: key, url: pageOf(platform, key), avatar: null, source: "staff", member_id: null,
    post_channel: null, ping_role: null, message: null, state: "on", added_by: null, added_at: Date.now(),
    live: 0, stream_id: null, started_at: null, ended_at: null, back_at: null, title: null, game: null, checked_at: null,
    alert_id: null, alert_channel: null, alert_line: null, last_ping_at: null, burst_at: null, burst_n: 0, burst_message: null, skipped: null, shorts: 0,
    ...fields,
  };
}

export function pageOf(platform: Platform, key: string): string {
  return platform === "twitch" ? `https://www.twitch.tv/${key}` : `https://www.youtube.com/channel/${key}`;
}

/** Write a row as it is now (new or changed). */
export async function saveRow(ctx: Ctx, row: Channel): Promise<void> {
  await ctx.shared.sql.exec(
    `insert into streams_channels (guild_id, platform, key, ext_id, name, url, avatar, source, member_id, post_channel, ping_role, message, state,
      added_by, added_at, live, stream_id, started_at, ended_at, back_at, title, game, checked_at, alert_id, alert_channel, alert_line,
      last_ping_at, burst_at, burst_n, burst_message, skipped, shorts) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, platform, key) do update set ext_id = excluded.ext_id, name = excluded.name, url = excluded.url, avatar = excluded.avatar,
      source = excluded.source, member_id = excluded.member_id, post_channel = excluded.post_channel, ping_role = excluded.ping_role,
      message = excluded.message, state = excluded.state, added_by = excluded.added_by, added_at = excluded.added_at, live = excluded.live,
      stream_id = excluded.stream_id, started_at = excluded.started_at, ended_at = excluded.ended_at, back_at = excluded.back_at,
      title = excluded.title, game = excluded.game, checked_at = excluded.checked_at, alert_id = excluded.alert_id,
      alert_channel = excluded.alert_channel, alert_line = excluded.alert_line, last_ping_at = excluded.last_ping_at, burst_at = excluded.burst_at, burst_n = excluded.burst_n,
      burst_message = excluded.burst_message, skipped = excluded.skipped, shorts = excluded.shorts`,
    row.guild_id, row.platform, row.key, row.ext_id, row.name, row.url, row.avatar, row.source, row.member_id, row.post_channel, row.ping_role,
    row.message, row.state, row.added_by, row.added_at, row.live, row.stream_id, row.started_at, row.ended_at, row.back_at, row.title, row.game,
    row.checked_at, row.alert_id, row.alert_channel, row.alert_line, row.last_ping_at, row.burst_at, row.burst_n, row.burst_message, row.skipped, row.shorts,
  );
}

export async function getRow(ctx: Ctx, guild: string, platform: Platform, key: string): Promise<Channel | null> {
  const [row] = await ctx.shared.sql.query<Channel>("select * from streams_channels where guild_id = ? and platform = ? and key = ?", guild, platform, key);
  return row ?? null;
}

export async function deleteRow(ctx: Ctx, guild: string, platform: Platform, key: string): Promise<void> {
  await ctx.shared.sql.exec("delete from streams_channels where guild_id = ? and platform = ? and key = ?", guild, platform, key);
}

/** Every server's row for a channel (a Twitch one also by its Twitch id, which a rename keeps), blocked ones aside. */
export async function rowsFor(ctx: Ctx, platform: Platform, key: string, extId?: string): Promise<Channel[]> {
  return ctx.shared.sql.query<Channel>(
    "select * from streams_channels where platform = ? and (key = ? or ext_id = ?) and state <> 'blocked' order by guild_id",
    platform, key, extId ?? key,
  );
}

/** A server's rows: its own channels first, then members', each by name. */
export async function serverRows(ctx: Ctx, guild: string): Promise<Channel[]> {
  return ctx.shared.sql.query<Channel>(
    "select * from streams_channels where guild_id = ? order by source = 'member', state = 'blocked', platform desc, name collate nocase", guild);
}

const leftChecksKey = "streams:left-checks";
const unreachableKey = "streams:unreachable-since";
type ServerCheck = { guild_id: string; unreachable_since: number | null; own: number };

/** Check servers due for removal first, then by oldest check or first active row. */
export async function serversToCheck(ctx: Ctx): Promise<ServerCheck[]> {
  await kvReady(ctx);
  return ctx.shared.sql.query<ServerCheck>(`with checked as (
      select stamp.key as guild_id, stamp.value as at from kv, json_each(kv.value) as stamp where kv.key = ?
    )
    select servers.guild_id,
      json_extract((select value from kv where key = ?), '$."' || servers.guild_id || '"') as unreachable_since,
      exists (select 1 from kv where key = ? || servers.guild_id) as own
    from (select guild_id, min(added_at) as first_add from streams_channels where state <> 'blocked' group by guild_id) as servers
    left join checked using (guild_id)
    order by case when own = 0 and unreachable_since <= ? then 0 else 1 end,
      coalesce(checked.at, servers.first_add), servers.guild_id limit ?`,
    leftChecksKey, unreachableKey, ownPrefix, Date.now() - UNREACHABLE_DAYS * 86_400_000, LEFT_CHECKS);
}

/** Merge the day's checks and changed first-seen times. A null clears a mark. Both maps forget servers without rows. */
export async function saveLeftChecks(ctx: Ctx, checks: Record<string, number>, unreachable: Record<string, number | null>): Promise<void> {
  await kvReady(ctx);
  for (const [key, patch] of [[leftChecksKey, checks], [unreachableKey, unreachable]] as const) {
    await ctx.shared.sql.exec(`insert into kv (key, value)
      select ?, json_group_object(stamp.key, stamp.value)
      from json_each(json_patch(coalesce((select value from kv where key = ?), '{}'), ?)) as stamp
      where exists (select 1 from streams_channels where guild_id = stamp.key)
      on conflict (key) do update set value = excluded.value`, key, key, JSON.stringify(patch));
  }
}

/** Whether any server still follows a channel (so the bot keeps hearing it). */
export async function anyFollow(ctx: Ctx, platform: Platform, key: string): Promise<boolean> {
  const [row] = await ctx.shared.sql.query<{ n: number }>("select count(*) as n from streams_channels where platform = ? and key = ? and state <> 'blocked'", platform, key);
  return (row?.n ?? 0) > 0;
}

/** A server's own channels (staff's and FEATURED's) and its members' linked ones, against LIMITS. */
export async function counts(ctx: Ctx, guild: string): Promise<{ server: number; members: number }> {
  const [row] = await ctx.shared.sql.query<{ server: number; members: number }>(
    "select coalesce(sum(source <> 'member' and state <> 'blocked'), 0) as server, coalesce(sum(source = 'member' and state = 'on'), 0) as members from streams_channels where guild_id = ?", guild);
  return row ?? { server: 0, members: 0 };
}

/**
 * The owner's own servers, as streams has seen them (`streams:own:<guild>`, shared kv): every other server's rows are
 * in others' pool, so a server not seen since this release counts as someone else's until it is (it fails closed).
 */
const ownPrefix = "streams:own:";
/**
 * The manifest's own channels (FEATURED now, and any a server has as a FEATURED row), as row keys: their uploads feed
 * and Twitch follow cost camel nothing new, whichever server's row has them.
 */
const featuredKeys = () => JSON.stringify(FEATURED.map(entry => (entry.platform === "twitch" ? entry.id.toLowerCase() : entry.id)));
/** camel creates the kv table on its first kv call. Make it available to the pool and the daily check's SQL. */
const kvReady = (ctx: Ctx) => ctx.shared.kv.get(`${ownPrefix}`);
/** The parameters of the SQL's "not one of the owner's noted servers" (written out in each query). */
const notOwn = [ownPrefix.length + 1, ownPrefix, "streams:own;"] as const;

/** The answers that say the bot's app isn't in a server: camel no longer lists it, or Discord's Unknown Guild or
 * Missing Access. */
export function missingServer(text: string): "unlisted" | "unreachable" | null {
  if (text.includes("reads only servers the bot is added to")) return "unlisted";
  if (/\(10004\)|\bUnknown Guild\b|can't see that channel/.test(text)) return "unreachable";
  return null;
}

// Per event on purpose: each event is a fresh sandbox, and the key is that event's ctx (README rule 12's reason).
const ownerNotes = new WeakMap<Ctx, Map<string, Promise<boolean>>>();
/**
 * Streams commands and buttons, and the page's Add and settings, note the owner's server when camel says it's theirs.
 * When camel says it's someone else's now, take the note back only if the app can read the server. After a move,
 * camel can say that before the new app is added. Any other failed read throws, so the command, button or page save
 * fails and saves nothing. Each server is settled once an event: true when the event's first call changed the note
 * (a page method's refusal would undo it, so Add then answers in words instead), false on later calls.
 */
export async function noteOwn(ctx: Ctx, guild: string): Promise<boolean> {
  let notes = ownerNotes.get(ctx);
  if (!notes) { notes = new Map(); ownerNotes.set(ctx, notes); }
  const prior = notes.get(guild);
  if (prior) { await prior; return false; }
  const change = settleOwn(ctx, guild);
  notes.set(guild, change);
  return change;
}

async function settleOwn(ctx: Ctx, guild: string): Promise<boolean> {
  const key = `${ownPrefix}${guild}`, noted = Boolean(await ctx.shared.kv.get(key));
  if (ctx.othersServer === false && !noted) { await ctx.shared.kv.set(key, { at: Date.now() }); return true; }
  if (ctx.othersServer === true && noted) {
    try { await ctx.discord.getServer(guild); }
    catch (error) {
      if (missingServer(errorText(error))) return false;
      throw error;
    }
    await ctx.shared.kv.delete(key);
    return true;
  }
  return false;
}
/**
 * What others' servers follow together: YouTube feeds (a channel with Shorts is 2) and Twitch channels, each once. A
 * FEATURED channel (the manifest's own: on the FEATURED list, or a FEATURED row somewhere) costs camel nothing new,
 * but only its uploads feed and its Twitch follow are the manifest's: its Shorts feed, watched from code, counts.
 */
async function othersPool(ctx: Ctx, guild: string, key: string | null): Promise<{ feeds: number; twitch: number; has: boolean; hasShorts: boolean }> {
  await kvReady(ctx);
  const [row] = await ctx.shared.sql.query<{ feeds: number; twitch: number; has: number | null; shorts: number | null }>(`select
      count(distinct case when platform = 'youtube' and key not in (select value from json_each(?))
        and key not in (select key from streams_channels where source = 'config') then key end)
        + count(distinct case when platform = 'youtube' and shorts = 1 then key end) as feeds,
      count(distinct case when platform = 'twitch' and key not in (select value from json_each(?))
        and key not in (select key from streams_channels where source = 'config') then key end) as twitch,
      max(key = ?) as has, max(key = ? and platform = 'youtube' and shorts = 1) as shorts
    from streams_channels where state <> 'blocked'
      and (guild_id = ? or guild_id not in (select substr(key, ?) from kv where key >= ? and key < ?))`,
    featuredKeys(), featuredKeys(), key ?? "", key ?? "", guild, ...notOwn);
  return { feeds: Number(row?.feeds ?? 0), twitch: Number(row?.twitch ?? 0), has: Boolean(row?.has), hasShorts: Boolean(row?.shorts) };
}
/**
 * Whether following `key` (null: an @name not looked up yet) in this server would take others' servers past their
 * half (OTHERS_SHARE): only what it adds counts (a channel another of them follows already costs nothing, its Shorts
 * feed 1 when it has none yet). In one of the owner's servers, never: it notes the server as theirs instead. In an
 * others' server its own rows always count, whatever note it had.
 */
export async function overShare(ctx: Ctx, guild: string, platform: Platform, key: string | null, shorts = false): Promise<boolean> {
  await noteOwn(ctx, guild);
  if (ctx.othersServer !== true) return false;
  const pool = await othersPool(ctx, guild, key), keyed = key !== null && pool.has;
  if (platform === "twitch") return !keyed && pool.twitch + 1 > OTHERS_SHARE.twitch;
  const cost = (keyed ? 0 : 1) + (shorts && !(key !== null && pool.hasShorts) ? 1 : 0);
  return cost > 0 && pool.feeds + cost > OTHERS_SHARE.feeds;
}
/** Whether turning Shorts on in this others' server would: one feed more for each of its YouTube channels without one in the pool. */
export async function shortsOverShare(ctx: Ctx, guild: string): Promise<boolean> {
  await noteOwn(ctx, guild);
  if (ctx.othersServer !== true) return false;
  await kvReady(ctx);
  // A FEATURED channel's Shorts feed is watched from code, so it counts too.
  const [row] = await ctx.shared.sql.query<{ n: number }>(`select count(distinct key) as n from streams_channels
    where guild_id = ? and platform = 'youtube' and state <> 'blocked' and shorts = 0
      and key not in (select key from streams_channels where platform = 'youtube' and shorts = 1 and state <> 'blocked'
        and (guild_id = ? or guild_id not in (select substr(key, ?) from kv where key >= ? and key < ?)))`, guild, guild, ...notOwn);
  const more = Number(row?.n ?? 0);
  return more > 0 && (await othersPool(ctx, guild, null)).feeds + more > OTHERS_SHARE.feeds;
}
/**
 * One outside lookup (a Twitch read, a YouTube feed read, an @name), counted before it's made: per minute, and @names
 * per day too (LOOKUPS, HANDLES). Each of the owner's servers has its own count; servers the owner doesn't run share
 * one (`streams:lookups:others`), so more of them don't add up to more. The words to say instead, or null.
 */
export async function spendLookup(ctx: Ctx, guild: string, handle = false): Promise<"minute" | "day" | null> {
  const others = ctx.othersServer === true, now = Date.now(), key = others ? "streams:lookups:others" : `streams:lookups:${guild}`;
  const minute = Math.floor(now / 60_000), day = Math.floor(now / 86_400_000);
  const used = await ctx.shared.kv.get<{ minute: number; n: number; day: number; handles: number }>(key);
  const n = used?.minute === minute ? used.n : 0, handles = used?.day === day ? used.handles : 0;
  if (n >= (others ? LOOKUPS.others : LOOKUPS.perMinute)) return "minute";
  if (handle && handles >= (others ? HANDLES.others : HANDLES.perDay)) return "day";
  await ctx.shared.kv.set(key, { minute, n: n + 1, day, handles: handles + (handle ? 1 : 0) });
  return null;
}

/** The plain words for a follow past others' half (OTHERS_SHARE). */
export const OVER_SHARE = "The bot's owner has set how many channels other servers can follow, and that's reached.";
/** Camel's limits on what the bot follows, in a server the owner doesn't run: no counts of the owner's. */
export const CAMEL_FULL_OTHERS = "The bot can't follow more channels right now. Ask its owner.";

/** Whether any server following a YouTube channel posts its Shorts (so the bot watches its Shorts feed). */
export async function anyShorts(ctx: Ctx, key: string): Promise<boolean> {
  const [row] = await ctx.shared.sql.query<{ n: number }>("select count(*) as n from streams_channels where platform = 'youtube' and key = ? and state = 'on' and shorts = 1", key);
  return (row?.n ?? 0) > 0;
}

/** A member's linked channel here, or the blocked row of one staff removed. */
export async function memberRow(ctx: Ctx, guild: string, user: string): Promise<Channel | null> {
  const [row] = await ctx.shared.sql.query<Channel>("select * from streams_channels where guild_id = ? and member_id = ? order by state = 'blocked' desc limit 1", guild, user);
  return row ?? null;
}

/** The ping roles channels here have of their own. */
export async function channelPingRoles(ctx: Ctx, guild: string): Promise<string[]> {
  const rows = await ctx.shared.sql.query<{ ping_role: string }>("select distinct ping_role from streams_channels where guild_id = ? and ping_role is not null", guild);
  return rows.map(row => row.ping_role);
}

/** Live rows (every server) not read for a while: the hourly safety net's. */
export async function staleLive(ctx: Ctx, before: number): Promise<Channel[]> {
  return ctx.shared.sql.query<Channel>("select * from streams_channels where live = 1 and platform = 'twitch' and coalesce(checked_at, 0) < ? order by checked_at limit 300", before);
}

/** The keys followed of a platform, every server (blocked ones aside). */
export async function followedKeys(ctx: Ctx, platform: Platform): Promise<string[]> {
  const rows = await ctx.shared.sql.query<{ key: string }>("select distinct key from streams_channels where platform = ? and state <> 'blocked'", platform);
  return rows.map(row => row.key);
}
