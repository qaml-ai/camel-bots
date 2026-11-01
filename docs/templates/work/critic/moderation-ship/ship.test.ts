// Ship-review probes for moderation + logs (worktree agent-a4ba5b4583cd5eb8c, after round 2's fixes). Part 1 re-runs
// round 2's W-scenarios unchanged against the fixed code; part 2 probes what the fixes touched. Each test prints what
// members and staff would see. Run from the modules' worktree, one file at a time.
import { test } from "node:test";
import { IDS, TemplateRig, components, type Run } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a4ba5b4583cd5eb8c/tests/template-harness.ts";
import {
  ADA, ALERTS, BO, CY, A, B, C, DAY, HOUR, all, calls, cards, cases, decideWith, deletedIds, edits, field, fireTimers, jobs, message,
  newAccount, notes, pastStrike, pool, replyText, rigWith, setMod, setRow, setStaff, skip,
} from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a4ba5b4583cd5eb8c/tests/templates-moderation-rig.ts";
import { blockedWords, findWord } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a4ba5b4583cd5eb8c/templates/lib/moderation/checks.ts";

const say = (label: string, value: unknown) => console.log(`## ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const raidOn = (rig: TemplateRig) => rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?) on conflict (guild, module) do update set value = excluded.value",
  IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + HOUR, by: "verification", reason: "x" } }));
const dmTexts = (run: Run) => calls(run, "dm").map(call => { const m = call.args[1] as { content?: string; embeds?: Array<{ title?: string; description?: string }> } | string; return typeof m === "string" ? m : m.content ?? m.embeds?.[0]?.title ?? m.embeds?.[0]?.description; });
const byMethod = (run: Run) => { const out: Record<string, number> = {}; for (const call of run.calls) out[call.method] = (out[call.method] ?? 0) + 1; return out; };
const platformCalls = (run: Run) => ({ ok: run.outcome.ok, error: run.outcome.error?.slice(0, 160), discord: run.calls.length, sql: run.sql.length, total: run.calls.length + run.sql.length });

// ── Part 1: round 2's scenarios, unchanged ──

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
    say("cases", cases(rig, raider.id).map(c => [c.kind, c.strikes, c.status]));
    say("timeout jobs", jobs(rig, "timeout").length);
    say("timeout calls", calls(run, "timeout").length);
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
    say("batch platform calls", platformCalls(run));
    say("batch calls by method", byMethod(run));
    say("problems", rig.query("select purpose, detail from core_problems"));
    say("still waiting", rig.query("select count(*) as n from moderation_messages where ai = 'wait'"));
  } finally { rig.close(); }
});

test("W4 big server: five people say 'hi' in a minute, three of them 10-day-old accounts on their first messages", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const people = [newAccount(400, "Old1"), newAccount(500, "Old2"), newAccount(10, "New1"), newAccount(12, "New2"), newAccount(20, "New3")];
    const deleted: number[] = [];
    for (const person of people) deleted.push(deletedIds(await message(rig, "hi", { user: person })).length);
    say("deleted per message", deleted);
    say("raid rows", rig.query("select signs, state from moderation_raids"));
    say("timeout jobs", jobs(rig, "timeout").length);
  } finally { rig.close(); }
});

test("W5 the AI budget is used; a quiet server with no Mod alerts and no Manage Channels: what its owner is told", { skip, timeout: 60_000 }, async () => {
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
    say("problems", rig.query("select purpose from core_problems"));
  } finally { rig.close(); }
});

test("W6 a flood while the bot runs behind: the batch's card says why", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 1; i <= 8; i++) await message(rig, `spam spam ${i}`, { at: Date.now() - 3_000, channel: A });
    const run = all(await fireTimers(rig, "ai:batch"));
    for (const card of [...cards(run), ...edits(run)]) say("card why", [card.embeds?.[0]?.title, field(card, "Why")]);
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
    rig.refusals.set("deleteMessage", "Missing Permissions (50013)");
    for (let i = 0; i < 2; i++) say(`press ${i + 1} reply`, replyText(await rig.click(`moderation:rm:${c.case_id}`, { messageId: c.card_id, user: ADA })));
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
    runs.push(await message(rig, "is anyone @here up for ranked?", { user: CY, channel: B }));
    const run = all(runs);
    say("deleted per message", runs.map(one => deletedIds(one).length));
    say("notes", notes(run));
    for (const card of calls(run, "send").filter(call => typeof call.args[1] !== "string").map(call => call.args[1] as { content?: string; embeds?: Array<{ title?: string; description?: string; fields?: Array<{ name: string; value: string }> }> })) {
      say("posted", { content: card.content, title: card.embeds?.[0]?.title, description: card.embeds?.[0]?.description?.slice(0, 400), fields: card.embeds?.[0]?.fields?.map(f => `${f.name}: ${f.value}`) });
    }
    const drained = all(await fireTimers(rig, "queue"));
    say("dms", calls(drained, "dm").map(call => (call.args[1] as { embeds?: Array<{ title?: string; description?: string }> }).embeds?.[0]));
  } finally { rig.close(); }
});

test("W11 the raid card's Ban on a large raid", { skip, timeout: 60_000 }, async () => {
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

// ── Part 2: what the fixes touched ──

test("P1 a staff role holder without Ban Members: Undo on a strike card whose step banned them, and Accept on that strike's appeal", { skip, timeout: 60_000 }, async () => {
  for (const path of ["undo", "appeal"] as const) {
    const rig = await rigWith(["moderation"], { steps: "2 = ban", appeals: "on" });
    try {
      decideWith(rig, {});
      setStaff(rig, [IDS.roleA]);
      const helper = newAccount(400, "Helper");
      rig.roles.set(helper.id, new Set([IDS.roleA]));
      pastStrike(rig, IDS.cy, 2, 500);
      await message(rig, "you absolute retard", { user: CY, channel: A });
      const strike = cases(rig, IDS.cy).find(c => c.case_id !== 500)!;
      say(`${path}: bans`, calls(all(await fireTimers(rig, "queue")), "ban").map(call => call.args[1]));
      rig.exec("delete from core_queue");
      const ban = cases(rig, IDS.cy).find(c => c.kind === "ban")!;
      // The same helper is refused on the ban's own appeal or staff card; here they press the strike's.
      let run: Run;
      if (path === "undo") run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: helper });
      else {
        say("appeal sent", replyText(await rig.click(`moderation:appeal:${IDS.guildA}:${strike.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "it was a joke", why: "sorry" } })));
        run = await rig.click(`moderation:acc:${strike.case_id}`, { user: helper, modal: "moderation-answer", fields: { note: "" } });
      }
      say(`${path}: helper's reply`, replyText(run));
      say(`${path}: unbans by the helper`, calls(run, "unban").map(call => call.args[1]));
      say(`${path}: ban case`, cases(rig, IDS.cy).find(c => c.case_id === ban.case_id)!.status);
      say(`${path}: dm`, [...jobs(rig, "dm").map(job => JSON.parse(job.data).message), ...dmTexts(run)]);
    } finally { rig.close(); }
  }
});

test("P2 a staff /mod warn that reached a timeout step, then Undo on its card: is the step's timeout lifted?", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 1d" });
  try {
    decideWith(rig, {});
    const warned = await rig.command("mod warn", { member: IDS.cy, reason: "spam" });
    say("warn reply", replyText(warned));
    say("warn timeouts", calls(warned, "timeout").map(call => call.args.slice(1, 3)));
    const warn = cases(rig, IDS.cy).find(c => c.kind === "warn")!;
    const run = await rig.click(`moderation:sundo:${warn.case_id}`, { messageId: warn.card_id, user: ADA });
    say("undo reply", replyText(run));
    say("undo timeout calls", calls(run, "timeout").map(call => call.args.slice(1, 3)));
  } finally { rig.close(); }
});

test("P3 a busy unban on Undo of a step's ban: what staff read, and what History keeps", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "2 = ban" });
  try {
    decideWith(rig, {});
    pastStrike(rig, IDS.cy, 2, 500);
    await message(rig, "you absolute retard", { user: CY, channel: A });
    const strike = cases(rig, IDS.cy).find(c => c.case_id !== 500)!;
    all(await fireTimers(rig, "queue"));
    rig.exec("delete from core_queue");
    rig.refusals.set("unban", "Discord rate limited this request (try it again later)");
    const run = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA });
    say("undo ok", run.outcome.ok);
    say("undo reply", replyText(run));
    say("cases", cases(rig, IDS.cy).map(c => [c.case_id, c.kind, c.status]));
    say("apology", jobs(rig, "dm").map(job => JSON.parse(job.data).message));
    rig.refusals.delete("unban");
    say("pressed again", replyText(await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA })));
  } finally { rig.close(); }
});

test("P4 the batch's platform calls: 100 waiting hits from 100 members, each with a strike already (a timeout step)", { skip, timeout: 180_000 }, async () => {
  for (const kind of ["ai", "code"] as const) {
    const rig = await rigWith();
    try {
      decideWith(rig, { respect: 0.97 });
      const people = Array.from({ length: 100 }, (_, i) => newAccount(300 + i, `P${i}`));
      people.forEach((person, i) => pastStrike(rig, person.id, 2, 1000 + i));
      for (const [i, person] of people.entries()) {
        await message(rig, kind === "ai" ? `you are so dumb nobody likes you ${i}` : `you absolute retard ${i}`, { user: person, channel: `2000000000000006${String(i % 20).padStart(2, "0")}`, at: Date.now() - 5_000 });
      }
      say(`${kind}: waiting`, rig.query("select count(*) as n from moderation_messages where ai = 'wait'"));
      rig.exec("delete from core_queue");
      const runs = await fireTimers(rig, "ai:batch");
      say(`${kind}: first batch`, platformCalls(runs[0]!));
      say(`${kind}: by method`, byMethod(runs[0]!));
      say(`${kind}: cases now / still waiting`, [cases(rig).filter(c => c.case_id < 1000).length, rig.query("select count(*) as n from moderation_messages where ai = 'wait'")]);
    } finally { rig.close(); }
  }
});

test("P5 raid signs from ordinary chat in a young-account server on day one (Roblox-style): welcome and birthday chants, a giveaway entry line", { skip, timeout: 120_000 }, async () => {
  const sam = newAccount(400, "Sam");
  const texts = [`welcome <@${sam.id}>`, `happy birthday <@${sam.id}>`, "I want the camel plushie please pick me", "gg", "LETS GOOOOO"];
  for (const text of texts) {
    const rig = await rigWith();
    try {
      decideWith(rig, {});
      // Two established members and three accounts 10-25 days old, each on one of its first messages the bot has seen.
      const people = [newAccount(400, "Old1"), newAccount(900, "Old2"), newAccount(10, "Kid1"), newAccount(18, "Kid2"), newAccount(25, "Kid3")];
      const deleted: number[] = [];
      let last: Run | undefined;
      for (const person of people) { last = await message(rig, text, { user: person, channel: A }); deleted.push(deletedIds(last).length); }
      const [raid] = rig.query<{ signs: string; state: string; raiders: string }>("select signs, state, raiders from moderation_raids");
      say(`'${text}'`, { deletedPerMessage: deleted, raid: raid ? { signs: raid.signs, raiders: JSON.parse(raid.raiders).length } : null, timeouts: jobs(rig, "timeout").flatMap(job => JSON.parse(job.data)).length, card: cards(last!).map(card => [card.content, card.embeds?.[0]?.title]) });
    } finally { rig.close(); }
  }
});

test("P6 words: ordinary sentences against the built-in list and a typical owner's list; spelled-out evasions", { skip, timeout: 30_000 }, async () => {
  const settings = { blockedWords: "shit, fuck, bitch, ass, damn, cunt, dick, cock, penis, porn, nazi, hell, crap, slut, whore, sex, kill yourself, free nitro", allowedWords: "" };
  const words = blockedWords(settings);
  const ordinary = [
    "let's hit the boss after school", "my pen is out of ink lol", "is this the class assignment?", "I passed the exam", "she's a big fan of shell scripts",
    "he said it was a cocktail party", "hello everyone", "what the heck is this", "I'm assessing the damage", "the scrap yard is closed",
    "a s a p please", "s h e l l game", "U.S.A. won", "R.I.P. my rank", "p.s. bring snacks", "do a kill your self-doubt workshop", "his name is dickens",
    "pass the salt", "I'm at the office", "Sussex is nice", "a.k.a. the boss", "the n i c e guy", "c o o l", "an assassin's creed fan", "get a new pen, is that ok",
    "it's free, nitro boosters get it too", "the hit list", "shi tzu puppies", "kys? no, kids", "I have to retake the test", "sh it happens", "he lives in shitterton",
  ];
  say("ordinary hits", ordinary.map(text => [text, findWord(text, words)]).filter(([, hit]) => hit));
  const evasions = ["s h i t", "s.h.i.t", "f-u-c-k", "sh1t", "fuuuuck", "p e n i s", "r e t a r d", "n.i.g.g.e.r", "freenitro", "free-nitro", "kill  yourself", "b i t c h"];
  say("evasions caught", evasions.map(text => [text, findWord(text, words)]));
});

test("P7 a large server's ordinary afternoon on day one: nothing removed, nobody told off", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    const people = Array.from({ length: 12 }, (_, i) => newAccount([3, 9, 15, 40, 200, 800][i % 6]!, `M${i}`));
    const lines = [
      "anyone @here wanna run raids tonight?", "https://www.youtube.com/watch?v=dQw4w9WgXcQ lmao", "https://tenor.com/view/cat-dance-gif-123", "https://x.com/someone/status/1",
      `gg <@${people[1]!.id}> <@${people[2]!.id}> <@${people[3]!.id}>`, "LETS GOOOOOOOOOOOOOOOOOO", "lol", "lol", "lol", "W", "W", "W", "W", "W",
      "my pen is out of ink", "that boss fight was hard as hell", "I passed!", "https://imgur.com/a/abc", "check steamcommunity.com/id/me for my profile",
      "who wants free robux? jk", "ok", "ok", "ok", "brb", "@everyone the tournament starts in 10 (mods said to say it)", "s h e l l",
    ];
    const runs: Run[] = [];
    for (const [i, text] of lines.entries()) runs.push(await message(rig, text, { user: people[i % people.length]!, channel: [A, B][i % 2] }));
    const run = all(runs);
    say("deleted", runs.map((one, i) => [lines[i], deletedIds(one).length]).filter(([, n]) => n));
    say("notes", notes(run));
    say("cards", calls(run, "send").filter(call => typeof call.args[1] !== "string").map(call => (call.args[1] as { embeds?: Array<{ title?: string }> }).embeds?.[0]?.title));
    say("raids", rig.query("select signs, state from moderation_raids"));
    say("queries per message (median)", runs.map(one => one.sql.length).sort((a, b) => a - b)[Math.floor(runs.length / 2)]);
  } finally { rig.close(); }
});

test("P8 the batch's platform calls in a scam raid while the bot runs behind: 100 waiting scam links, each sender with earlier messages in 3 channels", { skip, timeout: 180_000 }, async () => {
  for (const raid of ["act", "off"] as const) {
    const rig = await rigWith(["moderation"], { raid });
    try {
      decideWith(rig, {});
      const people = Array.from({ length: 100 }, (_, i) => newAccount(2, `S${i}`));
      for (const [i, person] of people.entries()) {
        for (const channel of [A, B, C]) await message(rig, `hey ${channel.slice(-2)} ${i} whats up`, { user: person, channel });
      }
      for (const [i, person] of people.entries()) await message(rig, `free nitro for everyone ${i} https://dlscord-gift.com/claim/${i}`, { user: person, channel: `2000000000000007${String(i % 20).padStart(2, "0")}`, at: Date.now() - 5_000 });
      say(`raid ${raid}: waiting`, rig.query("select count(*) as n from moderation_messages where ai = 'wait'"));
      rig.exec("delete from core_queue");
      const runs = await fireTimers(rig, "ai:batch");
      say(`raid ${raid}: first batch`, platformCalls(runs[0]!));
      say(`raid ${raid}: by method`, byMethod(runs[0]!));
      say(`raid ${raid}: cases now / still waiting`, [cases(rig).length, rig.query("select count(*) as n from moderation_messages where ai = 'wait'")]);
    } finally { rig.close(); }
  }
});

test("P9 hacked accounts while the bot runs behind: 100 established members' scam links, each with earlier messages in N channels (raid protection on, no raid)", { skip, timeout: 300_000 }, async () => {
  for (const spread of [3, 5]) {
    const rig = await rigWith();
    try {
      decideWith(rig, {});
      const people = Array.from({ length: 100 }, (_, i) => newAccount(400 + i, `H${i}`));
      const channels = Array.from({ length: spread }, (_, i) => `2000000000000008${String(i).padStart(2, "0")}`);
      for (const [i, person] of people.entries()) for (const channel of channels) await message(rig, `hey ${channel.slice(-2)} ${i} whats up`, { user: person, channel });
      for (const [i, person] of people.entries()) await message(rig, `free nitro for everyone ${i} https://dlscord-gift.com/claim/${i}`, { user: person, channel: `2000000000000007${String(i % 20).padStart(2, "0")}`, at: Date.now() - 5_000 });
      say(`spread ${spread}: waiting`, rig.query("select count(*) as n from moderation_messages where ai = 'wait'"));
      rig.exec("delete from core_queue");
      const runs = await fireTimers(rig, "ai:batch");
      say(`spread ${spread}: first batch`, platformCalls(runs[0]!));
      say(`spread ${spread}: by method`, byMethod(runs[0]!));
      say(`spread ${spread}: cases now / still waiting`, [cases(rig).length, rig.query("select count(*) as n from moderation_messages where ai = 'wait'")]);
      if (!runs[0]!.outcome.ok) {
        const again = await fireTimers(rig, "ai:batch");
        say(`spread ${spread}: second batch`, platformCalls(again[0]!));
        say(`spread ${spread}: deletes and timeouts done twice`, [...calls(runs[0]!, "timeout"), ...calls(again[0]!, "timeout")].length);
      }
    } finally { rig.close(); }
  }
});
