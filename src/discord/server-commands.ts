/** Commands and ready-made forms a manager sets from a page, scoped to that call's server. */
import { randomUUID } from "node:crypto";
import { commandWork, INVISIBLE, type CommandWorkLane } from "./command-work.ts";
import { isDeepStrictEqual } from "node:util";
import { transaction, type Db, type Sql } from "../db.ts";
import type { BotEvent, BotManifest, BotModal, ServerCommand } from "../types.ts";
import { recordChange } from "../api/bot-changes.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { RESERVED_NAMES } from "./directory.ts";
import { HostError } from "./manage.ts";
import { modalComponents } from "./modals.ts";
import { COMMAND_NAME_RULE, MODAL_NAME, ValidationError, isCommandName } from "./validate.ts";

export const SERVER_COMMAND_LIMITS = Object.freeze({ commands: 10, forms: 10, formBytes: 16 * 1024, changes: 20, newNames: 50, creates: 5 });
export interface ServerCommandSet { commands: ServerCommand[]; forms: Record<string, BotModal> }
export interface ServerCommandRow extends ServerCommandSet {
  revision: number;
  updated_at: Date;
  updated_by: string;
  synced_at: Date | null;
  sync_error: string | null;
}
export type ServerCommandMethod = "setServerCommands" | "setServerForms";
export const serverCommandRefusal = (method: ServerCommandMethod) => `${method} works only in a dashboard action a server manager runs (ui.methods).`;

/** Checked on every host call. The trusted call, never an argument or cached rights, selects the server and person. */
export function serverCommandCaller(event: BotEvent, method: ServerCommandMethod): { guild: string; user: string } {
  if (event.kind !== "page" || event.op !== "method" || !["owner", "manager"].includes(event.call.rights)
    || !event.call.guild.id || event.guild !== event.call.guild.id) throw new HostError(serverCommandRefusal(method));
  return { guild: event.call.guild.id, user: event.call.user.id };
}

function refusedLimit(bot: string | undefined, value: number, words: string): never {
  limitHit("server_commands", bot ?? null, null, value);
  throw new HostError(words);
}

export function refuseServerCommandChanges(bot: string, minutes: number): never {
  refusedLimit(bot, SERVER_COMMAND_LIMITS.changes, `Commands changed 20 times this hour. Try again in ${minutes} minutes.`);
}

/** Caller serializes this bot/server. Preview keys use a prefix so they never spend the live allowance. */
export async function chargeServerCommandChange(sql: Sql, bot: string, guild: string): Promise<void> {
  const { rows: recent } = await sql.query<{ minutes: number }>(`select greatest(1, ceil(extract(epoch from (at + interval '1 hour' - clock_timestamp())) / 60))::int as minutes
    from bot_server_command_changes where bot_id = $1 and guild_id = $2 and at > clock_timestamp() - interval '1 hour' order by at`, [bot, guild]);
  if (recent.length >= SERVER_COMMAND_LIMITS.changes) refuseServerCommandChanges(bot, recent[recent.length - SERVER_COMMAND_LIMITS.changes]!.minutes);
  await sql.query("delete from bot_server_command_changes where bot_id = $1 and guild_id = $2 and at <= now() - interval '1 hour'", [bot, guild]);
  await sql.query("insert into bot_server_command_changes (bot_id, guild_id) values ($1, $2)", [bot, guild]);
}
function object(value: unknown, words: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError(words);
  return value as Record<string, unknown>;
}

export function cleanServerCommandText(value: unknown, at: string, multiline = false): unknown {
  if (typeof value === "string") {
    const text = multiline ? value.replace(/\r\n/g, "\n") : value;
    const controls = multiline ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u : /[\u0000-\u001f\u007f-\u009f]/u;
    if (controls.test(text)) throw new HostError(`${at} must not contain control characters. Remove them and try again.`);
    return text.replace(INVISIBLE, "");
  }
  if (Array.isArray(value)) return value.map((entry, index) => cleanServerCommandText(entry, `${at}[${index}]`));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(key)) throw new HostError(`${at} names must not contain control characters. Choose another name.`);
    const field = value as Record<string, unknown>;
    const text = /^Forms\.[^.]+\.fields\[\d+\]$/.test(at) &&
      (key === "content" && field.type === "text" || key === "value" && (field.type ?? "input") === "input" && field.style === "paragraph");
    return [key, cleanServerCommandText(entry, `${at}.${key}`, text)];
  }));
  return value;
}

/** Validate only the set being replaced. A later manifest may shadow old entries; it must still be releasable. */
export function checkServerCommands(value: unknown, manifest: Pick<BotManifest, "commands" | "modals">, forms: Record<string, BotModal>, bot?: string): ServerCommand[] {
  if (!Array.isArray(value)) throw new HostError("Commands must be a list. Use [] to remove this server's commands.");
  if (value.length > SERVER_COMMAND_LIMITS.commands) refusedLimit(bot, 10, "A server can have at most 10 page commands. Remove a command before adding another.");
  const manifestNames = new Set(manifest.commands?.flatMap(command => [command.name, ...(command.group ? [command.group] : [])]) ?? []);
  const names = new Set<string>();
  return value.map(entry => {
    const command = object(cleanServerCommandText(entry, "Command"), "Each command needs a name and a description.");
    if (Object.keys(command).some(key => !["name", "description", "form", "ephemeral"].includes(key))) {
      throw new HostError("A server command takes only name, description, form and ephemeral. Remove the other fields.");
    }
    const { name, description, form, ephemeral } = command;
    if (!isCommandName(name)) throw new HostError(`A command name must be ${COMMAND_NAME_RULE}.`);
    if (names.has(name)) throw new HostError(`/${name} is listed twice. Give each command a different name.`);
    if (RESERVED_NAMES.has(name)) throw new HostError(`/${name} is reserved. Choose another name.`);
    if (manifestNames.has(name)) throw new HostError(`/${name} is already a manifest command or group. Choose another name.`);
    if (typeof description !== "string" || !description.trim() || [...description].length > 100 || /[\r\n\u2028\u2029]/u.test(description)) {
      throw new HostError(`/${name} needs a description of 1 to 100 characters on one line.`);
    }
    if (form !== undefined && (typeof form !== "string" || !MODAL_NAME.test(form)
      || !(Object.hasOwn(forms, form) || Object.hasOwn(manifest.modals ?? {}, form)))) {
      throw new HostError(`/${name} must name a manifest form or a form saved for this server. Call setServerForms first.`);
    }
    if (ephemeral !== undefined && typeof ephemeral !== "boolean") throw new HostError(`/${name}: ephemeral must be true or false.`);
    names.add(name);
    return { name, description, ...(form !== undefined ? { form: form as string } : {}), ...(ephemeral !== undefined ? { ephemeral: ephemeral as boolean } : {}) };
  });
}

export function checkServerForms(value: unknown, bot?: string): Record<string, BotModal> {
  const forms = object(cleanServerCommandText(value, "Forms"), "Forms must be an object with a name for each form. Use {} to remove this server's forms.");
  if (Object.keys(forms).length > SERVER_COMMAND_LIMITS.forms) refusedLimit(bot, 10, "A server can have at most 10 page forms. Remove a form before adding another.");
  for (const [name, form] of Object.entries(forms)) {
    if (!MODAL_NAME.test(name)) throw new HostError("A form name must be 1-32 lowercase letters, digits, - or _. Choose another name.");
    try { modalComponents(form, `forms.${name}`); }
    catch (error) {
      if (error instanceof ValidationError) throw new HostError(error.message);
      throw error;
    }
  }
  const json = JSON.stringify(forms);
  if (Buffer.byteLength(json) > SERVER_COMMAND_LIMITS.formBytes) refusedLimit(bot, SERVER_COMMAND_LIMITS.formBytes, "This server's forms take more than 16 KB of JSON. Shorten the forms or remove one.");
  return JSON.parse(json) as Record<string, BotModal>;
}

/** Keep a command's form until the manager changes the command, even if a manifest form has the same name. */
export function checkServerFormRemoval(commands: ServerCommand[], before: Record<string, BotModal>, forms: Record<string, BotModal>): void {
  const command = commands.find(command => command.form !== undefined && Object.hasOwn(before, command.form) && !Object.hasOwn(forms, command.form));
  if (command) throw new HostError(`/${command.name} opens this form. Change /${command.name} first.`);
}

export function serverCommandPaths(commands: ServerCommand[], prefix: string): string[] {
  return commands.map(command => `/${prefix ? `${prefix} ` : ""}${command.name}`);
}

/** Only commands and forms are cached. Revisions and rights are always read fresh. */
export class ServerCommandCache {
  private readonly entries = new Map<string, { until: number; value: Promise<ServerCommandSet> }>();
  private readonly now: () => number;
  private sweepAt = 0;
  constructor(now: () => number = Date.now) { this.now = now; }
  async get(bot: string, guild: string, read: () => Promise<ServerCommandSet>): Promise<ServerCommandSet> {
    const key = JSON.stringify([bot, guild]);
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry || entry.until <= now) {
      if (now >= this.sweepAt) {
        for (const [key, cached] of this.entries) if (cached.until <= now) this.entries.delete(key);
        this.sweepAt = now + 10_000;
      }
      if (this.entries.size >= 2_000) this.entries.delete(this.entries.keys().next().value!);
      entry = { until: now + 10_000, value: Promise.resolve().then(read) };
      this.entries.set(key, entry);
    }
    try { return structuredClone(await entry.value); }
    catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }
  drop(bot?: string, guild?: string): void {
    for (const key of this.entries.keys()) {
      const [cachedBot, cachedGuild] = JSON.parse(key) as string[];
      if ((bot === undefined || bot === cachedBot) && (guild === undefined || guild === cachedGuild)) this.entries.delete(key);
    }
  }
}
const caches = new WeakMap<Db, ServerCommandCache>();
function cache(db: Db): ServerCommandCache {
  let found = caches.get(db);
  if (!found) { found = new ServerCommandCache(); caches.set(db, found); }
  return found;
}
export function invalidateServerCommands(db: Db, bot?: string, guild?: string): void { caches.get(db)?.drop(bot, guild); }

/** A gateway leave may retain bindings. Lock them before settings, in the same order as a page save or unbind. */
export async function forgetServerCommands(sql: Sql, app: string | null, guild: string): Promise<void> {
  await sql.query(`select g.bot from discord_bindings g join discord_bots d using (bot)
    where g.guild = $1 and d.app is not distinct from $2::text order by g.bot for update of g`, [guild, app]);
  await queueExistingServerCommands(sql, app, [guild]);
  await sql.query(`delete from bot_server_commands where guild_id = $1
    and bot_id in (select bot from discord_bots where app is not distinct from $2::text)`, [guild, app]);
}

const SERVER_COMMAND_LOCK_TTL_S = 60;
const SERVER_COMMAND_LOCK_RENEW_MS = 20_000;
const SERVER_COMMAND_LOCK_TIMEOUT_MS = 120_000;

export interface ServerCommandLockOptions {
  ttlSeconds?: number;
  renewMs?: number;
  timeoutMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
}

/**
 * The worker holds this across guild-command Discord writes. Lifecycle calls only enqueue. The app and server, not the bot, are the
 * key on the shared app too. Read desired state inside work. Uses a short-lived DB-row lease (never session-level
 * pg_advisory_lock) so RDS Proxy connections are never pinned across Discord HTTP calls.
 */
export async function withServerCommandLock<T>(
  db: Db,
  app: string,
  guild: string,
  work: (sql: Db | Sql) => Promise<T>,
  lane: CommandWorkLane = "interactive",
  options: ServerCommandLockOptions = {},
): Promise<T> {
  return commandWork(async () => {
    const key = JSON.stringify(["server_commands", app, guild]);
    const owner = randomUUID();
    const ttlSeconds = Math.max(1, options.ttlSeconds ?? SERVER_COMMAND_LOCK_TTL_S);
    const renewMs = Math.max(50, options.renewMs ?? SERVER_COMMAND_LOCK_RENEW_MS);
    const timeoutMs = Math.max(50, options.timeoutMs ?? SERVER_COMMAND_LOCK_TIMEOUT_MS);
    const pollMinMs = Math.max(10, options.pollMinMs ?? 50);
    const pollMaxMs = Math.max(pollMinMs, options.pollMaxMs ?? 200);
    const deadline = Date.now() + timeoutMs;

    let delay = pollMinMs;
    let acquired = false;
    while (!acquired) {
      const { rows } = await db.query<{ owner: string }>(
        `insert into server_command_locks (lock_key, owner, expires_at)
         values ($1, $2, now() + make_interval(secs => $3))
         on conflict (lock_key) do update
           set owner = excluded.owner,
               expires_at = excluded.expires_at
           where server_command_locks.expires_at <= now()
         returning owner`,
        [key, owner, ttlSeconds],
      );
      if (rows.length > 0 && rows[0]!.owner === owner) {
        acquired = true;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for server command lock (${app}:${guild})`);
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)));
      delay = Math.min(pollMaxMs, Math.round(delay * 1.5));
    }

    let released = false;
    const renewTimer = setInterval(() => {
      if (released) return;
      void db.query(
        `update server_command_locks
         set expires_at = now() + make_interval(secs => $3)
         where lock_key = $1 and owner = $2`,
        [key, owner, ttlSeconds],
      ).catch(() => {});
    }, renewMs);
    renewTimer.unref?.();

    try {
      return await work(db);
    } finally {
      released = true;
      clearInterval(renewTimer);
      try {
        await db.query("delete from server_command_locks where lock_key = $1 and owner = $2", [key, owner]);
      } catch {
        // Lease expires automatically at TTL if release query fails on a transient DB hiccup.
      }
    }
  }, lane);
}

export const SERVER_COMMAND_DAY_REFUSAL = "This app can try at most 50 new command names in this server per day. Keep the current names or try again tomorrow (UTC).";
/**
 * Call before each own-app guild write with names absent from Discord's last GET. Each desired revision/hash is
 * charged once per UTC day, including failed attempts. The caller holds withServerCommandLock.
 */
export async function chargeServerCommandNames(sql: Sql | Db, bot: string, app: string, guild: string, names: readonly string[], desired: string): Promise<void> {
  const count = new Set(names).size;
  if (!count) return;
  if (count > SERVER_COMMAND_LIMITS.newNames) refusedLimit(bot, 50, SERVER_COMMAND_DAY_REFUSAL);
  const { rowCount } = await sql.query(`
    insert into server_command_name_attempts (app_id, guild_id, names, charged_sets) values ($1, $2, $3, array[$5]::text[])
    on conflict (app_id, guild_id, day) do update set
      names = case when $5 = any(server_command_name_attempts.charged_sets) then server_command_name_attempts.names
        else server_command_name_attempts.names + excluded.names end,
      charged_sets = case when $5 = any(server_command_name_attempts.charged_sets) then server_command_name_attempts.charged_sets
        else array_append(server_command_name_attempts.charged_sets, $5) end
    where $5 = any(server_command_name_attempts.charged_sets) or server_command_name_attempts.names + excluded.names <= $4
    returning names`, [app, guild, count, SERVER_COMMAND_LIMITS.newNames, desired]);
  if (!rowCount) refusedLimit(bot, 50, SERVER_COMMAND_DAY_REFUSAL);
  await sql.query("delete from server_command_name_attempts where app_id = $1 and guild_id = $2 and day < (now() at time zone 'UTC')::date", [app, guild]);
}

/** Queue the app's current state, in the same transaction as the change. A later save gets its own revision. */
export async function enqueueServerCommands(sql: Sql, bot: string, guild: string, revision: number): Promise<void> {
  const { rows: [profile] } = await sql.query<{ app: string | null }>("select app from discord_bots where bot = $1", [bot]);
  if (profile) await queueServerCommandSync(sql, profile.app, guild, revision);
}

let lastServerCommandRevision = 0;
/** Monotonic positive 53-bit integer revision: avoids Postgres nextval() which permanently pins RDS Proxy connections. */
export function nextServerCommandRevision(): number {
  const now = Date.now() * 1000;
  lastServerCommandRevision = now > lastServerCommandRevision ? now : lastServerCommandRevision + 1;
  return lastServerCommandRevision;
}

/** The queue has its own revision: shared-app jobs can cover several bots' page revisions. Every enqueue advances it. */
export async function queueServerCommandSync(sql: Sql | Db, app: string | null, guild: string, revision?: number): Promise<void> {
  const rev = nextServerCommandRevision();
  await sql.query(`insert into server_command_syncs (app_id, guild_id, revision, due_at)
    values ($1, $2, coalesce($3::bigint, $4::bigint), now() + interval '2 seconds')
    on conflict (app_id, guild_id) do update set revision = greatest(coalesce(server_command_syncs.revision, 0) + 1, $4::bigint),
      due_at = now() + interval '2 seconds', attempts = 0,
      error = case when server_command_syncs.retry_after > now() then server_command_syncs.error else null end`, [app ?? "", guild, revision ?? null, rev]);
}

/** Enqueue only scopes with page state or unfinished cleanup; never expand a lifecycle event to all bindings. */
export async function queueExistingServerCommands(sql: Sql | Db, app: string | null, guilds: readonly string[]): Promise<string[]> {
  return (await deferServerCommandGuilds(sql, app, guilds)).queued;
}

interface DeferredServerCommandGuilds { queued: string[]; creates_deferred: string[] }

async function deferServerCommandGuilds(sql: Sql | Db, app: string | null, guilds: readonly string[]): Promise<DeferredServerCommandGuilds> {
  if (!guilds.length) return { queued: [], creates_deferred: [] };
  const rev = nextServerCommandRevision();
  const { rows } = await sql.query<{ guild_id: string; creates_deferred: boolean }>(`insert into server_command_syncs (app_id, guild_id, revision, due_at)
    select coalesce($1, ''), guild_id, $3::bigint, now() + interval '2 seconds' from (
      select c.guild_id from bot_server_commands c join discord_bots d on d.bot = c.bot_id
        where c.guild_id = any($2::text[]) and d.app is not distinct from $1::text
      union select guild_id from server_command_syncs where app_id = coalesce($1, '') and guild_id = any($2::text[]) and due_at is not null
    ) scopes order by guild_id
    on conflict (app_id, guild_id) do update set revision = greatest(coalesce(server_command_syncs.revision, 0) + 1, excluded.revision),
      due_at = excluded.due_at, attempts = 0,
      error = case when server_command_syncs.retry_after > now() then server_command_syncs.error else null end
    returning guild_id, coalesce(retry_after > now(), false) as creates_deferred`, [app, guilds, rev]);
  // A lifecycle caller can sync these scopes now, leaving just their creates to the worker tomorrow.
  return { queued: rows.filter(row => !row.creates_deferred).map(row => row.guild_id),
    creates_deferred: rows.filter(row => row.creates_deferred).map(row => row.guild_id) };
}

/** Removed or moved scopes are queued before their rows disappear. */
export async function queueBotServerCommands(sql: Sql | Db, bot: string, guild?: string): Promise<void> {
  const { rows } = await sql.query<{ app: string | null; guild: string }>(
    `select d.app, c.guild_id as guild from discord_bots d join bot_server_commands c on c.bot_id = d.bot
      where d.bot = $1 and ($2::text is null or c.guild_id = $2)
      order by c.guild_id`, [bot, guild ?? null]);
  for (const row of rows) await queueServerCommandSync(sql, row.app, row.guild);
}

export const SERVER_COMMAND_CREATE_REFUSAL = "This bot can create its slash command in this server at most 5 times a day. Keep its current commands or try again tomorrow (UTC).";
export const deferredServerCommandCreate = (error: string | null | undefined): boolean => !!error &&
  (error.includes(SERVER_COMMAND_CREATE_REFUSAL) || error.includes(SERVER_COMMAND_DAY_REFUSAL) || error.includes("(30034)"));

export class ServerCommands {
  private readonly db: Db;
  private readonly sql: Sql | Db;
  private readonly queue: typeof enqueueServerCommands;
  constructor(db: Db, enqueue = enqueueServerCommands, sql: Sql | Db = db) { this.db = db; this.queue = enqueue; this.sql = sql; }

  enqueue(bot: string, guild?: string): Promise<void> { return this.audit(bot, guild); }
  /** Leave pending jobs and failed current revisions alone. Missing Access has no job, but retains its page error. */
  async audit(bot: string, guild?: string): Promise<void> {
    await this.sql.query(`insert into server_command_syncs (app_id, guild_id, revision, due_at)
      select coalesce(d.app, ''), c.guild_id, c.revision, now() + interval '2 seconds'
      from bot_server_commands c join discord_bots d on d.bot = c.bot_id
      where c.bot_id = $1 and ($2::text is null or c.guild_id = $2)
        and (c.sync_error is null or exists (select 1 from server_command_syncs q
          where q.app_id = coalesce(d.app, '') and q.guild_id = c.guild_id))
      on conflict (app_id, guild_id) do update set due_at = excluded.due_at,
        revision = greatest(server_command_syncs.revision, excluded.revision), attempts = 0, error = null
        where server_command_syncs.due_at is null
          and (server_command_syncs.error is null or server_command_syncs.revision < excluded.revision)`, [bot, guild ?? null]);
  }

  async missing(app: string, guild: string): Promise<void> {
    const { rowCount } = await this.sql.query("delete from server_command_syncs where app_id = $1 and guild_id = $2", [app, guild]);
    if (rowCount) console.log(JSON.stringify({ type: "guild_sync_skipped", app, guild, reason: "Missing Access" }));
  }

  async createRetry(app: string | null, guild: string): Promise<string | null> {
    return (await this.sql.query<{ error: string }>("select error from server_command_syncs where app_id = $1 and guild_id = $2 and retry_after > now()", [app ?? "", guild])).rows[0]?.error ?? null;
  }
  async defer(app: string | null, guild: string): Promise<boolean> { return (await this.deferGuilds(app, [guild])).queued.length > 0; }
  deferGuilds(app: string | null, guilds: readonly string[]): Promise<DeferredServerCommandGuilds> { return deferServerCommandGuilds(this.sql, app, guilds); }

  async queueRevision(app: string | null, guild: string): Promise<number | null> {
    const row = (await this.sql.query<{ revision: string | number }>("select revision from server_command_syncs where app_id = $1 and guild_id = $2", [app ?? "", guild])).rows[0];
    return row ? Number(row.revision) : null;
  }

  /** A first page save (or cleanup) may race a legacy manifest write on another node. Repair after that write. */
  async requeueChanged(app: string | null, guild: string, revision: number | null): Promise<void> {
    const rev = nextServerCommandRevision();
    await this.sql.query(`update server_command_syncs set revision = greatest(coalesce(revision, 0) + 1, $4::bigint),
      due_at = now() + interval '2 seconds'
      where app_id = $1 and guild_id = $2 and revision is distinct from $3::bigint`, [app ?? "", guild, revision, rev]);
  }

  /** Charge immediately before a page-only /bot POST, including failed HTTP attempts. */
  async chargeCreate(bot: string, guild: string): Promise<void> {
    const { rowCount } = await this.sql.query(`insert into bot_server_command_creates (bot_id, guild_id, creates) values ($1, $2, 1)
      on conflict (bot_id, guild_id, day) do update set creates = bot_server_command_creates.creates + 1
      where bot_server_command_creates.creates < $3 returning creates`, [bot, guild, SERVER_COMMAND_LIMITS.creates]);
    if (!rowCount) refusedLimit(bot, 5, SERVER_COMMAND_CREATE_REFUSAL);
    await this.sql.query("delete from bot_server_command_creates where bot_id = $1 and guild_id = $2 and day < (now() at time zone 'UTC')::date", [bot, guild]);
  }

  /** Uncached: a submit or a sync must compare the current revision, including after a delete. */
  async get(bot: string, guild: string, sql: Sql | Db = this.sql): Promise<ServerCommandRow | null> {
    const row = (await sql.query<ServerCommandRow>("select commands, forms, revision, updated_at, updated_by, synced_at, sync_error from bot_server_commands where bot_id = $1 and guild_id = $2", [bot, guild])).rows[0];
    return row ? { ...row, revision: Number(row.revision) } : null;
  }

  async read(bot: string, guild: string): Promise<ServerCommandSet> {
    return cache(this.db).get(bot, guild, async () => {
      const row = await this.get(bot, guild);
      return { commands: row?.commands ?? [], forms: row?.forms ?? {} };
    });
  }

  /** A stale writer cannot report success or failure against a later page save. */
  async synced(bot: string, guild: string, revision: number, error: string | null): Promise<void> {
    await this.sql.query(`update bot_server_commands set synced_at = now(), sync_error = $4
      where bot_id = $1 and guild_id = $2 and revision = $3`, [bot, guild, revision, error]);
  }

  async failed(bot: string, guild: string, revision: number, error: string): Promise<void> {
    await this.sql.query("update bot_server_commands set sync_error = $4 where bot_id = $1 and guild_id = $2 and revision = $3", [bot, guild, revision, error]);
  }

  async charge(bot: string, app: string, guild: string, names: readonly string[], desired: string): Promise<void> {
    await chargeServerCommandNames(this.sql, bot, app, guild, names, desired);
  }

  async replace(bot: string, guild: string, user: string, kind: "commands" | "forms", value: unknown): Promise<ServerCommandRow> {
    const result = await transaction(this.db, async sql => {
      // Serialize page saves and unbinds, including the first save when no settings row exists yet.
      const { rowCount } = await sql.query("select 1 from discord_bindings where bot = $1 and guild = $2 for update", [bot, guild]);
      if (!rowCount) throw new HostError("This bot is no longer in this server. Add it again before changing its commands or forms.");
      const { rows: [profile] } = await sql.query<{ app: string | null; manifest: BotManifest | null; installed: boolean | null }>(`select d.app, d.manifest,
        case when d.app is null then (select installed from discord_guilds where guild = $2)
          else (select installed from app_guilds where app = d.app and guild = $2) end as installed
        from discord_bots d where d.bot = $1`, [bot, guild]);
      // Some bindings predate gateway records. A known departure, though, must stop an already-running page call.
      if (profile?.installed === false) throw new HostError("This bot is no longer in this server. Add it again before changing its commands or forms.");
      const before = await this.get(bot, guild, sql);
      value = cleanServerCommandText(value, kind === "commands" ? "Commands" : "Forms");
      if (before && isDeepStrictEqual(before[kind], value)) return { changed: false, row: before };
      const commands = kind === "commands" ? checkServerCommands(value, profile?.manifest ?? {}, before?.forms ?? {}, bot) : before?.commands ?? [];
      const forms = kind === "forms" ? checkServerForms(value, bot) : before?.forms ?? {};
      if (kind === "forms") checkServerFormRemoval(commands, before?.forms ?? {}, forms);
      if (isDeepStrictEqual(before?.commands ?? [], commands) && isDeepStrictEqual(before?.forms ?? {}, forms)) {
        return { changed: false, row: before ?? { commands, forms, revision: 0, updated_at: new Date(), updated_by: user, synced_at: null, sync_error: null } };
      }
      await chargeServerCommandChange(sql, bot, guild);
      if (profile?.app && kind === "commands") {
        const newNames = commands.filter(command => !before?.commands.some(old => old.name === command.name)).length;
        const { rows: [attempts] } = await sql.query<{ names: number }>("select names from server_command_name_attempts where app_id = $1 and guild_id = $2 and day = (now() at time zone 'UTC')::date", [profile.app, guild]);
        // Preflight only: the worker charges the desired revision once, using the names Discord has.
        if (newNames + (attempts?.names ?? 0) > SERVER_COMMAND_LIMITS.newNames) refusedLimit(bot, 50, SERVER_COMMAND_DAY_REFUSAL);
      }
      if (!profile?.app && !profile?.manifest?.commands?.length && kind === "commands" && commands.length && !before?.commands.length) {
        const { rows: [attempts] } = await sql.query<{ creates: number }>("select creates from bot_server_command_creates where bot_id = $1 and guild_id = $2 and day = (now() at time zone 'UTC')::date", [bot, guild]);
        if ((attempts?.creates ?? 0) >= SERVER_COMMAND_LIMITS.creates) refusedLimit(bot, 5, SERVER_COMMAND_CREATE_REFUSAL);
      }
      const rev = nextServerCommandRevision();
      const { rows: [row] } = await sql.query<ServerCommandRow>(`insert into bot_server_commands (bot_id, guild_id, commands, forms, revision, updated_by) values ($1, $2, $3, $4, $8::bigint, $5)
        on conflict (bot_id, guild_id) do update set commands = excluded.commands, forms = excluded.forms,
          revision = greatest(coalesce(bot_server_commands.revision, 0) + 1, $8::bigint), updated_at = now(), updated_by = excluded.updated_by, synced_at = null,
          sync_error = case when exists (select 1 from server_command_syncs where app_id = coalesce($7, '') and guild_id = $2 and retry_after > now()) then $6 else null end
        returning commands, forms, revision, updated_at, updated_by, synced_at, sync_error`,
      [bot, guild, JSON.stringify(commands), JSON.stringify(forms), user, deferredServerCommandCreate(before?.sync_error) ? before!.sync_error : null, profile?.app ?? null, rev]);
      const normalized: ServerCommandRow = { ...row!, revision: Number(row!.revision) };
      await this.queue(sql, bot, guild, normalized.revision);
      return { changed: true, row: normalized };
    });
    if (result.changed) {
      invalidateServerCommands(this.db, bot, guild);
      await recordChange(this.db, bot, user, kind === "commands" ? "server_commands" : "server_forms", { guild, names: kind === "commands" ? result.row.commands.map(command => command.name) : Object.keys(result.row.forms) });
    }
    return result.row;
  }

  async delete(bot: string, guild: string): Promise<void> {
    await transaction(this.db, async sql => {
      await sql.query("select 1 from discord_bindings where bot = $1 and guild = $2 for update", [bot, guild]);
      const { rows: [profile] } = await sql.query<{ app: string | null }>("select app from discord_bots where bot = $1", [bot]);
      if (profile) await queueBotServerCommands(sql, bot, guild);
      await sql.query("delete from bot_server_commands where bot_id = $1 and guild_id = $2", [bot, guild]);
    });
    invalidateServerCommands(this.db, bot, guild);
  }
}
