// The tickets template, critic round 1: one test for each finding it fixed (docs/templates/work/findings.md, "tickets:
// round 1"), run through the real runtime like tests/templates-tickets.test.ts. Its helpers are a smaller copy of that
// file's. The rig's test server has no channels of its own, so getChannel and fetchMember are given what a scenario needs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { ChannelInfo, FetchedMessage, GuildMember } from "../src/types.ts";
import { IDS, lastMessage, TemplateRig, textOf, components, type Person, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041", LOGS = "200000000000000043";
const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
const dee = { id: "300000000000000004", name: "Dee" };
const NEED = "I paid but didn't get my role";
const HOUR = 3_600_000, DAY = 24 * HOUR;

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
const words = (message: unknown) => (typeof message === "string" ? message : textOf(message));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel)).map(call => call.args[1]);
const sendText = (run: Run, channel?: string) => sends(run, channel).map(words).join("\n---\n");
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const edits = (run: Run) => run.actions.filter(action => action.type === "edit") as Array<{ messageId: string; channel: string; message: unknown }>;
const answer = (run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  return words(reply && "message" in reply ? reply.message : lastMessage(run));
};
const sentId = (run: Run, channel: string) => {
  const sent = run.actions.find(action => action.type === "send" && action.channel === channel);
  assert.ok(sent && sent.type === "send", `nothing sent to ${channel}`);
  return sent.id;
};
const madeIn = (run: Run) => {
  const note = run.actions.find(action => action.type === "discord" && /^Made a private (thread|channel)/.test(action.note));
  assert.ok(note, `nothing made: ${answer(run)}`);
  return (note as { id: string }).id;
};
type Row = Record<string, string | number>;
const ticket = (rig: TemplateRig, n = 1) => rig.query<Row>("select * from tickets_tickets where guild_id = ? and number = ?", IDS.guildA, n)[0]!;
const ids = (message: unknown) => components(message).map(component => component.customId);
const problems = (rig: TemplateRig, purpose: string) => rig.query<{ detail: string }>("select detail from core_problems where module = 'tickets' and purpose = ?", purpose);

async function panel(rig: TemplateRig) {
  const run = await rig.command("ticket panel", {}, { channel: IDS.general });
  ok(run);
  return { run, panelId: sentId(run, IDS.general) };
}
const openSupport = (rig: TemplateRig, panelId: string, user = bo, need = NEED) =>
  rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need }, user, channel: IDS.general });
const openReport = (rig: TemplateRig, panelId: string, user = bo, what = "He sent me a scam link in DMs.") =>
  rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Mallory", what }, user, channel: IDS.general });
/** Run the queue's jobs while something is due within a few seconds. */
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
/** A decide that answers urgency `score` and answerable `noul`. */
function decides(rig: TemplateRig, score: number, noul: number): void {
  rig.decide = async request => {
    const questions = "questions" in request ? request.questions : {};
    const answers: Record<string, unknown> = {};
    if ("urgency" in questions) answers.urgency = { type: "score", score, confidence: 0.9, probabilities: [0, 1, 0, 0] };
    if ("answerable" in questions) answers.answerable = { type: "noul", noul };
    return { answers } as never;
  };
}
/** A server with a staff channel and Cy on the staff (roleA). */
async function staffed(rig: TemplateRig, settings: Record<string, unknown> = {}) {
  const { panelId } = await panel(rig);
  set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5, ...settings });
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
  return panelId;
}
const faq = (rig: TemplateRig) => rig.exec("insert into tickets_faq (guild_id, text) values (?, ?) on conflict (guild_id) do update set text = excluded.text", IDS.guildA, "Q: How do I get verified? A: Press Verify in #welcome.");
/** The bot's assembled files with some of the tickets module's changed (`from` must be in the file). */
async function bot(changes: Record<string, [string | RegExp, string]> = {}): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["tickets"]);
  for (const [name, [from, to]] of Object.entries(changes)) {
    const path = `lib/tickets/${name}`, before = files[path]!, after = before.replace(from, to);
    assert.notEqual(after, before, `${path}: ${from}`);
    files[path] = after;
  }
  return files;
}

test("1. the AI hands a ticket over: it waits on staff since then, staff are reminded, and the member isn't asked to close it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    faq(rig);
    decides(rig, 1, 0.95);
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome.", handOff: false } });
    const opened = await openSupport(rig, panelId, bo, "How do I get verified?");
    const thread = madeIn(opened);
    const [answered] = await drain(rig);
    const aiCard = sentId(answered!, thread);
    assert.deepEqual([ticket(rig).last_side, ticket(rig).ai_state], ["bot", "answering"]);
    // An hour passes. "I need a person": staff are asked now, so the wait starts now.
    const before = Date.now();
    rig.exec("update tickets_tickets set last_at = ?, reminders = 1 where number = 1", before - HOUR);
    const human = await rig.click("tickets:human:1", { messageId: aiCard, channel: thread, user: bo });
    ok(human);
    const row = ticket(rig);
    assert.deepEqual([row.last_side, row.reminders, row.ai_state], ["member", 0, "off"]);
    assert.ok(Number(row.last_at) >= before && Number(row.asked_at) >= before, "the wait starts at the hand-off");
    // The next timer is a reminder for staff an hour on, not a close request to the member a day on.
    assert.equal(timerDue(rig, 1), Number(row.last_at) + HOUR);
    const reminded = await fire(rig, 1, Number(row.last_at) + HOUR);
    assert.match(sendText(reminded, STAFF), /⏰ Support #1 has waited 1 hour for an answer\./);
    assert.doesNotMatch(sendText(reminded, thread), /quiet|closes by itself/);
    assert.match(textOf(edits(human).find(edit => edit.messageId === row.staff_message_id)!.message), /Waiting for staff since/);
  } finally { rig.close(); }
});

/** Whether a message names someone with a live mention (not the defused `<` + zero-width space + `@` form). */
const mentioned = (text: string, id: string) => text.includes(`<@${id}>`) || text.includes(`<@&${id}>`);
const noLiveMention = (text: string) => assert.doesNotMatch(text, /<@&?\d/, text);

test("2. a mention never pulls anyone into a private thread: former staff, staff not in it, people named in reasons, outcomes and summaries", { skip, timeout: 90_000 }, async () => {
  // No staff channel: the pinged are let in and pinged in the ticket, but only those who are staff right now.
  const small = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(small);
    set(small, { staffRoles: [IDS.roleA], maxOpen: 5 });
    small.roles.set(dee.id, new Set([IDS.roleA]));
    // Cy opted in for Report and lost the role since; Dee is staff and opted in.
    small.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, IDS.cy);
    small.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, dee.id);
    decides(small, 1, 0.1);
    const opened = await openReport(small, panelId);
    ok(opened);
    const thread = madeIn(opened);
    const members = (called(opened, "createThread")[0]!.args[1] as { members: string[] }).members;
    assert.ok(!members.includes(IDS.cy), "former staff aren't added");
    assert.ok(members.includes(dee.id), "current staff on the list are");
    assert.ok(!mentioned(sendText(opened, thread), IDS.cy), "and aren't named");
    assert.deepEqual(JSON.parse(String(ticket(small).pinged)).sort(), [IDS.ada, dee.id].sort());
    assert.equal(small.query("select * from tickets_pings where user_id = ?", IDS.cy).length, 0, "they leave the ping list");

    // A reminder in the ticket names those in it, and not Eve, who is staff now but isn't in the thread.
    const eve = { id: "300000000000000005", name: "Eve" };
    small.roles.set(eve.id, new Set([IDS.roleA]));
    small.exec("update tickets_tickets set pinged = ? where number = 1", JSON.stringify([dee.id, eve.id, IDS.cy]));
    const reminded = await fire(small, 1, Number(ticket(small).opened_at) + HOUR);
    const said = sendText(reminded, thread);
    assert.ok(mentioned(said, dee.id), said);
    assert.ok(!mentioned(said, eve.id) && !mentioned(said, IDS.cy), said);
    assert.deepEqual(JSON.parse(String(ticket(small).pinged)), [dee.id, eve.id], "the list keeps the staff who are left, in or out of the thread");

    // Nobody in it is staff: the word Staff, no mention at all.
    small.exec("update tickets_tickets set pinged = ?, joined = '[]', reminders = 0 where number = 1", JSON.stringify([eve.id]));
    const none = await fire(small, 1, Number(ticket(small).opened_at) + HOUR);
    const noneSaid = sendText(none, thread);
    assert.match(noneSaid, /⏰ Staff, this ticket has waited 1 hour for an answer\./);
    noLiveMention(noneSaid);
  } finally { small.close(); }

  // A staff channel that refuses: the reminder falls back to the ticket, where Cy (pinged, staff) isn't, so isn't named.
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'support', 1)", IDS.guildA, IDS.cy);
    const opened = await openSupport(rig, panelId);
    const thread = madeIn(opened);
    rig.refuse.set(STAFF, "Missing Access (50001)");
    const reminded = await fire(rig, 1, Number(ticket(rig).opened_at) + HOUR);
    const said = sendText(reminded, thread);
    assert.match(said, /⏰ Staff, this ticket has waited 1 hour for an answer\./);
    noLiveMention(said);
    rig.refuse.delete(STAFF);

    // Words typed by staff, another module or the AI are shown, never pinged: the close reason (and its closed cards).
    const stranger = "300000000000000009";
    const closed = await rig.click("tickets:sclose:1", { messageId: sentId(opened, STAFF), channel: STAFF, modal: "tickets-staff-close", fields: { reason: `Banned <@${stranger}> @everyone`, when: "now" }, user: cy });
    ok(closed);
    const inThread = sends(closed, thread).map(words).join("\n");
    assert.match(inThread, /Closed by Staff\. Reason: Banned/, "Cy closed it from the staff card and isn't in the thread");
    noLiveMention(inThread);
    assert.doesNotMatch(inThread, /@everyone/);
    const staffEdit = edits(closed).filter(edit => edit.messageId === sentId(opened, STAFF)).map(edit => words(edit.message)).join("\n");
    assert.match(staffEdit, /Closed by <@300000000000000003>/, "the staff channel may name who closed it");
    assert.doesNotMatch(staffEdit, new RegExp(`<@${stranger}>`));
  } finally { rig.close(); }

  // The outcome (another module's) and the AI's summary are shown the same way, on the closed card and the staff card.
  const done = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(done);
    const opened = await openSupport(done, panelId);
    const thread = madeIn(opened);
    ok(await done.command("ticket close", { reason: "Done" }, { channel: thread, user: bo }));
    done.exec("update tickets_tickets set outcome = ?, summary = ? where number = 1", "<@&400000000000000002> Accepted", "Cy banned <@300000000000000009> @here.");
    const rated = await done.click("tickets:rate:1:5", { messageId: String(ticket(done).closed_message_id), channel: thread, user: bo });
    ok(rated);
    const shown = edits(rated).map(edit => words(edit.message)).join("\n");
    assert.match(shown, /Outcome: .*Accepted/);
    assert.match(shown, /Summary: Cy banned/);
    noLiveMention(shown.replace(/<@300000000000000002>|<@300000000000000003>/g, ""));
    assert.doesNotMatch(shown, /@here/, "@here is defused too");
  } finally { done.close(); }
});

const pings = (run: Run) => sends(run, STAFF).filter(message => /needs a person/.test(words(message))).length;

test("3. \"I need a person\" pings staff once, when the AI stops, and takes the buttons off every AI card", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    faq(rig);
    decides(rig, 1, 0.95);
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome.", handOff: false } });
    const thread = madeIn(await openSupport(rig, panelId, bo, "How do I get verified?"));
    const [first] = await drain(rig);
    const older = sentId(first!, thread);
    ok(await rig.message("It didn't work", { channel: thread, user: bo }));
    const [second] = await drain(rig);
    const newer = sentId(second!, thread);
    // Pressed on the older card: staff are pinged, and both cards lose their buttons.
    const one = await rig.click("tickets:human:1", { messageId: older, channel: thread, user: bo });
    ok(one);
    assert.equal(pings(one), 1);
    for (const id of [older, newer]) assert.deepEqual(ids(edits(one).find(edit => edit.messageId === id)!.message), [], id);
    // Again, on either card, with Staff silent: nobody is pinged.
    for (const id of [older, newer, older]) {
      const again = await rig.click("tickets:human:1", { messageId: id, channel: thread, user: bo });
      ok(again);
      assert.equal(pings(again), 0);
      assert.match(answer(again), /I've let the staff know/);
    }
  } finally { rig.close(); }
});

test("3. \"I still need help\" pings staff once, and the close request loses its buttons", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    const answered = Date.now() - DAY;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    const request = sentId(await fire(rig, 1, answered + DAY), thread);
    assert.ok(ticket(rig).close_asked_at);
    const first = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    ok(first);
    assert.equal(pings(first), 1);
    const card = edits(first).find(edit => edit.messageId === request)!.message;
    assert.deepEqual([ids(card), words(card)], [[], "Okay. It stays open, and the staff will be with you."]);
    assert.deepEqual([ticket(rig).close_asked_at, ticket(rig).last_side], [0, "member"]);
    for (let n = 0; n < 2; n++) {
      const again = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
      ok(again);
      assert.equal(pings(again), 0);
    }
  } finally { rig.close(); }
});

const fileOf = (message: unknown) => Buffer.from((message as { files: Array<{ data: Uint8Array }> }).files[0]!.data).toString("utf8");

test("4. the transcript DM is made from the job's one read and never has the staff notes", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await bot({ "config.ts": ["export const TRANSCRIPT_DM = false;", "export const TRANSCRIPT_DM = true;"] }), pool);
  try {
    const panelId = await staffed(rig, { transcriptChannel: LOGS });
    const opened = await openSupport(rig, panelId);
    const thread = madeIn(opened);
    rig.addHistory(thread, "Where is my role?", { user: bo });
    rig.addHistory(thread, "Looking now.", { user: cy });
    ok(await rig.click("tickets:note:1", { messageId: sentId(opened, STAFF), channel: STAFF, modal: "tickets-note", fields: { note: "secret staff note" }, user: cy }));
    ok(await rig.command("ticket close", {}, { channel: thread, user: cy }));
    const jobs = await drain(rig);
    const job = jobs.find(run => called(run, "dm").length)!;
    assert.ok(job, "the job sent the DM");
    assert.equal(called(job, "fetchMessages").length, 1, "one read of the thread");
    const dm = called(job, "dm")[0]!;
    assert.equal(dm.args[0], IDS.bo);
    assert.match(fileOf(dm.args[1]), /Looking now\./);
    assert.doesNotMatch(fileOf(dm.args[1]), /Staff notes|secret staff note/);
    // The staff's copy, in the Transcripts channel, still has the notes.
    assert.match(fileOf(sends(job, LOGS)[0]), /Staff notes\n.*secret staff note/);
  } finally { rig.close(); }
});

const MODERATOR = "100000000000000011";
const rolePings = (on: boolean) => bot(on ? { "config.ts": ["export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;"] } : {});

test("ROLE_PINGS is off: no role is pinged, the manifest doesn't ask for it, and Ping a role is hidden", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await rolePings(false), pool);
  try {
    assert.equal(rig.version.manifest.mentionRoles, undefined);
    const panelId = await staffed(rig, { pingRole: MODERATOR });
    const opened = await openSupport(rig, panelId);
    assert.doesNotMatch(sendText(opened, STAFF), /<@&/);
    const page = await rig.click("core:s:go", { values: ["tickets"] });
    assert.match(answer(page), /Ticket staff/, "the page is there");
    assert.doesNotMatch(answer(page), /Ping a role/);
  } finally { rig.close(); }
});

test("ROLE_PINGS on: only a new ticket's ping mentions the role, not reminders, hand-offs asked for by the member, or a move", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await rolePings(true), pool);
  try {
    assert.equal(rig.version.manifest.mentionRoles, true);
    const panelId = await staffed(rig, { pingRole: MODERATOR });
    faq(rig);
    decides(rig, 1, 0.1);
    // The AI can't answer: the ping it held back is the new ticket's, so it names the role.
    const opened = await openSupport(rig, panelId, bo, "How do I get verified?");
    assert.doesNotMatch(sendText(opened, STAFF), /🔔/, "held back while the AI may answer");
    const [handed] = await drain(rig);
    assert.match(sendText(handed!, STAFF), new RegExp(`🔔 <@${IDS.ada}> <@&${MODERATOR}>, Support #1 needs a person`));
    // Later pings name the staff only.
    const reminded = await fire(rig, 1, Number(ticket(rig).last_at) + HOUR);
    assert.match(sendText(reminded, STAFF), /⏰ Support #1 has waited 1 hour for an answer\. 🔔 <@300000000000000001>/);
    assert.doesNotMatch(sendText(reminded, STAFF), /<@&/);
    const moved = await rig.click("tickets:move:1", { channel: STAFF, values: ["report"], user: cy });
    assert.doesNotMatch(sendText(moved, STAFF), /<@&/);
  } finally { rig.close(); }
});

test("the daily sweep rotates through quiet tickets, and a ticket whose thread was deleted can't be reopened", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const old = Date.now() - 10 * DAY;
    await rig.message("warm up");
    for (let n = 1; n <= 30; n++) {
      const channel = String(500000000000000000n + BigInt(n));
      CHANNELS.set(channel, { type: "text" });
      rig.exec("insert into tickets_tickets (guild_id, number, type, opener_id, status, channel_id, last_at, opened_at) values (?, ?, 'support', ?, 'open', ?, ?, ?)", IDS.guildA, n, IDS.bo, channel, old + n, old);
    }
    const checkedCount = () => rig.query<{ n: number }>("select count(*) as n from tickets_tickets where checked_at > 0")[0]!.n;
    const first = await rig.schedule("core:sweep");
    ok(first);
    assert.equal(called(first, "getChannel").length, 25);
    assert.equal(checkedCount(), 25);
    // The next day it goes on with the five it hasn't checked, then the longest ago.
    rig.exec("delete from core_state where name = 'sweep_day'");
    const second = await rig.schedule("core:sweep");
    ok(second);
    assert.equal(checkedCount(), 30);
    assert.deepEqual(called(second, "getChannel").slice(0, 5).map(call => call.args[0]), [26, 27, 28, 29, 30].map(n => String(500000000000000000n + BigInt(n))));
  } finally { rig.close(); }

  // Deleted by hand: closed, no Reopen on the staff card, and pressing an old one is refused.
  const gone = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(gone);
    const opened = await openSupport(gone, panelId);
    const thread = madeIn(opened);
    gone.exec("update tickets_tickets set last_at = ? where number = 1", Date.now() - 8 * DAY);
    gone.refusals.set(`getChannel:${thread}`, "Unknown Channel (10003)");
    const swept = await gone.schedule("core:sweep");
    ok(swept);
    assert.deepEqual([ticket(gone).status, ticket(gone).close_reason], ["closed", "The ticket's thread was deleted."]);
    const staffEdit = edits(swept).find(edit => edit.messageId === sentId(opened, STAFF))!.message;
    assert.deepEqual(ids(staffEdit), [], "no Reopen button");
    const reopen = await gone.click("tickets:reopen:1", { messageId: sentId(opened, STAFF), channel: STAFF, user: cy });
    assert.equal(answer(reopen), "This ticket's thread or channel was deleted, so it can't be reopened.");
    assert.equal(ticket(gone).status, "closed");
  } finally { gone.close(); }
});

test("the welcome card stops saying the FAQ is being checked once the AI has answered", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    faq(rig);
    decides(rig, 1, 0.95);
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome.", handOff: false } });
    const opened = await openSupport(rig, panelId, bo, "How do I get verified?");
    const thread = madeIn(opened);
    assert.match(textOf(sends(opened, thread)[0]), /Checking our FAQ/);
    const [answered] = await drain(rig);
    const welcome = edits(answered!).find(edit => edit.messageId === sentId(opened, thread))!;
    assert.ok(welcome, "the card is drawn again");
    assert.doesNotMatch(textOf(welcome.message), /Checking our FAQ|Waiting for the staff/);
  } finally { rig.close(); }
});

test("the retention sweep wipes all of `extra` but another module's buttons", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    await rig.message("warm up");
    const old = Date.now() - 91 * DAY;
    const extra = JSON.stringify({ heading: "H", lines: ["x"], files: ["a.png"], tooBig: ["b.zip"], timedOut: true, closedHere: true, gone: true, ai: { 1: "an answer" }, rows: [{ type: "row", components: [{ type: "button", customId: "probe:acc:1", label: "Accept" }] }] });
    rig.exec("insert into tickets_tickets (guild_id, number, type, opener_id, status, closed_at, extra) values (?, 1, 'support', ?, 'closed', ?, ?)", IDS.guildA, IDS.bo, old, extra);
    rig.exec("insert into tickets_tickets (guild_id, number, type, opener_id, status, closed_at, extra) values (?, 2, 'support', ?, 'closed', ?, ?)", IDS.guildA, IDS.bo, old, JSON.stringify({ ai: { 1: "an answer" } }));
    rig.exec("insert into tickets_tickets (guild_id, number, type, opener_id, status, closed_at, extra) values (?, 3, 'support', ?, 'closed', ?, ?)", IDS.guildA, IDS.bo, Date.now(), extra);
    ok(await rig.schedule("core:sweep"));
    const rows = rig.query<{ number: number; extra: string }>("select number, extra from tickets_tickets order by number");
    assert.deepEqual(JSON.parse(rows[0]!.extra), { rows: JSON.parse(extra).rows });
    assert.equal(rows[1]!.extra, "{}");
    assert.equal(rows[2]!.extra, extra, "a recently closed ticket keeps its words");
  } finally { rig.close(); }
});

test("no prototype-compatibility migrations: one create table for each table, and numbering starts at 1", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["tickets"]);
  const store = files["lib/tickets/store.ts"]!;
  assert.doesNotMatch(store, /alter table/i);
  for (const table of ["tickets_tickets", "tickets_state", "tickets_pings", "tickets_panels", "tickets_faq"]) {
    assert.equal(store.split(`create table if not exists ${table} (`).length - 1, 1, table);
  }
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    ok(await openSupport(rig, panelId));
    assert.equal(ticket(rig).number, 1);
    assert.equal(rig.query<{ next_number: number }>("select next_number from tickets_state")[0]!.next_number, 2);
  } finally { rig.close(); }
});

test("an overflow category isn't kept for good: tickets go back to the category once it has room", { skip, timeout: 60_000 }, async () => {
  const CATEGORY = "200000000000000031";
  let full = true;
  const createChannel = RecordingDiscordHost.prototype.createChannel;
  RecordingDiscordHost.prototype.createChannel = async function (this: RecordingDiscordHost, options) {
    if (full && options.category === CATEGORY) throw new Error("Maximum number of channels in category reached (50) (30013)");
    return createChannel.call(this, options);
  };
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    CHANNELS.set(CATEGORY, { type: "category", name: "Tickets" });
    const { panelId } = await panel(rig);
    set(rig, { where: "channel", category: CATEGORY, maxOpen: 5 });
    const first = await openSupport(rig, panelId);
    ok(first);
    const overflow = rig.query<{ overflow: string }>("select overflow from tickets_state")[0]!.overflow.replace(/[[\]"]/g, "");
    assert.equal(ticket(rig).parent_id, overflow, "the first ticket went to the overflow");
    // Closed channels were deleted: the category has room again.
    full = false;
    rig.exec("delete from core_cooldowns");
    const second = await openSupport(rig, panelId);
    ok(second);
    assert.equal(ticket(rig, 2).parent_id, CATEGORY);
    assert.deepEqual(called(second, "createChannel").map(call => (call.args[0] as { category?: string }).category), [CATEGORY]);
    // Full again: the overflow takes it, no new category made.
    full = true;
    rig.exec("delete from core_cooldowns");
    const third = await openSupport(rig, panelId);
    ok(third);
    assert.equal(ticket(rig, 3).parent_id, overflow);
    assert.deepEqual(called(third, "createChannel").map(call => (call.args[0] as { category?: string }).category), [CATEGORY, overflow]);
  } finally {
    rig.close();
    RecordingDiscordHost.prototype.createChannel = createChannel;
  }
});

test("rolesNeeded on a type: only members with one of the roles can open it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await bot({ "config.ts": ['id: "appeal", name: "Appeal"', `id: "appeal", rolesNeeded: ["${IDS.roleA}"], name: "Appeal"`] }), pool);
  try {
    const { panelId } = await panel(rig);
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    const appeal = (user: typeof bo) => rig.click("tickets:open:appeal", { messageId: panelId, modal: "tickets-appeal", fields: { what: "A warning", why: "It was a joke, sorry about that." }, user });
    assert.equal(answer(await appeal(bo)), "Only members with the right role can open a Appeal ticket.");
    assert.equal(rig.query("select * from tickets_tickets").length, 0);
    ok(await appeal(cy));
    assert.equal(ticket(rig).opener_id, IDS.cy);
  } finally { rig.close(); }
});

const BUSY = "slow down: Discord asked the bot to wait (rate limit)";

test("a busy Discord is retried, never taken for a no: the staff card, a closed ticket's clean-up, adding a member", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    // The staff channel is slowed down as the ticket opens: nobody is pulled into the thread, and the card comes a minute later.
    rig.refuse.set(STAFF, BUSY);
    const opened = await openSupport(rig, panelId);
    ok(opened);
    const thread = madeIn(opened);
    assert.equal(ticket(rig).staff_message_id, "");
    assert.deepEqual((called(opened, "createThread")[0]!.args[1] as { members: string[] }).members, [IDS.bo]);
    assert.equal(called(opened, "addMember").length, 0);
    assert.doesNotMatch(sendText(opened, thread), /a new ticket is waiting/);
    assert.ok(timerDue(rig, 1, "staffcard"), "a retry is set");
    rig.refuse.delete(STAFF);
    const retried = await fire(rig, 1, Date.now(), "staffcard");
    assert.match(sendText(retried, STAFF), /🔔 <@300000000000000001>/);
    assert.notEqual(ticket(rig).staff_message_id, "");
    assert.equal(called(retried, "addMember").length, 0);

    // A busy Discord when a closed ticket's window ends: the clean-up runs again later, and no "couldn't archive" is said.
    ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
    rig.refusals.set("editThread", BUSY);
    await fire(rig, 1, Date.now() + DAY, "after");
    assert.equal(problems(rig, "delete").length, 0);
    assert.ok(timerDue(rig, 1, "after"), "the timer is kept to run again");

    // Adding a member while Discord is slowed down: not "they can't see the channel".
    rig.refusals.delete("editThread");
    rig.exec("delete from core_cooldowns");
    const second = madeIn(await openSupport(rig, panelId, cy));
    rig.refusals.set("addMember", BUSY);
    const added = await rig.command("ticket add-member", { member: "300000000000000009" }, { channel: second, user: ada });
    assert.equal(added.outcome.ok, false, "the event is left for a retry");
    assert.doesNotMatch(added.actions.map(action => ("message" in action ? words(action.message) : "")).join(" "), /can't see/);
  } finally { rig.close(); }
});

test("a busy Discord is no refusal, and a try that fails doesn't start the cooldown", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    // Slowed down: the member is told to try again, with what they wrote; staff hear nothing, and nothing is recorded as a fix.
    rig.refusals.set("createThread", "slow down: Discord asked the bot to wait (rate limit)");
    const busy = await openSupport(rig, panelId);
    ok(busy);
    assert.match(answer(busy), /Discord is busy right now, so I couldn't open your ticket\. Please press the button again in a minute\.[\s\S]*Here's what you wrote, so you can copy it\.[\s\S]*I paid but didn't get my role/);
    assert.equal(sends(busy, STAFF).length, 0);
    assert.equal(problems(rig, "open").length, 0);
    // A real refusal: said honestly to staff.
    rig.refusals.set("createThread", "Missing Permissions (50013)");
    const refused = await openSupport(rig, panelId);
    assert.match(sendText(refused, STAFF), /couldn't open a Support ticket/);
    assert.equal(problems(rig, "open").length, 1);
    // Neither started the wait: the next try, once it works, opens at once.
    rig.refusals.delete("createThread");
    const opened = await openSupport(rig, panelId);
    ok(opened);
    assert.equal(ticket(rig).status, "open");
    assert.equal(problems(rig, "open").length, 0, "the fix is gone from the page once a ticket opens");
    // Now the wait is on.
    assert.match(answer(await openSupport(rig, panelId)), /You just opened a ticket\. You can open another/);
  } finally { rig.close(); }
});

test("the welcome card holds the member's whole report; the setup card's AI line says what the AI reads, and goes when the AI is off", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const story = "He sent me a scam link in DMs. ".repeat(33).slice(0, 1000).trim();
    const { run, panelId } = await panel(rig);
    const line = (setup: Run) => answer(setup).split("\n").find(text => text.startsWith("-# The AI"));
    assert.equal(line(run), "-# The AI reads new tickets to sort them by how urgent they are. When a ticket closes, it also reads the whole ticket, staff notes included, to write a short summary for the staff. It answers members' questions only once you add a FAQ. You can turn it off on the Tickets page of /settings, with the rest of the settings.");
    const opened = await openReport(rig, panelId, bo, story);
    assert.ok(textOf(sends(opened, madeIn(opened))[0]).includes(story), "all 1,000 characters");
    // Sorting only, no summaries, and the AI off.
    set(rig, { ai: "sort", transcripts: false });
    assert.equal(line(await rig.command("ticket panel", {}, { channel: IDS.general })), "-# The AI reads new tickets to sort them by how urgent they are. You can turn it off on the Tickets page of /settings, with the rest of the settings.");
    set(rig, { ai: "off" });
    assert.equal(line(await rig.command("ticket panel", {}, { channel: IDS.general })), undefined);
  } finally { rig.close(); }
});

/** The Report form with a file field, and `ctx.fetch` answering each file from its own details (the rig's fetch has no files). */
const withFiles = () => bot({
  "config.ts": ['formTitle: "Report a member",\n    questions: [', 'formTitle: "Report a member",\n    questions: [\n      { id: "shots", type: "file", label: "Screenshots", required: false, max: 10 },'],
  "open.ts": ["ctx.fetch(file.url)", 'Promise.resolve({ ok: true, file: { name: file.name, data: new Uint8Array(3), contentType: "text/plain" } })'],
});
const MiB = 1024 * 1024;
const attachment = (name: string, size: number, id = name) => ({ id, name, url: `https://cdn.example/${name}`, contentType: null, size });
/** Bo sends the Report form with files (the rig's click has no files option). */
const reportWithFiles = (rig: TemplateRig, panelId: string, files: ReturnType<typeof attachment>[]) =>
  (rig as unknown as { run(event: unknown): Promise<Run> }).run({
    kind: "interaction", bot: "btemplatetest0001", guild: IDS.guildA, channel: IDS.general, user: bo, at: Date.now(), customId: "tickets:open:report", interaction: { id: "9", token: "rig" },
    message: { id: panelId }, modal: "tickets-report", fields: { who: "Mallory", what: "He sent me a scam link in DMs." }, files: { shots: files },
  });
const send = RecordingDiscordHost.prototype.send;
const refuseFiles = (on: boolean) => {
  RecordingDiscordHost.prototype.send = async function (this: RecordingDiscordHost, channel, message) {
    if (on && typeof message !== "string" && message.files?.length) throw new Error("Discord refused the files (50035)");
    return send.call(this, channel, message);
  };
};

test("files from a form: only the types and sizes a message can carry, 24 MiB in all; the row is stored first; a refused send goes again without the files", { skip, timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(await withFiles(), pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, maxOpen: 5 });
    // Kept: pictures and a PDF. Not kept, and listed: a program, a file over 8 MiB, and one past the 24 MiB in all.
    const opened = await reportWithFiles(rig, panelId, [
      attachment("proof.png", 2 * MiB), attachment("setup.exe", 1000), attachment("video.mp4", 9 * MiB), attachment("a.pdf", 8 * MiB), attachment("b.pdf", 8 * MiB), attachment("c.pdf", 7 * MiB), attachment("d.png", 1 * MiB)]);
    ok(opened);
    const thread = madeIn(opened);
    const welcome = sends(opened, thread)[0] as { files: Array<{ name: string }> };
    assert.deepEqual(welcome.files.map(file => file.name), ["proof.png", "a.pdf", "b.pdf", "d.png"], "2 + 8 + 8 + 1 MiB; c.pdf would make 25");
    const shown = textOf(welcome);
    for (const name of ["setup.exe", "video.mp4", "c.pdf"]) assert.match(shown, new RegExp(`📎 ${name.replace(".", "\\.")}: Couldn't keep this file here\\. Please post it in this ticket\\.`));
    assert.deepEqual(JSON.parse(String(ticket(rig).extra)).tooBig, ["setup.exe", "video.mp4", "c.pdf"]);
    assert.notEqual(ticket(rig).message_id, "");
  } finally { rig.close(); }

  // Discord refuses the message with its files: the row is there, and the card goes again without them.
  refuseFiles(true);
  const refused = await TemplateRig.start(await withFiles(), pool);
  try {
    const { panelId } = await panel(refused);
    const opened = await reportWithFiles(refused, panelId, [attachment("proof.png", 2 * MiB)]);
    ok(opened);
    const thread = madeIn(opened);
    assert.equal(ticket(refused).status, "open");
    const cards = sends(opened, thread).filter(message => /Report a member ticket/.test(textOf(message))) as Array<{ files?: unknown[] }>;
    assert.equal(cards.length, 2, "tried with the files, then without");
    assert.equal(cards[0]!.files?.length, 1);
    assert.equal(cards[1]!.files, undefined);
    assert.match(textOf(cards[1]), /📎 proof\.png: Couldn't keep this file here/);
    assert.notEqual(ticket(refused).message_id, "", "the ticket has its welcome card");
    assert.equal(JSON.parse(String(ticket(refused).extra)).files, undefined);
  } finally {
    refuseFiles(false);
    refused.close();
  }
});

test("the AI's second answer sees its earlier answer and every message since", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    faq(rig);
    decides(rig, 1, 0.95);
    const prompts: string[] = [];
    rig.ai = async request => { prompts.push(String(request.prompt)); return { text: "", json: { answer: `Press Verify, try ${prompts.length}.`, handOff: false } }; };
    const thread = madeIn(await openSupport(rig, panelId, bo, "How do I get verified?"));
    const [first] = await drain(rig);
    // The thread as Discord holds it: the AI's card (known by its id), then what Bo wrote since.
    const card = BigInt(sentId(first!, thread));
    const message = (id: bigint, content: string, who: { id: string; name: string; bot?: boolean }): FetchedMessage => ({ id: String(id), content, at: Date.now(), author: { id: who.id, name: who.name, avatar: "", bot: who.bot === true } });
    rig.history.set(thread, [message(card, "", { id: "400000000000000999", name: "bot", bot: true }), message(card + 1n, "I pressed it", bo), message(card + 2n, "and nothing happened", bo)]);
    ok(await rig.message("and nothing happened", { channel: thread, user: bo }));
    const [second] = await drain(rig);
    assert.match(sendText(second!, thread), /Press Verify, try 2\./);
    const lines = prompts[1]!.split("\n");
    const from = lines.indexOf("The ticket so far, in order (answer the member's newest words):");
    assert.ok(from > 0, prompts[1]);
    assert.deepEqual(lines.slice(from + 1, from + 5), [
      "What do you need help with?: How do I get verified?", "Your earlier answer: Press Verify, try 1.", "The member: I pressed it", "The member: and nothing happened"]);
    assert.equal(prompts[1]!.split("and nothing happened").length - 1, 1, "the newest message once");
  } finally { rig.close(); }
});

test("stats read numbers, not words: 5,000 closed tickets with long answers; a reopen keeps the first-answer time", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig, { maxOpen: 5 });
    const now = Date.now(), answers = JSON.stringify([{ label: "What do you need help with?", value: "x".repeat(600) }]);
    for (let from = 0; from < 5000; from += 50) {
      const values = Array.from({ length: 50 }, (_, k) => `('${IDS.guildA}', ${from + k + 10}, 'support', '${IDS.bo}', 'closed', ${now - (from + k) * 60_000}, ${now - (from + k) * 60_000 + 3_600_000}, ${now - (from + k) * 60_000 + 600_000}, '${answers}', 4, '["${IDS.cy}","${IDS.ada}","${dee.id}"]')`);
      rig.exec(`insert into tickets_tickets (guild_id, number, type, opener_id, status, opened_at, closed_at, first_reply_at, answers, rating, helpers) values ${values.join(",")}`);
    }
    const queue = await rig.command("ticket queue", {}, { user: cy });
    ok(queue);
    const started = await rig.click("tickets:q:stats:0", { messageId: rig.lastMessageId(queue), user: cy });
    ok(started);
    assert.match(answer(started), /\*\*5,000\*\* opened · \*\*5,000\*\* closed/);
    assert.match(answer(started), /Half got a first answer within \*\*10 minutes\*\*/);
  } finally { rig.close(); }

  // Closed, reopened and closed again: the first answer is still the first answer, from when staff were asked.
  const again = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(again);
    const opened = await openSupport(again, panelId);
    const thread = madeIn(opened);
    const now = Date.now();
    again.exec("update tickets_tickets set opened_at = ?, asked_at = ?, first_reply_at = ?, first_reply_by = ? where number = 1", now - 3 * HOUR, now - 3 * HOUR, now - 3 * HOUR + 20 * 60_000, IDS.cy);
    const closed = await again.command("ticket close", {}, { channel: thread, user: cy });
    ok(closed);
    ok(await again.click("tickets:reopen:1", { messageId: String(ticket(again).closed_message_id), channel: thread, user: bo }));
    assert.equal(ticket(again).asked_at, now - 3 * HOUR, "a reopen leaves when staff were first asked");
    ok(await again.command("ticket close", {}, { channel: thread, user: cy }));
    const stats = await again.click("tickets:q:stats:7", { user: cy });
    assert.match(answer(stats), /Half got a first answer within \*\*20 minutes\*\*/);
  } finally { again.close(); }
});

test("2. taking someone out of a ticket names them in words: a mention would add them to the thread again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    const guest = "300000000000000009";
    ok(await rig.command("ticket add-member", { member: guest }, { channel: thread, user: cy }));
    const removed = await rig.command("ticket remove-member", { member: guest }, { channel: thread, user: cy });
    ok(removed);
    assert.match(answer(removed), /➖ .* was taken out of this ticket by <@300000000000000003>\./);
    assert.ok(!mentioned(answer(removed), guest), answer(removed));
  } finally { rig.close(); }
});
