// The moderation template after the critic's second round (docs/templates/work/findings.md, "moderation + logs: round 2"):
// one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is blocker 1, S2 the
// second should-fix, N the nice-to-haves); W-numbers are the critic's scenarios (critic/moderation-r2). The rig is the
// acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, alarms, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, DAY, edits, field, fireTimers, HOUR, jobs, message, newAccount,
  notes, pastStrike, pool, replyText, rigWith, rowValue, send, setMod, setRow, skip,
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
test("S12: @everyone or @here alone is no hit; they count toward the mention limit with the people and roles", { skip, timeout: 60_000 }, async () => {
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
test("S9 (W7): Undo where only the strike goes starts its list with a capital, on the reply and on the card", { skip, timeout: 60_000 }, async () => {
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
test("S10 (W10): the very first message in a server nobody set up is already in the gentle start: the AI's first removal is a warning, not a strike", { skip, timeout: 60_000 }, async () => {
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
test("S11: a server holds 24 rules at most, so every one opens from the Rules select; Add a rule and Import stop there", { skip, timeout: 60_000 }, async () => {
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
    setRow(rig, IDS.guildA, "import", { rules: [{ name: "Be kind", meaning: "Be kind." }, { name: "No politics", meaning: "No politics." }] });
    const imported = await rig.click("moderation:rules:imadd", { messageId: id, user: ADA });
    assert.match(JSON.stringify(imported.actions), /Added 0 rules/);
    assert.equal(customs(), 6);
    const shown = JSON.stringify((await rig.command("mod rules")).actions);
    for (const rule of ["scam", "caps", "respect", "selfharm", "custom-1", "custom-6", "strikes"]) assert.match(shown, new RegExp(`"value":"${rule}"`), rule);
  } finally { rig.close(); }
});
// END
