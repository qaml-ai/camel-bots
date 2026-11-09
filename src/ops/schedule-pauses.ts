import type pg from "pg";
import { transaction, type Db } from "../db.ts";
import { failureSignature } from "./failure-signature.ts";
import { scrub } from "./events.ts";
import { classifyFailure } from "./heal.ts";
import { THRESHOLDS } from "./watcher.ts";

/** Automatic pauses: one repeating schedule, on the current release, since its last resume. */
export const SCHEDULE_PAUSE_LIMITS = Object.freeze({ windowHours: 24, failures: 50 });

/** Clear one pause, or all of a bot's on release / the owner's Resume. Kept times exclude old failures. */
export async function resumeSchedules(sql: pg.Pool | pg.PoolClient, bot: string, name: string | null, source: "owner" | "release" | "cancel" | "alarm", guild?: string | null) {
  const { rows } = await sql.query(`update bot_schedule_pauses set resumed_at = now()
    where bot = $1 and ($2::text is null or name = $2) and resumed_at is null and ($3::boolean or guild is not distinct from $4) returning name, guild`, [bot, name, guild === undefined, guild ?? null]);
  for (const row of rows) {
    const detail = { name: row.name, ...(row.guild ? { guild: row.guild } : {}), source };
    await sql.query("insert into ops_events (kind, subject, detail) values ('schedule_resumed', $1, $2)", [bot, detail]);
    console.log(JSON.stringify({ type: "schedule_resumed", bot, ...detail }));
  }
}

/** Pause persistent failures even when sending is off or the owner opted out. Never pauses the whole bot. */
export async function pauseFailingSchedules(db: Db): Promise<number> {
  const { rows: candidates } = await db.query(`
    select s.bot, s.name, s.guild from (
      select distinct bot, name, guild from bot_events
      where at > now() - make_interval(hours => $1) and kind = 'schedule' and not ok
    ) e join bot_schedules s on s.bot = e.bot and s.name = e.name and s.guild is not distinct from e.guild join bot_releases r on r.bot = s.bot join app_bots b on b.bot = s.bot
    left join bot_schedule_pauses p on p.bot = s.bot and p.name = s.name and p.guild_key = s.guild_key
    where s.source <> 'alarm' and not b.paused and (p.bot is null or p.resumed_at is not null)`, [SCHEDULE_PAUSE_LIMITS.windowHours]);
  if (!candidates.length) return 0;
  // Include other event kinds and releases: a shared failure is evidence against blaming this schedule's code.
  const { rows: failures } = await db.query(`select distinct bot, error from bot_events
    where at > now() - make_interval(hours => $1) and not ok`, [SCHEDULE_PAUSE_LIMITS.windowHours]);
  const affected = new Map<string, Set<string>>();
  for (const failure of failures) {
    const signature = failureSignature(failure.error);
    if (!signature) continue;
    const bots = affected.get(signature) ?? new Set<string>();
    bots.add(failure.bot);
    affected.set(signature, bots);
  }
  let paused = 0;
  for (const candidate of candidates) {
    paused += await transaction(db, async sql => {
      // Releases lock r too; serialize with a release or another round before looking at its failures.
      await sql.query("select bot from bot_releases where bot = $1 for update", [candidate.bot]);
      const { rows: [schedule] } = await sql.query(`select r.version, r.released_at, p.resumed_at, p.bot as pause_bot
        from bot_schedules s join bot_releases r using (bot)
        left join bot_schedule_pauses p on p.bot = s.bot and p.name = s.name and p.guild_key = s.guild_key
        where s.bot = $1 and s.name = $2 and s.source <> 'alarm' and s.guild is not distinct from $3 for update of s`, [candidate.bot, candidate.name, candidate.guild]);
      if (!schedule || (schedule.pause_bot && !schedule.resumed_at)) return 0;
      const { rows: runs } = await sql.query(`select e.ok, e.reason, e.error, count(*)::int as n from bot_events e
        where e.bot = $1 and e.name = $2 and e.kind = 'schedule' and e.guild is not distinct from $7 and e.version = $3
          and e.at > greatest(now() - make_interval(hours => $4), $5::timestamptz, $6::timestamptz)
        group by e.ok, e.reason, e.error`, [candidate.bot, candidate.name, schedule.version, SCHEDULE_PAUSE_LIMITS.windowHours,
          schedule.released_at, schedule.resumed_at ?? schedule.released_at, candidate.guild]);
      if (runs.some(run => run.ok)) return 0;
      const signatures = new Map<string, number>();
      for (const run of runs) {
        if (!run.error || classifyFailure(run.reason, run.error).class === "not_fixable") continue;
        const signature = failureSignature(run.error);
        const bots = affected.get(signature);
        if (bots && bots.size - (bots.has(candidate.bot) ? 1 : 0) >= THRESHOLDS.platformWide.bots) continue;
        signatures.set(signature, (signatures.get(signature) ?? 0) + run.n);
      }
      const failed = [...signatures].sort((a, b) => b[1] - a[1])[0];
      if (!failed || failed[1] < SCHEDULE_PAUSE_LIMITS.failures) return 0;
      const [signature, failures] = failed;
      const reason = scrub(signature, 300);
      await sql.query(`insert into bot_schedule_pauses (bot, name, reason, signature, failures, guild) values ($1, $2, $3, $4, $5, $6)
        on conflict (bot, guild_key, name) do update set reason = excluded.reason, signature = excluded.signature,
          failures = excluded.failures, paused_at = now(), resumed_at = null`, [candidate.bot, candidate.name, reason, reason, failures, candidate.guild]);
      const detail = { name: candidate.name, ...(candidate.guild ? { guild: candidate.guild } : {}), signature: scrub(signature), reason, failures, windowHours: SCHEDULE_PAUSE_LIMITS.windowHours };
      await sql.query("insert into ops_events (kind, subject, detail) values ('schedule_paused', $1, $2)", [candidate.bot, detail]);
      console.log(JSON.stringify({ type: "schedule_paused", bot: candidate.bot, ...detail }));
      return 1;
    });
  }
  return paused;
}
