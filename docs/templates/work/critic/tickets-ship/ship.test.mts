// Tickets ship review: round 2's probes again on the fixed branch, then the busy points after the thread exists that
// round 2's tests don't reach, the access problem's one key, a Move with the rename rate-limited, and the 1,000
// platform calls of one run (100 check timers due at once). Prints PROBE lines; asserts only what it needs to go on.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a41abe570d3d44585";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf, components } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041", CATEGORY = "200000000000000077";
const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
const bo = { id: IDS.bo, name: "Bo" };
const DAY = 86_400_000, HOUR = 3_600_000;
const words = (m: any) => (typeof m === "string" ? m : textOf(m));
const ids = (m: any) => components(m).map((c: any) => c.customId);
const set = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const ticket = (rig: any, n = 1) => rig.query("select * from tickets_tickets where guild_id = ? and number = ?", IDS.guildA, n)[0];
const made = (run: any) => (run.actions.find((a: any) => a.type === "discord" && /^Made a private (thread|channel)/.test(a.note)) as any)?.id;
const sentId = (run: any, channel: string) => run.actions.find((a: any) => a.type === "send" && a.channel === channel)?.id;
const sendsTo = (run: any, channel: string) => run.calls.filter((c: any) => c.method === "send" && c.args[0] === channel).map((c: any) => words(c.args[1]));
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => words(a.message));
const timers = (rig: any, kind: string) => rig.query("select key, due from core_timers where module = 'tickets' and kind = ?", kind);
const problems = (rig: any, purpose: string) => rig.query("select detail from core_problems where module = 'tickets' and purpose = ?", purpose).map((r: any) => r.detail);
const faq = (rig: any) => rig.exec("insert into tickets_faq (guild_id, text) values (?, ?) on conflict (guild_id) do update set text = excluded.text", IDS.guildA, "Q: How do I get verified? A: Press Verify in #welcome.");
async function drain(rig: any) {
  const runs: any[] = [];
  for (let i = 0; i < 6; i++) {
    const at = rig.alarms.get("core:timer");
    if (at === undefined || at > Date.now() + 5_000) break;
    const run = await rig.alarm();
    if (run) runs.push(run);
  }
  return runs;
}
async function fire(rig: any, key: string, due: number, kind = "check") {
  rig.exec("update core_timers set due = ? where module = 'tickets' and kind = ? and key = ?", due, kind, key);
  rig.alarms.set("core:timer", Math.max(due, Date.now()));
  return rig.alarm();
}
async function bot(changes: Record<string, [string, string]>) {
  const { files } = await assembleTemplate(["tickets"]);
  for (const [name, [from, to]] of Object.entries(changes)) {
    const path = `lib/tickets/${name}`, before = files[path]!, after = before.replace(from, to);
    assert.notEqual(after, before, `${path}: ${from}`);
    files[path] = after;
  }
  return files;
}
async function panel(rig: any) {
  const p = await rig.command("ticket panel", {}, { channel: IDS.general });
  return sentId(p, IDS.general);
}
const openSupport = (rig: any, panelId: string, need = "I paid for VIP but didn't get my role", user = bo) =>
  rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need }, user, channel: IDS.general });
/** Refuse the nth call of a method (counting from 1) with `error`, the others as the maps say. */
function refuseNth(rig: any, method: string, nth: number[], error = BUSY) {
  let count = 0;
  const get = rig.refusals.get.bind(rig.refusals);
  rig.refusals.get = (key: string) => (key === method && nth.includes(++count) ? error : get(key));
}
/** Every platform call of a run: Discord and SQL (kv and schedules aren't in the rig's lists). */
const platformCalls = (run: any) => run.calls.length + run.sql.length;

// ---- Round 2's probes, again ------------------------------------------------------------------------------------

test("r2 again: busy after the thread (all sends busy), then a second press", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    rig.refusals.set("send", BUSY);
    const first = await openSupport(rig, panelId);
    console.log(`PROBE r2-S1 busy open: ok=${first.outcome.ok} threads=${first.calls.filter((c: any) => c.method === "createThread").length} rows=${rig.query("select count(*) as n from tickets_tickets")[0].n} replies=${JSON.stringify(replies(first))} staffcard timer=${timers(rig, "staffcard").length}`);
    rig.refusals.delete("send");
    const second = await openSupport(rig, panelId);
    console.log(`PROBE r2-S1 second press: threads=${second.calls.filter((c: any) => c.method === "createThread").length} replies=${JSON.stringify(replies(second).map((r: string) => r.slice(0, 60)))}`);
  } finally { rig.close(); }
});

test("r2 again: I still need help / I need a person with the staff channel busy", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    const thread = made(await openSupport(rig, panelId));
    const answered = Date.now() - DAY;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    const request = sentId(await fire(rig, "1", answered + DAY), thread);
    rig.refuse.set(STAFF, BUSY);
    const keep = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    const edited = keep.actions.find((a: any) => a.type === "edit" && a.messageId === request);
    console.log(`PROBE r2-S2 keep busy: ok=${keep.outcome.ok} card edited=${!!edited} close_asked_at kept=${ticket(rig).close_asked_at !== 0}`);
    rig.refuse.delete(STAFF);
    const keep2 = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    console.log(`PROBE r2-S2 keep again: ok=${keep2.outcome.ok} staff told=${sendsTo(keep2, STAFF).length} close_asked_at=${ticket(rig).close_asked_at}`);

    rig.exec("delete from core_cooldowns");
    faq(rig);
    rig.decide = async (r: any) => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] }, ...("answerable" in r.questions ? { answerable: { type: "noul", noul: 0.95 } } : {}) } }) as never;
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome.", handOff: false } });
    const thread2 = made(await openSupport(rig, panelId, "How do I get verified?"));
    const [answered2] = await drain(rig);
    const aiCard = sentId(answered2, thread2);
    rig.refuse.set(STAFF, BUSY);
    const human = await rig.click("tickets:human:2", { messageId: aiCard, channel: thread2, user: bo });
    console.log(`PROBE r2-S2 human busy: ok=${human.outcome.ok} ai card edited=${human.actions.some((a: any) => a.type === "edit" && a.messageId === aiCard)} ai_state=${ticket(rig, 2).ai_state} replies=${JSON.stringify(replies(human))}`);
    rig.refuse.delete(STAFF);
    const human2 = await rig.click("tickets:human:2", { messageId: aiCard, channel: thread2, user: bo });
    console.log(`PROBE r2-S2 human again: ok=${human2.outcome.ok} staff pinged=${sendsTo(human2, STAFF).length} ai_state=${ticket(rig, 2).ai_state}`);
  } finally { rig.close(); }
});

test("r2 again: ROLE_PINGS on, no staff channel, a Report thread", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await bot({ "config.ts": ["export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;"] }), pool);
  try {
    const panelId = await panel(rig);
    set(rig, { pingRole: IDS.roleB });
    const r = await rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Mallory", what: "He sent me a scam link in DMs." }, user: bo });
    const thread = made(r);
    console.log(`PROBE r2-S3 role in thread: ${JSON.stringify(sendsTo(r, thread).filter((s: string) => s.includes("<@&")))}`);
    // The AI's hand-off ping, the other way a role reaches a ticket.
    rig.exec("delete from core_cooldowns");
    faq(rig);
    rig.decide = async (q: any) => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] }, ...("answerable" in q.questions ? { answerable: { type: "noul", noul: 0.95 } } : {}) } }) as never;
    rig.ai = async () => ({ text: "", json: { answer: "", handOff: true } });
    const opened = await openSupport(rig, panelId, "How do I get verified?");
    const thread2 = made(opened);
    const runs = await drain(rig);
    console.log(`PROBE ship-S3 hand-off in thread: ${JSON.stringify(runs.flatMap(run => sendsTo(run, thread2)).filter((s: string) => s.includes("<@&")))} all=${JSON.stringify(runs.flatMap(run => sendsTo(run, thread2)).map((s: string) => s.slice(0, 80)))}`);
  } finally { rig.close(); }
});

test("r2 again: stats past 5,000 rows, a transcript on the staff card with the edit busy, the long welcome, reopen busy, move", { timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    await openSupport(rig, panelId);
    const now = Date.now();
    for (let i = 0; i < 5000; i += 250) {
      const values: string[] = [];
      for (let k = i; k < i + 250; k++) values.push(`('${IDS.guildA}', ${k + 10}, 'support', '${IDS.cy}', 'closed', ${now - k * 60_000}, ${now - k * 60_000 + HOUR}, 4)`);
      rig.exec(`insert into tickets_tickets (guild_id, number, type, opener_id, status, opened_at, closed_at, rating) values ${values.join(",")}`);
    }
    const q = await rig.command("ticket queue", {}, { channel: IDS.general });
    const queueId = (q.actions.find((a: any) => a.type === "reply") as any).id;
    const st = await rig.click("tickets:q:stats:0", { messageId: queueId });
    const shown = st.actions.find((a: any) => a.type === "edit" || a.type === "reply") as any;
    console.log(`PROBE r2-S8 stats: ${words(shown?.message).split("\n").slice(0, 2).join(" / ")} | platform calls=${platformCalls(st)}`);
  } finally { rig.close(); }

  const t2 = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(t2);
    set(t2, { logChannel: STAFF, staffRoles: [IDS.roleA] });
    const thread = made(await openSupport(t2, panelId));
    await t2.command("ticket close", {}, { channel: thread, user: bo });
    t2.addHistory(thread, "hello", { user: bo });
    t2.refusals.set("edit", BUSY);
    const jobs = await drain(t2);
    const t = ticket(t2);
    console.log(`PROBE r2-S6 transcript busy: jobs ok=${JSON.stringify(jobs.map(j => j.outcome.ok))} marked=${t.transcript_message_id === t.staff_message_id}`);
    t2.refusals.delete("edit");
    const later = await drain(t2);
    console.log(`PROBE r2-S6 later: marked=${ticket(t2).transcript_message_id === ticket(t2).staff_message_id} edits with file=${later.flatMap(j => j.calls).filter((c: any) => c.method === "edit" && (c.args[1] as any).files?.length).length}`);
  } finally { t2.close(); }

  const q = (id: string) => `{ id: "${id}", label: "Tell us about part ${id} of your problem please", style: "paragraph", max: 1000 }`;
  const t3 = await TemplateRig.start(await bot({ "config.ts": [`description: "Questions and problems with anything here.",\n    questions: [{ id: "need"`, `description: "Questions and problems with anything here.",\n    questions: [${["a", "b", "c", "d"].map(q).join(", ")}, { id: "need"`] }), pool);
  try {
    const panelId = await panel(t3);
    const fields = Object.fromEntries(["a", "b", "c", "d", "need"].map(id => [id, "ok\n".repeat(330)]));
    const o = await t3.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields, user: bo });
    const thread = made(o);
    const first = o.calls.find((c: any) => c.method === "send" && c.args[0] === thread);
    console.log(`PROBE r2-S9 long welcome: message_id set=${!!ticket(t3).message_id} buttons=${JSON.stringify(ids(first?.args[1]))} text length=${words(first?.args[1]).length}`);
  } finally { t3.close(); }

  const t4 = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(t4);
    const thread = made(await openSupport(t4, panelId));
    await t4.command("ticket close", {}, { channel: thread, user: bo });
    t4.refusals.set("editThread", BUSY);
    const closedCard = ticket(t4).closed_message_id;
    const re = await t4.click("tickets:reopen:1", { messageId: closedCard, channel: thread, user: bo });
    console.log(`PROBE r2-S2 reopen busy: ok=${re.outcome.ok} status=${ticket(t4).status}`);
  } finally { t4.close(); }

  const t5 = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(t5);
    const dee = "300000000000000004";
    set(t5, { staffRoles: [IDS.roleA], team_report: [IDS.roleB] });
    t5.roles.set(dee, new Set([IDS.roleB]));
    t5.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, dee);
    const thread = made(await openSupport(t5, panelId));
    const moved = await t5.click("tickets:move:1", { channel: thread, values: ["report"] });
    console.log(`PROBE r2-S5 move: in ticket=${JSON.stringify(sendsTo(moved, thread))} addMember=${JSON.stringify(moved.calls.filter((c: any) => c.method === "addMember").map((c: any) => c.args[1]))}`);
  } finally { t5.close(); }
});

// ---- S1: each busy point after the thread exists ----------------------------------------------------------------

test("S1: only the waiting line busy (no staff channel): one ticket, the welcome once, the ping a minute later once", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    refuseNth(rig, "send", [2]);
    const o = await openSupport(rig, panelId);
    const thread = made(o);
    console.log(`PROBE S1 waiting busy: ok=${o.outcome.ok} rows=${rig.query("select count(*) as n from tickets_tickets")[0].n} message_id set=${!!ticket(rig).message_id} told=${JSON.parse(ticket(rig).extra).told} sent=${JSON.stringify(sendsTo(o, thread).map((s: string) => s.slice(0, 40)))} replies=${JSON.stringify(replies(o))} timer=${timers(rig, "staffcard").length}`);
    const r1 = await fire(rig, "1", Date.now(), "staffcard");
    const r2 = await fire(rig, "1", Date.now(), "staffcard");
    console.log(`PROBE S1 waiting busy, timer x2: first=${JSON.stringify(sendsTo(r1, thread))} second=${JSON.stringify(r2 ? sendsTo(r2, thread) : null)}`);
  } finally { rig.close(); }
});

test("S1: a channel ticket with every send busy: one channel, no second on the next press", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { where: "channel", category: CATEGORY, maxOpen: 5, staffRoles: [IDS.roleA] });
    rig.refusals.set("send", BUSY);
    const o = await openSupport(rig, panelId);
    console.log(`PROBE S1 channel busy: ok=${o.outcome.ok} channels made=${o.calls.filter((c: any) => c.method === "createChannel").length} rows=${rig.query("select count(*) as n from tickets_tickets")[0].n} replies=${JSON.stringify(replies(o))}`);
    rig.refusals.delete("send");
    const again = await openSupport(rig, panelId);
    console.log(`PROBE S1 channel second press: channels made=${again.calls.filter((c: any) => c.method === "createChannel").length} rows=${rig.query("select count(*) as n from tickets_tickets")[0].n}`);
    const later = await fire(rig, "1", Date.now(), "staffcard");
    console.log(`PROBE S1 channel later: sent=${JSON.stringify(sendsTo(later, ticket(rig).channel_id).map((s: string) => s.slice(0, 50)))}`);
  } finally { rig.close(); }
});

test("S1: the staff card busy, the timer busy again, then twice: one staff card", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    rig.refuse.set(STAFF, BUSY);
    const o = await openSupport(rig, panelId);
    const thread = made(o);
    const busyAgain = await fire(rig, "1", Date.now(), "staffcard");
    rig.refuse.delete(STAFF);
    const r1 = await fire(rig, "1", Date.now(), "staffcard");
    const r2 = await fire(rig, "1", Date.now(), "staffcard");
    const welcomes = [o, busyAgain, r1, r2].filter(Boolean).flatMap(r => sendsTo(r, thread)).filter((s: string) => /Support ticket #1/.test(s)).length;
    console.log(`PROBE S1 staff card busy: open ok=${o.outcome.ok} busy timer ok=${busyAgain?.outcome.ok} re-set=${timers(rig, "staffcard").length} staff cards=${[r1, r2].filter(Boolean).flatMap(r => sendsTo(r, STAFF)).length} welcomes=${welcomes} staff_message_id set=${!!ticket(rig).staff_message_id}`);
  } finally { rig.close(); }
});

test("S1: no staff channel, all sends busy, the AI hands off before the staffcard timer: how many pings", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    faq(rig);
    rig.decide = async (q: any) => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] }, ...("answerable" in q.questions ? { answerable: { type: "noul", noul: 0.95 } } : {}) } }) as never;
    rig.ai = async () => ({ text: "", json: { answer: "", handOff: true } });
    rig.refusals.set("send", BUSY);
    const o = await openSupport(rig, panelId, "How do I get verified?");
    const thread = made(o);
    rig.refusals.delete("send");
    const jobs = await drain(rig);
    const later = await fire(rig, "1", Date.now(), "staffcard");
    const all = [...jobs, later].filter(Boolean).flatMap(r => sendsTo(r, thread));
    console.log(`PROBE S1 hand-off first: in order=${JSON.stringify(all.map((s: string) => s.slice(0, 60)))} pings of Bo's staff=${all.filter((s: string) => s.includes("🔔")).length}`);
  } finally { rig.close(); }
});

// ---- S7: the access problem's one key ----------------------------------------------------------------------------

test("S7: a staff channel refusal on the Tickets page, then a Move on a channel ticket that works", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const p = await rig.command("ticket panel", {}, { channel: IDS.general });
    const panelId = sentId(p, IDS.general), card = (p.actions.find((a: any) => a.type === "reply") as any).id;
    set(rig, { staffRoles: [IDS.roleA] });
    await rig.click("tickets:setup:make", { messageId: card });
    rig.refusals.set("setPermissions", "Missing Permissions");
    await rig.click("tickets:setup:roles", { messageId: card, values: [IDS.roleB] });
    const before = problems(rig, "access");
    rig.refusals.delete("setPermissions");
    const s = JSON.parse(rig.query("select value from core_settings where module = 'tickets'")[0].value);
    set(rig, { ...s, where: "channel", category: CATEGORY, team_report: [IDS.roleC] });
    const channel = made(await openSupport(rig, panelId));
    const moved = await rig.click("tickets:move:1", { channel, values: ["report"] });
    const roles = JSON.parse(rig.query("select made_roles from tickets_state")[0].made_roles);
    console.log(`PROBE S7 one key: before=${JSON.stringify(before.map((d: string) => d.slice(0, 70)))} move ok=${moved.outcome.ok} after=${JSON.stringify(problems(rig, "access"))} made_roles still=${JSON.stringify(roles)} (roleA still sees the staff channel, roleB never let in)`);
  } finally { rig.close(); }
});

// ---- Move with the rename rate-limited ------------------------------------------------------------------------------

test("Move when Discord rate-limits the rename (two renames in 10 minutes, by hand or by an undone move)", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { staffRoles: [IDS.roleA] });
    const thread = made(await openSupport(rig, panelId));
    rig.refusals.set("editThread", "You are being rate limited.");
    const moved = await rig.click("tickets:move:1", { channel: thread, values: ["report"] });
    console.log(`PROBE rename limited: ok=${moved.outcome.ok} type=${ticket(rig).type} replies=${JSON.stringify(replies(moved))}`);
  } finally { rig.close(); }
});

// ---- 1,000 platform calls a run ------------------------------------------------------------------------------------

test("calls a run: one reminder, one open, and 100 check timers due in one alarm", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    // Ten staff on the ping list, as a big server has.
    const staff = Array.from({ length: 10 }, (_, i) => `30000000000000010${i}`);
    for (const id of staff) {
      rig.roles.set(id, new Set([IDS.roleA]));
      rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'support', 1)", IDS.guildA, id);
    }
    const o = await openSupport(rig, panelId);
    console.log(`PROBE calls: one open = ${platformCalls(o)} (discord ${o.calls.length}, sql ${o.sql.length})`);
    const waited = Date.now() - 2 * HOUR;
    rig.exec("update tickets_tickets set last_side = 'member', last_at = ?, asked_at = ? where number = 1", waited, waited);
    const one = await fire(rig, "1", Date.now());
    console.log(`PROBE calls: one reminder = ${platformCalls(one)} (discord ${one.calls.length}, sql ${one.sql.length}) sent=${JSON.stringify(sendsTo(one, STAFF).map((s: string) => s.slice(0, 50)))}`);
    // 100 open tickets waiting 2 hours, their check timers all due now (after an outage, a paused bot, a deploy).
    const base = ticket(rig), keys = Object.keys(base);
    for (let n = 2; n <= 101; n++) {
      const values: Record<string, unknown> = { ...base, number: n, channel_id: `2000000000000${String(n).padStart(5, "0")}`, asked_at: waited, last_at: waited, last_side: "member", reminders: 0 };
      rig.exec(`insert into tickets_tickets (${keys.map(k => `"${k}"`).join(", ")}) values (${keys.map(() => "?").join(", ")})`, ...keys.map(k => values[k]));
      rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('tickets', ?, 'check', ?, ?, null, 0) on conflict do update set due = excluded.due", IDS.guildA, String(n), Date.now() - 1000);
    }
    rig.alarms.set("core:timer", Date.now());
    const batch = await rig.alarm();
    const left = rig.query("select count(*) as n from core_timers where module = 'tickets' and kind = 'check' and due <= ?", Date.now())[0].n;
    console.log(`PROBE calls: 100 due at once: ok=${batch?.outcome.ok} error=${JSON.stringify(batch?.outcome.error?.slice(0, 120))} calls=${batch ? platformCalls(batch) : 0} reminders sent=${batch ? sendsTo(batch, STAFF).length : 0} still due after=${left}`);
    const again = await rig.alarm();
    const left2 = rig.query("select count(*) as n from core_timers where module = 'tickets' and kind = 'check' and due <= ?", Date.now())[0].n;
    console.log(`PROBE calls: the next alarm: ok=${again?.outcome.ok} error=${JSON.stringify(again?.outcome.error?.slice(0, 80))} reminders sent=${again ? sendsTo(again, STAFF).length : 0} still due=${left2}`);
  } finally { rig.close(); }
});

test("calls a run: 100 quiet tickets' close timers due in one alarm (each closes: card, lock, cards, transcript job)", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    await openSupport(rig, panelId);
    const asked = Date.now() - 3 * DAY;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ?, close_asked_at = ? where number = 1", asked - DAY, asked);
    const one = await fire(rig, "1", Date.now());
    console.log(`PROBE calls: one quiet close = ${platformCalls(one)} (discord ${one.calls.length}, sql ${one.sql.length}) status=${ticket(rig).status}`);
    rig.exec("update tickets_tickets set status = 'open', closed_at = 0 where number = 1");
    const base = ticket(rig), keys = Object.keys(base);
    for (let n = 2; n <= 101; n++) {
      const values: Record<string, unknown> = { ...base, number: n, opener_id: `3000000000001${String(n).padStart(5, "0")}`, channel_id: `2000000000000${String(n).padStart(5, "0")}`, message_id: `2100000000000${String(n).padStart(5, "0")}`, staff_message_id: `2200000000000${String(n).padStart(5, "0")}`, closed_message_id: "", last_at: asked - DAY, last_side: "staff", close_asked_at: asked };
      rig.exec(`insert into tickets_tickets (${keys.map(k => `"${k}"`).join(", ")}) values (${keys.map(() => "?").join(", ")})`, ...keys.map(k => values[k]));
      rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('tickets', ?, 'check', ?, ?, null, 0) on conflict do update set due = excluded.due", IDS.guildA, String(n), Date.now() - 1000);
    }
    rig.alarms.set("core:timer", Date.now());
    const batch = await rig.alarm();
    const closed = () => rig.query("select count(*) as n from tickets_tickets where status = 'closed' and number > 1")[0].n;
    const due = () => rig.query("select count(*) as n from core_timers where module = 'tickets' and kind = 'check' and due <= ?", Date.now())[0].n;
    console.log(`PROBE calls: 100 closes at once: ok=${batch?.outcome.ok} error=${JSON.stringify(batch?.outcome.error?.slice(0, 120))} calls=${batch ? platformCalls(batch) : 0} closed=${closed()} still due=${due()} logs=${JSON.stringify((batch?.logs ?? []).filter((l: string) => /limit|failed/i.test(l)).slice(0, 3).map((l: string) => l.slice(0, 140)))}`);
    for (let i = 0; i < 3; i++) {
      rig.alarms.set("core:timer", Date.now());
      const next = await rig.alarm();
      const cards = next ? next.calls.filter((c: any) => c.method === "send" && /closed/i.test(words(c.args[1]))).length : 0;
      console.log(`PROBE calls: alarm ${i + 2}: ok=${next?.outcome.ok} error=${JSON.stringify(next?.outcome.error?.slice(0, 80))} calls=${next ? platformCalls(next) : 0} closed=${closed()} still due=${due()} closed cards sent this run=${cards} threads locked this run=${next ? next.calls.filter((c: any) => c.method === "editThread").length : 0}`);
    }
  } finally { rig.close(); }
});

test("calls a run: 60 transcript jobs in one drain (the 'other' lane takes 60 a minute)", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    const LOG = "200000000000000042";
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5, transcriptChannel: LOG });
    const thread = made(await openSupport(rig, panelId));
    await rig.command("ticket close", {}, { channel: thread, user: bo });
    rig.addHistory(thread, "hello", { user: bo });
    rig.exec("delete from core_queue");
    const base = ticket(rig), keys = Object.keys(base);
    for (let n = 2; n <= 61; n++) {
      const channel = `2000000000000${String(n).padStart(5, "0")}`;
      rig.addHistory(channel, "hello, it's sorted now", { user: bo });
      const values: Record<string, unknown> = { ...base, number: n, channel_id: channel };
      rig.exec(`insert into tickets_tickets (${keys.map(k => `"${k}"`).join(", ")}) values (${keys.map(() => "?").join(", ")})`, ...keys.map(k => values[k]));
      rig.exec("insert into core_queue (module, guild, kind, lane, data, tries, not_before) values ('tickets', ?, 'transcript', 'other', ?, 0, 0)", IDS.guildA, JSON.stringify({ n }));
    }
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('core', '', 'queue', 'queue', ?, null, 0) on conflict do update set due = excluded.due", Date.now() - 1000);
    for (let i = 0; i < 3; i++) {
      rig.exec("update core_timers set due = ? where module = 'core'", Date.now() - 1000);
      rig.alarms.set("core:timer", Date.now());
      const run = await rig.alarm();
      const posted = run ? run.calls.filter((c: any) => c.method === "send" && c.args[0] === LOG).length : 0;
      console.log(`PROBE calls: drain ${i + 1}: ok=${run?.outcome.ok} error=${JSON.stringify(run?.outcome.error?.slice(0, 80))} calls=${run ? platformCalls(run) : 0} transcripts posted this run=${posted} logs=${JSON.stringify((run?.logs ?? []).filter((l: string) => !/^info: \[core\] ran/.test(l)).slice(0, 4).map((l: string) => l.slice(0, 160)))} jobs left=${rig.query("select count(*) as n from core_queue")[0].n} marked=${rig.query("select count(*) as n from tickets_tickets where transcript_message_id <> ''")[0].n}`);
    }
  } finally { rig.close(); }
});
