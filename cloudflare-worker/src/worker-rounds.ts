/**
 * The background rounds src/app/node.ts ran on timers that no other Worker job runs, as Worker queue jobs
 * (`{ kind: "round" }`): Camel's app server profiles, server command syncs, the command sync when camelBot has just
 * joined a server, Twitch's reconcile and journey attribution retries. The 1-minute cron enqueues them on node.ts's
 * cadence (roundJobs). handleWorkerQueue runs each through runRound, one run at a time per round (an expiring `ops_state` row,
 * `round_lease:<name>`, so no connection is held for a run). A failed round is logged and acked: the next tick is its
 * retry, as with node.ts's timers.
 *
 * The money rounds are worker-node.ts's `money_tick` job (src/app/money-tick.ts), previews' alarms its
 * `preview_alarms` job, the hourly prunes the minute-0 cron's, and owner notices, the ops plane and the template
 * updates sweep their own jobs (owner_notices_tick, ops_tick, ops_servers_refresh, template_updates_sweep): one owner
 * per round. tests/cf-worker-rounds.test.ts keeps the ledger.
 */
import type { Db } from "../../src/db.ts";
import { isSnowflake } from "../../src/discord/api.ts";
import type { CommandRegistrar, DiscordApps, PgBotDirectory, ServerProfiles } from "../../src/discord/index.ts";
import { JOINED_MS } from "../../src/discord/gateway.ts";
import { guildDetails } from "../../src/discord/guilds.ts";
import { ServerCommandWorker, syncOwnGuildCommands } from "../../src/discord/server-command-sync.ts";
import { scrub } from "../../src/ops/events.ts";
import type { QueueSendBatchItem, RoundName, WorkerQueueJob } from "./request-scope.ts";
import type { WorkerNode } from "./worker-node.ts";

export interface WorkerRounds {
  serverProfiles: ServerProfiles;
  serverCommands: ServerCommandWorker;
  registrar: CommandRegistrar;
}

type RoundJob = Extract<WorkerQueueJob, { kind: "round" }>;

export function roundJobs(now: Date, options: { twitch: boolean; journey?: boolean }): QueueSendBatchItem<WorkerQueueJob>[] {
  const jobs: QueueSendBatchItem<RoundJob>[] = [];
  const add = (round: RoundName, ...delays: number[]) => {
    jobs.push({ body: { kind: "round", round } });
    for (const delaySeconds of delays) jobs.push({ body: { kind: "round", round }, delaySeconds });
  };
  const m = now.getUTCMinutes();
  add("server_profiles", 30);
  if (m === 7) add("server_profiles_backfill");
  add("server_commands", 30);
  if (options.twitch) jobs.push({ body: { kind: "round", round: "twitch", audit: m === 0 } });
  if (options.journey) add("journey_retry");
  return jobs;
}

const errorMessage = (error: unknown) => scrub(error, 300).slice(0, 300);

export function createServerCommandWorker(db: Db, registrar: CommandRegistrar, apps: DiscordApps | undefined, directory: PgBotDirectory) {
  return new ServerCommandWorker(db, async (app, guild) => {
    if (!app) {
      const { errors } = await registrar.syncPageCommands(guild);
      if (errors.length) console.error(JSON.stringify({
        type: "server_commands_sync_errors", guild, errors: errors.map(({ bot, error }) => ({ bot, error: errorMessage(error) })),
      }));
      return;
    }
    if (!apps) throw new Error("This app isn't available. Try again after connecting it.");
    await syncOwnGuildCommands((await apps.client(app)).rest, app, guild, directory);
  });
}

async function syncJoinedGuild(registrar: CommandRegistrar, guild: string) {
  const { created, updated, deleted, errors } = await registrar.syncGuild(guild);
  console.log(JSON.stringify({ type: "guild_joined_sync", guild, created, updated, deleted, errors: errors.length }));
  return { created: created.length, updated: updated.length, deleted: deleted.length, errors: errors.length };
}

export async function enqueueJoinedGuild(node: WorkerNode, guild: string, data: unknown, track?: (p: Promise<unknown>) => void): Promise<void> {
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "guild_joined_sync_failed", guild, error: errorMessage(error) }));
  try {
    const { joinedAt } = guildDetails(data);
    if (!joinedAt || Date.now() - joinedAt.getTime() >= JOINED_MS) return;
    const queue = node.env.SLOW_QUEUE ?? node.env.JOBS_QUEUE;
    if (queue) {
      await queue.send({ kind: "round", round: "guild_commands", guild });
    } else if (node.rounds?.registrar) {
      const work = syncJoinedGuild(node.rounds.registrar, guild).catch(failed);
      if (track) track(work);
      else await work;
    }
  } catch (error) { failed(error); }
}

async function drainDue(service: ServerProfiles | ServerCommandWorker) {
  const started = Date.now();
  let applied = 0;
  do {
    const batch = await service.runDue();
    if (!batch) break;
    applied += batch;
  } while (Date.now() - started < 25_000);
  return applied ? { applied } : null;
}

export async function runRound(job: RoundJob, node: WorkerNode): Promise<void> {
  const { db, rounds } = node;
  if (!db || !rounds) return;
  const { round } = job;
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "cf_worker_round_failed", round, error: errorMessage(error) }));

  // Take and release an expiring row with separate queries. The work between them can use any connection.
  const run = async <S, R extends object | void | null>(service: S | undefined, leaseSeconds: number, work: (service: S) => Promise<R>) => {
    if (!service) return;
    const started = Date.now();
    const key = `round_lease:${round}`;
    const token = leaseSeconds ? crypto.randomUUID() : undefined;
    if (token) {
      const { rows } = await db.query(`insert into ops_state (key, value, updated_at) values ($1, $2, now())
        on conflict (key) do update set value = excluded.value, updated_at = now()
        where ops_state.updated_at < now() - make_interval(secs => $3) returning key`, [key, token, leaseSeconds]);
      if (!rows.length) {
        console.log(JSON.stringify({ type: "cf_worker_round_busy", round }));
        return;
      }
    }
    try {
      const counts = await work(service);
      if (counts !== null) console.log(JSON.stringify({ type: "cf_worker_round", round, ...(counts ?? {}), ms: Date.now() - started }));
      return counts;
    } catch (error) {
      failed(error);
    } finally {
      if (token) await db.query("delete from ops_state where key = $1 and value = $2", [key, token]);
    }
  };

  try {
    switch (round) {
      case "server_profiles":
        await run(rounds.serverProfiles, 60, drainDue);
        break;
      case "server_profiles_backfill":
        await run(rounds.serverProfiles, 600, async profiles => {
          const bioTest = await profiles.settleBioTest();
          return { bioTest, queued: await profiles.backfill({ delayMs: 0 }) };
        });
        break;
      case "server_commands":
        await run(rounds.serverCommands, 60, drainDue);
        break;
      case "guild_commands": {
        const guild = job.guild;
        if (isSnowflake(guild)) await run(rounds.registrar, 0, registrar => syncJoinedGuild(registrar, guild));
        break;
      }
      case "twitch":
        await run(node.twitch, 300, twitch => twitch.reconcile({ audit: job.audit === true }));
        break;
      case "journey_retry":
        await run(node.journey, 60, async (journey) => {
          await journey.retryPending();
          return null;
        });
        break;
    }
  } catch (error) {
    failed(error);
  }
}
