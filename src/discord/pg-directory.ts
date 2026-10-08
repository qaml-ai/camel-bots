/**
 * The Postgres `BotDirectory` (tables in migrations/001_discord.sql). Collisions are checked with `checkCollision`
 * under transaction-scoped advisory locks: one per bot, then one per guild in id order, so a bind and a rename that
 * would collide can't both pass, and lock order never cycles.
 */

import type { Db, Sql } from "../db.ts";
import { transaction } from "../db.ts";
import type { BotManifest, Snowflake } from "../types.ts";
import { BindingConflict, checkCollision, validateChannels, validateProfile, type BotDirectory, type BotProfile, type GuildBot } from "./directory.ts";

interface BotRow {
  bot: string;
  name: string;
  description: string | null;
  prefix: string | null;
}

const LOCK_BOT = 0x6273; // "bs"
const LOCK_GUILD = 0x6267; // "bg"

function profile(row: BotRow): BotProfile {
  return { id: row.bot, name: row.name, ...(row.description !== null ? { description: row.description } : {}), ...(row.prefix !== null ? { prefix: row.prefix } : {}) };
}

async function lockBot(sql: Sql, bot: string) {
  await sql.query("select pg_advisory_xact_lock($1, hashtext($2))", [LOCK_BOT, bot]);
}

async function lockGuilds(sql: Sql, guilds: Snowflake[]) {
  for (const guild of [...new Set(guilds)].sort()) await sql.query("select pg_advisory_xact_lock($1, hashtext($2))", [LOCK_GUILD, guild]);
}

async function guildProfiles(sql: Sql | Db, guild: Snowflake): Promise<BotProfile[]> {
  const { rows } = await sql.query<BotRow>("select b.bot, b.name, b.description, b.prefix from discord_bindings g join discord_bots b using (bot) where g.guild = $1", [guild]);
  return rows.map(profile);
}

export class PgBotDirectory implements BotDirectory {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async upsertBot(p: BotProfile): Promise<void> {
    validateProfile(p);
    await transaction(this.#db, async (sql) => {
      await lockBot(sql, p.id);
      const guilds = (await sql.query<{ guild: string }>("select guild from discord_bindings where bot = $1", [p.id])).rows.map((r) => r.guild);
      await lockGuilds(sql, guilds);
      for (const guild of guilds) checkCollision(await guildProfiles(sql, guild), p);
      await sql.query(
        `insert into discord_bots (bot, name, description, prefix) values ($1, $2, $3, $4)
         on conflict (bot) do update set name = excluded.name, description = excluded.description, prefix = excluded.prefix, updated_at = now()`,
        [p.id, p.name, p.description ?? null, p.prefix ?? null],
      );
    });
  }

  async removeBot(bot: string): Promise<Snowflake[]> {
    return transaction(this.#db, async (sql) => {
      await lockBot(sql, bot);
      const { rows } = await sql.query<{ guild: string }>("delete from discord_bindings where bot = $1 returning guild", [bot]);
      await sql.query("delete from discord_bots where bot = $1", [bot]);
      return rows.map((r) => r.guild);
    });
  }

  async setManifest(bot: string, manifest: BotManifest | null): Promise<void> {
    const { rowCount } = await this.#db.query("update discord_bots set manifest = $2, updated_at = now() where bot = $1", [bot, manifest === null ? null : JSON.stringify(manifest)]);
    if (!rowCount) throw new BindingConflict(`unknown bot ${bot}`);
  }

  async bot(id: string): Promise<BotProfile | null> {
    const { rows } = await this.#db.query<BotRow>("select bot, name, description, prefix from discord_bots where bot = $1", [id]);
    return rows[0] ? profile(rows[0]) : null;
  }

  async guildBots(guild: Snowflake): Promise<GuildBot[]> {
    const { rows } = await this.#db.query<BotRow & { channels: string[] }>(
      "select b.bot, b.name, b.description, b.prefix, g.channels from discord_bindings g join discord_bots b using (bot) where g.guild = $1 order by b.bot",
      [guild],
    );
    return rows.map((row) => ({ bot: profile(row), channels: row.channels }));
  }

  async botGuilds(bot: string): Promise<Snowflake[]> {
    const { rows } = await this.#db.query<{ guild: string }>("select guild from discord_bindings where bot = $1 order by guild", [bot]);
    return rows.map((r) => r.guild);
  }

  async isBoundChannel(bot: string, channel: Snowflake): Promise<boolean> {
    const { rowCount } = await this.#db.query("select 1 from discord_bindings where bot = $1 and $2 = any (channels) limit 1", [bot, channel]);
    return !!rowCount;
  }

  async manifest(bot: string): Promise<BotManifest | null> {
    const { rows } = await this.#db.query<{ manifest: BotManifest | null }>("select manifest from discord_bots where bot = $1", [bot]);
    return rows[0]?.manifest ?? null;
  }

  async bind(bot: string, guild: Snowflake, channels: Snowflake[]): Promise<void> {
    const unique = validateChannels(channels);
    await transaction(this.#db, async (sql) => {
      await lockBot(sql, bot);
      await lockGuilds(sql, [guild]);
      const { rows } = await sql.query<BotRow>("select bot, name, description, prefix from discord_bots where bot = $1", [bot]);
      if (!rows[0]) throw new BindingConflict(`unknown bot ${bot}`);
      checkCollision(await guildProfiles(sql, guild), profile(rows[0]));
      await sql.query(
        "insert into discord_bindings (guild, bot, channels) values ($1, $2, $3) on conflict (guild, bot) do update set channels = excluded.channels",
        [guild, bot, unique],
      );
    });
  }

  async unbind(bot: string, guild: Snowflake): Promise<void> {
    await this.#db.query("delete from discord_bindings where guild = $1 and bot = $2", [guild, bot]);
  }

  async recordSent(bot: string, channel: Snowflake, message: Snowflake): Promise<void> {
    await this.#db.query("insert into discord_sent (channel, message, bot) values ($1, $2, $3) on conflict do nothing", [channel, message, bot]);
  }

  async sentBy(channel: Snowflake, message: Snowflake): Promise<string | null> {
    const { rows } = await this.#db.query<{ bot: string }>("select bot from discord_sent where channel = $1 and message = $2", [channel, message]);
    return rows[0]?.bot ?? null;
  }

  /**
   * Forget which bot sent messages older than `olderThanMs` (run it periodically). Older messages can then no longer
   * be edited by their bot, and replies to them route like any other message.
   */
  async pruneSent(olderThanMs: number, batch = 10_000): Promise<number> {
    let total = 0;
    for (;;) {
      const { rowCount } = await this.#db.query(
        "delete from discord_sent where ctid in (select ctid from discord_sent where sent_at < now() - make_interval(secs => $1) limit $2)",
        [olderThanMs / 1000, batch],
      );
      total += rowCount ?? 0;
      if ((rowCount ?? 0) < batch) return total;
    }
  }

  async setDmBot(user: Snowflake, bot: string): Promise<void> {
    await this.#db.query("insert into discord_dm (user_id, bot) values ($1, $2) on conflict (user_id) do update set bot = excluded.bot, updated_at = now()", [user, bot]);
  }

  async dmBot(user: Snowflake): Promise<string | null> {
    const { rows } = await this.#db.query<{ bot: string }>("select bot from discord_dm where user_id = $1", [user]);
    return rows[0]?.bot ?? null;
  }

  async guildInstalled(guild: Snowflake, name: string): Promise<void> {
    await this.#db.query(
      "insert into discord_guilds (guild, name, installed) values ($1, $2, true) on conflict (guild) do update set name = excluded.name, installed = true, updated_at = now()",
      [guild, name],
    );
  }

  async guildRemoved(guild: Snowflake): Promise<void> {
    await this.#db.query("update discord_guilds set installed = false, updated_at = now() where guild = $1", [guild]);
  }

  /** Whether the app is in a guild, as the gateway last said. */
  async isInstalled(guild: Snowflake): Promise<boolean> {
    const { rows } = await this.#db.query<{ installed: boolean }>("select installed from discord_guilds where guild = $1", [guild]);
    return rows[0]?.installed === true;
  }
}
