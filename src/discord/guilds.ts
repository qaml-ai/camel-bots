/**
 * What the Discord servers bots are in look like, for the team (migrations/061_guild_details.sql; the ops `servers`
 * tool, src/ops/servers.ts): their size, language, kind and owner, as the gateways' GUILD_CREATE and GUILD_UPDATE say
 * them. The shared app's go to discord_guilds through the directory (`BotDirectory.guildInstalled`), each own app's to
 * app_guilds here (app-gateways.ts).
 *
 * A big server's GUILD_CREATE carries its channels, threads, roles, emojis and members: `guildDetails` copies the few
 * fields out at once (checked, so a write can't fail on them), and the handlers write only the copy, so nothing holds
 * the payload while the row is written.
 */

import { transaction, type Db } from "../db.ts";
import { forgetServerCommands, invalidateServerCommands } from "./server-commands.ts";
import type { Snowflake } from "../types.ts";
import { isSnowflake } from "./api.ts";
import type { BotDirectory } from "./directory.ts";

/** A server's details as an event or Discord's REST API says them. A field left out (undefined) keeps what was stored. */
export interface GuildDetails {
  /** Its members now: GUILD_CREATE's member_count (the refresh writes Discord's approximate count itself). */
  memberCount?: number;
  /** Its preferred locale ("en-US", "pt-BR"): the language its community features use. */
  locale?: string;
  /** Its feature flags: COMMUNITY, VERIFIED, PARTNERED, ... */
  features?: string[];
  /** Its boost level (premium_tier, 0 to 3). */
  boostTier?: number;
  /** Its owner's Discord user id: compared with bots' owners, never shown. */
  ownerId?: Snowflake;
  /** When the app's bot joined it (GUILD_CREATE only). */
  joinedAt?: Date;
}

const INT_MAX = 2_147_483_647;
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const FEATURE = /^[A-Z0-9_]{1,64}$/;

/** The details in a GUILD_CREATE, GUILD_UPDATE or GET /guilds/{id} payload; anything missing or malformed is left out. */
export function guildDetails(data: unknown): GuildDetails {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const count = (value: unknown, max = INT_MAX) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
  const details: GuildDetails = {};
  const members = count(d.member_count);
  if (members !== undefined) details.memberCount = members;
  if (typeof d.preferred_locale === "string" && LOCALE.test(d.preferred_locale)) details.locale = d.preferred_locale;
  if (Array.isArray(d.features)) details.features = d.features.filter((f): f is string => typeof f === "string" && FEATURE.test(f)).slice(0, 100);
  const tier = count(d.premium_tier, 10);
  if (tier !== undefined) details.boostTier = tier;
  if (isSnowflake(d.owner_id)) details.ownerId = d.owner_id;
  const joined = typeof d.joined_at === "string" ? new Date(d.joined_at) : null;
  if (joined && !Number.isNaN(joined.getTime())) details.joinedAt = joined;
  return details;
}

/** The detail columns, in the order `detailValues` gives them. */
export const DETAIL_COLUMNS = "member_count, locale, features, boost_tier, owner_id, joined_at";

/** `DETAIL_COLUMNS` from an upsert's excluded row, each kept as `table` has it where the event left it out. */
export const detailUpdates = (table: string) =>
  DETAIL_COLUMNS.split(", ").map((column) => `${column} = coalesce(excluded.${column}, ${table}.${column})`).join(", ");

export const detailValues = (details: GuildDetails = {}) =>
  [details.memberCount ?? null, details.locale ?? null, details.features ?? null, details.boostTier ?? null, details.ownerId ?? null, details.joinedAt ?? null];

/** A server an own app's bot is in, with what its GUILD_CREATE or GUILD_UPDATE said. */
export interface AppGuild {
  id: Snowflake;
  name: string;
  details: GuildDetails;
}

/** An own app's GUILD_CREATE or GUILD_UPDATE, or its GUILD_DELETE (`removed`: the bot left, or was removed). */
export type AppGuildEvent = AppGuild & { removed: boolean };

/**
 * An own app's GUILD_CREATE, GUILD_UPDATE or GUILD_DELETE as the row it writes, or null for an outage (`unavailable`,
 * which isn't a removal) or a malformed payload. It copies what it needs: the payload can go.
 */
export function appGuildEvent(type: string, data: unknown): AppGuildEvent | null {
  const d = data as { id?: unknown; name?: unknown; unavailable?: unknown } | null;
  if (!d || !isSnowflake(d.id) || d.unavailable === true) return null;
  if (type === "GUILD_DELETE") return { id: d.id, name: "", details: {}, removed: true };
  return { id: d.id, name: typeof d.name === "string" ? d.name : "", details: guildDetails(data), removed: false };
}

/**
 * An own app's bot is in a server (its gateway said so): its row in app_guilds, installed. Returns whether its bot got
 * its channels there for this stay (`placed`): false for a server it just joined, until `appGuildPlaced`.
 */
export async function appGuildInstalled(db: Db, app: Snowflake, guild: AppGuild): Promise<{ placed: boolean }> {
  const { rows } = await db.query<{ placed: boolean }>(
    `insert into app_guilds (app, guild, name, installed, ${DETAIL_COLUMNS}) values ($1, $2, $3, true, $4, $5, $6, $7, $8, $9)
     on conflict (app, guild) do update set name = excluded.name, installed = true, updated_at = now(), ${detailUpdates("app_guilds")}
     returning placed`,
    [app, guild.id, guild.name, ...detailValues(guild.details)],
  );
  return { placed: rows[0]?.placed === true };
}

/**
 * The app's bot got its channels in a server it joined (every channel, `BotDirectory.bindJoined`, or the ones its owner
 * had picked): it isn't placed again while the app stays there, so its owner taking it out keeps it out.
 */
export async function appGuildPlaced(db: Db, app: Snowflake, guild: Snowflake): Promise<void> {
  await db.query("update app_guilds set placed = true where app = $1 and guild = $2", [app, guild]);
}

/** One own-app bot's place in a server decided (`placeUnplaced`, and the app's GUILD_CREATE in app-gateways.ts). */
export interface AutoBound {
  app: Snowflake;
  bot: string;
  guild: Snowflake;
  /** join: its app joined the server; backfill: it was in the server before this existed. */
  reason: "join" | "backfill";
}

/** The log line of every bot put in every channel of a server without anyone picking it, so each can be audited. */
export const logAutoBound = (bound: AutoBound) => console.log(JSON.stringify({ type: "auto_bound", ...bound }));

/**
 * Every server an own app is in whose bot isn't placed there yet (app_guilds.placed): the servers it was in before a
 * join placed it (migrations/125), and any join whose GUILD_CREATE handling failed. One with no binding gets every
 * channel (`bindJoined`, logged `auto_bound`, reason backfill), unless its bot was added there before (an ops
 * `bot_bound` event, kept 14 days) and has no binding now: its owner took it out, so it stays out (logged
 * `auto_bound_skipped`). One with a binding keeps it. Each is placed after, so a second run finds nothing to do; runs at
 * once (two nodes starting, a GUILD_CREATE meanwhile) bind a server once, as `bindJoined` does nothing where a binding
 * is. Apps with no bot are left: a bot moved onto one later gets every channel at its next GUILD_CREATE.
 */
export async function placeUnplaced(db: Db, directory: Pick<BotDirectory, "bindJoined">): Promise<{ bound: number; skipped: number; kept: number }> {
  const { rows } = await db.query<{ app: string; guild: string; bot: string; bound: boolean; added_before: boolean }>(`
    select g.app, g.guild, d.bot,
      exists (select 1 from discord_bindings b where b.bot = d.bot and b.guild = g.guild) as bound,
      exists (select 1 from ops_events e where e.kind = 'bot_bound' and e.subject = d.bot and e.detail->>'guild' = g.guild) as added_before
    from app_guilds g join discord_bots d on d.app = g.app
    where g.installed and not g.placed order by g.app, g.guild`);
  let bound = 0, skipped = 0, kept = 0;
  for (const row of rows) {
    if (row.bound) kept++;
    else if (row.added_before) {
      skipped++;
      console.log(JSON.stringify({ type: "auto_bound_skipped", app: row.app, bot: row.bot, guild: row.guild, reason: "unbound_by_owner" }));
    } else if (await directory.bindJoined(row.bot, row.guild)) {
      bound++;
      logAutoBound({ app: row.app, bot: row.bot, guild: row.guild, reason: "backfill" });
    } else kept++;
    await appGuildPlaced(db, row.app, row.guild);
  }
  return { bound, skipped, kept };
}

/**
 * An own app's bot left a server, or was removed (a GUILD_DELETE without `unavailable`). A server with no row yet gets
 * one, not installed: a refresh listing it from before (src/ops/servers.ts) then sees the gateway's newer word. Joining
 * again places its bot again (`placed`).
 */
export async function appGuildRemoved(db: Db, app: Snowflake, guild: Snowflake): Promise<void> {
  await transaction(db, async sql => {
    await sql.query(
      `insert into app_guilds (app, guild, name, installed) values ($1, $2, '', false)
       on conflict (app, guild) do update set installed = false, placed = false, updated_at = now()`,
      [app, guild],
    );
    await forgetServerCommands(sql, app, guild);
  });
  invalidateServerCommands(db, undefined, guild);
}
