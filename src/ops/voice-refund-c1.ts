/**
 * The voice double charge of the Workers deploy (2026-11-26 02:47 UTC until the settlement fix, src/app/voice-v2/spend.ts),
 * reconciled per call from the owner's ledger, for scripts/refund-voice-c1.ts.
 *
 * Until the fix, cloudflare-worker/src/worker-voice.ts charged every `usage.recorded` turn of a call (ledger key
 * `voice:<session>:<event id>`) AND the call's whole total when it ended (key `voice_end:<session>`), where the total
 * already held the turns. A call live when the fix deployed had its turns charged under those keys with nothing on
 * voice_session_spend, so the fixed end charged the full total once more (key `voice:<session>:<micro-dollars>`). Both
 * copies of a call's cost equal the cost; one of them is the over-charge. Of each copy, `raw` is the cost, `allowance`
 * the part the owner's free daily pool covered, and `-amount` the part taken from paid credits (with the ledger's
 * markup, as taken). Which copy drew paid credits depends on how much free pool was left when it landed, so the refund
 * is the paid part of whichever copy took MORE: never below what was really over-taken, and in the owner's favour when
 * the two differ. The free pool resets every UTC day and no ledger kind gives a past day back, so the allowance part is
 * reported, not restored.
 */
import type { Db } from "../db.ts";

export const VOICE_C1_CUTOVER = "2026-11-26 02:47+00";
export const VOICE_C1_REFUND_KEY = (owner: string) => `voice-c1-refund:${owner}`;

export interface VoiceDoubleChargedSession {
  owner: string;
  session: string;
  /** Micro-dollars. */
  costTurns: number;
  costEnd: number;
  paidTurns: number;
  paidEnd: number;
  allowanceTurns: number;
  allowanceEnd: number;
  turnDebits: number;
  endedAt: Date;
  /** The paid part to give back for this call: max(paidTurns, paidEnd). */
  refund: number;
}

export interface VoiceDoubleChargedOwner {
  owner: string;
  sessions: VoiceDoubleChargedSession[];
  /** Micro-dollars: the over-charge (one copy of each call's cost, the turns' copy), its paid parts and the refund. */
  over: number;
  paidTurns: number;
  paidEnd: number;
  allowance: number;
  refund: number;
  firstAt: Date;
  lastAt: Date;
  /** The refund entry already posted under VOICE_C1_REFUND_KEY, in micro-dollars, or null. */
  refunded: number | null;
}

const QUERY = `
  with ends as (
    -- The Worker's end (voice_end:<session>), or the fix's end for a call that spanned the deploy (voice:<session>:<micro-dollars>).
    select coalesce(substring(idempotency_key from '^voice_end:(vc_.+)$'), substring(idempotency_key from '^voice:(vc_[^:]+):[0-9]+$')) as session,
      end_user, raw, -amount as paid, allowance, created_at
    from end_user_ledger
    where kind = 'usage' and (idempotency_key like 'voice_end:vc_%' or idempotency_key ~ '^voice:vc_[^:]+:[0-9]+$')
      and created_at >= (extract(epoch from $1::timestamptz) * 1000)::bigint
  ),
  turns as (
    -- The Worker's turns: their keys end in camelRun's event id, never digits alone.
    select substring(idempotency_key from '^voice:(vc_[^:]+):') as session, end_user,
      count(*)::int as n, sum(raw) as raw, sum(-amount) as paid, sum(allowance) as allowance
    from end_user_ledger
    where kind = 'usage' and idempotency_key like 'voice:vc_%' and idempotency_key !~ '^voice:vc_[^:]+:[0-9]+$'
      and created_at >= (extract(epoch from $1::timestamptz) * 1000)::bigint
    group by 1, 2
  )
  select e.end_user as owner, e.session, t.n as turn_debits,
    t.raw::text as cost_turns, e.raw::text as cost_end, t.paid::text as paid_turns, e.paid::text as paid_end,
    t.allowance::text as allowance_turns, e.allowance::text as allowance_end, to_timestamp(e.created_at / 1000) as ended_at,
    (select r.amount::text from end_user_ledger r where r.end_user = e.end_user and r.idempotency_key = 'entry:' || $2 || e.end_user limit 1) as refunded
  from ends e join turns t using (session, end_user)
  order by e.end_user, e.created_at`;

interface Row {
  owner: string; session: string; turn_debits: number; cost_turns: string; cost_end: string; paid_turns: string; paid_end: string;
  allowance_turns: string; allowance_end: string; ended_at: Date; refunded: string | null;
}

/** Every double-charged call since `since`, by owner, read in one read-only transaction. */
export async function voiceDoubleCharges(db: Db, since = VOICE_C1_CUTOVER): Promise<VoiceDoubleChargedOwner[]> {
  const client = await db.connect();
  let rows: Row[];
  try {
    await client.query("begin transaction read only");
    await client.query("set local statement_timeout = '30s'");
    rows = (await client.query<Row>(QUERY, [since, VOICE_C1_REFUND_KEY("")])).rows;
    await client.query("commit");
  } finally {
    client.release();
  }
  const owners = new Map<string, VoiceDoubleChargedOwner>();
  for (const row of rows) {
    const session: VoiceDoubleChargedSession = {
      owner: row.owner, session: row.session, turnDebits: row.turn_debits, endedAt: row.ended_at,
      costTurns: Number(row.cost_turns), costEnd: Number(row.cost_end),
      paidTurns: Number(row.paid_turns), paidEnd: Number(row.paid_end),
      allowanceTurns: Number(row.allowance_turns), allowanceEnd: Number(row.allowance_end),
      refund: Math.max(Number(row.paid_turns), Number(row.paid_end)),
    };
    const owner = owners.get(row.owner) ?? {
      owner: row.owner, sessions: [], over: 0, paidTurns: 0, paidEnd: 0, allowance: 0, refund: 0,
      firstAt: row.ended_at, lastAt: row.ended_at, refunded: row.refunded === null ? null : Number(row.refunded),
    };
    owner.sessions.push(session);
    owner.over += session.costTurns;
    owner.paidTurns += session.paidTurns;
    owner.paidEnd += session.paidEnd;
    owner.allowance += session.allowanceTurns;
    owner.refund += session.refund;
    if (row.ended_at < owner.firstAt) owner.firstAt = row.ended_at;
    if (row.ended_at > owner.lastAt) owner.lastAt = row.ended_at;
    owners.set(row.owner, owner);
  }
  return [...owners.values()].sort((a, b) => b.refund - a.refund || a.owner.localeCompare(b.owner));
}
