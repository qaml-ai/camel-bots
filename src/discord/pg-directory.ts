import { CAMEL_APP_RULES, countRefusal, type CamelRule } from "./camel-app-rules.ts";
import { publicRename } from "./public-names.ts";
import { PUBLIC_CAPABILITIES } from "./public-consent.ts";
/**
 * The Postgres `BotDirectory` (tables in migrations/001_discord.sql). Collisions are checked with `checkCollision`
 * under transaction-scoped advisory locks: one per bot, then one per guild in id order, so a bind and a rename that
 * would collide can't both pass, and lock order never cycles. A bot's released handlers are read from the version it
 * runs (bot_releases, bot_versions.handlers) in the same query as its profile: no copy here to fall out of step.
 * What changes a server's camel bots (adding, removing, renaming or moving one) also queues that server's profile
 * (server-profiles.ts), in the same transaction.
 */

import type { Db, Sql } from "../db.ts";
import { ServerCommands, withServerCommandLock, queueBotServerCommands, queueServerCommandSync, forgetServerCommands, invalidateServerCommands } from "./server-commands.ts";
import { invalidatePublicServers, lockPublicBot } from "./public-consent.ts";
import { transaction } from "../db.ts";
import type { BotManifest, HandlerName, Snowflake } from "../types.ts";
import { ALL_CHANNELS, BindingConflict, type BindOptions, checkCollision, validateChannels, validateProfile, type AppBot, type Binding, type BotDirectory, type BotProfile, type CreatedChannel, type DmTalk, type GuildBot, type ModerationAction } from "./directory.ts";
import type { BreakerTrip } from "./breaker.ts";
import { safetyLimitsFrom, type SafetyLimits } from "../shared/safety-limits.ts";
import { DETAIL_COLUMNS, detailUpdates, detailValues, type GuildDetails } from "./guilds.ts";
import { retryRefusedWebhooks } from "./personas.ts";
import { forgetApplied, queueBotGuilds, queueGuilds, retryRefusedName } from "./server-profiles.ts";
import type { ChannelVisibility } from "./visibility.ts";

interface BotRow {
  bot: string;
  name: string;
  description: string | null;
  prefix: string | null;
  app: string | null;
}

/** Name checks in the UI run before the write. Serialize the write with ownership transfers too. */
async function checkOwnerName(sql: Sql, bot: string, name: string) {
  const { rows: [b] } = await sql.query("select owner from app_bots where bot = $1 for share", [bot]);
  if (!b) return;
  await sql.query("select id from users where id = $1 for update", [b.owner]);
  const { rowCount } = await sql.query(`select 1 from app_bots a join discord_bots d using (bot)
    where a.owner = $1 and a.bot <> $2 and d.name = $3`, [b.owner, bot, name]);
  if (rowCount) throw new BindingConflict(`You already have a bot called ${name}. Pick another name.`);
}

/** A move authorized before a transfer must still belong to the same person when it writes. */
async function checkAppOwner(sql: Sql, bot: string, app: Snowflake | null, person: string) {
  const { rows: [b] } = await sql.query("select owner from app_bots where bot = $1 for share", [bot]);
  if (b?.owner !== person) throw new BindingConflict("The bot changed owner. Only its current owner can move it.");
  if (app && !(await sql.query("select 1 from discord_apps where application_id = $1 and owner = $2 for share", [app, person])).rowCount)
    throw new BindingConflict("Only the current owner of this Discord app can move it.");
}

const LOCK_BOT = 0x6273; // "bs"
const LOCK_GUILD = 0x6267; // "bg"

function profile(row: BotRow): BotProfile {
  return {
    id: row.bot, name: row.name, ...(row.description !== null ? { description: row.description } : {}), ...(row.prefix !== null ? { prefix: row.prefix } : {}),
    ...(row.app ? { app: row.app } : {}),
  };
}

async function lockBot(sql: Sql, bot: string) {
  await sql.query("select pg_advisory_xact_lock($1, hashtext($2))", [LOCK_BOT, bot]);
}

async function lockGuilds(sql: Sql, guilds: Snowflake[]) {
  for (const guild of [...new Set(guilds)].sort()) await sql.query("select pg_advisory_xact_lock($1, hashtext($2))", [LOCK_GUILD, guild]);
}

const BOT_COLUMNS = "b.bot, b.name, b.description, b.prefix, b.app";
/** `v.handlers`, the released version's, beside `b` (a discord_bots row): primary-key lookups, null without a release. */
const RELEASED = "left join bot_releases r on r.bot = b.bot left join bot_versions v on v.bot = r.bot and v.version = r.version";
/**
 * Whether a bot chats in DMs now (BotDirectory.dmChats), over its discord_bots row `b`, its released version `v` and
 * its app_bots row `a` (each may be missing). The web's bot view says the same (src/api/bots.ts `chatsInDms`).
 */
export const DM_CHATS_SQL = (b: string, v: string, a: string) => `(${b}.app is null and ${b}.manifest is not null
  and coalesce((${b}.manifest ->> 'dmChat')::boolean, ${b}.dm_chat_carried) and (${v}.handlers is null or 'message' = any (${v}.handlers))
  and not coalesce(${a}.paused, false))`;

interface CreatedRow { guild: string; parent: string | null; kind: CreatedChannel["kind"]; name: string; channel: string | null; created_at: Date }
const CREATED_COLUMNS = "guild, parent, kind, name, channel, created_at";
const created = (row: CreatedRow): CreatedChannel => ({ guild: row.guild, parent: row.parent, kind: row.kind, name: row.name, channel: row.channel, at: row.created_at.getTime() });

/** The shared app's bots in a guild: the ones a shared bot's name and prefix must not collide with. */
async function guildProfiles(sql: Sql | Db, guild: Snowflake): Promise<BotProfile[]> {
  const { rows } = await sql.query<BotRow>(`select ${BOT_COLUMNS} from discord_bindings g join discord_bots b using (bot) where g.guild = $1 and b.app is null`, [guild]);
  return rows.map(profile);
}

/** Check a shared bot against every guild it is bound to (with its bot lock held). */
async function checkGuilds(sql: Sql, p: BotProfile): Promise<void> {
  const guilds = (await sql.query<{ guild: string }>("select guild from discord_bindings where bot = $1", [p.id])).rows.map((r) => r.guild);
  await lockGuilds(sql, guilds);
  for (const guild of guilds) checkCollision(await guildProfiles(sql, guild), p);
}

/** Save a binding on the caller's transaction, so public consent becomes visible with it. */
export async function bindChannels(sql: Sql, bot: string, guild: Snowflake, channels: Snowflake[] | typeof ALL_CHANNELS, options: BindOptions = {}, merge = false): Promise<void> {
  const all = channels === ALL_CHANNELS;
  let unique = all ? [] : validateChannels(channels);
  await lockBot(sql, bot);
  await lockGuilds(sql, [guild]);
  if (merge) {
    const { rows: [current] } = await sql.query("select channels, all_channels, all_auto, all_joined from discord_bindings where bot = $1 and guild = $2", [bot, guild]);
    if (current?.all_channels && !current.all_auto && !current.all_joined) return;
    if (!all) unique = [...new Set([...current?.channels ?? [], ...unique])];
  }
  const { rows } = await sql.query<BotRow>(`select ${BOT_COLUMNS} from discord_bots b where b.bot = $1`, [bot]);
  if (!rows[0]) throw new BindingConflict(`unknown bot ${bot}`);
  if (rows[0].app) validateProfile(profile(rows[0]));
  else checkCollision(await guildProfiles(sql, guild), profile(rows[0]));
  await sql.query(
    `insert into discord_bindings (guild, bot, channels, all_channels, all_auto, all_joined) values ($1, $2, $3, $4, $5, $6)
     on conflict (guild, bot) do update set channels = excluded.channels, all_channels = excluded.all_channels, all_auto = excluded.all_auto,
       all_joined = excluded.all_joined`,
    [guild, bot, unique, all, all && options.auto === true, all && options.joined === true && options.auto !== true],
  );
  await queueGuilds(sql, [guild]);
  await queueBotServerCommands(sql, bot, guild);
}

export interface DirectoryHotCache {
  readonly appBot: Map<Snowflake, { value: AppBot | null; expiresAt: number }>;
  readonly binding: Map<string, { value: Binding | null; expiresAt: number }>;
  readonly bot: Map<string, { value: BotProfile | null; expiresAt: number }>;
  readonly guildBots: Map<Snowflake, { value: GuildBot[]; expiresAt: number }>;
  readonly ttlMs: number;
}

const DIRECTORY_CACHE_MAX_ENTRIES = 2_048;

export function createDirectoryHotCache(ttlMs = 15_000): DirectoryHotCache {
  return {
    appBot: new Map(),
    binding: new Map(),
    bot: new Map(),
    guildBots: new Map(),
    ttlMs,
  };
}

function cacheGet<K, V>(map: Map<K, { value: V; expiresAt: number }>, key: K, now: number): { hit: true; value: V } | { hit: false } {
  const entry = map.get(key);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= now) {
    map.delete(key);
    return { hit: false };
  }
  map.delete(key);
  map.set(key, entry);
  return { hit: true, value: entry.value };
}

function cacheSet<K, V>(map: Map<K, { value: V; expiresAt: number }>, key: K, value: V, ttlMs: number, now: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= DIRECTORY_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: now + ttlMs });
}

export class PgBotDirectory implements BotDirectory {
  readonly #db: Db;
  readonly #read: Db | Sql;
  readonly serverCommands: ServerCommands;
  readonly #cache?: DirectoryHotCache;

  readonly #leaveVoice?: (bot: string, guild: string) => Promise<unknown>;

  constructor(
    db: Db,
    leaveVoice?: (bot: string, guild: string) => Promise<unknown>,
    read: Db | Sql = db,
    cache?: DirectoryHotCache,
  ) {
    this.#db = db;
    this.#read = read;
    this.serverCommands = new ServerCommands(db, undefined, read);
    this.#leaveVoice = leaveVoice;
    this.#cache = cache;
  }

  #invalidateBot(bot: string, app?: Snowflake | null): void {
    const c = this.#cache;
    if (!c) return;
    c.bot.delete(bot);
    if (app) c.appBot.delete(app);
    else {
      for (const [k, v] of c.appBot) if (v.value?.id === bot) c.appBot.delete(k);
    }
    const prefix = `${bot}\n`;
    for (const k of c.binding.keys()) if (k.startsWith(prefix)) c.binding.delete(k);
    for (const [g, entry] of c.guildBots) {
      if (entry.value.some((gb) => gb.bot.id === bot)) c.guildBots.delete(g);
    }
  }

  #invalidateGuild(guild: Snowflake, bot?: string): void {
    const c = this.#cache;
    if (!c) return;
    c.guildBots.delete(guild);
    if (bot) c.binding.delete(`${bot}\n${guild}`);
    else {
      const suffix = `\n${guild}`;
      for (const k of c.binding.keys()) if (k.endsWith(suffix)) c.binding.delete(k);
    }
  }

  withCommandLock<T>(app: string, guild: string, work: (directory: BotDirectory) => Promise<T>, lane: "interactive" | "bulk" = "interactive"): Promise<T> {
    return withServerCommandLock(this.#db, app, guild, sql => work(new PgBotDirectory(this.#db, this.#leaveVoice, sql, this.#cache)), lane);
  }

  async upsertBot(p: BotProfile, alongside?: (sql: Sql | null) => Promise<void>): Promise<void> {
    validateProfile(p);
    await transaction(this.#db, async (sql) => {
      await lockPublicBot(sql, p.id);
      // Before the bot's lock and the owner's row: the order a release takes them (TierGates.assertCanGoLive).
      await alongside?.(sql);
      await lockBot(sql, p.id);
      const { rows: [before] } = await sql.query("select name from discord_bots where bot = $1", [p.id]);
      if (before?.name !== p.name) await checkOwnerName(sql, p.id, p.name);
      if (before && before.name !== p.name) await publicRename(sql, p.id, before.name, p.name);
      const app = (await sql.query<{ app: string | null }>("select app from discord_bots where bot = $1", [p.id])).rows[0]?.app;
      if (!app) await checkGuilds(sql, p);
      await sql.query(
        `insert into discord_bots (bot, name, description, prefix) values ($1, $2, $3, $4)
         on conflict (bot) do update set name = excluded.name, description = excluded.description, prefix = excluded.prefix, updated_at = now()`,
        [p.id, p.name, p.description ?? null, p.prefix ?? null],
      );
      // A server showing it by its name shows the new one.
      await queueBotGuilds(sql, p.id);
      await queueBotServerCommands(sql, p.id);
    });
    this.#invalidateBot(p.id, p.app);
  }

  async createBot(p: BotProfile): Promise<void> {
    validateProfile(p);
    try {
      await transaction(this.#db, async sql => {
        await checkOwnerName(sql, p.id, p.name);
        await sql.query("insert into discord_bots (bot, name, description, prefix, app) values ($1, $2, $3, $4, $5)", [p.id, p.name, p.description ?? null, p.prefix ?? null, p.app ?? null]);
      });
    } catch (error) {
      const { code, constraint } = error as { code?: string; constraint?: string };
      if (code === "23505") throw new BindingConflict(constraint === "discord_bots_pkey" ? `bot ${p.id} already exists` : "that Discord app already serves another bot");
      if (code === "23503") throw new BindingConflict("no such Discord app");
      throw error;
    }
    this.#invalidateBot(p.id, p.app);
  }

  async setApp(bot: string, app: Snowflake | null, owner?: string): Promise<void> {
    await transaction(this.#db, async (sql) => {
      if (owner) await checkAppOwner(sql, bot, app, owner);
      await lockPublicBot(sql, bot);
      await lockBot(sql, bot);
      const { rows } = await sql.query<BotRow>(`select ${BOT_COLUMNS} from discord_bots b where b.bot = $1`, [bot]);
      if (!rows[0]) throw new BindingConflict(`unknown bot ${bot}`);
      if (!app) await checkGuilds(sql, { ...profile(rows[0]), app: undefined });
      await sql.query("select 1 from discord_bindings where bot = $1 order by guild for update", [bot]);
      const guilds = (await sql.query<{ guild: string }>("select guild_id as guild from bot_server_commands where bot_id = $1 order by guild_id", [bot])).rows.map(row => row.guild);
      try {
        await sql.query("update discord_bots set app = $2, updated_at = now() where bot = $1", [bot, app]);
        // An on code becomes the own-app address on attach, or a live Camel link on detach.
        // PublicLinks refuses dead Camel codes and replaces them at the next owner's read.
        if (app && !rows[0].app) await sql.query('update bot_public_links set ever_public = false where bot = $1 and "on" and ever_public', [bot]);
        if (!app) await sql.query('update bot_public_links set ever_public = true where bot = $1 and "on" and not ever_public', [bot]);
        await queueBotGuilds(sql, bot);
        for (const scope of [...new Set([rows[0].app ?? "", app ?? ""])].sort()) {
          for (const guild of guilds) await queueServerCommandSync(sql, scope || null, guild);
        }
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new BindingConflict("that Discord app already serves another bot");
        if ((error as { code?: string }).code === "23503") throw new BindingConflict("no such Discord app");
        throw error;
      }
    });
    invalidatePublicServers(this.#db, bot);
    this.#invalidateBot(bot);
    if (app) this.#cache?.appBot.delete(app);
  }

  async leaveApp(bot: string, removing?: { app: Snowflake; owner: string }): Promise<Snowflake[]> {
    const guilds = await transaction(this.#db, async (sql) => {
      if (removing) await checkAppOwner(sql, bot, removing.app, removing.owner);
      await lockPublicBot(sql, bot);
      await lockBot(sql, bot);
      if (removing && !(await sql.query("select 1 from discord_bots where bot = $1 and app = $2", [bot, removing.app])).rowCount)
        throw new BindingConflict("This bot has moved to another Discord app.");
      await sql.query("select 1 from discord_bindings where bot = $1 order by guild for update", [bot]);
      await queueBotServerCommands(sql, bot);
      const { rowCount } = await sql.query("update discord_bots set app = null, updated_at = now() where bot = $1", [bot]);
      if (!rowCount) throw new BindingConflict(`unknown bot ${bot}`);
      await sql.query('update bot_public_links set ever_public = true where bot = $1 and "on" and not ever_public', [bot]);
      await sql.query("delete from bot_public_servers where bot = $1", [bot]);
      const { rows } = await sql.query<{ guild: string }>("delete from discord_bindings where bot = $1 returning guild", [bot]);
      await queueGuilds(sql, rows.map(row => row.guild));
      return rows.map((r) => r.guild);
    });
    invalidatePublicServers(this.#db, bot);
    invalidateServerCommands(this.#db, bot);
    this.#invalidateBot(bot, removing?.app);
    await Promise.all(guilds.map(guild => this.endVoice(bot, guild)));
    return guilds;
  }

  async appBot(app: Snowflake): Promise<AppBot | null> {
    if (this.#cache && this.#read === this.#db) {
      const hit = cacheGet(this.#cache.appBot, app, Date.now());
      if (hit.hit) return hit.value;
    }
    const { rows } = await this.#read.query<BotRow & { handlers: HandlerName[] | null; message_events: string | null }>(
      `select ${BOT_COLUMNS}, v.handlers, b.manifest->>'messageEvents' as message_events from discord_bots b ${RELEASED} where b.app = $1`, [app]);
    const value: AppBot | null = rows[0] ? {
      ...profile(rows[0]), ...(rows[0].handlers ? { handlers: rows[0].handlers } : {}), ...(rows[0].message_events === "addressed" ? { messageEvents: "addressed" as const } : {}),
    } : null;
    if (this.#cache && this.#read === this.#db) {
      cacheSet(this.#cache.appBot, app, value, this.#cache.ttlMs, Date.now());
      if (value) cacheSet(this.#cache.bot, value.id, value, this.#cache.ttlMs, Date.now());
    }
    return value;
  }

  async channels(bot: string, guild: Snowflake): Promise<Snowflake[]> {
    return (await this.binding(bot, guild))?.channels ?? [];
  }

  async binding(bot: string, guild: Snowflake): Promise<Binding | null> {
    const key = `${bot}\n${guild}`;
    if (this.#cache && this.#read === this.#db) {
      const hit = cacheGet(this.#cache.binding, key, Date.now());
      if (hit.hit) return hit.value;
    }
    const { rows } = await this.#read.query<{ channels: string[]; all_channels: boolean; all_auto: boolean; all_joined: boolean }>(
      "select channels, all_channels, all_auto, all_joined from discord_bindings where bot = $1 and guild = $2", [bot, guild]);
    const value: Binding | null = rows[0] ? { channels: rows[0].channels, all: rows[0].all_channels, ...(rows[0].all_auto ? { auto: true } : {}), ...(rows[0].all_joined ? { joined: true } : {}) } : null;
    if (this.#cache && this.#read === this.#db) {
      cacheSet(this.#cache.binding, key, value, this.#cache.ttlMs, Date.now());
    }
    return value;
  }

  async allChannelGuilds(bot: string): Promise<Snowflake[]> {
    const { rows } = await this.#db.query<{ guild: string }>("select guild from discord_bindings where bot = $1 and all_channels order by guild", [bot]);
    return rows.map((r) => r.guild);
  }

  async removeBot(bot: string): Promise<Snowflake[]> {
    const guilds = await transaction(this.#db, async (sql) => {
      await lockBot(sql, bot);
      await sql.query("select 1 from discord_bindings where bot = $1 order by guild for update", [bot]);
      await queueBotServerCommands(sql, bot);
      await sql.query("delete from bot_public_servers where bot = $1", [bot]);
      const { rows } = await sql.query<{ guild: string }>("delete from discord_bindings where bot = $1 returning guild", [bot]);
      await sql.query("delete from discord_bots where bot = $1", [bot]);
      await queueGuilds(sql, rows.map((r) => r.guild));
      return rows.map((r) => r.guild);
    });
    invalidatePublicServers(this.#db, bot);
    invalidateServerCommands(this.#db, bot);
    this.#invalidateBot(bot);
    for (const guild of guilds) this.#invalidateGuild(guild, bot);
    await Promise.all(guilds.map(guild => this.endVoice(bot, guild)));
    return guilds;
  }

  async setManifest(bot: string, manifest: BotManifest | null): Promise<void> {
    await transaction(this.#db, async sql => {
      const { rowCount } = await sql.query("update discord_bots set manifest = $2, updated_at = now() where bot = $1", [bot, manifest === null ? null : JSON.stringify(manifest)]);
      if (!rowCount) throw new BindingConflict(`unknown bot ${bot}`);
      await queueBotServerCommands(sql, bot);
    });
    this.#invalidateBot(bot);
  }

  async bot(id: string): Promise<BotProfile | null> {
    if (this.#cache && this.#read === this.#db) {
      const hit = cacheGet(this.#cache.bot, id, Date.now());
      if (hit.hit) return hit.value;
    }
    const { rows } = await this.#read.query<BotRow>(`select ${BOT_COLUMNS} from discord_bots b where b.bot = $1`, [id]);
    const value = rows[0] ? profile(rows[0]) : null;
    if (this.#cache && this.#read === this.#db) {
      cacheSet(this.#cache.bot, id, value, this.#cache.ttlMs, Date.now());
    }
    return value;
  }

  async guildBots(guild: Snowflake): Promise<GuildBot[]> {
    if (this.#cache && this.#read === this.#db) {
      const hit = cacheGet(this.#cache.guildBots, guild, Date.now());
      if (hit.hit) return hit.value;
    }
    const { rows } = await this.#read.query<BotRow & { channels: string[]; all_channels: boolean; all_auto: boolean; capabilities: string[] | null; manifest: BotManifest | null; handlers: HandlerName[] | null }>(
      `select ${BOT_COLUMNS}, g.channels, g.all_channels, g.all_auto, b.manifest, v.handlers, p.capabilities from discord_bindings g join discord_bots b using (bot) ${RELEASED} left join bot_public_servers p on p.bot = g.bot and p.guild = g.guild
       where g.guild = $1 and b.app is null
         and not (p.bot is not null and exists (select 1 from bot_public_links l where l.bot = b.bot and l.blocked_at is not null)) order by b.bot`,
      [guild],
    );
    const value: GuildBot[] = rows.map((row) => ({
      bot: profile(row), channels: row.channels, ...(row.all_channels ? { all: true as const } : {}), ...(row.all_channels && row.all_auto ? { auto: true as const } : {}), manifest: row.manifest && row.capabilities ? { ...row.manifest,
        ...Object.fromEntries(Object.keys(PUBLIC_CAPABILITIES).filter(c => !row.capabilities!.includes(c)).map(c => [c, false])) } : row.manifest ?? null, ...(row.handlers ? { handlers: row.handlers } : {}),
    }));
    if (this.#cache && this.#read === this.#db) {
      const now = Date.now();
      cacheSet(this.#cache.guildBots, guild, value, this.#cache.ttlMs, now);
      for (const gb of value) cacheSet(this.#cache.bot, gb.bot.id, gb.bot, this.#cache.ttlMs, now);
    }
    return value;
  }

  async publicGuilds(bot: string): Promise<Snowflake[]> {
    return (await this.#db.query("select guild from bot_public_servers where bot = $1", [bot])).rows.map(row => row.guild);
  }

  async botGuilds(bot: string): Promise<Snowflake[]> {
    const { rows } = await this.#read.query<{ guild: string }>("select guild from discord_bindings where bot = $1 order by guild", [bot]);
    return rows.map((r) => r.guild);
  }

  async isBoundChannel(bot: string, channel: Snowflake): Promise<boolean> {
    const { rowCount } = await this.#db.query("select 1 from discord_bindings where bot = $1 and $2 = any (channels) limit 1", [bot, channel]);
    return !!rowCount;
  }

  async channelGuild(bot: string, channel: Snowflake): Promise<Snowflake | null> {
    const { rows: [row] } = await this.#db.query<{ guild: string | null }>(`select coalesce(
      (select guild from bot_channels where channel = $2),
      (select guild from discord_bindings where bot = $1 and $2 = any(channels) limit 1),
      (select guild from discord_created where bot = $1 and channel = $2 and kind in ('channel', 'thread') and not deleted limit 1)
    ) as guild`, [bot, channel]);
    return row?.guild ?? null;
  }

  async manifest(bot: string): Promise<BotManifest | null> {
    const { rows } = await this.#read.query<{ manifest: BotManifest | null }>("select manifest from discord_bots where bot = $1", [bot]);
    return rows[0]?.manifest ?? null;
  }

  async bind(bot: string, guild: Snowflake, channels: Snowflake[] | typeof ALL_CHANNELS, options: BindOptions = {}): Promise<void> {
    await transaction(this.#db, async sql => {
      await lockPublicBot(sql, bot);
      await bindChannels(sql, bot, guild, channels, options);
    });
    this.#invalidateGuild(guild, bot);
  }

  async bindJoined(bot: string, guild: Snowflake): Promise<boolean> {
    const inserted = await transaction(this.#db, async (sql) => {
      await lockBot(sql, bot);
      await lockGuilds(sql, [guild]);
      const { rowCount } = await sql.query(
        `insert into discord_bindings (guild, bot, channels, all_channels, all_joined)
         select $1, b.bot, '{}', true, true from discord_bots b where b.bot = $2 and b.app is not null
         on conflict (guild, bot) do nothing`,
        [guild, bot],
      );
      if (rowCount) await queueGuilds(sql, [guild]);
      await queueBotServerCommands(sql, bot, guild);
      return !!rowCount;
    });
    if (inserted) this.#invalidateGuild(guild, bot);
    return inserted;
  }

  async unbind(bot: string, guild: Snowflake): Promise<void> {
    await transaction(this.#db, async (sql) => {
      await lockPublicBot(sql, bot);
      await sql.query("delete from bot_public_adds where guild = $2 and code in (select code from bot_public_links where bot = $1)", [bot, guild]);
      await sql.query("select 1 from discord_bindings where bot = $1 and guild = $2 for update", [bot, guild]);
      await queueBotServerCommands(sql, bot, guild);
      const { rowCount } = await sql.query("delete from discord_bindings where guild = $1 and bot = $2", [guild, bot]);
      await sql.query("delete from bot_public_servers where bot = $1 and guild = $2", [bot, guild]);
      if (rowCount) await queueGuilds(sql, [guild]);
    });
    invalidatePublicServers(this.#db, bot);
    invalidateServerCommands(this.#db, bot, guild);
    this.#invalidateGuild(guild, bot);
    await this.endVoice(bot, guild);
  }

  private async endVoice(bot: string, guild: string) {
    try { await this.#leaveVoice?.(bot, guild); }
    catch (error) { console.error(JSON.stringify({ type: "removed_voice_leave_failed", bot, guild, error: String(error) })); }
  }

  async publicServer(bot: string, guild: Snowflake): Promise<boolean> {
    return !!(await this.#db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount;
  }

  async recordSent(bot: string, channel: Snowflake, message: Snowflake, depth = 1, originGuild?: Snowflake | null): Promise<void> {
    await this.#db.query(`insert into discord_sent (channel, message, bot, depth, origin_guild) values ($1, $2, $3, $4, $5)
      on conflict do nothing`, [channel, message, bot, depth === 1 ? null : depth, originGuild ?? null]);
  }

  async sentOrigin(bot: string, channel: Snowflake, message?: Snowflake): Promise<Snowflake | null> {
    if (message) {
      const { rows: [reply] } = await this.#db.query("select origin_guild from discord_sent where bot = $1 and channel = $2 and message = $3", [bot, channel, message]);
      if (reply) return reply.origin_guild;
    }
    const { rows: [row] } = await this.#db.query("select origin_guild from discord_sent where bot = $1 and channel = $2 order by sent_at desc, message desc limit 1", [bot, channel]);
    return row?.origin_guild ?? null;
  }

  async sent(channel: Snowflake, message: Snowflake): Promise<{ bot: string; depth: number } | null> {
    const { rows: [row] } = await this.#db.query<{ bot: string; depth: number | null }>("select bot, depth from discord_sent where channel = $1 and message = $2", [channel, message]);
    return row ? { bot: row.bot, depth: row.depth ?? 1 } : null;
  }

  async camelSender(id: Snowflake): Promise<boolean> {
    const { rows: [row] } = await this.#db.query<{ ours: boolean }>(
      "select exists (select 1 from discord_webhooks where webhook = $1) or exists (select 1 from discord_apps where bot_user_id = $1) as ours", [id]);
    return row?.ours === true;
  }

  async sentBy(channel: Snowflake, message: Snowflake): Promise<string | null> {
    const { rows } = await this.#db.query<{ bot: string }>("select bot from discord_sent where channel = $1 and message = $2", [channel, message]);
    return rows[0]?.bot ?? null;
  }

  async mentionedBot(guild: Snowflake, channels: Snowflake[], bots: string[]): Promise<string | null> {
    const { rows: [spoke] } = await this.#db.query<{ bot: string }>(
      "select bot from discord_sent where channel = any($1) and bot = any($2) order by sent_at desc, message desc limit 1",
      [channels, bots],
    );
    if (spoke) return spoke.bot;
    const { rows: [first] } = await this.#db.query<{ bot: string }>(
      "select bot from discord_bindings where guild = $1 and bot = any($2) order by created_at, bot limit 1",
      [guild, bots],
    );
    return first?.bot ?? null;
  }

  /**
   * Forget which bot sent messages older than `olderThanMs` (run it periodically). Older messages can then no longer
   * be edited by their bot, and replies to them route like any other message.
   */
  async pruneSent(olderThanMs: number, batch = 10_000): Promise<number> {
    let total = 0;
    const deadline = Date.now() + 20_000;
    for (;;) {
      const { rowCount } = await this.#db.query(
        "delete from discord_sent where ctid in (select ctid from discord_sent where sent_at < now() - make_interval(secs => $1) limit $2)",
        [olderThanMs / 1000, batch],
      );
      total += rowCount ?? 0;
      if ((rowCount ?? 0) < batch || Date.now() >= deadline) return total;
    }
  }

  // People's DMs with the shared app (migrations/111_dm_chat.sql): who they talk to is `talking_to` (null: camel-builder,
  // '@builder', messages.ts BUILDER), and who they talked to before, `talked_to` (migrations/123_dm_talked_to.sql). The
  // old `bot` column is never read: nodes running the old code still write it on
  // server use during a deploy, which changes nothing. A row made here has '@builder' there. A row is made by whatever
  // first needs one.

  async dmTalk(user: Snowflake): Promise<DmTalk | null> {
    type Row = {
      to: string; since: Date; talked_to: string; typed_at: Date | null; buttons: Record<string, string>; picked_once: string | null; held: boolean;
      last_bot: string | null; last_bot_message: string | null; last_bot_at: Date | null; cant_read_bot: string | null; cant_read_message: string | null; cant_read_at: Date | null;
    };
    const { rows: [row] } = await this.#db.query<Row>(`
      select coalesce(talking_to, '@builder') as to, since, coalesce(talked_to, '@builder') as talked_to, typed_at, buttons, last_bot, last_bot_message, last_bot_at, cant_read_bot, cant_read_message, cant_read_at, picked_once,
        exists (select 1 from dm_held h where h.user_id = $1 and h.picked is null) as held
      from discord_dm where user_id = $1`, [user]);
    if (!row) return null;
    const message = (bot: string | null, message: string | null, at: Date | null) => bot && message && at ? { bot, message, at: at.getTime() } : null;
    return {
      to: row.to, since: row.since.getTime(), talkedTo: row.talked_to, typedAt: row.typed_at?.getTime() ?? null, buttons: row.buttons,
      lastBot: message(row.last_bot, row.last_bot_message, row.last_bot_at), cantRead: message(row.cant_read_bot, row.cant_read_message, row.cant_read_at), picked: row.picked_once,
      held: row.held,
    };
  }

  async switchDm(user: Snowflake, to: string): Promise<string> {
    const { rows: [row] } = await this.#db.query<{ was: string | null }>(`
      with before as (select talking_to from discord_dm where user_id = $1)
      insert into discord_dm (user_id, bot, talking_to) values ($1, '@builder', $2)
      on conflict (user_id) do update set talking_to = excluded.talking_to, updated_at = now(),
        since = case when discord_dm.talking_to is not distinct from excluded.talking_to then discord_dm.since else now() end,
        talked_to = case when discord_dm.talking_to is not distinct from excluded.talking_to then discord_dm.talked_to else discord_dm.talking_to end
      returning (select talking_to from before) as was`, [user, to === "@builder" ? null : to]);
    return row?.was ?? "@builder";
  }

  async dmTyped(user: Snowflake): Promise<void> {
    await this.#db.query("insert into discord_dm (user_id, bot, typed_at) values ($1, '@builder', now()) on conflict (user_id) do update set typed_at = now()", [user]);
  }

  async setDmButton(user: Snowflake, bot: string, message: Snowflake | null, was?: Snowflake): Promise<void> {
    if (!message) {
      await this.#db.query("update discord_dm set buttons = buttons - $2 where user_id = $1 and ($3::text is null or buttons ->> $2 = $3)", [user, bot, was ?? null]);
      return;
    }
    await this.#db.query(`
      insert into discord_dm (user_id, bot, buttons) values ($1, '@builder', jsonb_build_object($2::text, $3::text))
      on conflict (user_id) do update set buttons = discord_dm.buttons || jsonb_build_object($2::text, $3::text)
        where $4::text is null or discord_dm.buttons ->> $2 = $4`, [user, bot, message, was ?? null]);
  }

  async dmFromBot(user: Snowflake, bot: string, message: Snowflake): Promise<void> {
    await this.#db.query(`
      insert into discord_dm (user_id, bot, last_bot, last_bot_message, last_bot_at) values ($1, '@builder', $2, $3, now())
      on conflict (user_id) do update set last_bot = excluded.last_bot, last_bot_message = excluded.last_bot_message, last_bot_at = now()
        where discord_dm.talking_to is distinct from excluded.last_bot`, [user, bot, message]);
  }

  async dmCantRead(user: Snowflake, bot: string, message: Snowflake): Promise<void> {
    await this.#db.query(`
      insert into discord_dm (user_id, bot, cant_read_bot, cant_read_message, cant_read_at) values ($1, '@builder', $2, $3, now())
      on conflict (user_id) do update set cant_read_bot = excluded.cant_read_bot, cant_read_message = excluded.cant_read_message, cant_read_at = now()`, [user, bot, message]);
  }

  async dmNoted(user: Snowflake, message: Snowflake): Promise<boolean> {
    const { rowCount } = await this.#db.query(
      "update discord_dm set cant_read_bot = null, cant_read_message = null, cant_read_at = null where user_id = $1 and cant_read_message = $2", [user, message]);
    return rowCount === 1;
  }

  async dmPicked(user: Snowflake, bot: string | null): Promise<void> {
    await this.#db.query("insert into discord_dm (user_id, bot, picked_once) values ($1, '@builder', $2) on conflict (user_id) do update set picked_once = excluded.picked_once", [user, bot]);
  }

  async dmLastSent(channel: Snowflake, withinMs: number, before: number) {
    // camel-builder's and camelBot's own records ('@builder', '@camel') are no bot's: no bot's id starts with '@'.
    const { rows: [row] } = await this.#db.query<{ bot: string | null; sent_at: Date | null; builder_at: Date | null }>(`
      select last.bot, last.sent_at, (
        select max(sent_at) from discord_sent where channel = $1 and bot = '@builder' and sent_at <= to_timestamp($3 / 1000.0)) as builder_at
      from (select 1) one left join lateral (
        select bot, sent_at from discord_sent
        where channel = $1 and bot not like '@%' and sent_at > now() - $2 * interval '1 millisecond' and sent_at <= to_timestamp($3 / 1000.0)
        order by sent_at desc, message desc limit 1) last on true`, [channel, withinMs, before]);
    return { bot: row?.bot && row.sent_at ? { bot: row.bot, at: row.sent_at.getTime() } : null, builderAt: row?.builder_at?.getTime() ?? null };
  }

  async dmChats(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.#db.query<{ chats: boolean }>(
      `select ${DM_CHATS_SQL("b", "v", "a")} as chats from discord_bots b ${RELEASED} left join app_bots a on a.bot = b.bot where b.bot = $1`, [bot]);
    return row?.chats === true;
  }

  async guildInstalled(guild: Snowflake, name: string, details?: GuildDetails): Promise<void> {
    // One write, as before the details: they are checked (guilds.ts), so they can't fail it.
    const { rows } = await this.#db.query<{ was: boolean | null }>(
      `with before as (select installed from discord_guilds where guild = $1)
       insert into discord_guilds (guild, name, installed, ${DETAIL_COLUMNS}) values ($1, $2, true, $3, $4, $5, $6, $7, $8)
       on conflict (guild) do update set name = excluded.name, installed = true, updated_at = now(), ${detailUpdates("discord_guilds")}
       returning (select installed from before) as was`,
      [guild, name, ...detailValues(details)],
    );
    // Added back: its camel bots there show their identity again (a new member starts as camel's own).
    if (rows[0]?.was === false) await queueGuilds(this.#db, [guild]);
  }

  async channelVisibility(app: Snowflake | null, seen: ChannelVisibility): Promise<void> {
    const key = app ?? "";
    if (seen.complete) {
      await this.#db.query("delete from discord_hidden_channels where app = $1 and guild = $2 and channel <> all($3::text[])", [key, seen.guild, seen.hidden]);
    } else if (seen.visible.length) {
      await this.#db.query("delete from discord_hidden_channels where app = $1 and channel = any($2::text[])", [key, seen.visible]);
    }
    if (!seen.hidden.length) return;
    // Only the ones a bot on that app is added to (an obfuscated channel's own data says nothing worth keeping).
    await this.#db.query(`
      insert into discord_hidden_channels (app, guild, channel)
      select $1, $2, h.channel from unnest($3::text[]) as h (channel)
      where exists (select 1 from discord_bindings g join discord_bots d using (bot) where g.guild = $2 and h.channel = any(g.channels) and coalesce(d.app, '') = $1)
      on conflict (app, channel) do nothing`, [key, seen.guild, seen.hidden]);
  }

  async guildRemoved(guild: Snowflake, left = false): Promise<void> {
    await this.#db.query("update discord_guilds set installed = false, updated_at = now() where guild = $1", [guild]);
    // Public bots leave with camelBot; rejoining later must not silently grant them the owner's budget.
    // A bot that has since moved to its own app keeps its rows: that app is still there. Pending adds are all
    // camelBot's (own apps never take the link's add flow), so they all go.
    if (left) await transaction(this.#db, async sql => {
      await forgetServerCommands(sql, null, guild);
      await sql.query("delete from bot_public_adds where guild = $1", [guild]);
      await sql.query(`delete from discord_bindings where guild = $1 and bot in (select bot from bot_public_servers where guild = $1)
        and bot not in (select bot from discord_bots where app is not null)`, [guild]);
      await sql.query("delete from bot_public_servers where guild = $1 and bot not in (select bot from discord_bots where app is not null)", [guild]);
    });
    this.#invalidateGuild(guild);
    if (left) {
      invalidateServerCommands(this.#db, undefined, guild);
      const { rows } = await this.#db.query("select v.bot from voice_calls v join discord_bots d on d.bot = v.bot where v.guild = $1 and d.app is null", [guild]);
      await Promise.all(rows.map(row => this.endVoice(row.bot, guild)));
    }
    invalidatePublicServers(this.#db);
    await forgetApplied(this.#db, guild);
  }

  async rolesChanged(guild: Snowflake, change: { role: Snowflake } | { roles: Snowflake[] } | null): Promise<void> {
    await retryRefusedName(this.#db, guild, change);
    await retryRefusedWebhooks(this.#db, guild);
  }

  async startCreate(bot: string, key: string, entry: Omit<CreatedChannel, "channel" | "at">): Promise<CreatedChannel | null> {
    const { rowCount } = await this.#db.query(
      "insert into discord_created (bot, key, guild, parent, kind, name) values ($1, $2, $3, $4, $5, $6) on conflict (bot, key) do nothing",
      [bot, key, entry.guild, entry.parent, entry.kind, entry.name],
    );
    if (rowCount) return null;
    const { rows } = await this.#db.query<CreatedRow>(`select ${CREATED_COLUMNS} from discord_created where bot = $1 and key = $2`, [bot, key]);
    return rows[0] ? created(rows[0]) : null;
  }

  async finishCreate(bot: string, key: string, channel: Snowflake): Promise<void> {
    await this.#db.query("update discord_created set channel = $3 where bot = $1 and key = $2", [bot, key, channel]);
  }

  async abortCreate(bot: string, key: string): Promise<void> {
    await this.#db.query("delete from discord_created where bot = $1 and key = $2 and channel is null", [bot, key]);
  }

  async createdChannel(bot: string, channel: Snowflake): Promise<CreatedChannel | null> {
    const { rows } = await this.#db.query<CreatedRow>(`select ${CREATED_COLUMNS} from discord_created where channel = $2 and bot = $1 and not deleted`, [bot, channel]);
    return rows[0] ? created(rows[0]) : null;
  }

  async madeBy(channels: Snowflake[]): Promise<Map<Snowflake, string>> {
    if (!channels.length) return new Map();
    const { rows } = await this.#db.query<{ bot: string; channel: string }>(
      "select bot, channel from discord_created where channel = any($1) and kind in ('channel', 'thread') and not deleted", [channels]);
    return new Map(rows.map((row) => [row.channel, row.bot]));
  }

  async createdIn(bot: string, guild: Snowflake, kind: CreatedChannel["kind"]): Promise<Snowflake[]> {
    const { rows } = await this.#db.query<{ channel: string }>(
      "select channel from discord_created where bot = $1 and guild = $2 and kind = $3 and channel is not null and not deleted order by created_at",
      [bot, guild, kind],
    );
    return rows.map((r) => r.channel);
  }

  async forgetCreated(bot: string, channel: Snowflake): Promise<void> {
    await this.#db.query("update discord_created set deleted = true where bot = $1 and channel = $2", [bot, channel]);
  }

  readonly #recentChoices = new Map<string, number>();

  async recordChoice(bot: string, user: string, at: number) {
    const key = bot + ":" + user;
    const last = this.#recentChoices.get(key);
    if (last !== undefined && last > at - 3_600_000) return;
    try {
      await this.#db.query(`insert into bot_choosers (bot, user_id, last_at) values ($1, $2, $3)
        on conflict (bot, user_id) do update set last_at = excluded.last_at
        where bot_choosers.last_at <= excluded.last_at - interval '1 hour'`, [bot, user, new Date(at)]);
    } catch (error) {
      console.error(JSON.stringify({ type: "bot_choice_failed", bot, error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    // A busy node may forget a pair early. Postgres still coalesces its writes.
    if (this.#recentChoices.size >= 10_000) this.#recentChoices.clear();
    this.#recentChoices.set(key, at);
  }

  async dmRecipient(bot: string, user: string, guild: string | null) {
    const { rows: [row] } = await this.#db.query<{ owner: boolean; chosen: boolean; server_owner: boolean }>(`
      select exists (select 1 from app_bots where bot = $1 and owner = $2) as owner,
        exists (select 1 from bot_choosers where bot = $1 and user_id = $2 and last_at > now() - make_interval(days => $4)) as chosen,
        exists (select 1 from discord_guilds where guild = $3 and owner_id = $2) as server_owner`, [bot, user, guild, CAMEL_APP_RULES.dmUsedWithinDays]);
    return { owner: row!.owner, chosen: row!.chosen, serverOwner: row!.server_owner };
  }

  async recordCamelHit(bot: string, rule: CamelRule) {
    await this.#db.query(`insert into camel_rule_hits (bot, rule) values ($1, $2)
      on conflict (bot, rule) do update set pending = camel_rule_hits.pending + 1,
        since = case when camel_rule_hits.pending = 0 then now() else camel_rule_hits.since end`, [bot, rule]);
  }

  async startAction(bot: string, key: string, action: ModerationAction): Promise<{ done: boolean; refused?: CamelRule; dmError?: string } | null> {
    const reserve = async (sql: Pick<Db, "query">) => {
      const { rowCount } = await sql.query(
        "insert into discord_actions (bot, key, guild, action, target, reason, n, public_server, camel_limited) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (bot, key) do nothing",
        [bot, key, action.guild, action.action, action.target, action.reason, action.n ?? 1, action.publicServer ?? false, action.camelLimited ?? false]);
      if (rowCount) return null;
      const { rows } = await sql.query("select done, action, reason from discord_actions where bot = $1 and key = $2", [bot, key]);
      return { done: rows[0]?.done === true, ...(rows[0]?.action === "dmRefused" ? { dmError: rows[0].reason as string } : {}) };
    };
    if (!action.camelLimited) return reserve(this.#db);
    const result = await transaction(this.#db, async sql => {
      const dm = action.action === "dm";
      // Serialize admission across nodes. Release the lock before contacting Discord.
      await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [dm ? "camel:all-dms" : `camel:kick-ban:${bot}`]);
      const prior = await reserve(sql);
      if (prior) return { prior };
      const { rows: [n] } = await sql.query(`with owner_bots as (
        select bot from app_bots where $3 and owner = (select owner from app_bots where bot = $1)
      ) select count(*) filter (where bot = $1 and at > now() - interval '1 hour')::int as hour,
        count(*) filter (where bot = $1)::int as day, count(*) filter (where at > now() - interval '1 hour')::int as all_hour,
        count(*) filter (where bot in (select bot from owner_bots) and at > now() - interval '1 hour')::int as owner_hour,
        count(*) filter (where bot in (select bot from owner_bots))::int as owner_day
        from discord_actions where camel_limited and action = any($2) and at > now() - interval '1 day'
        and (bot = $1 or ($3 and (at > now() - interval '1 hour' or bot in (select bot from owner_bots))))`, [bot, dm ? ["dm"] : ["kick","ban"], dm]);
      const refused = countRefusal(action.action, n.hour, n.day, n.all_hour, n.owner_hour, n.owner_day);
      if (refused) await sql.query("delete from discord_actions where bot = $1 and key = $2 and not done", [bot, key]);
      let crossing = false;
      if (refused === "camel_app_dm_ceiling") {
        const claim = await sql.query("insert into ops_state (key, value) values ('camel_app_dm_ceiling','open') on conflict do nothing");
        crossing = !!claim.rowCount;
        if (crossing) await sql.query("insert into ops_events (kind, subject) values ('camel_app_dm_ceiling', $1)", [bot]);
      } else if (dm && n.all_hour <= CAMEL_APP_RULES.allDmsPerHour) {
        await sql.query("delete from ops_state where key = 'camel_app_dm_ceiling'");
      }
      return { prior: refused ? { done: false, refused } : null, crossing };
    });
    if (result.crossing) console.log(JSON.stringify({ type: "metric", name: "camel_app_dm_ceiling", bot }));
    return result.prior;
  }

  async claimOwnerDm(bot: string, guild: Snowflake, owner: Snowflake): Promise<boolean> {
    // One durable reservation per bot and owner. The unique key also stops concurrent events on different nodes.
    const { rowCount } = await this.#db.query(`
      insert into discord_actions (bot, key, guild, action, target, reason, n, done)
      values ($1, $2, $3, 'ownerDmCooldown', $4, null, 0, true)
      on conflict (bot, key) do update set at = now(), guild = excluded.guild
        where discord_actions.at <= now() - interval '10 minutes'`, [bot, `owner-dm:${owner}`, guild, owner]);
    return !!rowCount;
  }

  async refusedDm(bot: string, key: string, message: string) {
    await this.#db.query(`update discord_actions set action = 'dmRefused', done = true, reason = $3, camel_limited = false
      where bot = $1 and key = $2 and not done`, [bot, key, message]);
  }

  async finishAction(bot: string, key: string): Promise<void> {
    await this.#db.query("update discord_actions set done = true where bot = $1 and key = $2", [bot, key]);
  }

  async abortAction(bot: string, key: string): Promise<void> {
    await this.#db.query("delete from discord_actions where bot = $1 and key = $2 and not done", [bot, key]);
  }

  async destroyed(bot: string, actions: string[], windowMs: number, guild?: string): Promise<number> {
    const { rows } = await this.#db.query<{ n: number }>(`
      select coalesce(sum(n), 0)::int as n from discord_actions a
      where bot = $1 and action = any($2) and at > now() - $3 * interval '1 millisecond'
        and (case when $4 <> '' then guild = $4 and public_server else not public_server end)
        and at > coalesce((select until from moderation_breakers where bot = $1 and scope = $4 and until <= now()), '-infinity')`, [bot, actions, windowMs, guild ?? ""]);
    return rows[0]?.n ?? 0;
  }

  async breaker(bot: string, guild?: string): Promise<BreakerTrip | null> {
    const { rows } = await this.#db.query<BreakerTrip>('select kind, count, max, guild, until, scope, link_off as "linkOff" from moderation_breakers where bot = $1 and scope = $2 and until > now()', [bot, guild ?? ""]);
    return rows[0] ?? null;
  }

  async tripBreaker(bot: string, trip: Omit<BreakerTrip, "until">, cooloffMs: number, guild?: string): Promise<BreakerTrip> {
    return transaction(this.#db, async sql => {
      await lockPublicBot(sql, bot);
      const { rows } = await sql.query<BreakerTrip>(`
        insert into moderation_breakers (bot, kind, count, max, guild, until, scope) values ($1, $2, $3, $4, $5, now() + $6 * interval '1 millisecond', $7)
        on conflict (bot, scope) do update set kind = excluded.kind, count = excluded.count, max = excluded.max, guild = excluded.guild, tripped_at = now(), until = excluded.until,
          trips = moderation_breakers.trips + 1, notified_at = null, notice = null, link_off = false
          where moderation_breakers.until <= now()
        returning kind, count, max, guild, until, scope, link_off as "linkOff"`, [bot, trip.kind, trip.count, trip.max, trip.guild, cooloffMs, guild ?? ""]);
      const turnedOff = await sql.query(`update bot_public_links set "on" = false, changed_at = now(),
        ever_public = case when (select app is null from discord_bots where bot = $1) then ever_public or "on" else ever_public and not "on" end
        where bot = $1 and "on" and $2 <> ''
        and (select count(*) from moderation_breakers where bot = $1 and scope <> '' and tripped_at > now() - interval '24 hours') >= 2
        returning bot`, [bot, guild ?? ""]);
      if (turnedOff.rowCount) {
        await sql.query("update moderation_breakers set link_off = true where bot = $1 and scope = $2", [bot, guild ?? ""]);
        await sql.query("delete from bot_public_adds where code in (select code from bot_public_links where bot = $1)", [bot]);
        console.log(JSON.stringify({ type: "public_link", stage: "breaker_off", bot, guild: trip.guild }));
      }
      return { ...(rows[0] ?? (await sql.query<BreakerTrip>("select kind, count, max, guild, until, scope from moderation_breakers where bot = $1 and scope = $2", [bot, guild ?? ""])).rows[0]!), linkOff: !!turnedOff.rowCount };
    });
  }

  async safetyLimits(bot: string): Promise<SafetyLimits | null> {
    const { rows } = await this.#db.query("select limits from bot_safety_limits where bot = $1", [bot]);
    return rows[0] ? safetyLimitsFrom(rows[0].limits) : null;
  }

  /** Whether the app is in a guild, as the gateway last said. */
  async isInstalled(guild: Snowflake): Promise<boolean> {
    const { rows } = await this.#db.query<{ installed: boolean }>("select installed from discord_guilds where guild = $1", [guild]);
    return rows[0]?.installed === true;
  }
}
