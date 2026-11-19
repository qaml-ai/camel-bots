// A busy Discord after an applications event changed Discord undoes nothing Discord kept (the check before ruling 54's
// report): a reply after Accept on the review card, and Send's own Discord reads, which come before its first change.
// Then ruling 57: Reopen keeps a role on record until Discord took it back, and says so, on the card and the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { G, MEMBER, MODERATOR, ada, answerAll, apply, appRow, bo, cy, dee, discordDirectory, doneOf, ok, onCard, pageAs, read, said, sendIt, sentApplication, server, skip } from "./templates-applications-rig.ts";

const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
const options = { skip, timeout: 240_000 };

test("Ruling 59: the setup card failing to redraw after Who reviews changed the channel keeps the change and says so; picking it again changes nothing twice", options, async t => {
  const { rig, posted, review } = await server();
  discordDirectory(t, [review]);
  try {
    const card = rig.lastMessageId(posted);
    const perms = (run: { calls: Array<{ method: string; args: unknown[] }> }) => run.calls.filter(call => call.method === "setPermissions").length;
    const pick = () => rig.click("applications:setup-reviewers", { messageId: card, values: [MEMBER], user: ada });
    rig.refusals.set("edit", "Unknown Message (10008)");
    const first = await pick();
    rig.refusals.delete("edit");
    ok(first);
    assert.equal(perms(first), 2);
    assert.ok(said(first).includes(COPY.setupSaved), said(first));
    const again = await pick();
    ok(again);
    assert.equal(perms(again), 0);
  } finally { rig.close(); }
});

test("Ruling 59: apply post-panel's answer failing after the channel was made keeps it, so running it again makes no second channel", options, async t => {
  const { rig } = await server();
  discordDirectory(t);
  try {
    rig.exec("update core_settings set value = json_remove(value, '$.reviewChannel') where guild = ? and module = 'applications'", G);
    rig.exec("delete from applications_state");
    rig.refusals.set("reply", "Unknown interaction (10062)");
    const first = await rig.command("apply post-panel", {}, { user: ada, permissions: ["manageServer"] });
    rig.refusals.delete("reply");
    ok(first);
    assert.equal(first.calls.filter(call => call.method === "createChannel").length, 1);
    const again = await rig.command("apply post-panel", {}, { user: ada, permissions: ["manageServer"] });
    ok(again);
    assert.equal(again.calls.filter(call => call.method === "createChannel").length, 0);
  } finally { rig.close(); }
});

const rolesBack = async (rig: Parameters<typeof appRow>[0]) => ((await read(rig, "overview")).problems as Array<{ id: string; text: string }>).filter(problem => problem.id.startsWith("roles-back"));

test("Ruling 64: the roles-back line is one for the module, naming each member; Delete their records takes them off it", options, async t => {
  const { rig, review, panel } = await sentApplication();
  discordDirectory(t, [review]);
  try {
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MEMBER]), G);
    // Dee applies too (application 2); both are accepted, and both Reopens can't take Member back.
    const second = await apply(rig, panel, dee);
    await answerAll(rig, second.thread, dee, 2);
    await sendIt(rig, second.thread, dee, 2);
    for (const n of [1, 2]) ok(await pageAs(rig, "owner", "method", "decide", { app: n, action: "accept" }));
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    for (const n of [1, 2]) ok(await pageAs(rig, "owner", "method", "decide", { app: n, action: "reopen" }));
    rig.refuseRoles.clear();
    const both = await rolesBack(rig);
    assert.equal(both.length, 1, JSON.stringify(both));
    assert.deepEqual([both[0]!.id, /\bBo\b/.test(both[0]!.text), /\bDee\b/.test(both[0]!.text)], ["roles-back", true, true]);
    // Delete Bo's records: the line names Dee alone.
    ok(await pageAs(rig, "owner", "method", "review", { app: 1, action: "forget" }));
    assert.deepEqual((await rolesBack(rig)).map(problem => problem.text), [PAGE.problem.reopenRoles("Dee", "Member", "", "Member")]);
    ok(await pageAs(rig, "owner", "method", "review", { app: 2, action: "forget" }));
    assert.deepEqual([await rolesBack(rig), rig.query("select purpose from core_problems where module = 'applications' and purpose like 'roles-back%'")], [[], []]);

  } finally { rig.close(); }
});

test("Ruling 71: applications:decided names only the roles this Accept gives, never a kept one (Roblox ranks from it)", options, async t => {
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  on: { "applications:decided": (data, ctx, core) => { core.log("heard gaveRoles=" + data.gaveRoles.join(",")); } },
});`;
  const { files, modules } = await assembleTemplate(["applications"]);
  const { rig, card, review } = await sentApplication({ files: { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"], true) } });
  discordDirectory(t, [review]);
  try {
    const heard = (run: { logs: string[] }) => run.logs.filter(line => line.includes("heard gaveRoles=")).map(line => line.slice(line.indexOf("heard ")));
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MEMBER]), G);
    const first = await onCard(rig, review, card, "applications:accept:1", ada);
    ok(first);
    assert.deepEqual(heard(first), [`heard gaveRoles=${MEMBER}`]);
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    ok(await onCard(rig, review, card, "applications:reopen:1", ada));
    rig.refuseRoles.clear();
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MODERATOR]), G);
    const second = await onCard(rig, review, card, "applications:accept:1", ada);
    ok(second);
    assert.deepEqual([heard(second), JSON.parse(appRow(rig).outcome).kept], [[`heard gaveRoles=${MODERATOR}`], [MEMBER]]);
  } finally { rig.close(); }
});

test("Ruling 71: Delete their records drops the member from the roles-back line's kept words, after a Recheck cleared the line too", options, async t => {
  const { rig, card, review } = await sentApplication();
  discordDirectory(t, [review]);
  try {
    const words = () => JSON.parse(rig.query<{ value: string }>("select value from kv where key = ?", `applications:problem-words:${G}`)[0]?.value ?? "{}") as Record<string, string>;
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MEMBER]), G);
    ok(await onCard(rig, review, card, "applications:accept:1", ada));
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    ok(await onCard(rig, review, card, "applications:reopen:1", ada));
    rig.refuseRoles.clear();
    assert.match(words()["roles-back"] ?? "", /\bBo\b/);
    ok(await rig.click("core:s:recheck:applications:roles-back", { messageId: card, user: ada, permissions: ["manageServer"] }));
    assert.deepEqual(await rolesBack(rig), []);
    ok(await pageAs(rig, "owner", "method", "review", { app: 1, action: "forget" }));
    assert.equal("roles-back" in words(), false);
  } finally { rig.close(); }
});

test("Ruling 65: Accept keeps on record a kept role the position no longer gives, and its line stays", options, async t => {
  const { rig, card, review } = await sentApplication();
  discordDirectory(t, [review]);
  try {
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MEMBER]), G);
    ok(await onCard(rig, review, card, "applications:accept:1", ada));
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    ok(await onCard(rig, review, card, "applications:reopen:1", ada));
    rig.refuseRoles.clear();
    // The position gives Moderator now; Accept again.
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MODERATOR]), G);
    ok(await pageAs(rig, "owner", "method", "decide", { app: 1, action: "accept" }));
    const row = appRow(rig);
    assert.deepEqual([JSON.parse(row.given_roles), JSON.parse(row.outcome).kept, rig.roles.get(bo.id)?.has(MEMBER)], [[MODERATOR, MEMBER], [MEMBER], true]);
    assert.deepEqual((await rolesBack(rig)).map(problem => problem.text), [PAGE.problem.reopenRoles("Bo", "Member", "", "Member")]);
    // A Reopen that works takes both back, and the line goes.
    ok(await onCard(rig, review, card, "applications:reopen:1", ada));
    assert.deepEqual([JSON.parse(appRow(rig).given_roles), rig.roles.get(bo.id)?.has(MEMBER), await rolesBack(rig)], [[], false, []]);
  } finally { rig.close(); }
});

for (const storage of ["server", "bot"] as const) test(`Reopen keeps a role it couldn't take back on record, with a problem line, on the card and the page (${storage})`, options, async t => {
  const { files, modules } = await assembleTemplate(["applications"]);
  files["bot.ts"] = botTs(modules, true, storage);
  const { rig, card, review } = await sentApplication({ files });
  discordDirectory(t, [review]);
  try {
    rig.exec("update applications_positions set give_roles = ? where guild_id = ? and id = 'staff'", JSON.stringify([MEMBER]), G);
    const given = () => JSON.parse(appRow(rig).given_roles) as string[];
    const line = async () => ((await read(rig, "overview")).problems as Array<{ id: string; text: string }>).find(problem => problem.id === "roles-back")?.text;
    const page = (action: string) => pageAs(rig, "owner", "method", "decide", { app: 1, action });
    ok(await onCard(rig, review, card, "applications:accept:1", ada));
    assert.deepEqual([given(), rig.roles.get(bo.id)?.has(MEMBER)], [[MEMBER], true]);
    // The card: Discord refuses to take Member back. It stays on record, and the reply and the page say so.
    rig.refuseRoles.set(MEMBER, "Missing Permissions");
    const reopened = await onCard(rig, review, card, "applications:reopen:1", ada);
    rig.refuseRoles.clear();
    ok(reopened);
    assert.deepEqual([appRow(rig).status, given(), rig.roles.get(bo.id)?.has(MEMBER)], ["waiting", [MEMBER], true]);
    const words = PAGE.problem.reopenRoles("Bo", "Member", "", "Member");
    assert.ok(said(reopened).includes(`${COPY.reopenedDone} ${COPY.reopenRolesProblem(`<@${bo.id}>`, `<@&${MEMBER}>`, "", `<@&${MEMBER}>`)}`), said(reopened));
    assert.equal(await line(), words);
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
