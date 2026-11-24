/** Durable guild-command work. Lifecycle calls enqueue; workers lock before reading and writing desired state. */
import type { Db } from "../db.ts";
import type { BotDirectory } from "./directory.ts";
import { commandRevision, mergeServerCommands, missingCommandGuild, refusedPageCommands, syncAppGuildCommands } from "./commands.ts";
import { DiscordApiError, RateLimitedError, type DiscordRest } from "./rest.ts";
import { HostError } from "./manage.ts";
import { AppUnavailable } from "./apps.ts";
import { SERVER_COMMAND_CREATE_REFUSAL, SERVER_COMMAND_DAY_REFUSAL } from "./server-commands.ts";

function dailyCreateLimit(error: unknown): boolean {
  return error instanceof HostError && [SERVER_COMMAND_DAY_REFUSAL, SERVER_COMMAND_CREATE_REFUSAL].includes(error.message)
    || error instanceof DiscordApiError && error.code === 30034;
}

/** A move's old app reads its current owner under the lock too, so a late cleanup cannot erase a new owner's set. */
export async function syncOwnGuildCommands(rest: DiscordRest, app: string, guild: string, directory: BotDirectory): Promise<void> {
  const work = async (directory: BotDirectory) => {
    const bot = await directory.appBot(app);
    const bound = bot && await directory.binding(bot.id, guild);
    const manifest = bot && bound ? await directory.manifest(bot.id) : null;
    const row = bot && bound ? await directory.serverCommands?.get(bot.id, guild) : null;
    const merged = mergeServerCommands(manifest ?? {}, row?.commands ?? []);
    const commands = manifest ? merged.commands : [];
    // A release can change which page commands fit without changing the page row's revision.
    const revision = commandRevision(bot?.id, row?.revision, manifest?.commands, commands);
    const createRetry = await directory.serverCommands?.createRetry?.(app, guild);
    let deferred = false;
    try {
      const result = await syncAppGuildCommands(rest, app, guild, commands, revision,
        (names, desired) => bot ? directory.serverCommands?.charge(bot.id, app, guild, names, desired) ?? Promise.resolve() : Promise.resolve(), undefined, !!createRetry);
      deferred = result.deferred === true;
    } catch (error) {
      let words = (error as Error).message;
      let failure = error;
      if (!missingCommandGuild(error) && commands.length && (refusedPageCommands(error) || dailyCreateLimit(error))) {
        // Keep updates/deletes on a daily refusal. Other refusals fall back to the global manifest commands.
        try { await syncAppGuildCommands(rest, app, guild, dailyCreateLimit(error) ? commands : [], `${revision}:manifest`, undefined, undefined, dailyCreateLimit(error)); }
        catch (fallbackError) {
          words += `; ${dailyCreateLimit(error) ? "without new commands" : "without page commands"}: ${(fallbackError as Error).message}`;
          if (!dailyCreateLimit(error) || missingCommandGuild(fallbackError)) failure = fallbackError;
        }
      }
      if (row && bot) await directory.serverCommands?.failed(bot.id, guild, row.revision, words);
      if (missingCommandGuild(failure)) {
        await directory.serverCommands?.missing(app, guild);
        return;
      }
      throw failure;
    }
    if (row && bot) await directory.serverCommands?.synced(bot.id, guild, row.revision, deferred ? createRetry! : merged.error);
  };
  if (directory.withCommandLock) await directory.withCommandLock(app, guild, work);
  else await work(directory);
}

interface Job { app_id: string; guild_id: string; revision: number; claim: string; attempts: number }

let lastClaim = 0;
/** Monotonic positive 53-bit integer claim id: avoids Postgres nextval() which permanently pins RDS Proxy connections. */
function nextClaim(): number {
  const now = Date.now() * 1000;
  lastClaim = now > lastClaim ? now : lastClaim + 1;
  return lastClaim;
}

export class ServerCommandWorker {
  private readonly db: Db;
  private readonly sync: (app: string | null, guild: string) => Promise<unknown>;
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<number> | null = null;
  constructor(db: Db, sync: (app: string | null, guild: string) => Promise<unknown>) { this.db = db; this.sync = sync; }

  start(): void {
    this.timer ??= setInterval(() => { void this.runDue().catch(error => console.error(JSON.stringify({ type: "server_commands_worker_failed", error: (error as Error).message }))); }, 1_000);
    this.timer.unref();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }
  runDue(): Promise<number> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }
  private async run(): Promise<number> {
    // One short statement claims the batch. No transaction is held while waiting on Discord.
    // JS-generated monotonic bigint avoids nextval(), which pins RDS Proxy sessions.
    const claim = nextClaim();
    const { rows } = await this.db.query<Job>(`update server_command_syncs q
      set due_at = now() + interval '2 minutes', attempts = q.attempts + 1, claim = greatest(coalesce(q.claim, 0) + 1, $1::bigint)
      from (select app_id, guild_id from server_command_syncs where due_at <= now()
        order by due_at limit 3 for update skip locked) due
      where q.app_id = due.app_id and q.guild_id = due.guild_id returning q.*`, [claim]);
    await Promise.all(rows.map(job => this.apply(job)));
    return rows.length;
  }
  private async apply(job: Job): Promise<void> {
    let error: string | null = null;
    let retryMs: number | null = null;
    let dailyLimit = false;
    // Capture revisions before a client lookup can fail (including AppUnavailable).
    const { rows: pages } = await this.db.query<{ bot_id: string; revision: number; synced_at: string | null; sync_error: string | null }>(`select c.bot_id, c.revision, c.synced_at::text as synced_at, c.sync_error from bot_server_commands c
      join discord_bots d on d.bot = c.bot_id where c.guild_id = $2 and coalesce(d.app, '') = $1`, [job.app_id, job.guild_id]);
    try { await this.sync(job.app_id || null, job.guild_id); }
    catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      if (dailyCreateLimit(failure)) {
        dailyLimit = true;
        const tomorrow = new Date(); tomorrow.setUTCHours(24, 0, 1, 0);
        retryMs = tomorrow.getTime() - Date.now();
      } else if (failure instanceof RateLimitedError) retryMs = failure.retryAfterMs + 1_000;
      else if (!(failure instanceof AppUnavailable) && !refusedPageCommands(failure)) retryMs = Math.min(300_000, 30_000 * 2 ** Math.min(4, job.attempts - 1));
      for (const page of pages) await this.db.query(`update bot_server_commands set sync_error = $4
        where bot_id = $1 and guild_id = $2 and revision = $3
          and synced_at is not distinct from $5::timestamptz and sync_error is not distinct from $6::text
          and exists (select 1 from server_command_syncs where app_id = $7 and guild_id = $2 and revision = $8 and claim = $9)`,
      [page.bot_id, job.guild_id, page.revision, error, page.synced_at, page.sync_error, job.app_id, job.revision, job.claim]);
      console.log(JSON.stringify({ type: "server_commands_sync_failed", app: job.app_id || null, guild: job.guild_id, error }));
    }
    // Both guards matter: a new save changes revision; a lease reclaimed after a crash changes claim.
    await this.db.query(`update server_command_syncs set error = coalesce($5, case when retry_after > now() then error end),
      due_at = case when $6::double precision is not null then now() + $6 * interval '1 millisecond'
        when retry_after > now() then retry_after else null end,
      retry_after = case when $7 then now() + $6 * interval '1 millisecond' when retry_after > now() then retry_after else null end
      where app_id = $1 and guild_id = $2 and revision = $3 and claim = $4`,
    [job.app_id, job.guild_id, job.revision, job.claim, error, retryMs, dailyLimit]);
  }
}
