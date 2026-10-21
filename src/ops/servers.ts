import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { isSnowflake } from "../discord/api.ts";
import { AppUnavailable, type DiscordApps } from "../discord/apps.ts";
import { guildDetails } from "../discord/guilds.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import { clip } from "./events.ts";
import { TEAM_SQL, USAGE_SQL } from "./queries.ts";

/**
 * What the Discord servers bots are in look like, for the team (migrations/061_guild_details.sql;
 * docs/operations/observability.md): the `servers` tool's rows, and the refresh that keeps their counts.
 *
 * The gateways keep each server's details as its events say them (src/discord/guilds.ts), but only GUILD_CREATE says a
 * member count, and a session handed off on a deploy resumes, so no GUILD_CREATE comes again for servers joined before.
 * So every SERVERS_REFRESH_MS, on the watcher's node and its own timer (src/ops/watcher.ts), `refreshServers` asks
 * Discord for each app's servers with their approximate member and online counts (GET /users/@me/guilds
 * ?with_counts=true): the shared app's with its token, then each ready own app's with its own, one after another with a
 * gap, through the apps' usual REST clients (their rate limits; a 401 marks an own app's token needs_token, as anywhere).
 *
 * The shared app's `discord_guilds.installed` is product state (the server picker, the builder's "add it first"): only
 * its gateway's GUILD_CREATE and GUILD_DELETE change it, never this. The refresh updates the counts, features and names,
 * and adds a server the gateway never told us of. An own app's app_guilds rows are ours alone: the refresh marks the
 * ones no longer listed gone, but only from a complete, non-empty listing, never a row the gateway wrote since the
 * listing began (its word is newer), and not when more than REMOVE_CAP of them would go (Discord answering short).
 * Servers whose owner, locale and boost level no event said are read one by one (GET /guilds/{id}), the ones checked
 * longest ago first, a few a refresh. Tokens are never logged or stored here; errors are clipped and redacted.
 */
export const SERVERS_REFRESH_MS = 6 * 3600_000;

/** Discord's most servers a page of GET /users/@me/guilds. */
const PAGE = 200;
const INT_MAX = 2_147_483_647;
/** An own app's servers marked gone in one refresh: at most this share of its servers, or `min`. */
export const REMOVE_CAP = { share: 0.2, min: 5 };

export interface ServersRefreshOptions {
  /** The shared camel app's REST client. */
  shared: DiscordRest;
  /** Own apps: each ready one (not needs_token or disabled) is listed with its own client (`DiscordApps.client`). */
  apps?: DiscordApps;
  /** Between one app's reads and the next (default 1 s). */
  gapMs?: number;
  /** Servers with no owner known read one by one (GET /guilds/{id}), at most this many per app a refresh (default 100). */
  detailsPerApp?: number;
  /** Pages read for one app before its listing counts as incomplete (default 50: 10,000 servers). */
  maxPages?: number;
  /** Stops it between one request and the next (a drain): what it read so far is kept. */
  signal?: AbortSignal;
}

/**
 * What a refresh did: apps listed, failed (logged) and skipped (no longer ready), servers listed, marked gone and
 * detailed, and whether `signal` stopped it.
 */
export interface ServersRefreshed {
  apps: number;
  failed: number;
  skipped: number;
  guilds: number;
  removed: number;
  detailed: number;
  stopped: boolean;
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
 * far. `complete` is false past `maxPages` pages, or when a full page doesn't move on: then nothing is marked gone.
 */
export async function listGuilds(rest: DiscordRest, maxPages = 50): Promise<{ guilds: ListedGuild[]; complete: boolean }> {
  const listed = new Map<Snowflake, ListedGuild>();
  let after: bigint | null = null;
  for (let page = 0; page < maxPages; page++) {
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
const failed = (app: Snowflake | null, step: string, error: unknown) =>
  console.error(JSON.stringify({ type: "ops_servers_refresh_failed", app: app ?? "shared", step, error: clip(error, 200) }));

/**
 * One app's servers, their counts read now: `app` null for the shared app (discord_guilds, whose `installed` it never
 * changes), else an own app's id (app_guilds). The rows the gateway wrote while the listing was read are left to it.
 */
async function refreshApp(db: Db, rest: DiscordRest, app: Snowflake | null, options: ServersRefreshOptions): Promise<{ guilds: number; removed: number; detailed: number }> {
  const table = app ? "app_guilds" : "discord_guilds";
  const keys = app ? "app, guild" : "guild";
  /** The app's rows only (an own app's): `app = $n`, with the app as the last parameter. */
  const scoped = (params: unknown[]) => ({ where: app ? `app = $${params.length + 1} and ` : "", params: app ? [...params, app] : params });
  // Postgres' clock, as updated_at is: a row written after this is the gateway's newer word.
  const { rows: [{ at: began }] } = await db.query("select clock_timestamp() as at");
  const { guilds, complete } = await listGuilds(rest, options.maxPages);
  const rows = guilds.map((guild) => ({
    guild: guild.id, name: typeof guild.name === "string" ? guild.name : null, features: guildDetails({ features: guild.features }).features ?? null,
    members: count(guild.approximate_member_count), online: count(guild.approximate_presence_count),
  }));
  const ids = rows.map((row) => row.guild);
  // A server added here is in it, so `installed`; one the gateway knows keeps its own (and, for the shared app, its time).
  const installs = app ? `, installed = true, updated_at = case when ${table}.installed then ${table}.updated_at else now() end` : "";
  await db.query(`
    insert into ${table} (${keys}, name, installed, features, member_count, online_count, counted_at)
    select ${app ? "$3, " : ""}g.guild, coalesce(g.name, ''), true, g.features, g.members, g.online, now()
    from jsonb_to_recordset($1::jsonb) as g (guild text, name text, features text[], members integer, online integer)
    on conflict (${keys}) do update set name = coalesce(nullif(excluded.name, ''), ${table}.name), features = coalesce(excluded.features, ${table}.features),
      member_count = coalesce(excluded.member_count, ${table}.member_count), online_count = coalesce(excluded.online_count, ${table}.online_count),
      counted_at = excluded.counted_at${installs}
    where ${table}.updated_at < $2`, scoped([JSON.stringify(rows), began]).params);
  let removed = 0;
  if (app && complete && rows.length) {
    const gone = scoped([ids, began]);
    const { rows: [{ going, of }] } = await db.query(`
      select count(*) filter (where updated_at < $2 and not (guild = any($1::text[])))::int as going, count(*)::int as of
      from app_guilds where ${gone.where}installed`, gone.params);
    if (going > Math.max(REMOVE_CAP.min, Math.floor(of * REMOVE_CAP.share))) {
      // Far more gone at once than an app loses in 6 hours: more likely Discord answered short. Kept; said once.
      console.error(JSON.stringify({ type: "ops_servers_removal_skipped", app, going, of }));
    } else if (going) {
      const { rowCount } = await db.query(`
        update app_guilds set installed = false, placed = false, updated_at = now()
        where ${gone.where}installed and updated_at < $2 and not (guild = any($1::text[]))`, gone.params);
      removed = rowCount ?? 0;
    }
  }
  // Owner, locale and boost level, where no event said them yet: one GET /guilds/{id} each, the longest unchecked first.
  const unread = scoped([ids, Math.max(0, Math.floor(options.detailsPerApp ?? 100))]);
  const { rows: missing } = await db.query(`
    select guild from ${table} where ${unread.where}installed and owner_id is null and guild = any($1::text[])
    order by details_checked_at nulls first, guild limit $2`, unread.params);
  let detailed = 0;
  for (const { guild } of missing) {
    if (options.signal?.aborted) break;
    const checked = scoped([guild]);
    await db.query(`update ${table} set details_checked_at = now() where ${checked.where}guild = $1`, checked.params);
    let details;
    try {
      details = guildDetails(await rest.get(`/guilds/${guild}`));
    } catch (error) {
      // One server gone or not ours to read: the next. Anything else (a token refused, a rate limit, no answer): the
      // rest of this app's wait for the next refresh, starting with them.
      if (error instanceof DiscordApiError && (error.status === 403 || error.status === 404)) continue;
      failed(app, "details", error);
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
  const done: ServersRefreshed = { apps: 0, failed: 0, skipped: 0, guilds: 0, removed: 0, detailed: 0, stopped: false };
  const one = async (app: Snowflake | null, rest: () => Promise<DiscordRest | null>) => {
    try {
      const client = await rest();
      if (!client) return void done.skipped++;
      const read = await refreshApp(db, client, app, options);
      done.apps++;
      done.guilds += read.guilds;
      done.removed += read.removed;
      done.detailed += read.detailed;
    } catch (error) {
      done.failed++;
      failed(app, "list", error);
    }
  };
  await one(null, async () => options.shared);
  const { apps, signal } = options;
  for (const app of apps && !signal?.aborted ? await apps.ready() : []) {
    if (signal?.aborted || !(await sleep(options.gapMs ?? 1000, true, signal ? { signal } : {}).catch(() => false))) break;
    // No longer ready (a 401 since, or removed): skipped, its rows left as they are.
    await one(app.applicationId, () => apps!.client(app.applicationId).then((client) => client.rest, (error) => {
      if (error instanceof AppUnavailable) return null;
      throw error;
    }));
  }
  done.stopped = signal?.aborted === true;
  console.log(JSON.stringify({ type: "metric", name: "ops_servers_refresh", ...done }));
  return done;
}

const iso = (value: Date | null | undefined) => value ? value.toISOString() : null;
/** When a snowflake was made: its top 42 bits are ms since Discord's epoch (2015). */
const createdAt = (id: string) => isSnowflake(id) ? new Date(Number((BigInt(id) >> 22n) + 1420070400000n)).toISOString() : null;

/**
 * One row per Discord server an app of ours is in, so no server counts twice: the shared camel app's row and each
 * ready own app's for it (kept apart in discord_guilds and app_guilds) merged by its id. `apps` names each app in it;
 * its name and details are the freshest row's that has them (a row's freshness: its gateway write or its count, the
 * later), its member and online counts the latest counted, `joined_at` when the first of our apps joined. Our bots in
 * it are all of theirs, and their last 7 days (USAGE_SQL), by the server each event came from (bot_events.guild): its
 * used events, quiet ones included (as the bots tool's events_7d), and the people they did something visible for
 * (quiet use reaches nobody; a person once however many of its bots they used); an event with no server (a DM, a
 * schedule, an agent's turn started from neither, or one recorded before migrations/063) counts in every server its bot
 * is in, as all of them did before. `used_7d` and `heard_7d` are the server's own alone: events that came from it, used
 * (quiet ones included) and heard. The week's events are read once, by bot, person and server. Never the owner's id,
 * nor anything of a message.
 */
export async function dashboardServers(db: Db, team: string[]) {
  const { rows } = await db.query(`
    with installs as materialized (
      select null::text as app, 'shared camel app' as label, g.guild, g.name, g.member_count, g.online_count, g.locale, g.features, g.boost_tier,
        g.owner_id, g.joined_at, g.counted_at, greatest(g.updated_at, g.counted_at) as fresh,
        array(select b.bot from discord_bindings b join discord_bots d using (bot) where b.guild = g.guild and d.app is null) as bots
      from discord_guilds g where g.installed
      union all
      select g.app, 'own app: ' || a.name, g.guild, g.name, g.member_count, g.online_count, g.locale, g.features, g.boost_tier,
        g.owner_id, g.joined_at, g.counted_at, greatest(g.updated_at, g.counted_at), array(select d.bot from discord_bots d where d.app = g.app)
      from app_guilds g join discord_apps a on a.application_id = g.app and a.status = 'ready' where g.installed
    ),
    servers as (
      select guild, (array_agg(name order by fresh desc))[1] as name, array_agg(label order by app is not null, label) as apps,
        (array_agg(member_count order by counted_at desc nulls last, fresh desc) filter (where member_count is not null))[1] as member_count,
        (array_agg(online_count order by counted_at desc nulls last, fresh desc) filter (where online_count is not null))[1] as online_count,
        max(counted_at) as counted_at, min(joined_at) as joined_at,
        (array_agg(locale order by fresh desc) filter (where locale is not null))[1] as locale,
        (array_agg(boost_tier order by fresh desc) filter (where boost_tier is not null))[1] as boost_tier,
        (array_agg(owner_id order by fresh desc) filter (where owner_id is not null))[1] as owner_id
      from installs group by guild
    ),
    features as (select distinct on (guild) guild, features from installs where features is not null order by guild, fresh desc),
    bots as (select i.guild, array_agg(distinct x.bot) as bots from installs i cross join lateral unnest(i.bots) x (bot) group by i.guild),
    -- The week's events, read once: by bot, person and the server each came from, with how many were used and heard.
    pairs as materialized (
      select e.bot, e.user_id, e.guild, count(*) filter (where u.usage in ('used', 'quiet'))::int as used,
        bool_or(u.usage = 'used') as seen, count(*) filter (where u.usage = 'heard')::int as heard
      from bot_events e cross join lateral (select ${USAGE_SQL("e")} as usage) u
      where e.at > now() - interval '7 days' group by e.bot, e.user_id, e.guild
    ),
    -- The used events that say no server, by bot and person (heard ones left out first: they are most of the rows, and
    -- each of these is joined to every server its bot is in).
    unplaced as (
      select bot, user_id, sum(used)::int as used, bool_or(seen) as seen from pairs where guild is null group by bot, user_id having sum(used) > 0
    ),
    -- Each server's used events: its own, and its bots' that say no server.
    week as (
      select x.guild, sum(x.used)::int as events_7d, count(distinct x.user_id) filter (where x.seen)::int as people_reached_7d
      from (
        select p.guild, p.user_id, p.used, p.seen from pairs p where p.guild is not null and p.used > 0
        union all
        select b.guild, u.user_id, u.used, u.seen from bots b cross join lateral unnest(b.bots) x (bot) join unplaced u on u.bot = x.bot
      ) x group by x.guild
    ),
    own as (select guild, sum(used)::int as used, sum(heard)::int as heard from pairs where guild is not null group by guild)
    select s.*, f.features, coalesce(b.bots, '{}') as bots,
      array(select d.name from discord_bots d where d.bot = any(b.bots) order by d.name) as bot_names,
      coalesce(w.events_7d, 0) as events_7d, coalesce(w.people_reached_7d, 0) as people_reached_7d, coalesce(o.used, 0) as used_7d, coalesce(o.heard, 0) as heard_7d,
      case when s.owner_id is null then null else exists (select 1 from app_bots o where o.bot = any(b.bots) and o.owner = s.owner_id) end as owner_is_builder,
      coalesce(cardinality(b.bots), 0) > 0 and not exists (
        select 1 from unnest(b.bots) x (bot) left join app_bots o on o.bot = x.bot where o.owner is null or not ${TEAM_SQL("o.owner")}) as team
    from servers s left join features f using (guild) left join bots b using (guild) left join week w using (guild) left join own o using (guild)
    order by s.member_count desc nulls last, s.name, s.guild`, [team]);
  return rows.map((row) => {
    const features = row.features as string[] | null;
    return {
      guild: row.guild as string, name: row.name as string, apps: row.apps as string[],
      members: row.member_count as number | null, online: row.online_count as number | null, locale: row.locale as string | null,
      community: features ? features.includes("COMMUNITY") : null,
      verified_or_partnered: features ? features.includes("VERIFIED") || features.includes("PARTNERED") : null,
      boost_tier: row.boost_tier as number | null, created: createdAt(row.guild), joined_at: iso(row.joined_at), counted_at: iso(row.counted_at),
      owner_is_builder: row.owner_is_builder as boolean | null, bots: row.bot_names as string[],
      events_7d: row.events_7d as number, people_reached_7d: row.people_reached_7d as number, used_7d: row.used_7d as number, heard_7d: row.heard_7d as number,
      team: row.team as boolean,
    };
  });
}
