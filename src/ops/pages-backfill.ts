import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Bots } from "../api/bots.ts";
import { transaction, type Db } from "../db.ts";
import { clip } from "./events.ts";

/** ANNOUNCEMENT_SQL waits for this key's done marker before offering the dashboards window. */
export const PAGES_BACKFILL_KEY = "bot_pages_backfill";
/** How many rounds a bot whose saved code can't be read is tried. */
export const BACKFILL_ROUNDS = 3;

interface Progress {
  claim?: string;
  node?: string | null;
  cursor?: string;
  passed?: boolean;
  retry: string[];
  /** Rounds that ended with bots still to retry. */
  rounds?: number;
  /** Bots still unreadable after BACKFILL_ROUNDS rounds: left without page_made_at. */
  gaveUp?: string[];
  read: number;
  pages: number;
  done?: string;
}

/**
 * Once ever, on the watcher's lease holder: saved pages from before this deploy have no page_made_at. Read their
 * saved file lists from camelRun, one bot a second. Keep progress across drains and retry failures next round;
 * never give up and open the announcement while someone's old page is unknown.
 */
export async function backfillPages(db: Db, bots: Pick<Bots, "files">, options: { signal?: AbortSignal; node?: string | null; delayMs?: number } = {}): Promise<{ state: "done" | "busy" | "pending" | "stopped" }> {
  const claimed = await transaction<{ state: "done" | "busy" } | { token: string; progress: Progress }>(db, async sql => {
    await sql.query("insert into ops_state (key, value) values ($1, $2) on conflict do nothing",
      [PAGES_BACKFILL_KEY, JSON.stringify({ retry: [], read: 0, pages: 0 })]);
    const { rows: [row] } = await sql.query("select value, updated_at > now() - interval '1 hour' as fresh from ops_state where key = $1 for update", [PAGES_BACKFILL_KEY]);
    const progress = JSON.parse(row.value) as Progress;
    if (progress.done) return { state: "done" as const };
    if (progress.claim && row.fresh) return { state: "busy" as const };
    const token = randomUUID();
    progress.claim = token;
    progress.node = options.node ?? null;
    await sql.query("update ops_state set value = $2, updated_at = now() where key = $1", [PAGES_BACKFILL_KEY, JSON.stringify(progress)]);
    return { token, progress };
  });
  if (!("token" in claimed)) return claimed;
  const { token, progress } = claimed;
  const save = async (release = false) => {
    const { rowCount } = await db.query("update ops_state set value = $3, updated_at = now() where key = $1 and value::jsonb->>'claim' = $2",
      [PAGES_BACKFILL_KEY, token, JSON.stringify({ ...progress, ...(release ? { claim: undefined } : {}) })]);
    return !!rowCount;
  };
  try {
    const { rows } = await db.query<{ bot: string; saved_at: string }>(`
      select bot, saved_at::text from app_bots where saved_at >= '2026-11-08' and page_made_at is null
        and (case when $1 then bot = any($2::text[]) else bot > $3 end) order by bot`,
    [!!progress.passed, progress.retry, progress.cursor ?? ""]);
    // Deleted bots, or pages recorded since the failed read, need no retry.
    if (progress.passed) progress.retry = progress.retry.filter(bot => rows.some(row => row.bot === bot));
    for (const [index, row] of rows.entries()) {
      if (index && !options.signal?.aborted) await pause(options.delayMs ?? 1_000, undefined, { signal: options.signal }).catch(error => {
        if (!options.signal?.aborted) throw error;
      });
      if (options.signal?.aborted) return { state: "stopped" };
      if (!(await save())) return { state: "busy" };
      try {
        const files = await bots.files(row.bot);
        if (options.signal?.aborted) return { state: "stopped" };
        // A concurrent save changed the snapshot: read it again next round instead of dating its page incorrectly.
        progress.pages += await transaction(db, async sql => {
          const { rows: [current] } = await sql.query("select saved_at = $2::timestamptz as same, page_made_at is not null as known from app_bots where bot = $1 for update", [row.bot, row.saved_at]);
          if (!current || current.known) return 0;
          if (!current.same) throw new Error("Saved code changed during the read");
          if (!files.some(file => file.path.startsWith("ui/"))) return 0;
          const { rowCount } = await sql.query("update app_bots set page_made_at = saved_at where bot = $1", [row.bot]);
          return rowCount ?? 0;
        });
        progress.read++;
        progress.retry = progress.retry.filter(bot => bot !== row.bot);
      } catch (error) {
        if (!progress.retry.includes(row.bot)) progress.retry.push(row.bot);
        console.error(JSON.stringify({ type: "bot_pages_backfill_bot_failed", bot: row.bot, error: clip(error, 200) }));
      }
      if (!progress.passed) progress.cursor = row.bot;
      if (!(await save())) return { state: "busy" };
    }
    progress.passed = true;
    // A bot whose saved code can't be read after three rounds is left unknown, so one missing project can't hold the
    // announcement back for everyone. Its owner may see the window though a page of theirs is saved.
    if (progress.retry.length) {
      progress.rounds = (progress.rounds ?? 0) + 1;
      if (progress.rounds < BACKFILL_ROUNDS) return { state: "pending" };
      progress.gaveUp = progress.retry;
      progress.retry = [];
      console.error(JSON.stringify({ type: "bot_pages_backfill_gave_up", bots: progress.gaveUp.length }));
    }
    progress.done = new Date().toISOString();
    if (!(await save(true))) return { state: "busy" };
    console.log(JSON.stringify({ type: "bot_pages_backfill_done", read: progress.read, pages: progress.pages }));
    return { state: "done" };
  } finally {
    await save(true);
  }
}
