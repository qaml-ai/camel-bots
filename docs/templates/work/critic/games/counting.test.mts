// Critic round 1 (games): counting. B3, a refused (busy) ✅ reaction undoes the count, so the next right number is
// called a mistake; S, a number the look-back already counted is judged again when its own event arrives (a reply to
// the bot overtakes plain messages), and breaks the count. Run from the module's worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a04c72e7464297089";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const reactions = (run: any) => run.calls.filter((c: any) => c.method === "react").map((c: any) => c.args[2] ?? c.args[0]);
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const row = (rig: any) => rig.query("select current, last_user_id, last_message_id, saves from counting_channels where guild_id = ? and channel_id = ?", IDS.guildA, IDS.general)[0];
async function counting() {
  const rig = await TemplateRig.start(["counting"], pool);
  const panel = await rig.command("settings");
  await rig.click("core:s:set:counting:channel", { messageId: rig.lastMessageId(panel), values: [IDS.general] });
  return rig;
}

test("B3: a rate-capped ✅ undoes Ada's 4; Bo's right 5 then breaks the count", { timeout: 60_000 }, async () => {
  const rig = await counting();
  try {
    for (const [text, user] of [["1", ada], ["2", bo], ["3", cy]] as const) await rig.message(text, { user });
    rig.refusals.set("react", "slow down: this bot made 200 Discord actions in 10 seconds");
    const four = await rig.message("4", { user: ada });
    console.log("ADA'S 4:", JSON.stringify({ ok: four.outcome.ok, logs: four.logs.slice(-2) }), "row after:", JSON.stringify(row(rig)));
    assert.equal(row(rig).current, 3, "Ada's 4 was counted, then undone with the reaction's failure");
    rig.refusals.delete("react");
    const five = await rig.message("5", { user: bo });
    console.log("BO'S 5:", reactions(five), replies(five));
    assert.deepEqual(reactions(five), ["❌"]);
    assert.match(replies(five)[0]!, /Bo said 5, but the next number was 4/);
  } finally { rig.close(); }
});

test("S: the look-back counts Bo's queued 11 for a reply's 12; Bo's own 11 then arrives and breaks the count", { timeout: 60_000 }, async () => {
  const rig = await counting();
  try {
    const ten = rig.addHistory(IDS.general, "10", { user: ada });
    rig.addHistory(IDS.general, "11", { user: bo }); // sent, but waiting in the background lane
    rig.exec("insert into counting_channels (guild_id, channel_id, current, last_user_id, last_name, last_message_id, last_at, best, beaten) values (?, ?, 10, ?, 'Ada', ?, ?, 10, 1) on conflict do update set current = 10, last_user_id = excluded.last_user_id, last_message_id = excluded.last_message_id, last_at = excluded.last_at",
      IDS.guildA, IDS.general, IDS.ada, ten.id, Date.now() - 60_000);
    // Cy replies to the bot with 12: addressed, so it runs before Bo's plain 11.
    const twelve = await rig.message("12", { user: cy, mentionsBot: true });
    console.log("CY'S 12:", reactions(twelve), replies(twelve), JSON.stringify(row(rig)));
    assert.equal(row(rig).current, 12);
    // Bo's 11 is delivered now (in production with its older id): judged again, as a wrong number.
    const eleven = await rig.message("11", { user: bo });
    console.log("BO'S 11, LATE:", reactions(eleven), replies(eleven));
    assert.deepEqual(reactions(eleven), ["❌"]);
    assert.equal(row(rig).current, 0, "the count was reset by a number that had already counted");
  } finally { rig.close(); }
});
