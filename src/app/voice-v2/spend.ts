import type { Db } from "../../db.ts";
import { transaction } from "../../db.ts";
import { limitHit } from "../../ops/limit-hits.ts";
import type { CamelRun } from "../camelrun.ts";
import { botCredit, creditError, noteCreditRefusal, type EndUserCredits } from "../credits.ts";

/**
 * Voice call billing, shared by both deploys: the Node process (`VoiceService`) and the Cloudflare Worker
 * (`cloudflare-worker/src/worker-voice.ts`). camelRun reports a call's cost twice: once per turn (`usage.recorded`) and
 * once as the call's total (`voice.session.ended`, or what `endVoiceCall` answers). `voice_session_spend` keeps what a
 * call has been charged so far (`counted_usd`) and its settled total (`total_usd`), so the owner pays the total once:
 * the end debits only `total - counted`.
 */
export type VoiceSpendDeps = { db: Db; credits?: EndUserCredits; camelRun: Pick<CamelRun, "endVoiceCall"> };

export type VoiceSettlement = {
  bot: string; guild?: string | null; session: string; provider: "openai" | "elevenlabs";
  reason: string; costUsd: number; startedAt?: number | null; endedAt?: number | null;
  turns?: number | null; audioSeconds?: number | null;
};

/**
 * Resolve the terminal voice-session end reason without letting a generic `"error"` (such as the WebRTC
 * `oai-events` channel closing ~100ms before camelRun's `budget`/`max_duration` webhook arrives) clobber
 * a concrete non-error terminal reason (`budget`, `max_duration`, `requested`, `idle`, `empty`, `kicked`).
 */
export function resolveVoiceEndReason(localReason: string, remoteReason?: string | null): string {
  const remote = typeof remoteReason === "string" && remoteReason.trim() ? remoteReason.trim() : undefined;
  if (remote && remote !== "error") return remote;
  if (localReason !== "error") return localReason;
  return remote ?? localReason;
}

const debitFailed = (bot: string, session: string, error: unknown) =>
  console.error(JSON.stringify({ type: "local_credit_debit_failed", bot, call: "voice_realtime", session, error: (error as Error).message }));

/**
 * One turn's cost (`usage.recorded`), while the call is live: counted in `voice_session_spend`, added to `bot_ai_spend`
 * and debited from the owner's credit. Skipped once the call is settled (the total already holds it). When the owner
 * has nothing left, the call ends with `budget`.
 */
export async function recordVoiceTurnSpend(deps: VoiceSpendDeps, bot: string, session: string, turnUsd: number, eventId: string): Promise<void> {
  if (!(turnUsd > 0) || !Number.isFinite(turnUsd)) return;
  const applied = await transaction(deps.db, async sql => {
    await sql.query(
      "insert into voice_session_spend (session, bot, counted_usd) values ($1, $2, 0) on conflict (session) do nothing",
      [session, bot],
    );
    const { rows: [row] } = await sql.query<{ counted_usd: string; total_usd: string | null }>(
      "select counted_usd, total_usd from voice_session_spend where session = $1 for update",
      [session],
    );
    if (!row || row.total_usd !== null) return false;
    await sql.query(
      "update voice_session_spend set counted_usd = counted_usd + $2::numeric, updated_at = now() where session = $1",
      [session, turnUsd],
    );
    await sql.query(
      `insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2::numeric)
       on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`,
      [bot, turnUsd],
    );
    return true;
  });
  if (!applied || !deps.credits) return;
  const credit = await botCredit(deps.db, bot);
  await deps.credits.debit(credit.subject, credit.bucket, turnUsd, `voice_turn:${eventId}`, { call: "voice_realtime", session, bot })
    .catch(error => debitFailed(bot, session, error));
  const refused = await deps.credits.refusal(credit.subject, credit.bucket).catch(() => undefined);
  if (refused) {
    await noteCreditRefusal(deps.db, bot, Date.now(), creditError(refused)).catch(() => {});
    limitHit("ai_budget", bot, null);
    await deps.camelRun.endVoiceCall(session, "budget").catch(() => {});
  }
}

/**
 * Settle a call's total cost, idempotently: safe to run for both the `voice.session.ended` webhook and `endVoiceCall`'s
 * answer, in either order, and after `voice_calls` is gone. Debits only what the turns didn't (`total - counted`),
 * records `voice_sessions_ended` for /ops/voice, and notes a call stopped by its budget.
 */
export async function settleVoiceSession(deps: VoiceSpendDeps, input: VoiceSettlement): Promise<void> {
  const costUsd = Number.isFinite(input.costUsd) && input.costUsd > 0 ? input.costUsd : 0;
  const delta = costUsd > 0 ? await transaction(deps.db, async sql => {
    await sql.query(
      "insert into voice_session_spend (session, bot, counted_usd) values ($1, $2, 0) on conflict (session) do nothing",
      [input.session, input.bot],
    );
    const { rows: [row] } = await sql.query<{ counted_usd: string; total_usd: string | null }>(
      "select counted_usd, total_usd from voice_session_spend where session = $1 for update",
      [input.session],
    );
    const prevCounted = Number(row?.counted_usd ?? 0);
    const prevTotal = Number(row?.total_usd ?? 0);
    const nextTotal = Math.max(prevTotal, costUsd);
    const rest = Math.max(0, Math.round((nextTotal - prevCounted) * 1_000_000) / 1_000_000);
    const nextCounted = prevCounted + rest;
    await sql.query(
      "update voice_session_spend set counted_usd = $2::numeric, total_usd = $3::numeric, updated_at = now() where session = $1",
      [input.session, nextCounted, nextTotal],
    );
    if (rest > 0) {
      await sql.query(
        `insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2::numeric)
         on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`,
        [input.bot, rest],
      );
    }
    return { rest, nextTotal };
  }) : { rest: 0, nextTotal: 0 };

  if (delta.rest > 0 && deps.credits) {
    const credit = await botCredit(deps.db, input.bot);
    const key = `voice:${input.session}:${Math.round(delta.nextTotal * 1_000_000)}`;
    await deps.credits.debit(credit.subject, credit.bucket, delta.rest, key, { call: "voice_realtime", session: input.session, bot: input.bot })
      .catch(error => debitFailed(input.bot, input.session, error));
  }

  if (input.guild) {
    await deps.db.query(
      `insert into voice_sessions_ended (session, bot, guild, reason, started_at, ended_at, utterances, speech_seconds, cost_usd)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric)
       on conflict (session) do update set
         reason = case
           when voice_sessions_ended.reason <> 'error' and excluded.reason = 'error' then voice_sessions_ended.reason
           else excluded.reason
         end,
         started_at = coalesce(voice_sessions_ended.started_at, excluded.started_at),
         ended_at = greatest(voice_sessions_ended.ended_at, excluded.ended_at),
         utterances = greatest(voice_sessions_ended.utterances, excluded.utterances),
         speech_seconds = greatest(voice_sessions_ended.speech_seconds, excluded.speech_seconds),
         cost_usd = greatest(voice_sessions_ended.cost_usd, excluded.cost_usd)`,
      [
        input.session,
        input.bot,
        input.guild,
        input.reason,
        input.startedAt ? new Date(input.startedAt) : null,
        new Date(input.endedAt ?? Date.now()),
        Math.max(0, Math.round(Number(input.turns ?? 0))),
        Math.max(0, Number(input.audioSeconds ?? 0)),
        costUsd,
      ],
    ).catch(error => {
      console.error(JSON.stringify({ type: "voice_sessions_ended_write_failed", bot: input.bot, session: input.session, error: (error as Error).message }));
    });
  }

  if (input.reason === "budget") {
    const credit = await botCredit(deps.db, input.bot).catch(() => null);
    if (credit) {
      await noteCreditRefusal(deps.db, input.bot, Date.now(), creditError({ reason: "balance", endUser: credit.subject, bucket: credit.bucket, message: "Voice call reached its spend limit" })).catch(() => {});
    }
    limitHit("ai_budget", input.bot, null);
  }
}
