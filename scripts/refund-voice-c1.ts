#!/usr/bin/env node --experimental-strip-types --disable-warning=ExperimentalWarning
// Refund the voice double charge of the Workers deploy (2026-11-26 02:47 UTC to the settlement fix). What was charged
// twice and how the refund is reconciled per call: src/ops/voice-refund-c1.ts.
//
//   DATABASE_URL=... node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/refund-voice-c1.ts --dry-run
//   DATABASE_URL=... node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/refund-voice-c1.ts --apply
//
// --dry-run reads only and prints each call (both copies' paid parts and the refund), each owner and the totals.
// --apply grants each owner its refund once, by the key voice-c1-refund:<owner> (EndUserCredits.grant replays a key it
// has seen and moves nothing), and prints what each grant did. Neither prints the connection string.
import { createPool } from "../src/db.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { VOICE_C1_CUTOVER, VOICE_C1_REFUND_KEY, voiceDoubleCharges } from "../src/ops/voice-refund-c1.ts";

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
const usd = (micro: number) => (micro / 1e6).toFixed(4);

const db = createPool(url, { max: 2 });
try {
  const owners = await voiceDoubleCharges(db);
  console.log(["owner", "session", "ended_at", "turn_debits", "cost_turns", "cost_end", "paid_turns", "paid_end", "refund"].join("\t"));
  for (const owner of owners) {
    for (const s of owner.sessions) {
      console.log([owner.owner, s.session, s.endedAt.toISOString(), s.turnDebits, usd(s.costTurns), usd(s.costEnd), usd(s.paidTurns), usd(s.paidEnd), usd(s.refund)].join("\t"));
    }
  }
  console.log("");
  console.log(["owner", "sessions", "over_usd", "paid_turns_usd", "paid_end_usd", "allowance_usd", "first_at", "last_at", "refund"].join("\t"));
  const totals = { sessions: 0, over: 0, paidTurns: 0, paidEnd: 0, allowance: 0, refund: 0, grantees: 0, toGrant: 0, alreadyRefunded: 0 };
  for (const owner of owners) {
    totals.sessions += owner.sessions.length;
    totals.over += owner.over;
    totals.paidTurns += owner.paidTurns;
    totals.paidEnd += owner.paidEnd;
    totals.allowance += owner.allowance;
    totals.refund += owner.refund;
    const action = owner.refunded !== null ? `already refunded ${usd(owner.refunded)}` : owner.refund > 0 ? `grant ${usd(owner.refund)}` : "nothing paid to restore";
    if (owner.refunded !== null) totals.alreadyRefunded++;
    else if (owner.refund > 0) { totals.grantees++; totals.toGrant += owner.refund; }
    console.log([owner.owner, owner.sessions.length, usd(owner.over), usd(owner.paidTurns), usd(owner.paidEnd), usd(owner.allowance), owner.firstAt.toISOString(), owner.lastAt.toISOString(), action].join("\t"));
  }
  console.log("");
  console.log(`owners ${owners.length}, calls double-charged ${totals.sessions}`);
  console.log(`over-charged ${usd(totals.over)} USD (one copy of each call's cost); paid credits taken by the turns' copy ${usd(totals.paidTurns)}, by the end's copy ${usd(totals.paidEnd)}; free daily allowance in the turns' copy ${usd(totals.allowance)} (resets daily; not restorable)`);
  console.log(`refund = per call max(paid_turns, paid_end) = ${usd(totals.refund)} USD; ${mode === "apply" ? "granting" : "would grant"} ${usd(totals.toGrant)} to ${totals.grantees} owners (${totals.alreadyRefunded} already refunded) with keys ${VOICE_C1_REFUND_KEY("<owner>")}`);

  if (mode === "apply") {
    const credits = new EndUserCredits({ db, camelRun: { url: "https://run.camelai.com/v2", apiKey: "" }, builderDailyUsd: 0, botDailyUsd: 0, triageDailyUsd: 0 });
    let posted = 0, replayed = 0, failed = 0;
    for (const owner of owners) {
      if (owner.refunded !== null || owner.refund <= 0) continue;
      try {
        const result = await credits.grant(owner.owner, {
          amount: owner.refund,
          key: VOICE_C1_REFUND_KEY(owner.owner),
          reference: REFERENCE,
          metadata: {
            reason: "voice_c1_double_charge", since: VOICE_C1_CUTOVER, sessions: owner.sessions.map(s => s.session),
            overMicro: owner.over, paidTurnsMicro: owner.paidTurns, paidEndMicro: owner.paidEnd, allowanceMicro: owner.allowance,
          },
        });
        if (result.replayed) replayed++; else posted++;
        console.log(JSON.stringify({ type: "voice_c1_refund", owner: owner.owner, usd: usd(owner.refund), replayed: result.replayed }));
      } catch (error) {
        failed++;
        console.error(JSON.stringify({ type: "voice_c1_refund_failed", owner: owner.owner, usd: usd(owner.refund), error: (error as Error).message }));
      }
    }
    console.log(`granted: ${posted} posted, ${replayed} replayed (already there), ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
} finally {
  await db.end();
}
