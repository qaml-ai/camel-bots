// The moderation template after the critic's second round (docs/templates/work/findings.md, "moderation + logs: round 2"):
// one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is blocker 1, S2 the
// second should-fix, N the nice-to-haves); W-numbers are the critic's scenarios (critic/moderation-r2). The rig is the
// acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, alarms, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, DAY, edits, field, fireTimers, HOUR, jobs, message, newAccount,
  notes, ok, pastStrike, pool, replyText, rigWith, rowValue, send, setMod, setRow, setStaff, skip,
} from "./templates-moderation-rig.ts";

const raidOn = (rig: TemplateRig) => rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?) on conflict (guild, module) do update set value = excluded.value",
  IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + HOUR, by: "verification", reason: "x" } }));
const BUSY = "Discord rate limited this request (try it again later)";

// ── Blockers ──

test("B1 (W1): a server's own words don't read across ordinary sentences; letters spelled out with a gap after each are still caught", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { blockedWords: "shit, penis" });
  try {
    decideWith(rig, {});
    const fine = ["let's hit the boss after school", "my pen is out of ink lol", "this is it, let's go", "the ship is in at 5"];
    for (const [i, text] of fine.entries()) {
      const run = await message(rig, text, { user: newAccount(400 + i, `F${i}`) });
      assert.deepEqual([text, deletedIds(run).length, notes(run)], [text, 0, []]);
    }
    assert.deepEqual(cases(rig), []);
    const caught = ["well s h i t happens", "ugh s.h.i.t", "oh p e n i s", "S-H-I-T!", "shiiit", "sh1t"];
    for (const [i, text] of caught.entries()) {
      const run = await message(rig, text, { user: newAccount(300 + i, `C${i}`) });
      assert.equal(deletedIds(run).length, 1, text);
    }
  } finally { rig.close(); }
});

const raidRows = (rig: TemplateRig) => rig.query<{ state: string; raiders: string }>("select state, raiders from moderation_raids");

test("B2 (W4): five people saying 'hi' in a minute, three of them on young accounts, are no raid; a link, a mention or 20 letters from the same crowd still is", { skip, timeout: 60_000 }, async () => {
  const sayings: Array<[string, boolean]> = [
    ["hi", false], ["gm everyone", false], ["let's go team", false],
    ["https://giveaway.example/join", true], [`hello <@${ADA.id}>`, true], ["come and see what we are all doing here", true],
  ];
  for (const [text, raid] of sayings) {
    const rig = await rigWith();
    try {
      decideWith(rig, {});
      const people = [newAccount(400, "Old1"), newAccount(500, "Old2"), newAccount(10, "New1"), newAccount(12, "New2"), newAccount(20, "New3")];
      let deleted = 0, last: Run | undefined;
      for (const person of people) { last = await message(rig, text, { user: person }); deleted += deletedIds(last).length; }
      assert.deepEqual([text, raidRows(rig).map(row => row.state), jobs(rig, "timeout").length, deleted > 0, cards(last!).length > 0], [text, raid ? ["on"] : [], raid ? 3 : 0, raid, raid]);
    } finally { rig.close(); }
  }
});

const waiting = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'")[0]!.n;

test("B3 (W3b): a batch of 30 hits in 30 channels, from members with a strike each, stays under camel's 200 calls an event; the rest are done by the next batch, with no false 'drag the bot's role' problem", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    const people = Array.from({ length: 30 }, (_, i) => newAccount(300 + i, `P${i}`));
    people.forEach((person, i) => pastStrike(rig, person.id, 2, 1000 + i));
    for (const [i, person] of people.entries()) await message(rig, `you are so dumb nobody likes you ${i}`, { user: person, channel: `2000000000000005${String(i).padStart(2, "0")}`, at: Date.now() - 5_000 });
    assert.equal(waiting(rig), 30);
    rig.exec("delete from core_queue");
    const first = (await fireTimers(rig, "ai:batch"))[0]!;
    assert.ok(first.calls.length < 200, `the batch made ${first.calls.length} Discord calls`);
    assert.ok(waiting(rig) > 0 && waiting(rig) < 30, "some wait for the next batch");
    const second = (await fireTimers(rig, "ai:batch"))[0]!;
    assert.ok(second.calls.length < 200);
    assert.equal(waiting(rig), 0);
    assert.equal(cases(rig).filter(c => c.case_id >= 1030).length, 30, "every hit has its case");
    assert.deepEqual(rig.query("select purpose from core_problems where purpose = 'timeout'"), []);
    assert.equal(calls(first, "timeout").length + calls(second, "timeout").length + jobs(rig, "timeout").length, 30);
  } finally { rig.close(); }
});

// ── Should fix ──

test("S1 (W2): a busy member read after the delete leaves the case, the strike and the timeout standing", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    raidOn(rig);
    const raider = newAccount(2, "Spammy");
    rig.refusals.set(`fetchMember:${raider.id}`, BUSY);
    const run = await message(rig, "you absolute retard", { user: raider });
    assert.equal(deletedIds(run).length, 1);
    const mine = cases(rig, raider.id);
    assert.deepEqual(mine.map(c => c.rule_id), ["words"], "the case was written");
    assert.equal(calls(run, "timeout").length + jobs(rig, "timeout").length, 1, "and the day's timeout was given or queued");
  } finally { rig.close(); }
});
test("S2 (W5): the AI budget running out posts its card only to a Mod alerts channel that is set; a quiet server gets no new channel and its owner no false DM, and the problem shows either way", { skip, timeout: 60_000 }, async () => {
  const paused = (rig: TemplateRig) => { setRow(rig, "", "ai_paused_until", Date.now() + HOUR); setRow(rig, "", "ai_budget_until", Date.now() + HOUR); };
  const quiet = await TemplateRig.start(["moderation"], pool);
  try {
    await quiet.command("help");
    decideWith(quiet, {});
    paused(quiet);
    quiet.refusals.set("createChannel", "Missing Permissions (50013): the bot lacks the Manage Channels permission");
    const run = await message(quiet, "what time is the tournament tonight everyone?");
    assert.deepEqual([calls(run, "createChannel").length, calls(run, "dm").length, calls(run, "send").length], [0, 0, 0]);
    assert.deepEqual(quiet.query("select purpose from core_problems"), [{ purpose: "ai-budget" }]);
  } finally { quiet.close(); }
  const set = await rigWith();
  try {
    decideWith(set, {});
    paused(set);
    const run = await message(set, "what time is the tournament tonight everyone?");
    assert.deepEqual(cards(run).map(card => card.embeds?.[0]?.title), ["The AI check is paused"]);
    assert.deepEqual(set.query("select purpose from core_problems"), [{ purpose: "ai-budget" }]);
  } finally { set.close(); }
});
test("S11: @everyone or @here alone is no hit; they count toward the mention limit with the people and roles", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (const [i, text] of ["is anyone @here up for ranked?", "@everyone look at this", "@here @everyone"].entries()) {
      assert.deepEqual([text, deletedIds(await message(rig, text, { user: newAccount(400 + i, `E${i}`), channel: A })).length], [text, 0]);
    }
    assert.deepEqual(cases(rig), []);
    const people = `<@${ADA.id}> <@${BO.id}> <@${CY.id}> <@300000000000000004> <@300000000000000005>`;
    const run = await message(rig, `${people} @here come`, { user: newAccount(450, "Fay"), channel: B });
    assert.equal(deletedIds(run).length, 1, "six mentions with @here are over the limit of five");
    assert.match(notes(run)[0] ?? "", /It mentions too many people\./);
  } finally { rig.close(); }
});
test("S7 (W6): a flood the batch catches says 'No flooding caught it.' on its card, never 'They sent  messages'", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 1; i <= 8; i++) await message(rig, `spam spam ${i}`, { at: Date.now() - 3_000, channel: A });
    const run = all(await fireTimers(rig, "ai:batch"));
    const whys = [...cards(run), ...edits(run)].map(card => field(card, "Why"));
    assert.ok(whys.length > 0);
    assert.deepEqual([...new Set(whys)], ["No flooding caught it."]);
  } finally { rig.close(); }
});
test("S8 (W7): Undo where only the strike goes starts its list with a capital, on the reply and on the card", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const c = cases(rig, IDS.cy)[0]!;
    rig.refuse.set(A, "Missing Permissions (50013)");
    const run = await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    assert.match(replyText(run), /^Undone by you <t:\d+:R>\. The strike is gone\.\n/);
    assert.match(edits(run).map(edit => field(edit, "Handled")).join("\n"), /^Undone by <@\d+> <t:\d+:R>\. The strike is gone\.$/);
  } finally { rig.close(); }
});
test("S9 (W10): the very first message in a server nobody set up is already in the gentle start: the AI's first removal is a warning, not a strike", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    setMod(rig, {});
    decideWith(rig, { respect: 0.95 });
    assert.equal(rowValue(rig, IDS.guildA, "started"), undefined);
    const run = await message(rig, "gg you're trash at this game lol", { user: BO });
    assert.equal(deletedIds(run).length, 1);
    assert.equal(typeof rowValue(rig, IDS.guildA, "started"), "number");
    assert.deepEqual(cases(rig, IDS.bo).map(c => [c.rule_id, c.strikes]), [["respect", 0]], "a warning, no strike");
    assert.match(notes(run)[0] ?? "", /only a warning/);
  } finally { rig.close(); }
});
test("S10: a server holds 24 rules at most, so every one opens from the Rules select; Add a rule stops there", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const panel = await rig.command("mod rules");
    const id = rig.lastMessageId(panel);
    for (const rule of ["hate", "sexual"]) await rig.click(`moderation:rules:onoff:${rule}`, { messageId: id });
    for (let n = 1; n <= 7; n++) await rig.click("moderation:rules:add", { messageId: id, modal: "moderation-rule", fields: { name: `Rule ${n}`, meaning: `Rule number ${n}.` } });
    await rig.click("moderation:rules:onoff:custom-1", { messageId: id });
    const customs = () => rig.query<{ n: number }>("select count(*) as n from moderation_server where key like 'rule:custom-%'")[0]!.n;
    assert.equal(customs(), 6, "18 built-in and 6 of its own, 24 in all: the 7th was refused");
    const full = await rig.click("moderation:rules:add", { messageId: id, modal: "moderation-rule", fields: { name: "Too many", meaning: "One more." } });
    assert.match(replyText(full), /^This server has 24 rules, the most the list can hold\./);
    assert.equal(customs(), 6);
    const shown = JSON.stringify((await rig.command("mod rules")).actions);
    for (const rule of ["scam", "caps", "respect", "selfharm", "custom-1", "custom-6", "strikes"]) assert.match(shown, new RegExp(`"value":"${rule}"`), rule);
  } finally { rig.close(); }
});
const dmMessages = (rig: TemplateRig) => jobs(rig, "dm").map(job => JSON.parse(job.data).message as string);

test("S3 (W8): Undo on the strike card of a strike step's ban unbans them, says so on the card and the reply, and the one apology says they're unbanned", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban" });
  try {
    decideWith(rig, {});
    pastStrike(rig, IDS.cy, 2, 500);
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const strike = cases(rig, IDS.cy).find(c => c.case_id !== 500)!;
    const drained = all(await fireTimers(rig, "queue"));
    assert.deepEqual(calls(drained, "ban").map(call => call.args[1]), [IDS.cy]);
    rig.exec("delete from core_queue");
    const run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    assert.deepEqual(calls(run, "unban").map(call => call.args[1]), [IDS.cy]);
    assert.match(replyText(run), /^Undone by you <t:\d+:R>\. The message is back, the strike is gone, they're unbanned\./);
    assert.match(edits(run).map(edit => field(edit, "Handled")).join(""), /The message is back, the strike is gone, they're unbanned\./);
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.case_id, c.kind, c.status]), [[500, "remove", "open"], [strike.case_id, "remove", "undone"], [strike.case_id + 1, "ban", "undone"]]);
    assert.equal(dmMessages(rig).length, 1);
    assert.match(dmMessages(rig)[0]!, /Staff put it back, and the strike is gone\. You're unbanned\. You can join again with an invite\.$/);
    // Pressed again, nothing is unbanned twice.
    const again = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    assert.deepEqual(calls(again, "unban"), []);
  } finally { rig.close(); }
});

test("S3: Undo on a staff strike whose step banned them lifts the ban too; a refused unban is told to the presser", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    decideWith(rig, {});
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "spam" }));
    const strike = cases(rig, IDS.cy).find(c => c.kind === "warn")!;
    assert.deepEqual(calls(all(await fireTimers(rig, "queue")), "ban").map(call => call.args[1]), [IDS.cy]);
    rig.refusals.set("unban", "Discord is not letting the bot unban that member");
    const refused = await rig.click(`moderation:sundo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    assert.match(replyText(refused), /^Undone\. The strike is gone\. They're still banned\. Discord refused to unban Cy\. Discord is not letting the bot unban that member/);
    rig.refusals.delete("unban");

    const second = await rigWith(["moderation"], { steps: "1 = ban" });
    try {
      decideWith(second, {});
      ok(await second.command("mod warn", { member: IDS.cy, reason: "spam" }));
      const warn = cases(second, IDS.cy).find(c => c.kind === "warn")!;
      all(await fireTimers(second, "queue"));
      const undone = await second.click(`moderation:sundo:${warn.case_id}`, { messageId: warn.card_id, user: ADA });
      assert.deepEqual(calls(undone, "unban").map(call => call.args[1]), [IDS.cy]);
      assert.match(replyText(undone), /^Undone\. The strike is gone\. They're unbanned too\.$/);
      assert.deepEqual(cases(second, IDS.cy).map(c => [c.kind, c.status]), [["warn", "undone"], ["ban", "undone"]]);
    } finally { second.close(); }
  } finally { rig.close(); }
});

test("S4 (C3): Undo on a card of three removals sends the member one apology", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 1; i <= 9; i++) await message(rig, `msg ${i} about the game tonight`, { channel: i % 2 ? A : B });
    const mine = cases(rig, IDS.bo);
    assert.equal(mine.length, 3);
    assert.equal(jobs(rig, "dm").length, 3, "a DM for each removal");
    rig.exec("delete from core_queue");
    ok(await rig.click(`moderation:undo:${mine[0]!.case_id}`, { messageId: mine[0]!.card_id, user: ADA }));
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.status), ["undone", "undone", "undone"]);
    assert.equal(dmMessages(rig).length, 1, "one apology");
    assert.match(dmMessages(rig)[0]!, /^Sorry about that\. Your message in \*\*Test server\*\* was removed by mistake\. Staff put it back\. Your timeout is lifted\.$/);
  } finally { rig.close(); }
});

test("S5: Undo on a staff ban card and Accept on a ban appeal need Ban Members, as the card's Ban does; an owner may", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { appeals: "on" });
  try {
    decideWith(rig, {});
    setStaff(rig, [IDS.roleA]);
    const sam = newAccount(400, "Sam");
    rig.roles.set(sam.id, new Set([IDS.roleA]));
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam" }));
    const ban = cases(rig, IDS.cy).find(c => c.kind === "ban")!;
    const refused = await rig.click(`moderation:sundo:${ban.case_id}`, { messageId: ban.card_id, user: sam });
    assert.match(replyText(refused), /You need Discord's Ban Members permission to unban from a card\./);
    assert.deepEqual([calls(refused, "unban").length, cases(rig, IDS.cy).find(c => c.kind === "ban")!.status], [0, "right"]);

    ok(await rig.click(`moderation:appeal:${IDS.guildA}:${ban.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "I was joking", why: "sorry" } }));
    const noAccept = await rig.click(`moderation:acc:${ban.case_id}`, { user: sam, modal: "moderation-answer", fields: { note: "" } });
    assert.match(replyText(noAccept), /You need Discord's Ban Members permission to unban from a card\./);
    assert.deepEqual([calls(noAccept, "unban").length, cases(rig, IDS.cy).find(c => c.kind === "ban")!.status], [0, "right"]);

    const accepted = await rig.click(`moderation:acc:${ban.case_id}`, { user: ADA, modal: "moderation-answer", fields: { note: "welcome back" } });
    assert.deepEqual(calls(accepted, "unban").map(call => call.args[1]), [IDS.cy], "the appeal was still open for someone who may");
    assert.equal(cases(rig, IDS.cy).find(c => c.kind === "ban")!.status, "accepted");
  } finally { rig.close(); }

  const second = await rigWith(["moderation"]);
  try {
    decideWith(second, {});
    setStaff(second, [IDS.roleA]);
    const sam = newAccount(400, "Sam");
    second.roles.set(sam.id, new Set([IDS.roleA]));
    ok(await second.command("mod ban", { member: IDS.cy, reason: "spam" }));
    const ban = cases(second, IDS.cy).find(c => c.kind === "ban")!;
    const undone = await second.click(`moderation:sundo:${ban.case_id}`, { messageId: ban.card_id, user: ADA });
    assert.deepEqual(calls(undone, "unban").map(call => call.args[1]), [IDS.cy]);
    assert.match(replyText(undone), /They're unbanned\./);
  } finally { second.close(); }
});

test("S6 (W9): Remove it where the bot can't delete adds no case each press, and the card stays open", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.8 });
    await message(rig, "honestly you are kind of an idiot sometimes", { user: CY, channel: A });
    const c = cases(rig, IDS.cy)[0]!;
    assert.deepEqual([c.kind, c.status], ["unsure", "open"]);
    rig.refusals.set("deleteMessage", "Missing Permissions (50013)");
    for (let i = 0; i < 3; i++) {
      const run = await rig.click(`moderation:rm:${c.case_id}`, { messageId: c.card_id, user: ADA });
      assert.match(replyText(run), /^Couldn't delete it\. The bot needs Manage Messages in /);
    }
    assert.deepEqual(cases(rig, IDS.cy).map(one => [one.case_id, one.kind, one.status]), [[c.case_id, "unsure", "open"]]);
  } finally { rig.close(); }
});
// ── Nice to have ──

test("N: hits past one batch's cap wait with their verdict, so the next batch acts on them without asking the AI again", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, { respect: 0.97 }, { respect: 0.97 }, []);
    const people = Array.from({ length: 40 }, (_, i) => newAccount(300 + i, `P${i}`));
    for (const [i, person] of people.entries()) await message(rig, `you are so dumb nobody likes you ${i}`, { user: person, channel: [A, B, C][i % 3], at: Date.now() - 5_000 });
    assert.equal(waiting(rig), 40);
    rig.exec("delete from core_queue");
    await fireTimers(rig, "ai:batch");
    const afterFirst = asked.length;
    assert.ok(afterFirst >= 40, "the first batch judged them all");
    assert.equal(waiting(rig), 16, "24 were acted on; the rest wait, each with its verdict");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait' and hit like 'ai:respect:%'")[0]!.n, 16);
    await fireTimers(rig, "ai:batch");
    assert.equal(asked.length, afterFirst, "the AI was not asked about them again");
    assert.equal(waiting(rig), 0);
    assert.equal(cases(rig).filter(c => c.rule_id === "respect").length, 40, "every one has its case");
  } finally { rig.close(); }
});

test("N: with no appeals for bans, only the case's own ban is refused: a strike's appeal is heard though a later, separate ban exists", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { appeals: "nobans" });
  try {
    decideWith(rig, {});
    pastStrike(rig, IDS.bo, 2, 1);
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    const ban = cases(rig, IDS.bo).find(c => c.kind === "ban")!;
    const appeal = (caseId: number) => rig.click(`moderation:appeal:${IDS.guildA}:${caseId}`, { user: BO, modal: "moderation-appeal", fields: { what: "I was joking" } });
    assert.match(replyText(await appeal(ban.case_id)), /doesn't take appeals for bans/);
    assert.doesNotMatch(replyText(await appeal(1)), /doesn't take appeals for bans/, "the earlier strike's appeal goes through");
    assert.ok(JSON.parse(rig.query<{ appeal: string }>("select appeal from moderation_cases where case_id = 1")[0]!.appeal).what);
  } finally { rig.close(); }

  // A strike whose own step banned them is refused, from the strike's DM or the ban's.
  const stepped = await rigWith(["moderation"], { appeals: "nobans", steps: "2 = ban" });
  try {
    decideWith(stepped, {});
    pastStrike(stepped, IDS.cy, 2, 500);
    await message(stepped, "you absolute retard", { user: CY, channel: A });
    const strike = cases(stepped, IDS.cy).find(c => c.case_id !== 500)!;
    all(await fireTimers(stepped, "queue"));
    const ban = cases(stepped, IDS.cy).find(c => c.kind === "ban")!;
    for (const caseId of [strike.case_id, ban.case_id]) {
      const refused = await stepped.click(`moderation:appeal:${IDS.guildA}:${caseId}`, { user: CY, modal: "moderation-appeal", fields: { what: "x" } });
      assert.match(replyText(refused), /doesn't take appeals for bans/, `case ${caseId}`);
    }
  } finally { stepped.close(); }
});

test("N: Flagged counts a message once when an Unsure case and the Remove it that followed are both on record", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.8 });
    await message(rig, "honestly you are kind of an idiot sometimes", { user: CY, channel: A });
    const first = cases(rig, IDS.cy)[0]!;
    ok(await rig.click(`moderation:rm:${first.case_id}`, { messageId: first.card_id, user: ADA }));
    assert.deepEqual(cases(rig, IDS.cy).map(c => c.kind), ["unsure", "remove"], "two cases for one message");
    const next = await message(rig, "no really, you are such an idiot at this game", { user: CY, channel: B });
    assert.match(field(cards(next)[0], "Flagged"), /^2 times in 30 days/, "two messages, not three cases");
  } finally { rig.close(); }
});

test("N: Undo of a case that only timed them out says the timeout is lifted, on the card, the reply and the apology", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const raider = newAccount(3, "Newbie");
    const run = await message(rig, "claim it here https://dіscord-gift.com/free", { user: raider, channel: A });
    assert.deepEqual(calls(run, "timeout").map(call => call.args[2]), [86_400], "a scam link takes a day's timeout");
    const c = cases(rig, raider.id)[0]!;
    rig.exec("delete from core_queue");
    const undone = await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    assert.deepEqual(calls(undone, "timeout").map(call => call.args[2]), [null], "the timeout is lifted");
    assert.match(replyText(undone), /^Undone by you <t:\d+:R>\. The message is back, their timeout is lifted\./);
    assert.match(edits(undone).map(edit => field(edit, "Handled")).join(""), /their timeout is lifted\./);
    assert.match(dmMessages(rig)[0] ?? "", /Staff put it back\. Your timeout is lifted\.$/);
  } finally { rig.close(); }
});
