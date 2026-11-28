/**
 * What a voice call costs, put on the books once, and its record for ops. camelRun reports a call's cost in parts as it
 * runs (`usage.recorded`) and in full when it ends (`voice.session.ended`); both deploys receive both: the Node process
 * (src/app/voice-v2/service.ts) and the Workers deploy (cloudflare-worker/src/worker-voice.ts). This is the one place
 * either turns them into money and rows, so the two cannot drift:
 *   - voice_session_spend (migrations/134): what the call has put on its bot's day so far (counted_usd) and its total,
 *     set once at the end. The end debits only the rest (total less counted), so turns and the total never both charge.
 *   - bot_ai_spend: the bot's day, for the dashboard.
 *   - the owner's credit ledger (EndUserCredits.debit), by an idempotency key: `voice_turn:<event id>` for a turn and
 *     `voice:<session>:<total in micro-dollars>` for the end, so a webhook delivered twice charges once.
 *   - voice_sessions_ended (migrations/095): one row per call for `/ops/voice` and the watcher's voice_errors; a
 *     second end for the same call keeps the concrete reason over `error` and the larger totals.
 * Nothing here throws: a failure to charge or to record is logged (`local_credit_debit_failed`,
 * `voice_sessions_ended_write_failed`) and written to ops_events as `voice_settlement_failed`, so it shows in
 * `/ops/voice` instead of vanishing, and the call's teardown goes on.
 */
import { transaction, type Db } from "../../db.ts";
import { botCredit, creditError, noteCreditRefusal, type EndUserCredits } from "../credits.ts";
import { limitHit } from "../../ops/limit-hits.ts";
import { opsEvent } from "../../ops/events.ts";

export type VoiceCredits = Pick<EndUserCredits, "debit" | "refusal">;

export interface VoiceSpendDeps {
  db: Db;
  /** Absent in tests and deploys without credits: the books are kept, nothing is charged. */
  credits?: VoiceCredits;
  /** The node or Worker writing, for ops_events. */
  node?: string | null;
}

export interface VoiceSessionEnd {
  bot: string;
  /** Null when neither the call's row nor the webhook names it: no voice_sessions_ended row then (it needs one). */
  guild?: string | null;
  session: string;
  provider: "openai" | "elevenlabs";
  reason: string;
  costUsd: number;
  startedAt?: number | null;
  endedAt?: number | null;
  turns?: number | null;
  audioSeconds?: number | null;
}

export interface VoiceTurnSpendResult {
  /** False when this event was counted before, the call's total was already settled (its turns add nothing after), or the amount was not positive. */
  applied: boolean;
  /** The owner has no credit left: the caller ends the call (`budget`). */
  refused: boolean;
}

export interface VoiceSessionSettlement {
  /** What the end charged: the total less what the turns already had. 0 when nothing was left or no cost was reported. */
  debitedUsd: number;
  /** The ledger refused or failed the charge; logged and in ops_events. */
  debitFailed: boolean;
  /** The voice_sessions_ended row was written (or updated). False with no guild, or when the write failed. */
  recorded: boolean;
}

const MICROS = 1_000_000;
const round6 = (usd: number) => Math.round(usd * MICROS) / MICROS;

/**
 * A charge or record that failed: a log line and an ops_events row (`voice_settlement_failed`), never a throw. A
 * charge carries its amount and ledger key: the books (voice_session_spend) already count it, so a redelivery will not
 * charge it again, and an operator puts it right from here.
 */
async function settlementFailed(deps: VoiceSpendDeps, step: "debit" | "record", bot: string, session: string, error: unknown, charge?: { usd: number; key: string }): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ type: step === "debit" ? "local_credit_debit_failed" : "voice_sessions_ended_write_failed", bot, call: "voice_realtime", session, ...charge, error: message }));
  await opsEvent(deps.db, "voice_settlement_failed", bot, { step, session, ...charge, error: message.slice(0, 500) }, deps.node ?? null);
}

/**
 * A turn's cost (`usage.recorded`), put on the bot's day and charged at once, while the call is live. Nothing once the
 * call's total is settled: the total had every turn.
 */
export async function recordVoiceTurnSpend(deps: VoiceSpendDeps, bot: string, session: string, turnUsd: number, eventId: string): Promise<VoiceTurnSpendResult> {
  if (!(turnUsd > 0) || !Number.isFinite(turnUsd)) return { applied: false, refused: false };
  const applied = await transaction(deps.db, async sql => {
    // Once per event: a turn delivered again (camelRun retrying a webhook) must not count again, or the end would
    // charge that much less than the call cost (the ledger below takes it once by its key either way).
    const { rowCount } = await sql.query(
      "insert into voice_turn_events (event_id, session, bot) values ($1, $2, $3) on conflict (event_id) do nothing",
      [eventId, session, bot],
    );
    if (!rowCount) return false;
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
  if (!applied || !deps.credits) return { applied, refused: false };
  const credit = await botCredit(deps.db, bot);
  const key = `voice_turn:${eventId}`;
  await deps.credits.debit(credit.subject, credit.bucket, turnUsd, key, { call: "voice_realtime", session })
    .catch(error => settlementFailed(deps, "debit", bot, session, error, { usd: turnUsd, key }));
  const refused = await deps.credits.refusal(credit.subject, credit.bucket).catch(() => undefined);
  if (refused) {
    await noteCreditRefusal(deps.db, bot, Date.now(), creditError(refused)).catch(() => {});
    limitHit("ai_budget", bot, null);
  }
  return { applied, refused: !!refused };
}

/**
 * A call's end (`voice.session.ended`, or the Node's own `endVoiceCall` answer): its total on the books once, and its
 * voice_sessions_ended row. Safe after the voice_calls row is gone and when delivered again: only the unsettled rest
 * (total less counted) is charged, under a key the total fixes, and the row is merged, not duplicated.
 */
export async function settleVoiceSession(deps: VoiceSpendDeps, input: VoiceSessionEnd): Promise<VoiceSessionSettlement> {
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
    const rest = Math.max(0, round6(nextTotal - prevCounted));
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

  let debitFailed = false;
  if (delta.rest > 0 && deps.credits) {
    const credit = await botCredit(deps.db, input.bot);
    const key = `voice:${input.session}:${Math.round(delta.nextTotal * MICROS)}`;
    await deps.credits.debit(credit.subject, credit.bucket, delta.rest, key, { call: "voice_realtime", session: input.session }).catch(async error => {
      debitFailed = true;
      await settlementFailed(deps, "debit", input.bot, input.session, error, { usd: delta.rest, key });
    });
  }

  let recorded = false;
  if (input.guild) {
    recorded = await deps.db.query(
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
    ).then(() => true, async error => {
      await settlementFailed(deps, "record", input.bot, input.session, error);
      return false;
    });
  }

  if (input.reason === "budget") {
    const credit = await botCredit(deps.db, input.bot).catch(() => null);
    if (credit) {
      await noteCreditRefusal(deps.db, input.bot, Date.now(), creditError({ reason: "balance", endUser: credit.subject, bucket: credit.bucket, message: "Voice call reached its spend limit" })).catch(() => {});
    }
    limitHit("ai_budget", input.bot, null);
  }

  return { debitedUsd: delta.rest, debitFailed, recorded };
}
