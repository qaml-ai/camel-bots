import type { Db } from "../db.ts";
import type { Triage } from "./triage.ts";

/**
 * Read-only views of the alert-triage agent's record (src/ops/triage.ts) for the team's ops tools (src/ops/mcp.ts:
 * `triage` and `triage_problem`). What the agent sees and plans comes from Triage.written, the same as
 * `scripts/ops.ts triage`, so the two never differ; these are the reads that go one problem deeper: its issue as it
 * was last written, its occurrences, and what they came from. Nothing here writes.
 */
export type TriageReader = Pick<Triage, "writes" | "written">;

/** A theme the agent made from reports, not from a finding: feature:<slug> or report:<slug> (src/ops/triage.ts FREE_KEY). */
export const THEME_KEY = /^(?:feature|report):[a-z0-9][a-z0-9-]{0,80}$/;
/** What reports the agent read when it filed a theme: the reports tool's 7 days (src/ops/triage.ts tick). */
export const THEME_LOOKBACK_DAYS = 7;

/** One issue row, every column as it stands (columns added later come along: closed_by, held_label, ...). */
export async function triageIssue(db: Db, ref: { key: string } | { number: number }, dry: boolean): Promise<Record<string, any> | null> {
  const { rows: [row] } = "number" in ref
    ? await db.query("select to_jsonb(i) as row from triage_issues i where number = $1 and not dry order by opened_at desc limit 1", [ref.number])
    : await db.query("select to_jsonb(i) as row from triage_issues i where key = $1 and dry = $2", [ref.key, dry]);
  return row?.row ?? null;
}

/** A problem's occurrences, open ones first, the newest first: who each is about and when, never a draft's text. */
export async function triageOccurrences(db: Db, problem: string, limit = 200) {
  const { rows } = await db.query(`
    select finding, "check", class, severity, source, bot, bot_name, owner, summary, first_seen, opened_at, last_seen, resolved_at, count,
      draft is not null as drafted, case when source = 'alarm' then detail end as detail
    from triage_occurrences where problem = $1 order by resolved_at is null desc, opened_at desc limit $2`, [problem, limit]);
  return rows as Array<{
    finding: string; check: string; class: string; severity: string; source: string; bot: string | null; bot_name: string | null; owner: string | null; summary: string;
    first_seen: Date; opened_at: Date; last_seen: Date; resolved_at: Date | null; count: number; drafted: boolean; detail: unknown;
  }>;
}

/** The own apps the given bots run under, for matching app gateways' errors. */
export async function appsOf(db: Db, bots: string[]): Promise<string[]> {
  if (!bots.length) return [];
  const { rows } = await db.query("select distinct app from discord_bots where bot = any($1) and app is not null", [bots]);
  return rows.map(row => row.app as string);
}

/** Which of the errors tool's sources a check's findings are about (src/ops/watcher.ts CHECK_CLASS). */
export const ERROR_SOURCES: Readonly<Record<string, readonly string[]>> = {
  bot_failures: ["handler"], app_loop: ["handler"], bots_failing_wide: ["handler"],
  builder_tool: ["builder_tool"], builder_mistakes: ["builder_tool"], builder_turns: ["builder_turn"], builder_refusals: ["builder_turn"],
  http_5xx: ["http_5xx"], gateway: ["gateway"], gateway_missing: ["gateway"],
  app_gateway: ["app_gateway"], app_status: ["app_gateway"],
  inbox_dropped: ["inbox_dropped"], inbox_backlog: ["inbox_dropped"], inbox_retries: ["inbox_dropped"],
};
