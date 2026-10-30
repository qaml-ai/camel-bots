// Critic round 2 for tickets: probes for what the round-1 fixes left (busy errors after Discord was changed, a role
// mention inside a private thread, stats past 5,000 rows, a transcript lost to a busy edit, an over-long welcome card,
// a reopen that stays locked). Prints PROBE lines; asserts only what it needs to go on.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a1d7a78dba5f34cc3";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf, components } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041";
const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const DAY = 86_400_000;
const words = (m: any) => (typeof m === "string" ? m : textOf(m));
const ids = (m: any) => components(m).map((c: any) => c.customId);
const set = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
const ticket = (rig: any, n = 1) => rig.query("select * from tickets_tickets where guild_id = ? and number = ?", IDS.guildA, n)[0];
const made = (run: any) => (run.actions.find((a: any) => a.type === "discord" && /^Made a private (thread|channel)/.test(a.note)) as any)?.id;
const sentId = (run: any, channel: string) => run.actions.find((a: any) => a.type === "send" && a.channel === channel)?.id;
const sendsTo = (run: any, channel: string) => run.calls.filter((c: any) => c.method === "send" && c.args[0] === channel).map((c: any) => words(c.args[1]));
const faq = (rig: any) => rig.exec("insert into tickets_faq (guild_id, text) values (?, ?)", IDS.guildA, "Q: How do I get verified? A: Press Verify in #welcome.");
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
async function fire(rig: any, n: number, due: number, kind = "check") {
  rig.exec("update core_timers set due = ? where module = 'tickets' and kind = ? and key = ?", due, kind, String(n));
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
  rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need }, user });

test("busy after the thread is made (a click): the row is undone, the thread stays, and the retry makes a second support-1", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    rig.refusals.set("send", BUSY);
    const first = await openSupport(rig, panelId);
    const threads1 = first.calls.filter((c: any) => c.method === "createThread").map((c: any) => (c.args[1] as any).name);
    console.log(`PROBE busy open: ok=${first.outcome.ok} threads made=${JSON.stringify(threads1)} rows after=${rig.query("select count(*) as n from tickets_tickets")[0].n} replies=${JSON.stringify(first.actions.filter((a: any) => a.type === "reply").map((a: any) => words(a.message)))}`);
    rig.refusals.delete("send");
    const second = await openSupport(rig, panelId);
    const threads2 = second.calls.filter((c: any) => c.method === "createThread").map((c: any) => (c.args[1] as any).name);
    console.log(`PROBE retry: ok=${second.outcome.ok} threads made=${JSON.stringify(threads2)} number=${ticket(rig)?.number}`);
  } finally { rig.close(); }
});

test("I still need help, then I need a person, with the staff channel busy: the card loses its buttons but nothing is saved", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA], maxOpen: 5 });
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    const thread = made(await openSupport(rig, panelId));
    const answered = Date.now() - DAY;
    rig.exec("update tickets_tickets set last_side = 'staff', last_at = ? where number = 1", answered);
    const request = sentId(await fire(rig, 1, answered + DAY), thread);
    rig.refuse.set(STAFF, BUSY);
    const keep = await rig.click("tickets:keep:1", { messageId: request, channel: thread, user: bo });
    const edited = keep.actions.find((a: any) => a.type === "edit" && a.messageId === request) as any;
    const t = ticket(rig);
    console.log(`PROBE keep busy: ok=${keep.outcome.ok} request card now=${JSON.stringify(words(edited?.message))} buttons=${JSON.stringify(ids(edited?.message))} close_asked_at still set=${t.close_asked_at !== 0} last_side=${t.last_side}`);
    rig.refuse.delete(STAFF);
    const closes = await fire(rig, 1, Number(t.close_asked_at) + DAY + 1000);
    console.log(`PROBE a day later: status=${ticket(rig).status} reason=${ticket(rig).close_reason} sent=${JSON.stringify(sendsTo(closes, thread).map((s: string) => s.split("\n")[1]))}`);

    // I need a person on an AI card, with the staff channel busy.
    rig.exec("delete from core_cooldowns");
    faq(rig);
    rig.decide = async (r: any) => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] }, ...("answerable" in r.questions ? { answerable: { type: "noul", noul: 0.95 } } : {}) } }) as never;
    rig.ai = async () => ({ text: "", json: { answer: "Press Verify in #welcome.", handOff: false } });
    const thread2 = made(await openSupport(rig, panelId, "How do I get verified?"));
    const [answered2] = await drain(rig);
    const aiCard = sentId(answered2, thread2);
    rig.refuse.set(STAFF, BUSY);
    const human = await rig.click("tickets:human:2", { messageId: aiCard, channel: thread2, user: bo });
    const cardNow = human.actions.find((a: any) => a.type === "edit" && a.messageId === aiCard) as any;
    console.log(`PROBE human busy: ok=${human.outcome.ok} AI card buttons now=${JSON.stringify(ids(cardNow?.message))} ai_state=${ticket(rig, 2).ai_state} asked_at=${ticket(rig, 2).asked_at} staff pinged=${sendsTo(human, STAFF).length}`);
  } finally { rig.close(); }
});

test("ROLE_PINGS on, no staff channel: the role is mentioned inside a member's private Report thread", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await bot({ "config.ts": ["export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;"] }), pool);
  try {
    const panelId = await panel(rig);
    set(rig, { pingRole: IDS.roleB });
    const r = await rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Mallory", what: "He sent me a scam link in DMs." }, user: bo });
    const thread = made(r);
    console.log(`PROBE role in thread: ${JSON.stringify(sendsTo(r, thread).filter((s: string) => s.includes("<@&")))} (a role mention in a private thread adds that role's members)`);
  } finally { rig.close(); }
});

test("stats over more than 5,000 rows: the oldest open ticket is left out of 'open now'", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    await openSupport(rig, panelId);
    const now = Date.now();
    for (let i = 0; i < 5000; i += 100) {
      const values: string[] = [];
      for (let k = i; k < i + 100; k++) values.push(`('${IDS.guildA}', ${k + 10}, 'support', '${IDS.cy}', 'closed', ${now - k * 60_000}, ${now - k * 60_000 + 3_600_000}, 4)`);
      rig.exec(`insert into tickets_tickets (guild_id, number, type, opener_id, status, opened_at, closed_at, rating) values ${values.join(",")}`);
    }
    const q = await rig.command("ticket queue", {}, { channel: IDS.general });
    const queueId = (q.actions.find((a: any) => a.type === "reply") as any).id;
    const st = await rig.click("tickets:q:stats:0", { messageId: queueId });
    const shown = st.actions.find((a: any) => a.type === "edit" || a.type === "reply") as any;
    console.log(`PROBE stats: open in db=${rig.query("select count(*) as n from tickets_tickets where status = 'open'")[0].n}, rows=5001; card: ${words(shown?.message).split("\n").slice(0, 2).join(" / ")}`);
  } finally { rig.close(); }
});

test("the transcript onto the staff card (no Transcripts channel), with the edit busy: lost, never retried", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    set(rig, { logChannel: STAFF, staffRoles: [IDS.roleA] });
    const thread = made(await openSupport(rig, panelId));
    await rig.command("ticket close", {}, { channel: thread, user: bo });
    rig.addHistory(thread, "hello", { user: bo });
    rig.refusals.set("edit", BUSY);
    const jobs = await drain(rig);
    const t = ticket(rig);
    console.log(`PROBE transcript busy: jobs ok=${JSON.stringify(jobs.map(j => j.outcome.ok))} transcript_message_id=staff card? ${t.transcript_message_id === t.staff_message_id} edit calls=${jobs.flatMap(j => j.calls).filter((c: any) => c.method === "edit").length} logs=${JSON.stringify(jobs.flatMap(j => j.logs).filter((l: string) => /wasn't updated/.test(l)))} queued again=${rig.query("select count(*) as n from core_timers where module = 'core'")[0]?.n}`);
  } finally { rig.close(); }
});

test("a builder-added type with five paragraph questions: the welcome card can pass 4,000 characters", { timeout: 120_000 }, async () => {
  const q = (id: string) => `{ id: "${id}", label: "Tell us about part ${id} of your problem please", style: "paragraph", max: 1000 }`;
  const rig = await TemplateRig.start(await bot({ "config.ts": [`description: "Questions and problems with anything here.",\n    questions: [{ id: "need"`, `description: "Questions and problems with anything here.",\n    questions: [${["a", "b", "c", "d"].map(q).join(", ")}, { id: "need"`] }), pool);
  try {
    const panelId = await panel(rig);
    const lines = "ok\n".repeat(330);
    const fields = Object.fromEntries(["a", "b", "c", "d", "need"].map(id => [id, lines]));
    const o = await rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields, user: bo });
    const thread = made(o);
    const tries = o.calls.filter((c: any) => c.method === "send" && c.args[0] === thread);
    const lengths = tries.map((c: any) => words(c.args[1]).length);
    console.log(`PROBE long welcome: ok=${o.outcome.ok} sends in thread (text length)=${JSON.stringify(lengths)} message_id=${JSON.stringify(ticket(rig)?.message_id)} logs=${JSON.stringify(o.logs.filter((l: string) => /not sent/.test(l)).map((l: string) => l.slice(0, 160)))}`);
  } finally { rig.close(); }
});

test("reopen while editThread is busy: open in the database, the thread stays locked", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    const thread = made(await openSupport(rig, panelId));
    await rig.command("ticket close", {}, { channel: thread, user: bo });
    rig.refusals.set("editThread", BUSY);
    const closedCard = ticket(rig).closed_message_id;
    const re = await rig.click("tickets:reopen:1", { messageId: closedCard, channel: thread, user: bo });
    console.log(`PROBE reopen busy: ok=${re.outcome.ok} status=${ticket(rig).status} editThread tried=${re.calls.filter((c: any) => c.method === "editThread").length} (refused, swallowed) said=${JSON.stringify(re.actions.filter((a: any) => a.type === "reply").map((a: any) => words(a.message)))}`);
  } finally { rig.close(); }
});

test("Move with no staff channel: the new type's team isn't let in, so the ping names only who is already there", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const panelId = await panel(rig);
    const dee = "300000000000000004";
    set(rig, { staffRoles: [IDS.roleA], team_report: [IDS.roleB] });
    rig.roles.set(dee, new Set([IDS.roleB]));
    rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, dee);
    const thread = made(await openSupport(rig, panelId));
    const moved = await rig.click("tickets:move:1", { channel: thread, values: ["report"] });
    const reminded = await fire(rig, 1, Number(ticket(rig).last_at) + 3_600_000);
    console.log(`PROBE move: in ticket=${JSON.stringify(sendsTo(moved, thread))} addMember=${JSON.stringify(moved.calls.filter((c: any) => c.method === "addMember").map((c: any) => c.args[1]))} pinged=${ticket(rig).pinged} reminder=${JSON.stringify(sendsTo(reminded, thread))}`);
  } finally { rig.close(); }
});
