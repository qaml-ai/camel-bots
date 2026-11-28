/**
 * The deploy check: how gateway messages fared over a deploy. infra/ecs-deploy.sh asks for it (`GET
 * /healthz/deploy?since=<ms>`) once the old tasks are gone, for the time since it started rolling the services. A
 * message's lateness is when it reached the inbox (event_inbox.created_at) less the time in its Discord id: the time
 * Discord took to send it, plus any gap while its connection moved between gateway nodes, plus routing. It is lost when
 * the inbox gave up on it, or it hasn't run `pendingMs` after it came (zero by default: the deploy gate waits for every
 * pending message). A message Discord never delivered can't be seen here (tests/rolling-deploy.test.ts showed an ECS rolling deploy delivered each, until that deploy ended).
 *
 * Messages of own apps that can't be used now (needs a new token, disabled, deleted) are left out, as the watcher's
 * inbox check leaves them out: they fail because of the app. Both of the inbox's indexes are used (done since, and
 * pending), so the check is cheap enough for an unauthenticated health route, which answers with no more than how many
 * were lost or late, and the times.
 */
import type { Db } from "../db.ts";

export interface DeployReport {
  /** lost: a message given up on, or still pending past pendingMs; late: received later than lateMs; none: no messages. */
  state: "ok" | "late" | "lost" | "none";
  since: string;
  messages: number;
  dropped: number;
  pending: number;
  late: number;
  /** Lateness of the messages received (ms), or null without any. */
  lateMs: { p50: number; p99: number; max: number } | null;
}

/** The longest window asked about: a deploy's, never the whole inbox. */
export const DEPLOY_CHECK_MAX_MS = 2 * 3600_000;

const DISCORD_EPOCH_MS = 1420070400000;

export async function deployCheck(db: Db, { since, lateMs = 15_000, pendingMs = 0 }: { since: Date; lateMs?: number; pendingMs?: number }): Promise<DeployReport> {
  const from = new Date(Math.max(since.getTime(), Date.now() - DEPLOY_CHECK_MAX_MS));
  const { rows: [row] } = await db.query<{ messages: number; dropped: number; pending: number; late: number; p50: number | null; p99: number | null; max: number | null }>(`
    with rows as (
      select key, created_at, done_at, dropped from event_inbox where done_at >= $1
      union all
      select key, created_at, done_at, dropped from event_inbox where done_at is null and created_at >= $1
    ), messages as (
      select r.*, extract(epoch from r.created_at) * 1000 - (((split_part(r.key, ':', -1))::bigint >> 22) + $4::bigint) as late_ms,
        not starts_with(r.key, 'app:') or coalesce(a.status = 'ready', false) as usable
      from rows r
      left join discord_apps a on starts_with(r.key, 'app:') and a.application_id = split_part(r.key, ':', 2)
      where r.created_at >= $1 and r.key ~ '^(shared|app:[0-9]+):MESSAGE_CREATE:[0-9]+$'
    )
    select count(*)::int as messages,
      count(*) filter (where usable and dropped is not null)::int as dropped,
      count(*) filter (where usable and done_at is null and dropped is null and created_at < now() - make_interval(secs => $2))::int as pending,
      count(*) filter (where late_ms > $3)::int as late,
      percentile_cont(0.5) within group (order by late_ms) as p50, percentile_cont(0.99) within group (order by late_ms) as p99, max(late_ms) as max
    from messages`, [from, pendingMs / 1000, lateMs, DISCORD_EPOCH_MS]);
  const { messages, dropped, pending, late } = row!;
  const ms = (value: number | null) => Math.round(Number(value));
  return {
    state: dropped || pending ? "lost" : late ? "late" : messages ? "ok" : "none",
    since: from.toISOString(), messages, dropped, pending, late,
    lateMs: messages ? { p50: ms(row!.p50), p99: ms(row!.p99), max: ms(row!.max) } : null,
  };
}
