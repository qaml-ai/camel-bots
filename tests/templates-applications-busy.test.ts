// A busy Discord after an applications event changed Discord undoes nothing Discord kept (the check before ruling 54's
// report): a reply after Accept on the review card, and Send's own Discord reads, which come before its first change.
// Then ruling 57: Reopen keeps a role on record until Discord took it back, and says so, on the card and the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { G, MEMBER, ada, answerAll, apply, appRow, bo, cy, discordDirectory, doneOf, ok, onCard, pageAs, read, said, sendIt, sentApplication, server, skip } from "./templates-applications-rig.ts";

const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
const options = { skip, timeout: 240_000 };

for (const storage of ["server", "bot"] as const) test(`Reopen keeps a role it couldn't take back on record, with a problem line, on the card and the page (${storage})`, options, async t => {
  const { files, modules } = await assembleTemplate(["applications"]);
  files["bot.ts"] = botTs(modules, true, storage);
  const { rig, card, review } = await sentApplication({ files });
  discordDirectory(t, [review]);
  try {
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MEMBER]), G);
    const given = () => JSON.parse(appRow(rig).given_roles) as string[];
    const line = async () => ((await read(rig, "overview")).problems as Array<{ id: string; text: string }>).find(problem => problem.id === "roles-back:1")?.text;
    const page = (action: string) => pageAs(rig, "owner", "method", "decide", { app: 1, action });
    const words = PAGE.problem.reopenRoles("Bo", "Member", "", "Member");
    ok(await onCard(rig, review, card, "applications:accept:1", ada));
    assert.deepEqual([given(), rig.roles.get(bo.id)?.has(MEMBER)], [[MEMBER], true]);
    // The card: Discord refuses to take Member back. It stays on record, and the reply and the page say so.
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    const reopened = await onCard(rig, review, card, "applications:reopen:1", ada);
    rig.refuseRoles.clear();
    ok(reopened);
    const reply = reopened.actions.find(action => action.type === "reply");
    assert.ok(said(reopened).includes(`${COPY.reopenedDone} ${COPY.reopenRolesProblem(`<@${bo.id}>`, `<@&${MEMBER}>`, "", `<@&${MEMBER}>`)}`), said(reopened));
    assert.ok(reply);
    assert.deepEqual([appRow(rig).status, given(), rig.roles.get(bo.id)?.has(MEMBER), await line()], ["waiting", [MEMBER], true, words]);
    // Accepted again (the page): Member is theirs by right, still on record, and the problem is over.
    assert.equal(doneOf(await page("accept")), PAGE.done.accepted("Bo"));
    assert.deepEqual([given(), await line()], [[MEMBER], undefined]);
    // The page's Reopen, refused the same way: the same record and line, and its answer says so.
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    const pageReopen = await page("reopen");
    rig.refuseRoles.clear();
    assert.equal(doneOf(pageReopen), `${PAGE.done.reopened("Bo")} ${words}`);
    assert.deepEqual([given(), await line()], [[MEMBER], words]);
    // Denied, it's still on record, so a Reopen tries again; this time Discord takes it back and the line goes.
    assert.equal(doneOf(await page("deny")), PAGE.done.denied("Bo"));
    assert.deepEqual(given(), [MEMBER]);
    ok(await onCard(rig, review, card, "applications:reopen:1", ada));
    assert.deepEqual([given(), rig.roles.get(bo.id)?.has(MEMBER), await line()], [[], false, undefined]);
  } finally { rig.close(); }
});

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
