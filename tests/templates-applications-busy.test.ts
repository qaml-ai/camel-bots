// A busy Discord after an applications event changed Discord undoes nothing Discord kept (the check before ruling 54's
// report): a reply after Accept on the review card, and Send's own Discord reads, which come before its first change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { G, answerAll, apply, appRow, bo, cy, discordDirectory, ok, onCard, sendIt, sentApplication, server, skip } from "./templates-applications-rig.ts";

const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
const options = { skip, timeout: 240_000 };

test("Accept on the review card: a busy reply after the decision keeps it (the row agrees with the roles, thread and card)", options, async t => {
  const { rig, card, review } = await sentApplication();
  discordDirectory(t, [review]);
  try {
    rig.refusals.set("reply", BUSY);
    const accept = await onCard(rig, review, card, "applications:accept:1", cy);
    rig.refusals.delete("reply");
    ok(accept);
    const row = appRow(rig);
    assert.deepEqual([row.status, row.decided_by], ["accepted", cy.id]);
  } finally { rig.close(); }
});

test("Send: a busy Discord read happens before any change, so the check card keeps its Send button and Send works again", options, async t => {
  const { rig, panel, review } = await server();
  discordDirectory(t, [review]);
  try {
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    rig.refusals.set("fetchMember", BUSY);
    const busy = await rig.click("applications:send:1", { messageId: appRow(rig).check_message_id, channel: thread, user: bo });
    rig.refusals.delete("fetchMember");
    // Nothing in Discord changed: no edit of the check card, no "Sent!" in the thread.
    assert.deepEqual(busy.actions.filter(action => action.type === "edit" || action.type === "send"), []);
    assert.equal(appRow(rig).status, "drafting");
    await sendIt(rig, thread);
    const row = appRow(rig);
    assert.equal(row.status, "waiting");
    assert.ok(row.review_message_id);
    assert.equal(rig.query("select 1 from applications_apps where guild_id = ? and status = 'waiting'", G).length, 1);
  } finally { rig.close(); }
});
