// Refused replies leave room under Replies a day, so raising it from the page lets the character answer at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE, SAY } from "../templates/lib/character/copy.ts";
import { utcDay } from "../templates/lib/character/store.ts";
import { IDS, textOf, type TemplateRig } from "./template-harness.ts";
import { act, characterRig, ok, options, read, ready } from "./templates-character-page-rig.ts";

const replies = (rig: TemplateRig) => rig.queryIn<{ replies: number }>(IDS.guildA,
  "select replies from character_servers where guild_id = ?", IDS.guildA)[0]!.replies;
const capToday = (rig: TemplateRig) => rig.execIn(IDS.guildA,
  "insert into character_servers (guild_id, day, replies) values (?, ?, 20) on conflict (guild_id) do update set day = excluded.day, replies = excluded.replies",
  IDS.guildA, utcDay(Date.now()));

test("five messages past the server's cap keep 20 / 20; raising Replies a day to 25 lets the next message answer", options, async () => {
  const rig = await characterRig("server");
  try {
    await ready(rig);
    ok(await act(rig, "set", { character_chatChannels: [IDS.levels], dailyReplies: 20, starter: false }));
    capToday(rig);
    for (let n = 0; n < 5; n++) {
      const run = await rig.message(`Hello again ${n}`, { channel: IDS.levels });
      ok(run);
      assert.deepEqual(run.agentSends, []);
      assert.equal(replies(rig), 20);
    }
    const capped = await read(rig, "overview");
    assert.deepEqual([capped.state, capped.replies_today, capped.replies_cap], [PAGE.restingHere, 20, 20]);
    const saved = await act(rig, "set", { dailyReplies: 25 });
    ok(saved);
    assert.deepEqual(saved.outcome.result, { done: PAGE.saved });
    const answered = await rig.message("Hello once more", { channel: IDS.levels });
    ok(answered);
    assert.equal(answered.agentSends.length, 1);
    assert.equal(replies(rig), 21);
    const awake = await read(rig, "overview");
    assert.deepEqual([awake.state, awake.replies_today, awake.replies_cap], [PAGE.ready, 21, 25]);
  } finally { rig.close(); }
});

test("say gives back replies stopped by the server cap or an immediate send refusal", options, async () => {
  const rig = await characterRig("server");
  try {
    await ready(rig);
    ok(await act(rig, "set", { dailyReplies: 20, starter: false }));
    capToday(rig);
    for (let n = 0; n < 3; n++) {
      const run = await rig.command("chat say", { what: "Welcome everyone" });
      ok(run);
      assert.deepEqual(run.agentSends, []);
      assert.equal(replies(rig), 20);
    }
    ok(await act(rig, "set", { dailyReplies: 25 }));
    for (const refusal of ["The bot can't post in this channel", "This bot's AI isn't available: today's AI budget is used up."]) {
      rig.refusals.set("agent.send", refusal);
      const run = await rig.command("chat say", { what: "Welcome everyone" });
      ok(run);
      assert.deepEqual(run.agentSends, []);
      assert.equal(replies(rig), 20);
      const reply = run.actions.find(action => action.type === "reply");
      assert.ok(reply?.type === "reply");
      if (refusal.includes("can't post")) assert.equal(textOf(reply.message), SAY.sayRefused);
      else assert.ok(textOf(reply.message).startsWith(SAY.sayResting.split("{time}")[0]!));
    }
  } finally { rig.close(); }
});
