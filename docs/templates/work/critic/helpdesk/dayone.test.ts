// Critic scratch: day one, cooldown, id reuse, AI-off chatter, role mentions, file round trip, query counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { V8Exec } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/src/runtime/index.ts";
import { assembleTemplate } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/src/templates/assemble.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./harness.ts";

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" };
const cy = { id: IDS.cy, name: "Cy" };
const ada = { id: IDS.ada, name: "Ada" };
const HELP = IDS.general, STAFF = IDS.levels, RULES = IDS.spam;
const say = (label: string, run: Run) => {
  const out = run.actions.map(a => `${a.type}${(a as any).channel ? `@${(a as any).channel.slice(-2)}` : ""}: ${JSON.stringify(textOf((a as any).message ?? (a as any).content ?? ""))} [${components((a as any).message).map(c => (c as any).label).join(" | ")}]`);
  console.log(`\n=== ${label} (ok=${run.outcome.ok}${run.outcome.error ? " " + run.outcome.error : ""}) sql=${run.sql.length} hd=${run.sql.filter(s => /helpdesk_/.test(s)).length} decide? agentSends=${run.agentSends.length}\n  ${out.join("\n  ") || "(nothing)"}`);
};
function raw(rig: TemplateRig, event: Record<string, unknown>): Promise<Run> {
  return (rig as any).run({ bot: "btemplatetest0001", guild: IDS.guildA, channel: HELP, at: Date.now(), ...event });
}
const submit = (rig: TemplateRig, customId: string, o: { modal: string; fields: Record<string, string>; checked?: Record<string, boolean>; user?: any; messageId?: string; channel?: string }) =>
  raw(rig, { kind: "interaction", customId, user: o.user ?? ada, channel: o.channel ?? HELP, interaction: { id: String(Math.random()), token: "rig" }, modal: o.modal, fields: o.fields, checked: o.checked ?? {}, ...(o.messageId ? { message: { id: o.messageId } } : {}) });
const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
function decide(rig: TemplateRig, answers: Record<string, number | [string, number]>) {
  const asked: any[] = [];
  rig.decide = async (request: any) => {
    const one = (item: any) => { asked.push(item); return { answers: Object.fromEntries(Object.entries(item.questions as Record<string, any>).map(([id, q]) => {
      const g = answers[id];
      if (q.type === "choice") { const [choice, confidence] = Array.isArray(g) ? g : ["none", 0.9]; return [id, { type: "choice", choice, confidence, probabilities: {} }]; }
      return [id, { type: "noul", noul: typeof g === "number" ? g : 0.01 }];
    })) }; };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}
async function start(config: Array<[string, string]> = []) {
  const { files } = await assembleTemplate(["helpdesk"]);
  for (const [a, b] of config) files["lib/helpdesk/config.ts"] = files["lib/helpdesk/config.ts"]!.replace(a, b);
  const rig = await TemplateRig.start(files, pool);
  await rig.command("help");
  return rig;
}

test("day one, small server", { timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    let asked = decide(rig, { asks: 0.9 });
    say("Bo: mochi, what's the server IP? (no notes)", await rig.message("mochi, what's the server IP?", { user: bo, mentionsBot: true }));
    console.log("decide questions:", asked.map(a => Object.keys(a.questions).join(",")));
    say("Bo again 5 s later, addressed: mochi, and how do I join?", await rig.message("mochi, and how do I join?", { user: bo, mentionsBot: true }));
    console.log("questions rows:", rig.query("select id, status, mode, text from helpdesk_questions"));
    say("Ada: faq unanswered", await rig.command("faq unanswered"));
    say("Ada: faq notes", await rig.command("faq notes"));
    // The owner's #rules: headings, a role mention, a numbered list.
    rig.addHistory(RULES, "**Verification**\nGo to <#200000000000000001> and press Verify. Ping <@&400000000000000002> if it fails.\n**Server IP**\nplay.example.net, Java 1.21.", { user: ada });
    rig.addHistory(RULES, "1. No spam or ads.\n2. Be kind to everyone.\n3. English only in #general.", { user: ada });
    rig.addHistory(RULES, "lol first", { user: bo });
    say("Ada: faq import-notes #rules", await rig.command("faq import-notes", { channel: RULES }));
    console.log("notes:", rig.query("select id, title, substr(body,1,60) as body, source from helpdesk_notes"));
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    rig.exec("delete from core_cooldowns");
    asked = decide(rig, { asks: 0.95, answered: 0.9, best: ["n1", 0.9], topic: 0.9, supported: 0.9, refuses: 0.05 });
    const q = await rig.message("how do I get verified?", { user: bo });
    say("Bo in #help: how do I get verified?", q);
    console.log("SQL for one question:\n  " + q.sql.map(s => s.replace(/\s+/g, " ").slice(0, 110)).join("\n  "));
    console.log("calls:", q.calls.map(c => c.method));
    console.log("turn text:\n" + q.agentSends[0]?.text);
    const end = await rig.agent({ text: "Go to #general and press Verify. If it fails, ping <@&400000000000000002>.\nNotes: 1" });
    say("turn ends (answer mentions the role)", end);
    console.log("SQL at turn end:", end.sql.length);
    // A quote of the same note (daily cap 0).
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, dailyAnswers: 0 });
    rig.exec("delete from core_cooldowns");
    say("Cy in #help at the cap: verify? (quote)", await rig.message("how does verification work?", { user: cy }));
    // Ask the staff on Bo's answer.
    const qid = rig.query<{ id: number }>("select id from helpdesk_questions where user_id = ? order by id desc limit 1", IDS.bo)[0]!.id;
    say("Bo presses Ask the staff", await rig.click(`helpdesk:staff:${qid}`, { user: bo }));
    say("Ada: /settings page? panelText via faq notes", await rig.command("faq notes"));
  } finally { rig.close(); }
});

test("cooldown drops an addressed follow-up", { timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Opening hours", body: "We're open 9 to 5 UTC, Monday to Friday.", also: "" } });
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Weekends", body: "On weekends we open 10 to 2 UTC.", also: "" } });
    rig.exec("delete from core_cooldowns");
    decide(rig, { asks: 0.95, answered: 0.9, best: ["n1", 0.9], topic: 0.9, supported: 0.9, refuses: 0.05 });
    const first = await rig.message("mochi, when are you open?", { user: bo, mentionsBot: true });
    say("Bo: mochi, when are you open?", first);
    await rig.agent({ text: "9 to 5 UTC on weekdays.\nNotes: 1" });
    decide(rig, { asks: 0.95, answered: 0.9, best: ["n2", 0.9], topic: 0.9, supported: 0.9, refuses: 0.05 });
    const follow = await rig.message("mochi, and on weekends?", { user: bo, mentionsBot: true, replyTo: (first.actions[0] as any).id });
    say("Bo replies 5 s later: mochi, and on weekends?", follow);
    console.log("rows:", rig.query("select id, status, mode, text from helpdesk_questions"));
    console.log("checks kv:", rig.query("select count(*) as n from helpdesk_days"));
  } finally { rig.close(); }
});

test("a deleted newest question's id is reused, and its old card acts on the new one", { timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, whenUnknown: "say" });
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Opening hours", body: "We're open 9 to 5 UTC, Monday to Friday.", also: "" } });
    decide(rig, { asks: 0.95, answered: 0.1, topic: 0.9 });
    const asked = await rig.message("can I bring my dog to the meetup?", { user: bo });
    const qmsg = (asked as any).actions; // reply
    const row = rig.query<{ id: number; message_id: string }>("select id, message_id from helpdesk_questions")[0]!;
    const passed = await rig.click(`helpdesk:staff:${row.id}`, { user: bo });
    const card = passed.actions.find(a => a.type === "send") as any;
    say("Bo asks the staff (card)", passed);
    say("Bo deletes the question", await raw(rig, { kind: "messageDeleted", channel: HELP, user: null, messages: [row.message_id] }));
    rig.exec("delete from core_cooldowns");
    await rig.message("is there voice chat on weekends?", { user: cy });
    console.log("rows now:", rig.query("select id, user_id, text from helpdesk_questions"));
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
    const ans = await submit(rig, `helpdesk:card:answer:${row.id}`, { modal: "helpdesk-reply", fields: { answer: "Dogs are fine." }, messageId: card?.id, channel: STAFF });
    say("Ada answers on Bo's old card", ans);
  } finally { rig.close(); }
});

test("AI paused: help-channel chatter fills the unanswered list", { timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Opening hours", body: "We're open 9 to 5 UTC, Monday to Friday.", also: "" } });
    rig.decide = async () => { throw new Error("This bot's AI budget for today is used"); };
    for (const [who, t] of [[bo, "lol that boss fight was insane"], [cy, "anyone want to play later tonight"], [bo, "i love the new update so much"], [cy, "what time do you open on monday?"]] as const) {
      rig.exec("delete from core_cooldowns");
      say(`AI off, ${who.name} in #help: ${t}`, await rig.message(t, { user: who }));
    }
    say("Ada: faq unanswered", await rig.command("faq unanswered"));
    console.log("days:", rig.query("select asked, unknown, quoted from helpdesk_days"));
  } finally { rig.close(); }
});

test("export, change one note, import the file: duplicates", { timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Opening hours", body: "We're open 9 to 5 UTC, Monday to Friday.", also: "hours" } });
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Server IP", body: "play.example.net", also: "" } });
    const exp = await rig.command("faq export-notes");
    console.log("export action:", JSON.stringify(exp.actions[0]).slice(0, 600));
    const m = JSON.stringify(exp.actions[0]);
    const file = (exp.actions[0] as any).message?.files?.[0] ?? (exp.actions[0] as any).files?.[0];
    const d = file?.data;
    const text = typeof d === "string" ? (/^[A-Za-z0-9+/=]+$/.test(d) ? Buffer.from(d, "base64").toString("utf8") : d) : d ? Buffer.from(Object.values(d) as number[]).toString("utf8") : "";
    console.log("export:", JSON.stringify(text));
    const changed = "## Opening hours\nWe're open 9 to 5 UTC, Monday to Friday.\nAlso asked as: hours\n\n## Server IP\nmc.example.net\n";
    (globalThis as any).__rigFetch = async () => ({ status: 200, headers: {}, body: changed });
    const imp = await rig.command("faq import-notes", { file: { id: "1", name: "help-desk-notes.md", url: "https://cdn.discordapp.com/x/help-desk-notes.md", contentType: "text/markdown", size: changed.length } as any } as any);
    say("import the edited export", imp);
    console.log("notes after:", rig.query("select id, title, body, source from helpdesk_notes"));
  } finally { rig.close(); (globalThis as any).__rigFetch = undefined; }
});

test("big server: 120 notes, query count", { timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await rig.click("note", { modal: "helpdesk-note", fields: { title: "Seed", body: "x".repeat(30) } });
    for (let i = 2; i <= 120; i++) {
      rig.exec("insert into helpdesk_notes (guild_id, id, title, body, created_at, updated_at) values (?, ?, ?, ?, 0, 0)", IDS.guildA, i, `Topic ${i} rules`, `Answer ${i} `.repeat(45));
    }
    rig.exec("update helpdesk_state set notes = 120, chars = 60000, next_note = 121 where guild_id = ?", IDS.guildA);
    const asked = decide(rig, { asks: 0.95, answered: 0.9, best: ["n87", 0.8], topic: 0.9 });
    const q = await rig.message("¿cómo me verifico en el servidor?", { user: bo });
    say("big FAQ question", q);
    console.log("state chars:", JSON.stringify(asked[0].state).length, "criteria:", Object.keys(asked[0].questions.best.criteria).length, "wall ms:", q.outcome.wallMs);
  } finally { rig.close(); }
});
