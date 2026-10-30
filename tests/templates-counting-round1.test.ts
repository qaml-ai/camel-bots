// Counting, after the critic's round 1 (docs/templates/work/findings.md, "games"): a refused reaction or reply never
// undoes the count, a number is judged once, no save is spent at 0, an edited last count is forgiven once, restore and
// the look-back set the record's time, blank runs, counting by 2s, and the smaller fixes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, lastMessage, textOf, type Run } from "./template-harness.ts";
import { parseCount } from "../templates/lib/counting/rules.ts";
import { ada, bo, cy, messageWith, ok, sends, SLOW } from "./templates-games-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const reactions = (run: Run) => run.calls.filter(call => call.method === "react").map(call => call.args[2]);
const replyTexts = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf(action.type === "reply" ? action.message : ""));
const row = (rig: TemplateRig) => rig.query<{ current: number; last_user_id: string; last_message_id: string; guard_id: string; saves: number; best: number; best_at: number; blanks: number; looked_at: number }>(
  "select current, last_user_id, last_message_id, guard_id, saves, best, best_at, blanks, looked_at from counting_channels where guild_id = ? and channel_id = ?", IDS.guildA, IDS.general)[0]!;
const setRow = (rig: TemplateRig, values: string, ...params: Array<string | number>) => rig.exec(`update counting_channels set ${values} where guild_id = ? and channel_id = ?`, ...params, IDS.guildA, IDS.general);
const problems = (rig: TemplateRig) => rig.query<{ purpose: string }>("select purpose from core_problems where module = 'counting'").map(found => found.purpose);

/** A rig whose counting channel staff picked in /settings (#general). */
async function counting(from: string[] | Record<string, string> = ["counting"]): Promise<{ rig: TemplateRig; intro: Run }> {
  const rig = await TemplateRig.start(from, pool);
  const panel = await rig.command("settings");
  const intro = await rig.click("core:s:set:counting:channel", { messageId: rig.lastMessageId(panel), values: [IDS.general] });
  return { rig, intro };
}
const statsText = async (rig: TemplateRig) => textOf(lastMessage(await rig.command("count stats")));
const count = async (rig: TemplateRig, numbers: Array<[string, typeof ada]>) => { for (const [text, user] of numbers) await rig.message(text, { user }); };

test("B3: a refused reaction or reply never undoes the count (the 200 actions cap, a 5xx, a deleted message)", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    await count(rig, [["1", ada], ["2", bo], ["3", cy]]);
    for (const refusal of [SLOW, "Discord failed: 503 Service Unavailable", "Unknown Message (10008)"]) {
      rig.refusals.set("react", refusal);
      const next = row(rig).current + 1;
      const counted = await rig.message(String(next), { user: next % 2 ? ada : bo });
      ok(counted);
      assert.equal(row(rig).current, next, `${refusal}: the number counts`);
      assert.ok(counted.logs.some(line => /couldn't react/.test(line)));
      rig.refusals.delete("react");
    }
    // The next right number is right, and no problem is shown for a busy reaction.
    const five = await rig.message(String(row(rig).current + 1), { user: cy });
    assert.deepEqual(reactions(five), ["✅"]);
    assert.deepEqual(problems(rig), []);
    // A save earned: the reply is refused, the save stays.
    setRow(rig, "current = 99, last_user_id = ?", IDS.bo);
    rig.refusals.set("reply", SLOW);
    ok(await rig.message("100", { user: ada }));
    assert.deepEqual([row(rig).current, row(rig).saves], [100, 1]);
    rig.refusals.delete("reply");
    // A mistake: the ❌ is refused, the count still starts again.
    rig.refusals.set("react", SLOW);
    ok(await rig.message("7", { user: bo }));
    assert.deepEqual([row(rig).current, row(rig).saves], [100, 0], "a save was spent, and stays spent");
    ok(await rig.message("7", { user: cy }));
    assert.equal(row(rig).current, 0);
  } finally { rig.close(); }
});

test("B3: no Add Reactions shows on the Counting page, once, and counting goes on", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    rig.refusals.set("react", "Missing Permissions (50013)");
    ok(await rig.message("1", { user: ada }));
    ok(await rig.message("2", { user: bo }));
    assert.equal(row(rig).current, 2);
    assert.deepEqual(problems(rig), ["counting-react"]);
    assert.match(rig.query<{ detail: string }>("select detail from core_problems where purpose = 'counting-react'")[0]!.detail, /can't add reactions in <#\d+>/);
  } finally { rig.close(); }
});

test("round 2 S1: a refused reply is its own problem, 'Send Messages', not a reactions one", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    await count(rig, [["1", ada], ["2", bo]]);
    setRow(rig, "current = 99, last_user_id = ?", IDS.bo);
    rig.refusals.set("reply", "Missing Permissions (50013)");
    ok(await rig.message("100", { user: ada })); // earns a save: a reply
    assert.equal(row(rig).current, 100);
    assert.deepEqual(problems(rig), ["counting-reply"]);
    assert.match(rig.query<{ detail: string }>("select detail from core_problems where purpose = 'counting-reply'")[0]!.detail, /can't send messages in <#\d+>.*Send Messages/);
    // And a refused reaction is still the reactions one.
    rig.refusals.set("react", "Missing Permissions (50013)");
    ok(await rig.message("101", { user: bo }));
    assert.deepEqual(problems(rig).sort(), ["counting-react", "counting-reply"]);
  } finally { rig.close(); }
});

test("S1: a number the look-back already counted is not judged again when its own event arrives", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    const ten = rig.addHistory(IDS.general, "10", { user: ada });
    const eleven = rig.addHistory(IDS.general, "11", { user: bo }); // sent, but waiting in the background lane
    rig.exec("insert into counting_channels (guild_id, channel_id, current, last_user_id, last_name, last_message_id, last_at, best, beaten) values (?, ?, 10, ?, 'Ada', ?, ?, 10, 1) on conflict do update set current = 10, last_user_id = excluded.last_user_id, last_message_id = excluded.last_message_id, last_at = excluded.last_at",
      IDS.guildA, IDS.general, IDS.ada, ten.id, Date.now() - 60_000);
    const twelve = await rig.message("12", { user: cy, mentionsBot: true });
    assert.deepEqual(reactions(twelve), ["✅"]);
    assert.equal(row(rig).current, 12);
    // Bo's own 11 arrives, with its older id: it was counted already, so it is not a wrong number.
    const late = await messageWith(rig, "11", { id: eleven.id }, bo);
    ok(late);
    assert.deepEqual(reactions(late), []);
    assert.equal(row(rig).current, 12, "the count stands");
    // A genuinely newer wrong number is still a mistake.
    assert.deepEqual(reactions(await rig.message("40", { user: ada })), ["❌"]);
  } finally { rig.close(); }
});

test("S2: a wrong number at 0 is a ❌ and nothing more: no save spent, no reply", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    ok(await rig.message("1", { user: ada }));
    setRow(rig, "current = 0, last_user_id = '', saves = 2");
    const wrong = await rig.message("5", { user: bo });
    assert.deepEqual(reactions(wrong), ["❌"]);
    assert.deepEqual(replyTexts(wrong), []);
    assert.deepEqual([row(rig).saves, row(rig).current], [2, 0]);
    assert.deepEqual(rig.query("select mistakes from counting_members where user_id = ?", IDS.bo), []);
    // Above 0 a save is spent as before.
    await count(rig, [["1", ada], ["2", bo]]);
    const spent = await rig.message("9", { user: cy });
    assert.match(replyTexts(spent)[0]!, /A save kept the count going/);
    assert.equal(row(rig).saves, 1);
  } finally { rig.close(); }
});

test("S3: an edited last count forgives one number that follows it, then forgets it", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    const ten = rig.addHistory(IDS.general, "10", { user: ada });
    rig.exec("insert into counting_channels (guild_id, channel_id, current, last_user_id, last_name, last_message_id, last_at, best, beaten, looked_at) values (?, ?, 10, ?, 'Ada', ?, ?, 10, 1, 0) on conflict do update set current = 10, last_user_id = excluded.last_user_id, last_name = excluded.last_name, last_message_id = excluded.last_message_id, last_at = excluded.last_at, looked_at = 0",
      IDS.guildA, IDS.general, IDS.ada, ten.id, Date.now() - 60_000);
    ten.content = "11"; // Ada edited her 10 into an 11
    const follows = await rig.message("12", { user: bo });
    assert.match(replyTexts(follows)[0]!, /Ada's message said 10 when it counted\. The next number is \*\*11\*\*\./);
    assert.deepEqual(reactions(follows), []);
    assert.equal(row(rig).current, 10);
    assert.equal(row(rig).last_message_id, "", "the edited message is forgotten");
    // But what was seen is still seen: a number older than the one forgiven is not judged now (it was delivered late).
    const older = String(BigInt(row(rig).guard_id) - 1n);
    ok(await messageWith(rig, "11", { id: older }, cy));
    assert.equal(row(rig).current, 10, "the late 11 is ignored, not counted");
    // Ten seconds on, a wrong number is a wrong number, not forgiven by the same edit.
    setRow(rig, "looked_at = 0");
    const wrong = await rig.message("30", { user: cy });
    assert.deepEqual(reactions(wrong), ["❌"]);
    assert.equal(row(rig).current, 0);
    // A number that doesn't follow the edit is a mistake at once.
    const nine = rig.addHistory(IDS.general, "10", { user: ada });
    setRow(rig, "current = 10, last_user_id = ?, last_message_id = ?, looked_at = 0, saves = 0", IDS.ada, nine.id);
    nine.content = "11";
    assert.deepEqual(reactions(await rig.message("25", { user: bo })), ["❌"]);
  } finally { rig.close(); }
});

test("S4: restore and the look-back's 'behind' set the record's best and when", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    await count(rig, [["1", ada], ["2", bo]]);
    setRow(rig, "best = 20, best_at = 111, beaten = 1");
    await rig.command("count restore", { number: 50 });
    assert.equal(row(rig).current, 50);
    assert.equal(row(rig).best, 50);
    assert.ok(row(rig).best_at > 111, "the record was set now");
    // Restoring below the best leaves it.
    await rig.command("count restore", { number: 30 });
    assert.deepEqual([row(rig).best, row(rig).current], [50, 30]);
    // Behind: the bot missed fifty messages, so it takes a number a little past its count as the count.
    for (let i = 0; i < 50; i++) rig.addHistory(IDS.general, `talk ${i}`, { user: bo });
    setRow(rig, "current = 10, best = 10, best_at = 111, beaten = 1, last_user_id = ?, last_message_id = '100000000000000001', looked_at = 0", IDS.ada);
    const behind = await rig.message("40", { user: cy });
    assert.match(replyTexts(behind)[0]!, /I missed some messages here/);
    assert.deepEqual([row(rig).current, row(rig).best], [40, 40]);
    assert.ok(row(rig).best_at > 111);
  } finally { rig.close(); }
});

test("S5: stickers aren't blank, and a run of blank messages (polls, say) only warns when nobody's text can be read", { skip, timeout: 60_000 }, async () => {
  const { rig } = await counting();
  try {
    for (let i = 0; i < 4; i++) ok(await messageWith(rig, "", { stickers: [{ id: `7${i}`, name: "wave", url: "https://cdn.discordapp.com/stickers/1.png" }] }));
    assert.equal(row(rig).blanks, 0);
    // Three blank messages where people's words can be read: polls, so no warning, and the run starts over.
    rig.addHistory(IDS.general, "good morning everyone", { user: bo });
    for (let i = 0; i < 3; i++) ok(await messageWith(rig, "", {}, ada));
    assert.deepEqual(problems(rig), []);
    assert.equal(row(rig).blanks, 0);
    // Reading the channel is busy: no warning, and the next blank looks again.
    rig.refusals.set("fetchMessages", SLOW);
    for (let i = 0; i < 3; i++) ok(await messageWith(rig, "", {}, ada));
    assert.deepEqual(problems(rig), []);
    assert.equal(row(rig).blanks, 2);
    rig.refusals.delete("fetchMessages");
    // Nothing but blanks in the channel: the bot can't read messages here.
    rig.history.set(IDS.general, []);
    rig.addHistory(IDS.general, "", { user: bo });
    rig.addHistory(IDS.general, "bot says hello", { user: { id: IDS.cy, name: "Cy", bot: true } });
    ok(await messageWith(rig, "", {}, ada));
    assert.deepEqual(problems(rig), ["message-content"]);
  } finally { rig.close(); }
});

test("S6: counting by 2s: the copy says the number the count starts from", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["counting"]);
  const by2 = { ...files, "lib/counting/rules.ts": files["lib/counting/rules.ts"]!.replace("return current + 1;", "return current + 2;") };
  assert.match(by2["lib/counting/rules.ts"]!, /return current \+ 2;/);
  const { rig, intro } = await counting(by2);
  try {
    const posted = sends(intro)[0]!;
    assert.match(textOf(posted.message), /Count up from 2 here, one number a message\./);
    assert.match(textOf(posted.message), /The next number is \*\*2\*\*\./);
    assert.match(await statsText(rig), /Type 2 in <#\d+> to start\./);
    await count(rig, [["2", ada], ["4", bo]]);
    assert.equal(row(rig).current, 4);
    const wrong = await rig.message("5", { user: ada });
    assert.match(replyTexts(wrong)[0]!, /Ada said 5, but the next number was 6\. The count starts again\. The next number is \*\*2\*\*\./);
    const twice = (await count(rig, [["2", ada]]), await rig.message("4", { user: ada }));
    assert.match(replyTexts(twice)[0]!, /someone else has to count before you go again\. The count starts again\. The next number is \*\*2\*\*\./);
  } finally { rig.close(); }
});

test("nice: '2nd', '3am' and '10k' are talk; '1 number'; a 🏆 earned inside a look-back is given; a busy look-back calls nothing wrong", { skip, timeout: 60_000 }, async () => {
  assert.equal(parseCount("2nd"), null);
  assert.equal(parseCount("3am"), null);
  assert.equal(parseCount("10k"), null);
  assert.equal(parseCount("5 lol"), 5);
  assert.equal(parseCount("57!"), 57);
  assert.equal(parseCount("1,000"), 1000);
  const { rig } = await counting();
  try {
    await count(rig, [["1", cy]]);
    assert.match(await statsText(rig), /Cy · 1 number(\n|$)/);
    // A trophy: the bot missed 11 and 12, and 12 passes the best run of 11.
    const ten = rig.addHistory(IDS.general, "10", { user: ada });
    rig.addHistory(IDS.general, "11", { user: bo });
    rig.addHistory(IDS.general, "12", { user: cy });
    setRow(rig, "current = 10, best = 11, beaten = 0, last_user_id = ?, last_message_id = ?, looked_at = 0, last_at = ?", IDS.ada, ten.id, Date.now() - 60_000);
    assert.deepEqual(reactions(await rig.message("13", { user: ada })), ["🏆"]);
    assert.deepEqual([row(rig).current, row(rig).best], [13, 13]);
    // A look-back that can't be read (busy) neither counts nor calls the number wrong.
    setRow(rig, "looked_at = 0");
    rig.refusals.set("fetchMessages", SLOW);
    const unsure = await rig.message("40", { user: bo });
    ok(unsure);
    assert.deepEqual(reactions(unsure), []);
    assert.deepEqual(replyTexts(unsure), []);
    assert.equal(row(rig).current, 13);
    assert.equal(row(rig).looked_at, 0, "so the next number may look again at once");
    rig.refusals.delete("fetchMessages");
    assert.deepEqual(reactions(await rig.message("40", { user: bo })), ["❌"]);
  } finally { rig.close(); }
});

test("nice: the intro Discord said 'slow down' to is posted again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["counting"], pool);
  try {
    const panel = rig.lastMessageId(await rig.command("settings"));
    rig.refusals.set("send", SLOW);
    await rig.click("core:s:set:counting:channel", { messageId: panel, values: [IDS.general] });
    const timer = rig.query<{ key: string }>("select key from core_timers where module = 'counting' and kind = 'intro'");
    assert.deepEqual(timer.map(found => found.key), [IDS.general]);
    rig.refusals.delete("send");
    const again = ok(await rig.alarm());
    assert.match(textOf(sends(again)[0]!.message), /## Counting[\s\S]*The next number is \*\*1\*\*\./);
    assert.deepEqual(rig.query("select 1 from core_timers where module = 'counting' and kind = 'intro'"), []);
  } finally { rig.close(); }
});
