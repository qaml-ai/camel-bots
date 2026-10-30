// The moderation template after the Opus ship review (docs/templates/work/findings.md, "moderation + logs: ship
// review"): one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is the
// blocker, S1-S4 the should-fixes, N the nice-to-haves); the probes P1-P5 and P9 of the review are folded in. The rig
// is the acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecisionItem } from "../src/types.ts";
import { IDS, type Run, type TemplateRig } from "./template-harness.ts";
import {
  A, ADA, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, fireTimers, jobs, message, newAccount, pastStrike, replyText, rigWith, setRow,
  setStaff, skip,
} from "./templates-moderation-rig.ts";

/** A run's platform calls, as camel-bots counts them toward its 1,000 (every ctx.sql, ctx.discord and ctx.decide call). */
const platformCalls = (run: Run) => run.calls.length + run.sql.length;
const waiting = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'")[0]!.n;
const userIds = (rig: TemplateRig, from = 0) => rig.query<{ user_id: string }>("select user_id from moderation_cases where case_id > ?", from).map(row => row.user_id);

// ── B1: a busy batch passes a run's 1,000 platform calls, then repeats ──

test("B1 (P9): 100 hacked members' scam links in a batch behind, each seen in 5 channels before: every run ends well, every case is written once, nothing is done twice", { skip, timeout: 300_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const people = Array.from({ length: 100 }, (_, i) => newAccount(400 + i, `H${i}`));
    const channels = Array.from({ length: 5 }, (_, i) => `2000000000000008${String(i).padStart(2, "0")}`);
    for (const [i, person] of people.entries()) for (const channel of channels) await message(rig, `hey ${channel.slice(-2)} ${i} whats up`, { user: person, channel });
    for (const [i, person] of people.entries()) {
      const run = await message(rig, `free nitro for everyone ${i} https://dlscord-gift.com/claim/${i}`, { user: person, channel: `2000000000000007${String(i % 20).padStart(2, "0")}`, at: Date.now() - 5_000 });
      assert.deepEqual(deletedIds(run), [], "behind, so the message waits for the batch");
    }
    assert.equal(waiting(rig), 100);
    const batches: Run[] = [];
    for (let i = 0; i < 10 && waiting(rig) > 0; i++) {
      rig.exec("delete from core_queue");
      const [run] = await fireTimers(rig, "ai:batch");
      batches.push(run!);
      assert.equal(run!.outcome.ok, true, `batch ${i + 1}: ${run!.outcome.error}`);
      assert.ok(platformCalls(run!) <= 900, `batch ${i + 1} made ${platformCalls(run!)} platform calls: the run must keep 100 of its 1,000 for core`);
    }
    assert.equal(waiting(rig), 0, "every waiting message was dealt with");
    assert.ok(batches.length >= 2, `${batches.length} batches`);
    // Every member has their case, once (past camel's 500 deletes in 10 minutes the bot holds back and asks staff, so
    // not every case is a removal), no message was deleted twice and nobody was timed out twice: a repeat is what a
    // failed batch did.
    assert.equal(cases(rig).length, 100);
    assert.equal(new Set(userIds(rig)).size, 100);
    const removed = cases(rig).filter(c => c.kind === "remove").length;
    assert.ok(removed >= 50, `${removed} removed`);
    const run = all(batches);
    const timedOut = calls(run, "timeout").map(call => call.args[1]);
    assert.equal(new Set(timedOut).size, timedOut.length, "nobody timed out twice");
    assert.equal(timedOut.length, removed);
    const deleted = deletedIds(run);
    assert.equal(new Set(deleted).size, deleted.length, "no message deleted twice");
  } finally { rig.close(); }
});

test("B1: a batch writes its rows' states and its waiting rows in one statement each, not one per row", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    const people = Array.from({ length: 60 }, (_, i) => newAccount(300 + i, `P${i}`));
    people.forEach((person, i) => pastStrike(rig, person.id, 2, 1000 + i));
    for (const [i, person] of people.entries()) await message(rig, `you are so dumb nobody likes you ${i}`, { user: person, channel: `2000000000000006${String(i % 20).padStart(2, "0")}`, at: Date.now() - 5_000 });
    rig.exec("delete from core_queue");
    const [run] = await fireTimers(rig, "ai:batch");
    assert.equal(run!.outcome.ok, true);
    const writes = run!.sql.filter(text => /update\s+moderation_messages\s+set\s+(ai|[a-z_]+\s*=\s*'wait')/i.test(text));
    assert.ok(writes.length <= 2, `${writes.length} statements wrote the rows' states`);
    assert.ok(waiting(rig) > 0);
  } finally { rig.close(); }
});

test("B1: when the run's platform calls run low, the batch starts no more hits and leaves the rest waiting with their verdicts, which the next batches act on without asking the AI again", { skip, timeout: 180_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked: DecisionItem[] = [];
    decideWith(rig, {});
    // Half are scam links from members seen in 5 channels (a sweep each: the dear hits), half rude lines the AI judges.
    const people = Array.from({ length: 100 }, (_, i) => newAccount(300 + i, `P${i}`));
    const channels = Array.from({ length: 5 }, (_, i) => `2000000000000008${String(i).padStart(2, "0")}`);
    people.forEach((person, i) => { if (i % 2) pastStrike(rig, person.id, 2, 1000 + i); });
    for (const [i, person] of people.entries()) if (!(i % 2)) for (const channel of channels) await message(rig, `hey ${channel.slice(-2)} ${i} whats up`, { user: person, channel });
    decideWith(rig, { respect: 0.97 }, { respect: 0.97 }, asked);
    for (const [i, person] of people.entries()) {
      const text = i % 2 ? `you are so dumb nobody likes you ${i}` : `free nitro for everyone ${i} https://dlscord-gift.com/claim/${i}`;
      await message(rig, text, { user: person, channel: `2000000000000006${String(i % 20).padStart(2, "0")}`, at: Date.now() - 5_000 });
    }
    assert.equal(waiting(rig), 100);
    rig.exec("delete from core_queue");
    const [first] = await fireTimers(rig, "ai:batch");
    assert.equal(first!.outcome.ok, true, first!.outcome.error);
    assert.ok(platformCalls(first!) <= 900, `${platformCalls(first!)} platform calls`);
    const acted = userIds(rig, 1099).length;
    assert.ok(acted > 0 && acted < 24, `${acted} hits acted on: fewer than the 24 a batch may take, as the run's calls ran low`);
    const kept = rig.query<{ hit: string }>("select hit from moderation_messages where ai = 'wait'");
    assert.equal(kept.length, 100 - acted, "every hit not acted on waits");
    assert.ok(kept.every(row => row.hit === "scam" || row.hit.startsWith("ai:respect:")), `each waits with its verdict: ${JSON.stringify(kept.slice(0, 4))}`);
    assert.ok(kept.some(row => row.hit.startsWith("ai:respect:")) && kept.some(row => row.hit === "scam"));
    // The next batches go on from there, asking the AI about none of them again, and end with every case written once.
    const askedBefore = asked.length;
    for (let i = 0; i < 10 && waiting(rig) > 0; i++) {
      rig.exec("delete from core_queue");
      const [run] = await fireTimers(rig, "ai:batch");
      assert.equal(run!.outcome.ok, true, run!.outcome.error);
      assert.ok(platformCalls(run!) <= 900, `${platformCalls(run!)} platform calls`);
    }
    assert.equal(waiting(rig), 0);
    assert.equal(asked.length, askedBefore, "the AI isn't asked about them again");
    assert.equal(userIds(rig, 1099).length, 100);
    assert.equal(new Set(userIds(rig, 1099)).size, 100);
  } finally { rig.close(); }
});
