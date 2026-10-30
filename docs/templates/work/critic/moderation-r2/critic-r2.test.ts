// Round-2 critic probes for moderation + logs (worktree agent-adb149df2276f4729). Each test prints what members and
// staff would see; the report says which are blockers. Run from the modules' worktree, one file at a time.
import { test } from "node:test";
import { IDS, TemplateRig, components, type Run } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-adb149df2276f4729/tests/template-harness.ts";
import {
  ADA, ALERTS, BO, CY, A, B, C, DAY, HOUR, MODERATOR, all, calls, cards, cases, decideWith, deletedIds, edits, field, fireTimers, jobs, message,
  newAccount, notes, pastStrike, pool, replyText, rigWith, setMod, setRow, setStaff, skip, snowflake,
} from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-adb149df2276f4729/tests/templates-moderation-rig.ts";

const say = (label: string, value: unknown) => console.log(`## ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const raidOn = (rig: TemplateRig) => rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?) on conflict (guild, module) do update set value = excluded.value",
  IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + HOUR, by: "verification", reason: "x" } }));
const dmTexts = (run: Run) => calls(run, "dm").map(call => { const m = call.args[1] as { content?: string; embeds?: Array<{ title?: string; description?: string }> } | string; return typeof m === "string" ? m : m.content ?? m.embeds?.[0]?.title ?? m.embeds?.[0]?.description; });

test("W1 a server's own blocked words and the spaced-letter join: ordinary sentences", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { blockedWords: "shit, penis" });
  try {
    decideWith(rig, {});
    for (const [who, text] of [[BO, "let's hit the boss after school"], [CY, "my pen is out of ink lol"]] as const) {
      const run = await message(rig, text, { user: who });
      say(`'${text}' deleted`, deletedIds(run).length);
      say(`'${text}' notes`, notes(run));
    }
    say("cases", cases(rig).map(c => [c.rule_id, c.strikes]));
  } finally { rig.close(); }
});

test("W2 a busy member read after the delete (raid mode, a new account's slur): case, card, record", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    raidOn(rig);
    const raider = newAccount(2, "Spammy");
    rig.refusals.set(`fetchMember:${raider.id}`, "Discord rate limited this request (try it again later)");
    const run = await message(rig, "you absolute retard", { user: raider });
    say("deleted", deletedIds(run).length);
    say("cases", cases(rig, raider.id));
    say("timeout jobs", jobs(rig, "timeout").length);
    say("logs", run.logs.filter(line => /wait|busy|failed/i.test(line)));
  } finally { rig.close(); }
});

test("W3 the batch: 40 waiting AI hits from 40 members with a strike each, Discord calls in one batch event", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    const people = Array.from({ length: 40 }, (_, i) => newAccount(300 + i, `P${i}`));
    people.forEach((person, i) => pastStrike(rig, person.id, 2, 1000 + i));
    for (const [i, person] of people.entries()) await message(rig, `you are so dumb nobody likes you ${i}`, { user: person, channel: [A, B, C][i % 3], at: Date.now() - 5_000 });
    say("waiting", rig.query("select count(*) as n from moderation_messages where ai = 'wait'"));
    rig.exec("delete from core_queue");
    const runs = await fireTimers(rig, "ai:batch");
    const run = runs[0]!;
    const byMethod: Record<string, number> = {};
    for (const call of run.calls) byMethod[call.method] = (byMethod[call.method] ?? 0) + 1;
    say("batch calls total", run.calls.length);
    say("batch calls by method", byMethod);
    say("cases now", cases(rig).filter(c => c.case_id < 1000).length);
    say("still waiting", rig.query("select count(*) as n from moderation_messages where ai = 'wait'"));
    say("ai decide items asked again next batch (cost)", rig.query("select sum(cost) as cost from moderation_messages"));
  } finally { rig.close(); }
});

test("W4 big server: five people say 'hi' in a minute, three of them 10-day-old accounts on their first messages", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const people = [newAccount(400, "Old1"), newAccount(500, "Old2"), newAccount(10, "New1"), newAccount(12, "New2"), newAccount(20, "New3")];
    let last: Run | undefined;
    const deleted: number[] = [];
    for (const person of people) { last = await message(rig, "hi", { user: person }); deleted.push(deletedIds(last).length); }
    say("deleted per message", deleted);
    say("raid rows", rig.query("select signs, raiders, state from moderation_raids"));
    say("timeout jobs", jobs(rig, "timeout").map(job => JSON.parse(job.data)));
    say("raid card", cards(last!).map(card => card.embeds?.[0]?.title));
  } finally { rig.close(); }
});

test("W5 the bot's AI budget is used; a quiet server with no Mod alerts and no Manage Channels: what its owner is told", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    setRow(rig, "", "ai_paused_until", Date.now() + HOUR);
    setRow(rig, "", "ai_budget_until", Date.now() + HOUR);
    rig.refusals.set("createChannel", "Missing Permissions (50013): the bot lacks the Manage Channels permission");
    const run = await message(rig, "what time is the tournament tonight everyone?");
    say("createChannel calls", calls(run, "createChannel").length);
    say("dms", dmTexts(run));
    say("problems", rig.query("select purpose, detail from core_problems"));
  } finally { rig.close(); }
});

test("W6 a flood while the bot runs behind: the batch's card says why", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 1; i <= 8; i++) await message(rig, `spam spam ${i}`, { at: Date.now() - 3_000, channel: A });
    const runs = await fireTimers(rig, "ai:batch");
    const run = all(runs);
    for (const card of [...cards(run), ...edits(run)]) say("card why", [card.embeds?.[0]?.title, field(card, "Why")]);
    say("notes", notes(run));
  } finally { rig.close(); }
});

test("W7 Undo where the channel won't take the message back: the card's Handled line", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const c = cases(rig, IDS.cy)[0]!;
    rig.refuse.set(A, "Missing Permissions (50013)");
    const run = await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    say("undo reply", replyText(run));
    say("card handled", edits(run).map(edit => field(edit, "Handled")));
  } finally { rig.close(); }
});

test("W8 a strike step's ban, then Undo on its strike card: is the member still banned, and what are they told", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban" });
  try {
    decideWith(rig, {});
    pastStrike(rig, IDS.cy, 2, 500);
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const strike = cases(rig, IDS.cy).find(c => c.case_id !== 500)!;
    const drained = all(await fireTimers(rig, "queue"));
    say("bans", calls(drained, "ban").map(call => call.args[1]));
    say("dms", dmTexts(drained));
    rig.exec("delete from core_queue");
    const run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    say("undo reply", replyText(run));
    say("unbans", calls(run, "unban").length);
    say("cases", cases(rig, IDS.cy).map(c => [c.case_id, c.kind, c.status]));
    say("undo dm jobs", jobs(rig, "dm").map(job => JSON.parse(job.data).message));
  } finally { rig.close(); }
});

test("W9 Remove it on an Unsure card where the bot can't delete: History afterwards", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.8 });
    await message(rig, "honestly you are kind of an idiot sometimes", { user: CY, channel: A });
    const c = cases(rig, IDS.cy)[0]!;
    say("case", [c.kind, c.status]);
    rig.refusals.set("deleteMessage", "Missing Permissions (50013)");
    for (let i = 0; i < 2; i++) {
      const run = await rig.click(`moderation:rm:${c.case_id}`, { messageId: c.card_id, user: ADA });
      say(`press ${i + 1} reply`, replyText(run));
    }
    say("cases after", cases(rig, IDS.cy).map(one => [one.case_id, one.kind, one.status]));
  } finally { rig.close(); }
});

test("W10 day one, a 10-member server nobody set up: what everyone reads", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, { respect: 0.95 });
    const runs: Run[] = [];
    runs.push(await message(rig, "gg you're trash at this game lol", { user: BO }));
    runs.push(await message(rig, "join my server discord.gg/abc123", { user: CY, channel: A }));
    runs.push(await message(rig, "@everyone tournament starts in 5", { user: BO, channel: B }));
    const run = all(runs);
    say("notes", notes(run));
    for (const card of calls(run, "send").filter(call => typeof call.args[1] !== "string").map(call => call.args[1] as { content?: string; embeds?: Array<{ title?: string; description?: string; fields?: Array<{ name: string; value: string }> }> })) {
      say("posted", { content: card.content, title: card.embeds?.[0]?.title, fields: card.embeds?.[0]?.fields?.map(f => `${f.name}: ${f.value}`) });
    }
    const drained = all(await fireTimers(rig, "queue"));
    say("dms", calls(drained, "dm").map(call => (call.args[1] as { embeds?: Array<{ title?: string; description?: string }> }).embeds?.[0]));
  } finally { rig.close(); }
});

test("W11 the raid card's Ban on a large raid: Discord calls in the raid-ban press and the queue", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const raiders = Array.from({ length: 12 }, (_, i) => newAccount(1, `R${i}`));
    for (const raider of raiders) await message(rig, "JOIN NOW discord.gg/freestuff best server", { user: raider, channel: [A, B][raiders.indexOf(raider) % 2] });
    const [raid] = rig.query<{ raid_id: number; raiders: string; counts: string; card_id: string }>("select raid_id, raiders, counts, card_id from moderation_raids");
    say("raid", raid && { raiders: JSON.parse(raid.raiders).length, counts: JSON.parse(raid.counts) });
    rig.exec("delete from core_queue");
    const asked = await rig.click(`moderation:raid:ban:${raid!.raid_id}`, { messageId: raid!.card_id, user: ADA });
    say("ban press reply", replyText(asked));
    say("ban press buttons", components((asked.actions.find(action => action.type === "reply") as unknown as { message: never })?.message).map(found => found.label));
  } finally { rig.close(); }
});

test("W3b the batch in a big server: 30 waiting AI hits in 30 channels, from members with a strike each", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    const people = Array.from({ length: 30 }, (_, i) => newAccount(300 + i, `P${i}`));
    people.forEach((person, i) => pastStrike(rig, person.id, 2, 1000 + i));
    for (const [i, person] of people.entries()) await message(rig, `you are so dumb nobody likes you ${i}`, { user: person, channel: `2000000000000005${String(i).padStart(2, "0")}`, at: Date.now() - 5_000 });
    rig.exec("delete from core_queue");
    const run = (await fireTimers(rig, "ai:batch"))[0]!;
    const byMethod: Record<string, number> = {};
    for (const call of run.calls) byMethod[call.method] = (byMethod[call.method] ?? 0) + 1;
    say("batch calls total (camel allows 200 an event)", run.calls.length);
    say("batch calls by method", byMethod);
  } finally { rig.close(); }
});
