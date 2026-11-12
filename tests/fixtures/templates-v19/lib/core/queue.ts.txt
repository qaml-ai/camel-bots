// A queue for work too big or too rate-capped for one event: DMs to every member, roles for a whole server, a purge.
// camel-bots caps a bot's DMs at 10 a minute, moderation and role changes at 120, deletes of others' messages at 60,
// and stops bots that go past them in bursts. Jobs are rows in core_queue, done by a core timer a lane's cap at a time
// (LANE_CAPS, kept under camel's so a module's own direct actions still fit), each by its module's `job` handler.
import type { Json } from "camel-bots";
import type { Scope } from "./scope.ts";
import { moduleById, runOver } from "./scope.ts";
import { setTimer } from "./timers.ts";
import type { AnyModule, Job, Lane } from "./module.ts";

/** Jobs per minute in each lane. */
export const LANE_CAPS: Readonly<Record<Lane, number>> = { dm: 8, moderation: 100, delete: 50, send: 30, other: 60 };
/** Tries before a failing job is dropped (logged). */
export const JOB_TRIES = 3;
/** The core timer that drains the queue. */
export const DRAIN = { guild: "", kind: "queue", key: "drain" } as const;
const ROOM_MS = 3_000;
/** Items per insert: one ctx call carries 128 KB at most. */
const CHUNK_CHARS = 96_000;

type JobRow = { id: number; module: string; guild: string; kind: string; lane: Lane; data: string; tries: number };
/** What running one job came to (compose.ts runs it in its module). */
export type JobOutcome = { ok: true } | { ok: false; error: string; busy: boolean };

export async function addJobs(scope: Scope, module: string, guild: string, kind: string, items: readonly unknown[], lane: Lane = "other"): Promise<number> {
  if (!Object.hasOwn(LANE_CAPS, lane)) throw new Error(`[${module}] queue lane ${lane} isn't one of ${Object.keys(LANE_CAPS).join(", ")}`);
  const now = Date.now();
  // Each item's JSON as a string in one JSON array: json_each turns it into rows, so one statement adds many.
  let chunk: string[] = [];
  let size = 0;
  const flush = async () => {
    if (!chunk.length) return;
    await scope.ctx.sql.exec(
      "insert into core_queue (module, guild, kind, lane, data, tries, not_before) select ?, ?, ?, ?, value, 0, ? from json_each(?)",
      module, guild, kind, lane, now, JSON.stringify(chunk),
    );
    chunk = [];
    size = 0;
  };
  for (const item of items) {
    const json = JSON.stringify(item ?? null);
    // Its length inside the array, quotes escaped.
    const length = JSON.stringify(json).length + 1;
    if (size + length > CHUNK_CHARS) await flush();
    chunk.push(json);
    size += length;
  }
  await flush();
  // A second from now, or sooner when it is due sooner already: adds one after another (a join raid) never push it back.
  if (items.length) await setTimer(scope, "core", { ...DRAIN, when: 1_000, sooner: true });
  return items.length;
}

export async function pendingJobs(scope: Scope, module: string, guild: string, kind?: string): Promise<number> {
  const [row] = kind === undefined
    ? await scope.ctx.sql.query<{ n: number }>("select count(*) as n from core_queue where module = ? and guild = ?", module, guild)
    : await scope.ctx.sql.query<{ n: number }>("select count(*) as n from core_queue where module = ? and guild = ? and kind = ?", module, guild, kind);
  return row?.n ?? 0;
}

/** The drain timer fired: do what each lane has room for, then set it again for when there is more to do. */
export async function drainQueue(scope: Scope, run: (module: AnyModule, job: Job) => Promise<JobOutcome>): Promise<void> {
  const { sql } = scope.ctx;
  const now = Date.now();
  const lanes = await sql.query<{ lane: Lane }>("select distinct lane from core_queue where not_before <= ?", now);
  let outOfTime = false;
  const recentByLane = new Map<Lane, number[]>();
  const pausedUntil = new Map<Lane, number>();
  for (const { lane } of lanes) {
    const recent = await laneUse(scope, lane);
    recentByLane.set(lane, recent);
    const room = (LANE_CAPS[lane] ?? 1) - recent.length;
    if (room <= 0) continue;
    const jobs = await sql.query<JobRow>("select id, module, guild, kind, lane, data, tries from core_queue where lane = ? and not_before <= ? order by id limit ?", lane, now, room);
    for (const row of jobs) {
      // Out of time or platform calls (scope.ts): the jobs left stay, and the next drain is a second later.
      if (runOver(scope, ROOM_MS)) { outOfTime = true; break; }
      const module = moduleById(scope, row.module);
      if (!module?.job || scope.broken.has(row.module)) {
        console.warn(`[core] a ${row.module} job (${row.kind}) has no module to run it: dropped`);
        await sql.exec("delete from core_queue where id = ?", row.id);
        continue;
      }
      recent.push(Date.now());
      const outcome = await run(module, { id: row.id, guild: row.guild, kind: row.kind, data: parse(row.data), tries: row.tries });
      if (outcome.ok) await sql.exec("delete from core_queue where id = ?", row.id);
      else if (outcome.busy) {
        // camel's or Discord's cap, or a backlog's fail-fast, not the job's fault: it waits, untried (a minute for a
        // cap, 15 s for a backlog, which clears sooner).
        const wait = /try it again later/i.test(outcome.error) ? 15_000 : 60_000;
        await sql.exec("update core_queue set not_before = ? where id = ?", Date.now() + wait, row.id);
        pausedUntil.set(lane, Date.now() + wait);
        break;
      } else if (row.tries + 1 >= JOB_TRIES) {
        console.error(`[${row.module}] job ${row.kind} failed ${JOB_TRIES} times, dropped: ${outcome.error}`);
        await sql.exec("delete from core_queue where id = ?", row.id);
      } else {
        await sql.exec("update core_queue set tries = tries + 1, not_before = ? where id = ?", Date.now() + 30_000 * (row.tries + 1), row.id);
      }
    }
    await saveLaneUse(scope, lane, recent);
    if (outOfTime) break;
  }
  await scheduleNextDrain(scope, recentByLane, pausedUntil, outOfTime);
}

/** When each lane's oldest job is ready and the lane has room: the soonest of them, or none. */
async function scheduleNextDrain(scope: Scope, recentByLane: Map<Lane, number[]>, pausedUntil: Map<Lane, number>, outOfTime: boolean): Promise<void> {
  const waiting = await scope.ctx.sql.query<{ lane: Lane; at: number }>("select lane, min(not_before) as at from core_queue group by lane");
  if (!waiting.length) return;
  let next = Infinity;
  for (const { lane, at } of waiting) {
    const recent = recentByLane.get(lane) ?? (await laneUse(scope, lane));
    const cap = LANE_CAPS[lane] ?? 1;
    const roomAt = recent.length >= cap ? recent[recent.length - cap]! + 60_000 : 0;
    next = Math.min(next, Math.max(at, roomAt, pausedUntil.get(lane) ?? 0));
  }
  if (outOfTime) next = Math.min(next, Date.now() + 1_000);
  await setTimer(scope, "core", { ...DRAIN, when: new Date(Math.max(next, Date.now() + 1_000)) });
}

/** The times (ms) of a lane's jobs in the last minute, oldest first. */
async function laneUse(scope: Scope, lane: Lane): Promise<number[]> {
  const [row] = await scope.ctx.sql.query<{ recent: string }>("select recent from core_lanes where lane = ?", lane);
  const since = Date.now() - 60_000;
  try { return (JSON.parse(row?.recent ?? "[]") as number[]).filter(at => at > since); } catch { return []; }
}

async function saveLaneUse(scope: Scope, lane: Lane, recent: number[]): Promise<void> {
  const since = Date.now() - 60_000;
  await scope.ctx.sql.exec("insert into core_lanes (lane, recent) values (?, ?) on conflict (lane) do update set recent = excluded.recent",
    lane, JSON.stringify(recent.filter(at => at > since)));
}

function parse(data: string): Json {
  try { return JSON.parse(data); } catch { return null; }
}
