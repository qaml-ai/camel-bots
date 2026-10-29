// The counting template (templates/lib/counting/, docs/templates/games.md 5.11, scenarios 39-46): the count, turns,
// saves, ties, talk, the look-back before a mistake, stats and restore, through the real runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { parseCount } from "../templates/lib/counting/rules.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const reactions = (run: Run) => run.calls.filter(call => call.method === "react").map(call => call.args[2]);
const replyText = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf(action.type === "reply" ? action.message : ""));
const channel = (rig: TemplateRig) => rig.query<{ current: number; saves: number; last_user_id: string; best: number }>("select current, saves, last_user_id, best from counting_channels where guild_id = ? and channel_id = ?", IDS.guildA, IDS.general)[0];
const setRow = (rig: TemplateRig, values: string) => rig.exec(`update counting_channels set ${values} where guild_id = ? and channel_id = ?`, IDS.guildA, IDS.general);

/** A rig whose counting channel staff picked in /settings (#general): the intro is posted there. */
async function counting(ids = ["counting"]): Promise<{ rig: TemplateRig; intro: Run }> {
  const rig = await TemplateRig.start(ids, pool);
  const panel = await rig.command("settings");
  const intro = await rig.click("core:s:set:counting:channel", { messageId: rig.lastMessageId(panel), values: [IDS.general] });
  return { rig, intro };
}

test("parseCount: numbers at the start, digit groups, talk", () => {
  assert.equal(parseCount("57"), 57);
  assert.equal(parseCount("57!"), 57);
  assert.equal(parseCount("57 lol"), 57);
  assert.equal(parseCount("1,000"), 1000);
  assert.equal(parseCount("1 000"), 1000);
  assert.equal(parseCount("1.000"), 1000);
  assert.equal(parseCount("57.5"), null);
  assert.equal(parseCount("hello 5"), null);
  assert.equal(parseCount("-3"), null);
});

test("counting: the intro, turns, a twice-in-a-row reset, a save, a save earned, ties, talk costs nothing (scenarios 39-44)", { skip, timeout: 60_000 }, async () => {
  const { rig, intro } = await counting();
  try {
    ok(intro);
    const posted = intro.actions.find(action => action.type === "send");
    assert.ok(posted?.type === "send" && posted.channel === IDS.general);
    assert.match(textOf(posted.message), /## Counting[\s\S]*Count up from 1 here, one number a message\. Take turns, since nobody counts twice in a row\. A wrong number starts the count again, unless the channel has a save\. Every 100 numbers earns a save\.[\s\S]*The next number is \*\*1\*\*\./);

    // 39: Ada, Bo, Ada count 1, 2, 3.
    for (const [text, user] of [["1", ada], ["2", bo], ["3", ada]] as const) assert.deepEqual(reactions(await rig.message(text, { user })), ["✅"]);
    assert.equal(channel(rig)!.current, 3);
    // 44: talk is ignored, with no Discord call and no query of counting's.
    const talk = await rig.message("hello", { user: bo });
    assert.deepEqual(talk.calls, []);
    assert.equal(talk.sql.length, 2, talk.sql.join("\n"));

    // 40: Ada twice in a row: the count starts again (the run is under 5, so no look-back).
    const twice = await rig.message("4", { user: ada });
    assert.deepEqual(reactions(twice), ["❌"]);
    assert.deepEqual(replyText(twice), ["❌ Ada, someone else has to count before you go again. The count starts again. The next number is **1**."]);
    assert.equal(channel(rig)!.current, 0);
    assert.ok(!twice.calls.some(call => call.method === "fetchMessages"));

    // 41: with 1 save, a wrong number uses it and the count stays.
    await rig.message("1", { user: bo });
    await rig.message("2", { user: cy });
    setRow(rig, "saves = 1");
    const saved = await rig.message("7", { user: bo });
    assert.deepEqual(replyText(saved), ["❌ Bo said 7, but the next number was 3. A save kept the count going, and no saves are left. The next number is still **3**."]);
    assert.deepEqual([channel(rig)!.current, channel(rig)!.saves], [2, 0]);

    // 42: the 100th number earns a save.
    setRow(rig, `current = 99, last_user_id = '${IDS.bo}', best = 150`);
    const hundred = await rig.message("100", { user: ada });
    assert.deepEqual(reactions(hundred), ["✅"]);
    assert.deepEqual(replyText(hundred), ["💯 100! The channel earned a save. It has 1 now."]);

    // 43: the same number by someone else within 2 s is a tie: ⏱️, no mistake.
    const tie = await rig.message("100", { user: bo });
    assert.deepEqual(reactions(tie), ["⏱️"]);
    assert.deepEqual(replyText(tie), []);
    assert.equal(channel(rig)!.current, 100);

    // The first number past the best run gets a 🏆, once a run.
    setRow(rig, `current = 4, last_user_id = '${IDS.bo}', best = 4, beaten = 0`);
    assert.deepEqual(reactions(await rig.message("5", { user: ada })), ["🏆"]);
    assert.deepEqual(reactions(await rig.message("6", { user: bo })), ["✅"]);

    // Stats and restore.
    const stats = await rig.command("count stats");
    assert.match(textOf(lastMessage(stats)), new RegExp(`<#${IDS.general}> is at \\*\\*6\\*\\*\\. The best run reached \\*\\*6\\*\\*, <t:\\d+:R>\\.[\\s\\S]*The channel has 1 save\\.[\\s\\S]*### Top counters\\n\\*\\*1\\.\\*\\* `));
    assert.equal(textOf(lastMessage(await rig.command("count restore", { number: -1 }))), "Give a number from 0 to 10,000,000.");
    assert.equal(textOf(lastMessage(await rig.command("count restore", { number: 57 }))), `<#${IDS.general}> is at 57 now. The next number is 58.`);
    assert.deepEqual([channel(rig)!.current, channel(rig)!.last_user_id], [57, ""]);
    assert.deepEqual(reactions(await rig.message("58", { user: ada })), ["✅"]);
    // Restore is staff's (Manage Server).
    assert.equal((await rig.command("count restore", { number: 1 }, { user: bo })).outcome.reason, "refused");
  } finally { rig.close(); }
});

test("counting's look-back: missed numbers count, a deleted count is replaced, an edited one is no mistake, at most once in 10 s (scenario 45)", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    /** The count at 10, Ada's message the last count (in the history, which reaches back past it). */
    const atTen = () => {
      rig.history.set(IDS.general, []);
      rig.addHistory(IDS.general, "9", { user: bo });
      const last = rig.addHistory(IDS.general, "10", { user: ada });
      setRow(rig, `current = 10, last_user_id = '${IDS.ada}', last_name = 'Ada', last_message_id = '${last.id}', last_at = 0, looked_at = 0, saves = 0, best = 10`);
      return last;
    };
    // (a) The bot missed 11, 12 and 13: Ada's 14 carries on, and all of them count.
    atTen();
    rig.addHistory(IDS.general, "11", { user: bo });
    rig.addHistory(IDS.general, "nice", { user: cy });
    rig.addHistory(IDS.general, "12", { user: cy });
    rig.addHistory(IDS.general, "13", { user: bo });
    const caught = await rig.message("14", { user: ada });
    ok(caught);
    assert.deepEqual(reactions(caught), ["✅"]);
    assert.equal(channel(rig)!.current, 14);
    assert.equal(rig.query<{ counts: number }>("select counts from counting_members where guild_id = ? and user_id = ?", IDS.guildA, IDS.cy)[0]!.counts, 1);

    // (b) The last count was deleted, and Bo says it again: his counts in its place.
    const last = atTen();
    rig.history.set(IDS.general, rig.history.get(IDS.general)!.filter(message => message.id !== last.id));
    const deleted = await rig.message("10", { user: bo });
    assert.deepEqual(replyText(deleted), ["Ada's 10 was deleted, so yours counts instead. The next number is **11**."]);
    assert.deepEqual([channel(rig)!.current, channel(rig)!.last_user_id], [10, IDS.bo]);

    // (c) The last count was edited to 100, and Bo says 101: no mistake, the count stays.
    const edited = atTen();
    edited.content = "100";
    const after = await rig.message("101", { user: bo });
    assert.deepEqual(replyText(after), ["Ada's message said 10 when it counted. The next number is **11**."]);
    assert.equal(channel(rig)!.current, 10);

    // (d) A wrong number within 10 s of the look-back gets no second read: it is a mistake.
    const wrong = await rig.message("50", { user: cy });
    assert.ok(!wrong.calls.some(call => call.method === "fetchMessages"));
    assert.deepEqual(replyText(wrong), ["❌ Cy said 50, but the next number was 11. The count starts again. The next number is **1**. This run reached 10. The best is 10."]);

    // Far behind: the 50 messages don't reach the last count, and the number is within 100 of it.
    setRow(rig, `current = 10, last_user_id = '${IDS.ada}', last_message_id = '1', looked_at = 0`);
    rig.history.set(IDS.general, []);
    for (let n = 0; n < 50; n++) rig.addHistory(IDS.general, "chat", { user: bo });
    const behind = await rig.message("60", { user: cy });
    assert.deepEqual(replyText(behind), ["I missed some messages here, so I've taken 60 as the count. The next number is **61**."]);
    assert.equal(channel(rig)!.current, 60);
  } finally { rig.close(); }
});

test("counting off, Ignore wrong numbers, no history permission (scenario 46 is in the games file)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["counting"], pool);
  try {
    assert.equal(textOf(lastMessage(await rig.command("count stats"))), "## Counting\nCounting is off. Staff pick a counting channel in /settings.");
    assert.deepEqual((await rig.message("1")).calls, []);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'counting', ?)", IDS.guildA, JSON.stringify({ channel: IDS.general, onMistake: "ignore" }));
    assert.match(textOf(lastMessage(await rig.command("count stats"))), /Nobody has counted yet\. Type 1 in <#200000000000000001> to start\./);
    await rig.message("1", { user: ada });
    const ignored = await rig.message("5", { user: bo });
    assert.deepEqual(reactions(ignored), ["❌"]);
    assert.deepEqual(replyText(ignored), []);
    assert.equal(channel(rig)!.current, 1);
    // Reading back refused: a problem on the Counting page, and the number is a mistake as before.
    rig.exec("insert into core_settings (guild, module, value) values (?, 'counting', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ channel: IDS.general }));
    setRow(rig, `current = 8, last_user_id = '${IDS.ada}', last_message_id = '5', looked_at = 0`);
    rig.refusals.set("fetchMessages", "Missing Access");
    const refused = await rig.message("3", { user: bo });
    assert.match(replyText(refused)[0]!, /^❌ Bo said 3, but the next number was 9\./);
    assert.equal(rig.query<{ purpose: string }>("select purpose from core_problems where module = 'counting'")[0]?.purpose, "counting-history");
  } finally { rig.close(); }
});
