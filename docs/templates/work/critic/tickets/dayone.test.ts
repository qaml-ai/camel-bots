// Critic round 1 scratch tests for tickets: day one for a small and a big server, abuse, and limits. Prints what
// people see (SEE), and findings (FINDING). Asserts only what it needs to keep going.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a3fb922212ee316df";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { RecordingDiscordHost } = await import(`${W}/src/app/preview.ts`);
const { IDS, TemplateRig, textOf, components } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const STAFF = "200000000000000041";
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const dee = { id: "300000000000000004", name: "Dee" };
const HOUR = 3_600_000, DAY = 24 * HOUR;

const CHANNELS = new Map<string, any>();
const getChannel = RecordingDiscordHost.prototype.getChannel;
RecordingDiscordHost.prototype.getChannel = async function (this: any, channel: string) {
  const known = CHANNELS.get(channel);
  if (!known) return getChannel.call(this, channel);
  return { id: channel, guild: IDS.guildA, name: "help", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [], ...known };
};

const words = (m: any) => (typeof m === "string" ? m : textOf(m));
const ids = (m: any) => components(m).map((c: any) => `${c.customId ?? c.type}${c.label ? `「${c.label}」` : ""}`);
function show(label: string, run: any) {
  console.log(`\n===== ${label} (ok=${run.outcome.ok}${run.outcome.error ? ` ${run.outcome.error}` : ""})`);
  for (const a of run.actions) {
    if (a.type === "reply") console.log(`  REPLY${a.message?.ephemeral ? " (private)" : ""}: ${words(a.message)} ${JSON.stringify(ids(a.message))}`);
    else if (a.type === "send") console.log(`  SEND [${a.channel}]: ${words(a.message)} ${JSON.stringify(ids(a.message))}${a.message?.files ? ` files=${a.message.files.map((f: any) => f.name)}` : ""}`);
    else if (a.type === "edit") console.log(`  EDIT [${a.messageId}]: ${words(a.message).slice(0, 400)}`);
    else if (a.type === "discord") console.log(`  DISCORD: ${a.note}`);
  }
  for (const c of run.calls) if (!["send", "reply", "edit"].includes(c.method)) console.log(`  call ${c.method}(${JSON.stringify(c.args).slice(0, 200)})`);
}
const ticket = (rig: any, n = 1) => rig.query("select * from tickets_tickets where guild_id = ? and number = ?", IDS.guildA, n)[0];
const set = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
async function fire(rig: any, n: number, due: number, kind = "check") {
  rig.exec("update core_timers set due = ? where module = 'tickets' and kind = ? and key = ?", due, kind, String(n));
  rig.alarms.set("core:timer", Math.max(due, Date.now()));
  return rig.alarm();
}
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
const made = (run: any) => (run.actions.find((a: any) => a.type === "discord" && /^Made a private (thread|channel)/.test(a.note)) as any)?.id;
const sentTo = (run: any, channel: string) => run.actions.find((a: any) => a.type === "send" && a.channel === channel)?.id;

test("small server, day one: Ada runs /ticket panel and nothing else; Bo opens a ticket two weeks later", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const p = await rig.command("ticket panel", {}, { channel: IDS.general });
    show("Ada: /ticket panel", p);
    const panelId = sentTo(p, IDS.general);
    rig.decide = async (r: any) => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] } } });
    const o = await rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need: "I paid for VIP but didn't get my role" }, user: bo });
    show("Bo: Support form sent", o);
    const thread = made(o);
    for (const r of await drain(rig)) show("triage job", r);
    // Bo pings hello? three times while waiting.
    for (let i = 0; i < 3; i++) {
      const m = await rig.message("hello?", { user: bo, channel: thread });
      console.log(`  Bo "hello?" ${i + 1}: sends=${m.actions.filter((a: any) => a.type === "send").length} queries=${m.sql.length} calls=${m.calls.map((c: any) => c.method)}`);
    }
    const t = ticket(rig);
    show("1 hour: reminder", await fire(rig, 1, t.last_at + HOUR + 60_000));
    show("4 hours: reminder 2", await fire(rig, 1, t.last_at + 5 * HOUR + 60_000));
    const after = rig.query("select due from core_timers where module = 'tickets' and kind = 'check'");
    console.log("  timers after 2 reminders:", JSON.stringify(after));
    const answer = await rig.message("Hi Bo, giving it now", { user: ada, channel: thread });
    console.log(`  Ada answers: queries=${answer.sql.length} calls=${answer.calls.map((c: any) => c.method)}`);
    const t2 = ticket(rig);
    show("a day later: close request", await fire(rig, 1, t2.last_at + DAY + 1000));
    show("two days: closed", await fire(rig, 1, t2.last_at + 2 * DAY + 2000));
    const closedRow = ticket(rig);
    console.log("  closed:", closedRow.status, closedRow.close_reason, "closed_message_id", closedRow.closed_message_id);
    const rated = await rig.click("tickets:rate:1:4", { messageId: closedRow.closed_message_id, channel: thread, user: bo });
    show("Bo rates 4", rated);
    rig.addHistory(thread, "hello?", { user: bo });
    rig.addHistory(thread, "Hi Bo, giving it now", { user: ada });
    const copy = await rig.click("tickets:copy:1", { messageId: closedRow.closed_message_id, channel: thread, user: bo });
    const reply = (copy.actions.find((a: any) => a.type === "reply") as any)?.message;
    const file = reply?.files?.[0];
    console.log("  Get a copy reply:", JSON.stringify(reply).slice(0, 300));
    console.log("  Get a copy file:\n" + (file?.data ? Buffer.from(Object.values(file.data) as number[]).toString("utf8") : "(none)"));
    show("transcript jobs", { outcome: { ok: true }, actions: (await drain(rig)).flatMap(r => r.actions), calls: [] });
    show("after window", await fire(rig, 1, closedRow.closed_at + DAY + 1000, "after"));
  } finally { rig.close(); }
});

test("big server, day one: staff roles, Make one for me, a FAQ; Cy opts in; an AI answer, a Report, claim, note, close", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const p = await rig.command("ticket panel", {}, { channel: IDS.general });
    const card = (p.actions.find((a: any) => a.type === "reply") as any).id;
    const panelId = sentTo(p, IDS.general);
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    show("Ada picks roleA", await rig.click("tickets:setup:roles", { messageId: card, values: [IDS.roleA] }));
    const mk = await rig.click("tickets:setup:make", { messageId: card });
    show("Ada: Make one for me", mk);
    const staffChannel = made(mk) ?? rig.query("select made_channel from tickets_state")[0]?.made_channel;
    show("Ada: FAQ", await rig.click("tickets:setup:faq", { messageId: card, modal: "tickets-faq", fields: { faq: "Q: How do I get verified? A: Press Verify in #welcome.\nQ: Refunds? A: They take 3 days." } }));
    show("Cy: Ping me", await rig.click("tickets:pingme", { channel: staffChannel, user: cy }));
    rig.decide = async (r: any) => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] }, ...("answerable" in r.questions ? { answerable: { type: "noul", noul: 0.92 } } : {}) } });
    let prompts: string[] = [];
    rig.ai = async (r: any) => { prompts.push(typeof r === "string" ? r : r.prompt); return { text: "", json: { answer: "Press Verify in #welcome.", handOff: false } }; };
    const o = await rig.click("tickets:open:support", { messageId: panelId, modal: "tickets-support", fields: { need: "How do I get verified here?" }, user: bo });
    show("Bo: Support (FAQ question)", o);
    const thread = made(o);
    for (const r of await drain(rig)) show("triage + answer", r);
    // Bo says it didn't work: the AI's second answer.
    await rig.message("I pressed it and nothing happened", { user: bo, channel: thread });
    for (const r of await drain(rig)) show("second answer", r);
    console.log("  second answer prompt has the first answer:", /Press Verify in #welcome\.\n|From our FAQ/.test(prompts.at(-1) ?? ""), "\n  prompt tail:", (prompts.at(-1) ?? "").slice(-200));
    // Abuse: I need a person three times.
    let pings = 0;
    for (let i = 0; i < 3; i++) {
      const h = await rig.click("tickets:human:1", { channel: thread, user: bo });
      pings += h.actions.filter((a: any) => a.type === "send" && /needs a person/.test(words(a.message))).length;
    }
    console.log(`  FINDING? "I need a person" x3 -> ${pings} staff pings`);
    const afterHuman = ticket(rig);
    console.log(`  after I need a person: last_side=${afterHuman.last_side} ai_state=${afterHuman.ai_state} asked_at=${afterHuman.asked_at} check due in h=${((rig.query("select due from core_timers where module='tickets' and kind='check' and key='1'")[0]?.due ?? 0) - Date.now()) / HOUR}`);
    const nextRun = await fire(rig, 1, afterHuman.last_at + DAY + 1000);
    show("a day after I need a person, staff silent", nextRun);
    // A Report with a long story.
    rig.exec("delete from core_cooldowns");
    const story = "He sent me a scam link in DMs. ".repeat(32).slice(0, 1000);
    const r = await rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Mallory#1234", what: story }, user: dee });
    show("Dee: Report (1,000 characters)", r);
    const rThread = made(r);
    const welcome = r.actions.find((a: any) => a.type === "send" && a.channel === rThread) as any;
    const staffCard = r.actions.find((a: any) => a.type === "send" && a.channel === staffChannel) as any;
    const kept = (m: any) => (words(m).match(/(He sent me a scam link in DMs\. ?)+/)?.[0] ?? "").length;
    console.log(`  story kept: welcome card ${kept(welcome?.message)} of 1000, staff card ${kept(staffCard?.message)} of 1000`);
    for (const j of await drain(rig)) show("report triage", j);
    const cl = await rig.click("tickets:claim:2", { messageId: staffCard.id, channel: staffChannel, user: cy });
    show("Cy claims", cl);
    show("Cy notes", await rig.click("tickets:note:2", { messageId: staffCard.id, channel: staffChannel, modal: "tickets-note", fields: { note: "Mallory is a known alt, banned before" }, user: cy }));
    await rig.message("Thanks, we've banned them.", { user: cy, channel: rThread });
    const sc = await rig.click("tickets:sclose:2", { messageId: staffCard.id, channel: staffChannel, modal: "tickets-staff-close", fields: { reason: "Banned <@300000000000000003>", when: "now" }, user: cy });
    show("Cy closes from the staff card (reason has a mention)", sc);
    rig.addHistory(rThread, "Here are screenshots", { user: dee });
    rig.addHistory(rThread, "Thanks, we've banned them.", { user: cy });
    rig.addHistory(rThread, "thank you!", { user: dee });
    rig.ai = async () => ({ text: "Dee reported Mallory for scam links. Cy banned them <@&400000000000000002>." });
    for (const j of await drain(rig)) show("transcript job", j);
    show("Cy: /ticket queue", await rig.command("ticket queue", {}, { user: cy, channel: staffChannel }));
    show("Bo: /ticket queue", await rig.command("ticket queue", {}, { user: bo, channel: IDS.general }));
  } finally { rig.close(); }
});

test("abuse and limits: I still need help repeated; ex-staff on the ping list; stats over many tickets", { timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    const p = await rig.command("ticket panel", {}, { channel: IDS.general });
    const panelId = sentTo(p, IDS.general);
    set(rig, { staffRoles: [IDS.roleA] });
    // Cy was staff and opted in, then lost the role.
    rig.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, 'report', 1)", IDS.guildA, IDS.cy);
    rig.decide = async () => ({ answers: { urgency: { type: "score", score: 1, confidence: 0.9, probabilities: [0, 1, 0, 0] } } });
    const o = await rig.click("tickets:open:report", { messageId: panelId, modal: "tickets-report", fields: { who: "Cy", what: "Cy has been harassing me in DMs" }, user: bo });
    show("Bo reports ex-staff Cy (no staff channel)", o);
    const thread = made(o);
    const create = o.calls.find((c: any) => c.method === "createThread");
    const pingLine = o.actions.filter((a: any) => a.type === "send" && a.channel === thread).map((a: any) => words(a.message)).join(" | ");
    console.log(`  thread members: ${JSON.stringify(create?.args[1]?.members)}; in-ticket lines mention Cy: ${pingLine.includes(IDS.cy)}`);
    console.log(`  stored pinged: ${ticket(rig).pinged}`);
    // Close request, then I still need help three times.
    await rig.message("ok", { user: ada, channel: thread });
    const t = ticket(rig);
    const ask = await fire(rig, 1, t.last_at + DAY + 1000);
    let pings = 0;
    for (let i = 0; i < 3; i++) {
      const k = await rig.click("tickets:keep:1", { channel: thread, user: bo });
      pings += k.actions.filter((a: any) => a.type === "send").length;
    }
    console.log(`  "I still need help" x3 -> ${pings} pings/sends`);
    // Stats over 5,000 tickets.
    const now = Date.now();
    const answers = JSON.stringify([{ label: "What do you need help with?", value: "x".repeat(600) }]);
    for (let i = 0; i < 5000; i += 50) {
      const values: string[] = [];
      for (let k = i; k < i + 50; k++) values.push(`('${IDS.guildA}', ${k + 10}, 'support', '${IDS.bo}', 'closed', ${now - k * 60_000}, ${now - k * 60_000 + 3_600_000}, ${now - k * 60_000 + 600_000}, '${answers}', 4, '[\"${IDS.cy}\"]')`);
      rig.exec(`insert into tickets_tickets (guild_id, number, type, opener_id, status, opened_at, closed_at, first_reply_at, answers, rating, helpers) values ${values.join(",")}`);
    }
    const q = await rig.command("ticket queue", {}, { user: ada, channel: IDS.general });
    const qid = (q.actions.find((a: any) => a.type === "reply") as any).id;
    const started = performance.now();
    const st = await rig.click("tickets:q:stats:0", { messageId: qid, user: ada });
    console.log(`  stats all time over 5,000 rows: ok=${st.outcome.ok} wall=${Math.round(performance.now() - started)} ms cpu=${JSON.stringify(st.outcome.cpuMs ?? st.outcome.wallMs)} ${st.outcome.error ?? ""}`);
    show("stats", st);
  } finally { rig.close(); }
});
