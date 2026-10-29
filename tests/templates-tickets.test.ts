// The tickets template (templates/lib/tickets/, docs/templates/tickets.md): its acceptance scenarios (section 13), run
// through the real runtime as a preview runs a bot (tests/template-harness.ts). Numbers in the test names are the
// spec's scenarios. The rig's test server has no channels of its own, so getChannel and fetchMember are given the
// channels and members a scenario needs (CHANNELS, MEMBERS).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo, FetchedMessage, GuildMember } from "../src/types.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041", FAQ = "200000000000000042", LOGS = "200000000000000043", CATEGORY = "200000000000000031", VERIFY = "200000000000000051";
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const NEED = "I paid but didn't get my role";

/** What getChannel says of a channel, and how fetchMember differs from the rig's (null: not in the server). */
const CHANNELS = new Map<string, Partial<ChannelInfo>>();
const MEMBERS = new Map<string, Partial<GuildMember> | null>();
const getChannel = RecordingDiscordHost.prototype.getChannel, fetchMember = RecordingDiscordHost.prototype.fetchMember;
RecordingDiscordHost.prototype.getChannel = async function (this: RecordingDiscordHost, channel: string) {
  const known = CHANNELS.get(channel);
  if (!known) return getChannel.call(this, channel);
  return { id: channel, guild: IDS.guildA, name: "help", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [], ...known } as ChannelInfo;
};
RecordingDiscordHost.prototype.fetchMember = async function (this: RecordingDiscordHost, guild: string, user: string) {
  const member = await fetchMember.call(this, guild, user);
  if (!MEMBERS.has(user)) return member;
  const change = MEMBERS.get(user);
  return change === null ? null : ({ ...member, ...change } as GuildMember);
};
test.beforeEach(() => { CHANNELS.clear(); MEMBERS.clear(); });

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const set = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel)).map(call => call.args[1]);
/** A message's words: a plain text one, or every text of a layout. */
const words = (message: unknown) => (typeof message === "string" ? message : textOf(message));
const sendText = (run: Run, channel?: string) => sends(run, channel).map(words).join("\n---\n");
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const edits = (run: Run) => run.actions.filter(action => action.type === "edit") as Array<{ messageId: string; channel: string; message: unknown }>;
/** What the run answered: its last reply, else the card it edited in place. */
const answer = (run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  return words(reply && "message" in reply ? reply.message : lastMessage(run));
};
/** Whether its last reply was private. */
const privateAnswer = (run: Run) => ([...run.actions].reverse().find(action => action.type === "reply") as { message?: { ephemeral?: boolean } } | undefined)?.message?.ephemeral === true;
/** The id of the first message the run sent to `channel`. */
const sentId = (run: Run, channel: string) => {
  const sent = run.actions.find(action => action.type === "send" && action.channel === channel);
  assert.ok(sent && sent.type === "send", `nothing sent to ${channel}`);
  return sent.id;
};
const replyId = (run: Run) => {
  const reply = run.actions.find(action => action.type === "reply");
  assert.ok(reply && reply.type === "reply", "no reply");
  return reply.id;
};
/** The thread or channel a run made (its id). */
const madeIn = (run: Run) => {
  const made = run.calls.find(call => call.method === "createThread" || call.method === "createChannel");
  assert.ok(made, `nothing made: ${answer(run)}`);
  const note = run.actions.find(action => action.type === "discord" && /^Made a private (thread|channel)/.test(action.note));
  return (note as { id: string }).id;
};
type Row = Record<string, string | number>;
const ticket = (rig: TemplateRig, n = 1, guild: string = IDS.guildA) => rig.query<Row>("select * from tickets_tickets where guild_id = ? and number = ?", guild, n)[0]!;
const ids = (message: unknown) => components(message).map(component => component.customId);

/** Ada posts the panel in #general: the panel's message id and the setup card's. */
async function panel(rig: TemplateRig, guild: string = IDS.guildA, channel: string = IDS.general) {
  const run = await rig.command("ticket panel", {}, { guild, channel });
  ok(run);
  return { run, panelId: sentId(run, channel), cardId: replyId(run) };
}
/** Someone sends the Support form on the panel. */
const openSupport = (rig: TemplateRig, panelId: string, user = bo, need = NEED, guild: string = IDS.guildA, channel: string = IDS.general) =>
  rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need }, user, guild, channel });
const openReport = (rig: TemplateRig, panelId: string, user = bo) =>
  rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Mallory", what: "Spam links, ask <@300000000000000002>" }, user });
/** Run the queue's jobs (the triage, answers, transcripts): fire core's alarm while something is due within a few seconds. */
async function drain(rig: TemplateRig): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < 6; i++) {
    const at = rig.alarms.get("core:timer");
    if (at === undefined || at > Date.now() + 5_000) break;
    const run = await rig.alarm();
    if (run) { ok(run); runs.push(run); }
  }
  return runs;
}
/** Fire a ticket's timer (`check` or `after`) as if it came due at `due`. */
async function fire(rig: TemplateRig, n: number, due: number, kind = "check"): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'tickets' and kind = ? and key = ?", due, kind, String(n));
  rig.alarms.set("core:timer", Math.max(due, Date.now()));
  const run = (await rig.alarm())!;
  ok(run);
  return run;
}
const timerDue = (rig: TemplateRig, n: number, kind = "check") =>
  rig.query<{ due: number }>("select due from core_timers where module = 'tickets' and kind = ? and key = ?", kind, String(n))[0]?.due;
/** A decide that answers urgency `score` and answerable `noul`, recording what it was asked. */
function decides(rig: TemplateRig, score: number, noul: number): Array<Record<string, unknown>> {
  const asked: Array<Record<string, unknown>> = [];
  rig.decide = async request => {
    const questions = "questions" in request ? request.questions : {};
    asked.push(questions);
    const answers: Record<string, unknown> = {};
    if ("urgency" in questions) answers.urgency = { type: "score", score, confidence: 0.9, probabilities: [0, 1, 0, 0] };
    if ("answerable" in questions) answers.answerable = { type: "noul", noul };
    return { answers } as never;
  };
  return asked;
}
const problems = (rig: TemplateRig, purpose: string) => rig.query<{ detail: string }>("select detail from core_problems where module = 'tickets' and purpose = ?", purpose);

test("tickets checks clean alone: no problems, no warnings; its sizes and command characters", { skip, timeout: 120_000 }, async () => {
  const { files, problems: assembled } = await assembleTemplate(["tickets"]);
  assert.deepEqual(assembled, []);
  const checked = await checkBot(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
  const core = await checkBot((await assembleTemplate([])).files, { pool });
  assert.ok(checked.commands!.characters <= 600, JSON.stringify(checked.commands));
  console.log(JSON.stringify({ template: "tickets", own: checked.bundleBytes - core.bundleBytes, bundle: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: checked.commands }));
});

test("1-5, 9: one command posts the panel, the private card offers the extras; again, it updates in place; refusals and warnings; the FAQ form", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { run, panelId, cardId } = await panel(rig);
    const posted = sends(run, IDS.general)[0];
    assert.match(textOf(posted), /Need help\?[\s\S]*Pick what it's about below[\s\S]*🛟 \*\*Support\*\* · Questions and problems/);
    assert.deepEqual(components(posted).map(button => [button.customId, button.modal]),
      [["tickets:open:support", "tickets-support"], ["tickets:open:report", "tickets-report"], ["tickets:open:appeal", "tickets-appeal"]]);
    assert.deepEqual(rig.query("select message_id, channel_id, panel_id from tickets_panels"), [{ message_id: panelId, channel_id: IDS.general, panel_id: "main" }]);
    assert.deepEqual(rig.query("select user_id, type, \"on\" from tickets_pings order by type"), ["appeal", "report", "support"].map(type => ({ user_id: IDS.ada, type, on: 1 })));
    assert.equal(rig.query<{ setup_by: string }>("select setup_by from tickets_state")[0]!.setup_by, IDS.ada);
    const card = answer(run);
    assert.match(card, /Your ticket panel is up[\s\S]*You'll be added to each new ticket and pinged there[\s\S]*Until you do, only you can handle tickets[\s\S]*Make one for me[\s\S]*Add your FAQ[\s\S]*The AI reads new tickets/);
    assert.deepEqual(ids(lastMessage(run)), ["tickets:setup:roles", "tickets:setup:channel", "tickets:setup:make", "tickets:setup:faq"]);
    assert.equal(privateAnswer(run), true);

    // 2: again here, the stored panel is edited, nothing new is posted.
    const again = await rig.command("ticket panel");
    assert.equal(sends(again, IDS.general).length, 0);
    assert.deepEqual(edits(again).map(edit => edit.messageId), [panelId]);
    assert.match(answer(again), /The panel here is up to date/);

    // 9: the FAQ form.
    const faq = await rig.click("tickets:setup:faq", { messageId: cardId, modal: "tickets-faq", fields: { faq: "Q: refunds? A: three days.".repeat(13).slice(0, 300) } });
    ok(faq);
    assert.equal(rig.query<{ text: string }>("select text from tickets_faq")[0]!.text.length, 300);
    assert.match(answer(faq), /Saved\. Your FAQ has 300 characters\.[\s\S]*Replace your FAQ/);

    // 3: a channel that refuses: nothing stored.
    rig.refuse.set(IDS.levels, "Missing Permissions (50013)");
    assert.match(answer(await rig.command("ticket panel", {}, { channel: IDS.levels })), /I couldn't post the panel here\./);
    assert.equal(rig.query("select * from tickets_panels where channel_id = ?", IDS.levels).length, 0);
    // 4: a forum: refused before posting.
    CHANNELS.set(IDS.spam, { type: "forum" });
    const forum = await rig.command("ticket panel", {}, { channel: IDS.spam });
    assert.match(answer(forum), /Private threads can only be made in a text channel\./);
    assert.equal(sends(forum).length, 0);
    // 5: members can't write in threads there: posted, with a warning.
    CHANNELS.set(IDS.spam, { overwrites: [{ role: IDS.guildA, allow: [], deny: ["threads"] }] });
    const warned = await rig.command("ticket panel", {}, { channel: IDS.spam });
    assert.equal(sends(warned, IDS.spam).length, 1);
    assert.match(answer(warned), /Members can't write in threads here/);
  } finally { rig.close(); }
});

test("6-8, 11: a staff channel: Make one for me, a channel that refuses, one everyone sees (Use it anyway); /settings lets new staff in", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { cardId } = await panel(rig);
    // 7: a channel that refuses sends: nothing saved.
    rig.refuse.set(STAFF, "Missing Permissions (50013)");
    const refused = await rig.click("tickets:setup:channel", { messageId: cardId, values: [STAFF] });
    assert.match(answer(refused), /I can't post in <#200000000000000041>/);
    assert.equal(rig.query("select * from core_settings where module = 'tickets'").length, 0);
    rig.refuse.delete(STAFF);
    // 8: everyone can see it: a warning first, saved on "Use it anyway".
    CHANNELS.set(STAFF, { overwrites: [] });
    const warned = await rig.click("tickets:setup:channel", { messageId: cardId, values: [STAFF] });
    assert.match(answer(warned), /Everyone can see <#200000000000000041>/);
    assert.ok(ids(lastMessage(warned)).includes(`tickets:setup:anyway:${STAFF}`));
    assert.equal(sends(warned).length, 0);
    const anyway = await rig.click(`tickets:setup:anyway:${STAFF}`, { messageId: cardId });
    assert.match(sendText(anyway, STAFF), /New tickets show up here/);
    assert.deepEqual(ids(sends(anyway, STAFF)[0]), ["tickets:pingme"]);
    assert.match(rig.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value, /"logChannel":"200000000000000041"/);

    // 6: Make one for me, with Ticket staff set: a private channel for them and the presser, its first message.
    set(rig, { staffRoles: [IDS.roleA] });
    const made = await rig.click("tickets:setup:make", { messageId: cardId });
    ok(made);
    const create = called(made, "createChannel")[0]!.args[0] as { name: string; members: string[]; roles: string[] };
    assert.deepEqual([create.name, create.members, create.roles], ["ticket-staff", [IDS.ada], [IDS.roleA]]);
    const channel = madeIn(made);
    assert.match(sendText(made, channel), /New tickets show up here/);
    assert.match(answer(made), /Made <#\d+>\. Only staff can see it\./);
    assert.match(rig.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value, new RegExp(`"logChannel":"${channel}"`));
  } finally { rig.close(); }

  // 11: made with no roles; Ticket staff set in /settings lets roleA in.
  const fresh = await TemplateRig.start(["tickets"], pool);
  try {
    const { cardId } = await panel(fresh);
    const made = await fresh.click("tickets:setup:make", { messageId: cardId });
    assert.match(answer(made), /Only you can see it for now/);
    const channel = madeIn(made);
    const changed = await fresh.click("core:s:set:tickets:staffRoles", { values: [IDS.roleA] });
    ok(changed);
    assert.deepEqual(called(changed, "setPermissions").map(call => [call.args[0], call.args[1]]), [[channel, { role: IDS.roleA }]]);
  } finally { fresh.close(); }
});

test("12-15, 10: a member opens a ticket: a private thread with the pinged, the welcome card, the ping; Claim only with a team; the cap and the cooldown; a stale panel redrawn", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    rig.exec("update tickets_panels set version = 'old'");
    const opened = await openSupport(rig, panelId);
    ok(opened);
    const thread = madeIn(opened);
    const create = called(opened, "createThread")[0]!;
    assert.deepEqual([create.args[0], (create.args[1] as { name: string; private: boolean; members: string[] })], [IDS.general, { name: "support-1", private: true, autoArchive: 10080, members: [IDS.bo, IDS.ada] }]);
    const [welcome, ping] = sends(opened, thread);
    assert.match(textOf(welcome), /🛟 Support ticket #1[\s\S]*Thanks, <@300000000000000002>\. Here's what you told us[\s\S]*\*\*What do you need help with\?\*\*\n> I paid but didn't get my role[\s\S]*Waiting for the staff since/);
    assert.deepEqual(ids(welcome), ["tickets:close:1"]);
    assert.equal(words(ping), "🔔 <@300000000000000001>, a new ticket is waiting.");
    assert.match(answer(opened), new RegExp(`^Your ticket is open\\. Go to <#${thread}>\\.$`));
    assert.equal(privateAnswer(opened), true);
    const row = ticket(rig);
    assert.deepEqual([row.status, row.type, row.opener_id, row.channel_id, row.last_side], ["open", "support", IDS.bo, thread, "member"]);
    // 10: the stale panel is drawn again.
    assert.ok(edits(opened).some(edit => edit.messageId === panelId));

    // 14: the cap, with what he wrote shown back.
    const capped = await openSupport(rig, panelId, bo, "again please");
    assert.match(answer(capped), new RegExp(`You already have a Support ticket open\\. Go to <#${thread}>\\.[\\s\\S]*Here's what you wrote, so you can copy it\\.\\n> again please`));
    assert.equal(called(capped, "createThread").length, 0);
    // 15: a minute between new tickets.
    const soon = await openReport(rig, panelId);
    assert.match(answer(soon), /You just opened a ticket\. You can open another <t:\d+:R>\./);
    // 13: with a team, the welcome card has Claim.
    set(rig, { staffRoles: [IDS.roleA] });
    const team = await openSupport(rig, panelId, cy);
    ok(team);
    assert.deepEqual(ids(sends(team, madeIn(team))[0]), ["tickets:claim:2", "tickets:close:2"]);
    // Mentions typed into a form show, and ping nobody.
    rig.exec("delete from core_cooldowns");
    const reported = await openReport(rig, panelId);
    assert.match(textOf(sends(reported, madeIn(reported))[0]), /ask <\u200b@300000000000000002>/);
  } finally { rig.close(); }
});

test("16-18, 20, 23: the burst guard, Can't open tickets, raid mode for new members, a refused thread said honestly, servers apart", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    // 16: 20 in 10 minutes.
    rig.exec("update tickets_state set burst = ?", JSON.stringify(Array.from({ length: 20 }, () => Date.now() - 60_000)));
    assert.match(answer(await openSupport(rig, panelId, cy)), /A lot of tickets are opening right now/);
    assert.match(problems(rig, "burst")[0]!.detail, /More than 20 tickets opened in 10 minutes/);
    rig.exec("update tickets_state set burst = '[]'");
    // 17: the Can't open tickets role.
    set(rig, { blockedRole: IDS.roleB });
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    assert.match(answer(await openSupport(rig, panelId)), /You can't open tickets on this server/);
    rig.roles.clear();
    set(rig, {});
    // 18: raid mode since an hour ago: Bo joined after it, Cy before.
    const since = Date.now() - 3_600_000;
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?)", IDS.guildA, JSON.stringify({ on: { since, until: Date.now() + 3_600_000, by: "verification", reason: "joins" } }));
    MEMBERS.set(IDS.bo, { joinedAt: Date.now() - 60_000 });
    assert.match(answer(await openSupport(rig, panelId)), /Tickets are paused for new members/);
    ok(await openSupport(rig, panelId, cy));
    rig.exec("delete from core_settings where module = 'core.raid'");
    // 20: Discord refuses the thread: the member is told, nothing is stored, the page and the staff channel say why.
    set(rig, { logChannel: STAFF });
    rig.refusals.set("createThread", "Missing Permissions: Create Private Threads");
    const refused = await openSupport(rig, panelId);
    assert.match(answer(refused), /I couldn't open your ticket, because I'm missing a permission in <#200000000000000001>\. Please tell a staff member about it\./);
    assert.equal(rig.query("select * from tickets_tickets where opener_id = ?", IDS.bo).length, 0);
    assert.match(problems(rig, "open")[0]!.detail, /I need Create Private Threads in <#200000000000000001>/);
    assert.match(sendText(refused, STAFF), /⚠️ <@300000000000000002> couldn't open a Support ticket\./);
    rig.refusals.clear();
    // 23: another server counts from 1, apart.
    const other = await panel(rig, IDS.guildB, IDS.otherGeneral);
    const there = await openSupport(rig, other.panelId, bo, NEED, IDS.guildB, IDS.otherGeneral);
    ok(there);
    assert.equal(ticket(rig, 1, IDS.guildB).opener_id, IDS.bo);
    assert.equal(ticket(rig, 1).opener_id, IDS.cy);
  } finally { rig.close(); }
});

/** A tickets bot whose lib/tickets/config.ts is changed (`edit`), with test modules of its own composed after it. */
async function bot(edit: (config: string) => string = text => text, probes: Record<string, string> = {}): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(["tickets"]);
  const all: Record<string, string> = { ...files, "lib/tickets/config.ts": edit(files["lib/tickets/config.ts"]!) };
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  if (Object.keys(probes).length) all["bot.ts"] = botTs([...modules, ...Object.keys(probes)]);
  return all;
}
/** More ticket types, added to TICKET_TYPES' end. */
const withTypes = (types: string) => (config: string) => config.replace(/\n\];\n\nexport interface Panel/, `\n${types}\n];\n\nexport interface Panel`);

test("19, 21, 22: channel tickets in a category; a panel of 7 types is a select whose form types answer with Fill in the form; a type on no panel opens where its button is", { skip, timeout: 60_000 }, async () => {
  const seven = withTypes(["order", "partner", "bug", "other"].map(id => `  { id: "${id}", name: "${id[0]!.toUpperCase()}${id.slice(1)}", emoji: "📦", description: "About ${id}." },`).join("\n")
    + `\n  { id: "verify-help", name: "Verify help", emoji: "❓", description: "Help getting in.", ai: false },`);
  const files = await bot(config => seven(config).replace('types: ["support", "report", "appeal"] }', 'types: ["support", "report", "appeal", "order", "partner", "bug", "other"] }'));
  const rig = await TemplateRig.start(files, pool);
  try {
    const { run, panelId } = await panel(rig);
    // 21: a select, and a type with a form answers privately with its button.
    assert.deepEqual(ids(sends(run, IDS.general)[0]), ["tickets:open"]);
    const picked = await rig.click("tickets:open", { messageId: panelId, values: ["report"], user: bo });
    assert.match(answer(picked), /🚩 Report a member[\s\S]*Answer a few questions to open your ticket\.[\s\S]*Fill in the form/);
    assert.deepEqual(components(lastMessage(picked)).map(button => [button.customId, button.modal]), [["tickets:open:report", "tickets-report"]]);
    assert.equal(called(picked, "createThread").length, 0);
    // A type without a form opens from the select at once.
    ok(await rig.click("tickets:open", { messageId: panelId, values: ["bug"], user: cy }));
    assert.equal(ticket(rig).type, "bug");
    // 22: a type on no panel, from another module's message in #verify: its thread is made there, that message untouched.
    const other = "900000000000009999";
    const help = await rig.click("tickets:open:verify-help", { messageId: other, channel: VERIFY, user: bo });
    ok(help);
    assert.equal(called(help, "createThread")[0]!.args[0], VERIFY);
    assert.equal(edits(help).filter(edit => edit.messageId === other).length, 0);
  } finally { rig.close(); }

  // 19: channels in a category, no staff channel: the opener and the pinged, the handlers' roles.
  const channels = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(channels);
    set(channels, { where: "channel", category: CATEGORY, staffRoles: [IDS.roleA] });
    const opened = await openSupport(channels, panelId);
    ok(opened);
    const made = called(opened, "createChannel")[0]!.args[0] as { name: string; category: string; members: string[]; roles: string[] };
    assert.deepEqual([made.name, made.category, made.members, made.roles], ["support-1", CATEGORY, [IDS.bo, IDS.ada], [IDS.roleA]]);
    assert.equal(ticket(channels).kind, "channel");
  } finally { channels.close(); }
});

test("24-31: staff hear about it: the staff card pings the list (or the owner, with Ping me); no staff channel or one that refuses: in the ticket; Join; Ping me", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA] });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, IDS.cy);
    // 24: a Report ticket: the staff card mentions Cy, with every staff button and the priority select.
    const report = await openReport(rig, panelId);
    ok(report);
    const staffCard = sends(report, STAFF)[0];
    assert.match(textOf(staffCard), /🚩 Report a member #1 · 🟡 Normal[\s\S]*Opened by <@300000000000000002> <t:\d+:R>\. Go to <#\d+>[\s\S]*🔔 <@300000000000000001> <@300000000000000003>/);
    assert.deepEqual(ids(staffCard), ["tickets:join:1", "tickets:claim:1", "tickets:note:1", "tickets:move:1", "tickets:sclose:1", "tickets:prio:1"]);
    assert.deepEqual((called(report, "createThread")[0]!.args[1] as { members: string[] }).members, [IDS.bo], "with a staff channel only the opener is in the thread");

    // 25: nobody on Support's list: the owner, said, with Ping me.
    rig.exec("delete from tickets_pings");
    rig.exec("delete from core_cooldowns");
    const support = await openSupport(rig, panelId);
    assert.match(sendText(support, STAFF), /🔔 <@300000000000000001>[\s\S]*Nobody asked to be pinged for Support tickets, so the owner was\./);
    assert.ok(ids(sends(support, STAFF)[0]).includes("tickets:pingme"));

    // 28: Join: Cy is added and offered pings once; Bo isn't staff.
    const thread = ticket(rig, 2).channel_id as string;
    const joined = await rig.click("tickets:join:2", { messageId: sentId(support, STAFF), channel: STAFF, user: cy });
    ok(joined);
    // 31: a thread is unarchived before anyone is added.
    assert.deepEqual(joined.calls.filter(call => call.method === "editThread" || call.method === "addMember").map(call => [call.method, call.args[0]]), [["editThread", thread], ["addMember", thread]]);
    assert.match(answer(joined), /You're in\. Go to <#\d+>\.[\s\S]*Want a ping for every new ticket\?/);
    assert.ok(ids(lastMessage(joined)).includes("tickets:pingme"));
    assert.match(answer(await rig.click("tickets:join:2", { channel: STAFF, user: cy })), /^You're already in this ticket\./);
    const second = await rig.click("tickets:join:1", { channel: STAFF, user: cy });
    assert.doesNotMatch(answer(second), /Want a ping/);
    const refused = await rig.click("tickets:join:1", { channel: STAFF, user: bo });
    assert.equal(answer(refused), "Only the staff can join tickets.");
    assert.equal(called(refused, "addMember").length, 0);

    // 29: Ping me, for the types Cy handles (Appeal has its own team), on and then off.
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], team_appeal: [IDS.roleB] });
    rig.exec("delete from tickets_pings");
    const on = await rig.click("tickets:pingme", { channel: STAFF, user: cy });
    assert.equal(answer(on), "You'll be pinged for new Support and Report a member tickets. Press the button again to stop.");
    assert.deepEqual(rig.query("select type, \"on\" from tickets_pings where user_id = ? order by type", IDS.cy), [{ type: "report", on: 1 }, { type: "support", on: 1 }]);
    assert.match(answer(await rig.click("tickets:pingme", { channel: STAFF, user: cy })), /^You won't be pinged any more\./);
    assert.deepEqual(rig.query("select \"on\" from tickets_pings where user_id = ? and \"on\" = 1", IDS.cy), []);
    // 30: the last one on Support's list stops: the owner will be.
    rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'support', 1)", IDS.guildA, IDS.ada);
    assert.match(answer(await rig.click("tickets:pingme", { channel: STAFF, user: ada })), /Nobody else is pinged for Support[\s\S]*tickets, so the server's owner will be\./);
    assert.match(answer(await rig.click("tickets:pingme", { channel: STAFF, user: bo })), /You aren't on the staff for any ticket type yet\./);
  } finally { rig.close(); }

  // 26, 27: no staff channel and nobody listed: the owner is in the thread and pinged there; a staff channel that refuses: the same.
  const small = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(small);
    small.exec("delete from tickets_pings");
    const opened = await openSupport(small, panelId);
    assert.deepEqual((called(opened, "createThread")[0]!.args[1] as { members: string[] }).members, [IDS.bo, IDS.ada]);
    assert.match(sendText(opened, madeIn(opened)), /🔔 <@300000000000000001>, a new ticket is waiting\./);
    set(small, { logChannel: STAFF });
    small.refuse.set(STAFF, "Missing Access (50001)");
    const fallback = await openSupport(small, panelId, cy);
    ok(fallback);
    const thread = madeIn(fallback);
    assert.deepEqual(called(fallback, "addMember").map(call => call.args), [[thread, IDS.ada]]);
    assert.match(sendText(fallback, thread), /🔔 <@300000000000000001>, a new ticket is waiting\./);
    assert.match(problems(small, "staff")[0]!.detail, /can't see <#200000000000000041>/);
  } finally { small.close(); }
});

test("32-35, 39: the AI answers from the FAQ when the triage says it can (the staff wait, unpinged); else it hands off; Yes, close my ticket; I need a person; links and mentions stripped", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, maxOpen: 5 });
    rig.exec("insert into tickets_faq (guild_id, text) values (?, ?)", IDS.guildA, "Q: How do I get verified? A: Press Verify in #welcome. Rules: https://example.com/rules");
    const asked = decides(rig, 1.1, 0.92);
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome. See https://example.com/rules or https://evil.example/login <@300000000000000003>", handOff: false } });
    const opened = await openSupport(rig, panelId);
    ok(opened);
    // The staff card waits for the AI, unpinged.
    assert.match(sendText(opened, STAFF), /The AI is answering from the FAQ/);
    assert.doesNotMatch(sendText(opened, STAFF), /🔔/);
    const thread = madeIn(opened);
    const [jobs] = await drain(rig);
    const card = sends(jobs!, thread)[0];
    // 32, 39: its answer, its buttons; the link not in the FAQ and the mention gone.
    assert.match(textOf(card), /🤖 From our FAQ[\s\S]*Press Verify in #welcome\. See https:\/\/example\.com\/rules or[\s\S]*Did that answer your question\?/);
    assert.doesNotMatch(textOf(card), /evil\.example|<@300000000000000003>/);
    assert.deepEqual(ids(card), ["tickets:solved:1", "tickets:human:1"]);
    assert.deepEqual(Object.keys(asked[0]!).sort(), ["answerable", "urgency"]);
    assert.deepEqual([ticket(rig).priority, ticket(rig).priority_by, ticket(rig).ai_state], [1, "ai", "answering"]);
    // 34: only the opener closes it from there; then it's closed as solved by the AI.
    assert.equal(answer(await rig.click("tickets:solved:1", { channel: thread, user: cy })), "Only the person who opened this ticket can answer that.");
    ok(await rig.click("tickets:solved:1", { channel: thread, user: bo }));
    assert.deepEqual([ticket(rig).status, ticket(rig).close_reason, ticket(rig).solved_by_ai], ["closed", "Solved by the FAQ answer.", 1]);

    // 33: answerable 0.3: no AI card; the pinged are pinged (under the staff card); the welcome card waits for staff.
    decides(rig, 1, 0.3);
    rig.exec("delete from core_cooldowns");
    const second = await openSupport(rig, panelId);
    const [handed] = await drain(rig);
    const thread2 = madeIn(second);
    assert.equal(sends(handed!, thread2).length, 0);
    assert.match(sendText(handed!, STAFF), /🔔 <@300000000000000001>, Support #2 needs a person\./);
    assert.ok(edits(handed!).some(edit => edit.messageId === sentId(second, thread2) && /Waiting for the staff since/.test(textOf(edit.message))));

    // 35: I need a person.
    decides(rig, 1, 0.95);
    rig.exec("delete from core_cooldowns");
    const third = await openSupport(rig, panelId);
    const thread3 = madeIn(third);
    const [answered] = await drain(rig);
    const aiCard = sentId(answered!, thread3);
    const human = await rig.click("tickets:human:3", { messageId: aiCard, channel: thread3, user: bo });
    ok(human);
    assert.match(answer(human), /Okay\. I've let the staff know, and someone will be with you soon\./);
    assert.equal(ticket(rig, 3).ai_state, "off");
    assert.match(sendText(human, STAFF), /needs a person/);
    assert.deepEqual(ids(edits(human).find(edit => edit.messageId === aiCard)!.message), []);
  } finally { rig.close(); }
});

test("36-38, 40, 41: a second answer, then a person; staff writing stops the AI; out of budget hands off silently for the day; Report asks urgency only, and urgent reminds sooner", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { maxOpen: 5 });
    rig.exec("insert into tickets_faq (guild_id, text) values (?, ?)", IDS.guildA, "Q: Refunds? A: They take 3 days.");
    decides(rig, 1, 0.95);
    let calls = 0;
    rig.ai = async () => ({ text: JSON.stringify({ answer: `Refunds take 3 days (${++calls}).`, handOff: false }) });
    const opened = await openSupport(rig, panelId);
    const thread = madeIn(opened);
    await drain(rig);
    // 36: he writes again: a second answer; then a person.
    ok(await rig.message("And if it's been a week?", { channel: thread, user: bo }));
    const [again] = await drain(rig);
    assert.match(sendText(again!, thread), /Refunds take 3 days \(2\)\./);
    await rig.message("Still nothing", { channel: thread, user: bo });
    const [person] = await drain(rig);
    assert.match(sendText(person!, thread), /I'll get a person to help with this\. Someone will be with you soon\./);
    assert.equal(ticket(rig).ai_state, "off");

    // 37: staff write while the AI answers: it stops, silently.
    rig.exec("delete from core_cooldowns");
    const second = await openSupport(rig, panelId);
    const thread2 = madeIn(second);
    await drain(rig);
    assert.equal(ticket(rig, 2).ai_state, "answering");
    ok(await rig.message("I'll take this one.", { channel: thread2, user: cy }));
    assert.equal(ticket(rig, 2).ai_state, "off");
    await rig.message("thanks", { channel: thread2, user: bo });
    assert.deepEqual(await drain(rig), []);

    // 38: ai out of budget: a silent hand-off, the staff card's footer, and no more AI that day.
    set(rig, { logChannel: STAFF, maxOpen: 5 });
    rig.ai = async () => { throw new Error("the bot's AI budget for today is used up"); };
    rig.exec("delete from core_cooldowns");
    const third = await openSupport(rig, panelId);
    const [spent] = await drain(rig);
    assert.equal(sends(spent!, madeIn(third)).length, 0);
    assert.equal(rig.query<{ ai_off_day: string }>("select ai_off_day from tickets_state")[0]!.ai_off_day, new Date().toISOString().slice(0, 10));
    assert.ok(edits(spent!).some(edit => /The AI is off until tomorrow because today's AI budget is used up\./.test(textOf(edit.message))));
    const asked = decides(rig, 1, 0.95);
    rig.exec("delete from core_cooldowns");
    await openSupport(rig, panelId);
    await drain(rig);
    assert.equal(asked.length, 0, "no decide once the budget is used");
    rig.exec("update tickets_state set ai_off_day = ''");

    // 40, 41: Report (ai: false): urgency only, no ai; urgent: the staff card says so, and the reminder comes at a quarter.
    const urgent = decides(rig, 2.8, 0.99);
    rig.ai = async () => { throw new Error("ai must not be asked"); };
    rig.exec("delete from core_cooldowns");
    ok(await openReport(rig, panelId));
    const [sorted] = await drain(rig);
    assert.deepEqual(urgent.map(questions => Object.keys(questions)), [["urgency"]]);
    assert.ok(edits(sorted!).some(edit => /🔴 Urgent/.test(textOf(edit.message))));
    const n = Number(rig.query<{ n: number }>("select max(number) as n from tickets_tickets")[0]!.n);
    assert.equal(timerDue(rig, n), Number(ticket(rig, n).opened_at) + 15 * 60_000);
  } finally { rig.close(); }
});
