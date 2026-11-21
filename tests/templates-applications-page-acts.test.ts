import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { IDS, type TemplateRig, type Run } from "./template-harness.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { PRESETS, contentOf } from "../templates/lib/applications/positions.ts";
import { checkSetting } from "../templates/lib/core/settings.ts";
import { SETTINGS } from "../templates/lib/applications/settings.ts";
import {
  DAY, G, MEMBER, MODERATOR, OTHER_ROLE, ada, answerAll, appRow, apply, bo, checkpoint, compare, cy, discordDirectory, doneOf, fire, guildState,
  ok, onCard, pageAs, read, refused, said, sendIt, server, setModule, skip, twin, type Args
} from "./templates-applications-rig.ts";

const options = { skip, timeout: 240_000 };
const method = (rig: TemplateRig, name: string, args: Args) => pageAs(rig, "owner", "method", name, args);
const settings = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild=? and module='applications'", G)[0]!.value);

async function intake() {
  const s = await server({ giveRole: false });
  const { rig, panel, review } = s;
  rig.exec("insert into applications_positions (guild_id,id,give_roles) values (?,'staff',?)", G, JSON.stringify([MODERATOR]));
  setModule(rig, "applications", { reviewChannel: review, announceChannel: IDS.levels });
  const { thread } = await apply(rig, panel);
  const first = rig.runs.length;
  await answerAll(rig, thread);
  // Seven message events, then the Skip interaction.
  const messages = rig.runs.slice(first, -1);
  assert.equal(messages.length, 7);
  await sendIt(rig, thread);
  return { ...s, thread, messages, card: appRow(rig).review_message_id as string };
}
async function intakePair() {
  const pair = await twin(intake);
  const resetCard = checkpoint(pair.card.rig), resetPage = checkpoint(pair.page.rig);
  return { ...pair, reset() { resetCard(); resetPage(); } };
}
let starting: ReturnType<typeof intakePair> | undefined;
const shared = () => starting ??= intakePair();
test.after(async () => (await starting)?.close());

function publicReplies(runs: Run[]) {
  for (const run of runs) {
    ok(run);
    for (const a of run.actions) {
      if ("message" in a) assert.ok(!a.message.ephemeral, "private message from an answer or timer");
      if (a.type === "discord") assert.doesNotMatch(a.note, /direct message|\bDM(ed)?\b/i);
    }
    for (const c of run.calls.filter(c => c.method === "send" || c.method === "reply"))
      assert.ok(!c.args.some(a => a && typeof a === "object" && "ephemeral" in a && a.ephemeral));
  }
}

test("Card and page agree from application to deletion and obey Camel app rules", options, async () => {
  const twins = await shared(), { card: c, page: p } = twins;
  try {
    const both = async (id: string, name: string, args: Args, words: string, modal?: string, fields?: Record<string, string>) => {
      const run = await onCard(c.rig, c.review, appRow(c.rig).review_message_id, "applications:" + id, ada, { modal, fields });
      ok(run);
      const page = await method(p.rig, name, args);
      assert.equal(doneOf(page), words);
      compare(c.rig, p.rig);
      return page;
    };
    const d = (action: string, extra: Args = {}) => ({ app: 1, action, ...extra });
    await both("pings", "review", { action: "pings", on: false }, PAGE.done.pingsOff);
    await both("pings", "review", { action: "pings", on: true }, PAGE.done.pingsOn);
    await both("vote:1:up", "review", d("for"), PAGE.done.voted(true));
    await both("vote:1:down", "review", d("against"), PAGE.done.voted(false));
    await both("vote:1:down", "review", d("against"), PAGE.done.unvoted);
    await both("note:1", "review", d("note", { note: "Can cover Sundays." }), PAGE.done.note, "applications-note", { note: "Can cover Sundays." });
    await both("join:1", "review", d("join"), PAGE.done.joined);
    for (const s of [c, p]) {
      const run = await fire(s.rig, "remind");
      publicReplies([s.rig.runs[0]!, ...s.messages, run]);
      assert.ok(run.actions.some(a => a.type === "send" && a.channel === s.review));
      assert.equal(appRow(s.rig).reminded, 1);
    }
    compare(c.rig, p.rig);
    await both("interview:1", "decide", d("interview", { message: "Free on Sunday?" }), PAGE.done.interview("Bo"), "applications-message", { message: "Free on Sunday?" });
    for (const s of [c, p]) s.rig.refuseRoles.set(MODERATOR, "Missing Permissions");
    const accepted = await both("accept:1", "decide", d("accept", { message: "See you on Sunday!" }), PAGE.done.accepted("Bo") + " " + PAGE.roleRefused("Moderator"), "applications-message", { message: "See you on Sunday!" });
    assert.ok(accepted.actions.some(a => a.type === "send" && a.channel === IDS.levels));
    assert.ok(said(accepted).includes("See you on Sunday!"));
    for (const s of [c, p]) s.rig.refuseRoles.clear();
    await both("role:1", "decide", d("roles"), PAGE.done.roles);
    assert.deepEqual(JSON.parse(appRow(p.rig).given_roles), [MODERATOR]);
    await both("reopen:1", "decide", d("reopen"), PAGE.done.reopened("Bo"));
    await both("accept:1", "decide", d("accept"), PAGE.done.accepted("Bo"), "applications-message", {});
    assert.equal(appRow(p.rig).reason, "");
    await both("reopen:1", "decide", d("reopen"), PAGE.done.reopened("Bo"));
    for (const again of ["wait", "now", "never"]) {
      const reason = "Thanks for helping. We need weekend coverage this time.";
      await both("deny:1", "decide", d("deny", { reason, again }), PAGE.done.denied("Bo"), "applications-deny", { reason, again });
      assert.deepEqual([appRow(p.rig).reason, appRow(p.rig).reapply_at], [reason, again === "wait" ? null : again === "now" ? 0 : -1]);
      await both("reopen:1", "decide", d("reopen"), PAGE.done.reopened("Bo"));
    }
    for (const s of [c, p]) s.rig.exec("update applications_apps set review_message_id='',review_channel='' where guild_id=? and number=1", G);
    await both("repost", "review", { action: "repost" }, PAGE.done.posted(1));
    assert.ok(appRow(p.rig).review_message_id);
    const records = await c.rig.command("apply records", { member: bo.id });
    ok(records);
    ok(await c.rig.click("applications:rec-del-yes:" + bo.id, { messageId: c.rig.lastMessageId(records) }));
    assert.equal(doneOf(await method(p.rig, "review", d("forget"))), PAGE.done.forgot("Bo", 1));
    compare(c.rig, p.rig);
    for (const s of [c, p]) {
      assert.equal(appRow(s.rig), undefined);
      const forbidden = s.rig.runs.flatMap(r => r.calls.filter(call => ["dm", "kick", "ban"].includes(call.method)));
      assert.deepEqual(forbidden, []);
    }
  } finally { twins.reset(); }
});

test("Card and page enforce role order when reopening would undo a role change", options, async () => {
  const twins = await shared(), { card: c, page: p } = twins;
  const card = (action: string, user = ada) => onCard(c.rig, c.review, c.card, `applications:${action}:1`, user);
  const page = (action: string, user = ada) => pageAs(p.rig, user.id === ada.id ? "owner" : "manager", "method", "decide", { app: 1, action }, { user });
  const both = async (action: string, words: string, user = ada) => {
    ok(await card(action, user));
    assert.equal(doneOf(await page(action, user)), words);
    compare(c.rig, p.rig);
  };
  try {
    for (const { rig } of [c, p]) {
      setModule(rig, "core", { staffRoles: [MODERATOR] });
      rig.roles.set(cy.id, new Set([MODERATOR]));
      rig.inServer.set(G + ":" + cy.id, ["manageServer"]);
    }
    await both("accept", PAGE.done.accepted("Bo"));
    for (const { rig } of [c, p]) {
      assert.deepEqual(JSON.parse(appRow(rig).given_roles), [MODERATOR]);
      assert.deepEqual(rig.roles.get(bo.id), new Set([MODERATOR]));
    }
    const beforeCard = guildState(c.rig), beforePage = guildState(p.rig);
    const reply = await card("reopen", cy);
    ok(reply);
    assert.equal(said(reply), "You can only change the roles of members whose highest role is below yours.");
    assert.deepEqual(guildState(c.rig), beforeCard);
    assert.equal(refused(await page("reopen", cy)), PAGE.refusal.rank);
    assert.deepEqual(guildState(p.rig), beforePage);
    for (const { rig } of [c, p]) assert.deepEqual(rig.roles.get(bo.id), new Set([MODERATOR]));
    compare(c.rig, p.rig);

    await both("reopen", PAGE.done.reopened("Bo"));
    for (const { rig } of [c, p]) {
      assert.equal(appRow(rig).status, "waiting");
      assert.equal(rig.roles.get(bo.id)?.has(MODERATOR), false);
      // Bo gets Moderator independently. Denying his application leaves him at Cy's rank.
      rig.roles.set(bo.id, new Set([MODERATOR]));
    }
    await both("deny", PAGE.done.denied("Bo"));
    for (const { rig } of [c, p]) {
      const row = appRow(rig);
      assert.deepEqual([row.status, JSON.parse(row.given_roles), JSON.parse(row.taken_roles)], ["denied", [], []]);
    }
    await both("reopen", PAGE.done.reopened("Bo"), cy);
    for (const { rig } of [c, p]) {
      const row = appRow(rig);
      assert.deepEqual([row.status, row.reopened_by], ["waiting", cy.id]);
      assert.deepEqual(rig.roles.get(bo.id), new Set([MODERATOR]));
    }
  } finally { twins.reset(); }
});

test("Retrying AI notes queues a timer and produces the card's scores and summary", options, async () => {
  const twins = await shared(), { card: c, page: p } = twins;
  try {
    for (const side of [c, p]) side.rig.exec("update applications_apps set ai=? where guild_id=? and number=1", JSON.stringify({ state: "failed", why: "budget", fit: {}, flags: {} }), G);
    ok(await onCard(c.rig, c.review, c.card, "applications:reread:1", ada));
    assert.equal(doneOf(await method(p.rig, "review", { action: "ai", app: 1 })), PAGE.done.reading);
    assert.equal(JSON.parse(appRow(p.rig).ai).state, "reading");
    assert.deepEqual(p.rig.query("select key from core_timers where guild=? and module='applications' and kind='notes'", G), [{ key: "1" }]);
    publicReplies([await fire(p.rig, "notes")]);
    compare(c.rig, p.rig);
    assert.equal(JSON.parse(appRow(p.rig).ai).state, "done");
  } finally { twins.reset(); }
});

test("The card and page each delete 300 applications in at most 30 calls", options, async () => {
  const twins = await shared(), { card: c, page: p } = twins;
  try {
    const records = await c.rig.command("apply records", { member: bo.id });
    ok(records);
    const messageId = c.rig.lastMessageId(records);
    ok(await c.rig.click("applications:rec-del:" + bo.id, { messageId }));
    for (const { rig } of [c, p]) {
      // Bo has one waiting application with a reminder. Add 299 finished ones and one of Cy's to keep.
      const numbers = Array.from({ length: 300 }, (_, i) => i + 2);
      rig.exec(`insert into applications_apps (guild_id,number,position_id,position_name,user_id,user_name,status,questions,
        started_at,last_at,sent_at,decided_at,thread_id,review_channel,review_message_id)
        select ?,value,'staff','Staff',case when value=301 then ? else ? end,case when value=301 then 'Cy' else 'Bo' end,
        'accepted','[]',1,2,2,3,case when value%10=0 then '620000000000000' || value else '' end,?,
        case when value%20=0 then '630000000000000' || value else '' end from json_each(?)`, G, cy.id, bo.id, IDS.general, JSON.stringify(numbers));
      rig.exec(`insert into applications_answers (guild_id,number,question_id,text,at)
        select guild_id,number,'q1','Weekends',1 from applications_apps where guild_id=? and number>1`, G);
      rig.exec("insert into applications_votes select guild_id,number,?,1,2 from applications_apps where guild_id=?", ada.id, G);
      rig.exec("insert into applications_notes select guild_id,number,1,?,'Can cover Sundays.',2 from applications_apps where guild_id=?", ada.id, G);

      const run = rig === c.rig
        ? await rig.click("applications:rec-del-yes:" + bo.id, { messageId })
        : await method(rig, "review", { action: "forget", app: 1 });
      ok(run);
      if (rig === c.rig) assert.equal(said(run), COPY.deleted("Bo", 300));
      else assert.equal(doneOf(run), PAGE.done.forgot("Bo", 300));
      const calls = run.sql.length + run.calls.length;
      assert.ok(calls <= 30, `deleting 300 applications took ${calls} SQL and Discord calls`);
      for (const table of ["apps", "answers", "votes", "notes"]) {
        assert.deepEqual(rig.query(`select number from applications_${table} where guild_id=?`, G), [{ number: 301 }], table);
      }
      assert.deepEqual(rig.query("select key from core_timers where guild=? and module='applications' and kind='remind' and key='1'", G), []);
      assert.deepEqual(rig.query(`select kind,count(*) as n from core_queue where guild=? and module='applications'
        and kind in ('drop-thread','drop-card') group by kind order by kind`, G), [
        { kind: "drop-card", n: 16 }, { kind: "drop-thread", n: 31 },
      ]);
    }
  } finally { twins.reset(); }
});

test("A window left open by a second reviewer cannot overwrite a card decision", options, async () => {
  const twins = await shared(), { rig, card, review } = twins.card;
  try {
    assert.equal((await read(rig, "app", { app: 1 })).can_deny, true);
    ok(await onCard(rig, review, card, "applications:accept:1", cy));
    assert.equal(appRow(rig).decided_by, cy.id);
    const before = guildState(rig);
    assert.equal(refused(await method(rig, "decide", { app: 1, action: "deny", reason: "Late press" })), PAGE.refusal.decided("accepted", 0));
    assert.deepEqual(guildState(rig), before);
  } finally { twins.reset(); }
});

test("Position forms match the builder and reorder checks the exact question ids", options, async t => {
  const twins = await shared(), { card: c, page: p } = twins;
  for (const side of [c, p]) side.rig.exec("update applications_positions set give_roles='[]' where guild_id=? and id='staff'", G);
  discordDirectory(t, [c.review, p.review]);
  try {
    const menu = await c.rig.command("apply positions"); ok(menu);
    const builder = c.rig.lastMessageId(menu);
    type Form = Parameters<TemplateRig["click"]>[1];
    const change = async (id: string, args: Args, words: string, form: Form = {}) => {
      ok(await c.rig.click("applications:" + id, { messageId: builder, ...form }));
      assert.equal(doneOf(await method(p.rig, "position", args)), words);
      compare(c.rig, p.rig);
    };
    await change("new", { action: "new", preset: "helper" }, PAGE.done.made("Helper"), { modal: "applications-position", values: ["helper"], fields: {} });
    const position = "staff", pos = (action: string, fields: Args = {}) => ({ position, action, ...fields });
    const words = { name: "Night staff", description: "Help at night.", criteria: "Patient with new members." };
    await change("pos-edit:staff", pos("words", words), PAGE.done.savedOwn, { modal: "applications-position", fields: words });
    await change("toggle:staff", pos("open", { on: false }), PAGE.done.closed(words.name));
    await change("toggle:staff", pos("open", { on: true }), PAGE.done.opened(words.name));
    const rules: Args = {};
    for (const [id, key, value] of [["give", "applications_gives", MODERATOR], ["take", "applications_takes", MEMBER], ["need", "applications_needs", MEMBER],
    ["revs", "applications_reviewers", MODERATOR], ["rchan", "applications_reviewIn", IDS.spam], ["age", "minAccount", "30"], ["joined", "minMember", "7"]]) {
      rules[key] = id === "rchan" ? value : id === "age" || id === "joined" ? Number(value) : [value];
      await change(id + ":staff", pos("rules", rules), PAGE.done.saved, { values: [value] });
    }
    const q = { text: "Which shift?", kind: "one", help: "Pick a time.", good: "Can cover one.", choices: "Morning\nEvening" };
    await change("q-add:staff", pos("q-add", { text: q.text, kind: q.kind, help: q.help, good: q.good, applications_choices: ["Morning", "Evening"] }), PAGE.done.questionAdded, { modal: "applications-question", fields: q });
    await change("q-edit:staff:8", pos("q-edit", { question: "q9", text: "Which weekend shift?" }), PAGE.done.questionSaved, { modal: "applications-question", fields: { text: "Which weekend shift?" } });
    await change("q-opt:staff:8", pos("q-required", { question: "q9", on: false }), PAGE.done.required(false));
    await change("q-del:staff:8", pos("q-remove", { question: "q9" }), PAGE.done.questionRemoved);
    await change("undo-yes:staff", pos("undo"), PAGE.done.undone("Staff"));
    await change("remove-yes:p-helper", { position: "p-helper", action: "remove" }, PAGE.done.removed("Helper"));
    ok(await c.rig.command("apply post-panel", {}, { channel: IDS.levels }));
    assert.equal(doneOf(await method(p.rig, "position", { action: "panel", applications_panelChannel: IDS.levels })), PAGE.done.panel(false, true));
    compare(c.rig, p.rig);
    const ids = PRESETS.staff!.questions.map(q => q.id).reverse();
    assert.equal(doneOf(await method(p.rig, "reorder", { position, ids })), PAGE.done.order);
    assert.deepEqual((await read(p.rig, "setup", { position })).questions.map((q: { id: string }) => q.id), ids);
    const before = guildState(p.rig);
    for (const wrong of [ids.slice(1), [...ids, ids[0]], [...ids.slice(1), ids[1]], [...ids.slice(1), "absent"]]) {
      assert.equal(refused(await method(p.rig, "reorder", { position, ids: wrong })), PAGE.refusal.order);
      assert.deepEqual(guildState(p.rig), before);
    }
  } finally { twins.reset(); }
});

test("Settings forms match Discord settings and update permissions, missing cards and panels", options, async t => {
  const twins = await shared(), { card: c, page: p } = twins;
  discordDirectory(t, [c.review, p.review]);
  try {
    const menu = await c.rig.command("settings"); ok(menu);
    const messageId = c.rig.lastMessageId(menu);
    const set = async (key: string, value: string | string[] | boolean, how: "set" | "ask" | "flip") => {
      const form = how === "ask" ? { modal: SETTINGS[key as keyof typeof SETTINGS].kind === "duration" ? "core-value" : "core-text", fields: { value: String(value) } } : how === "set" ? { values: Array.isArray(value) ? value : [String(value)] } : {};
      const run = await c.rig.click(`core:s:${how}:applications:${key}`, { messageId, ...form }); ok(run);
      return run;
    };
    const save = async (args: Args) => {
      const run = await method(p.rig, "settings", args);
      assert.equal(doneOf(run), PAGE.done.saved);
      compare(c.rig, p.rig);
      return run;
    };
    await set("reviewerRoles", [MODERATOR], "set");
    const roles = await save({ part: "reviewing", applications_reviewChannel: p.review, applications_reviewerRoles: [MODERATOR] });
    assert.ok(roles.actions.some(a => a.type === "discord" && a.note.includes("Moderator") && a.note.includes(p.review)));
    for (const side of [c, p]) side.rig.exec("update applications_apps set review_channel='',review_message_id='' where guild_id=? and number=1", G);
    await set("reviewChannel", IDS.spam, "set");
    const repost = await save({ part: "reviewing", applications_reviewChannel: IDS.spam, applications_reviewerRoles: [MODERATOR] });
    assert.ok(repost.actions.some(a => a.type === "send" && a.channel === IDS.spam));
    await set("remindAfter", "2d", "ask"); await set("pingRole", MODERATOR, "set");
    await save({ part: "reviewing", applications_reviewChannel: IDS.spam, applications_reviewerRoles: [MODERATOR], applications_pingRole: MODERATOR, applications_remindAfter: 2 * DAY });
    await set("aiNotes", false, "flip"); await save({ part: "ai", aiNotes: false });
    await set("atOnce", "perPosition", "set"); await set("blockedRoles", [MEMBER], "set");
    await set("reapplyWait", "2d", "ask"); await set("timeToFinish", "3d", "ask");
    await save({ part: "applying", atOnce: "perPosition", applications_blockedRoles: [MEMBER], applications_reapplyWait: 2 * DAY, applications_timeToFinish: 3 * DAY });
    // Each Discord save refreshes the panel once. Compare one change per save on both sides.
    await set("panelTitle", "Weekend team", "ask");
    const edit = await save({ part: "panel", panelTitle: "Weekend team" });
    assert.ok(edit.actions.some(a => a.type === "edit" && a.messageId === p.panel));
    await set("panelText", "Apply for the weekend shift.", "ask"); await save({ part: "panel", panelText: "Apply for the weekend shift." });
    await set("announceText", "Welcome {name}!", "ask"); await set("announceChannel", IDS.general, "set");
    await save({ part: "welcome", announceText: "Welcome {name}!", applications_announceChannel: IDS.general });
    await set("keepAnswers", "14d", "ask"); await save({ part: "keeping", applications_keepAnswers: 14 * DAY });
    const before = guildState(p.rig);
    const checked = checkSetting({ id: "applications", title: "Applications", settings: SETTINGS }, "timeToFinish", 0);
    assert.ok(!checked.ok);
    assert.equal(refused(await method(p.rig, "settings", { part: "applying", atOnce: "one", applications_timeToFinish: 0 })), checked.words);
    assert.deepEqual(guildState(p.rig), before);
    assert.equal(settings(p.rig).atOnce, "perPosition");
  } finally { twins.reset(); }
});

test("Reposting skips existing cards and reaches later missing cards", options, async () => {
  const twins = await shared(), { rig, review } = twins.card;
  try {
    rig.exec(`insert into applications_apps (guild_id,number,position_id,position_name,user_id,user_name,status,questions,started_at,last_at,sent_at)
      values (?,2,'staff','Staff',?,'Cy','waiting','[]',1,2,2)`, G, cy.id);
    assert.equal(doneOf(await method(rig, "review", { action: "repost" })), PAGE.done.posted(1));
    assert.equal(appRow(rig, 2).review_channel, review);
    assert.ok(appRow(rig, 2).review_message_id);
  } finally { twins.reset(); }
});

test("Each role problem is refused in the builder's and the page's own words", options, async t => {
  const { files } = await assembleTemplate(["applications"]);
  // A bound role is the only answer needed from the adjacent Roblox module here.
  files["bot.ts"] = botTs(["applications", "roblox"], true);
  files["lib/roblox/index.ts"] = `import { defineModule } from "../core/index.ts";
    export default defineModule({ id:"roblox", title:"Roblox", api:()=>({
      boundRoles:async()=>["${MEMBER}"], ranksFromDiscord:async()=>false
    }) });`;
  const twins = await twin(() => server({ files })), { card: c, page: p } = twins;
  discordDirectory(t, [c.review, p.review]);
  try {
    const menu = await c.rig.command("apply positions");
    ok(menu);
    const before = guildState(p.rig);
    for (const [role, pageWords, cardWords] of [
      [G, PAGE.refusal.everyone, COPY.everyoneRole],
      [IDS.roleC, PAGE.refusal.managed("Integration"), COPY.managedRole(`<@&${IDS.roleC}>`)],
      [MEMBER, PAGE.refusal.roblox("Member"), COPY.robloxRole(`<@&${MEMBER}>`)],
      [MODERATOR, PAGE.refusal.above("Moderator"), COPY.roleAboveBot(`<@&${MODERATOR}>`)],
    ]) {
      if (role === MODERATOR) for (const side of [c, p]) side.rig.botRole = { id: IDS.roleA, name: "bot", position: 2 };
      const card = await c.rig.click("applications:give:staff", { messageId: c.rig.lastMessageId(menu), values: [role] });
      ok(card);
      assert.equal(said(card), cardWords);
      assert.equal(refused(await method(p.rig, "position", { action: "rules", position: "staff", applications_gives: [role] })), pageWords);
      assert.deepEqual(guildState(p.rig), before);
      compare(c.rig, p.rig);
    }
  } finally { twins.close(); }
});

test("Position rules reject foreign roles before saving and use at most three role lists per save", options, async t => {
  const twins = await shared(), { rig } = twins.card;
  rig.exec("update applications_positions set give_roles='[]' where guild_id=? and id='staff'", G);
  discordDirectory(t);
  try {
    const args = {
      action: "rules", position: "staff", applications_gives: [MODERATOR], applications_takes: [MEMBER],
      applications_needs: [MODERATOR], applications_reviewers: [MEMBER], applications_reviewIn: IDS.spam
    };
    const before = guildState(rig);
    const foreign = await method(rig, "position", { ...args, applications_reviewers: [MEMBER, OTHER_ROLE] });
    assert.equal(refused(foreign), PAGE.refusal.roleGone);
    assert.deepEqual(guildState(rig), before);
    const saved = await method(rig, "position", args);
    assert.equal(doneOf(saved), PAGE.done.saved);
    assert.deepEqual(saved.calls.filter(c => c.method === "listChannels").map(c => c.args[0]), [G]);
    const changed = await method(rig, "position", args);
    assert.equal(doneOf(changed), PAGE.done.nothing);
    assert.deepEqual(changed.calls.filter(c => ["listRoles", "listChannels"].includes(c.method)), []);
    // A deleted reviewer role and a hidden channel can stay while another rule changes.
    const oldRole = "451000000000000099", oldChannel = "251000000000000099";
    rig.exec("update applications_positions set reviewer_roles=?,review_channel=? where guild_id=? and id='staff'", JSON.stringify([oldRole]), oldChannel, G);
    const retained = await method(rig, "position", {
      ...args, applications_reviewers: [oldRole], applications_reviewIn: oldChannel, minMember: 7,
    });
    assert.equal(doneOf(retained), PAGE.done.saved);
    assert.deepEqual(retained.calls.filter(c => c.method === "listChannels"), []);
    const position = (await read(rig, "setup", { position: "staff" })).position;
    assert.deepEqual([position.reviewers, position.review_in, position.min_member], [[oldRole], oldChannel, 7]);
    for (const run of [saved, retained]) {
      const reads = run.calls.filter(c => c.method === "listRoles");
      assert.ok(reads.length <= 3, `read roles ${reads.length} times`);
      for (const call of reads) assert.deepEqual(call.args, [G]);
    }
  } finally { twins.reset(); }
});

test("Needs and Reviewers refuse newly added @everyone and take a bot's or an integration's role, on the card and page", options, async t => {
  const twins = await shared(), { card: c, page: p } = twins;
  discordDirectory(t);
  try {
    const menu = await c.rig.command("apply positions");
    ok(menu);
    const messageId = c.rig.lastMessageId(menu);
    const cardBefore = guildState(c.rig), pageBefore = guildState(p.rig);
    for (const [select, field] of [["need", "applications_needs"], ["revs", "applications_reviewers"]]) {
      const card = await c.rig.click(`applications:${select}:staff`, { messageId, values: [G] });
      ok(card);
      assert.equal(said(card), COPY.everyoneRule);
      assert.equal(refused(await method(p.rig, "position", { action: "rules", position: "staff", [field]: [G] })), PAGE.refusal.everyoneRule);
      assert.deepEqual(guildState(c.rig), cardBefore);
      assert.deepEqual(guildState(p.rig), pageBefore);
    }
    // A bot's or an integration's role (Server Booster, Twitch Subscriber) is a fine role to apply or review with.
    const needs = [IDS.roleC, MEMBER], reviewers = [IDS.roleC, MODERATOR];
    ok(await c.rig.click("applications:need:staff", { messageId, values: needs }));
    ok(await c.rig.click("applications:revs:staff", { messageId, values: reviewers }));
    assert.equal(doneOf(await method(p.rig, "position", {
      action: "rules", position: "staff", applications_needs: needs, applications_reviewers: reviewers,
    })), PAGE.done.saved);
    for (const { rig } of [c, p]) {
      const { position } = await read(rig, "setup", { position: "staff" });
      assert.deepEqual([position.needs, position.reviewers], [needs, reviewers]);
    }
    // Ids already kept stay as they were, even @everyone from before the check: only the ones a save adds are checked.
    const kept = JSON.stringify([G, IDS.roleC]);
    for (const { rig } of [c, p]) {
      rig.exec("update applications_positions set required_roles=?, reviewer_roles=? where guild_id=? and id='staff'", kept, kept, G);
    }
    const withMember = [G, IDS.roleC, MEMBER];
    ok(await c.rig.click("applications:need:staff", { messageId, values: withMember }));
    assert.equal(doneOf(await method(p.rig, "position", {
      action: "rules", position: "staff", applications_needs: withMember, applications_reviewers: [G, IDS.roleC], minMember: 7,
    })), PAGE.done.saved);
    for (const { rig } of [c, p]) {
      const { position } = await read(rig, "setup", { position: "staff" });
      assert.deepEqual([position.needs, position.reviewers], [withMember, [G, IDS.roleC]]);
    }
  } finally { twins.reset(); }
});

test("/apply records' Post again refuses a timed-out reviewer, as the page does", options, async t => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    await sendIt(rig, thread);
    // The review card was lost: /apply records offers Post again. Cy reviews (General's staff role).
    rig.exec("update applications_apps set review_message_id = '' where guild_id = ? and number = 1", G);
    const records = await rig.command("apply records", {}, { user: cy });
    ok(records);
    const host = RecordingDiscordHost.prototype, get = host.fetchMember;
    t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, user: string) {
      const member = await get.call(this, guild, user);
      return user === cy.id && member ? { ...member, timedOutUntil: Date.now() + DAY } : member;
    });
    const before = guildState(rig);
    const repost = await rig.click("applications:repost", { messageId: rig.lastMessageId(records), user: cy });
    ok(repost);
    assert.equal(said(repost), COPY.timedOut);
    assert.deepEqual(repost.actions.filter(a => a.type === "send"), []);
    assert.deepEqual([guildState(rig), appRow(rig, 1).review_message_id], [before, ""]);
  } finally { rig.close(); }
});

test("The review channel the bot made follows who reviews, in and out, from the setup card and the page; a busy Discord follows by timer", options, async t => {
  const { rig, posted, review } = await server();
  discordDirectory(t, [review]);
  try {
    const card = rig.lastMessageId(posted), made = rig.query<{ made_channel: string }>("select made_channel from applications_state where guild_id = ?", G)[0]!.made_channel;
    assert.equal(made, review, "post-panel made the review channel, for General's staff role");
    const perms = (run: Run) => run.calls.filter(call => call.method === "setPermissions").map(call => [call.args[0], (call.args[1] as { role?: string }).role, call.args[2] === null ? "out" : "in"]);
    const pick = (values: string[]) => rig.click("applications:setup-reviewers", { messageId: card, values, user: ada });
    const member = await pick([MEMBER]);
    ok(member);
    assert.deepEqual(perms(member), [[made, MEMBER, "in"], [made, IDS.roleA, "out"]]);
    const moderator = await pick([MODERATOR]);
    ok(moderator);
    assert.deepEqual(perms(moderator), [[made, MODERATOR, "in"], [made, MEMBER, "out"]]);
    // Emptied on the page: General's staff roles review again, so they're let back in.
    const emptied = await pageAs(rig, "owner", "method", "settings", { part: "reviewing", applications_reviewerRoles: [], applications_reviewChannel: review });
    assert.equal(doneOf(emptied), PAGE.done.saved);
    assert.deepEqual(perms(emptied), [[made, IDS.roleA, "in"], [made, MODERATOR, "out"]]);
    // Busy: the change is kept, and the channel follows by the `sync` timer.
    rig.refusals.set("setPermissions", "slow down: a bot can make 200 Discord actions per 10 s");
    const busy = await pick([MEMBER]);
    ok(busy);
    assert.deepEqual(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild=? and module='applications'", G)[0]!.value).reviewerRoles, [MEMBER]);
    assert.equal(rig.query("select key from core_timers where module = 'applications' and kind = 'sync'").length, 1);
    rig.refusals.delete("setPermissions");
    const later = await fire(rig, "sync");
    assert.deepEqual(perms(later), [[made, MEMBER, "in"], [made, IDS.roleA, "out"]]);
  } finally { rig.close(); }
});

test("The setup card's Who reviews saves Reviewer roles as /settings checks them: never @everyone or a bot's or an integration's", options, async t => {
  const { rig, posted } = await server();
  discordDirectory(t);
  try {
    const card = rig.lastMessageId(posted);
    const saved = () => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild=? and module='applications'", G)[0]?.value ?? "{}").reviewerRoles ?? null;
    const kept = saved();
    for (const role of [G, IDS.roleC]) {
      const picked = await rig.click("applications:setup-reviewers", { messageId: card, values: [role], user: ada });
      ok(picked);
      assert.match(said(picked), /Reviewer roles takes up to \d+ roles of this server\./);
      assert.deepEqual(saved(), kept, role);
    }
    ok(await rig.click("applications:setup-reviewers", { messageId: card, values: [MODERATOR], user: ada }));
    assert.deepEqual(saved(), [MODERATOR]);
  } finally { rig.close(); }
});

test("Roles it takes away refuse @everyone and a bot's or an integration's role on the card and page", options, async t => {
  const twins = await shared(), { card: c, page: p } = twins;
  discordDirectory(t);
  try {
    const menu = await c.rig.command("apply positions");
    ok(menu);
    const messageId = c.rig.lastMessageId(menu);
    const cardBefore = guildState(c.rig), pageBefore = guildState(p.rig);
    for (const [role, cardWords, pageWords] of [
      [G, COPY.everyoneRole, PAGE.refusal.everyone],
      [IDS.roleC, COPY.managedRole(`<@&${IDS.roleC}>`), PAGE.refusal.managed("Integration")],
    ]) {
      const card = await c.rig.click("applications:take:staff", { messageId, values: [role] });
      ok(card);
      assert.equal(said(card), cardWords);
      assert.equal(refused(await method(p.rig, "position", { action: "rules", position: "staff", applications_takes: [role] })), pageWords);
      assert.deepEqual(guildState(c.rig), cardBefore);
      assert.deepEqual(guildState(p.rig), pageBefore);
    }
    ok(await c.rig.click("applications:take:staff", { messageId, values: [MEMBER] }));
    assert.equal(doneOf(await method(p.rig, "position", { action: "rules", position: "staff", applications_takes: [MEMBER] })), PAGE.done.saved);
    for (const { rig } of [c, p]) assert.deepEqual((await read(rig, "setup", { position: "staff" })).position.takes, [MEMBER]);
  } finally { twins.reset(); }
});

test("A new question counts line breaks toward the 1,000-character choice limit", options, async () => {
  const twins = await shared(), { rig } = twins.page;
  try {
    const choices = Array.from({ length: 10 }, (_, i) => String(i).padEnd(i === 9 ? 92 : 100, "x"));
    const add = () => method(rig, "position", { action: "q-add", position: "staff", text: "Which shift?", kind: "one", applications_choices: choices });
    const before = guildState(rig);
    assert.equal(choices.join("\n").length, 1001);
    assert.equal(refused(await add()), PAGE.refusal.badChoices);
    assert.deepEqual(guildState(rig), before);
    choices[9] = choices[9]!.slice(0, -1);
    assert.equal(doneOf(await add()), PAGE.done.questionAdded);
    assert.deepEqual((await read(rig, "setup", { position: "staff" })).questions.at(-1).choices, choices);
  } finally { twins.reset(); }
});

test("Review and setup refusals return plain page words and preserve the stored rows", options, async t => {
  const twins = await shared(), { rig, review } = twins.card;
  discordDirectory(t, [review]);
  try {
    const r = PAGE.refusal;
    const no = async (name: string, args: Args, words: string, person: "owner" | "manager" = "owner") => {
      const before = guildState(rig);
      assert.equal(refused(await pageAs(rig, person, "method", name, args)), words, JSON.stringify(args));
      assert.deepEqual(guildState(rig), before);
    };
    for (const [name, args, words] of [
      ["decide", { action: "deny", app: 999 }, r.gone], ["review", { action: "note", app: 999 }, r.gone],
      ["review", { action: "for" }, r.reload], ["review", { action: "pings" }, r.reload], ["position", { action: "panel" }, r.reload],
      ["position", { action: "open", position: "staff" }, r.reload], ["position", { action: "q-required", position: "staff", question: "q1" }, r.reload],
      ["settings", { part: "ai" }, r.reload], ["review", { action: "note", app: 1, note: "  " }, r.writeNote],
      ["review", { action: "ai", app: 1 }, r.notesThere], ["review", { action: "repost" }, r.allCards],
      ["decide", { action: "roles", app: 1 }, r.noRoles], ["decide", { action: "reopen", app: 1 }, r.cantReopen],
      ["position", { action: "remove", position: "gone" }, r.positionGone], ["reorder", { position: "gone", ids: [] }, r.positionGone],
      ["reorder", { position: "staff", ids: [] }, r.order], ["position", { action: "new", preset: "blank" }, r.needsName],
      ["position", { action: "undo", position: "staff" }, r.unchanged("Staff")],
      ["position", { action: "q-add", position: "staff" }, r.needsWords],
      ["position", { action: "q-edit", position: "staff", question: "q1", kind: "one", applications_choices: ["Only one"] }, r.badChoices],
      ["position", { action: "q-edit", position: "staff", question: "gone" }, r.questionGone],
    ] as Array<[string, Args, string]>) await no(name, args, words);
    for (const name of ["decide", "review"]) await no(name, { app: 1, action: name === "decide" ? "deny" : "for" }, r.reviewer("Staff"), "manager");
    for (const args of [{ action: "repost" }, { action: "pings", on: true }]) await no("review", args, r.notReviewer, "manager");
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    setModule(rig, "applications", { reviewChannel: review, reviewerRoles: [IDS.roleC] });
    await no("decide", { action: "accept", app: 1 }, r.own, "manager");
    await no("review", { action: "note", app: 1, note: "Hello" }, r.own, "manager");
    // On someone else's application Bo reviews here, but has no staff role.
    rig.exec("update applications_apps set user_id=?,user_name='Cy' where guild_id=? and number=1", cy.id, G);
    await no("review", { action: "forget", app: 1 }, r.notStaff, "manager");
    rig.exec("update applications_apps set status='interview' where guild_id=? and number=1", G);
    await no("decide", { action: "interview", app: 1 }, r.notWaiting);
    rig.exec("update applications_apps set status='withdrawn',decided_at=? where guild_id=? and number=1", Date.now(), G);
    await no("review", { action: "note", app: 1, note: "Too late" }, r.noteGone);
    await no("review", { action: "join", app: 1 }, r.noThread);
    await no("review", { action: "against", app: 1 }, r.decided("withdrawn", 0));
    rig.refusals.set("listRoles", "Missing Access");
    await no("position", { action: "rules", position: "staff", applications_needs: [MEMBER] }, r.discord);
    rig.refusals.clear();
    rig.refuse.set(IDS.levels, "Missing Permissions");
    await no("position", { action: "panel", applications_panelChannel: IDS.levels }, r.panel);
    rig.refuse.clear();
    const custom = { ...contentOf(PRESETS.helper!), questions: Array.from({ length: 25 }, (_, i) => ({ id: "q" + i, text: "Question " + i, kind: "long" })) };
    rig.exec("insert into applications_positions (guild_id,id,custom) values (?,'helper',?)", G, JSON.stringify(custom));
    await no("position", { action: "q-add", position: "helper", text: "One more?" }, r.questionsFull("Helper"));
    await no("position", { action: "undo", position: "helper" }, r.notCode("Helper"));
    for (let i = 0; i < 23; i++) rig.exec("insert into applications_positions (guild_id,id,custom) values (?,?,?)", G, "helper-" + i, JSON.stringify(custom));
    await no("position", { action: "new", preset: "helper" }, r.full);
    // A setting which passes validation but fails to persist takes the method's storage refusal.
    rig.exec("create trigger fail_setting before update on core_settings when new.module='applications' begin select raise(abort,'write refused'); end");
    try { await no("settings", { part: "ai", aiNotes: false }, r.setting(SETTINGS.aiNotes.label)); }
    finally { rig.exec("drop trigger fail_setting"); }
  } finally { twins.reset(); }
});

test("A stale Give the role again button confirms the roles, clears the problem and redraws the card", options, async () => {
  const twins = await shared(), { rig, card, review } = twins.card;
  try {
    ok(await onCard(rig, review, card, "applications:accept:1", cy));
    const accepted = appRow(rig);
    assert.equal(accepted.status, "accepted");
    assert.deepEqual(JSON.parse(accepted.failed_roles), []);
    rig.exec("insert into core_problems (guild,module,purpose,failures,kind,detail,at) values (?,'applications','roles',1,'other',?,?)",
      G, COPY.roleProblem("Moderator"), Date.now());
    const retry = await method(rig, "decide", { action: "roles", app: 1 });
    assert.equal(doneOf(retry), PAGE.done.roles);
    assert.deepEqual(retry.calls.filter(c => c.method === "addRole" || c.method === "removeRole"), []);
    assert.ok(retry.actions.some(a => a.type === "edit" && a.messageId === card && a.channel === review));
    assert.deepEqual(rig.query("select purpose from core_problems where guild=? and module='applications' and purpose='roles'", G), []);
    const after = appRow(rig);
    assert.deepEqual([after.given_roles, after.taken_roles, after.failed_roles], [accepted.given_roles, accepted.taken_roles, accepted.failed_roles]);
  } finally { twins.reset(); }
});
