// Trivia, round 1, the smaller fixes: ids that never come back, the stats card, the question cap, a round started from a
// timer, stickers, the sweep's limits, the command budget, and the copy. The busy AI is in -busy, the busy posts in -posts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS, TemplateRig, components, lastMessage, textOf } from "./template-harness.ts";
import { ada, bo, cy, ok, reply, replies, roundRow, startRound } from "./templates-games-rig.ts";
import { planImport } from "../templates/lib/trivia/staff.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
void [ada, bo, cy, replies, roundRow, startRound, planImport, components, lastMessage, textOf, ok];

const addOwn = (rig: TemplateRig, fields: Record<string, string>, messageId: string) => rig.click("trivia:q:add", { modal: "trivia-add", fields, messageId });
const ownIds = (rig: TemplateRig) => rig.query<{ id: number }>("select id from trivia_questions where guild_id = ? and source = 'own' order by id", IDS.guildA).map(row => row.id);

test("S1: a removed question's id never comes back, so a corrected question plays; its benched, report and seen rows go with it", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    const card = await rig.command("trivia questions");
    const messageId = rig.lastMessageId(card);
    assert.match(reply(await addOwn(rig, { question: "Who founded this server?", answer: "Mochi" }, messageId)), /Added question 1\./);
    assert.match(reply(await addOwn(rig, { question: "What is our mascot?", answer: "A camel" }, messageId)), /Added question 2\./);
    // Question 2 is reported (two people), benched, seen by a round, then staff press Remove it.
    for (const user of [bo.id, cy.id]) rig.exec("insert into trivia_reports (guild_id, qkey, user_id, reason, at) values (?, 'q:2', ?, '', 0)", IDS.guildA, user);
    rig.exec("insert into trivia_benched (guild_id, qkey, state) values (?, 'q:2', 'benched')", IDS.guildA);
    rig.exec("insert into trivia_seen (guild_id, qkey, at) values (?, 'q:2', 1)", IDS.guildA);
    await rig.click("trivia:q:drop:q:2", { messageId });
    assert.deepEqual(ownIds(rig), [1]);
    for (const table of ["trivia_benched", "trivia_reports", "trivia_seen"]) assert.deepEqual(rig.query(`select 1 from ${table} where qkey = 'q:2'`), [], table);
    // The corrected question is a new one with a new id, and it plays.
    assert.match(reply(await addOwn(rig, { question: "What is our mascot called?", answer: "A camel" }, messageId)), /Added question 3\./);
    assert.deepEqual(ownIds(rig), [1, 3]);
    await rig.command("trivia play", { category: "own", mode: "typed" });
    assert.deepEqual(rig.query<{ qkey: string }>("select qkey from trivia_round_questions order by qkey").map(row => row.qkey), ["q:1", "q:3"]);
    await rig.command("trivia stop");
    // Remove from the list's select: the same.
    const select = await rig.command("trivia questions");
    await rig.click("trivia:q:remove:0", { values: ["3"], messageId: rig.lastMessageId(select) });
    assert.match(reply(await addOwn(rig, { question: "What is our mascot's name?", answer: "Hump" }, messageId)), /Added question 4\./);
    assert.deepEqual(ownIds(rig), [1, 4]);
  } finally { rig.close(); }
});
