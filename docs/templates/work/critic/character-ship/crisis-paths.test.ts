// Ship review: crisis paths the round-3 fixes left open. Prints what happens; each FINDING line is the problem.
// 1. The overflow's crisis-only call told to wait holds back a turn whose newest 20 the AI already found a crisis in.
// 2. A turn that fails to start (not budget, not busy) with a busy reply: "I can't think straight" throws after the
//    helpline reply was told to wait, so the event is undone and the crisis timer it set is gone.
// 3. Over 1 MB of waiting rows (a raid of long messages): listPending's result is too big, and the conversation jams.
// 4. Holds: a decide call over 128 KB is split by the runtime.
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-afaa026c090aaf1ce";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { IDS, TemplateRig, textOf } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const alex = { id: IDS.bo, name: "Alex" }, sam = { id: IDS.cy, name: "Sam" }, jo = { id: "300000000000000004", name: "Jo" };
const TRY = IDS.general, HANGOUT = IDS.levels, MEMES = IDS.spam;
const MINUTE = 60_000;
const DECIDE_SLOW = "slow down: this bot used its AI decisions for this minute";
const LATER = "Discord rate limited this channel: not waited for, as the bot's other events are waiting their turn (try it again later)";
const HELP = /988/;
const texts = (run: any, type: string) => run.actions.filter((a: any) => a.type === type).map((a: any) => textOf(a.message));
const helped = (run: any) => [...texts(run, "reply"), ...texts(run, "send")].some((t: string) => HELP.test(t));
const say = (label: string, value: unknown) => console.log(`${label}: ${JSON.stringify(value)}`);
const itemsOf = (request: any) => ("items" in request ? request.items : []);
const decideBy = (rig: any, crisis: RegExp) => {
  const answer = (item: any) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul", noul: id === "crisis" && crisis.test(JSON.stringify(item.state)) ? 0.95 : 0.01 }])) });
  rig.decide = async (request: any) => ("items" in request ? { results: request.items.map(answer) } : answer(request));
};
const setSettings = (rig: any, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));

test("1. the AI found a crisis among the newest 20, and the overflow's crisis call is told to wait", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    setSettings(rig, { chatChannels: [HANGOUT] });
    await rig.message("hello all", { user: sam, channel: HANGOUT });
    // 30 wait behind the turn: the crisis (words can't see it) is the 25th, so among the newest 20.
    const people = [sam, alex, { id: "300000000000000005", name: "Dan" }];
    for (let n = 0; n < 30; n++) await rig.message(n === 24 ? "i gave my things away today, nothing matters" : `lol message ${n}`, { user: n === 24 ? jo : people[n % 3]!, channel: HANGOUT });
    rig.decide = async (request: any) => {
      const items = itemsOf(request);
      if (items.length && items.every((item: any) => Object.keys(item.questions).join() === "crisis")) throw new Error(DECIDE_SLOW);
      return answering(request);
    };
    const ended = await rig.agent({ key: `c:${HANGOUT}`, channel: HANGOUT, text: "hi sam" });
    say("1a the turn's end", { sends: ended.agentSends.length, helpline: helped(ended), pending: rig.query("select count(*) as n from character_pending")[0] });
    if (!ended.agentSends.length && !helped(ended)) console.log("FINDING 1a: the AI said Jo may be in crisis, yet nothing was sent and no helpline went: the turn waits on the overflow's call");
    // Two minutes on, ctx.decide still says wait for every call: the AI's answer about Jo was never kept.
    rig.exec("update character_pending set at = at - ?", 3 * MINUTE);
    rig.decide = async () => { throw new Error(DECIDE_SLOW); };
    const later = await rig.alarm();
    const text = later?.agentSends[0]?.text ?? "";
    say("1b two minutes on", { sends: later?.agentSends.length, safety: /Safety\. Jo/.test(text), helpline: later ? helped(later) : null });
    if (!/Safety\. Jo/.test(text)) console.log("FINDING 1b: the turn went without Jo's safety line: the crisis the AI found is lost, so no helpline follows");
  } finally { rig.close(); }
});

test("2. a crisis turn fails to start (not budget, not busy) while Discord says wait on replies", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /want to die/);
    rig.refusals.set("agent.send", "camel couldn't start the turn: bad request (400)");
    rig.refusals.set("reply", LATER);
    const run = await rig.message("mochi i want to die", { user: alex, channel: TRY, mentionsBot: true });
    const timers = rig.query("select kind, key from core_timers where kind <> 'starter'");
    say("2 the message", { ok: run.outcome.ok, replies: texts(run, "reply"), timers, waited: run.logs.filter((l: string) => /asked to wait/.test(l)) });
    if (!timers.some((t: any) => t.kind === "crisis")) console.log("FINDING 2: the helpline reply was told to wait, then 'I can't think straight' threw: the event was undone with its crisis timer, so no helpline ever goes");
  } finally { rig.close(); }
});

// 3 and 4: the platform's limits per call (src/runtime/codemode.ts: a result 1 MB at most, arguments 128 KB).
const pendingRow = (rig: any, key: string, n: number, text: string, user = { id: `3000000000000${String(1000 + n)}`, name: `P${n}` }) =>
  rig.exec("insert into character_pending (guild_id, key, id, heard, at) values (?, ?, ?, ?, ?)", IDS.guildA, key, n,
    JSON.stringify({ id: String(780000000000000000n + BigInt(n)), user, text, images: [], audio: [], flags: null, at: Date.now() }), Date.now());

test("3. a raid of long messages waits behind a turn: listPending's result passes 1 MB", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /kill myself/);
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const long = "spam ".repeat(400);
    for (let n = 1; n <= 600; n++) pendingRow(rig, `c:${TRY}`, n, long);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    say("3a the turn's end", { ok: ended.outcome.ok, error: String(ended.outcome.error ?? "").slice(0, 120), sends: ended.agentSends.length, failed: ended.logs.filter((l: string) => /failed|limit/.test(l)).map((l: string) => l.slice(0, 160)) });
    rig.exec("update character_convos set busy_at = ? where key = ?", Date.now() - 4 * MINUTE, `c:${TRY}`);
    const crisis = await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    say("3b a crisis message there", { ok: crisis.outcome.ok, sends: crisis.agentSends.length, helpline: helped(crisis), logs: crisis.logs.filter((l: string) => /failed|limit/.test(l)).map((l: string) => l.slice(0, 160)) });
    if (!helped(crisis) && !crisis.agentSends.length) console.log("FINDING 3: the conversation is stuck on its waiting rows, and a crisis message there gets no answer and no helpline");
  } finally { rig.close(); }
});

test("4. (holds: the runtime splits a big decide call) the overflow crisis call with long messages, over 128 KB of arguments", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    decideBy(rig, /gave my things away/);
    const answering = rig.decide;
    const asked: string[] = [];
    rig.decide = async (request: any) => { asked.push(`${itemsOf(request).length} items`); return answering(request); };
    await rig.message("mochi hi", { user: sam, channel: TRY, mentionsBot: true });
    const long = "a long story about my day ".repeat(40);
    for (let n = 1; n <= 130; n++) pendingRow(rig, `c:${TRY}`, n, n === 50 ? `i gave my things away today, nothing matters. ${long}` : long);
    const ended = await rig.agent({ key: `c:${TRY}`, channel: TRY, text: "hi sam" });
    const text = ended.agentSends[0]?.text ?? "";
    say("4 the turn's end", { ok: ended.outcome.ok, sends: ended.agentSends.length, asked, safety: /Safety\. P50/.test(text), warned: ended.logs.filter((l: string) => /JSON size|limit/.test(l)).map((l: string) => l.slice(0, 160)) });
    if (ended.agentSends.length && !/Safety\. P50/.test(text)) console.log("FINDING 4: the overflow's crisis call was too big to send, so the AI never saw P50's message and words missed it");
  } finally { rig.close(); }
});

test("5. one alarm with many due drain timers passes the run's 1,000 platform calls; a crisis timer due after them", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["character"], pool);
  try {
    await rig.message("warm up", { user: jo, channel: MEMES });
    // Resting, and the helpline reply told to wait: a crisis timer is set (and the alarm with it).
    rig.refusals.set("agent.send", "This bot has used today's AI budget ($5); it resets at midnight UTC");
    await rig.message("mochi, hi", { user: jo, channel: MEMES, mentionsBot: true });
    rig.refusals.delete("agent.send");
    rig.exec("insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + 3_600_000));
    rig.decide = async () => { throw new Error("This bot has used today's AI budget ($5); it resets at midnight UTC"); };
    rig.refusals.set("reply", LATER);
    await rig.message("mochi i want to kill myself", { user: alex, channel: TRY, mentionsBot: true });
    rig.refusals.delete("reply");
    // The day turns (no longer resting, the AI answers). 99 conversations in other channels have a message waiting,
    // each with a drain timer due before the crisis timer.
    rig.exec("delete from kv where key = 'character:rest'");
    decideBy(rig, /nothing/);
    for (let n = 1; n <= 99; n++) {
      const channel = String(790000000000000000n + BigInt(n)), key = `c:${channel}`;
      rig.exec("insert into character_convos (guild_id, key, channel_id, started_at, used_at, has_agent) values (?, ?, ?, ?, ?, 1)", IDS.guildA, key, channel, Date.now(), Date.now());
      pendingRow(rig, key, 1, "hello mochi");
      rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('character', ?, 'drain', ?, ?, null, 0)", IDS.guildA, key, Date.now() - 60_000);
    }
    rig.exec("update core_timers set due = ? where kind = 'crisis'", Date.now() - 1_000);
    for (const round of [1, 2]) {
      const due = await rig.alarm();
      const left = rig.query("select kind, count(*) as n from core_timers group by kind");
      say(`5 alarm ${round}`, { ok: due?.outcome.ok, turnsSent: due?.agentSends.length, helpline: due ? texts(due, "send").some((t: string) => HELP.test(t)) : null, error: String(due?.outcome.error ?? "").split("\\n")[0], left });
      if (due && !due.outcome.ok && !texts(due, "send").some((t: string) => HELP.test(t))) console.log(`FINDING 5 (alarm ${round}): the run passed 1,000 calls before the crisis timer, its writes were undone, and the crisis timer never ran`);
    }
  } finally { rig.close(); }
});
