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
import { IDS, lastMessage, TemplateRig, textOf, components, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041", LOGS = "200000000000000043";
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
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
