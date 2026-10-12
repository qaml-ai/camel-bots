import { agentNotice } from "@camelai/run";
import type { Db } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { clip, opsEvent } from "./events.ts";

/**
 * camel-builder's use and people's active days, kept for good for the team's dashboard (builder_daily and user_days,
 * migrations/048_builder_activity.sql): ops_events keeps a builder_send 14 days, builder_sends a day. Counts and UTC
 * days only, never what anyone wrote. Recording never throws and never holds up the request, as opsEvent: callers
 * don't wait for it.
 */

/** Where a message to camel-builder came from: the web chat, a Discord DM, or the ChatGPT app (/mcp). */
export type BuilderSource = "web" | "dm" | "mcp";

const TODAY = "(now() at time zone 'utc')::date";

/** A message camel-builder took (Builder.admit): one more for the owner's day and source, and the day an active one. */
export function recordBuilderMessage(db: Db, owner: string, source: BuilderSource): Promise<void> {
  return quietly("builder_daily", owner, () => db.query(`
    with counted as (
      insert into builder_daily (owner, day, source, messages) values ($1, ${TODAY}, $2, 1)
      on conflict (owner, day, source) do update set messages = builder_daily.messages + 1
    )
    insert into user_days (owner, day) values ($1, ${TODAY}) on conflict do nothing`, [owner, source]));
}

/** A signed-in request (as users.last_seen_at is written): today is one of the user's active days. */
export function recordActiveDay(db: Db, owner: string): Promise<void> {
  return quietly("user_days", owner, () => db.query(`insert into user_days (owner, day) values ($1, ${TODAY}) on conflict do nothing`, [owner]));
}

function quietly(table: string, owner: string, write: () => Promise<unknown>): Promise<void> {
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "activity_record_failed", table, owner, error: (error as Error).message }));
  try {
    return write().then(() => undefined, failed);
  } catch (error) {
    failed(error);
    return Promise.resolve();
  }
}

/** ops_state's key for the backfill: a claim while it runs, `done` (with its counts) once it ran. */
export const BACKFILL_KEY = "builder_history_backfill";
/** A claim not renewed for this long is a node that died mid-run: the next to try starts again (the writes repeat safely). */
const BACKFILL_STALE_MS = 3600_000;
/** At most this many pages of one person's history (with 200 a page, 200,000 messages). */
const MAX_PAGES = 1_000;

export interface BackfillOptions {
  /** Between one person and the next (1 s): camelRun sees a trickle, not a burst. */
  delayMs?: number;
  /** Messages a history page asks for (200). */
  pageSize?: number;
  /** Stops it between people (a draining node): the claim is let go, and the next lease holder starts again. */
  signal?: AbortSignal;
  node?: string;
}

export interface BackfillCounts { users: number; failed: number; days: number; messages: number; pages: number }
/** ran: here, now; done: before (it never runs again); busy: another node runs it; stopped: by `signal`, the claim let go. */
export type BackfillResult = { state: "ran"; counts: BackfillCounts } | { state: "done" | "busy" | "stopped" };

/** Whether a history message is the person's own: a user message they sent, not a worker's notice nor another sender's. */
function ownMessage(message: any, owner: string): message is { timestamp: number } {
  return message?.role === "user" && typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    && !agentNotice(message) && (typeof message.from?.id !== "string" || message.from.id === owner);
}

/**
 * Once ever: builder_daily for the days before it was counted as messages came (source 'history'), rebuilt from each
 * person's camel-builder history in camelRun. The node holding the watcher's lease runs it (src/ops/watcher.ts), claimed
 * in ops_state (BACKFILL_KEY) so it never runs twice. One person at a time (builder_agents), `delayMs` apart: their
 * history paged back to its start, their own messages counted by the UTC day of their timestamp, and each day before
 * their first counted one kept (and in user_days). Read first, then that first day, so a message counted meanwhile
 * makes its day theirs. Each day's count is set, not added to: run again, it writes the same rows. The text is never
 * kept nor logged, only counts. One person's failure is logged and the rest go on.
 *
 * Limits: an agent made again (forgetAgent) has only its own history; and on the day counting began, a person who
 * wrote after it has only those messages counted that day.
 */
export async function backfillBuilderHistory(db: Db, camelRun: Pick<CamelRun, "history">, options: BackfillOptions = {}): Promise<BackfillResult> {
  const claim = JSON.stringify({ started: new Date().toISOString(), node: options.node ?? null });
  const { rows: claimed } = await db.query(`
    insert into ops_state (key, value) values ($1, $2)
    on conflict (key) do update set value = excluded.value, updated_at = now()
      where ops_state.value::jsonb->>'done' is null and ops_state.updated_at < now() - $3 * interval '1 millisecond'
    returning key`, [BACKFILL_KEY, claim, BACKFILL_STALE_MS]);
  if (!claimed.length) {
    const { rows: [held] } = await db.query("select value::jsonb->>'done' as done from ops_state where key = $1", [BACKFILL_KEY]);
    return { state: held?.done ? "done" : "busy" };
  }
  const release = () => db.query("delete from ops_state where key = $1 and value = $2", [BACKFILL_KEY, claim]);
  const counts: BackfillCounts = { users: 0, failed: 0, days: 0, messages: 0, pages: 0 };
  try {
    const { rows: agents } = await db.query("select owner, agent from builder_agents order by owner");
    for (const [index, { owner, agent }] of agents.entries()) {
      if (index) await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 1_000));
      if (options.signal?.aborted) {
        await release();
        console.log(JSON.stringify({ type: "builder_backfill_stopped", ...counts, left: agents.length - index }));
        return { state: "stopped" };
      }
      try {
        const one = await backfillOne(db, camelRun, owner, agent, options.pageSize ?? 200, options.signal);
        counts.users++;
        counts.days += one.days;
        counts.messages += one.messages;
        counts.pages += one.pages;
      } catch (error) {
        counts.failed++;
        console.error(JSON.stringify({ type: "builder_backfill_user_failed", owner, error: clip(error, 200) }));
      }
      // Still ours, and alive: renewed after each person.
      await db.query("update ops_state set updated_at = now() where key = $1 and value = $2", [BACKFILL_KEY, claim]);
    }
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  await db.query("update ops_state set value = $3, updated_at = now() where key = $1 and value = $2",
    [BACKFILL_KEY, claim, JSON.stringify({ done: new Date().toISOString(), node: options.node ?? null, ...counts })]);
  await opsEvent(db, "builder_backfill", null, { ...counts }, options.node ?? null);
  console.log(JSON.stringify({ type: "builder_backfill_done", ...counts }));
  return { state: "ran", counts };
}

/** One person's days before their first counted one: read, counted and written (see backfillBuilderHistory). */
async function backfillOne(db: Db, camelRun: Pick<CamelRun, "history">, owner: string, agent: string, pageSize: number, signal?: AbortSignal) {
  const perDay = new Map<string, number>();
  let before: number | undefined;
  let pages = 0;
  while (pages < MAX_PAGES) {
    const page = await camelRun.history(agent, pageSize, AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]), before);
    pages++;
    const entries = page?.entries ?? [];
    for (const { message } of entries) {
      if (!ownMessage(message, owner)) continue;
      const day = new Date(message.timestamp).toISOString().slice(0, 10);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    // `next` is the older page's `before`, null at the start; one that doesn't go back is the end too.
    const next = page?.next;
    if (typeof next !== "number" || !entries.length || (before !== undefined && next >= before)) break;
    before = next;
  }
  const { rows: [first] } = await db.query("select to_char(min(day), 'YYYY-MM-DD') as day from builder_daily where owner = $1 and source <> 'history'", [owner]);
  const kept = [...perDay].filter(([day]) => !first.day || day < first.day);
  if (kept.length) {
    await db.query(`
      with counted as (
        insert into builder_daily (owner, day, source, messages)
        select $1, day, 'history', n from unnest($2::date[], $3::int[]) as kept (day, n)
        on conflict (owner, day, source) do update set messages = excluded.messages
      )
      insert into user_days (owner, day) select $1, day from unnest($2::date[]) as kept (day) on conflict do nothing`,
      [owner, kept.map(([day]) => day), kept.map(([, n]) => n)]);
  }
  return { days: kept.length, messages: kept.reduce((sum, [, n]) => sum + n, 0), pages };
}
