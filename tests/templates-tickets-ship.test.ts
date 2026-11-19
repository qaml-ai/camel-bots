// The tickets template, the last fixes before it shipped, one test each, run through the real runtime like the other
// tickets test files. SF1: a transcript over an event's 32 files waits
// for the next event, never dropped. SF2: the staff channel's access problem and Move's are two. SF3: a rate-limited
// rename keeps the old name and the Move goes on. Then the small ones. The helpers are a smaller copy of round 2's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { DecisionAnswer, DecisionItem } from "../src/types.ts";
import { fillTemplate } from "../templates/lib/core/text.ts";
import { TEXT } from "../templates/lib/tickets/config.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041", LOG = "200000000000000042", CATEGORY = "200000000000000077";
const bo = { id: IDS.bo, name: "Bo" };
const NEED = "I paid but didn't get my role";
const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";

const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, `${run?.outcome.error ?? "no run"}\n${run?.logs.join("\n")}`);
const set = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const words = (message: unknown) => (typeof message === "string" ? message : textOf(message));
const sends = (run: Run, channel: string) => run.calls.filter(call => call.method === "send" && call.args[0] === channel).map(call => call.args[1]);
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
const problems = (rig: TemplateRig, purpose: string) => rig.query<{ detail: string }>("select detail from core_problems where module = 'tickets' and purpose = ?", purpose).map(row => row.detail);
const timerDue = (rig: TemplateRig, key: string, kind: string) =>
  rig.query<{ due: number }>("select due from core_timers where module = 'tickets' and kind = ? and key = ?", kind, key)[0]?.due;

async function panel(rig: TemplateRig) {
  const run = await rig.command("ticket panel", {}, { channel: IDS.general });
  ok(run);
  return { run, panelId: sentId(run, IDS.general) };
}
const openSupport = (rig: TemplateRig, panelId: string, user = bo, need = NEED) =>
  rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need }, user, channel: IDS.general });
/** Fire a ticket's timer as if it came due at `due`. */
async function fire(rig: TemplateRig, key: string, due: number, kind = "check"): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'tickets' and kind = ? and key = ?", due, kind, key);
  rig.alarms.set("core:timer", Math.max(due, Date.now()));
  const run = (await rig.alarm())!;
  ok(run);
  return run;
}
/** The bot's assembled files with some of the tickets module's changed (`from` must be in the file). */
async function bot(changes: Record<string, [string, string]>): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["tickets"]);
  for (const [name, [from, to]] of Object.entries(changes)) {
    const path = `lib/tickets/${name}`, before = files[path]!, after = before.replace(from, to);
    assert.notEqual(after, before, `${path}: ${from}`);
    files[path] = after;
  }
  return files;
}

// ---- SF1: a transcript over an event's 32 files waits, and posts in the next event --------------------------------

/** A minute passes in the queue: the lanes have room again, what waited is ready, and the drain runs. */
async function minute(rig: TemplateRig): Promise<Run> {
  rig.exec("delete from core_lanes");
  rig.exec("update core_queue set not_before = 0");
  rig.exec("update core_timers set due = ? where module = 'core'", Date.now() - 1_000);
  rig.alarms.set("core:timer", Date.now());
  const run = (await rig.alarm())!;
  ok(run);
  return run;
}

/** `count` closed tickets with a transcript job each (ticket 1 is the real one, the others its copies). */
async function manyTranscripts(rig: TemplateRig, count: number, settings: Record<string, unknown>): Promise<void> {
  const { panelId } = await panel(rig);
  set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5, ...settings });
  const thread = madeIn(await openSupport(rig, panelId));
  ok(await rig.command("ticket close", {}, { channel: thread, user: bo }));
  rig.addHistory(thread, "hello", { user: bo });
  rig.exec("delete from core_queue where kind <> 'transcript'");
  const base = ticket(rig), keys = Object.keys(base);
  for (let n = 2; n <= count; n++) {
    const channel = `2000000000000${String(n).padStart(5, "0")}`;
    rig.addHistory(channel, "hello, it's sorted now", { user: bo });
    const values: Row = { ...base, number: n, channel_id: channel };
    rig.exec(`insert into tickets_tickets (${keys.map(key => `"${key}"`).join(", ")}) values (${keys.map(() => "?").join(", ")})`, ...keys.map(key => values[key]));
    rig.exec("insert into core_queue (module, guild, kind, lane, data, tries, not_before) values ('tickets', ?, 'transcript', 'other', ?, 0, 0)", IDS.guildA, JSON.stringify({ n }));
  }
}
const marked = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from tickets_tickets where transcript_message_id <> ''")[0]!.n;
const jobsLeft = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'tickets'")[0]!.n;
const triedJobs = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from core_queue where tries > 0")[0]!.n;

test("SF1. 60 transcript jobs for the Transcripts channel: an event posts 32 files, the rest wait without a failed try, and every transcript is posted in the end", { skip, timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    await manyTranscripts(rig, 60, { transcriptChannel: LOG });
    assert.equal(jobsLeft(rig), 60);
    const first = await minute(rig);
    assert.equal(sends(first, LOG).length, 32, "an event may carry 32 files");
    assert.equal(marked(rig), 32);
    assert.equal(triedJobs(rig), 0, "Discord's limit for one event is a wait, not a failed try");
    assert.deepEqual(problems(rig, "transcript"), [], "and no refusal to show on the Tickets page");
    const logs: string[] = [...first.logs];
    for (let i = 0; i < 4 && jobsLeft(rig); i++) logs.push(...(await minute(rig)).logs);
    assert.equal(marked(rig), 60, "every transcript is posted");
    assert.equal(jobsLeft(rig), 0);
    assert.equal(logs.filter(line => /dropped/.test(line)).length, 0);
    assert.deepEqual(problems(rig, "transcript"), []);
  } finally { rig.close(); }
});

test("SF1. 60 transcript jobs onto the staff cards (no Transcripts channel): the edits over 32 files wait, none is dropped as done", { skip, timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    await manyTranscripts(rig, 60, {});
    const first = await minute(rig);
    const onCards = edits(first).filter(edit => (edit.message as { files?: unknown[] }).files?.length);
    assert.equal(onCards.length, 32, "an event may carry 32 files");
    assert.equal(marked(rig), 32);
    assert.equal(jobsLeft(rig), 28, "the rest are kept to run in the next event");
    assert.equal(triedJobs(rig), 0);
    for (let i = 0; i < 4 && jobsLeft(rig); i++) await minute(rig);
    assert.equal(marked(rig), 60, "every transcript is on its card");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from tickets_tickets where transcript_message_id <> staff_message_id")[0]!.n, 0);
  } finally { rig.close(); }
});

// ---- SF2: each place has its own access problem ------------------------------------------------------------------

/** The test server's Member role (src/app/preview.ts): Ticket staff from the setup card must be one of its roles. */
const MEMBER_ROLE = "100000000000000012", MODERATOR_ROLE = "100000000000000011";

test("SF2. the staff channel's access problem stays when a Move works, and a refused Move has its own: each clears only itself", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { run, panelId } = await panel(rig);
    const card = (run.actions.find(action => action.type === "reply") as { id: string }).id;
    set(rig, { staffRoles: [IDS.roleA] });
    ok(await rig.click("tickets:setup:make", { messageId: card }));
    // Ticket staff changes to the Member role, and Discord refuses: shown on the Tickets page, and roleA is still the one let
    // in. (A role of the test server: the setup card checks Ticket staff as /settings does.)
    rig.refusals.set("setPermissions", "Missing Permissions");
    ok(await rig.click("tickets:setup:roles", { messageId: card, values: [MEMBER_ROLE] }));
    assert.equal(problems(rig, "access").length, 1);
    rig.refusals.delete("setPermissions");
    // A channel ticket is moved to another team, and that works.
    const s = JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'tickets'")[0]!.value);
    set(rig, { ...s, where: "channel", category: CATEGORY, team_report: [IDS.roleC] });
    const channel = madeIn(await openSupport(rig, panelId));
    ok(await rig.click("tickets:move:1", { channel, values: ["report"] }));
    assert.equal(problems(rig, "access").length, 1, "the staff channel's problem is still there");
    assert.deepEqual(JSON.parse(rig.query<{ made_roles: string }>("select made_roles from tickets_state")[0]!.made_roles), [IDS.roleA]);
    // A Move that Discord refuses is shown too, apart from it.
    rig.refusals.set("setPermissions", "Missing Permissions");
    ok(await rig.click("tickets:move:1", { channel, values: ["support"] }));
    assert.equal(problems(rig, "move").length, 1);
    assert.equal(problems(rig, "access").length, 1);
    // The staff channel is fixed: its own problem goes, and the Move's stays until a Move works.
    rig.refusals.delete("setPermissions");
    ok(await rig.click("tickets:setup:roles", { messageId: card, values: [MEMBER_ROLE] }));
    assert.deepEqual(problems(rig, "access"), []);
    assert.equal(problems(rig, "move").length, 1);
    assert.deepEqual(JSON.parse(rig.query<{ made_roles: string }>("select made_roles from tickets_state")[0]!.made_roles), [MEMBER_ROLE]);
  } finally { rig.close(); }
});

test("a staff channel sync cut short by a busy Discord forgets no role it let in: the next change takes it out, the timer lets every staff role in again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { run } = await panel(rig);
    const card = (run.actions.find(action => action.type === "reply") as { id: string }).id;
    set(rig, { staffRoles: [IDS.roleA] });
    ok(await rig.click("tickets:setup:make", { messageId: card }));
    const madeRoles = () => [...(JSON.parse(rig.query<{ made_roles: string }>("select made_roles from tickets_state")[0]!.made_roles) as string[])].sort();
    const perms = (done: Run | undefined) => (done?.calls ?? []).filter(call => call.method === "setPermissions").map(call => [(call.args[1] as { role?: string }).role, call.args[2] === null ? "out" : "in"]);
    const real = rig.refusals.get.bind(rig.refusals);
    let n = 0;
    (rig.refusals as unknown as { get: (key: string) => string | Error | undefined }).get = (key: string) => (key === "setPermissions" && ++n === 2 ? BUSY : real(key));
    const member = await rig.click("tickets:setup:roles", { messageId: card, values: [MEMBER_ROLE] });
    delete (rig.refusals as unknown as { get?: unknown }).get;
    ok(member);
    // Member went in; taking roleA out was busy: both kept as let in.
    assert.deepEqual([perms(member), madeRoles()], [[[MEMBER_ROLE, "in"], [IDS.roleA, "out"]], [IDS.roleA, MEMBER_ROLE].sort()]);
    const moderator = await rig.click("tickets:setup:roles", { messageId: card, values: [MODERATOR_ROLE] });
    ok(moderator);
    assert.deepEqual([perms(moderator), madeRoles()], [[[MODERATOR_ROLE, "in"], [IDS.roleA, "out"], [MEMBER_ROLE, "out"]], [MODERATOR_ROLE]]);
    rig.exec("update core_timers set due = ? where module = 'tickets' and kind = 'sync'", Date.now() - 1_000);
    rig.alarms.set("core:timer", Date.now());
    const later = await rig.alarm();
    ok(later);
    assert.deepEqual([perms(later), madeRoles()], [[[MODERATOR_ROLE, "in"]], [MODERATOR_ROLE]]);
  } finally { rig.close(); }
});

for (const gone of ["Discord refused it: 404 (10009) Unknown Overwrite", "that role isn't in this server"]) test(`Rulings 66 and 71: taking out an overwrite Discord says isn't there (a grant that was busy) counts as out: no problem line, and the role is let in when it's back (${gone})`, { skip, timeout: 60_000 }, async t => {
  // Discord as it is: a role's overwrite exists only once a grant went through; deleting a missing one is 404 (10009).
  const host = RecordingDiscordHost.prototype, real = host.setPermissions;
  let busyGrant = false, memberIn = false;
  t.mock.method(host, "setPermissions", async function (this: RecordingDiscordHost, channel: string, target: { role?: string }, access: unknown) {
    if (target.role === MEMBER_ROLE && access && busyGrant) throw new Error(BUSY);
    if (target.role === MEMBER_ROLE && access === null && !memberIn) throw new Error(gone);
    await (real as (...args: unknown[]) => Promise<void>).call(this, channel, target, access);
    if (target.role === MEMBER_ROLE) memberIn = access !== null;
  });
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { run } = await panel(rig);
    const card = (run.actions.find(action => action.type === "reply") as { id: string }).id;
    set(rig, { staffRoles: [IDS.roleA] });
    ok(await rig.click("tickets:setup:make", { messageId: card }));
    const madeRoles = () => [...(JSON.parse(rig.query<{ made_roles: string }>("select made_roles from tickets_state")[0]!.made_roles) as string[])].sort();
    busyGrant = true;
    ok(await rig.click("tickets:setup:roles", { messageId: card, values: [IDS.roleA, MEMBER_ROLE] }));
    busyGrant = false;
    // Taken off Ticket staff before the timer: Discord has no overwrite to delete, which is out already.
    ok(await rig.click("tickets:setup:roles", { messageId: card, values: [IDS.roleA] }));
    assert.deepEqual([madeRoles(), problems(rig, "access")], [[IDS.roleA], []]);
    // Back on Ticket staff: let in, as it was never in.
    const back = await rig.click("tickets:setup:roles", { messageId: card, values: [IDS.roleA, MEMBER_ROLE] });
    ok(back);
    assert.equal(memberIn, true);
    assert.deepEqual(madeRoles(), [IDS.roleA, MEMBER_ROLE].sort());
  } finally { rig.close(); }
});

test("Ruling 59: the setup card failing to redraw after Make one for me keeps the channel and says so; pressing again makes no second one", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { run } = await panel(rig);
    const card = (run.actions.find(action => action.type === "reply") as { id: string }).id;
    set(rig, { staffRoles: [IDS.roleA] });
    rig.refusals.set("edit", "Unknown Message (10008)");
    const first = await rig.click("tickets:setup:make", { messageId: card });
    rig.refusals.delete("edit");
    ok(first);
    assert.equal(first.calls.filter(call => call.method === "createChannel").length, 1);
    assert.ok(first.actions.some(action => action.type === "reply" && textOf(action.message) === TEXT.setupSaved));
    const again = await rig.click("tickets:setup:make", { messageId: card });
    ok(again);
    assert.equal(again.calls.filter(call => call.method === "createChannel").length, 0);
  } finally { rig.close(); }
});

// ---- The new ticket's ping once, when the AI hands off before the staff card is posted ---------------------------

const faq = (rig: TemplateRig) => rig.exec("insert into tickets_faq (guild_id, text) values (?, ?) on conflict (guild_id) do update set text = excluded.text", IDS.guildA, "Q: How do I get verified? A: Press Verify in #welcome.");
/** The AI hands every ticket off to staff. */
function handsOff(rig: TemplateRig): void {
  const answer = (item: DecisionItem): { answers: Record<string, DecisionAnswer> } => ({
    answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] }, ...("answerable" in item.questions ? { answerable: { type: "noul", noul: 0.95 } } : {}) },
  });
  rig.decide = async request => ("items" in request ? { results: request.items.map(answer) } : answer(request));
  rig.ai = async () => ({ text: "", json: { answer: "", handOff: true } });
}
/** The queue's jobs while something is due within a few seconds. */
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
const pings = (runs: Run[], channel: string) => runs.flatMap(run => sends(run, channel)).map(words).filter(text => text.includes("🔔"));

test("the new ticket's ping comes once when the AI hands off before the welcome card could be sent (no staff channel)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    faq(rig);
    handsOff(rig);
    rig.refusals.set("send", BUSY);
    const opened = await openSupport(rig, panelId, bo, "How do I get verified?");
    const thread = madeIn(opened);
    rig.refusals.delete("send");
    const runs = [...(await drain(rig)), await fire(rig, "1", Date.now(), "staffcard")];
    assert.equal(pings(runs, thread).length, 1, "pinged by the hand-off, and not again by the late welcome");
    assert.ok(runs.flatMap(run => sends(run, thread)).map(words).some(text => /Support ticket #1/.test(text)), "the welcome card still comes");
  } finally { rig.close(); }
});

test("the new ticket's ping comes once when the staff channel was busy and the AI handed off: the staff card comes later without a ping", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    faq(rig);
    handsOff(rig);
    rig.refuse.set(STAFF, BUSY);
    const thread = madeIn(await openSupport(rig, panelId, bo, "How do I get verified?"));
    rig.refuse.delete(STAFF);
    const runs = [...(await drain(rig)), await fire(rig, "1", Date.now(), "staffcard")];
    assert.equal(pings(runs, thread).length + pings(runs, STAFF).length, 1, "one ping in all");
    assert.equal(sends(runs[runs.length - 1]!, STAFF).length, 1, "the staff card is posted");
    assert.ok(ticket(rig).staff_message_id);
  } finally { rig.close(); }
});

// ---- Pings asked on the bus in one busy minute each come ----------------------------------------------------------

// Another module that asks tickets for a ping on the bus, as the store would.
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "ping", group: "probe", description: "Ping", options: [{ name: "number", description: "Ticket", type: "string", required: true }, { name: "text", description: "Text", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    await core.emit("tickets:ping", { guild: event.guild ?? "", number: Number(event.options.number), text: String(event.options.text) });
    await ctx.reply({ content: "probe: asked", ephemeral: true });
  },
});`;

test("two pings asked on the bus while the staff channel is busy both come a minute later; the same one asked twice comes once", { skip, timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["tickets"]);
  const rig = await TemplateRig.start({ ...files, "lib/probe/index.ts": PROBE, "bot.ts": botTs([...modules, "probe"]) }, pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    madeIn(await openSupport(rig, panelId));
    const ping = (text: string) => rig.command("probe ping", { number: "1", text }, { channel: IDS.general });
    rig.refuse.set(STAFF, BUSY);
    for (const text of ["it is paid", "it is shipped", "it is paid"]) ok(await ping(text));
    const keys = rig.query<{ key: string }>("select key from core_timers where module = 'tickets' and kind = 'again' order by key").map(row => row.key);
    assert.equal(keys.length, 2, "one for each different ping");
    rig.refuse.delete(STAFF);
    const said = [];
    for (const key of keys) said.push(...sends(await fire(rig, key, Date.now(), "again"), STAFF).map(words));
    assert.equal(said.length, 2);
    assert.ok(said.some(text => /it is paid/.test(text)) && said.some(text => /it is shipped/.test(text)));
  } finally { rig.close(); }
});

// ---- A close asked on the bus while Discord is busy is not lost ---------------------------------------------------

const CLOSER = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "closer", title: "Closer",
  manifest: { commands: [{ name: "close", group: "closer", description: "Close", options: [{ name: "number", description: "Ticket", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    await core.emit("tickets:close", { guild: event.guild ?? "", number: Number(event.options.number), by: "", reason: "Delivered", outcome: "Delivered" });
    await ctx.reply({ content: "closer: asked", ephemeral: true });
  },
});`;

test("a close asked on the bus while Discord is busy leaves the ticket open, and a timer closes it a minute later with the reason and outcome", { skip, timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["tickets"]);
  const rig = await TemplateRig.start({ ...files, "lib/closer/index.ts": CLOSER, "bot.ts": botTs([...modules, "closer"]) }, pool);
  try {
    const { panelId } = await panel(rig);
    const thread = madeIn(await openSupport(rig, panelId));
    rig.refusals.set("send", BUSY);
    ok(await rig.command("closer close", { number: "1" }, { channel: IDS.general }));
    assert.equal(ticket(rig).status, "open", "the close was undone with the busy send");
    assert.ok(timerDue(rig, "1:close", "again"), "and asked again by a timer");
    rig.refusals.delete("send");
    const closed = await fire(rig, "1:close", Date.now(), "again");
    assert.equal(ticket(rig).status, "closed");
    assert.equal(ticket(rig).close_reason, "Delivered");
    assert.equal(ticket(rig).outcome, "Delivered");
    assert.match(sends(closed, thread).map(words).join("\n"), /closed/i);
    assert.equal(timerDue(rig, "1:close", "again"), undefined);
  } finally { rig.close(); }
});

// ---- CLAIM_LOCKS: a busy announcement leaves the claim and its lock in place -------------------------------------

test("CLAIM_LOCKS on: a busy announcement leaves the claim locked, posts once later and the next press says it is yours", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await bot({ "config.ts": ["export const CLAIM_LOCKS = false;", "export const CLAIM_LOCKS = true;"] }), pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { where: "channel", category: CATEGORY, maxOpen: 5, staffRoles: [IDS.roleA], ai: "off" });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    const channel = madeIn(await openSupport(rig, panelId));
    const cy = { id: IDS.cy, name: "Cy" };
    const send = "send:" + channel, since = Date.now();
    rig.refusals.set(send, BUSY);
    const claimed = await rig.click("tickets:claim:1", { channel, user: cy });
    ok(claimed);
    assert.equal(ticket(rig).claimed_by, IDS.cy);
    assert.deepEqual(claimed.calls.filter(call => call.method === "setPermissions").map(call => call.args.slice(0, 3)), [
      [channel, { role: IDS.roleA }, { allow: ["view", "history"], deny: ["send"] }],
      [channel, { user: IDS.cy }, { allow: ["view", "send", "history"] }],
    ]);
    const line = fillTemplate(TEXT.helpingNow, { opener: `<@${bo.id}>`, staff: `<@${cy.id}>` });
    assert.deepEqual(sends(claimed, channel).map(words), [line]);
    assert.ok(!claimed.actions.some(action => action.type === "send" && action.channel === channel));
    const due = timerDue(rig, "1:helping", "again");
    assert.ok(due && due >= since + 60_000 && due <= Date.now() + 60_000);
    rig.refusals.delete(send);
    const posted = await fire(rig, "1:helping", due, "again");
    assert.deepEqual(posted.actions.flatMap(action => action.type === "send" && action.channel === channel ? [words(action.message)] : []), [line]);
    assert.equal(timerDue(rig, "1:helping", "again"), undefined);
    const again = await rig.click("tickets:claim:1", { channel, user: cy });
    ok(again);
    assert.deepEqual(replies(again), [TEXT.yours]);
    assert.deepEqual(sends(again, channel), []);
    assert.deepEqual(again.calls.filter(call => call.method === "setPermissions"), []);
    assert.equal(timerDue(rig, "1:helping", "again"), undefined);
  } finally { rig.close(); }
});

// ---- An empty file from the form is nothing to keep, so it isn't listed as one that couldn't be kept --------------

/** `ctx.fetch` answered by `fakeFetch`: an empty text file for empty.log, a short one for any other. */
const FAKE_FETCH = `async function fakeFetch(url: string): Promise<any> {
  const answer = { status: 200, ok: true, headers: { "content-type": "text/plain" }, body: "", text: async () => "", json: async () => ({}) };
  return url.endsWith("/empty.log") ? answer : { ...answer, body: "line one" };
}`;
const attachment = (name: string, size: number) => ({ id: name, name, url: `https://cdn.example/${name}`, contentType: null, size });

test("an empty text file in the form is left out quietly: the others are kept, and nothing is listed as 'couldn't keep'", { skip, timeout: 60_000 }, async () => {
  const files = await bot({
    "config.ts": ['formTitle: "Report a member",\n    questions: [', 'formTitle: "Report a member",\n    questions: [\n      { id: "shots", type: "file", label: "Screenshots", required: false, max: 10 },'],
    "open.ts": ["ctx.fetch(file.url)", "fakeFetch(file.url)"],
  });
  files["lib/tickets/open.ts"] += `\n${FAKE_FETCH}\n`;
  const rig = await TemplateRig.start(files, pool);
  try {
    const { panelId } = await panel(rig);
    // The rig's click has no files option, so the event is run as the runtime would get it.
    const opened = await (rig as unknown as { run(event: unknown): Promise<Run> }).run({
      kind: "interaction", bot: "btemplatetest0001", guild: IDS.guildA, channel: IDS.general, user: bo, at: Date.now(), customId: "tickets:open:report", interaction: { id: "9", token: "rig" },
      message: { id: panelId }, modal: "tickets-report", fields: { who: "Mallory", what: "He sent me a scam link in DMs." }, files: { shots: [attachment("empty.log", 0), attachment("app.log", 2000)] },
    });
    ok(opened);
    const welcome = sends(opened, madeIn(opened))[0] as { files?: Array<{ name: string }> };
    assert.deepEqual((welcome.files ?? []).map(file => file.name), ["app.log"]);
    assert.doesNotMatch(words(welcome), /Couldn't keep/);
    assert.equal(JSON.parse(String(ticket(rig).extra)).tooBig, undefined);
  } finally { rig.close(); }
});

// ---- SF3: a rename Discord won't do doesn't stop a Move ----------------------------------------------------------

test("SF3. Move when Discord rate-limits the rename: the old name stays, the ticket is moved and told so, and the next Move may rename", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const { panelId } = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    const thread = madeIn(await openSupport(rig, panelId));
    rig.refusals.set("editThread", "You are being rate limited. Retry after 540000 ms (rate limited for 540000 ms)");
    const moved = await rig.click("tickets:move:1", { channel: thread, values: ["report"] });
    ok(moved);
    assert.equal(ticket(rig).type, "report");
    assert.match(replies(moved).join(" "), /^Moved\. Discord only lets me rename it twice in 10 minutes, so its name stays for now\./);
    assert.match(words(sends(moved, thread)[0]), /This ticket was moved to Report a member/);
    assert.equal(ticket(rig).renamed_at, 0, "no rename was made, so the next Move may try");
    // The limit is over: the next Move renames.
    rig.refusals.delete("editThread");
    const back = await rig.click("tickets:move:1", { channel: thread, values: ["support"] });
    ok(back);
    assert.match(replies(back).join(" "), /^Moved to Support\./);
    assert.ok(Number(ticket(rig).renamed_at) > 0);
  } finally { rig.close(); }
});
