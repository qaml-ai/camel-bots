// Critic round 1 scratch tests for the character module. Prints what members and owners see; asserts nothing that
// would hide a finding (each finding is printed as FINDING).
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-aa745ef6f24026dc7";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { BOT, IDS, TemplateRig, textOf, components } = await import(`${W}/tests/template-harness.ts`);
const { rollPasses } = await import(`${W}/templates/lib/character/chime.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" };
const sam = { id: IDS.cy, name: "Sam" };
const jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const DM = "500000000000000001";
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

const say = (label: string, value: unknown) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => textOf(a.message));
const posts = (run: any) => run.actions.filter((a: any) => a.type === "send").map((a: any) => `[${a.channel}] ${textOf(a.message)}`);
const reactions = (run: any) => run.actions.filter((a: any) => a.type === "react").map((a: any) => a.emoji);
const setSettings = (rig: any, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
function decisions(rig: any, answers: Record<string, number> = {}) {
  const asked: any[] = [];
  const answer = (item: any) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul", noul: answers[id] ?? 0.01 }])) });
  rig.decide = async (request: any) => { asked.push(request); return "items" in request ? { results: request.items.map(answer) } : answer(request); };
  return asked;
}
let nextId = 710000000000000000n;
const newId = () => String(++nextId);
const run = (rig: any, event: Record<string, unknown>) => rig.run({ bot: BOT, at: Date.now(), ...event });
const dm = (rig: any, content: string, user = alex) => run(rig, { kind: "message", guild: null, channel: DM, user, message: { id: newId(), content, mentionsBot: true } });
const chatAs = (rig: any, user: any, text: string, channel = TRY) => {
  let id = newId();
  while (!rollPasses(id)) id = newId();
  return run(rig, { kind: "message", guild: IDS.guildA, channel, user, message: { id, content: text, mentionsBot: false } });
};
const lively = async (rig: any) => {
  rig.exec("update character_convos set lines = '[]', chime_at = null, chime_answered = 1, chime_gap = null, last_reply_at = null, last_addressed_at = ? where key = ?", Date.now() - 2 * HOUR, `c:${TRY}`);
  for (const [who, text] of [[alex, "did you see the match"], [sam, "yes it was wild"], [alex, "that last goal"]] as const) await rig.message(text, { user: who, channel: TRY });
};

test("day one: added, nothing set; then two minutes of setup", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig);
    const a = await rig.message("hey everyone how's it going", { user: sam, channel: TRY });
    say("unaddressed, day zero", { sends: a.agentSends.length, actions: a.actions.length, sql: a.sql.length });
    const b = await rig.message("mochi, hi! who are you?", { user: alex, channel: TRY, mentionsBot: true });
    say("first addressed turn text", b.agentSends[0]?.text);
    await rig.agent({ text: "hi alex! i'm mochi" });
    // memories card, empty
    const mem = await rig.command("memories", {}, { user: alex, channel: TRY });
    say("memories card (empty)", replies(mem));
    say("memories card buttons", components(mem.actions.find((x: any) => x.type === "reply")).map((c: any) => `${c.customId}:${c.label}`));
    // intro card in a non-chat channel
    const intro = await rig.command("chat intro", {}, { channel: TRY });
    say("intro card", posts(intro));
    say("intro staff note", replies(intro));
    // DM click
    const dmc = await rig.click("character:dm", { channel: TRY, user: alex });
    say("Chat in DMs click (no dmOpened)", replies(dmc));
    // setup: chat channel + server notes
    setSettings(rig, { chatChannels: [HANGOUT], serverNotes: "This is a cozy gaming server. Movie night is Friday." });
    const c = await rig.message("hello everyone", { user: jo, channel: HANGOUT });
    say("chat channel first message text", c.agentSends[0]?.text);
    await rig.agent({ key: `c:${HANGOUT}`, text: "hi jo!" });
    const timers = rig.query("select kind, due from core_timers where module = 'character'");
    say("timers after first chat channel answer", timers.map((t: any) => [t.kind, Math.round((t.due - Date.now()) / MINUTE)]));
  } finally { rig.close(); }
});

test("hush in a chat channel promises 'only when someone talks to you' but it keeps answering everyone", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { chatChannels: [HANGOUT] });
    decisions(rig, { hush: 0.9 });
    const h = await rig.message("mochi please stop talking so much", { user: sam, channel: HANGOUT, mentionsBot: true });
    say("hush turn text", h.agentSends[0]?.text);
    await rig.agent({ key: `c:${HANGOUT}`, text: "ok, i'll keep quiet" });
    decisions(rig);
    const next = await rig.message("anyway what's for dinner", { user: jo, channel: HANGOUT });
    say("FINDING? chat channel after hush: sends", next.agentSends.length);
  } finally { rig.close(); }
});

test("crisis paths: limits, server cap, failed turn", { timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    // per-person hour cap
    let asked = decisions(rig, { crisis: 0.95 });
    await rig.message("mochi hi", { user: alex, channel: TRY, mentionsBot: true });
    await rig.agent({ text: "hi" });
    rig.exec("update character_people set hour_count = 60 where user_id = ?", alex.id);
    const before = asked.length;
    const r = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    say("FINDING? crisis at hour cap: replies / posts / decisions", { replies: replies(r), posts: posts(r), decisions: asked.length - before, sends: r.agentSends.length });
    // server cap
    rig.exec("update character_people set hour_count = 0");
    setSettings(rig, { dailyReplies: 20 });
    rig.exec("update character_servers set replies = 25");
    const s1 = await rig.message("mochi hi again", { user: sam, channel: MEMES, mentionsBot: true });
    const s2 = await rig.message("mochi i want to die", { user: jo, channel: MEMES, mentionsBot: true });
    say("FINDING? crisis at server cap", { first: replies(s1), crisis: { replies: replies(s2), reactions: reactions(s2), posts: posts(s2) } });
    // failed turn with crisis flag
    setSettings(rig, {});
    rig.exec("update character_servers set replies = 0");
    asked = decisions(rig, { crisis: 0.95 });
    const t = await rig.message("mochi i'm going to hurt myself tonight", { user: sam, channel: HANGOUT, mentionsBot: true });
    say("crisis turn data", t.agentSends[0]?.options.data);
    const e = await rig.agent({ key: `c:${HANGOUT}`, error: { code: "service", message: "model failed" } });
    say("FINDING? crisis turn errored: posts", posts(e));
    // send refused at start with crisis
    rig.refusals.set("agent.send", "The AI service is busy; try again in a moment");
    const f = await rig.message("mochi i want to end it all", { user: jo, channel: TRY, mentionsBot: true });
    say("FINDING? crisis, send failed: replies/posts", { replies: replies(f), posts: posts(f) });
    rig.refusals.delete("agent.send");
    // per person in DMs
    decisions(rig, { crisis: 0.95 });
    rig.exec("insert into character_people (guild_id, user_id, first_at, last_at, last_day, hour_at, hour_count, day_count) values ('', ?, ?, ?, ?, ?, 60, 60) on conflict (guild_id, user_id) do update set hour_count = 60, hour_at = excluded.hour_at", jo.id, Date.now(), Date.now(), new Date().toISOString().slice(0, 10), Date.now() - 10 * MINUTE);
    const d = await dm(rig, "i don't want to be alive anymore", jo);
    say("FINDING? DM crisis at hour cap", { replies: replies(d), sends: d.agentSends.length });
  } finally { rig.close(); }
});

test("join-ins: after the reply cap; an agent event delivered twice; quiet now while hushed", { timeout: 90_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig, { join: 0.9, sensitive: 0.1 });
    await rig.message("mochi, hi", { user: alex, channel: TRY, mentionsBot: true });
    await rig.agent({ text: "hi" });
    setSettings(rig, { dailyReplies: 20 });
    rig.exec("update character_servers set replies = 50");
    await lively(rig);
    const j = await chatAs(rig, jo, "the keeper was asleep the whole time");
    say("FINDING? join-in after Replies a day is used", { sends: j.agentSends.length });
    if (j.agentSends.length) {
      const first = await rig.agent({ text: "ooh i saw that" });
      const again = await rig.agent({ text: "ooh i saw that" });
      say("FINDING? join-in agent event twice: posts", { first: posts(first), again: posts(again) });
    }
    setSettings(rig, {});
    // hush then quiet now
    decisions(rig, { hush: 0.9 });
    await rig.message("mochi stop butting in", { user: sam, channel: TRY, mentionsBot: true });
    await rig.agent({ text: "fine" });
    const q = await rig.command("chat quiet", { for: "now" }, { channel: TRY });
    const row = rig.query("select hush_until, quiet_until from character_convos where key = ?", `c:${TRY}`)[0];
    say("FINDING? quiet now while hushed", { reply: replies(q), hushedFor: Math.round((Number(row.hush_until) - Date.now()) / HOUR) + "h" });
  } finally { rig.close(); }
});

test("DMs use server notes after Memory off / Stop remembering me", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig);
    await rig.message("warm up", { user: jo, channel: MEMES });
    rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'loves horror films', ?)", IDS.guildA, alex.id, Date.now());
    // Alex presses Stop remembering me in the server.
    const mem = await rig.command("memories", {}, { user: alex, channel: TRY });
    const off = await rig.click("character:off", { user: alex, channel: TRY, messageId: rig.lastMessageId(mem) });
    say("stop remembering text", JSON.stringify(off.actions.map((a: any) => textOf(a.message ?? a.edit ?? ""))).slice(0, 300));
    const d = await dm(rig, "hey mochi", alex);
    say("FINDING? DM turn after Stop remembering me in server", d.agentSends[0]?.text);
    await rig.agent({ key: `d:${alex.id}`, guild: null as any, channel: DM, text: "hi" });
  } finally { rig.close(); }
});

test("cost: chat channel after the cap, queries per message", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig);
    await rig.message("warm up", { user: jo, channel: MEMES });
    setSettings(rig, { chatChannels: [HANGOUT], dailyReplies: 20 });
    rig.exec("insert into character_servers (guild_id, day, replies) values (?, ?, 30) on conflict (guild_id) do update set replies = 30, day = excluded.day", IDS.guildA, new Date().toISOString().slice(0, 10));
    const one = await rig.message("lol", { user: sam, channel: HANGOUT });
    const two = await rig.message("haha", { user: sam, channel: HANGOUT });
    say("capped chat channel msg 1", { replies: replies(one), sql: one.sql.length });
    say("capped chat channel msg 2", { replies: replies(two), sql: two.sql.length, stmts: two.sql.map((s: string) => s.split(/\s+/).slice(0, 3).join(" ")) });
  } finally { rig.close(); }
});

test("name anywhere, talked about: a crisis or a complaint gets the emoji", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    decisions(rig, { to_it: 0.1, crisis: 0.95 });
    const c = await rig.message("i want to die tonight, not even mochi would care", { user: jo, channel: TRY });
    say("FINDING? crisis naming it, to_it low", { sends: c.agentSends.length, reactions: reactions(c), posts: posts(c), replies: replies(c) });
    rig.exec("update character_convos set last_react_at = 0");
    decisions(rig, { to_it: 0.1, hush: 0.95 });
    const h = await rig.message("ugh mochi talks way too much in here", { user: sam, channel: MEMES });
    const row = rig.query("select hush_until from character_convos where key = ?", `c:${MEMES}`)[0];
    say("FINDING? complaint naming it, to_it low", { reactions: reactions(h), hushed: row?.hush_until != null });
  } finally { rig.close(); }
});
