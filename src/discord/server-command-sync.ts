/** Durable guild-command work. Locks and desired reads are shared by page saves and lifecycle syncs. */
import type { Db } from "../db.ts";
import type { BotDirectory } from "./directory.ts";
import { mergeServerCommands, syncAppGuildCommands } from "./commands.ts";
import { DiscordApiError, RateLimitedError, type DiscordRest } from "./rest.ts";
import { HostError } from "./manage.ts";
import { SERVER_COMMAND_DAY_REFUSAL } from "./server-commands.ts";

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
    const revision = JSON.stringify([bot?.id, row?.revision, manifest?.commands ?? null, commands]);
    try {
      await syncAppGuildCommands(rest, app, guild, commands, revision,
        names => bot ? directory.serverCommands?.charge(bot.id, app, guild, names) ?? Promise.resolve() : Promise.resolve());
    } catch (error) {
      if (row && bot) await directory.serverCommands?.failed(bot.id, guild, row.revision, (error as Error).message);
      throw error;
    }
    if (row && bot) await directory.serverCommands?.synced(bot.id, guild, row.revision, merged.error);
  };
  if (directory.withCommandLock) await directory.withCommandLock(app, guild, work);
  else await work(directory);
}

interface Job { app_id: string; guild_id: string; revision: number; claim: string; attempts: number }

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
    const { rows } = await this.db.query<Job>(`update server_command_syncs q
      set due_at = now() + interval '2 minutes', attempts = q.attempts + 1, claim = nextval('server_command_sync_claim')
      from (select app_id, guild_id from server_command_syncs where due_at <= now()
        order by due_at limit 4 for update skip locked) due
      where q.app_id = due.app_id and q.guild_id = due.guild_id returning q.*`);
    await Promise.all(rows.map(job => this.apply(job)));
    return rows.length;
  }
  private async apply(job: Job): Promise<void> {
    let error: string | null = null;
    let retryMs: number | null = null;
    try { await this.sync(job.app_id || null, job.guild_id); }
    catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      if (failure instanceof HostError && failure.message === SERVER_COMMAND_DAY_REFUSAL) {
        const tomorrow = new Date(); tomorrow.setUTCHours(24, 0, 1, 0);
        retryMs = tomorrow.getTime() - Date.now();
      } else if (failure instanceof RateLimitedError) retryMs = failure.retryAfterMs + 1_000;
      else if (!(failure instanceof HostError) && !(failure instanceof DiscordApiError && failure.status < 500) && job.attempts < 6) retryMs = 30_000 * 2 ** (job.attempts - 1);
      console.log(JSON.stringify({ type: "server_commands_sync_failed", app: job.app_id || null, guild: job.guild_id, error }));
    }
    // Both guards matter: a new save changes revision; a lease reclaimed after a crash changes claim.
    await this.db.query(`update server_command_syncs set error = $5,
      due_at = case when $6::double precision is null then null else now() + $6 * interval '1 millisecond' end
      where app_id = $1 and guild_id = $2 and revision = $3 and claim = $4`,
    [job.app_id, job.guild_id, job.revision, job.claim, error, retryMs]);
  }
}
