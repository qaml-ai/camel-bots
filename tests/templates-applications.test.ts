// The applications template (templates/lib/applications/): docs/templates/applications.md section 13's scenarios, run
// through the real runtime with tests/template-harness.ts. Ada owns the server; Bo and Cy are members; Dee has Manage
// Server but isn't the owner. Cy holds role A, the General page's staff role. Staff gives role B unless said otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { DecisionItem, FetchedMessage } from "../src/types.ts";
import { COPY } from "../templates/lib/applications/copy.ts";
import { BUNDLE_BUDGET, bundleSize, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const DAY = 86_400_000;
const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
const dee: Person = { id: "300000000000000004", name: "Dee" };
const G = IDS.guildA;
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error} ${run.logs.join(" | ")}`);
const notes = (run: Run) => run.actions.flatMap(action => (action.type === "discord" ? [action.note] : []));
/** Everything a run said (replies, sends, edits), joined. */
const said = (run: Run) => run.actions.map(action => ("message" in action ? textOf(action.message) : "")).join("\n");
const sentTo = (run: Run, channel: string) => run.actions.filter(action => action.type === "send" && action.channel === channel);
const sentId = (run: Run, channel: string) => {
  const sent = sentTo(run, channel)[0];
  assert.ok(sent?.type === "send", `nothing sent to ${channel}: ${said(run)}`);
  return sent.id;
};
function made(run: Run, what: "thread" | "channel"): string {
  const found = run.actions.find(action => action.type === "discord" && action.note.startsWith(`Made a private ${what}`));
  assert.ok(found?.type === "discord" && found.id, `no ${what} made: ${notes(run).join(" | ")} ${said(run)}`);
  return found.id;
}
type Row = Record<string, any>;
const appRow = (rig: TemplateRig, number = 1): Row => rig.query("select * from applications_apps where guild_id = ? and number = ?", G, number)[0]!;
const answersOf = (rig: TemplateRig, number = 1) =>
  Object.fromEntries(rig.query<{ question_id: string; text: string }>("select question_id, text from applications_answers where guild_id = ? and number = ?", G, number).map(row => [row.question_id, row.text]));
const setModule = (rig: TemplateRig, module: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", G, module, JSON.stringify(values));
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; due: number }>("select key, due from core_timers where module = 'applications' and kind = ?", kind);

/** Run the timers of `kind` now (only those: the rest stay in the future). */
async function fire(rig: TemplateRig, kind: string): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'applications' and kind = ?", Date.now() - 1_000, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run);
  return run;
}

/** ctx.decide answering by question: `pick(id, state)` or the defaults (no flags, notAnswer 0.01, scores 2, overall 3). */
function decideWith(rig: TemplateRig, pick: (id: string, state: unknown) => number | undefined = () => undefined, asked: DecisionItem[] = []) {
  rig.decide = async request => {
    const one = (item: DecisionItem) => {
      asked.push(item);
      return {
        answers: Object.fromEntries(Object.entries(item.questions).map(([id, question]) => [id, question.type === "score"
          ? { type: "score" as const, score: pick(id, item.state) ?? (id === "overall" ? 3 : 2), confidence: 0.9, probabilities: [] }
          : { type: "noul" as const, noul: pick(id, item.state) ?? 0.01 }])),
      };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}

/** A server with the panel posted by `poster` in #general: the rig, the panel's id, the review channel the bot made. */
async function server(options: { staffRole?: boolean; giveRole?: boolean; poster?: Person; files?: Record<string, string> } = {}) {
  const rig = await TemplateRig.start(options.files ?? ["applications"], pool);
  ok(await rig.message("hello")); // the first event makes the tables
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
  if (options.staffRole !== false) setModule(rig, "core", { staffRoles: [IDS.roleA] });
  if (options.giveRole !== false) rig.exec("insert into applications_positions (guild_id, id, give_roles, min_account_days) values (?, 'staff', ?, 7)", G, JSON.stringify([IDS.roleB]));
  decideWith(rig);
  rig.ai = async () => ({ text: "Bo has run a server before and is free most evenings. He answers calmly." });
  const posted = await rig.command("apply post-panel", {}, { user: options.poster ?? ada, permissions: ["manageServer"] });
  ok(posted);
  const review = made(posted, "channel");
  return { rig, posted, panel: sentId(posted, IDS.general), review };
}

async function apply(rig: TemplateRig, panel: string, user: Person = bo, position = "staff") {
  rig.exec("delete from core_cooldowns");
  const run = await rig.click(`applications:apply:${position}`, { messageId: panel, user });
  ok(run);
  return { run, thread: made(run, "thread") };
}

const say = (rig: TemplateRig, thread: string, text: string, user: Person = bo, options: { replyTo?: string } = {}) => rig.message(text, { channel: thread, user, ...options });

/** The Staff preset's answers, typed (the picks as their words): question 8 (optional) is left for Skip. */
const STAFF_ANSWERS = [
  "I love this community and want to help", "I ran a small server for a year and helped people there every week.", "7 to 15", "UTC+2",
  "I warn them first, then time them out if it goes on, and tell the other staff.", "I move it to a ticket, stay neutral and calm everyone down.", "Yes",
];

/** Bo answers every Staff question and skips the last: the check card is up. */
async function answerAll(rig: TemplateRig, thread: string, user: Person = bo, number = 1): Promise<Run> {
  for (const text of STAFF_ANSWERS) ok(await say(rig, thread, text, user));
  const run = await rig.click(`applications:skip:${number}:7`, { channel: thread, user });
  ok(run);
  return run;
}

async function sendIt(rig: TemplateRig, thread: string, user: Person = bo, number = 1): Promise<Run> {
  const run = await rig.click(`applications:send:${number}`, { messageId: appRow(rig, number).check_message_id, channel: thread, user });
  ok(run);
  return run;
}

/** Bo applied for Staff and sent it: the card is in the review channel. */
async function sentApplication(options: Parameters<typeof server>[0] = {}) {
  const made = await server(options);
  const { thread } = await apply(made.rig, made.panel);
  await answerAll(made.rig, thread);
  const send = await sendIt(made.rig, thread);
  return { ...made, thread, send, card: appRow(made.rig).review_message_id as string };
}

/** A review card's button or form, by a reviewer (Cy by default). */
const onCard = (rig: TemplateRig, review: string, card: string, customId: string, user: Person = cy, form: { modal?: string; fields?: Record<string, string> } = {}) =>
  rig.click(customId, { messageId: card, channel: review, user, ...form });

/** The bot's files with positions.ts's DEFAULT_POSITIONS changed (camel-builder editing the code). */
async function withPositions(edit: (source: string) => string): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["applications"]);
  const path = "lib/applications/positions.ts";
  return { ...files, [path]: edit(files[path]!) };
}
const HELPER = `  { ...PRESETS.helper!, id: "helper", open: true },\n];`;

// ---------------------------------------------------------------------------------------------------------------------

test("applications checks clean, alone and with tickets, moderation and leveling; sizes and times", { skip, timeout: 180_000 }, async () => {
  const core = (await bundleSize([], pool)).bytes;
  for (const ids of [["applications"], ["moderation", "leveling", "tickets", "applications"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual(checked.problems, [], ids.join(" + "));
    assert.deepEqual(checked.warnings, [], ids.join(" + "));
    // "all" is the default: compose leaves it out unless every module with a message handler asks for "addressed".
    assert.notEqual(checked.manifest?.messageEvents, "addressed");
    assert.ok(checked.commands!.characters < 8_000);
    console.log(JSON.stringify({ template: ids.join(" + "), bundleBytes: checked.bundleBytes, own: ids.length === 1 ? checked.bundleBytes - core : undefined, target: BUNDLE_BUDGET.target("applications"), ceiling: BUNDLE_BUDGET.module("applications"), typecheckMs: checked.typecheckMs, commands: checked.commands }));
  }
});

// Setup and panel ------------------------------------------------------------------------------------------------------

test("1. the panel with no setup: a private review channel for the staff role, Ada on the ping list, the setup card", { skip, timeout: 60_000 }, async () => {
  const { rig, posted, panel, review } = await server({ giveRole: false });
  try {
    const shown = (sentTo(posted, IDS.general)[0] as { message: unknown }).message;
    assert.match(textOf(shown), /📝 Join the team/);
    assert.match(textOf(shown), /🛡️ Staff/);
    assert.ok(components(shown).some(found => found.customId === "applications:apply:staff"));
    assert.ok(panel);
    assert.ok(notes(posted).some(note => note.includes("#staff-applications") && note.includes(`role ${IDS.roleA}`)), notes(posted).join(" | "));
    assert.equal(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'applications'", G)[0]!.value).reviewChannel, review);
    assert.deepEqual(rig.query("select user_id from applications_pings"), [{ user_id: IDS.ada }]);
    const card = textOf(lastMessage(posted));
    assert.match(card, /The panel is up/);
    assert.match(card, /I made it just now, and only the staff can see it\. I'll ping you for each one\./);
    assert.match(card, /\*\*Staff\*\* is open with 8 questions\. Accepted members get no role yet/);
  } finally { rig.close(); }
});

test("2. the first poster reviews until roles are set; picking reviewer roles lets them in", { skip, timeout: 60_000 }, async () => {
  const { rig, posted, panel, review } = await server({ staffRole: false, poster: dee });
  try {
    assert.ok(notes(posted).some(note => note.includes("#staff-applications") && note.includes("Dee")), notes(posted).join(" | "));
    assert.equal(rig.query<{ setup_by: string }>("select setup_by from applications_state")[0]!.setup_by, dee.id);
    assert.match(textOf(lastMessage(posted)), /Only you and the owner can review for now/);
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    await sendIt(rig, thread);
    const card = appRow(rig).review_message_id;
    const setupCard = rig.lastMessageId(posted);
    // The setup card is Manage Server's, and Dee is not the owner: the click carries the permission the command did. The
    // role is one of the test server's (Member): Who reviews checks Reviewer roles as /settings does.
    const member = "100000000000000012";
    const picked = await rig.click("applications:setup-reviewers", { messageId: setupCard, values: [member], user: dee, permissions: ["manageServer"] });
    ok(picked);
    assert.ok(notes(picked).some(note => note.includes("role Member") && note.includes(`permissions in channel ${review}: allowed view, send, history`)), notes(picked).join(" | "));
    const refused = await onCard(rig, review, card, "applications:accept:1", dee, { modal: "applications-message", fields: {} });
    assert.match(said(refused), /Only reviewers can do that\. Nothing was changed\./);
    assert.equal(appRow(rig).status, "waiting");
  } finally { rig.close(); }
});

test("2b. the first poster can accept while no roles are set, only while they still have Manage Server", { skip, timeout: 60_000 }, async () => {
  const { rig, panel, review } = await server({ staffRole: false, poster: dee });
  try {
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    await sendIt(rig, thread);
    const card = appRow(rig).review_message_id;
    // Discord's word, read fresh at the press: Manage Server taken away since the panel went up.
    rig.inServer.set(`${G}:${dee.id}`, []);
    const refused = await onCard(rig, review, card, "applications:accept:1", dee, { modal: "applications-message", fields: {} });
    assert.match(said(refused), /Only reviewers can do that\. Nothing was changed\./);
    assert.equal(appRow(rig).status, "waiting");
    rig.inServer.set(`${G}:${dee.id}`, ["manageServer"]);
    const accepted = await onCard(rig, review, card, "applications:accept:1", dee, { modal: "applications-message", fields: {} });
    ok(accepted);
    assert.equal(appRow(rig).status, "accepted");
  } finally { rig.close(); }
});

test("3. a stale panel is re-rendered after an Apply click (the code added Helper)", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    await rig.update(await withPositions(source => source.replace(/\n\];\n\n\/\*\* A position's words/, `\n${HELPER}\n\n/** A position's words`)));
    const { run } = await apply(rig, panel);
    const edit = run.actions.find(action => action.type === "edit" && action.messageId === panel);
    assert.ok(edit?.type === "edit", said(run));
    assert.match(textOf(edit.message), /🙋 Helper/);
  } finally { rig.close(); }
});

// Answering ------------------------------------------------------------------------------------------------------------

test("4. Apply opens a private thread with the intro and question 1", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { run, thread } = await apply(rig, panel);
    assert.ok(notes(run).some(note => note.startsWith("Made a private thread “Staff · Bo” in") && note.includes("for Bo")), notes(run).join(" | "));
    const posted = sentTo(run, thread).map(action => textOf((action as { message: unknown }).message)).join("\n");
    assert.match(posted, /🛡️ Staff application/);
    assert.match(posted, /Question 1 of 8/);
    assert.match(posted, /Why do you want to join the staff team\?/);
    assert.match(said(run), new RegExp(`Your application is ready in <#${thread}>`));
    const row = appRow(rig);
    assert.equal(row.status, "drafting");
    assert.equal(row.step, 0);
    assert.equal(row.user_id, IDS.bo);
  } finally { rig.close(); }
});

test("5. answers advance; someone else typing in the thread stores nothing", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    const answered = await say(rig, thread, "I love this community and want to help");
    ok(answered);
    console.log(JSON.stringify({ queriesPerAnswer: answered.sql.length, discordCalls: answered.calls.map(call => call.method) }));
    assert.deepEqual(answersOf(rig), { q1: "I love this community and want to help" });
    assert.ok(rig.query("select message_id from applications_answers")[0]!.message_id);
    assert.match(said(answered), /Question 2 of 8/);
    const other = await say(rig, thread, "hi Bo!", cy);
    ok(other);
    assert.equal(other.actions.length, 0);
    assert.deepEqual(Object.keys(answersOf(rig)), ["q1"]);
  } finally { rig.close(); }
});

test("6. Pick one shows the choice in green, and pressing another changes it", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, "I love this community and want to help"));
    const asked = await say(rig, thread, "I ran a small server for a year and helped people there every week.");
    const question3 = sentId(asked, thread);
    const picked = await rig.click("applications:pick:1:2:2", { messageId: question3, channel: thread, user: bo });
    ok(picked);
    assert.equal(answersOf(rig).q3, "7 to 15");
    const edit = picked.actions.find(action => action.type === "edit" && action.messageId === question3);
    assert.ok(edit?.type === "edit");
    assert.equal(components(edit.message).find(found => found.label === "7 to 15")?.style, "success");
    assert.match(said(picked), /Question 4 of 8/);
    const changed = await rig.click("applications:pick:1:2:1", { messageId: question3, channel: thread, user: bo });
    assert.equal(answersOf(rig).q3, "3 to 7");
    assert.match(said(changed), /Changed your answer to question 3\./);
    assert.equal(appRow(rig).step, 3);
  } finally { rig.close(); }
});

test("7. a short answer over 200 characters is refused and the step stays", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    for (const text of STAFF_ANSWERS.slice(0, 3)) ok(await say(rig, thread, text));
    const long = await say(rig, thread, "x".repeat(250));
    assert.match(said(long), /That's a bit long for this one/);
    assert.equal(appRow(rig).step, 3);
  } finally { rig.close(); }
});

test("8. a reply to an earlier question changes that answer, with a ✅", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, STAFF_ANSWERS[0]!));
    const second = await say(rig, thread, STAFF_ANSWERS[1]!);
    for (const text of STAFF_ANSWERS.slice(2, 4)) ok(await say(rig, thread, text));
    const question2 = Object.entries(JSON.parse(appRow(rig).question_messages) as Record<string, number>).find(([, i]) => i === 1)![0];
    assert.ok(second);
    const reply = await say(rig, thread, "I ran a 200-member server", bo, { replyTo: question2 });
    ok(reply);
    assert.equal(answersOf(rig).q2, "I ran a 200-member server");
    assert.ok(reply.actions.some(action => action.type === "react" && action.emoji === "✅"));
    assert.equal(sentTo(reply, thread).length, 0);
    assert.equal(appRow(rig).step, 4);
  } finally { rig.close(); }
});

test("9. edits are picked up at the check card and at Send; an edit after Send changes nothing", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, STAFF_ANSWERS[0]!));
    const saved = rig.query<{ message_id: string; at: number }>("select message_id, at from applications_answers where question_id = 'q1'")[0]!;
    const edited = (content: string, at: number): FetchedMessage => ({ id: saved.message_id, content, at: saved.at, editedAt: at, author: { id: IDS.bo, name: "Bo", avatar: "", bot: false } });
    rig.history.set(thread, [edited("I want to help new members", saved.at + 5_000)]);
    for (const text of STAFF_ANSWERS.slice(1)) ok(await say(rig, thread, text));
    const check = await rig.click("applications:skip:1:7", { channel: thread, user: bo });
    assert.match(said(check), /I want to help new members/);
    await sendIt(rig, thread);
    assert.equal(answersOf(rig).q1, "I want to help new members");
    rig.history.set(thread, [edited("Something else", Date.now() + 60_000)]);
    ok(await onCard(rig, appRow(rig).review_channel, appRow(rig).review_message_id, "applications:vote:1:up"));
    assert.equal(answersOf(rig).q1, "I want to help new members");
  } finally { rig.close(); }
});

test("10. a non-answer is held, never lost: Save it as my answer, a second try, a failing AI", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const asked = decideWith(rig, (id, state) => (id === "notAnswer" && JSON.stringify(state).includes("brb") ? 0.95 : undefined));
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, STAFF_ANSWERS[0]!));
    const held = await say(rig, thread, "brb");
    assert.match(said(held), /I didn't save that as your answer to question 2/);
    assert.equal(answersOf(rig).q2, undefined);
    const kept = await rig.click("applications:keep:1:1", { channel: thread, user: bo, messageId: rig.lastMessageId(held) });
    ok(kept);
    assert.equal(answersOf(rig).q2, "brb");
    // Again, on question 3's turn being a text one: a hold, then the same message saved without asking.
    rig.exec("delete from applications_answers where question_id = 'q2'");
    rig.exec("update applications_apps set step = 1");
    ok(await say(rig, thread, "brb"));
    const before = asked.length;
    ok(await say(rig, thread, "brb"));
    assert.equal(answersOf(rig).q2, "brb");
    assert.equal(asked.length, before, "no decide call for the second try");
    // The AI failing saves it at once.
    rig.exec("delete from applications_answers where question_id = 'q2'");
    rig.exec("update applications_apps set step = 1, held = null");
    rig.decide = async () => { throw new Error("the AI service is down"); };
    ok(await say(rig, thread, "brb"));
    assert.equal(answersOf(rig).q2, "brb");
  } finally { rig.close(); }
});

test("11. Skip on the optional question stores nothing and shows the check card", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    const check = await answerAll(rig, thread);
    assert.equal(answersOf(rig).q8, undefined);
    assert.match(said(check), /Check your answers/);
    assert.match(said(check), /Skipped/);
    assert.ok(appRow(rig).check_message_id);
  } finally { rig.close(); }
});

test("12. Change an answer from the check card asks it again, then shows the check card again", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    const first = appRow(rig).check_message_id;
    const asked = await rig.click("applications:change:1", { messageId: first, values: ["1"], channel: thread, user: bo });
    assert.match(said(asked), /Changing your answer/);
    const answered = await say(rig, thread, "I helped run a gaming server for two years.");
    assert.equal(answersOf(rig).q2, "I helped run a gaming server for two years.");
    assert.match(said(answered), /Check your answers/);
    assert.notEqual(appRow(rig).check_message_id, first);
  } finally { rig.close(); }
});

// Sending, pings and waiting -------------------------------------------------------------------------------------------

test("13. Send posts the card in staff-applications, pinging the list; the thread says it was sent; a reminder is set", { skip, timeout: 60_000 }, async () => {
  const { rig, review, send, thread } = await sentApplication();
  try {
    const row = appRow(rig);
    assert.equal(row.status, "waiting");
    const card = sentTo(send, review)[0] as { message: unknown };
    const text = textOf(card.message);
    assert.match(text, /I love this community and want to help/);
    assert.match(text, /UTC\+2/);
    assert.match(text, /No votes yet\./);
    for (const label of ["Accept", "Deny", "Interview", "Join thread"]) assert.ok(components(card.message).some(found => found.label === label), label);
    assert.match(text, new RegExp(`🔔 Pinged <@${IDS.ada}>\\.`));
    assert.match(textOf(sentTo(send, thread).map(action => (action as { message: unknown }).message)), /✅ Sent! The staff will read it soon/);
    const [remind] = timers(rig, "remind");
    assert.ok(remind && Math.abs(remind.due - (Date.now() + 3 * DAY)) < 60_000);
  } finally { rig.close(); }
});

test("14. Ping me puts a reviewer on the list (the next card pings both); a non-reviewer is refused", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, panel } = await sentApplication();
  try {
    const pressed = await onCard(rig, review, card, "applications:pings");
    assert.match(said(pressed), /You'll be pinged for new applications\./);
    assert.deepEqual(rig.query("select user_id from applications_pings order by user_id").map(row => row.user_id), [IDS.ada, IDS.cy]);
    const refused = await onCard(rig, review, card, "applications:pings", bo);
    assert.match(said(refused), /Only reviewers can do that\. Nothing was changed\./);
    // A second application (another member, as a fresh id) pings Ada and Cy.
    const eve: Person = { id: "300000000000000005", name: "Eve" };
    const { thread } = await apply(rig, panel, eve);
    await answerAll(rig, thread, eve, 2);
    const send = await sendIt(rig, thread, eve, 2);
    assert.match(said(send), new RegExp(`Pinged <@${IDS.ada}> and <@${IDS.cy}>`));
  } finally { rig.close(); }
});

test("15. one reminder after 3 days, none after a decision", { skip, timeout: 60_000 }, async () => {
  const { rig, review } = await sentApplication();
  try {
    rig.exec("update applications_apps set sent_at = ?", Date.now() - 3 * DAY - 5_000);
    const reminded = await fire(rig, "remind");
    const text = said(reminded);
    assert.match(text, /⏰ Bo's Staff application has waited 3 days\./);
    assert.match(text, new RegExp(`<@${IDS.ada}>`));
    assert.ok(sentTo(reminded, review).length === 1);
    assert.ok(components(lastMessage(reminded)).length === 0 || textOf(lastMessage(reminded)).includes("Open it"));
    assert.equal(timers(rig, "remind").length, 0);
  } finally { rig.close(); }
  const second = await sentApplication();
  try {
    ok(await onCard(second.rig, second.review, second.card, "applications:accept:1", cy, { modal: "applications-message", fields: {} }));
    assert.equal(timers(second.rig, "remind").length, 0, "a decision cancels the reminder");
  } finally { second.rig.close(); }
});

test("16. a message while waiting gets one answer", { skip, timeout: 60_000 }, async () => {
  const { rig, thread } = await sentApplication();
  try {
    const first = await say(rig, thread, "when will I hear back?");
    assert.match(said(first), /Thanks\. The staff will answer here once they've read your application/);
    const second = await say(rig, thread, "ok thanks");
    assert.equal(second.actions.length, 0);
  } finally { rig.close(); }
});

// AI notes -------------------------------------------------------------------------------------------------------------

test("17. AI notes: the fit, the things to check, no account age in the state; a budget error", { skip, timeout: 60_000 }, async () => {
  const made = await server();
  const { rig, panel } = made;
  try {
    const asked = decideWith(rig, (id, state) => {
      if (id === "overall") return 3.2;
      if (id === "lowEffort" && JSON.stringify(state).includes(STAFF_ANSWERS[1]!)) return 0.9;
      return undefined;
    });
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread);
    const send = await sendIt(rig, thread);
    const card = textOf(send.actions.filter(action => action.type === "edit").pop()!);
    assert.match(card, /fits what you look for 4 of 5 · 1 thing to check/);
    assert.match(card, /⚠️ low effort/);
    assert.match(card, /Bo has run a server before/);
    const overall = asked.find(item => "overall" in item.questions)!;
    assert.doesNotMatch(JSON.stringify(overall.state), /account|joined|age/i);
  } finally { rig.close(); }
  const second = await server();
  try {
    second.rig.decide = async () => { throw new Error("The bot's AI budget for today is used up"); };
    const { thread } = await apply(second.rig, second.panel);
    // Bo answers with the check failing open (the budget): every message saved.
    await answerAll(second.rig, thread);
    const send = await sendIt(second.rig, thread);
    const card = textOf(send.actions.filter(action => action.type === "edit").pop()!);
    assert.match(card, /AI notes\*\* aren't here\. The bot's AI budget for today is used up\./);
    assert.match(card, /Try AI notes again/);
    assert.equal(appRow(second.rig).status, "waiting");
  } finally { second.rig.close(); }
});

test("Try AI notes again calls AI only after a failed reading", { skip, timeout: 60_000 }, async t => {
  const { rig, review, card } = await sentApplication();
  try {
    const decide = t.mock.method(rig, "decide"), ai = t.mock.method(rig, "ai");
    const before = appRow(rig).ai;
    assert.equal(JSON.parse(before).state, "done");
    const press = () => onCard(rig, review, card, "applications:reread:1");
    const done = await press();
    ok(done);
    assert.equal(said(done), COPY.notesHere);
    assert.equal(appRow(rig).ai, before);
    assert.deepEqual([decide.mock.callCount(), ai.mock.callCount()], [0, 0]);

    rig.exec("update applications_apps set ai=? where guild_id=? and number=1", JSON.stringify({ state: "failed", why: "budget", fit: {}, flags: {} }), G);
    ok(await press());
    assert.ok(decide.mock.callCount() > 0 && ai.mock.callCount() > 0);
    const retried = JSON.parse(appRow(rig).ai);
    assert.equal(retried.state, "done");
    assert.equal(retried.summary, JSON.parse(before).summary);
  } finally { rig.close(); }
});

test("18. a copied answer is flagged with whose and when", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    // Cy's earlier, denied application had the same 60-character answer.
    const copied = "I have moderated three big servers and I know the rules well.";
    rig.exec("insert into applications_apps (guild_id, number, position_id, position_name, user_id, user_name, status, questions, started_at, last_at, decided_at) values (?, 90, 'staff', 'Staff', ?, 'Cy', 'denied', '[]', 1, 1, ?)", G, IDS.cy, Date.now() - DAY);
    rig.exec("update applications_state set next_number = 91");
    rig.exec("insert into applications_answers (guild_id, number, question_id, text, hash, at) values (?, 90, 'q2', ?, ?, ?)", G, copied, "placeholder", Date.now() - DAY);
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, STAFF_ANSWERS[0]!));
    ok(await say(rig, thread, copied));
    const hash = rig.query<{ hash: string }>("select hash from applications_answers where number = 91 and question_id = 'q2'")[0]!.hash;
    rig.exec("update applications_answers set hash = ? where number = 90", hash);
    for (const text of STAFF_ANSWERS.slice(2)) ok(await say(rig, thread, text));
    ok(await rig.click("applications:skip:91:7", { channel: thread, user: bo }));
    const send = await sendIt(rig, thread, bo, 91);
    assert.match(said(send), /⚠️ same as Cy's answer \(<t:\d+:d>\)/);
  } finally { rig.close(); }
});

// Deciding -------------------------------------------------------------------------------------------------------------

test("19. only reviewers decide or vote, and never on their own application", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, panel } = await sentApplication();
  try {
    const accept = await onCard(rig, review, card, "applications:accept:1", bo, { modal: "applications-message", fields: { message: "me" } });
    assert.match(said(accept), /Only reviewers can do that\. Nothing was changed\./);
    const vote = await onCard(rig, review, card, "applications:vote:1:up", bo);
    assert.match(said(vote), /Only reviewers can do that/);
    assert.equal(rig.query("select * from applications_votes").length, 0);
    assert.equal(appRow(rig).status, "waiting");
    // Cy (staff) applies herself, once Bo's has been decided.
    ok(await onCard(rig, review, card, "applications:deny:1", ada, { modal: "applications-deny", fields: { again: "now" } }));
    const { thread } = await apply(rig, panel, cy);
    await answerAll(rig, thread, cy, 2);
    await sendIt(rig, thread, cy, 2);
    const own = await onCard(rig, review, appRow(rig, 2).review_message_id, "applications:accept:2", cy, { modal: "applications-message", fields: {} });
    assert.match(said(own), /You can't review your own application\./);
    assert.equal(appRow(rig, 2).status, "waiting");
  } finally { rig.close(); }
});

test("20. a vote pressed twice is taken back", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card } = await sentApplication();
  try {
    const once = await onCard(rig, review, card, "applications:vote:1:up");
    assert.match(said(once), new RegExp(`👍 1 \\(<@${IDS.cy}>\\)`));
    const twice = await onCard(rig, review, card, "applications:vote:1:up");
    assert.match(said(twice), /No votes yet\./);
  } finally { rig.close(); }
});

test("21. Accept gives the role, tells them, archives the thread, and says so on the bus (a listener's throw undoes nothing)", { skip, timeout: 60_000 }, async () => {
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  migrations: ["create table if not exists probe_heard (guild_id text not null, n integer primary key, data text not null)"],
  on: {
    "applications:decided": async (data, ctx) => {
      await ctx.sql.exec("insert into probe_heard (guild_id, data) values (?, ?)", data.guild, JSON.stringify(data));
      if (data.number === 99) throw new Error("the listener broke");
    },
    "applications:reopened": async (data, ctx) => { await ctx.sql.exec("insert into probe_heard (guild_id, data) values (?, ?)", data.guild, JSON.stringify({ reopened: data })); },
  },
});`;
  const { files, modules } = await assembleTemplate(["applications"]);
  const { rig, review, card, thread } = await sentApplication({ files: { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) } });
  try {
    const accepted = await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: { message: "Welcome aboard" } });
    ok(accepted);
    assert.ok(rig.roles.get(IDS.bo)?.has(IDS.roleB));
    const told = sentTo(accepted, thread).map(action => textOf((action as { message: unknown }).message)).join("\n");
    assert.match(told, new RegExp(`🎉 <@${IDS.bo}>, you've been accepted as \\*\\*Staff\\*\\*!`));
    assert.match(told, new RegExp(`You now have <@&${IDS.roleB}>\\.`));
    assert.match(told, /> Welcome aboard/);
    assert.ok(notes(accepted).some(note => note.endsWith("archived it (a preview changes nothing in Discord)")), notes(accepted).join(" | "));
    const withdraw = accepted.actions.find(action => action.type === "edit" && action.messageId === appRow(rig).sent_message_id);
    assert.ok(withdraw?.type === "edit" && components(withdraw.message).length === 0);
    const cardEdit = accepted.actions.find(action => action.type === "edit" && action.messageId === card);
    assert.ok(cardEdit?.type === "edit");
    assert.match(textOf(cardEdit.message), new RegExp(`Accepted by <@${IDS.cy}>`));
    assert.ok(components(cardEdit.message).some(found => found.label === "Reopen"));
    assert.equal(timers(rig, "remind").length, 0);
    const heard = JSON.parse(rig.query<{ data: string }>("select data from probe_heard")[0]!.data);
    assert.equal(heard.outcome, "accepted");
    assert.equal(heard.by, IDS.cy);
    assert.deepEqual(heard.gaveRoles, [IDS.roleB]);
    assert.equal(heard.name, "Bo");
  } finally { rig.close(); }
  // A listener that throws: the decision and the role stand.
  const second = await sentApplication({ files: { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) } });
  try {
    second.rig.exec("update applications_apps set number = 99");
    second.rig.exec("update core_timers set key = '99' where module = 'applications'");
    const accepted = await onCard(second.rig, second.review, second.card, "applications:accept:99", cy, { modal: "applications-message", fields: {} });
    ok(accepted);
    assert.ok(second.rig.roles.get(IDS.bo)?.has(IDS.roleB));
    assert.equal(appRow(second.rig, 99).status, "accepted");
  } finally { second.rig.close(); }
});

test("22. a role Discord refuses: accepted anyway, the card says so with Give role, /settings shows it; Give role fixes it", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card } = await sentApplication();
  try {
    rig.refuseRoles.set(IDS.roleB, "Missing Permissions (50013)");
    const accepted = await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} });
    ok(accepted);
    assert.equal(appRow(rig).status, "accepted");
    const shown = textOf(accepted.actions.find(action => action.type === "edit" && action.messageId === card)!);
    assert.match(shown, new RegExp(`⚠️ I couldn't give <@&${IDS.roleB}>\\. Drag my role above it`));
    assert.match(rig.query<{ detail: string }>("select detail from core_problems where module = 'applications' and purpose = 'roles'")[0]!.detail, /I couldn't give/);
    rig.refuseRoles.delete(IDS.roleB);
    const again = await onCard(rig, review, card, "applications:role:1");
    ok(again);
    assert.ok(rig.roles.get(IDS.bo)?.has(IDS.roleB));
    assert.doesNotMatch(textOf(lastMessage(again)), /I couldn't give/);
    assert.equal(rig.query("select * from core_problems where module = 'applications' and purpose = 'roles'").length, 0);
  } finally { rig.close(); }
});

test("22b. a refused give leaves the take-away alone: given and failed exact, and the trial role stays", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card } = await sentApplication();
  try {
    rig.exec("update applications_positions set give_roles = ?, take_roles = ? where guild_id = ? and id = 'staff'",
      JSON.stringify([IDS.roleB, IDS.roleC]), JSON.stringify([IDS.roleA]), G);
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    rig.refuseRoles.set(IDS.roleC, "Missing Permissions (50013)");
    const accepted = await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} });
    ok(accepted);
    const row = appRow(rig);
    assert.deepEqual(JSON.parse(row.given_roles), [IDS.roleB]);
    assert.deepEqual(JSON.parse(row.taken_roles), []);
    assert.deepEqual(JSON.parse(row.failed_roles), [IDS.roleC]);
    // The Trial role stays: a refused Mod doesn't leave her with neither role.
    assert.ok(rig.roles.get(IDS.bo)?.has(IDS.roleA), "the take-away is not done when a give was refused");
    assert.ok(!rig.roles.get(IDS.bo)?.has(IDS.roleC));
    const shown = textOf(accepted.actions.find(action => action.type === "edit" && action.messageId === card)!);
    assert.match(shown, new RegExp(`I couldn't give <@&${IDS.roleC}>`));
  } finally { rig.close(); }
});

test("22c. a refused take-away is recorded, said on the card, and taken again by Try again", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card } = await sentApplication();
  try {
    rig.exec("update applications_positions set give_roles = ?, take_roles = ? where guild_id = ? and id = 'staff'",
      JSON.stringify([IDS.roleB]), JSON.stringify([IDS.roleA]), G);
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions (50013)");
    const accepted = await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} });
    ok(accepted);
    const row = appRow(rig);
    assert.deepEqual(JSON.parse(row.given_roles), [IDS.roleB]);
    assert.deepEqual(JSON.parse(row.taken_roles), []);
    assert.deepEqual(JSON.parse(row.failed_roles), [IDS.roleA]);
    assert.deepEqual(JSON.parse(row.outcome).takeFailed, [IDS.roleA]);
    assert.ok(rig.roles.get(IDS.bo)?.has(IDS.roleA));
    const edit = accepted.actions.find(action => action.type === "edit" && action.messageId === card);
    assert.ok(edit?.type === "edit");
    assert.match(textOf(edit.message), new RegExp(`I couldn't take <@&${IDS.roleA}> away`));
    assert.ok(components(edit.message).some(found => found.label === "Try again"), "the button says Try again, not Give role");
    rig.refuseRoles.delete(IDS.roleA);
    ok(await onCard(rig, review, card, "applications:role:1"));
    const after = appRow(rig);
    assert.deepEqual(JSON.parse(after.taken_roles), [IDS.roleA]);
    assert.deepEqual(JSON.parse(after.failed_roles), []);
    assert.ok(!rig.roles.get(IDS.bo)?.has(IDS.roleA));
    assert.equal(JSON.parse(after.outcome).takeFailed, undefined);
  } finally { rig.close(); }
});

test("23. two reviewers at once: the second is told who decided", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card } = await sentApplication();
  try {
    ok(await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} }));
    const late = await onCard(rig, review, card, "applications:deny:1", ada, { modal: "applications-deny", fields: { reason: "no" } });
    assert.match(said(late), new RegExp(`<@${IDS.cy}> accepted this <t:`));
    assert.equal(appRow(rig).status, "accepted");
  } finally { rig.close(); }
});

test("24. Deny: the reason, when they may apply again, the thread locked; the wait, Now and Not for this position", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, thread, panel } = await sentApplication();
  try {
    const denied = await onCard(rig, review, card, "applications:deny:1", cy, { modal: "applications-deny", fields: { reason: "Be more active first", again: "wait" } });
    ok(denied);
    const told = sentTo(denied, thread).map(action => textOf((action as { message: unknown }).message)).join("\n");
    assert.match(told, /> Be more active first/);
    const again = Math.floor((appRow(rig).decided_at + 7 * DAY) / 1000);
    assert.match(told, new RegExp(`You can apply again <t:${again}:d>\\.`));
    assert.ok(notes(denied).some(note => note.includes("archived it") && note.includes("locked it")), notes(denied).join(" | "));
    rig.exec("update applications_apps set decided_at = ?", Date.now() - DAY);
    const tooSoon = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(tooSoon), /You can apply for Staff again <t:/);
    rig.exec("update applications_apps set reapply_at = 0");
    rig.exec("delete from core_cooldowns");
    const now = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(now), /Your application is ready/);
    rig.exec("update applications_apps set status = 'cancelled', decided_at = 1 where number = 2");
    rig.exec("update applications_apps set reapply_at = -1 where number = 1");
    rig.exec("delete from core_cooldowns");
    const never = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(never), /The staff have closed Staff applications for you\./);
  } finally { rig.close(); }
});

test("25. one at a time, or one per position", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await sentApplication();
  try {
    rig.exec("insert into applications_positions (guild_id, id, custom, sort, min_account_days) values (?, 'p-helper', ?, 1, 0)", G,
      JSON.stringify({ name: "Helper", emoji: "🙋", description: "Help new members.", criteria: "", questions: [{ id: "q1", kind: "long", text: "Why?" }] }));
    rig.exec("delete from core_cooldowns");
    const refused = await rig.click("applications:apply:p-helper", { messageId: panel, user: bo });
    assert.match(said(refused), /Your Staff application is with the staff\. You can apply again once they've decided\./);
    setModule(rig, "applications", { ...JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'applications'", G)[0]!.value), atOnce: "perPosition" });
    rig.exec("delete from core_cooldowns");
    const opened = await rig.click("applications:apply:p-helper", { messageId: panel, user: bo });
    made(opened, "thread");
  } finally { rig.close(); }
});

test("26. requirements: account age (by the id), a required role, a role it gives already", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const young: Person = { id: String((BigInt(Date.now() - 3 * DAY - 1_420_070_400_000) << 22n) + 5n), name: "Bo" };
    const tooNew = await rig.click("applications:apply:staff", { messageId: panel, user: young });
    assert.match(said(tooNew), /Your Discord account is too new to apply for Staff\. You can apply <t:/);
    assert.ok(!notes(tooNew).some(note => note.startsWith("Made a private thread")));
    rig.exec("update applications_positions set required_roles = ?", JSON.stringify([IDS.roleC]));
    const needs = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(needs), new RegExp(`To apply for Staff you need one of these roles\\. <@&${IDS.roleC}>\\.`));
    rig.exec("update applications_positions set required_roles = '[]'");
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    const has = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(has), new RegExp(`You have <@&${IDS.roleB}> already`));
  } finally { rig.close(); }
});

test("27. Interview: the reviewer joins the thread and asks; the card turns yellow; messages there aren't answers", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, thread } = await sentApplication();
  try {
    const asked = await onCard(rig, review, card, "applications:interview:1", cy, { modal: "applications-message", fields: { message: "Free tonight?" } });
    ok(asked);
    assert.ok(notes(asked).some(note => note.startsWith("Added Cy to")), notes(asked).join(" | "));
    const told = sentTo(asked, thread).map(action => textOf((action as { message: unknown }).message)).join("\n");
    assert.match(told, new RegExp(`<@${IDS.cy}> is here now`));
    assert.match(told, /> Free tonight\?/);
    const edit = asked.actions.find(action => action.type === "edit" && action.messageId === card);
    assert.ok(edit?.type === "edit");
    assert.equal((edit.message as { layout: Array<{ accentColor: number }> }).layout[0]!.accentColor, 0xfee75c);
    assert.equal(timers(rig, "remind").length, 0);
    const reply = await say(rig, thread, "Yes, after 8pm.");
    assert.equal(reply.actions.length, 0);
    assert.equal(rig.query("select * from applications_answers where text = 'Yes, after 8pm.'").length, 0);
  } finally { rig.close(); }
});

test("28. Reopen takes the role back, tells them, emits applications:reopened; a denied thread is unlocked", { skip, timeout: 60_000 }, async () => {
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", on: { "applications:reopened": (data, ctx, core) => { core.log("reopened", data.number, data.was, data.by); } } });`;
  const { files, modules } = await assembleTemplate(["applications"]);
  const { rig, review, card, thread } = await sentApplication({ files: { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) } });
  try {
    ok(await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} }));
    assert.ok(rig.roles.get(IDS.bo)?.has(IDS.roleB));
    const reopened = await onCard(rig, review, card, "applications:reopen:1", ada);
    ok(reopened);
    assert.ok(!rig.roles.get(IDS.bo)?.has(IDS.roleB));
    assert.equal(appRow(rig).status, "waiting");
    assert.ok(notes(reopened).some(note => note.includes("unlocked it") && note.includes("reopened it")), notes(reopened).join(" | "));
    assert.match(textOf(sentTo(reopened, thread).map(action => (action as { message: unknown }).message)), /the staff are looking at your application again/);
    assert.match(said(reopened), new RegExp(`Reopened by <@${IDS.ada}>`));
    assert.ok(reopened.logs.some(line => line.includes(`reopened 1 accepted ${IDS.ada}`)), reopened.logs.join(" | "));
    ok(await onCard(rig, review, card, "applications:deny:1", cy, { modal: "applications-deny", fields: {} }));
    const again = await onCard(rig, review, card, "applications:reopen:1", ada);
    assert.ok(notes(again).some(note => note.includes("unlocked it")));
  } finally { rig.close(); }
});

// Leaving, ending and keeping ------------------------------------------------------------------------------------------

test("29. walking away: one nudge a day before the end, then it runs out of time", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, STAFF_ANSWERS[0]!));
    rig.exec("update applications_apps set last_at = ?", Date.now() - 6 * DAY);
    const nudged = await fire(rig, "draft");
    assert.match(said(nudged), new RegExp(`<@${IDS.bo}>, your Staff application isn't finished\\.`));
    assert.equal(sentTo(nudged, thread).length, 1);
    rig.exec("update applications_apps set last_at = ?", Date.now() - 7 * DAY - 1_000);
    const ended = await fire(rig, "draft");
    assert.match(said(ended), /This application ran out of time, so your answers are deleted/);
    assert.doesNotMatch(said(ended), /isn't finished/);
    assert.equal(appRow(rig).status, "expired");
    assert.deepEqual(answersOf(rig), {});
    assert.deepEqual(timers(rig, "drop").map(row => row.key), [thread]);
    const dropped = await fire(rig, "drop");
    ok(dropped);
    assert.equal(rig.query("select kind from core_queue where module = 'applications'")[0]?.kind, "drop-thread");
    // Deletes go in the delete lane, whose cap is Discord's, not moderation's.
    assert.equal(rig.query<{ lane: string }>("select lane from core_queue where module = 'applications'")[0]?.lane, "delete");
  } finally { rig.close(); }
});

test("30. Cancel asks first, deletes the answers and (a minute later) the thread; Apply works again 10 minutes on", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    ok(await say(rig, thread, STAFF_ANSWERS[0]!));
    const asked = await rig.click("applications:cancel:1", { channel: thread, user: bo });
    assert.match(said(asked), /Cancel this application\? Your answers and this thread will be deleted\./);
    const done = await rig.click("applications:cancel-yes:1", { channel: thread, user: bo, messageId: rig.lastMessageId(asked) });
    ok(done);
    assert.match(said(done), /Cancelled\. This thread is deleted in a minute\. You can apply again in 10 minutes\./);
    assert.deepEqual(answersOf(rig), {});
    assert.deepEqual(timers(rig, "drop").map(row => row.key), [thread]);
    rig.exec("delete from core_cooldowns");
    const soon = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(soon), /You can start again <t:/);
    rig.exec("update applications_apps set decided_at = ?", Date.now() - 11 * 60_000);
    rig.exec("delete from core_cooldowns");
    made(await rig.click("applications:apply:staff", { messageId: panel, user: bo }), "thread");
  } finally { rig.close(); }
});

test("31. Withdraw cuts the card down and deletes the answers; Apply works again 10 minutes on", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, thread, panel } = await sentApplication();
  try {
    const sentMessage = appRow(rig).sent_message_id;
    const asked = await rig.click("applications:withdraw:1", { channel: thread, user: bo, messageId: sentMessage });
    assert.match(said(asked), /Withdraw your application\?/);
    const done = await rig.click("applications:withdraw-yes:1", { channel: thread, user: bo, messageId: rig.lastMessageId(asked) });
    ok(done);
    assert.deepEqual(answersOf(rig), {});
    const edit = done.actions.find(action => action.type === "edit" && action.messageId === card);
    assert.ok(edit?.type === "edit");
    assert.match(textOf(edit.message), new RegExp(`Withdrawn by <@${IDS.bo}>`));
    assert.equal(components(edit.message).length, 0);
    assert.doesNotMatch(textOf(edit.message), /I love this community/);
    assert.deepEqual(timers(rig, "drop").map(row => row.key), [thread]);
    assert.ok(review);
    rig.exec("update applications_apps set decided_at = ?", Date.now() - 11 * 60_000);
    rig.exec("delete from core_cooldowns");
    made(await rig.click("applications:apply:staff", { messageId: panel, user: bo }), "thread");
  } finally { rig.close(); }
});

test("32. retention: answers go 90 days after a decision (card cut down, thread queued), rows a year after", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card } = await sentApplication();
  try {
    ok(await onCard(rig, review, card, "applications:note:1", cy, { modal: "applications-note", fields: { note: "Seems keen." } }));
    ok(await onCard(rig, review, card, "applications:vote:1:up"));
    ok(await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} }));
    rig.exec("update applications_apps set decided_at = ?", Date.now() - 91 * DAY);
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(answersOf(rig), {});
    assert.equal(rig.query("select * from applications_votes").length + rig.query("select * from applications_notes").length, 0);
    const row = appRow(rig);
    assert.ok(row.answers_deleted_at);
    assert.equal(row.ai, null);
    assert.deepEqual(rig.query<{ kind: string }>("select kind from core_queue where module = 'applications' order by id").map(found => found.kind), ["drop-thread", "card"]);
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now() - 1_000);
    rig.alarms.set("core:timer", Date.now());
    const drained = await rig.alarm();
    const cut = drained!.actions.find(action => action.type === "edit" && action.messageId === card);
    assert.ok(cut?.type === "edit", said(drained!));
    assert.match(textOf(cut.message), /Answers deleted <t:/);
    assert.doesNotMatch(textOf(cut.message), /I love this community/);
    const full = await onCard(rig, review, card, "applications:full:1:0");
    assert.match(said(full), /The answers were deleted <t:\d+:d>, 3 months after the decision\./);
    rig.exec("update applications_apps set decided_at = ?", Date.now() - 366 * DAY);
    ok(await rig.schedule("core:sweep"));
    assert.equal(rig.query("select * from applications_apps").length, 0);
  } finally { rig.close(); }
});

test("32b. at Keep answers for's maximum the year-old row takes its answers, votes, notes, thread and card with it", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, thread } = await sentApplication();
  try {
    ok(await onCard(rig, review, card, "applications:note:1", cy, { modal: "applications-note", fields: { note: "Seems keen." } }));
    ok(await onCard(rig, review, card, "applications:vote:1:up"));
    ok(await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} }));
    const settings = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'applications'", G)[0]!.value);
    setModule(rig, "applications", { ...settings, keepAnswers: 365 * DAY });
    rig.exec("update applications_apps set decided_at = ?", Date.now() - 366 * DAY);
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(answersOf(rig), {});
    assert.equal(rig.query("select * from applications_votes").length, 0);
    assert.equal(rig.query("select * from applications_notes").length, 0);
    assert.equal(rig.query("select * from applications_apps").length, 0);
    const queued = rig.query<{ kind: string; lane: string }>("select kind, lane from core_queue where module = 'applications' order by kind").map(row => `${row.kind} in ${row.lane}`);
    assert.deepEqual(queued, ["drop-card in delete", "drop-thread in delete"]);
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now() - 1_000);
    rig.alarms.set("core:timer", Date.now());
    const drained = await rig.alarm();
    assert.ok(drained);
    assert.ok(drained.actions.some(action => action.type === "delete" && action.messageId === card), `the card is deleted: ${notes(drained).join(" | ")}`);
    assert.ok(drained.actions.some(action => action.type === "discord" && action.channel === thread && action.note.startsWith("Deleted")), notes(drained).join(" | "));
  } finally { rig.close(); }
});

// Builder and records --------------------------------------------------------------------------------------------------

test("33. builder: closing Staff edits the panel, and Apply is refused", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const list = await rig.command("apply positions", {}, { user: ada });
    const page = await rig.click("applications:pos", { messageId: rig.lastMessageId(list), values: ["staff"], user: ada });
    assert.match(said(page), /This position came with the bot/);
    // A private page outlives its maker's permission: the click is checked, not just the command that made it.
    const notManager = await rig.click("applications:toggle:staff", { messageId: rig.lastMessageId(list), user: bo });
    assert.match(said(notManager), /Only staff with Manage Server can change positions and questions\./);
    assert.equal(rig.query<{ open: number }>("select open from applications_positions where id = 'staff'")[0]!.open, 1);
    const closed = await rig.click("applications:toggle:staff", { messageId: rig.lastMessageId(list), user: ada });
    ok(closed);
    const edit = closed.actions.find(action => action.type === "edit" && action.messageId === panel);
    assert.ok(edit?.type === "edit");
    assert.match(textOf(edit.message), /No positions are open right now/);
    const refused = await rig.click("applications:apply:staff", { messageId: panel, user: bo });
    assert.match(said(refused), /Staff applications are closed right now\./);
  } finally { rig.close(); }
});

test("34. builder: a new question reaches new drafts only; Pick one needs 2 choices", { skip, timeout: 60_000 }, async () => {
  const { rig, panel } = await server();
  try {
    const { thread } = await apply(rig, panel);
    const list = await rig.command("apply positions", {}, { user: ada });
    const builder = rig.lastMessageId(list);
    const added = await rig.click("applications:q-add:staff", { messageId: builder, user: ada, modal: "applications-question", fields: { text: "What's your favourite part of the server?", kind: "short" } });
    ok(added);
    const custom = JSON.parse(rig.query<{ custom: string }>("select custom from applications_positions where id = 'staff'")[0]!.custom);
    assert.equal(custom.questions.length, 9);
    assert.equal(custom.questions[8].kind, "short");
    assert.equal(JSON.parse(appRow(rig).questions).length, 8);
    const refused = await rig.click("applications:q-add:staff", { messageId: builder, user: ada, modal: "applications-question", fields: { text: "Pick a colour", kind: "one", choices: "Red" } });
    assert.match(said(refused), /Pick one needs 2 to 25 choices, one per line\./);
    ok(await rig.click("applications:cancel-yes:1", { channel: thread, user: bo }));
    rig.exec("update applications_apps set decided_at = 1");
    const { thread: second } = await apply(rig, panel);
    assert.ok(second);
    assert.equal(JSON.parse(appRow(rig, 2).questions).length, 9);
  } finally { rig.close(); }
});

test("35. positions in code and in Discord: an unedited server gets the code's change, an edited one keeps its copy until it takes the new version", { skip, timeout: 60_000 }, async () => {
  const { rig } = await server();
  try {
    // Server B edits Staff's description in Discord.
    const list = await rig.command("apply positions", {}, { user: ada, guild: IDS.guildB });
    ok(await rig.click("applications:pos-edit:staff", { messageId: rig.lastMessageId(list), guild: IDS.guildB, user: ada, modal: "applications-position", fields: { description: "Our own words." } }));
    rig.execIn(IDS.guildB, "update applications_positions set give_roles = ? where guild_id = ?", JSON.stringify([IDS.roleC]), IDS.guildB);
    await rig.update(await withPositions(source => source.replace(`{ id: "q8", kind: "long", text: "Anything else you'd like us to know?", optional: true },`,
      `{ id: "q8", kind: "long", text: "Anything else you'd like us to know?", optional: true },\n      { id: "q9", kind: "short", text: "Your favourite emoji?" },`)));
    const a = await rig.click("applications:pos", { messageId: rig.lastMessageId(list), values: ["staff"], user: ada });
    assert.match(said(a), /Your favourite emoji\?/);
    assert.match(said(a), /This position came with the bot\./);
    const b = await rig.click("applications:pos", { messageId: rig.lastMessageId(list), values: ["staff"], user: ada, guild: IDS.guildB });
    assert.doesNotMatch(said(b), /Your favourite emoji\?/);
    assert.match(said(b), /⚠️ The bot's version of this position has changed since it was edited here/);
    assert.ok(components(lastMessage(b)).some(found => found.label === "Use the bot's new version"));
    ok(await rig.click("applications:undo-yes:staff", { messageId: rig.lastMessageId(list), user: ada, guild: IDS.guildB }));
    const after = await rig.click("applications:pos", { messageId: rig.lastMessageId(list), values: ["staff"], user: ada, guild: IDS.guildB });
    assert.match(said(after), /Your favourite emoji\?/);
    assert.match(said(after), new RegExp(`<@&${IDS.roleC}>`), "its roles stay");
  } finally { rig.close(); }
});

test("35b. builder: a role at or above the bot's is refused when it is picked, not at the first Accept", { skip, timeout: 60_000 }, async () => {
  const { rig } = await server();
  const moderator = "100000000000000011"; // the preview's Moderator, position 2
  try {
    rig.botRole = { id: "100000000000000010", name: "camel", position: 1 };
    const list = await rig.command("apply positions", {}, { user: ada });
    const builder = rig.lastMessageId(list);
    const refused = await rig.click("applications:give:staff", { messageId: builder, values: [moderator], user: ada });
    assert.match(said(refused), new RegExp(`<@&${moderator}> is above my role, so I can't give or take it\\. Drag my role above it`));
    assert.deepEqual(JSON.parse(rig.query<{ give_roles: string }>("select give_roles from applications_positions where id = 'staff'")[0]!.give_roles), [IDS.roleB]);
    const take = await rig.click("applications:take:staff", { messageId: builder, values: [moderator], user: ada });
    assert.match(said(take), /is above my role, so I can't give or take it/);
    rig.botRole = undefined; // the preview bot's own role sits above the sample roles
    ok(await rig.click("applications:give:staff", { messageId: builder, values: [moderator], user: ada }));
    assert.deepEqual(JSON.parse(rig.query<{ give_roles: string }>("select give_roles from applications_positions where id = 'staff'")[0]!.give_roles), [moderator]);
  } finally { rig.close(); }
});

test("36. records: a member's, what's waiting with counts; members are refused; Delete records", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, panel } = await sentApplication();
  try {
    ok(await onCard(rig, review, card, "applications:deny:1", cy, { modal: "applications-deny", fields: { reason: "Not yet", again: "now" } }));
    const { thread } = await apply(rig, panel);
    await answerAll(rig, thread, bo, 2);
    await sendIt(rig, thread, bo, 2);
    ok(await onCard(rig, review, appRow(rig, 2).review_message_id, "applications:accept:2", cy, { modal: "applications-message", fields: {} }));
    const member = await rig.command("apply records", { member: IDS.bo }, { user: cy });
    const text = said(member);
    assert.match(text, new RegExp(`Staff · #1 · denied by <@${IDS.cy}>`));
    assert.match(text, new RegExp(`Staff · #2 · accepted by <@${IDS.cy}>`));
    const overview = await rig.command("apply records", {}, { user: cy });
    assert.match(said(overview), /2 sent · 1 accepted · 1 denied/);
    const refused = await rig.command("apply records", {}, { user: bo });
    assert.match(said(refused), /Only reviewers can see records\./);
    const asked = await rig.click(`applications:rec-del:${IDS.bo}`, { messageId: rig.lastMessageId(member), user: ada });
    assert.match(said(asked), /Delete everything about Bo\?/);
    ok(await rig.click(`applications:rec-del-yes:${IDS.bo}`, { messageId: rig.lastMessageId(member), user: ada }));
    assert.equal(rig.query("select * from applications_apps").length, 0);
    assert.equal(rig.query("select * from applications_answers").length, 0);
    const queued = rig.query<{ kind: string; lane: string }>("select kind, lane from core_queue where module = 'applications' order by kind").map(row => `${row.kind} in ${row.lane}`);
    assert.deepEqual(queued, ["drop-card in delete", "drop-card in delete", "drop-thread in delete", "drop-thread in delete"]);
  } finally { rig.close(); }
});

test("36b. records are per position: another position's reviewer is refused Open one and sees only their own", { skip, timeout: 60_000 }, async () => {
  const { rig, review, card, panel } = await sentApplication();
  try {
    ok(await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} }));
    rig.exec("insert into applications_positions (guild_id, id, custom, sort, give_roles, reviewer_roles, min_account_days) values (?, 'p-admin', ?, 2, '[]', ?, 0)", G,
      JSON.stringify({ name: "Admin", emoji: "🛠️", description: "Run the place.", criteria: "", questions: [{ id: "q1", kind: "long", text: "Why Admin?" }] }),
      JSON.stringify([IDS.roleC]));
    const { thread } = await apply(rig, panel, bo, "p-admin");
    ok(await say(rig, thread, "I want to help run things."));
    await sendIt(rig, thread, bo, 2);
    assert.equal(appRow(rig, 2).position_name, "Admin");
    // Cy reviews Staff (the General page's staff role); Dee holds Admin's reviewer role only.
    rig.roles.set(dee.id, new Set([IDS.roleC]));
    const cyPage = await rig.command("apply records", { member: IDS.bo }, { user: cy });
    assert.match(said(cyPage), /Staff · #1/);
    assert.doesNotMatch(said(cyPage), /Admin · #2/);
    const refused = await rig.click("applications:rec-open", { messageId: rig.lastMessageId(cyPage), values: ["2"], user: cy });
    assert.match(said(refused), /Only reviewers can do that\. Nothing was changed\./);
    const deePage = await rig.command("apply records", { member: IDS.bo }, { user: dee });
    assert.match(said(deePage), /Admin · #2/);
    assert.doesNotMatch(said(deePage), /Staff · #1/);
    const opened = await rig.click("applications:rec-open", { messageId: rig.lastMessageId(deePage), values: ["2"], user: dee });
    assert.match(said(opened), /I want to help run things\./);
    const deeStaff = await rig.click("applications:rec-open", { messageId: rig.lastMessageId(deePage), values: ["1"], user: dee });
    assert.match(said(deeStaff), /Only reviewers can do that\. Nothing was changed\./);
  } finally { rig.close(); }
});

// Composition ----------------------------------------------------------------------------------------------------------

test("37. the hot path: a message outside an application thread costs one query, no Discord call and no AI", { skip, timeout: 60_000 }, async () => {
  const { rig } = await server();
  try {
    let asked = 0;
    rig.decide = async () => { asked++; throw new Error("no"); };
    const run = await rig.message("hello everyone");
    ok(run);
    assert.equal(run.calls.length, 0);
    assert.equal(asked, 0);
    assert.equal(run.sql.filter(statement => statement.includes("applications_")).length, 1, run.sql.join("\n"));
    console.log(JSON.stringify({ queriesPerMessage: run.sql.length, applications: 1 }));
  } finally { rig.close(); }
});

test("38. with tickets, moderation and leveling: both panels' commands, an answer is stored, a ticket's message isn't one", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["moderation", "leveling", "tickets", "applications"], pool);
  try {
    decideWith(rig);
    const commands = (rig.version.manifest.commands ?? []).map(command => `${command.group ?? ""} ${command.name}`);
    assert.ok(commands.includes("ticket panel") && commands.includes("apply post-panel"), commands.join(", "));
    const posted = await rig.command("apply post-panel", {}, { user: ada });
    ok(posted);
    const { thread } = await apply(rig, sentId(posted, IDS.general));
    const answered = await say(rig, thread, "I love this community and want to help");
    ok(answered);
    assert.equal(answersOf(rig).q1, "I love this community and want to help");
    const ticketPanel = await rig.command("ticket panel", {}, { user: ada });
    ok(ticketPanel);
    // A ticket type with a form asks its question first, then opens the thread on the form's submit.
    const form = await rig.click("tickets:open:support", { messageId: rig.lastMessageId(ticketPanel), user: bo });
    ok(form);
    const opened = await rig.click("tickets:open:support", { messageId: rig.lastMessageId(form), modal: "tickets-support", fields: { need: "my thing is broken" }, user: bo });
    const ticket = made(opened, "thread");
    const inTicket = await say(rig, ticket, "my thing is broken");
    ok(inTicket);
    assert.equal(rig.query("select * from applications_answers where text = 'my thing is broken'").length, 0);
    assert.equal(inTicket.sql.filter(statement => statement.includes("applications_")).length, 1, "applications' one lookup, nothing more");
  } finally { rig.close(); }
});

// The seams and the platform's newer parts ----------------------------------------------------------------------------

test("Ping a role: the card's first post pings it; /settings says when the role can't be pinged", { skip, timeout: 60_000 }, async () => {
  const MODERATOR = "100000000000000011", MEMBER = "100000000000000012"; // the preview's roles: mentionable, and not
  const made = await server();
  const { rig, review } = made;
  try {
    assert.equal(rig.version.manifest.mentionRoles, true);
    setModule(rig, "applications", { reviewChannel: review, pingRole: MODERATOR });
    const { thread } = await apply(rig, made.panel);
    await answerAll(rig, thread);
    const send = await sendIt(rig, thread);
    assert.match(textOf((sentTo(send, review)[0] as { message: unknown }).message), new RegExp(`🔔 Pinged <@${IDS.ada}> and <@&${MODERATOR}>\\.`));
    const quiet = await rig.command("settings", {}, { user: ada });
    const page = await rig.click("core:s:go:applications:0", { messageId: rig.lastMessageId(quiet), user: ada });
    assert.doesNotMatch(said(page), /can't be pinged/);
    setModule(rig, "applications", { reviewChannel: review, pingRole: MEMBER });
    const warned = await rig.click("core:s:go:applications:0", { messageId: rig.lastMessageId(quiet), user: ada });
    assert.match(said(warned), new RegExp(`<@&${MEMBER}> can't be pinged: it isn't mentionable`));
  } finally { rig.close(); }
});

test("verification's Verified role is asked for with verification:grant; a no shows on the card", { skip, timeout: 60_000 }, async () => {
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "verification", title: "Verification",
  api: () => ({ verifiedRole: async () => "${IDS.roleC}" }),
  on: { "verification:grant": (data, ctx, core) => { core.log("grant asked", data.user, data.by); return false; } },
});`;
  const { files } = await assembleTemplate(["applications"]);
  const { rig, review, card } = await sentApplication({ files: { ...files, "lib/verification/index.ts": probe, "bot.ts": botTs(["applications", "verification"]) } });
  try {
    rig.exec("update applications_positions set give_roles = ?", JSON.stringify([IDS.roleB, IDS.roleC]));
    const accepted = await onCard(rig, review, card, "applications:accept:1", cy, { modal: "applications-message", fields: {} });
    ok(accepted);
    assert.ok(accepted.logs.some(line => line.includes(`grant asked ${IDS.bo} ${IDS.cy}`)), accepted.logs.join(" | "));
    assert.ok(rig.roles.get(IDS.bo)?.has(IDS.roleB));
    assert.ok(!rig.roles.get(IDS.bo)?.has(IDS.roleC), "verification gives its own role");
    assert.match(said(accepted), /Verification couldn't let them in\. Check \/verify lookup\./);
  } finally { rig.close(); }
});

test("roblox: a role bound to ranks is refused as a position's role until ranking from applications is on; roblox hears the decision", { skip, timeout: 60_000 }, async () => {
  const probe = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "roblox", title: "Roblox",
  settings: { ranks: { kind: "toggle", label: "Rank from accepted applications", default: false } },
  api: (ctx, core) => ({ boundRoles: async () => ["${IDS.roleC}"], ranksFromDiscord: async (guild: string) => (await core.settings(guild)).ranks }),
  on: { "applications:decided": (data, ctx, core) => { core.log("rank for", data.number, data.outcome, data.gaveRoles.join(",")); } },
});`;
  const { files } = await assembleTemplate(["applications"]);
  const made = await server({ files: { ...files, "lib/roblox/index.ts": probe, "bot.ts": botTs(["applications", "roblox"]) } });
  const { rig, review } = made;
  try {
    const list = await rig.command("apply positions", {}, { user: ada });
    const builder = rig.lastMessageId(list);
    const refused = await rig.click("applications:give:staff", { messageId: builder, values: [IDS.roleC], user: ada });
    assert.match(said(refused), new RegExp(`<@&${IDS.roleC}> follows Roblox ranks\\. Turn on Rank from accepted applications on the Roblox page, or pick another role\\.`));
    assert.deepEqual(JSON.parse(rig.query<{ give_roles: string }>("select give_roles from applications_positions where id = 'staff'")[0]!.give_roles), [IDS.roleB]);
    setModule(rig, "roblox", { ranks: true });
    ok(await rig.click("applications:give:staff", { messageId: builder, values: [IDS.roleC], user: ada }));
    assert.deepEqual(JSON.parse(rig.query<{ give_roles: string }>("select give_roles from applications_positions where id = 'staff'")[0]!.give_roles), [IDS.roleC]);
    const { thread } = await apply(rig, made.panel);
    await answerAll(rig, thread);
    await sendIt(rig, thread);
    const accepted = await onCard(rig, review, appRow(rig).review_message_id, "applications:accept:1", cy, { modal: "applications-message", fields: {} });
    assert.ok(accepted.logs.some(line => line.includes(`rank for 1 accepted ${IDS.roleC}`)), accepted.logs.join(" | "));
  } finally { rig.close(); }
});
