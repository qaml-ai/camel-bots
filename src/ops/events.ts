import type { Db } from "../db.ts";
import { redactTokens } from "../discord/apps.ts";

/**
 * Operational events (ops_events, migrations/035_ops.sql): what the operator API and the watcher read that was only a
 * log line before. Metadata only: never a message's text, a token or a secret. Recording never throws and never holds
 * up the caller; past PER_MINUTE events a minute on a node, the rest that minute are dropped (a storm of 5xx stays one
 * line in the logs, not thousands of rows).
 */
export type OpsEventKind =
  | "http_5xx" | "gateway_closed" | "gateway_stalled" | "gateway_fatal" | "node_started" | "drain" | "app_gateway"
  | "builder_send" | "builder_budget" | "builder_tool_error" | "builder_turn_error" | "bot_bound" | "ops_content_read" | "team_reply"
  | "ai_budget_set" | "builder_backfill" | "bot_insight" | "signin_failed" | "signin_completed";

const PER_MINUTE = 120;
export const OPS_EVENTS_RETENTION_DAYS = 14;
/** An error's text in a detail: its first characters, tokens redacted. */
export const ERROR_CHARS = 300;

let minute = 0;
let count = 0;

/**
 * Sign-in failures' own limit a minute on a node, within PER_MINUTE. Anyone can cause one (GET /auth/discord/callback
 * needs no session), so past it they're dropped before they count toward PER_MINUTE: a flood of them can't crowd the
 * other kinds (a 5xx, a builder message) out of the minute. Each failure's log line is still written (Auth.signinFailed).
 */
export const SIGNIN_FAILED_PER_MINUTE = 30;
/** The kinds with a limit of their own, and each one's count this minute. */
const KIND_PER_MINUTE: Partial<Record<OpsEventKind, number>> = { signin_failed: SIGNIN_FAILED_PER_MINUTE };
const kindCount = new Map<OpsEventKind, number>();

export function clip(error: unknown, chars = ERROR_CHARS): string {
  const text = redactTokens(String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim());
  return text.length > chars ? `${text.slice(0, chars)}…` : text;
}

/** Record one event; returns once written (or dropped), and never throws. */
export function opsEvent(db: Db, kind: OpsEventKind, subject: string | null, detail: Record<string, unknown> | null = null, node: string | null = null): Promise<void> {
  const now = Math.floor(Date.now() / 60_000);
  if (now !== minute) { minute = now; count = 0; kindCount.clear(); }
  const own = KIND_PER_MINUTE[kind];
  if (own !== undefined) {
    const counted = (kindCount.get(kind) ?? 0) + 1;
    kindCount.set(kind, counted);
    if (counted > own) return Promise.resolve();
  }
  if (++count > PER_MINUTE) return Promise.resolve();
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "ops_event_failed", kind, error: (error as Error).message }));
  try {
    return db.query("insert into ops_events (kind, subject, detail, node) values ($1, $2, $3, $4)", [kind, subject, detail && JSON.stringify(detail), node])
      .then(() => undefined, failed);
  } catch (error) {
    failed(error);
    return Promise.resolve();
  }
}

export async function pruneOpsEvents(db: Db): Promise<void> {
  await db.query(`delete from ops_events where at < now() - interval '${OPS_EVENTS_RETENTION_DAYS} days'`);
}

/** A request path as a route: ids and numbers become `:id`, so 5xx group by route. */
export function routeOf(path: string): string {
  return path.split("?")[0].split("/").map(part =>
    /^\d+$/.test(part) || /^[A-Za-z0-9_-]{16,}$/.test(part) || /^b[0-9a-f]{8,}$/.test(part) ? ":id" : part).join("/").slice(0, 120);
}
