/**
 * Bots' secrets (ctx.secrets): API keys and tokens an owner adds on the bot's page, for its code to send in ctx.fetch.
 * Each value is sealed by the vault (src/discord/vault.ts: KMS in production), bound to its bot and name, in
 * bot_secrets (migrations/140). Only names and hosts leave here for the web app and camel-builder; a value is opened only for an
 * event's ctx.fetch that carries its stand-in (src/runtime/secrets.ts), and never enters the sandbox.
 *
 * Nothing else keeps them: not the bot's database, its versions, its exports, its logs or camel-builder's chat.
 * Deleted with the bot (`clear`, and the foreign key).
 */

import type { Db } from "../db.ts";
import type { TokenVault } from "../discord/vault.ts";
import type { BotHost } from "../types.ts";
import { normalizeSecretHosts } from "../shared/secret-hosts.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const SECRET_LIMITS = Object.freeze({
  /** Secrets per bot. */
  count: 25,
  /** A name: an environment variable's, upper case, as code reads it (ctx.secrets.STRIPE_KEY). */
  nameLength: 40,
  /** A value's characters (KMS seals 4 KB at most; API keys are far shorter). */
  valueLength: 2_000,
  /** Shorter values would hide ordinary text where they are hidden from responses. */
  valueMinLength: 4,
});

export const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/** What an owner did wrong: said to them as it is. */
export class SecretError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SecretError";
    this.code = code;
  }
}

/** Why `name` can't be a secret's name, or null. */
export function secretNameProblem(name: string): string | null {
  if (!name) return "Give the secret a name";
  if (name.length > SECRET_LIMITS.nameLength) return `A secret's name is ${SECRET_LIMITS.nameLength} characters at most`;
  if (!SECRET_NAME.test(name)) return "A secret's name is upper-case letters, digits and _, starting with a letter (like STRIPE_KEY)";
  return null;
}

export interface SecretListing { name: string; hosts: string[] | null; inBody: boolean; updatedAt: string }

/**
 * The bot's page with its Secrets open on `name` (web/src/router.tsx: `tab=settings&secret=`), where the owner adds it.
 * `hosts` and `inBody` are request_bot_secret's record of what it asked for, which only the server reads back
 * (Builder.secretAsk): the page never takes them from its address.
 */
export const secretPageUrl = (publicUrl: string, bot: string, name: string, hosts?: string[], inBody?: boolean) => {
  const url = new URL(`/bots/${encodeURIComponent(bot)}?tab=settings&secret=${encodeURIComponent(name)}`, publicUrl);
  if (hosts) url.searchParams.set("hosts", hosts.join(","));
  if (inBody !== undefined) url.searchParams.set("inBody", String(inBody));
  return url.toString();
};

const sealKey = (bot: string, name: string) => `secret:${bot}:${name}`;

export class BotSecrets {
  readonly #db: Db;
  readonly #vault: TokenVault;

  constructor(options: { db: Db; vault: TokenVault }) {
    this.#db = options.db;
    this.#vault = options.vault;
  }

  /** A bot's secrets' names, in order. */
  async names(bot: string): Promise<string[]> {
    const { rows } = await this.#db.query("select name from bot_secrets where bot = $1 order by name", [bot]);
    return rows.map(row => row.name as string);
  }

  /** Names of each of these bots' secrets (bots with none are left out). */
  async namesOf(bots: readonly string[]): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    if (!bots.length) return found;
    const { rows } = await this.#db.query("select bot, name from bot_secrets where bot = any($1) order by bot, name", [bots]);
    for (const row of rows) found.set(row.bot, [...found.get(row.bot) ?? [], row.name]);
    return found;
  }

  /** Names, allowed hosts and when each was last set, for the bot's page. */
  async list(bot: string): Promise<SecretListing[]> {
    const { rows } = await this.#db.query("select name, hosts, in_body, updated_at from bot_secrets where bot = $1 order by name", [bot]);
    return rows.map(row => ({ name: row.name, hosts: row.hosts, inBody: row.in_body, updatedAt: (row.updated_at as Date).toISOString() }));
  }

  /** The values of these names that are set; others are left out. */
  async values(bot: string, names: readonly string[]): Promise<Record<string, string>> {
    if (!names.length) return {};
    const { rows } = await this.#db.query("select name, sealed from bot_secrets where bot = $1 and name = any($2)", [bot, names]);
    const opened = await Promise.all(rows.map(async row => [row.name as string, await this.#vault.open(sealKey(bot, row.name), row.sealed)] as const));
    return Object.fromEntries(opened);
  }

  /** Add a bound secret, replace its value, or update only its hosts. */
  async set(bot: string, name: string, value: string | undefined, hosts?: string[], inBody?: boolean): Promise<SecretListing> {
    const problem = secretNameProblem(name);
    if (problem) throw new SecretError("invalid_name", problem);
    try { if (hosts !== undefined) hosts = normalizeSecretHosts(hosts); } catch (error) { throw new SecretError("invalid_hosts", (error as Error).message); }
    if (value === undefined) {
      const { rows: [row] } = await this.#db.query("update bot_secrets set hosts = coalesce($3, hosts), in_body = coalesce($4, in_body), updated_at = now() where bot = $1 and name = $2 returning name, hosts, in_body, updated_at", [bot, name, hosts, inBody]);
      if (!row) throw new SecretError("invalid_value", "Give the new secret a value");
      return { name: row.name, hosts: row.hosts, inBody: row.in_body, updatedAt: (row.updated_at as Date).toISOString() };
    }
    // Pasted keys often carry a newline or spaces at an end; none belongs in a header.
    const clean = value.trim();
    if (clean.length < SECRET_LIMITS.valueMinLength) throw new SecretError("invalid_value", `A secret's value is at least ${SECRET_LIMITS.valueMinLength} characters`);
    if (clean.length > SECRET_LIMITS.valueLength) throw new SecretError("invalid_value", `A secret's value is ${SECRET_LIMITS.valueLength.toLocaleString("en-US")} characters at most`);
    if (/[\r\n]/.test(clean)) throw new SecretError("invalid_value", "A secret's value is one line");
    const sealed = await this.#vault.seal(sealKey(bot, name), clean);
    // A new name only while there is room; a set one is replaced.
    const { rows: [row] } = await this.#db.query(`
      insert into bot_secrets (bot, name, sealed, hosts, in_body)
      select $1, $2, $3, $5, $6 where exists (select 1 from bot_secrets where bot = $1 and name = $2)
        or (select count(*) from bot_secrets where bot = $1) < $4
      on conflict (bot, name) do update set sealed = excluded.sealed,
        hosts = case when $7 then excluded.hosts else bot_secrets.hosts end,
        in_body = case when $8 then excluded.in_body else bot_secrets.in_body end, updated_at = now()
      returning name, hosts, in_body, updated_at`, [bot, name, sealed, SECRET_LIMITS.count, hosts ?? [], inBody ?? false, hosts !== undefined, inBody !== undefined]);
    if (!row) {
      limitHit("secrets", bot, null, SECRET_LIMITS.count);
      throw new SecretError("too_many", `A bot has ${SECRET_LIMITS.count} secrets at most: remove one it doesn't use first`);
    }
    return { name: row.name, hosts: row.hosts, inBody: row.in_body, updatedAt: (row.updated_at as Date).toISOString() };
  }

  /** A builder approval covers only a value saved by then. Check in the delete so a concurrent replacement survives. */
  async remove(bot: string, name: string, approvedAt?: Date): Promise<boolean> {
    return !!(await this.#db.query(`
      delete from bot_secrets where bot = $1 and name = $2 and ($3::timestamptz is null or updated_at <= $3)`,
      [bot, name, approvedAt])).rowCount;
  }

  /** All of a bot's secrets, with the bot. */
  async clear(bot: string): Promise<void> {
    await this.#db.query("delete from bot_secrets where bot = $1", [bot]);
  }

  /** BotHost.secrets for one bot. */
  host(bot: string): NonNullable<BotHost["secrets"]> {
    return {
      names: () => this.names(bot), values: names => this.values(bot, names),
      load: async names => {
        // Policy and ciphertext come from the same snapshot on every fetch. No value/policy cache.
        const { rows } = await this.#db.query(`select name, sealed, hosts, in_body,
          exists (select 1 from bot_collaborators where bot = $1) as shared
          from bot_secrets where bot = $1 and name = any($2)`, [bot, names]);
        return Object.fromEntries(await Promise.all(rows.map(async row => [row.name, {
          value: await this.#vault.open(sealKey(bot, row.name), row.sealed),
          hosts: row.hosts, inBody: row.in_body, shared: row.shared,
        }])));
      },
    };
  }
}
