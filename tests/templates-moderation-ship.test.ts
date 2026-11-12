// The moderation template after its review before it shipped: one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is the
// blocker, S1-S4 the should-fixes, N the nice-to-haves); the probes P1-P5 and P9 of the review are folded in. The rig
// is the acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecisionItem } from "../src/types.ts";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, all, BO, calls, cards, cases, CY, DAY, decideWith, deletedIds, edits, field, fireTimers, jobs, message, newAccount, notes, ok, pastStrike, pool, replyText, rigWith, setStaff, skip,
  snowflake, TIMED_OUT,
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

// ── S1, S2: unbanning takes Ban Members, and a refused unban isn't recorded as done ──

/** A member of the staff role with no Discord permissions of their own: Manage Messages in spirit, never Ban Members. */
const helperIn = (rig: TemplateRig) => {
  setStaff(rig, [IDS.roleA]);
  const helper = newAccount(400, "Helper");
  rig.roles.set(helper.id, new Set([IDS.roleA]));
  return helper;
};
const dmTexts = (run: Run) => calls(run, "dm").map(call => JSON.stringify(call.args[1]));
const jobTexts = (rig: TemplateRig, kind: string) => jobs(rig, kind).map(job => JSON.stringify(JSON.parse(job.data).message));
/** Cy's strike for a rude word (a ban at 2 strikes), the ban made, and the queue emptied: the strike's case and the ban's. */
async function bannedByStep(rig: TemplateRig) {
  decideWith(rig, {});
  pastStrike(rig, IDS.cy, 2, 500);
  await message(rig, "you absolute retard", { user: CY, channel: A });
  const strike = cases(rig, IDS.cy).find(c => c.case_id !== 500)!;
  assert.deepEqual(calls(all(await fireTimers(rig, "queue")), "ban").map(call => call.args[1]), [IDS.cy]);
  rig.exec("delete from core_queue");
  return { strike, ban: cases(rig, IDS.cy).find(c => c.kind === "ban")! };
}
const status = (rig: TemplateRig, id: number) => cases(rig, IDS.cy).find(c => c.case_id === id)!.status;

// Security round one, ruling 1: Undo and Accept of a strike whose step banned them lift that ban too, so they take
// Ban Members, asked before anything changes (they used to undo the strike, keep the ban and use up the appeal).
const NO_UNBAN = "You need Discord's Ban Members permission to unban from a card.";
const appealOf = (rig: TemplateRig, id: number) => rig.query<{ appeal: string }>("select appeal from moderation_cases where guild_id = ? and case_id = ?", IDS.guildA, id)[0]!.appeal;
const caseRows = (rig: TemplateRig) => JSON.stringify(rig.query("select * from moderation_cases order by guild_id, case_id"));

test("S1 (P1): Undo on a strike card whose step banned them, by a helper without Ban Members: refused before anything changes; by the owner, the strike and the ban go", { skip, timeout: 60_000 }, async () => {
  for (const [who, mayUnban] of [["helper", false], ["owner", true]] as const) {
    const rig = await rigWith(["moderation"], { steps: "2 = ban" });
    try {
      const helper = helperIn(rig);
      const { strike, ban } = await bannedByStep(rig);
      const before = caseRows(rig);
      const run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: who === "helper" ? helper : ADA });
      assert.equal(calls(run, "unban").length, mayUnban ? 1 : 0, who);
      if (mayUnban) {
        assert.deepEqual([status(rig, strike.case_id), status(rig, ban.case_id)], ["undone", "undone"], "the strike and its ban");
        assert.match(replyText(run), /they're unbanned/i);
      } else {
        assert.equal(replyText(run), NO_UNBAN);
        assert.equal(caseRows(rig), before, "the strike, the ban's case and the card's notes are as they were");
        assert.deepEqual([calls(run, "edit"), calls(run, "send"), jobs(rig, "dm")], [[], [], []], "no card drawn, nothing put back, nobody told");
      }
    } finally { rig.close(); }
  }
});

test("S1 (P1): Accept on that strike's appeal, by a helper without Ban Members: refused before anything changes, and the appeal still waits", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban", appeals: "on" });
  try {
    const helper = helperIn(rig);
    const { strike, ban } = await bannedByStep(rig);
    assert.match(replyText(await rig.click(`moderation:appeal:${IDS.guildA}:${strike.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "it was a joke", why: "sorry" } })), /Your appeal is with the staff/);
    const before = caseRows(rig);
    const run = await rig.click(`moderation:acc:${strike.case_id}`, { user: helper, modal: "moderation-answer", fields: { note: "" } });
    assert.equal(calls(run, "unban").length, 0);
    assert.equal(replyText(run), NO_UNBAN);
    assert.equal(caseRows(rig), before, "the strike, its ban and its appeal are as they were");
    assert.equal(JSON.parse(appealOf(rig, strike.case_id)).answer, undefined, "the appeal isn't used up");
    assert.deepEqual([calls(run, "dm"), calls(run, "edit")], [[], []]);
    assert.equal(status(rig, ban.case_id), "right");
  } finally { rig.close(); }
});

test("S1, the page: Bo (Manage Server, no Ban Members) has no Undo or Accept on a strike whose step banned them, and both are refused before anything changes; the lines say the ban is lifted only while it stands", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban", appeals: "on" });
  try {
    const { strike, ban } = await bannedByStep(rig);
    ok(await rig.click(`moderation:appeal:${IDS.guildA}:${strike.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "it was a joke", why: "sorry" } }));
    const read = async (who: "owner" | "manager", name: string, args: Record<string, unknown>) => {
      const run = await rig.pageAs(who, "data", `moderation_${name}`, args);
      ok(run);
      return run.outcome.result as Record<string, any>;
    };
    const row = async (who: "owner" | "manager", view: string) => (await read(who, "cases", { view, limit: 25 })).rows.find((found: { case_id: number }) => found.case_id === strike.case_id);
    const owner = await read("owner", "case", { case: strike.case_id });
    // While the appeal waits, the case window has Accept and no Undo beside it (look ruling 11); the row keeps Undo.
    assert.deepEqual([owner.can_undo, owner.can_accept], [false, true]);
    assert.match(owner.accept_line, /their ban is lifted/);
    assert.match((await row("owner", "open")).undo_line, /their ban is lifted/);

    const bo = await read("manager", "case", { case: strike.case_id });
    assert.deepEqual([bo.can_undo, bo.can_answer, bo.can_accept], [false, true, false], "Keep it, and no Undo or Accept");
    assert.deepEqual([(await row("manager", "open")).can_undo, (await row("manager", "appeals")).can_accept], [false, false]);
    const before = caseRows(rig);
    for (const [name, args] of [["undo", { case: strike.case_id }], ["appeal", { case: strike.case_id, answer: "accept" }]] as const) {
      const run = await rig.pageAs("manager", "method", `moderation_${name}`, args);
      assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", "You need Ban Members in this server to do that."], name);
      assert.deepEqual(["unban", "edit", "send", "dm"].flatMap(method => calls(run, method)), [], name);
    }
    assert.equal(caseRows(rig), before, "nothing changed, and the appeal still waits");

    // Unbanned another way (the ban's own appeal, say): Undo and Accept lift nothing more, and they still ask for Ban
    // Members (the final check's ruling 53: every ban's case does), so Bo still has neither.
    rig.exec("update moderation_cases set status = 'undone' where guild_id = ? and case_id = ?", IDS.guildA, ban.case_id);
    const after = await read("owner", "case", { case: strike.case_id });
    assert.doesNotMatch(`${after.undo_line} ${after.accept_line}`, /ban/);
    const free = await read("manager", "case", { case: strike.case_id });
    assert.deepEqual([free.can_undo, free.can_accept, free.missing_line], [false, false, "You need Ban Members to lift a ban."]);
    assert.equal((await row("manager", "open")).can_undo, false);
  } finally { rig.close(); }
});

test("S2 (P3): a busy unban on Undo of a step's ban: staff are told it didn't happen and what to do, the ban's case stands, and /unban works after", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban" });
  try {
    const { strike, ban } = await bannedByStep(rig);
    rig.refusals.set("unban", "Discord rate limited this request (try it again later)");
    const run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    const said = replyText(run);
    assert.match(said, /They're still banned\./);
    assert.doesNotMatch(said, /try again in a moment|they're unbanned/i, "nothing promises a retry that never comes");
    assert.match(said, /Discord asked the bot to wait\. Use \/(mod )?unban in a minute\./);
    assert.equal(status(rig, ban.case_id), "right", "History still shows the ban");
    assert.doesNotMatch(jobTexts(rig, "dm").join("\n"), /unbanned/i);
    rig.refusals.delete("unban");
    const unban = await rig.command("mod unban", { member: IDS.cy });
    assert.equal(calls(unban, "unban").length, 1);
    assert.match(replyText(unban), /Unbanned/);
  } finally { rig.close(); }
});

test("S2: Undo on a staff ban whose unban Discord refused: the case is back, and the same button works once Discord will", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"]);
  try {
    decideWith(rig, {});
    assert.match(replyText(await rig.command("mod ban", { member: IDS.cy, reason: "spam" })), /Banned/);
    const ban = cases(rig, IDS.cy).find(c => c.kind === "ban")!;
    rig.refusals.set("unban", "Discord rate limited this request (try it again later)");
    const refused = await rig.click(`moderation:sundo:${ban.case_id}`, { messageId: ban.card_id, user: ADA });
    assert.equal(replyText(refused), "Discord asked the bot to wait. Press Undo again in a minute.");
    assert.equal(status(rig, ban.case_id), "right");
    rig.refusals.delete("unban");
    const again = await rig.click(`moderation:sundo:${ban.case_id}`, { messageId: ban.card_id, user: ADA });
    assert.equal(replyText(again), "Undone. They're unbanned.");
    assert.equal(status(rig, ban.case_id), "undone");
  } finally { rig.close(); }
});

test("S2: Accept on a ban's appeal whose unban Discord refused: nothing is answered and the member isn't told, and Accept works once Discord will", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban", appeals: "on" });
  try {
    const { ban } = await bannedByStep(rig);
    assert.match(replyText(await rig.click(`moderation:appeal:${IDS.guildA}:${ban.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "it was a joke", why: "sorry" } })), /Your appeal is with the staff/);
    rig.refusals.set("unban", "Discord rate limited this request (try it again later)");
    const refused = await rig.click(`moderation:acc:${ban.case_id}`, { user: ADA, modal: "moderation-answer", fields: { note: "" } });
    assert.equal(replyText(refused), "Discord asked the bot to wait. Press Accept again in a minute.");
    assert.equal(status(rig, ban.case_id), "right");
    // A banned member sees the answer with Check my appeal: it is still waiting.
    const check = () => rig.click(`moderation:check:${IDS.guildA}:${ban.case_id}`, { user: CY }).then(replyText);
    assert.equal(await check(), "Staff haven't answered yet. Check again later.");
    rig.refusals.delete("unban");
    const accepted = await rig.click(`moderation:acc:${ban.case_id}`, { user: ADA, modal: "moderation-answer", fields: { note: "" } });
    assert.match(replyText(accepted), /^Accepted by /);
    assert.equal(calls(accepted, "unban").length, 1);
    assert.match(await check(), /accepted your appeal.*You're unbanned/s);
    assert.equal(status(rig, ban.case_id), "accepted");
  } finally { rig.close(); }
});

// ── S3: Undo of a staff warn lifts the timeout its step set ──

test("S3 (P2): a staff /mod warn that reached a timeout step, then Undo on its card: the timeout is lifted, unless staff changed it since", { skip, timeout: 60_000 }, async () => {
  for (const changed of [false, true]) {
    const rig = await rigWith(["moderation"], { steps: "1 = 1d" });
    try {
      decideWith(rig, {});
      const warned = await rig.command("mod warn", { member: IDS.cy, reason: "spam" });
      assert.deepEqual(calls(warned, "timeout").map(call => call.args.slice(1, 3)), [[IDS.cy, 86_400]]);
      const warn = cases(rig, IDS.cy).find(c => c.kind === "warn")!;
      if (changed) TIMED_OUT.set(IDS.cy, Date.now() + 5 * DAY);
      const run = await rig.click(`moderation:sundo:${warn.case_id}`, { messageId: warn.card_id, user: ADA });
      assert.deepEqual(calls(run, "timeout").map(call => call.args.slice(1, 3)), changed ? [] : [[IDS.cy, null]]);
      assert.equal(replyText(run), changed ? "Undone. The strike is gone." : "Undone. The strike is gone. Their timeout is lifted too.");
    } finally { rig.close(); }
  }
});

// ── The nice-to-haves ──

test("N: 'That's 1 strike' and 'At 1 strike', not '1 strikes'", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 1h" });
  try {
    decideWith(rig, {});
    assert.match(replyText(await rig.command("mod warn", { member: IDS.cy, reason: "spam" })), /That's 1 strike, so they're timed out for 1 hour\./);
    const run = await message(rig, "you absolute retard", { user: BO, channel: A });
    assert.match(field(cards(run)[0], "Done"), /At 1 strike, timed out for 1 hour\./);
  } finally { rig.close(); }
});

test("N: Accept on a strike's appeal sends the member one DM, and it says they're unbanned when the ban its step made was lifted", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban", appeals: "on" });
  try {
    const { strike, ban } = await bannedByStep(rig);
    await rig.click(`moderation:appeal:${IDS.guildA}:${strike.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "it was a joke", why: "sorry" } });
    const run = await rig.click(`moderation:acc:${strike.case_id}`, { user: ADA, modal: "moderation-answer", fields: { note: "" } });
    assert.equal(calls(run, "unban").length, 1);
    assert.equal(status(rig, ban.case_id), "accepted");
    assert.equal(dmTexts(run).length, 1, "one DM");
    assert.match(dmTexts(run)[0]!, /accepted your appeal\. The strike is gone\. You're unbanned\. You can join again with an invite\./);
    assert.deepEqual(jobs(rig, "dm"), [], "no apology on top of it");
  } finally { rig.close(); }
});

test("N: the apology DM after an Undo has its case, so the card says when it couldn't go", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const c = cases(rig, IDS.cy)[0]!;
    all(await fireTimers(rig, "queue"));
    await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    assert.equal(JSON.parse(jobs(rig, "dm")[0]!.data).case, c.case_id);
    rig.refusals.set("dm", "Cannot send messages to this user (50007)");
    const drained = all(await fireTimers(rig, "queue"));
    const shown = edits(drained).map(edit => field(edit, "Done")).filter(Boolean);
    assert.ok(shown.some(done => done.includes("Their DMs are closed, so they weren't told by DM.")), JSON.stringify(shown));
  } finally { rig.close(); }
});

test("N: Undo while a step's ban waits for camel's rate: the member isn't banned yet, so there is nothing to lift, and staff aren't told they aren't banned", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban" });
  try {
    decideWith(rig, {});
    pastStrike(rig, IDS.cy, 2, 500);
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const strike = cases(rig, IDS.cy).find(c => c.case_id !== 500)!;
    rig.refusals.set("ban", "slow down: camel's rate");
    all(await fireTimers(rig, "queue"));
    rig.refusals.delete("ban");
    rig.exec("delete from core_queue");
    const ban = cases(rig, IDS.cy).find(c => c.kind === "ban")!;
    assert.equal(ban.status, "right", "the ban waits on a timer");
    rig.refusals.set("unban", "Unknown Ban (10026)");
    const run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    assert.doesNotMatch(replyText(run), /isn't banned|still banned/);
    assert.match(replyText(run), /the strike is gone/i);
    assert.equal(status(rig, ban.case_id), "undone");
  } finally { rig.close(); }
});

test("N: Undo of a staff strike whose step banned them says 'They're unbanned too.'", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    decideWith(rig, {});
    const warned = await rig.command("mod warn", { member: IDS.cy, reason: "spam" });
    assert.match(replyText(warned), /Gave/);
    assert.deepEqual(calls(all(await fireTimers(rig, "queue")), "ban").map(call => call.args[1]), [IDS.cy]);
    const warn = cases(rig, IDS.cy).find(c => c.kind === "warn")!;
    const run = await rig.click(`moderation:sundo:${warn.case_id}`, { messageId: warn.card_id, user: ADA });
    assert.equal(replyText(run), "Undone. The strike is gone. They're unbanned too.");
    assert.equal(calls(run, "unban").length, 1);
  } finally { rig.close(); }
});

// ── S4: ordinary chants don't start a raid ──

test("S4 (P5): welcome and birthday chants, and a giveaway line, from established members and accounts 10-25 days old: no raid, nothing removed", { skip, timeout: 120_000 }, async () => {
  const sam = newAccount(400, "Sam");
  for (const text of [`welcome <@${sam.id}>`, `happy birthday <@${sam.id}>`, "I want the camel plushie please pick me", "gg", "LETS GOOOOO"]) {
    const rig = await rigWith();
    try {
      decideWith(rig, {});
      const people = [newAccount(400, "Old1"), newAccount(900, "Old2"), newAccount(10, "Kid1"), newAccount(18, "Kid2"), newAccount(25, "Kid3")];
      for (const person of people) {
        const run = await message(rig, text, { user: person, channel: A });
        assert.deepEqual([deletedIds(run), cards(run)], [[], []], `'${text}' from ${person.name}`);
      }
      assert.deepEqual(rig.query("select signs, state from moderation_raids"), [], `'${text}'`);
      assert.deepEqual(jobs(rig, "timeout"), []);
    } finally { rig.close(); }
  }
});

test("S4: a real raid of brand-new accounts sending the same text with a link is still caught, with established members among the senders or not", { skip, timeout: 120_000 }, async () => {
  for (const [label, ages] of [["five new accounts", [1, 2, 2, 3, 3]], ["three new accounts and two old", [1, 2, 3, 400, 900]]] as const) {
    const rig = await rigWith();
    try {
      decideWith(rig, {});
      const text = "everyone check this out https://free-stuff.example/claim";
      let last: Run | undefined;
      for (const [i, days] of ages.entries()) last = await message(rig, text, { user: newAccount(days, `R${i}`), channel: A });
      const [raid] = rig.query<{ signs: string; raiders: string }>("select signs, raiders from moderation_raids");
      assert.match(raid?.signs ?? "", /5 accounts sent the same message\./, label);
      const young = ages.filter(days => days < 7).length;
      assert.equal(JSON.parse(raid!.raiders).length, young, `${label}: the new accounts are the raiders`);
      assert.equal(cards(last!)[0]?.embeds?.[0]?.title, "Possible raid", label);
      assert.equal(jobs(rig, "timeout").flatMap(job => JSON.parse(job.data)).length, young, label);
    } finally { rig.close(); }
  }
});

// ── D1: day one, as a preview runs it ──

test("D1: on day one, in a server nobody set up, a member the test server doesn't list gets a scam link deleted and is timed out, with the reason (as Alex in a preview), not let be as staff", { skip, timeout: 60_000 }, async () => {
  // A preview's test server names the person, Alex and Sam, and puts whoever an event is from first among the people: the
  // host once took that first person for the owner and gave them Administrator, which moderation lets be (exempt.ts).
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    const alex = { id: "200000000000000101", name: "Alex" };
    const scam = snowflake();
    const run = await message(rig, "FREE DISCORD NITRO for everyone, claim yours before it runs out: https://dlscord-nitro-gift.ru/claim", { user: alex, channel: A, id: scam });
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(deletedIds(run), [scam]);
    assert.deepEqual(calls(run, "timeout").map(call => call.args.slice(1, 3)), [[alex.id, 86_400]]);
    assert.match(notes(run)[0] ?? "", /It has a scam link, so your account may be hacked\./);
    assert.deepEqual(cases(rig, alex.id).map(found => [found.kind, found.rule_id]), [["remove", "scam"]]);
  } finally { rig.close(); }
});
