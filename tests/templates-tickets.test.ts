// The tickets template (templates/lib/tickets/, docs/templates/tickets.md): its acceptance scenarios (section 13), run
// through the real runtime as a preview runs a bot (tests/template-harness.ts). Numbers in the test names are the
// spec's scenarios. The rig's test server has no channels of its own, so getChannel and fetchMember are given the
// channels and members a scenario needs (CHANNELS, MEMBERS).
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { botAiUsed } from "../src/app/ai-back.ts";
import { HostError } from "../src/discord/manage.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo, FetchedMessage, GuildMember } from "../src/types.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
test.after(() => pool.close());

const STAFF = "200000000000000041", FAQ = "200000000000000042", LOGS = "200000000000000043", CATEGORY = "200000000000000031", VERIFY = "200000000000000051";
const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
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
/** The host as BotHost types it: fetchMember says null for someone not in the server (the rig's always finds them). */
const host: { fetchMember(guild: string, user: string): Promise<GuildMember | null> } = RecordingDiscordHost.prototype;
host.fetchMember = async function (this: RecordingDiscordHost, guild: string, user: string) {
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
const ticket = (rig: TemplateRig, n = 1, guild: string = IDS.guildA) => rig.queryIn<Row>(guild, "select * from tickets_tickets where guild_id = ? and number = ?", guild, n)[0]!;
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
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
  assert.ok(checked.commands!.characters <= 600, JSON.stringify(checked.commands));
  // Its own code, as tests/templates.test.ts measures it: with every core helper kept on both sides.
  const allOfCore = async (ids: string[]) => {
    const { files: assembledFiles } = await assembleTemplate(ids);
    const keep = `${assembledFiles["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n`;
    return (await bundleSize({ ...assembledFiles, "bot.ts": keep }, pool)).bytes;
  };
  const own = (await allOfCore(["tickets"])) - (await allOfCore([]));
  assert.ok(own <= BUNDLE_BUDGET.module("tickets"), `${own} bytes`);
  console.log(JSON.stringify({ template: "tickets", own, target: BUNDLE_BUDGET.target("tickets"), ceiling: BUNDLE_BUDGET.module("tickets"), typecheckMs: checked.typecheckMs, commands: checked.commands }));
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
  // The page's ui/tickets.tsx needs bot.ts's ui export.
  if (Object.keys(probes).length) all["bot.ts"] = botTs([...modules, ...Object.keys(probes)], "ui/tickets.tsx" in files);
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

test("36-38, 40, 41: a second answer, then a person; staff writing stops the AI; out of AI hands off silently for the hour; Report asks urgency only, and urgent reminds sooner", { skip, timeout: 60_000 }, async () => {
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

    // 38: ai out of budget: a silent hand-off, the staff card's footer, and no more AI that hour.
    set(rig, { logChannel: STAFF, maxOpen: 5 });
    const words = botAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) });
    rig.ai = async () => { throw new HostError(words, "day"); };
    rig.exec("delete from core_cooldowns");
    const third = await openSupport(rig, panelId);
    const [spent] = await drain(rig);
    assert.equal(sends(spent!, madeIn(third)).length, 0);
    assert.equal(rig.query<{ ai_off_day: string }>("select ai_off_day from tickets_state")[0]!.ai_off_day, new Date().toISOString().slice(0, 13));
    assert.ok(edits(spent!).some(edit => /The AI is off for now because this bot is out of AI\. It tries again every hour\./.test(textOf(edit.message))));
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

/** A server with a staff channel and Cy on the staff (roleA): Bo's Support ticket open. */
async function staffed(rig: TemplateRig, settings: Record<string, unknown> = {}) {
  const { panelId } = await panel(rig);
  set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], ...settings });
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
  const opened = await openSupport(rig, panelId);
  ok(opened);
  return { panelId, opened, thread: madeIn(opened), staffCard: sentId(opened, STAFF), welcome: sentId(opened, madeIn(opened)) };
}

test("42-47: Claim (one wins), Take it over, Note, Move, Priority (staff's choice sticks), add and remove members", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { thread, staffCard, welcome } = await staffed(rig);
    // 42: Cy claims from the staff card.
    const claimed = await rig.click("tickets:claim:1", { messageId: staffCard, channel: STAFF, user: cy });
    ok(claimed);
    assert.equal(ticket(rig).claimed_by, IDS.cy);
    assert.deepEqual(called(claimed, "addMember").map(call => call.args), [[thread, IDS.cy]]);
    assert.match(textOf(edits(claimed).find(edit => edit.messageId === welcome)!.message), /🙋 <@300000000000000003> is helping you\./);
    assert.match(textOf(edits(claimed).find(edit => edit.messageId === staffCard)!.message), /🙋 <@300000000000000003> has it\./);
    assert.match(sendText(claimed, thread), /🙋 <@300000000000000002>, <@300000000000000003> is helping you now\./);
    const late = await rig.click("tickets:claim:1", { messageId: staffCard, channel: STAFF, user: ada });
    assert.match(answer(late), /<@300000000000000003> has this ticket already\./);
    assert.deepEqual(ids(lastMessage(late)), ["tickets:take:1"]);
    // 43: Ada takes it over.
    const taken = await rig.click("tickets:take:1", { channel: STAFF, user: ada });
    ok(taken);
    assert.equal(ticket(rig).claimed_by, IDS.ada);
    assert.match(sendText(taken, thread), /<@300000000000000001> is helping you now/);
    assert.match(sendText(taken, STAFF), /↪️ <@300000000000000003>, <@300000000000000001> took over Support #1\./);
    assert.equal(answer(taken), "Done. It's yours now.");
    // 44: a note: on the staff card only.
    const noted = await rig.click("tickets:note:1", { messageId: staffCard, channel: STAFF, modal: "tickets-note", fields: { note: "checked logs" }, user: cy });
    ok(noted);
    assert.match(String(ticket(rig).notes), /checked logs/);
    assert.match(textOf(edits(noted).find(edit => edit.messageId === staffCard)!.message), /📝 Notes[\s\S]*Cy: checked logs/);
    assert.equal(sends(noted, thread).length, 0);
    // 46: High, by staff; the triage that runs later leaves it.
    ok(await rig.click("tickets:prio:1", { messageId: staffCard, channel: STAFF, values: ["2"], user: cy }));
    decides(rig, 0, 0);
    await drain(rig);
    assert.deepEqual([ticket(rig).priority, ticket(rig).priority_by], [2, "staff"]);
    // 45: Move to Report: a private select, then renamed, said, and the Report list pinged.
    const asked = await rig.click("tickets:move:1", { channel: STAFF, user: cy });
    assert.deepEqual(components(lastMessage(asked)).map(select => [select.customId, (select.options as Array<{ value: string }>).map(option => option.value)]), [["tickets:move:1", ["report", "appeal"]]]);
    const moved = await rig.click("tickets:move:1", { channel: STAFF, values: ["report"], user: cy });
    ok(moved);
    assert.deepEqual(called(moved, "editThread").map(call => call.args), [[thread, { name: "report-1" }]]);
    assert.match(sendText(moved, thread), /This ticket was moved to Report a member\. The right team will help\./);
    assert.match(sendText(moved, STAFF), /↪️ Support #1 was moved to Report a member\. 🔔 <@300000000000000001>/);
    assert.equal(ticket(rig).type, "report");
    assert.equal(answer(moved), "Moved to Report a member.");
    // 47: add-member and remove-member, in the ticket.
    const guest = "300000000000000009";
    const added = await rig.command("ticket add-member", { member: guest }, { channel: thread, user: cy });
    ok(added);
    assert.deepEqual(called(added, "addMember").map(call => call.args[1]), [guest]);
    assert.match(answer(added), /➕ <@300000000000000009> was added to this ticket by <@300000000000000003>\./);
    assert.equal(answer(await rig.command("ticket add-member", { member: guest }, { channel: thread, user: bo })), "Only the staff can do that.");
    assert.equal(answer(await rig.command("ticket remove-member", { member: IDS.bo }, { channel: thread, user: cy })), "That's who opened this ticket. Close it instead.");
    assert.equal(answer(await rig.command("ticket add-member", { member: guest }, { channel: IDS.general, user: cy })), "Use this inside an open ticket.");
  } finally { rig.close(); }
});

test("48-51: reminders by priority, the close request for a quiet ticket and its close, a member's message cancels it, an opener who left", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { thread, panelId } = await staffed(rig, { maxOpen: 5 });
    await drain(rig);
    // 48: an hour without an answer: under the staff card, to the pinged; the next at 4 hours.
    const opened = Number(ticket(rig).opened_at);
    assert.equal(timerDue(rig, 1), opened + 3_600_000);
    const reminded = await fire(rig, 1, opened + 3_600_000);
    assert.match(sendText(reminded, STAFF), /⏰ Support #1 has waited 1 hour for an answer\. 🔔 <@300000000000000001>/);
    assert.deepEqual(ids(sends(reminded, STAFF)[0]), ["tickets:join:1", "tickets:claim:1"]);
    assert.equal(timerDue(rig, 1), opened + 4 * 3_600_000);
    // 49: Cy answered a day ago: the close request; a day later, closed.
    const answered = Date.now() - 86_400_000;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    const asked = await fire(rig, 1, answered + 86_400_000);
    assert.match(sendText(asked, thread), /<@300000000000000002>, this ticket has been quiet for a day\. Is there anything else we can help with\? If not, it closes by itself <t:\d+:R>\./);
    assert.deepEqual(ids(sends(asked, thread)[0]), ["tickets:done:1", "tickets:keep:1"]);
    // 50: he writes: the request is off, it waits on staff, and the next is a reminder.
    ok(await rig.message("one more thing", { channel: thread, user: bo }));
    assert.deepEqual([ticket(rig).close_asked_at, ticket(rig).last_side], [0, "member"]);
    assert.equal(timerDue(rig, 1), Number(ticket(rig).last_at) + 3_600_000);
    // ...and quiet again: asked, then closed after the other half.
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    await fire(rig, 1, answered + 86_400_000);
    const closed = await fire(rig, 1, Number(ticket(rig).close_asked_at) + 86_400_000);
    assert.equal(ticket(rig).status, "closed");
    assert.equal(ticket(rig).close_reason, "Closed because nobody wrote for 2 days.");
    assert.match(sendText(closed, thread), /Closed because nobody wrote for 2 days\./);
    // 51: the opener left: closed when the timer acts.
    rig.exec("delete from core_cooldowns");
    ok(await openSupport(rig, panelId));
    MEMBERS.set(IDS.bo, null);
    await fire(rig, 2, Number(ticket(rig, 2).opened_at) + 3_600_000);
    assert.deepEqual([ticket(rig, 2).status, ticket(rig, 2).close_reason], ["closed", "Closed because Bo left the server."]);
    // With no staff channel, the reminder is in the ticket.
    MEMBERS.clear();
    set(rig, { staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.exec("delete from core_cooldowns");
    const third = await openSupport(rig, panelId);
    const inTicket = await fire(rig, 3, Number(ticket(rig, 3).opened_at) + 3_600_000);
    assert.match(sendText(inTicket, madeIn(third)), /⏰ <@300000000000000001>, this ticket has waited 1 hour for an answer\./);
  } finally { rig.close(); }
});

/** `count` messages in a ticket, oldest first (Bo and Cy in turn), as fetchMessages reads them back. */
function history(count: number): FetchedMessage[] {
  return Array.from({ length: count }, (_, n) => ({
    id: String(700000000000000000n + BigInt(n)), content: `message ${n + 1}`, at: Date.UTC(2026, 9, 28, 12, 0, n % 60),
    author: { id: n % 2 ? IDS.bo : IDS.cy, name: n % 2 ? "Bo" : "Cy", avatar: "", bot: false },
  }));
}
const fileText = (message: unknown) => Buffer.from((message as { files: Array<{ data: Uint8Array }> }).files[0]!.data).toString("utf8");

test("52-59: closing (the form, the command), rating, reopening, the transcript and its summary, the window's end, Get a copy", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { thread, staffCard, panelId } = await staffed(rig, { transcriptChannel: LOGS, maxOpen: 5 });
    await rig.click("tickets:note:1", { messageId: staffCard, channel: STAFF, modal: "tickets-note", fields: { note: "secret staff note" }, user: cy });
    // 52: Bo closes it from the welcome card's form.
    const closed = await rig.click("tickets:close:1", { channel: thread, modal: "tickets-close", fields: { reason: "" }, user: bo });
    ok(closed);
    assert.deepEqual([ticket(rig).status, ticket(rig).closed_by], ["closed", IDS.bo]);
    assert.deepEqual(called(closed, "editThread").map(call => call.args[1]), [{ locked: true }]);
    const card = lastMessage({ ...closed, actions: closed.actions.filter(action => action.type === "reply") });
    assert.match(textOf(card), /🔒 Ticket closed[\s\S]*Closed by <@300000000000000002>\.[\s\S]*How did we do\?/);
    assert.deepEqual(ids(card), [1, 2, 3, 4, 5].map(n => `tickets:rate:1:${n}`).concat(["tickets:reopen:1", "tickets:copy:1"]));
    assert.deepEqual(rig.query("select kind from core_queue where module = 'tickets'").map(row => row.kind), ["triage", "transcript"]);
    const closedCard = replyId(closed);
    // 54: his rating, thanked; staff see it; Cy can't rate.
    assert.equal(answer(await rig.click("tickets:rate:1:4", { messageId: closedCard, channel: thread, user: cy })), "Only the person who opened this ticket can rate it.");
    const rated = await rig.click("tickets:rate:1:4", { messageId: closedCard, channel: thread, user: bo });
    ok(rated);
    assert.equal(ticket(rig).rating, 4);
    const thanked = edits(rated).find(edit => edit.messageId === closedCard)!.message;
    assert.match(textOf(thanked), /Thanks for rating it ★★★★☆\./);
    assert.ok(ids(thanked).includes("tickets:rnote:1"));
    assert.match(textOf(edits(rated).find(edit => edit.messageId === staffCard)!.message), /Rated ★★★★☆ by <@300000000000000002>\./);

    // 56: the transcript: every message, the form, the notes; the summary on the log card.
    rig.history.set(thread, history(250));
    rig.ai = async () => ({ text: "Bo needed his role. Cy gave it." });
    const jobs = await drain(rig);
    const log = jobs.flatMap(run => sends(run, LOGS))[0]!;
    const text = fileText(log);
    assert.equal((log as { files: Array<{ name: string }> }).files[0]!.name, "support-1.txt");
    assert.match(text, /^Support ticket #1 on Test server\nOpened by Bo \(300000000000000002\) on \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    assert.match(text, /What they wrote in the form\nWhat do you need help with\?\n {2}I paid but didn't get my role/);
    assert.match(text, /Staff notes\n\[\d\d:\d\d\] Cy: secret staff note/);
    assert.match(text, /Messages \(250\)/);
    assert.equal(text.split("\n").filter(line => /^\[2026-10-28 12:00\] (Bo|Cy)/.test(line)).length, 250);
    assert.match(textOf(log), /🗂️ Support #1 closed[\s\S]*Summary: Bo needed his role\. Cy gave it\./);

    // 59: Get a copy: without the notes; once a minute.
    const copy = await rig.click("tickets:copy:1", { channel: thread, user: bo });
    ok(copy);
    const reply = copy.actions.find(action => action.type === "reply")!;
    assert.ok(reply.type === "reply" && reply.message.ephemeral && reply.message.files?.[0]?.name === "support-1.txt");
    const copied = called(copy, "fetchMessages").length;
    assert.ok(copied > 0);
    assert.match(answer(await rig.click("tickets:copy:1", { channel: thread, user: bo })), /You can get another copy <t:\d+:R>\./);

    // 55: Reopen in the window: unlocked and unarchived, open again, the pinged pinged; after MAX_REOPENS, refused.
    const reopened = await rig.click("tickets:reopen:1", { messageId: closedCard, channel: thread, user: bo });
    ok(reopened);
    assert.deepEqual(called(reopened, "editThread").map(call => call.args[1]), [{ archived: false, locked: false }]);
    assert.equal(ticket(rig).status, "open");
    assert.match(answer(reopened), /🔓 <@300000000000000002> reopened this ticket\./);
    assert.match(sendText(reopened, STAFF), /🔓 <@300000000000000001>, Support #1 was reopened by <@300000000000000002>\./);
    // 53: the command, with a reason.
    const command = await rig.command("ticket close", { reason: "Refund sent" }, { channel: thread, user: cy });
    ok(command);
    assert.match(answer(command), /Closed by <@300000000000000003>\. Reason: Refund sent\./);
    rig.exec("update tickets_tickets set reopens = 3 where number = 1");
    assert.equal(answer(await rig.click("tickets:reopen:1", { channel: thread, user: bo })), "This ticket can't be reopened again. Open a new one from the panel.");

    // 58: the window ends: the closed card's buttons go and the thread is archived.
    const ended = await fire(rig, 1, Date.now() + 86_400_000, "after");
    assert.deepEqual(called(ended, "editThread").map(call => call.args[1]), [{ archived: true, locked: true }]);
    const last = edits(ended).find(edit => edit.messageId === String(ticket(rig).closed_message_id))!.message;
    assert.deepEqual(ids(last), []);
    assert.match(textOf(last), /Closed <t:\d+:R>\./);

    // 57: 1,500 messages: the newest 1,000, and it says so.
    rig.exec("delete from core_cooldowns");
    const big = await openSupport(rig, panelId);
    const bigThread = madeIn(big);
    rig.history.set(bigThread, history(1500));
    ok(await rig.command("ticket close", {}, { channel: bigThread, user: cy }));
    const bigLog = (await drain(rig)).flatMap(run => sends(run, LOGS))[0]!;
    assert.match(fileText(bigLog), /Messages \(1000\)\n\(The oldest messages were left out\. This keeps the newest 1,000\.\)/);
  } finally { rig.close(); }

  // 58: a channel ticket is deleted when its window ends.
  const channels = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(channels);
    set(channels, { where: "channel", transcripts: false });
    const opened = await openSupport(channels, panelId);
    const channel = madeIn(opened);
    const closed = await channels.command("ticket close", {}, { channel, user: bo });
    ok(closed);
    assert.deepEqual(called(closed, "setPermissions").map(call => call.args.slice(1, 3)), [[{ user: IDS.bo }, { allow: ["view", "history"], deny: ["send"] }]]);
    const ended = await fire(channels, 1, Date.now() + 2 * 86_400_000, "after");
    assert.deepEqual(called(ended, "deleteChannel").map(call => call.args[0]), [channel]);
  } finally { channels.close(); }
});

// Another module, as the store or moderation would be: it emits tickets' events from a command of its own (`probe
// emit`), answers the event itself when it asked tickets not to, logs what tickets emits, and owns its buttons.
const PROBE = `import { defineModule, type EventName } from "../core/index.ts";
const log = (ctx: any, guild: string, what: unknown) => ctx.sql.exec("insert into probe_log (guild_id, what) values (?, ?)", guild, JSON.stringify(what));
export default defineModule({
  id: "probe", title: "Probe",
  migrations: ["create table if not exists probe_log (guild_id text not null, n integer primary key, what text not null)"],
  manifest: { commands: [
    { name: "emit", group: "probe", description: "Emit", options: [{ name: "event", description: "Name", type: "string", required: true }, { name: "data", description: "JSON", type: "string", required: true }] },
    { name: "read", group: "probe", description: "Read tickets", options: [{ name: "user", description: "Who", type: "string", required: true }] },
  ] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    if (event.name === "read") {
      const tickets = core.module("tickets")!;
      return ctx.reply({ content: JSON.stringify({ staff: await tickets.isTicketStaff(guild, String(event.options.user), "support"), faq: await tickets.faqText(guild), ticket: await tickets.ticketIn(guild, event.channel) }), ephemeral: true });
    }
    const data = JSON.parse(String(event.options.data));
    const answers = await core.emit(String(event.options.event) as EventName, { guild, ...data } as never);
    await log(ctx, guild, { answers });
    if (!data.answer) await ctx.reply({ content: "probe: " + JSON.stringify(answers), ephemeral: true });
  },
  async interaction(event, ctx) {
    await log(ctx, event.guild ?? "", { clicked: event.customId });
    await ctx.reply({ content: "probe got it", ephemeral: true });
  },
  on: {
    "tickets:opened": (data, ctx) => log(ctx, data.guild, { opened: data.ticket }),
    "tickets:closed": (data, ctx) => log(ctx, data.guild, { closed: data.ticket, by: data.by, reason: data.reason }),
    "tickets:rated": (data, ctx) => log(ctx, data.guild, { rated: data.stars, comment: data.comment }),
  },
});`;
// The help desk, as tickets reads it: its notes are the FAQ; Ask the staff's hand-off, kept in a table a test fills.
const HELPDESK = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "helpdesk", title: "Help desk",
  migrations: ["create table if not exists helpdesk_handoff (guild_id text not null, user_id text not null, question text not null, primary key (guild_id, user_id))"],
  api: ctx => ({
    notesFor: async () => "Q: How do I verify? A: Press Verify in #welcome.",
    noteCount: async () => 3,
    handoffFor: async (guild, user) => {
      const [row] = await ctx.sql.query<{ question: string }>("select question from helpdesk_handoff where guild_id = ? and user_id = ?", guild, user);
      return row ? { question: row.question, answer: "Press Verify in #welcome.", link: "https://discord.com/channels/1/2/3" } : null;
    },
  }),
});`;
const probeLog = (rig: TemplateRig) => rig.query<{ what: string }>("select what from probe_log order by n").map(row => JSON.parse(row.what) as Record<string, any>);
/** The probe emits `event`; a ticket it opens skips the minute between one person's tickets. */
const emit = (rig: TemplateRig, event: string, data: object, user = bo, channel: string = IDS.general) => {
  rig.exec("delete from core_cooldowns");
  return rig.command("probe emit", { event, data: JSON.stringify(data) }, { user, channel });
};
const ORDER = withTypes(`  { id: "order", name: "Order", emoji: "🛒", description: "An order.", ai: false, rating: false },\n  { id: "appeal2", name: "Appeal", emoji: "⚖️", description: "Moderation's appeal.", ai: false },`);

test("60, 62-65: other modules open, update, ping and close tickets on the bus, with their own lines and buttons; and read them through the registry", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(await bot(ORDER, { probe: PROBE }), pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { maxOpen: 5 });
    // 60: opened in Bo's event, without a form: the module's heading and answers, Bo answered, the answer given back.
    const opened = await emit(rig, "tickets:open", { user: bo, type: "support", from: "store", ref: "order:812", heading: "From the store", answers: [{ label: "Items", value: "VIP rank × 1" }, { label: "Pay", value: "Pix" }], answer: true });
    ok(opened);
    const thread = madeIn(opened);
    assert.match(textOf(sends(opened, thread)[0]), /\*\*From the store\*\*\n\*\*Items\*\*\n> VIP rank × 1\n\*\*Pay\*\*\n> Pix/);
    assert.match(answer(opened), /^Your ticket is open\. Go to <#\d+>\.$/);
    const log = probeLog(rig);
    assert.deepEqual(log.find(entry => entry.answers)!.answers, [{ opened: { number: 1, channel: thread } }]);
    assert.equal(log.find(entry => entry.opened)!.opened.from, "store");
    assert.equal(ticket(rig).last_side, "member");
    const bare = await emit(rig, "tickets:open", { user: bo, type: "support", from: "store", ref: "order:813", answer: true });
    ok(bare);
    assert.equal(ticket(rig, 2).last_side, "bot", "with no answers it waits on Bo");
    // 62: a type that's gone, answered by the module itself: nothing replied by tickets, the sentence given back.
    const gone = await emit(rig, "tickets:open", { user: bo, type: "nope", from: "store", ref: "x", answer: false });
    assert.deepEqual(probeLog(rig).at(-1)!.answers, [{ refused: "That kind of ticket isn't offered any more. Pick another one from the panel." }]);
    assert.match(answer(gone), /^probe: /);

    // 63: the module's row: on the staff card (after a claim too), its click goes to the module.
    set(rig, { maxOpen: 5, logChannel: STAFF, staffRoles: [IDS.roleA] });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    const rows = [{ type: "row", components: [{ type: "button", customId: "probe:acc:7", label: "Accept", style: "success" }] }];
    const appeal = await emit(rig, "tickets:open", { user: bo, type: "appeal2", from: "moderation", ref: "case:7", heading: "Their appeal", answers: [{ label: "Why", value: "It was a joke" }], lines: ["Case 7: a warning for spam."], rows, answer: false });
    ok(appeal);
    const staffCard = sentId(appeal, STAFF);
    assert.ok(ids(sends(appeal, STAFF)[0]).includes("probe:acc:7"));
    assert.match(textOf(sends(appeal, STAFF)[0]), /Case 7: a warning for spam\./);
    const claimed = await rig.click("tickets:claim:3", { messageId: staffCard, channel: STAFF, user: cy });
    assert.ok(ids(edits(claimed).find(edit => edit.messageId === staffCard)!.message).includes("probe:acc:7"));
    ok(await rig.click("probe:acc:7", { messageId: staffCard, channel: STAFF, user: cy }));
    assert.deepEqual(probeLog(rig).at(-1), { clicked: "probe:acc:7" });

    // 64: update (lines, then the side), ping, close with an outcome; the registry.
    const updated = await emit(rig, "tickets:update", { number: 3, lines: ["Paid by Pix."] });
    assert.match(textOf(edits(updated).find(edit => edit.messageId === staffCard)!.message), /Paid by Pix\./);
    await emit(rig, "tickets:update", { number: 2, side: "member" });
    assert.equal(ticket(rig, 2).last_side, "member");
    assert.equal(timerDue(rig, 2), Number(ticket(rig, 2).last_at) + 3_600_000);
    await emit(rig, "tickets:update", { number: 2, side: "staff" });
    assert.equal(ticket(rig, 2).last_side, "staff");
    const pinged = await emit(rig, "tickets:ping", { number: 3, text: "Bo says they've paid." });
    assert.match(sendText(pinged, STAFF), /🔔 <@300000000000000003>, Bo says they've paid\./);
    const closed = await emit(rig, "tickets:close", { number: 3, by: IDS.cy, reason: "Looked again", outcome: "Accepted" });
    ok(closed);
    assert.match(textOf(edits(closed).find(edit => edit.messageId === staffCard)!.message), /Outcome: Accepted\./);
    assert.equal(probeLog(rig).find(entry => entry.closed)!.closed.ref, "case:7");
    const read = await rig.command("probe read", { user: IDS.cy }, { user: ada });
    assert.equal(JSON.parse(answer(read)).staff, true);
    assert.equal(JSON.parse(answer(await rig.command("probe read", { user: IDS.bo }, { user: ada }))).staff, false);
    assert.equal(JSON.parse(answer(await rig.command("probe read", { user: IDS.bo }, { user: ada, channel: thread }))).ticket.number, 1);
    // A type with rating: false: no star row when it closes.
    const order = await emit(rig, "tickets:open", { user: bo, type: "order", from: "store", ref: "order:9", answer: false });
    const orderThread = madeIn(order);
    const orderClosed = await rig.command("ticket close", {}, { channel: orderThread, user: cy });
    assert.doesNotMatch(answer(orderClosed), /How did we do/);
    assert.equal(ids(lastMessage({ ...orderClosed, actions: orderClosed.actions.filter(action => action.type === "reply") })).filter(id => /rate/.test(String(id))).length, 0);
    // 65: a timed-out opener is told so on the welcome card.
    MEMBERS.set(IDS.bo, { timedOutUntil: Date.now() + 3_600_000 });
    const muted = await emit(rig, "tickets:open", { user: bo, type: "appeal2", from: "moderation", ref: "case:8", answer: false });
    assert.match(textOf(sends(muted, madeIn(muted))[0]), /You can't write here while you're timed out, but you'll see our answer here\./);
  } finally { rig.close(); }

  // 63: with no staff channel, the module's row is on the welcome card.
  const small = await TemplateRig.start(await bot(ORDER, { probe: PROBE }), pool);
  try {
    await panel(small);
    const opened = await emit(small, "tickets:open", { user: bo, type: "appeal2", from: "moderation", ref: "case:1", rows: [{ type: "row", components: [{ type: "button", customId: "probe:acc:1", label: "Accept" }] }], answer: false });
    assert.ok(ids(sends(opened, madeIn(opened))[0]).includes("probe:acc:1"));
  } finally { small.close(); }
});

test("61, 71: with the help desk: its hand-off opens a ticket (or goes into the open one), its notes are the FAQ; the bot checks clean", { skip, timeout: 120_000 }, async () => {
  const files = await bot(config => config.replace('export const FAQ = "";', 'export const FAQ = "Refunds take 3 days.";'), { helpdesk: HELPDESK, probe: PROBE });
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const rig = await TemplateRig.start(files, pool);
  try {
    const { run, panelId } = await panel(rig);
    // 71: the setup card says the FAQ is the help desk's notes, with no FAQ button.
    assert.match(answer(run), /Your FAQ is the help desk's notes \(3\)\.[\s\S]*It answers members' questions from the help desk's notes/);
    assert.ok(!ids(lastMessage(run)).includes("tickets:setup:faq"));
    // 61: a hand-off: the ticket opens with it, and the triage asks urgency only.
    rig.exec("insert into helpdesk_handoff (guild_id, user_id, question) values (?, ?, ?)", IDS.guildA, IDS.bo, "How do I get verified?");
    const asked = decides(rig, 1, 0.99);
    const handed = await rig.click("tickets:open:support", { messageId: panelId, user: bo });
    ok(handed);
    const thread = madeIn(handed);
    assert.match(textOf(sends(handed, thread)[0]), /From the help desk[\s\S]*Their question\*\*\n> How do I get verified\?[\s\S]*The help desk said\*\*\n> Press Verify in #welcome\.[\s\S]*https:\/\/discord\.com\/channels\/1\/2\/3/);
    await drain(rig);
    assert.deepEqual(asked.map(questions => Object.keys(questions)), [["urgency"]]);
    // Open already: the hand-off goes into it.
    const again = await rig.click("tickets:open:support", { messageId: panelId, user: bo });
    assert.match(answer(again), new RegExp(`so I added your question to it\\. Go to <#${thread}>\\.`));
    assert.match(sendText(again, thread), /How do I get verified\?/);
    // No hand-off: the form, and nothing opens.
    rig.exec("delete from helpdesk_handoff");
    const none = await rig.click("tickets:open:support", { messageId: panelId, user: cy });
    assert.match(answer(none), /Fill in the form/);
    assert.equal(called(none, "createThread").length, 0);
    // 71: a Support ticket's triage reads the help desk's notes; faqText gives the config FAQ and the typed one.
    const notes = decides(rig, 1, 0.1);
    let state = "";
    const decide = rig.decide;
    rig.decide = async request => { state = JSON.stringify("state" in request ? request.state : ""); return decide(request); };
    ok(await openSupport(rig, panelId, cy));
    await drain(rig);
    assert.ok(notes.length && /Press Verify in #welcome/.test(state), state);
    rig.exec("insert into tickets_faq (guild_id, text) values (?, 'Q: Roles? A: Ask in #roles.')", IDS.guildA);
    assert.equal(JSON.parse(answer(await rig.command("probe read", { user: IDS.bo }))).faq, "Refunds take 3 days.\n\nQ: Roles? A: Ask in #roles.");
  } finally { rig.close(); }
});

test("66, 67: the queue (urgent, then the longest waiting) and its stats; members are refused", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await staffed(rig, { maxOpen: 5 });
    for (const user of [bo, bo]) { rig.exec("delete from core_cooldowns"); ok(await openSupport(rig, panelId, user)); }
    const now = Date.now();
    rig.exec("update tickets_tickets set priority = 3 where number = 3");
    rig.exec("update tickets_tickets set last_side = 'member', last_at = ?, asked_at = ? where number = 1", now - 2 * 3_600_000, now - 2 * 3_600_000);
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 2", now - 600_000);
    const queue = await rig.command("ticket queue", {}, { user: cy });
    ok(queue);
    const lines = answer(queue).split("\n").filter(line => line.includes(" · "));
    assert.match(lines[0]!, /^🔴 \*\*#3 Support\*\* · Bo · waiting/);
    assert.match(lines[1]!, /^🟡 \*\*#1 Support\*\* · Bo · waiting 2 hours · <#\d+>$/);
    assert.match(lines[2]!, /^🟡 \*\*#2 Support\*\* · Bo · answered, waiting for Bo · <#\d+>$/);
    assert.ok(ids(lastMessage(queue)).includes("tickets:pingme:q"));
    assert.equal(answer(await rig.command("ticket queue", {}, { user: bo })), "Only the staff can see the ticket queue.");
    // 67: four closed with first answers after 10 to 40 minutes, three rated.
    rig.exec("delete from tickets_tickets");
    [10, 20, 30, 40].forEach((minutes, index) => rig.exec(
      "insert into tickets_tickets (guild_id, number, type, opener_id, status, opened_at, asked_at, first_reply_at, first_reply_by, closed_at, closed_by, rating, helpers) values (?, ?, 'support', ?, 'closed', ?, ?, ?, ?, ?, ?, ?, ?)",
      IDS.guildA, index + 1, IDS.bo, now - 86_400_000, now - 86_400_000, now - 86_400_000 + minutes * 60_000, IDS.cy, now - 3_600_000, IDS.cy, [5, 4, 5, 0][index]!, JSON.stringify([IDS.cy])));
    const stats = await rig.click("tickets:q:stats:7", { user: cy });
    ok(stats);
    const text = answer(stats);
    assert.match(text, /Tickets in the last 7 days[\s\S]*\*\*4\*\* opened · \*\*4\*\* closed · \*\*0\*\* open now/);
    assert.match(text, /Half got a first answer within \*\*20 minutes\*\*, and nine in ten within \*\*40 minutes\*\*\./);
    assert.match(text, /Rating \*\*4\.7\*\* ★ from 3 ratings\./);
    assert.match(text, /<@300000000000000003> · helped with 4 · closed 4 · ★ 4\.7/);
  } finally { rig.close(); }
});

test("68-70: the retention sweep; a message outside a ticket costs one query and no Discord call; composed with moderation, welcome and leveling", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    // 69: one query, nothing else.
    await rig.message("warm up");
    const plain = await rig.message("hello there");
    ok(plain);
    assert.deepEqual(plain.sql.filter(sql => /tickets_/.test(sql)).length, 1);
    console.log(JSON.stringify({ template: "tickets", queriesPerPlainMessage: plain.sql.length, ofThemTickets: 1 }));
    assert.deepEqual(plain.calls, []);
    // 68: 91 days closed: its words wiped, the row kept; 401 days: gone.
    rig.exec("insert into tickets_tickets (guild_id, number, type, opener_id, status, closed_at, answers, notes, close_reason, rating_note, summary, extra) values (?, 1, 'support', ?, 'closed', ?, '[{\"label\":\"a\",\"value\":\"b\"}]', '[{\"text\":\"n\"}]', 'why', 'nice', 'sum', '{\"lines\":[\"x\"],\"heading\":\"H\"}')",
      IDS.guildA, IDS.bo, Date.now() - 91 * 86_400_000);
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(rig.query("select answers, notes, close_reason, rating_note, summary, extra from tickets_tickets"), [{ answers: "[]", notes: "[]", close_reason: "", rating_note: "", summary: "", extra: "{}" }]);
    rig.exec("update tickets_tickets set closed_at = ?", Date.now() - 401 * 86_400_000);
    rig.exec("delete from core_state where name = 'sweep_day'");
    ok(await rig.schedule("core:sweep"));
    assert.equal(rig.query("select * from tickets_tickets").length, 0);
  } finally { rig.close(); }

  // 70: with moderation, welcome and leveling.
  const { files } = await assembleTemplate(["moderation", "welcome", "leveling", "tickets"]);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  assert.ok(checked.commands!.characters < 8_000, JSON.stringify(checked.commands));
  const all = await TemplateRig.start(files, pool);
  try {
    const { panelId } = await panel(all);
    ok(await openSupport(all, panelId));
    assert.equal(ticket(all).status, "open");
    ok(await all.message("hello everyone", { user: cy }));
    assert.ok(all.query<{ xp: number }>("select xp from leveling_members where user_id = ?", IDS.cy)[0]!.xp > 0);
  } finally { all.close(); }
});

const MODERATOR = "100000000000000011", MEMBER_ROLE = "100000000000000012";

test("Ping a role (ROLE_PINGS on), a message's cost in a ticket, the transcript on the staff card, a rating's comment, a thread deleted by hand", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(await bot(config => config.replace("export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;")), pool);
  try {
    assert.equal(rig.version.manifest.mentionRoles, true);
    // Ping a role: a role the server lets anyone mention is pinged with the staff; one it doesn't is left out, and said.
    const { thread, staffCard, opened } = await staffed(rig, { pingRole: MODERATOR, maxOpen: 5 });
    assert.match(sendText(opened, STAFF), new RegExp(`🔔 <@${IDS.ada}> <@&${MODERATOR}>`));
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], pingRole: MEMBER_ROLE, maxOpen: 5 });
    rig.exec("delete from core_cooldowns");
    const unmentionable = await openSupport(rig, (rig.query<{ message_id: string }>("select message_id from tickets_panels")[0]!).message_id);
    assert.doesNotMatch(sendText(unmentionable, STAFF), /<@&/);
    const page = await rig.click("core:s:go", { values: ["tickets"] });
    assert.match(answer(page), new RegExp(`<@&${MEMBER_ROLE}> can't be pinged yet, because the server doesn't let anyone mention it`));

    // A message in a ticket: its query and one write, no Discord call; a staff answer flips the side and moves the timer.
    const member = await rig.message("more details", { channel: thread, user: bo });
    assert.deepEqual([member.sql.filter(sql => /tickets_/.test(sql)).length, member.calls.length], [2, 0]);
    const staff = await rig.message("on it", { channel: thread, user: cy });
    assert.deepEqual([staff.sql.filter(sql => /tickets_/.test(sql)).length, staff.calls.length], [2, 0]);
    assert.ok(staff.sql.some(sql => /core_timers/.test(sql)));
    assert.deepEqual([ticket(rig).last_side, ticket(rig).first_reply_by], ["staff", IDS.cy]);

    // No Transcripts channel: the file goes onto the closed staff card.
    ok(await rig.command("ticket close", {}, { channel: thread, user: cy }));
    const posted = (await drain(rig)).flatMap(edits).find(edit => edit.messageId === staffCard)!;
    assert.deepEqual((posted.message as { files: Array<{ name: string }> }).files.map(file => file.name), ["support-1.txt"]);
    // A rating and its comment, on the closed staff card.
    const closedCard = String(ticket(rig).closed_message_id);
    ok(await rig.click("tickets:rate:1:5", { messageId: closedCard, channel: thread, user: bo }));
    const comment = await rig.click("tickets:rnote:1", { messageId: closedCard, channel: thread, modal: "tickets-rating", fields: { comment: "Quick help" }, user: bo });
    ok(comment);
    assert.equal(ticket(rig).rating_note, "Quick help");
    assert.equal(answer(comment), "Thanks. The staff will see your comment.");
    assert.match(textOf(edits(comment).find(edit => edit.messageId === staffCard)!.message), /Rated ★★★★★ by <@300000000000000002>\.[\s\S]*> Quick help/);

    // A thread deleted by hand: the next post there finds it gone, and the ticket is closed.
    const gone = madeIn(unmentionable);
    rig.refuse.set(gone, "Unknown Channel (10003)");
    const answered = Date.now() - 86_400_000;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 2", answered);
    await fire(rig, 2, answered + 86_400_000);
    assert.deepEqual([ticket(rig, 2).status, ticket(rig, 2).close_reason], ["closed", "The ticket's thread was deleted."]);
  } finally { rig.close(); }
});

test("the FAQ channel is read for the AI (an unreadable one is said); a full category gets an overflow", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { faqChannel: FAQ, maxOpen: 5 });
    rig.addHistory(FAQ, "Q: Opening hours? A: 9 to 5, every day.");
    let state = "";
    decides(rig, 1, 0.1);
    const decide = rig.decide;
    rig.decide = async request => { state = JSON.stringify("state" in request ? request.state : ""); return decide(request); };
    ok(await openSupport(rig, panelId));
    await drain(rig);
    assert.match(state, /9 to 5, every day/);
    rig.exec("update tickets_faq set read_at = 0");
    rig.refusals.set(`fetchMessages:${FAQ}`, "Missing Access (50001)");
    rig.exec("delete from core_cooldowns");
    ok(await openSupport(rig, panelId));
    await drain(rig);
    assert.match(problems(rig, "faq")[0]!.detail, /I can't read <#200000000000000042>\. Add me to that channel, or add your FAQ with \/panel\./);
  } finally { rig.close(); }

  // Discord's 50 channels in the category: an overflow category, "Tickets 2", and the ticket goes there.
  const createChannel = RecordingDiscordHost.prototype.createChannel;
  RecordingDiscordHost.prototype.createChannel = async function (this: RecordingDiscordHost, options) {
    if (options.category === CATEGORY) throw new Error("Maximum number of channels in category reached (50) (30013)");
    return createChannel.call(this, options);
  };
  const full = await TemplateRig.start(["tickets"], pool);
  try {
    CHANNELS.set(CATEGORY, { type: "category", name: "Tickets" });
    const { panelId } = await panel(full);
    set(full, { where: "channel", category: CATEGORY });
    const opened = await openSupport(full, panelId);
    ok(opened);
    const made = called(opened, "createChannel").map(call => call.args[0] as { name: string; type?: string; category?: string });
    assert.deepEqual(made.map(options => [options.name, options.type ?? "text"]), [["support-1", "text"], ["Tickets 2", "category"], ["support-1", "text"]]);
    assert.match(problems(full, "overflow")[0]!.detail, /is full, so new ticket channels go in <#\d+>/);
    assert.equal(made[2]!.category, full.query<{ overflow: string }>("select overflow from tickets_state")[0]!.overflow.replace(/[[\]"]/g, ""));
  } finally {
    full.close();
    RecordingDiscordHost.prototype.createChannel = createChannel;
  }
});
