// The tickets template, after its second review: one test for each finding it fixed,
// run through the real runtime like the other two tickets test files. The theme: a click changes Discord, then
// something throws busy ("slow down", "fetch failed", "timed out"), core undoes the click's writes, and Discord keeps
// the change. So a click writes first and acts after, and once a Discord change can't be undone nothing after it throws
// busy: it sets a timer instead. The helpers are a smaller copy of the round-1 file's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo, GuildMember } from "../src/types.ts";
import { IDS, lastMessage, TemplateRig, textOf, components, type Person, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041";
const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
const NEED = "I paid but didn't get my role";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";

const CHANNELS = new Map<string, Partial<ChannelInfo>>();
const getChannel = RecordingDiscordHost.prototype.getChannel;
RecordingDiscordHost.prototype.getChannel = async function (this: RecordingDiscordHost, channel: string) {
  const known = CHANNELS.get(channel);
  if (!known) return getChannel.call(this, channel);
  return { id: channel, guild: IDS.guildA, name: "help", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [], ...known } as ChannelInfo;
};
test.beforeEach(() => CHANNELS.clear());

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const set = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const words = (message: unknown) => (typeof message === "string" ? message : textOf(message));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel)).map(call => call.args[1]);
const sendText = (run: Run, channel?: string) => sends(run, channel).map(words).join("\n---\n");
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const edits = (run: Run) => run.actions.filter(action => action.type === "edit") as Array<{ messageId: string; channel: string; message: unknown }>;
const replies = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => ("message" in action ? words(action.message) : ""));
const sentId = (run: Run, channel: string) => {
  const sent = run.actions.find(action => action.type === "send" && action.channel === channel);
  assert.ok(sent && sent.type === "send", `nothing sent to ${channel}`);
  return sent.id;
};
const madeIn = (run: Run) => {
  const note = run.actions.find(action => action.type === "discord" && /^Made a private (thread|channel)/.test(action.note));
  assert.ok(note, `nothing made: ${replies(run).join(" ")} ${run.logs.join(" ")}`);
  return (note as { id: string }).id;
};
type Row = Record<string, string | number>;
const ticket = (rig: TemplateRig, n = 1) => rig.query<Row>("select * from tickets_tickets where guild_id = ? and number = ?", IDS.guildA, n)[0]!;
const ids = (message: unknown) => components(message).map(component => component.customId);
const problems = (rig: TemplateRig, purpose: string) => rig.query<{ detail: string }>("select detail from core_problems where module = 'tickets' and purpose = ?", purpose);
const timerDue = (rig: TemplateRig, key: string, kind: string) =>
  rig.query<{ due: number }>("select due from core_timers where module = 'tickets' and kind = ? and key = ?", kind, key)[0]?.due;
const jobs = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'tickets'")[0]!.n;
/** The text parts of a layout message, in all: Discord takes 4,000 characters of them. */
function layoutChars(message: unknown): number {
  let total = 0;
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "text" && typeof record.content === "string") total += record.content.length;
    if (record.type === "section" && Array.isArray(record.text)) total += (record.text as string[]).reduce((sum, text) => sum + text.length, 0);
    Object.values(record).forEach(walk);
  };
  walk(message);
  return total;
}

async function panel(rig: TemplateRig) {
  const run = await rig.command("ticket panel", {}, { channel: IDS.general });
  ok(run);
  return { run, panelId: sentId(run, IDS.general) };
}
const openSupport = (rig: TemplateRig, panelId: string, user = bo, need = NEED) =>
  rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need }, user, channel: IDS.general });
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
/** Fire a ticket's timer as if it came due at `due`. */
async function fire(rig: TemplateRig, key: string, due: number, kind = "check"): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'tickets' and kind = ? and key = ?", due, kind, key);
  rig.alarms.set("core:timer", Math.max(due, Date.now()));
  const run = (await rig.alarm())!;
  ok(run);
  return run;
}
/** A server with a staff channel and Cy on the staff (roleA). */
async function staffed(rig: TemplateRig, settings: Record<string, unknown> = {}) {
  const { panelId } = await panel(rig);
  set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5, ...settings });
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
  return panelId;
}
/** The bot's assembled files with some of the tickets module's changed (`from` must be in the file); `add` is appended to a file. */
async function bot(changes: Record<string, [string | RegExp, string]> = {}, add: Record<string, string> = {}): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["tickets"]);
  for (const [name, [from, to]] of Object.entries(changes)) {
    const path = `lib/tickets/${name}`, before = files[path]!, after = before.replace(from, to);
    assert.notEqual(after, before, `${path}: ${from}`);
    files[path] = after;
  }
  for (const [name, code] of Object.entries(add)) files[`lib/tickets/${name}`] += `\n${code}\n`;
  return files;
}

test("S9. a welcome card with five long paragraph answers is cut to fit: it is sent, with its Close button", { skip, timeout: 60_000 }, async () => {
  // A builder-added type: four more paragraph questions, and every answer many short lines (each line costs 2 for its "> ").
  const question = (id: string) => `{ id: "${id}", label: "Tell us about part ${id} of your problem please", style: "paragraph", max: 1000 }`;
  const rig = await TemplateRig.start(await bot({ "config.ts": [`description: "Questions and problems with anything here.",\n    questions: [{ id: "need"`, `description: "Questions and problems with anything here.",\n    questions: [${["a", "b", "c", "d"].map(question).join(", ")}, { id: "need"`] }), pool);
  try {
    const { panelId } = await panel(rig);
    const lines = "ok\n".repeat(330);
    const fields = Object.fromEntries(["a", "b", "c", "d", "need"].map(id => [id, lines]));
    const opened = await rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields, user: bo, channel: IDS.general });
    ok(opened);
    const thread = madeIn(opened);
    const welcome = sends(opened, thread)[0];
    assert.ok(layoutChars(welcome) <= 4000, `${layoutChars(welcome)} characters`);
    assert.ok(layoutChars(welcome) > 3000, "most of it is still there");
    assert.notEqual(ticket(rig).message_id, "", "the ticket has its welcome card");
    assert.ok(ids(welcome).includes("tickets:close:1"));
    assert.doesNotMatch(opened.logs.join("\n"), /not sent/);
  } finally { rig.close(); }
});

const openReport = (rig: TemplateRig, panelId: string, user = bo) =>
  rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Mallory", what: "He sent me a scam link in DMs." }, user, channel: IDS.general });

test("S3. Ping a role never mentions the role inside a private thread: it would add everyone in the role to it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await bot({ "config.ts": ["export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;"] }), pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { pingRole: IDS.roleB });
    // No staff channel: the ping goes in the ticket, naming only people who are in it.
    const opened = await openReport(rig, panelId);
    ok(opened);
    const thread = madeIn(opened);
    assert.match(sendText(opened, thread), /🔔 <@300000000000000001>, a new ticket is waiting\./);
    assert.doesNotMatch(sendText(opened, thread), /<@&/);
    // With a staff channel, the role is still pinged there (the staff card is no private thread).
    set(rig, { pingRole: IDS.roleB, logChannel: STAFF, staffRoles: [IDS.roleA] });
    rig.exec("delete from core_cooldowns");
    const staffed = await openReport(rig, panelId, cy);
    ok(staffed);
    assert.match(sendText(staffed, STAFF), new RegExp(`<@&${IDS.roleB}>`));
    assert.doesNotMatch(sendText(staffed, madeIn(staffed)), /<@&/);
  } finally { rig.close(); }
});

test("S1. Discord goes busy after the thread is made: the ticket is kept, its welcome and the staff's ping come a minute later, and a second press makes no second thread", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    rig.refusals.set("send", BUSY);
    const first = await openSupport(rig, panelId);
    ok(first);
    const thread = madeIn(first);
    assert.deepEqual([ticket(rig).status, ticket(rig).channel_id, ticket(rig).message_id], ["open", thread, ""]);
    assert.match(replies(first).join(" "), new RegExp(`Your ticket is open\\. Go to <#${thread}>\\.`));
    assert.ok(timerDue(rig, "1", "staffcard"), "the rest is set for a minute later");
    // The member presses again: the ticket they have, not a second thread.
    rig.refusals.delete("send");
    const again = await openSupport(rig, panelId);
    assert.equal(called(again, "createThread").length, 0);
    assert.match(replies(again).join(" "), /You already have a Support ticket open/);
    // The timer posts the welcome card and the ping, each once.
    const retried = await fire(rig, "1", Date.now(), "staffcard");
    const shown = sends(retried, thread);
    assert.match(words(shown[0]), /Support ticket #1[\s\S]*I paid but didn't get my role/);
    assert.deepEqual(ids(shown[0]), ["tickets:close:1"]);
    assert.equal(words(shown[1]), "🔔 <@300000000000000001>, a new ticket is waiting.");
    assert.equal(shown.length, 2);
    assert.notEqual(ticket(rig).message_id, "");
    assert.equal(timerDue(rig, "1", "staffcard"), undefined, "nothing left to do");
    assert.equal(sends(await fire(rig, "1", Date.now(), "staffcard"), thread).length, 0, "and a second run says nothing again");
  } finally { rig.close(); }
});

test("S1. a busy Discord in the other steps after the thread is made (Ping a role's role read, adding the pinged) keeps the ticket too", { skip, timeout: 60_000 }, async () => {
  // The role read for Ping a role.
  const pinging = await TemplateRig.start(await bot({ "config.ts": ["export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;"] }), pool);
  try {
    const panelId = await staffed(pinging, { pingRole: IDS.roleB });
    pinging.refusals.set("listRoles", BUSY);
    const opened = await openSupport(pinging, panelId);
    ok(opened);
    assert.equal(ticket(pinging).status, "open");
    assert.equal(sends(opened, STAFF).length, 0);
    assert.ok(timerDue(pinging, "1", "staffcard"));
    pinging.refusals.delete("listRoles");
    const retried = await fire(pinging, "1", Date.now(), "staffcard");
    assert.match(sendText(retried, STAFF), /🔔 <@300000000000000001>/);
    assert.notEqual(ticket(pinging).staff_message_id, "");
  } finally { pinging.close(); }

  // A staff channel that refuses, and adding the pinged to the ticket (the way in without one) slowed down: no "Staff" ping.
  const adding = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(adding);
    adding.refuse.set(STAFF, "Missing Permissions");
    adding.refusals.set("addMember", BUSY);
    const opened = await openSupport(adding, panelId);
    ok(opened);
    const thread = madeIn(opened);
    assert.equal(ticket(adding).status, "open");
    assert.ok(timerDue(adding, "1", "staffcard"));
    assert.doesNotMatch(sendText(opened, thread), /Staff, a new ticket|a new ticket is waiting/);
    adding.refusals.delete("addMember");
    const retried = await fire(adding, "1", Date.now(), "staffcard");
    assert.equal(called(retried, "addMember").length, 1);
    assert.match(sendText(retried, thread), /🔔 <@300000000000000001>, a new ticket is waiting\./);
  } finally { adding.close(); }
});

test("S1. a thread made where no panel is, with Discord busy: the warning that members can't write there comes with the welcome and the ping, once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    rig.exec("delete from tickets_panels");
    CHANNELS.set(IDS.spam, { overwrites: [{ role: IDS.guildA, allow: [], deny: ["threads"] }] });
    rig.refusals.set("send", BUSY);
    const opened = await rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need: NEED }, user: bo, channel: IDS.spam });
    ok(opened);
    const thread = madeIn(opened);
    assert.equal(called(opened, "createThread")[0]!.args[0], IDS.spam);
    rig.refusals.delete("send");
    const retried = await fire(rig, "1", Date.now(), "staffcard");
    const shown = sends(retried, thread).map(words);
    assert.equal(shown.length, 3);
    assert.match(shown[0]!, /Support ticket #1/);
    assert.match(shown[1]!, /a new ticket is waiting/);
    assert.match(shown[2]!, new RegExp(`<@${IDS.bo}> can't write here, because members can't send messages in threads in <#${IDS.spam}>`));
    assert.equal(sends(await fire(rig, "1", Date.now(), "staffcard"), thread).length, 0);
  } finally { rig.close(); }
});

/** The Report form with a file field, and `ctx.fetch` answered by `fakeFetch`, which gives what the runtime gives (src/runtime/run.ts, ctx.fetch): text as `body` with no `file`; a picture or other file as `file`. */
const FAKE_FETCH = `async function fakeFetch(url: string): Promise<any> {
  const answer = { status: 200, ok: true, headers: {}, body: "", text: async () => "", json: async () => ({}) };
  if (url.endsWith("/boom.png")) throw new Error("fetch failed");
  if (url.endsWith("/slow.pdf")) throw new Error("timed out");
  if (url.endsWith("/gone.log")) return { ...answer, status: 404, ok: false };
  if (/\\.(log|json)$/.test(url)) return { ...answer, headers: { "content-type": "text/plain" }, body: "line one\\nline two, with ünïcode" };
  return { ...answer, headers: { "content-type": "image/png" }, file: { name: "x.png", data: new Uint8Array(3), contentType: "image/png" } };
}`;
const withFiles = () => bot({
  "config.ts": ['formTitle: "Report a member",\n    questions: [', 'formTitle: "Report a member",\n    questions: [\n      { id: "shots", type: "file", label: "Screenshots", required: false, max: 10 },'],
  "open.ts": ["ctx.fetch(file.url)", "fakeFetch(file.url)"],
}, { "open.ts": FAKE_FETCH });
const MiB = 1024 * 1024;
const attachment = (name: string, size: number) => ({ id: name, name, url: `https://cdn.example/${name}`, contentType: null, size });
/** Bo sends the Report form with files (the rig's click has no files option). */
const reportWithFiles = (rig: TemplateRig, panelId: string, files: ReturnType<typeof attachment>[]) =>
  (rig as unknown as { run(event: unknown): Promise<Run> }).run({
    kind: "interaction", bot: "btemplatetest0001", guild: IDS.guildA, channel: IDS.general, user: bo, at: Date.now(), customId: "tickets:open:report", interaction: { id: "9", token: "rig" },
    message: { id: panelId }, modal: "tickets-report", fields: { who: "Mallory", what: "He sent me a scam link in DMs." }, files: { shots: files },
  });
const fileNames = (message: unknown) => ((message as { files?: Array<{ name: string }> }).files ?? []).map(file => file.name);

test("S1. a file that can't be fetched (\"fetch failed\", \"timed out\", a 404) isn't kept and is listed; the ticket opens", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withFiles(), pool);
  try {
    const { panelId } = await panel(rig);
    const opened = await reportWithFiles(rig, panelId, [attachment("boom.png", 1000), attachment("slow.pdf", 1000), attachment("gone.log", 1000), attachment("fine.png", 1000)]);
    ok(opened);
    const thread = madeIn(opened);
    const welcome = sends(opened, thread)[0];
    assert.deepEqual(fileNames(welcome), ["fine.png"]);
    for (const name of ["boom.png", "slow.pdf", "gone.log"]) assert.match(words(welcome), new RegExp(`📎 ${name.replace(".", "\\.")}: Couldn't keep this file here`));
    assert.notEqual(ticket(rig).message_id, "");
    assert.equal(timerDue(rig, "1", "staffcard"), undefined);
  } finally { rig.close(); }
});

test("S1. the welcome card busy with files: the files (which last one event) are listed for the member, and the card comes a minute later without them", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withFiles(), pool);
  try {
    const { panelId } = await panel(rig);
    rig.refusals.set("send", BUSY);
    const opened = await reportWithFiles(rig, panelId, [attachment("fine.png", 1000)]);
    ok(opened);
    const thread = madeIn(opened);
    assert.equal(ticket(rig).message_id, "");
    rig.refusals.delete("send");
    const retried = await fire(rig, "1", Date.now(), "staffcard");
    const welcome = sends(retried, thread)[0];
    assert.deepEqual(fileNames(welcome), []);
    assert.match(words(welcome), /📎 fine\.png: Couldn't keep this file here\. Please post it in this ticket\./);
    assert.deepEqual(JSON.parse(String(ticket(rig).extra)).files, undefined);
  } finally { rig.close(); }
});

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
const faq = (rig: TemplateRig) => rig.exec("insert into tickets_faq (guild_id, text) values (?, ?) on conflict (guild_id) do update set text = excluded.text", IDS.guildA, "Q: How do I get verified? A: Press Verify in #welcome.");

test("S2. \"I still need help\" with the staff channel busy changes nothing (the card keeps its buttons), so the next press pings staff once and the request is off", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    const answered = Date.now() - DAY;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    const request = sentId(await fire(rig, "1", answered + DAY), thread);
    const asked = Number(ticket(rig).close_asked_at);
    assert.ok(asked > 0);

    rig.refuse.set(STAFF, BUSY);
    const busy = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    assert.equal(busy.outcome.ok, false, "the press is left for a retry");
    assert.equal(edits(busy).some(edit => edit.messageId === request), false, "the request card keeps its buttons");
    assert.doesNotMatch(replies(busy).join(" "), /It stays open/);
    assert.deepEqual([Number(ticket(rig).close_asked_at), ticket(rig).last_side], [asked, "staff"]);

    rig.refuse.delete(STAFF);
    const keep = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    ok(keep);
    assert.deepEqual(ids(edits(keep).find(edit => edit.messageId === request)!.message), []);
    assert.match(words(edits(keep).find(edit => edit.messageId === request)!.message), /It stays open, and the staff will be with you/);
    assert.equal(sends(keep, STAFF).length, 1);
    assert.match(sendText(keep, STAFF), /needs a person/);
    assert.deepEqual([Number(ticket(rig).close_asked_at), ticket(rig).last_side], [0, "member"]);
    // A second press (the card is stale) pings nobody.
    const second = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    ok(second);
    assert.equal(sends(second, STAFF).length, 0);
  } finally { rig.close(); }
});

test("S2. \"I need a person\" with the staff channel busy changes nothing (no \"I've let the staff know\", the AI cards keep their buttons); the next press does it all once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    faq(rig);
    decides(rig, 1, 0.95);
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome.", handOff: false } });
    const thread = madeIn(await openSupport(rig, panelId, bo, "How do I get verified?"));
    const [answered] = await drain(rig);
    const aiCard = sentId(answered!, thread);
    assert.equal(ticket(rig).ai_state, "answering");

    rig.refuse.set(STAFF, BUSY);
    const busy = await rig.click("tickets:human:1", { messageId: aiCard, channel: thread, user: bo });
    assert.equal(busy.outcome.ok, false);
    assert.equal(edits(busy).some(edit => edit.messageId === aiCard), false);
    assert.doesNotMatch(replies(busy).join(" "), /let the staff know/);
    assert.equal(ticket(rig).ai_state, "answering");

    rig.refuse.delete(STAFF);
    const human = await rig.click("tickets:human:1", { messageId: aiCard, channel: thread, user: bo });
    ok(human);
    assert.deepEqual(ids(edits(human).find(edit => edit.messageId === aiCard)!.message), []);
    assert.match(replies(human).join(" "), /I've let the staff know/);
    assert.equal(sends(human, STAFF).length, 1);
    assert.equal(ticket(rig).ai_state, "off");
  } finally { rig.close(); }
});

test("S2. Reopen with the thread's unlock busy leaves the ticket closed (and its card as it was); the next press unlocks it first", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
    const closedCard = String(ticket(rig).closed_message_id);
    rig.refusals.set("editThread", BUSY);
    const busy = await rig.click("tickets:reopen:1", { messageId: closedCard, channel: thread, user: bo });
    assert.equal(busy.outcome.ok, false);
    assert.equal(ticket(rig).status, "closed", "not open while the thread is still locked");
    assert.equal(edits(busy).some(edit => edit.messageId === closedCard), false);
    assert.equal(ticket(rig).closed_message_id, closedCard);

    rig.refusals.delete("editThread");
    const reopened = await rig.click("tickets:reopen:1", { messageId: closedCard, channel: thread, user: bo });
    ok(reopened);
    assert.equal(ticket(rig).status, "open");
    assert.deepEqual(called(reopened, "editThread").map(call => call.args[1]), [{ archived: false, locked: false }]);
    assert.match(replies(reopened).join(" "), /reopened this ticket/);
  } finally { rig.close(); }
});

test("S2. once the thread is unlocked, a busy staff channel only delays the reopened ping: a timer says it a minute later, once", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
    rig.refuse.set(STAFF, BUSY);
    const reopened = await rig.click("tickets:reopen:1", { messageId: String(ticket(rig).closed_message_id), channel: thread, user: bo });
    ok(reopened);
    assert.equal(ticket(rig).status, "open");
    assert.match(replies(reopened).join(" "), /reopened this ticket/);
    assert.ok(timerDue(rig, "1:reopened", "again"), "the ping is set for a minute later");
    rig.refuse.delete(STAFF);
    const later = await fire(rig, "1:reopened", Date.now(), "again");
    assert.equal(sends(later, STAFF).length, 1);
    assert.match(sendText(later, STAFF), /Support #1 was reopened by <@300000000000000002>/);
    assert.equal(timerDue(rig, "1:reopened", "again"), undefined);
  } finally { rig.close(); }
});

test("S5. Move with no staff channel lets the new type's pinged into the thread before it pings them; a busy Discord undoes the move", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    const dee = "300000000000000004";
    set(rig, { staffRoles: [IDS.roleA], team_report: [IDS.roleB] });
    rig.roles.set(dee, new Set([IDS.roleB]));
    rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, dee);
    const thread = madeIn(await openSupport(rig, panelId));

    rig.refusals.set("addMember", BUSY);
    const busy = await rig.click("tickets:move:1", { channel: thread, values: ["report"] });
    assert.equal(busy.outcome.ok, false);
    assert.equal(ticket(rig).type, "support", "not moved");
    assert.equal(busy.actions.filter(action => action.type === "send").length, 0, "nothing said");

    rig.refusals.delete("addMember");
    const moved = await rig.click("tickets:move:1", { channel: thread, values: ["report"] });
    ok(moved);
    assert.deepEqual(called(moved, "addMember").map(call => call.args[1]), [dee]);
    assert.ok(JSON.parse(String(ticket(rig).joined)).includes(dee));
    assert.match(sendText(moved, thread), new RegExp(`moved to Report a member\\. 🔔 <@${IDS.ada}> <@${dee}>`));
  } finally { rig.close(); }
});

test("S5. after the move is said in the ticket, a busy staff channel only delays the staff's ping: a timer says it a minute later", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    rig.refuse.set(STAFF, BUSY);
    const moved = await rig.click("tickets:move:1", { channel: thread, values: ["report"] });
    ok(moved);
    assert.equal(ticket(rig).type, "report");
    assert.match(sendText(moved, thread), /This ticket was moved to Report a member/);
    assert.ok(timerDue(rig, "1:moved", "again"));
    rig.refuse.delete(STAFF);
    assert.match(sendText(await fire(rig, "1:moved", Date.now(), "again"), STAFF), /Support #1 was moved to Report a member\. 🔔 <@300000000000000001>/);
  } finally { rig.close(); }
});

/** A server with a staff channel the bot made for roleA (Make one for me), and the setup card's id. */
async function madeStaffChannel(rig: TemplateRig) {
  const { run } = await panel(rig);
  const card = (run.actions.find(action => action.type === "reply") as { id: string }).id;
  set(rig, { staffRoles: [IDS.roleA] });
  const made = await rig.click("tickets:setup:make", { messageId: card });
  ok(made);
  const state = () => JSON.parse(rig.query<{ made_roles: string }>("select made_roles from tickets_state")[0]!.made_roles) as string[];
  assert.deepEqual(state(), [IDS.roleA]);
  return { card, channel: madeIn(made), state };
}

/** The test server's own roles (src/app/preview.ts): the setup card checks Ticket staff as /settings does. */
const MEMBER_ROLE = "100000000000000012", MODERATOR_ROLE = "100000000000000011";

test("S7. Ticket staff from the setup card: a busy Discord keeps the change and the staff channel follows a minute later, as /settings; a refusal is shown on the Tickets page and the roles stay as they were, to try again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { card, channel, state } = await madeStaffChannel(rig);
    const saved = () => JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value).staffRoles;
    // Busy: the change is kept (as /settings keeps it), every role it may have let in is on record (ruling 54), and the
    // `sync` timer is due.
    rig.refusals.set("setPermissions", BUSY);
    const busy = await rig.click("tickets:setup:roles", { messageId: card, values: [MEMBER_ROLE] });
    ok(busy);
    assert.deepEqual([saved(), state()], [[MEMBER_ROLE], [IDS.roleA, MEMBER_ROLE]]);
    assert.equal(problems(rig, "access").length, 0);
    assert.ok(timerDue(rig, IDS.guildA, "sync"));
    // The card says what the roles do, and nothing about who the staff channel lets in yet (it names the channel as before).
    const words = textOf(lastMessage(busy));
    assert.ok(words.includes("They can join, claim and close tickets."), words);
    assert.doesNotMatch(words, /\b(let in|now see|added to <#)/i);
    // The timer fires once Discord answers: the channel follows.
    rig.refusals.delete("setPermissions");
    const later = await fire(rig, IDS.guildA, Date.now(), "sync");
    assert.deepEqual(called(later, "setPermissions").map(call => [call.args[1], call.args[2] === null]), [[{ role: MEMBER_ROLE }, false], [{ role: IDS.roleA }, true]]);
    assert.deepEqual(state(), [MEMBER_ROLE]);
    assert.equal(timerDue(rig, IDS.guildA, "sync"), undefined);
    // Refused (the bot lacks Manage Roles): the old role is still in the channel, and the page says so.
    rig.refusals.set("setPermissions", "Missing Permissions");
    const refused = await rig.click("tickets:setup:roles", { messageId: card, values: [MODERATOR_ROLE] });
    ok(refused);
    assert.deepEqual(state(), [MEMBER_ROLE], "Member was not taken out, Moderator was not let in");
    assert.match(problems(rig, "access")[0]!.detail, new RegExp(`I couldn't change who can see <#${channel}>\\. <@&${MODERATOR_ROLE}>: Missing Permissions <@&${MEMBER_ROLE}>: Missing Permissions Give my role Manage Roles`));
    // Fixed: the next change does what's left, and the page is clear again.
    rig.refusals.delete("setPermissions");
    const fixed = await rig.click("tickets:setup:roles", { messageId: card, values: [MEMBER_ROLE, MODERATOR_ROLE] });
    ok(fixed);
    assert.deepEqual(called(fixed, "setPermissions").map(call => [call.args[1], call.args[2] === null]), [[{ role: MODERATOR_ROLE }, false]]);
    assert.deepEqual(state().sort(), [MODERATOR_ROLE, MEMBER_ROLE]);
    assert.equal(problems(rig, "access").length, 0);
  } finally { rig.close(); }
});

test("S7. a busy Discord at the setup card's redraw never undoes what Discord kept: Ticket staff stays saved, a made channel stays made", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { card, state } = await madeStaffChannel(rig);
    const saved = () => JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value);
    // The staff channel follows (Member in, roleA out); then Discord says wait at the card's redraw.
    rig.refusals.set("getServer", BUSY);
    const roles = await rig.click("tickets:setup:roles", { messageId: card, values: [MEMBER_ROLE] });
    ok(roles);
    assert.deepEqual(called(roles, "setPermissions").map(call => [call.args[1], call.args[2] === null]), [[{ role: MEMBER_ROLE }, false], [{ role: IDS.roleA }, true]]);
    assert.deepEqual([saved().staffRoles, state()], [[MEMBER_ROLE], [MEMBER_ROLE]]);
    rig.refusals.delete("getServer");
  } finally { rig.close(); }
  const fresh = await TemplateRig.start(["tickets"], pool);
  try {
    const { run } = await panel(fresh);
    const card = (run.actions.find(action => action.type === "reply") as { id: string }).id;
    set(fresh, { staffRoles: [IDS.roleA] });
    fresh.refusals.set("getServer", BUSY);
    const made = await fresh.click("tickets:setup:make", { messageId: card });
    ok(made);
    const channel = madeIn(made);
    const kept = JSON.parse(fresh.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value);
    assert.equal(kept.logChannel, channel, "the channel Discord made is the staff channel");
    fresh.refusals.delete("getServer");
    const again = await fresh.click("tickets:setup:make", { messageId: card });
    ok(again);
    assert.deepEqual(called(again, "createChannel"), [], "a second press makes no second channel");
  } finally { fresh.close(); }
});

test("S7. Ticket staff changed on the /settings page while Discord is busy: the change is kept (a hook's busy isn't retried by core), and the staff channel follows a minute later", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { state } = await madeStaffChannel(rig);
    rig.refusals.set("setPermissions", BUSY);
    const changed = await rig.click("core:s:set:tickets:staffRoles", { values: [IDS.roleB] });
    ok(changed);
    assert.match(rig.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value, new RegExp(IDS.roleB));
    assert.deepEqual(state(), [IDS.roleA, IDS.roleB], "every role it may have let in is on record (ruling 54)");
    assert.ok(timerDue(rig, IDS.guildA, "sync"));
    rig.refusals.delete("setPermissions");
    const later = await fire(rig, IDS.guildA, Date.now(), "sync");
    assert.deepEqual(called(later, "setPermissions").map(call => [call.args[1], call.args[2] === null]), [[{ role: IDS.roleB }, false], [{ role: IDS.roleA }, true]]);
    assert.deepEqual(state(), [IDS.roleB]);
    assert.equal(timerDue(rig, IDS.guildA, "sync"), undefined);
  } finally { rig.close(); }
});

test("S7. Move on a channel ticket: the old team's access is taken away, a refusal is shown on the Tickets page, and a busy Discord undoes the move", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { where: "channel", staffRoles: [IDS.roleA], team_report: [IDS.roleB] });
    const channel = madeIn(await openSupport(rig, panelId));
    rig.refusals.set("setPermissions", BUSY);
    const busy = await rig.click("tickets:move:1", { channel, values: ["report"] });
    assert.equal(busy.outcome.ok, false);
    assert.equal(ticket(rig).type, "support");
    assert.equal(busy.actions.filter(action => action.type === "send").length, 0);

    rig.refusals.set("setPermissions", "Missing Permissions");
    const refused = await rig.click("tickets:move:1", { channel, values: ["report"] });
    ok(refused);
    assert.equal(ticket(rig).type, "report");
    assert.match(problems(rig, "move")[0]!.detail, new RegExp(`<@&${IDS.roleA}>: Missing Permissions`));
    assert.match(sendText(refused, channel), /This ticket was moved to Report a member/);

    // Moving back, with Discord working: the problem is gone.
    rig.refusals.delete("setPermissions");
    ok(await rig.click("tickets:move:1", { channel, values: ["support"] }));
    assert.equal(problems(rig, "move").length, 0);
  } finally { rig.close(); }
});

test("S8. stats over more than 5,000 tickets count them all: the oldest open one is still 'open now', and the rating is the average of every rating", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    await openSupport(rig, panelId);
    const now = Date.now();
    for (let from = 0; from < 5000; from += 100) {
      const values: string[] = [];
      for (let k = from; k < from + 100; k++) values.push(`('${IDS.guildA}', ${k + 10}, 'support', '${IDS.cy}', 'closed', ${now - k * 60_000}, ${now - k * 60_000 + 3_600_000}, ${k < 1000 ? 5 : 3})`);
      rig.exec(`insert into tickets_tickets (guild_id, number, type, opener_id, status, opened_at, closed_at, rating) values ${values.join(",")}`);
    }
    const queue = await rig.command("ticket queue", {}, { user: cy });
    ok(queue);
    for (const days of [0, 7]) {
      const stats = await rig.click(`tickets:q:stats:${days}`, { messageId: rig.lastMessageId(queue), user: cy });
      ok(stats);
      const shown = words(edits(stats)[0]!.message);
      assert.match(shown, /\*\*5,001\*\* opened · \*\*5,000\*\* closed · \*\*1\*\* open now/, shown);
      // 1,000 five-star and 4,000 three-star ratings.
      assert.match(shown, /Rating \*\*3\.4\*\* ★ from 5,?000 ratings/, shown);
    }
  } finally { rig.close(); }
});

test("a last answer to a click that is busy doesn't undo the click: the claim stays, and the announcement in the ticket is not said twice", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    rig.refusals.set("reply", BUSY);
    const claimed = await rig.click("tickets:claim:1", { channel: thread, user: cy });
    ok(claimed);
    assert.equal(ticket(rig).claimed_by, IDS.cy);
    assert.match(sendText(claimed, thread), /🙋 <@300000000000000002>, <@300000000000000003> is helping you now\./);
  } finally { rig.close(); }
});

test("S6. the transcript onto the staff card (no Transcripts channel): a busy edit makes the job run again, and the card is marked as holding the file only once it does", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
    rig.addHistory(thread, "hello", { user: bo });
    rig.refusals.set("edit", BUSY);
    await drain(rig);
    assert.equal(ticket(rig).transcript_message_id, "", "not marked while the file isn't on the card");
    assert.equal(jobs(rig), 1, "the job is kept to run again");
    // Discord is back: the job runs again, and the file goes on the staff card.
    rig.refusals.delete("edit");
    rig.exec("update core_queue set not_before = 0");
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now());
    rig.alarms.set("core:timer", Date.now());
    const again = await rig.alarm();
    ok(again!);
    assert.equal(ticket(rig).transcript_message_id, ticket(rig).staff_message_id);
    assert.equal(jobs(rig), 0);
    const onCard = edits(again!).find(edit => edit.messageId === ticket(rig).staff_message_id)!;
    assert.deepEqual((onCard.message as { files: Array<{ name: string }> }).files.map(file => file.name), ["support-1.txt"]);
    assert.match(words(onCard.message), /Closed by <@300000000000000002>/);
  } finally { rig.close(); }
});

test("N1. closing with the thread's lock busy: the ticket closes, and a timer locks the thread a minute later", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    rig.refusals.set("editThread", BUSY);
    ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
    assert.equal(ticket(rig).status, "closed");
    assert.ok(timerDue(rig, "1:lock", "again"));
    rig.refusals.delete("editThread");
    const locked = await fire(rig, "1:lock", Date.now(), "again");
    assert.deepEqual(called(locked, "editThread").map(call => call.args[1]), [{ locked: true }]);
    assert.equal(timerDue(rig, "1:lock", "again"), undefined);
  } finally { rig.close(); }
});

// Another module that asks for a ping on the bus, as the store would.
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "ping", group: "probe", description: "Ping", options: [{ name: "number", description: "Ticket", type: "string", required: true }, { name: "text", description: "Text", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    await core.emit("tickets:ping", { guild: event.guild ?? "", number: Number(event.options.number), text: String(event.options.text) });
    await ctx.reply({ content: "probe: asked", ephemeral: true });
  },
});`;

test("N3. a ping asked on the bus: busy sets a timer instead of losing it, typed mentions are shown not pinged, and a closed ticket is left alone", { skip, timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["tickets"]);
  const rig = await TemplateRig.start({ ...files, "lib/probe/index.ts": PROBE, "bot.ts": botTs([...modules, "probe"]) }, pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    const ping = (text: string) => rig.command("probe ping", { number: "1", text }, { channel: IDS.general });
    const pinged = await ping("the order <@300000000000000009> is ready @everyone");
    ok(pinged);
    assert.match(sendText(pinged, STAFF), /🔔 <@300000000000000001>, the order <​@300000000000000009> is ready @​everyone/);
    // Busy.
    rig.refuse.set(STAFF, BUSY);
    const busy = await ping("it is paid");
    ok(busy);
    assert.equal(busy.actions.filter(action => action.type === "send").length, 0, "refused, so nothing was posted");
    const key = rig.query<{ key: string }>("select key from core_timers where module = 'tickets' and kind = 'again'")[0]?.key ?? "";
    assert.match(key, /^1:ping:/);
    rig.refuse.delete(STAFF);
    assert.match(sendText(await fire(rig, key, Date.now(), "again"), STAFF), /🔔 <@300000000000000001>, it is paid/);
    // Closed: nobody is pinged.
    ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
    assert.equal(sends(await ping("too late"), STAFF).length, 0);
  } finally { rig.close(); }
});

test("N4. staff pressing \"Yes, close it\" on a close request don't say the opener said it's sorted", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await staffed(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    const answered = Date.now() - DAY;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    const request = sentId(await fire(rig, "1", answered + DAY), thread);
    ok(await rig.click("tickets:done:1", { messageId: request, channel: thread, user: ada }));
    assert.equal(ticket(rig).close_reason, "");
    // The opener's own word still counts.
    rig.exec("delete from core_cooldowns");
    const second = madeIn(await openSupport(rig, panelId, cy));
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 2", answered);
    const askedAgain = sentId(await fire(rig, "2", answered + DAY), second);
    ok(await rig.click("tickets:done:2", { messageId: askedAgain, channel: second, user: cy }));
    assert.equal(ticket(rig, 2).close_reason, "Cy said it's sorted.");
  } finally { rig.close(); }
});

test("S4. a text file is kept: the runtime gives a fetched text file as a body, not a file", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withFiles(), pool);
  try {
    const { panelId } = await panel(rig);
    const opened = await reportWithFiles(rig, panelId, [attachment("app.log", 2000), attachment("data.json", 500), attachment("huge.log", 2 * MiB), attachment("shot.png", 1000)]);
    ok(opened);
    const welcome = sends(opened, madeIn(opened))[0] as { files: Array<{ name: string; data: unknown; contentType: string }> };
    assert.deepEqual(fileNames(welcome), ["app.log", "data.json", "shot.png"]);
    // The bytes are the file's text, as UTF-8.
    const log = welcome.files[0]!;
    assert.equal(Buffer.from(log.data as Uint8Array).toString("utf8"), "line one\nline two, with ünïcode");
    // A text file over the 1 MiB a body can hold isn't kept.
    assert.match(words(welcome), /📎 huge\.log: Couldn't keep this file here/);
    assert.deepEqual(JSON.parse(String(ticket(rig).extra)).tooBig, ["huge.log"]);
  } finally { rig.close(); }
});
