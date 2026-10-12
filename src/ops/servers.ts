import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { isSnowflake } from "../discord/api.ts";
import { AppUnavailable, type DiscordApps } from "../discord/apps.ts";
import { guildDetails } from "../discord/guilds.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import { clip } from "./events.ts";
import { TEAM_SQL } from "./queries.ts";

/**
 * What the Discord servers bots are in look like, for the team (migrations/049_guild_details.sql;
 * docs/operations/observability.md): the `servers` tool's rows, and the refresh that keeps their counts.
 *
 * The gateways keep each server's details as its events say them (src/discord/guilds.ts), but only GUILD_CREATE says a
 * member count, and a session handed off on a deploy resumes, so no GUILD_CREATE comes again for servers joined before.
 * So every SERVERS_REFRESH_MS, on the watcher's node (src/ops/watcher.ts `refreshExternal`), `refreshServers` asks
 * Discord for each app's servers with their approximate member and online counts (GET /users/@me/guilds
 * ?with_counts=true): the shared app's with its token, then each ready own app's with its own, one after another with a
 * gap, through the apps' usual REST clients (their rate limits; a 401 marks an own app's token needs_token, as anywhere).
 * Servers the gateway never told us of are added; ones no longer listed are marked not installed, but only from a
 * complete listing, and never a row the gateway wrote since the listing began (its word is newer). Servers whose
 * owner, locale and boost level were never read (no GUILD_CREATE since this was added) are read one by one
 * (GET /guilds/{id}), a few a refresh. Tokens are never logged or stored here; errors are clipped and redacted.
 */
export const SERVERS_REFRESH_MS = 6 * 3600_000;

/** Discord's most servers a page of GET /users/@me/guilds. */
const PAGE = 200;
/** Pages read for one app before its listing counts as incomplete (10,000 servers). */
const MAX_PAGES = 50;
const INT_MAX = 2_147_483_647;

export interface ServersRefreshOptions {
  /** The shared camel app's REST client. */
  shared: DiscordRest;
  /** Own apps: each ready one (not needs_token or disabled) is listed with its own client (`DiscordApps.client`). */
  apps?: DiscordApps;
  /** Between one app's reads and the next (default 1 s). */
  gapMs?: number;
  /** Servers with no owner known read one by one (GET /guilds/{id}), at most this many per app a refresh (default 100). */
  detailsPerApp?: number;
}

/** What a refresh did: apps listed, failed (logged) and skipped (no longer ready), servers listed, marked gone and detailed. */
export interface ServersRefreshed {
  apps: number;
  failed: number;
  skipped: number;
  guilds: number;
  removed: number;
  detailed: number;
}

interface ListedGuild {
  id: Snowflake;
  name?: unknown;
  features?: unknown;
  approximate_member_count?: unknown;
  approximate_presence_count?: unknown;
}

/**
 * Every server the app's bot is in, with approximate counts: a page of 200 at a time, each `after` the highest id so
 * far. `complete` is false past MAX_PAGES pages, or when a full page doesn't move on: then nothing is marked gone.
 */
export async function listGuilds(rest: DiscordRest): Promise<{ guilds: ListedGuild[]; complete: boolean }> {
  const listed = new Map<Snowflake, ListedGuild>();
  let after: bigint | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const guilds: unknown = await rest.get("/users/@me/guilds", { query: { limit: PAGE, with_counts: true, ...(after !== null ? { after: String(after) } : {}) } });
    if (!Array.isArray(guilds)) throw new Error("Discord's list of servers isn't a list");
    let last: bigint | null = after;
    for (const guild of guilds as ListedGuild[]) {
      if (!isSnowflake(guild?.id)) continue;
      listed.set(guild.id, guild);
      if (last === null || BigInt(guild.id) > last) last = BigInt(guild.id);
    }
    if (guilds.length < PAGE) return { guilds: [...listed.values()], complete: true };
    if (last === after) break;
    after = last;
  }
  return { guilds: [...listed.values()], complete: false };
}

const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= INT_MAX ? value : null;

/**
 * One app's servers, its counts read now: `app` null for the shared app (discord_guilds), else an own app's id
 * (app_guilds). The rows the gateway wrote while the listing was read are left to it.
 */
async function refreshApp(db: Db, rest: DiscordRest, app: Snowflake | null, detailsPerApp: number): Promise<{ guilds: number; removed: number; detailed: number }> {
  const table = app ? "app_guilds" : "discord_guilds";
  const keys = app ? "app, guild" : "guild";
  /** The app's rows only (an own app's): `app = $n`, with the app as the last parameter. */
  const scoped = (params: unknown[]) => ({ where: app ? `app = $${params.length + 1} and ` : "", params: app ? [...params, app] : params });
  // Postgres' clock, as updated_at is: a row written after this is the gateway's newer word.
  const { rows: [{ at: began }] } = await db.query("select clock_timestamp() as at");
  const { guilds, complete } = await listGuilds(rest);
  const rows = guilds.map((guild) => ({
    guild: guild.id, name: typeof guild.name === "string" ? guild.name : null, features: guildDetails({ features: guild.features }).features ?? null,
    members: count(guild.approximate_member_count), online: count(guild.approximate_presence_count),
  }));
  const ids = rows.map((row) => row.guild);
  const upsert = scoped([JSON.stringify(rows), began]);
  await db.query(`
    insert into ${table} (${keys}, name, installed, features, member_count, online_count, counted_at)
    select ${app ? "$3, " : ""}g.guild, coalesce(g.name, ''), true, g.features, g.members, g.online, now()
    from jsonb_to_recordset($1::jsonb) as g (guild text, name text, features text[], members integer, online integer)
    on conflict (${keys}) do update set name = coalesce(nullif(excluded.name, ''), ${table}.name), features = coalesce(excluded.features, ${table}.features),
      member_count = coalesce(excluded.member_count, ${table}.member_count), online_count = coalesce(excluded.online_count, ${table}.online_count),
      counted_at = excluded.counted_at, installed = true, updated_at = case when ${table}.installed then ${table}.updated_at else now() end
    where ${table}.updated_at < $2`, upsert.params);
  let removed = 0;
  if (complete) {
    const gone = scoped([ids, began]);
    const { rowCount } = await db.query(`
      update ${table} set installed = false, updated_at = now()
      where ${gone.where}installed and updated_at < $2 and not (guild = any($1::text[]))`, gone.params);
    removed = rowCount ?? 0;
  }
  // Owner, locale and boost level, where no GUILD_CREATE said them yet: one GET /guilds/{id} each, a few a refresh.
  const unread = scoped([ids, Math.max(0, Math.floor(detailsPerApp))]);
  const { rows: missing } = await db.query(`
    select guild from ${table} where ${unread.where}installed and owner_id is null and guild = any($1::text[]) order by guild limit $2`, unread.params);
  let detailed = 0;
  for (const { guild } of missing) {
    let details;
    try {
      details = guildDetails(await rest.get(`/guilds/${guild}`));
    } catch (error) {
      // Gone, or not allowed: the next one. Anything else (a rate limit, no answer): the rest wait for the next refresh.
      if (error instanceof DiscordApiError && (error.status === 403 || error.status === 404)) continue;
      console.error(JSON.stringify({ type: "ops_servers_refresh_failed", app: app ?? "shared", step: "details", error: clip(error, 200) }));
      break;
    }
    const update = scoped([guild, details.locale ?? null, details.features ?? null, details.boostTier ?? null, details.ownerId ?? null]);
    await db.query(`
      update ${table} set locale = coalesce($2, locale), features = coalesce($3, features), boost_tier = coalesce($4, boost_tier), owner_id = $5
      where ${update.where}guild = $1 and owner_id is null`, update.params);
    detailed++;
  }
  return { guilds: rows.length, removed, detailed };
}

/** Every app's servers and their counts, now: see the top of this file. A failed app is logged and skipped. */
export async function refreshServers(db: Db, options: ServersRefreshOptions): Promise<ServersRefreshed> {
  const done: ServersRefreshed = { apps: 0, failed: 0, skipped: 0, guilds: 0, removed: 0, detailed: 0 };
  const detailsPerApp = options.detailsPerApp ?? 100;
  const one = async (app: Snowflake | null, rest: () => Promise<DiscordRest | null>) => {
    try {
      const client = await rest();
      if (!client) return void done.skipped++;
      const read = await refreshApp(db, client, app, detailsPerApp);
      done.apps++;
      done.guilds += read.guilds;
      done.removed += read.removed;
      done.detailed += read.detailed;
    } catch (error) {
      done.failed++;
      console.error(JSON.stringify({ type: "ops_servers_refresh_failed", app: app ?? "shared", error: clip(error, 200) }));
    }
  };
  await one(null, async () => options.shared);
  const { apps } = options;
  for (const app of apps ? await apps.ready() : []) {
    await sleep(options.gapMs ?? 1000);
    // No longer ready (a 401 since, or removed): skipped, its rows left as they are.
    await one(app.applicationId, () => apps!.client(app.applicationId).then((client) => client.rest, (error) => {
      if (error instanceof AppUnavailable) return null;
      throw error;
    }));
  }
  console.log(JSON.stringify({ type: "metric", name: "ops_servers_refresh", ...done }));
  return done;
}

const iso = (value: Date | null | undefined) => value ? value.toISOString() : null;
/** When a snowflake was made: its top 42 bits are ms since Discord's epoch (2015). */
const createdAt = (id: string) => isSnowflake(id) ? new Date(Number((BigInt(id) >> 22n) + 1420070400000n)).toISOString() : null;

/**
 * One row per server an app of ours is in (the shared camel app's, and each own app's): its size, language and kind,
 * whether its owner made a bot in it (a personal server), our bots in it and their last 7 days. bot_events has no
 * server, so a bot's events and people count in each server it is in. Never the owner's id, nor anything of a message.
 */
export async function dashboardServers(db: Db, team: string[]) {
  const { rows } = await db.query(`
    with installs as (
      select null::text as app, g.guild, g.name, g.member_count, g.online_count, g.locale, g.features, g.boost_tier, g.owner_id, g.joined_at, g.counted_at,
        array(select b.bot from discord_bindings b join discord_bots d using (bot) where b.guild = g.guild and d.app is null) as bots
      from discord_guilds g where g.installed
      union all
      select g.app, g.guild, g.name, g.member_count, g.online_count, g.locale, g.features, g.boost_tier, g.owner_id, g.joined_at, g.counted_at,
        array(select d.bot from discord_bots d where d.app = g.app) as bots
      from app_guilds g where g.installed
    ),
    week as (select bot, count(*)::int as n from bot_events where at > now() - interval '7 days' group by bot)
    select i.app, a.name as app_name, i.guild, i.name, i.member_count, i.online_count, i.locale, i.features, i.boost_tier, i.joined_at, i.counted_at,
      array(select d.name from discord_bots d where d.bot = any(i.bots) order by d.name) as bot_names,
      (select coalesce(sum(w.n), 0)::int from week w where w.bot = any(i.bots)) as events_7d,
      (select count(distinct e.user_id)::int from bot_events e where e.bot = any(i.bots) and e.at > now() - interval '7 days') as people_reached_7d,
      case when i.owner_id is null then null else exists (select 1 from app_bots b where b.bot = any(i.bots) and b.owner = i.owner_id) end as owner_is_builder,
      cardinality(i.bots) > 0 and not exists (
        select 1 from unnest(i.bots) x (bot) left join app_bots b on b.bot = x.bot where b.owner is null or not ${TEAM_SQL("b.owner")}) as team
    from installs i left join discord_apps a on a.application_id = i.app
    order by i.member_count desc nulls last, i.name, i.guild, i.app nulls first`, [team]);
  return rows.map((row) => {
    const features = row.features as string[] | null;
    return {
      guild: row.guild as string, name: row.name as string, app: row.app ? `own app: ${(row.app_name ?? row.app) as string}` : "shared camel app",
      members: row.member_count as number | null, online: row.online_count as number | null, locale: row.locale as string | null,
      community: features ? features.includes("COMMUNITY") : null,
      verified_or_partnered: features ? features.includes("VERIFIED") || features.includes("PARTNERED") : null,
      boost_tier: row.boost_tier as number | null, created: createdAt(row.guild), joined_at: iso(row.joined_at), counted_at: iso(row.counted_at),
      owner_is_builder: row.owner_is_builder as boolean | null, bots: row.bot_names as string[],
      events_7d: row.events_7d as number, people_reached_7d: row.people_reached_7d as number, team: row.team as boolean,
    };
  });
}
