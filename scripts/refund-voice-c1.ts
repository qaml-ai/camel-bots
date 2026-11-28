#!/usr/bin/env node --experimental-strip-types --disable-warning=ExperimentalWarning
// Refund the voice double charge of the Workers deploy (2026-11-26 02:47 UTC to the fix in src/app/voice-v2/spend.ts).
//
// Until the fix, cloudflare-worker/src/worker-voice.ts charged every `usage.recorded` turn of a call (ledger key
// `voice:<session>:<event id>`) AND the call's whole total at `voice.session.ended` (key `voice_end:<session>`), where the
// total already held the turns. So for every call with an end entry, its turn entries are the over-charge: their `raw`
// is the cost counted twice, their `allowance` the part the owner's free daily pool covered, and `-amount` the part
// taken from paid credits (with the ledger's markup, as it was taken).
//
// What this puts back: the paid part, as a `grant` of exactly the micro-dollars taken, once per owner by the key
// `voice-c1-refund:<owner>` (EndUserCredits.grant: a second run replays the first entry and moves nothing). The
// allowance part has nothing to restore: the free pool resets every UTC day and no ledger kind gives a past day back;
// the dry run lists it so the whole over-charge is accounted for.
//
//   DATABASE_URL=... node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/refund-voice-c1.ts --dry-run
//   DATABASE_URL=... node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/refund-voice-c1.ts --apply
//
// --dry-run reads only (one read-only transaction) and prints each owner's amounts and the totals. --apply grants and
// prints what each grant did (posted or replayed). Neither prints the connection string.
import { createPool } from "../src/db.ts";
import { EndUserCredits } from "../src/app/credits.ts";

const CUTOVER = "2026-11-26 02:47+00";
const KEY = (owner: string) => `voice-c1-refund:${owner}`;
/** The person's credit history shows this line. */
const REFERENCE = "Refund: a voice billing error (Nov 26-28) charged your bot's calls twice";

const mode = process.argv.includes("--apply") ? "apply" : process.argv.includes("--dry-run") ? "dry-run" : null;
if (!mode) {
  console.error("usage: scripts/refund-voice-c1.ts --dry-run | --apply   (DATABASE_URL set)");
  process.exit(2);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}

interface Row {
  end_user: string;
  sessions: number;
  turn_debits: number;
  raw: string;
  paid: string;
  allowance: string;
  first_at: Date;
  last_at: Date;
  refunded: string | null;
}

/** Per owner: the turn entries of sessions that also have an end entry, since the cutover; and any refund already posted. */
const QUERY = `
  with ends as (
    select substring(idempotency_key from '^voice_end:(vc_.+)$') as session, end_user, created_at
    from end_user_ledger
    where kind = 'usage' and idempotency_key like 'voice_end:vc_%'
      and created_at >= (extract(epoch from timestamptz '${CUTOVER}') * 1000)::bigint
  ),
  turns as (
    -- The Worker's turn keys end in an event id; the Node process's and the fix's end keys (voice:<session>:<micro-dollars>) do not.
    select substring(idempotency_key from '^voice:(vc_[^:]+):') as session, end_user,
      count(*) as n, sum(raw) as raw, sum(-amount) as paid, sum(allowance) as allowance
    from end_user_ledger
    where kind = 'usage' and idempotency_key like 'voice:vc_%' and idempotency_key !~ '^voice:vc_[^:]+:[0-9]+$'
      and created_at >= (extract(epoch from timestamptz '${CUTOVER}') * 1000)::bigint
    group by 1, 2
  )
  select e.end_user, count(*)::int as sessions, sum(t.n)::int as turn_debits,
    sum(t.raw)::text as raw, sum(t.paid)::text as paid, sum(t.allowance)::text as allowance,
    to_timestamp(min(e.created_at) / 1000) as first_at, to_timestamp(max(e.created_at) / 1000) as last_at,
    (select amount::text from end_user_ledger r where r.end_user = e.end_user and r.idempotency_key = 'entry:' || $1 || e.end_user limit 1) as refunded
  from ends e join turns t using (session, end_user)
  group by e.end_user
  order by sum(t.paid) desc, e.end_user`;

const usd = (micro: string | number | bigint) => (Number(micro) / 1e6).toFixed(4);

const db = createPool(url, { max: 2 });
try {
  const rows = await (async () => {
    const client = await db.connect();
    try {
      await client.query("begin transaction read only");
      await client.query("set local statement_timeout = '30s'");
      const { rows } = await client.query<Row>(QUERY, ["voice-c1-refund:"]);
      await client.query("commit");
      return rows;
    } finally { client.release(); }
  })();
  const totals = { owners: rows.length, sessions: 0, turns: 0, raw: 0n, paid: 0n, allowance: 0n, toGrant: 0n, grantees: 0, alreadyRefunded: 0 };
  console.log(["owner", "sessions", "turn_debits", "over_usd", "paid_usd", "allowance_usd", "first_at", "last_at", "refund"].join("\t"));
  for (const row of rows) {
    const paid = BigInt(row.paid);
    totals.sessions += row.sessions;
    totals.turns += row.turn_debits;
    totals.raw += BigInt(row.raw);
    totals.paid += paid;
    totals.allowance += BigInt(row.allowance);
    const refund = row.refunded !== null ? `already refunded ${usd(row.refunded)}` : paid > 0n ? `grant ${usd(paid)}` : "nothing paid to restore";
    if (row.refunded !== null) totals.alreadyRefunded++;
    else if (paid > 0n) { totals.toGrant += paid; totals.grantees++; }
    console.log([row.end_user, row.sessions, row.turn_debits, usd(row.raw), usd(paid), usd(row.allowance), row.first_at.toISOString(), row.last_at.toISOString(), refund].join("\t"));
  }
  console.log("");
  console.log(`owners ${totals.owners}, sessions double-charged ${totals.sessions}, turn debits ${totals.turns}`);
  console.log(`over-debited ${usd(totals.raw)} USD: ${usd(totals.paid)} taken from paid credits (with markup, as taken), ${usd(totals.allowance)} from the free daily allowance (resets daily; not restorable)`);
  console.log(`${mode === "apply" ? "granting" : "would grant"} ${usd(totals.toGrant)} USD to ${totals.grantees} owners (${totals.alreadyRefunded} already refunded) with keys ${KEY("<owner>")}`);

  if (mode === "apply") {
    const credits = new EndUserCredits({ db, camelRun: { url: "https://run.camelai.com/v2", apiKey: "" }, builderDailyUsd: 0, botDailyUsd: 0, triageDailyUsd: 0 });
    let posted = 0, replayed = 0, failed = 0;
    for (const row of rows) {
      const paid = BigInt(row.paid);
      if (row.refunded !== null || paid <= 0n) continue;
      try {
        const result = await credits.grant(row.end_user, {
          amount: Number(paid),
          key: KEY(row.end_user),
          reference: REFERENCE,
          metadata: { reason: "voice_c1_double_charge", sessions: row.sessions, turnDebits: row.turn_debits, rawMicro: row.raw, allowanceMicro: row.allowance, since: CUTOVER },
        });
        if (result.replayed) replayed++; else posted++;
        console.log(JSON.stringify({ type: "voice_c1_refund", owner: row.end_user, usd: usd(paid), replayed: result.replayed }));
      } catch (error) {
        failed++;
        console.error(JSON.stringify({ type: "voice_c1_refund_failed", owner: row.end_user, usd: usd(paid), error: (error as Error).message }));
      }
    }
    console.log(`granted: ${posted} posted, ${replayed} replayed (already there), ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
} finally {
  await db.end();
}
