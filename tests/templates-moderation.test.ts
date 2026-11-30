// The moderation template (templates/lib/moderation, docs/templates/moderation.md): its acceptance scenarios (§13),
// run through the real runtime as a preview runs a bot (tests/template-harness.ts). Numbers in test names are the
// spec's scenario numbers. The rig (people, messages, what to read back) is in templates-moderation-rig.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { botAiUsed } from "../src/app/ai-back.ts";
import { HostError } from "../src/discord/manage.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { BotHost, DecisionItem } from "../src/types.ts";
import { BOT, checkBot, checkBotClean, components, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import {
  A, ADA, ALERTS, all, B, BO, C, calls, cards, cases, CY, DAY, decideWith, deletedIds, edits, field, fireTimers, HOUR, jobs, MEMBER, message, MODERATOR, newAccount,
  NSFW, notes, ok, pastStrike, pool, replyText, rigWith, rowValue, send, setMod, setRow, setStaff, skip, snowflake, type Person, type Sent,
} from "./templates-moderation-rig.ts";

// ── The catalog entry ──

test("the catalog entry checks clean alone and with leveling: no problems, no warnings; its size, commands and typecheck time", { skip, timeout: 180_000 }, async () => {
  for (const ids of [["moderation"], ["moderation", "leveling"]]) {
    const { files, problems, modules } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    assert.equal(modules[0], "moderation", "moderation comes first: it can STOP a message");
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids}: warnings`);
    assert.ok(checked.commands!.characters <= checked.commands!.limits.characters);
    const manifest = checked.manifest!;
    assert.equal(manifest.manageChannels, undefined, "35a: no Manage Channels and Manage Roles: the bot doesn't lock channels");
    assert.equal(manifest.mentionRoles, undefined, "ROLE_PINGS is off: the bot never asks to mention roles");
    console.log(JSON.stringify({ template: ids.join("+"), bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: checked.commands }));
  }
});

// ── Code checks and the hot path ──

test("1, 2: a scam link is deleted with STOP, they're timed out 1 day, told, DMed, carded; their other messages of 10 minutes go too, bulk per channel", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "leveling"]);
  try {
    const earlierA1 = snowflake(), earlierA2 = snowflake(), earlierB = snowflake();
    await message(rig, "buy now https://scam.example", { channel: A, id: earlierA1 });
    await message(rig, "buy now https://scam.example/2", { channel: A, id: earlierA2 });
    await message(rig, "buy now https://scam.example/3", { channel: B, id: earlierB });
    rig.exec("delete from leveling_members");
    const scam = snowflake();
    const run = await message(rig, "hey everyone, free nitro here https://dlscord-gift.com/claim", { channel: C, id: scam });
    ok(run);
    assert.deepEqual(rig.query("select xp from leveling_members"), [], "STOP: leveling didn't count it");
    assert.deepEqual(new Set(deletedIds(run)), new Set([scam, earlierA1, earlierA2, earlierB]));
    assert.deepEqual(calls(run, "deleteMessages").map(call => [call.args[0], (call.args[1] as string[]).length]), [[A, 2]], "bulk where several in one channel");
    assert.deepEqual(calls(run, "timeout").map(call => call.args.slice(1, 3)), [[IDS.bo, 86_400]]);
    assert.equal(notes(run)[0], `<@${IDS.bo}>, I removed your message and timed you out for 1 day. It has a scam link, so your account may be hacked. Check your DMs.`);
    assert.equal(jobs(rig, "dm").length, 1, "a DM job is queued");
    const [card] = cards(run);
    assert.equal(card?.embeds?.[0]?.title, "Removed and timed out · No scam links");
    assert.match(field(card, "Why"), /Found dlscord-gift\.com, which looks like Discord but isn't\./);
    assert.match(field(card, "Flagged"), /Once in 30 days/);
    assert.ok(components(card).some(found => found.label === "Undo, it was fine") && components(card).some(found => found.label === "Ban"));
  } finally { rig.close(); }
});

test("3, 4: an invite is a warning the first time, a strike the next; an allowed invite is let be", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { allowedSites: "discord.gg/ours" });
  try {
    const first = await message(rig, "join my server discord.gg/abc");
    ok(first);
    assert.equal(deletedIds(first).length, 1);
    assert.equal(notes(first)[0], `<@${IDS.bo}>, I removed your message. It has an invite to another server. This time it's only a warning. Next time it's a strike.`);
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.strikes), [0]);
    const second = await message(rig, "come on discord.gg/xyz", { channel: A });
    assert.equal(deletedIds(second).length, 1);
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.strikes), [0, 1]);
    const allowed = await message(rig, "our place is discord.gg/ours", { user: CY });
    assert.deepEqual(deletedIds(allowed), []);
    assert.deepEqual(cards(allowed), []);
  } finally { rig.close(); }
});

test("5: flooding: the 7th message in 8 seconds and later are deleted, a 5-minute timeout, one card merged", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const runs: Run[] = [];
    for (let i = 1; i <= 8; i++) runs.push(await message(rig, `message number ${i} about things`, { channel: i % 2 ? A : B }));
    assert.deepEqual(runs.map(run => deletedIds(run).length), [0, 0, 0, 0, 0, 0, 1, 1]);
    assert.deepEqual(calls(runs[6]!, "timeout").map(call => call.args[2]), [300]);
    assert.equal(cards(runs[6]!)[0]?.embeds?.[0]?.title, "Removed and timed out · No flooding");
    assert.deepEqual(cards(runs[7]!), [], "not a second card");
    assert.match(edits(runs[7]!)[0]?.embeds?.[0]?.title ?? "", /^2 messages removed · No flooding/);
  } finally { rig.close(); }
});

test("6: the same text 3 times in 60 seconds: the 3rd is deleted, no card, and the hourly summary has it with Put one back", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    await message(rig, "hello", { channel: A });
    await message(rig, "hello", { channel: B });
    const third = await message(rig, "hello", { channel: A });
    assert.equal(deletedIds(third).length, 1);
    assert.deepEqual(cards(third), []);
    assert.equal(notes(third)[0], `<@${IDS.bo}>, I removed your message. You sent the same message again and again.`);
    const summary = all(await fireTimers(rig, "summary"));
    const [card] = cards(summary);
    assert.equal(card?.embeds?.[0]?.title, "Small clean-ups in the last hour");
    assert.match(card?.embeds?.[0]?.description ?? "", /1 message removed by No repeating, from 1 member\./);
    const select = components(card).find(found => found.customId === "moderation:back")!;
    assert.match(String((select.options as Array<{ label: string }>)[0]!.label), /^Bo · 'hello'/);
    const back = await rig.click("moderation:back", { values: [String(cases(rig)[0]!.case_id)], user: ADA });
    ok(back);
    assert.equal(cases(rig)[0]!.status, "undone");
  } finally { rig.close(); }
});

test("7, 8, 9, 11a: brand-new accounts' links; blocked words (and Words never blocked); mass mentions; kys without the AI", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, {});
    const fresh = newAccount(1);
    const link = await message(rig, "check this out https://example.com/x", { user: fresh });
    assert.equal(deletedIds(link).length, 1, link.logs.join("\n"));
    assert.match(notes(link)[0]!, /New accounts can't post links yet\.$/);
    assert.deepEqual(cases(rig, fresh.id).map(c => c.strikes), [0]);

    const word = await message(rig, "you absolute r3tard");
    assert.equal(deletedIds(word).length, 1);
    assert.deepEqual(cases(rig, IDS.bo).map(c => [c.rule_id, c.strikes]), [["words", 1]]);
    setMod(rig, { allowedWords: "retard" });
    assert.deepEqual(deletedIds(await message(rig, "you absolute r3tard", { user: CY })), []);

    const mentions = await message(rig, `<@${IDS.ada}> <@${IDS.bo}> <@300000000000000004> <@300000000000000005> <@300000000000000006> <@300000000000000007> hi`, { user: CY, channel: A });
    assert.equal(deletedIds(mentions).length, 1);
    assert.match(notes(mentions)[0]!, /It mentions too many people\. This time it's only a warning/);
    const everyone = await message(rig, `<@${IDS.ada}> <@${IDS.bo}> <@300000000000000004> <@300000000000000005> <@300000000000000006> @everyone look`, { user: newAccount(400, "Dee"), channel: B, mentionsEveryone: true });
    assert.equal(deletedIds(everyone).length, 1, "@everyone counts toward the limit");

    asked.length = 0;
    const kys = await message(rig, "kys", { user: newAccount(500, "Eve"), channel: C });
    assert.equal(deletedIds(kys).length, 1);
    assert.equal(cases(rig).at(-1)!.rule_id, "words");
    assert.equal(cases(rig).at(-1)!.strikes, 1);
    assert.equal(asked.length, 0, "no ctx.decide");
  } finally { rig.close(); }
});

test("10: a clean message from a year-old account costs 9 queries (4 core, 5 moderation) and no Discord call", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    await message(rig, "good morning everyone");
    const run = await message(rig, "anyone up for a game later tonight");
    ok(run);
    assert.equal(run.sql.length, 9, run.sql.join("\n"));
    assert.deepEqual(run.calls, []);
  } finally { rig.close(); }
});

test("11: the owner, a staff role and a trusted role post a scam link, and nothing is deleted", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { trustedRoles: [IDS.roleB] });
  try {
    setStaff(rig, [IDS.roleA]);
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    rig.roles.set(IDS.cy, new Set([IDS.roleB]));
    for (const user of [ADA, BO, CY]) assert.deepEqual(deletedIds(await message(rig, "free nitro https://dlscord-gift.com/claim", { user })), [], user.name);
    assert.deepEqual(cases(rig), []);
    // And anyone with a moderator's Discord permissions (the preview's Moderator role has Ban, Kick, Timeout).
    const mod = newAccount(400, "Mo");
    rig.roles.set(mod.id, new Set([MODERATOR]));
    assert.deepEqual(deletedIds(await message(rig, "free nitro https://dlscord-gift.com/claim", { user: mod })), []);
  } finally { rig.close(); }
});

test("11b, 19: behind (a message 3 s old), nothing is done in its event; the batch judges them in one decide { items } and deletes per channel", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const scam = await message(rig, "free nitro https://dlscord-gift.com/claim", { at: Date.now() - 3_000, channel: A });
    assert.deepEqual(deletedIds(scam), []);
    assert.deepEqual(rig.query("select ai, hit from moderation_messages where hit != ''"), [{ ai: "wait", hit: "scam" }]);
    const asked: DecisionItem[] = [];
    let batches = 0;
    rig.decide = (async request => {
      if ("items" in request) batches++;
      const answer = (item: DecisionItem) => { asked.push(item); return { answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "respect" && /dumb/.test(JSON.stringify(item.state)) ? 0.97 : 0.01 }])) }; };
      return "items" in request ? { results: request.items.map(answer) } : answer(request);
    }) as BotHost["decide"];
    const one = await message(rig, "you are so dumb honestly", { user: CY, at: Date.now() - 3_000 });
    await message(rig, "and you are dumb too, both dumb", { user: CY, at: Date.now() - 3_000 });
    assert.equal(asked.length, 0, "no inline decide");
    assert.deepEqual(deletedIds(one), []);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'")[0]!.n, 3);
    const batch = all(await fireTimers(rig, "ai:batch"));
    assert.equal(batches, 2, "one first pass and one second look, each { items }");
    assert.deepEqual(calls(batch, "deleteMessages").map(call => [call.args[0], (call.args[1] as string[]).length]), [[IDS.general, 2]], "Cy's two in one bulk delete");
    assert.deepEqual(calls(batch, "deleteMessage").map(call => call.args[0]), [A], "Bo's one alone");
    assert.equal(deletedIds(batch).length, 3);
    // Bo's scam: a day; Cy's second strike reaches the first step (2 = 10m).
    assert.deepEqual(calls(batch, "timeout").map(call => call.args.slice(1, 3)), [[IDS.bo, 86_400], [IDS.cy, 600]]);
  } finally { rig.close(); }
});

// ── The AI path ──

test("12, 13, 14: the second look reads the conversation; it decides (removes from 90%, asks between, lets be below); the 21st Unsure card waits for the summary", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    for (const text of ["who's playing tonight", "me, after dinner", "same here, around nine", "cool, bring snacks"]) await message(rig, text, { user: text.startsWith("me") ? CY : BO });
    const asked = decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
    const run = await message(rig, "you're so dumb nobody wants you here");
    ok(run);
    const second = asked.find(item => typeof item.state !== "string")!;
    const state = second.state as { message: string; before: Array<{ who: string; text: string }> };
    assert.equal(state.message, "you're so dumb nobody wants you here");
    assert.deepEqual(state.before.map(entry => entry.who), ["same person", "someone else", "same person", "same person"]);
    assert.deepEqual(Object.keys(second.questions), ["respect"], "only the rules near their line");
    assert.equal(deletedIds(run).length, 1);
    assert.deepEqual(cases(rig, IDS.bo).map(c => [c.rule_id, c.strikes]), [["respect", 1]]);
    assert.equal(field(cards(run)[0], "Why"), "The AI was 96% sure, after reading the 4 messages before it.");

    decideWith(rig, { respect: 0.95 }, { respect: 0.6 });
    const low = await message(rig, "you're kind of dumb sometimes", { user: CY, channel: A });
    assert.deepEqual([deletedIds(low), cards(low)], [[], []], "13: below the line, nothing");

    decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
    const unsure = await message(rig, "honestly you're a clown", { user: CY, channel: B });
    assert.deepEqual(deletedIds(unsure), []);
    const card = cards(unsure)[0]!;
    assert.equal(card.embeds?.[0]?.title, "Unsure · Be respectful");
    assert.equal(field(card, "Why"), "The AI was 82% sure. It removes a message on its own when it's 90% sure.");
    assert.ok(components(card).some(found => found.label === "Remove it") && components(card).some(found => found.label === "It's fine"));
    setRow(rig, IDS.guildA, "unsure", { hour: Math.floor(Date.now() / HOUR), n: 20 });
    const held = await message(rig, "honestly you're a total clown", { user: newAccount(300, "Fay"), channel: C });
    assert.deepEqual(cards(held), [], "the 21st Unsure card this hour isn't posted");
    assert.equal(cases(rig).at(-1)!.summed, 2);
    const summary = all(await fireTimers(rig, "summary"));
    assert.match(cards(summary)[0]?.embeds?.[0]?.description ?? "", /1 times the bot was unsure went here instead of their own cards/);
  } finally { rig.close(); }
});

test("15: the gentle start (C, the founder's pick): removed with a warning, no strike; after Start full protection now, a strike; options A and B by their config line", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(["moderation"], {}, { gentle: true });
  try {
    setRow(rig, IDS.guildA, "started", Date.now() - DAY);
    decideWith(rig, { respect: 0.95 }, { respect: 0.93 });
    const gentle = await message(rig, "you're so dumb, honestly");
    assert.equal(deletedIds(gentle).length, 1);
    assert.match(notes(gentle)[0]!, /This time it's only a warning\.$/, "the gentle start: no promise of a strike next time");
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.strikes), [0]);
    assert.equal(calls(gentle, "dm").length + jobs(rig, "dm").length, 0, "no DM about strikes");
    const setup = await rig.command("mod setup");
    ok(setup);
    const full = await rig.click("moderation:setup:full", { messageId: rig.lastMessageId(setup) });
    ok(full);
    assert.ok(rowValue(rig, IDS.guildA, "ended_gentle"));
    await message(rig, "you're so dumb, honestly, again", { channel: A });
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.strikes), [0, 1]);
  } finally { rig.close(); }

  for (const [option, line, unsure] of [["A", "{ days: 0, act: null, strikes: true }", false], ["B", "{ days: 3, act: 0.97, strikes: true }", true]] as const) {
    const { files } = await assembleTemplate(["moderation"]);
    const config = files["lib/moderation/config.ts"]!.replace("{ days: 3, act: null, strikes: false }", line);
    assert.notEqual(config, files["lib/moderation/config.ts"]);
    const other = await rigWith({ ...files, "lib/moderation/config.ts": config }, {}, { gentle: true });
    try {
      setRow(other, IDS.guildA, "started", Date.now() - DAY);
      decideWith(other, { respect: 0.95 }, { respect: 0.93 });
      const run = await message(other, "you're so dumb, honestly");
      if (unsure) {
        assert.deepEqual(deletedIds(run), [], `${option}: asks`);
        assert.equal(cards(run)[0]?.embeds?.[0]?.title, "Unsure · Be respectful");
      } else {
        assert.equal(deletedIds(run).length, 1, `${option}: removes`);
        assert.deepEqual(cases(other, IDS.bo).map(c => c.strikes), [1]);
      }
    } finally { other.close(); }
  }
});

test("16: someone at risk: the message stays, no strike, note or DM; a Check on card pings the list; It was a joke changes nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { selfharm: 0.95 });
    const run = await message(rig, "i don't want to be here anymore, i want to hurt myself");
    ok(run);
    assert.deepEqual([deletedIds(run), notes(run), calls(run, "timeout")], [[], [], []]);
    assert.deepEqual(jobs(rig, "dm"), []);
    const card = cards(run)[0]!;
    assert.equal(card.embeds?.[0]?.title, "Check on Bo");
    assert.equal(card.content, `<@${IDS.ada}>, this needs someone now.`, "the ping list: the owner to start with");
    assert.match(card.embeds?.[0]?.description ?? "", /\|\|```/, "the text in a spoiler");
    const caseId = cases(rig)[0]!.case_id;
    const before = rowValue(rig, IDS.guildA, "rule:selfharm");
    await rig.click(`moderation:joke:${caseId}`, { user: ADA });
    assert.deepEqual(rowValue(rig, IDS.guildA, "rule:selfharm"), before, "never tunes this rule");
  } finally { rig.close(); }
});

test("17: Keep it clean skips age-restricted channels; Protect minors there deletes, times out a day and posts the urgent card; Undo lifts it, puts nothing back, learns nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    NSFW.add(A);
    decideWith(rig, { sexual: 0.97 });
    const adult = await message(rig, "something explicit for this channel", { channel: A });
    assert.deepEqual([deletedIds(adult), cards(adult)], [[], []]);
    decideWith(rig, { minors: 0.97 });
    const minors = await message(rig, "something about a kid that's really wrong", { channel: A, user: CY });
    assert.equal(deletedIds(minors).length, 1);
    assert.deepEqual(calls(minors, "timeout").map(call => call.args.slice(1, 3)), [[IDS.cy, 86_400]]);
    const card = cards(minors)[0]!;
    assert.equal(card.embeds?.[0]?.title, "Urgent · Protect minors");
    assert.match(card.embeds?.[0]?.description ?? "", new RegExp(`give Discord their user ID \\(${IDS.cy}\\)`));
    assert.ok(card.content?.includes(`<@${IDS.ada}>`));
    const undo = await rig.click(`moderation:undo:${cases(rig)[0]!.case_id}`, { user: ADA });
    ok(undo);
    assert.deepEqual(calls(undo, "timeout").map(call => call.args[2]), [null], "the timeout lifted");
    assert.deepEqual(calls(undo, "send").filter(call => call.args[0] === A), [], "nothing put back");
    assert.equal(rowValue(rig, IDS.guildA, "rule:minors"), undefined, "no nudge");
  } finally { rig.close(); }
});

test("18, 18a: no AI for 2 letters, or for text judged clean here today", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, {});
    await message(rig, "gg 👍");
    assert.equal(asked.length, 0, "18");
    await message(rig, "anyone up for ranked tonight");
    assert.equal(asked.length, 1);
    await message(rig, "anyone up for ranked tonight", { user: CY, channel: A });
    assert.equal(asked.length, 1, "18a: judged clean here today");
    await message(rig, "what a lovely day it is", { user: CY, channel: B });
    assert.equal(asked.length, 2, "other text is judged");
  } finally { rig.close(); }
});

test("20: a budget refusal keeps the message, retries after an hour, and alerts once until the AI answers", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const words = botAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) });
    let asks = 0;
    rig.decide = async () => { asks++; throw new HostError(words, "day"); };
    const expire = () => {
      setRow(rig, "", "ai_paused_until", Date.now() - 1);
      setRow(rig, "", "ai_budget_until", Date.now() - 1);
    };
    const problem = () => rig.query("select detail from core_problems where module = 'moderation' and purpose = 'ai-budget'");
    const before = Date.now();
    const run = await message(rig, "this would have been judged by the AI");
    ok(run);
    assert.equal(asks, 1);
    assert.deepEqual(deletedIds(run), []);
    const until = rowValue(rig, "", "ai_paused_until");
    assert.ok(until >= before + HOUR && until <= Date.now() + HOUR);
    assert.equal(rowValue(rig, "", "ai_budget_until"), until);
    assert.equal(rowValue(rig, "", "ai_budget_why"), words);
    assert.deepEqual(cards(run).map(card => card.embeds?.[0]?.title), ["The AI check is paused"]);
    const description = cards(run)[0]!.embeds![0]!.description!;
    assert.ok(description.includes(words));
    assert.doesNotMatch(description, /midnight/i);
    assert.deepEqual(problem(), [{ detail: description }]);
    const marker = rowValue(rig, IDS.guildA, "pause_card");
    assert.equal(typeof marker, "number");

    const next = await message(rig, "another message the AI would judge", { user: CY, channel: A });
    assert.equal(asks, 1, "no decide while paused");
    assert.deepEqual(cards(next), []);
    // A scam also takes their other messages of the last 10 minutes (the one before, in #a).
    assert.equal(deletedIds(await message(rig, "free nitro https://dlscord-gift.com/claim", { user: CY, channel: B })).length, 2);

    expire();
    const retry = await message(rig, "who is playing in the tournament tonight?");
    ok(retry);
    assert.equal(asks, 2);
    assert.deepEqual(cards(retry), []);
    assert.equal(rowValue(rig, IDS.guildA, "pause_card"), marker);
    assert.deepEqual(problem(), [{ detail: description }]);

    expire();
    const answered = decideWith(rig, {});
    ok(await message(rig, "what time is everyone meeting tomorrow?"));
    assert.equal(answered.length, 1);
    assert.deepEqual(problem(), []);
    assert.equal(rowValue(rig, IDS.guildA, "pause_card"), undefined);
  } finally { rig.close(); }
});

test("21, 43, 44, 46: the rules panel: change what happens, change the words (a trial starts), test a message; a 13th AI rule is refused", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const panel = await rig.command("mod rules");
    ok(panel);
    assert.match(replyText(panel), /Checked by the AI[\s\S]*✅ \*\*Be respectful\*\* · Delete it and give a strike[\s\S]*Built-in checks[\s\S]*⬜ \*\*Only allowed links\*\*/);
    const id = rig.lastMessageId(panel);
    const page = await rig.click("moderation:rules:pick", { messageId: id, values: ["respect"] });
    ok(page);
    assert.match(textOf(edits(page)[0]), /Checked by the AI · Balanced · removes from 90% sure/);
    const changed = await rig.click("moderation:rules:resp:respect", { messageId: id, values: ["delete"] });
    ok(changed);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").response, "delete");
    assert.match(textOf(edits(changed)[0]), /Saved\./);
    const words = await rig.click("moderation:rules:words:respect", { messageId: id, modal: "moderation-rule", fields: { meaning: "Be kind to each other." } });
    ok(words);
    const row = rowValue(rig, IDS.guildA, "rule:respect");
    assert.equal(row.meaning, "Be kind to each other.");
    assert.equal(row.name, undefined, "the name is kept");
    assert.ok(row.trialUntil > Date.now() + 23 * HOUR);
    assert.match(textOf(edits(words)[0]), /For the next 24 hours this rule asks staff before acting/);

    decideWith(rig, { hate: 0.93, respect: 0.41 });
    const before = rig.query<{ n: number }>("select (select count(*) from moderation_cases) + (select count(*) from moderation_messages) as n")[0]!.n;
    const tested = await rig.click("moderation:rules:test", { modal: "moderation-test", fields: { text: "you're worthless, just quit" } });
    ok(tested);
    assert.match(replyText(tested), /\*\*No hate speech\*\* · the AI is 93% sure · removes from 90%\n\*\*Be respectful\*\* · 41% sure\nNo built-in check matched\.\n\*\*This would be removed, with 2 strikes\.\*\*\n-# Tests aren't kept/);
    assert.equal(rig.query<{ n: number }>("select (select count(*) from moderation_cases) + (select count(*) from moderation_messages) as n")[0]!.n, before, "nothing kept");

    for (let n = 1; n <= 5; n++) await rig.click("moderation:rules:add", { messageId: id, modal: "moderation-rule", fields: { name: `Rule ${n}`, meaning: `Rule number ${n}.` } });
    assert.equal(rig.query<{ n: number }>("select count(*) as n from moderation_server where key like 'rule:custom-%'")[0]!.n, 5);
    const refused = await rig.click("moderation:rules:add", { messageId: id, modal: "moderation-rule", fields: { name: "Too many", meaning: "One more." } });
    assert.equal(replyText(refused), "This server has 12 AI rules on, the most one check can ask. Turn one off or delete one first.");
    const notStaff = await rig.click("moderation:rules:onoff:respect", { messageId: id, user: BO });
    assert.equal(replyText(notStaff), "Changing the rules needs Manage Server.");
  } finally { rig.close(); }
});

// ── Cards, undo and learning ──

/** A removal by the AI: Be respectful at 0.96, a strike, its case's number. */
async function aiRemoval(rig: TemplateRig, text = "you're so dumb nobody wants you here", user: Person = BO, channel: string = IDS.general): Promise<{ run: Run; caseId: number; messageId: string }> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
  const messageId = snowflake();
  const run = await message(rig, text, { user, channel, id: messageId });
  return { run, caseId: cases(rig, user.id).at(-1)!.case_id, messageId };
}

test("22, 23, 23a: only staff press Undo; Undo removes the strike and the bot's timeout, puts the message back, says sorry, teaches the rule (the second look only); a second press is handled", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 10m" });
  try {
    const { run, caseId } = await aiRemoval(rig);
    assert.deepEqual(calls(run, "timeout").map(call => call.args[2]), [600], "the step's timeout");
    const refused = await rig.click(`moderation:undo:${caseId}`, { user: CY });
    assert.equal(replyText(refused), "Only staff can use these buttons. The owner can add your role with /setup.");
    assert.equal(cases(rig, IDS.bo)[0]!.status, "open");

    const undo = await rig.click(`moderation:undo:${caseId}`, { user: ADA });
    ok(undo);
    assert.equal(cases(rig, IDS.bo)[0]!.status, "undone");
    assert.deepEqual(calls(undo, "timeout").map(call => call.args.slice(1, 3)), [[IDS.bo, null]]);
    const back = calls(undo, "send").find(call => call.args[0] === IDS.general)!.args[1] as Sent;
    assert.equal(back.embeds?.[0]?.title, "Bo");
    assert.match(back.embeds?.[0]?.thumbnail?.url ?? "", /avatars/);
    assert.match(back.embeds?.[0]?.description ?? "", /you're so dumb nobody wants you here/);
    assert.match(back.embeds?.[0]?.footer?.text ?? "", /put back by staff after the bot removed it by mistake/i);
    assert.match(jobs(rig, "dm").at(-1)!.data, /Sorry about that\. Your message in \*\*Test server\*\* was removed by mistake\. Staff put it back, and the strike is gone\./);
    const learned = rowValue(rig, IDS.guildA, "rule:respect");
    assert.equal(learned.nudge, 0.02);
    assert.deepEqual(learned.examples.map((example: { text: string; by: string }) => [example.text, example.by]), [["you're so dumb nobody wants you here", IDS.ada]]);
    const card = edits(undo).find(sent => sent.embeds?.[0]?.title?.startsWith("Undone ·"))!;
    assert.equal(card.embeds?.[0]?.color, 0x99aab5);
    assert.match(field(card, "Handled"), /Undone by <@300000000000000001>.*The message is back, the strike is gone, their timeout is lifted, and the bot will be a little less strict about this rule\./);
    assert.deepEqual(components(card).map(found => found.label), ["History"]);
    assert.match(replyText(await rig.click(`moderation:undo:${caseId}`, { user: ADA })), /Already handled by <@300000000000000001>/);

    const asked = decideWith(rig, { respect: 0.8 }, { respect: 0.5 });
    await message(rig, "you're so silly sometimes", { user: CY, channel: A });
    const [first, second] = asked;
    assert.doesNotMatch(JSON.stringify(first!.questions.respect), /Not like this/);
    assert.match(JSON.stringify(second!.questions.respect), /Not like this: 'you're so dumb nobody wants you here'/);
  } finally { rig.close(); }
});

test("23b, 25: past 30 removal cards an hour, a removal waits for the summary (listed first); a day's timeout still gets its card; Right call moves the line down and keeps Kick and Ban", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    setRow(rig, IDS.guildA, "cards", { hour: Math.floor(Date.now() / HOUR), n: 30 });
    const word = await message(rig, "what a r3tard move", { channel: A });
    assert.equal(deletedIds(word).length, 1);
    assert.deepEqual(cards(word), []);
    assert.equal(cases(rig, IDS.bo)[0]!.summed, 2);
    const scam = await message(rig, "free nitro https://dlscord-gift.com/claim", { user: CY, channel: B });
    assert.equal(cards(scam).length, 1, "a removal that timed someone out a day isn't held back");
    const summary = all(await fireTimers(rig, "summary"));
    const options = components(cards(summary)[0]).find(found => found.customId === "moderation:back")!.options as Array<{ value: string }>;
    assert.equal(options[0]!.value, String(cases(rig, IDS.bo)[0]!.case_id), "held back first");

    setRow(rig, IDS.guildA, "cards", { hour: Math.floor(Date.now() / HOUR), n: 0 });
    const { caseId } = await aiRemoval(rig, "you are such a dumb idiot honestly", newAccount(200, "Hal"), C);
    const right = await rig.click(`moderation:right:${caseId}`, { user: ADA });
    ok(right);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.01);
    assert.deepEqual(components(edits(right)[0]).map(found => found.label), ["History", "Kick", "Ban"]);
  } finally { rig.close(); }
});

test("24: Undo on a blocked-word card offers Allow this word, which adds it to Words never blocked", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    await message(rig, "such a r3tard thing to say");
    const caseId = cases(rig)[0]!.case_id;
    const undo = await rig.click(`moderation:undo:${caseId}`, { user: ADA });
    ok(undo);
    const allow = components(undo.actions.filter(action => action.type === "reply").map(action => (action as { message: unknown }).message)).find(found => found.label === "Allow this word")!;
    const allowed = await rig.click(String(allow.customId), { user: ADA });
    assert.equal(replyText(allowed), "**retard** is allowed now in this server.");
    const settings = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'moderation'", IDS.guildA)[0]!.value);
    assert.equal(settings.allowedWords, "retard");
  } finally { rig.close(); }
});

test("26, 27, 27a: Ban from a card DMs first, bans deleting a day, with the reason and case in the audit log, and posts a staff card; role order and Discord's own permission refuse", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const { caseId } = await aiRemoval(rig);
    const ban = await rig.click(`moderation:ban:${IDS.bo}:${caseId}`, { user: ADA, modal: "moderation-ban", fields: { reason: "spam bot", delete: "86400", length: "0" } });
    ok(ban);
    assert.deepEqual(ban.calls.map(call => call.method).filter(method => method === "dm" || method === "ban"), ["dm", "ban"], "told before they're out");
    const [banned] = calls(ban, "ban");
    assert.deepEqual(banned!.args.slice(1), [IDS.bo, { reason: `spam bot (by Ada) [case ${caseId + 1}]`, deleteMessageSeconds: 86_400 }]);
    assert.equal(cards(ban)[0]?.embeds?.[0]?.title, "Banned · by Ada");
    assert.equal(replyText(ban), `Banned <@${IDS.bo}>. Deleted their messages from the last day.`);

    setStaff(rig, [MODERATOR, MEMBER]);
    rig.roles.set(IDS.cy, new Set([MODERATOR]));
    const target = newAccount(300, "Ivy");
    rig.roles.set(target.id, new Set([MODERATOR]));
    const equal = await rig.click(`moderation:to:${target.id}:0`, { user: CY, modal: "moderation-timeout", fields: { length: "3600000" } });
    assert.equal(replyText(equal), "You can only time out members whose highest role is below yours.");
    assert.deepEqual(calls(equal, "timeout"), []);

    const helper = newAccount(300, "Jo");
    rig.roles.set(helper.id, new Set([MEMBER]));
    const kim = newAccount(300, "Kim");
    const second = await aiRemoval(rig, "you're so dumb, everyone says so", kim, A);
    const noBan = await rig.click(`moderation:ban:${kim.id}:${second.caseId}`, { user: helper, modal: "moderation-ban", fields: { reason: "x" } });
    assert.equal(replyText(noBan), "You need Discord's Ban Members permission to ban from a card.");
    assert.deepEqual(calls(noBan, "ban"), []);
    const undo = await rig.click(`moderation:undo:${second.caseId}`, { user: helper });
    ok(undo);
    assert.equal(cases(rig, kim.id)[0]!.status, "undone", "their Undo still works");
  } finally { rig.close(); }
});

test("27b, 28: a timeout Discord refuses is said on the card and shown in /settings; the first card makes a private #mod-alerts; with no Manage Channels the case is kept and the owner told once", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { alertChannel: null });
  try {
    setStaff(rig, [IDS.roleA]);
    rig.refusals.set("timeout", "Discord won't let the bot time out a member: its app needs the Timeout Members permission in this server, and its app's highest role must be above the member's");
    const run = await message(rig, "free nitro https://dlscord-gift.com/claim");
    ok(run);
    const made = calls(run, "createChannel")[0]!.args[0] as { name: string; private: boolean; roles: string[] };
    assert.deepEqual([made.name, made.private, made.roles], ["mod-alerts", true, [IDS.roleA]]);
    const settings = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'moderation'", IDS.guildA)[0]!.value);
    assert.match(String(settings.alertChannel), /^\d+$/);
    const posted = calls(run, "send").filter(call => call.args[0] === settings.alertChannel).map(call => call.args[1] as Sent);
    assert.equal(posted[0]?.content, `<@${IDS.ada}>, this is where the bot tells staff what it does.`);
    assert.equal(posted[1]?.embeds?.[0]?.title, "Removed · No scam links");
    assert.match(field(posted[1], "Done"), /Couldn't time them out\. The bot's role is below theirs\./);
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'moderation' order by purpose"), [{ purpose: "timeout" }]);
  } finally { rig.close(); }

  const none = await rigWith(["moderation"], { alertChannel: null });
  try {
    none.refusals.set("createChannel", "the bot's Discord app lacks the Manage Channels permission here");
    const run = await message(none, "free nitro https://dlscord-gift.com/claim");
    ok(run);
    assert.equal(cases(none).length, 1, "the case is kept");
    assert.deepEqual(none.query("select purpose from core_problems where module = 'moderation'"), [{ purpose: "alerts" }]);
    assert.match(String(calls(run, "dm").find(call => call.args[0] === IDS.ada)?.args[1]), /I removed a message in \*\*Test server\*\*, but I have no place to tell staff/);
    const again = await message(none, "free nitro https://dlscord-gift.com/claim2", { user: CY, channel: A });
    assert.equal(calls(again, "dm").filter(call => call.args[0] === IDS.ada).length, 0, "once a day");
  } finally { none.close(); }
});

// ── Strikes, history and appeals ──

test("29, 30: strikes climb the steps (3 strikes, an hour), old ones don't count; a ban step is queued, DMs first, and waits near camel's limit", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    pastStrike(rig, IDS.bo, 31, 1);
    pastStrike(rig, IDS.bo, 2, 2);
    pastStrike(rig, IDS.bo, 1, 3);
    const run = await message(rig, "what a r3tard");
    assert.deepEqual(calls(run, "timeout").map(call => call.args[2]), [3_600], "3 strikes: an hour");
    assert.equal(field(cards(run)[0], "Strikes"), "3 now · next at 4, a 1-day timeout");
    assert.match(jobs(rig, "dm")[0]!.data, /You're timed out in Test server for 1 hour/);
  } finally { rig.close(); }

  const ban = await rigWith(["moderation"], { steps: "3 = ban" });
  try {
    pastStrike(ban, IDS.bo, 2, 1);
    pastStrike(ban, IDS.bo, 1, 2);
    await message(ban, "what a r3tard");
    assert.equal(jobs(ban, "remove").length, 1, "a ban job is queued");
    setRow(ban, "", "removals", { [String(Math.floor(Date.now() / 60_000))]: 15 });
    const waits = all(await fireTimers(ban));
    assert.deepEqual(calls(waits, "ban"), [], "15 bans in 10 minutes: it waits");
    assert.equal(jobs(ban, "remove").length, 1);
    setRow(ban, "", "removals", {});
    ban.exec("update core_queue set not_before = 0");
    const done = all(await fireTimers(ban));
    assert.deepEqual(done.calls.map(call => call.method).filter(method => method === "dm" || method === "ban"), ["dm", "ban"]);
  } finally { ban.close(); }
});

test("31: /mod history: active strikes, the next step, the account's age, the last cases; Remove a strike… removes it, keeps a case and tells them", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    pastStrike(rig, IDS.bo, 2, 1);
    pastStrike(rig, IDS.bo, 1, 2);
    const shown = await rig.command("mod history", { member: IDS.bo });
    ok(shown);
    const text = replyText(shown);
    assert.match(text, /Bo's record[\s\S]*\*\*2 strikes\*\* now\. Next at 3, a 1-hour timeout\. Each goes away 30 days after it was given\./);
    assert.match(text, /Account made \d+ years ago\. Joined 1 month ago\./);
    assert.match(text, /`#2` <t:\d+:R> · Removed for words · 1 strike · by the bot/);
    const removed = await rig.click(`moderation:unstrike:${IDS.bo}`, { values: ["2"], messageId: rig.lastMessageId(shown), user: ADA });
    ok(removed);
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["remove", "remove", "unstrike"]);
    assert.match(textOf(edits(removed)[0]), /\*\*1 strike\*\* now/);
    assert.match(jobs(rig, "dm")[0]!.data, /A strike in \*\*Test server\*\* was removed\. You have 1 now\./);
  } finally { rig.close(); }
});

/** A press or form in the member's DM with the bot (no server). */
const inDm = (rig: TemplateRig, customId: string, options: { user?: Person; messageId?: string; modal?: string; fields?: Record<string, string> } = {}) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user: options.user ?? BO, customId, interaction: { id: snowflake(), token: "rig" },
  ...(options.messageId ? { message: { id: options.messageId } } : {}), ...(options.modal ? { modal: options.modal } : {}), ...(options.fields ? { fields: options.fields } : {}),
});

test("32, 33: a banned member appeals from their DM: the card shows who decided and their words inert; once only; Accept unbans; Check my appeal shows the answer", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const banned = await rig.command("mod ban", { member: IDS.bo, reason: "spam" });
    ok(banned);
    const dm = calls(banned, "dm")[0]!.args[1] as Sent;
    const appeal = components(dm).find(found => found.label === "Appeal")!;
    assert.equal(appeal.modal, "moderation-appeal");
    rig.noSharedServer.add(IDS.bo); // Banned members cannot receive a new DM from the live host.
    const dmId = snowflake();
    const submitted = await inDm(rig, String(appeal.customId), { modal: "moderation-appeal", messageId: dmId, fields: { what: "I posted <@300000000000000003> https://x.example once", why: "It was a mistake" } });
    ok(submitted);
    assert.equal(replyText(submitted), "Your appeal is sent. You'll see the answer when you press Check my appeal on this message.\nCheck my appeal");
    assert.ok(components((submitted.actions.find(action => action.type === "reply") as { message?: unknown } | undefined)?.message).some(c => c.label === "Check my appeal"));
    const sent = (await rig.alarm("moderation:appeals"))!;
    ok(sent);
    assert.ok(components(calls(sent, "dm").at(-1)?.args[1]).some(c => c.label === "Check my appeal"));
    const card = cards(sent)[0]!;
    assert.equal(card.embeds?.[0]?.title, `Appeal · case ${cases(rig, IDS.bo)[0]!.case_id} · Bo`);
    assert.equal(field(card, "Decided by"), `<@${IDS.ada}>`);
    assert.match(field(card, "Their words"), /^```\nI posted <@300000000000000003> https:\/\/x\.example once\n\nIt was a mistake\n```$/);
    const again = await inDm(rig, String(appeal.customId), { modal: "moderation-appeal", fields: { what: "again" } });
    assert.equal(replyText(again), "You already appealed this.");

    const cardId = (sent.actions.find(action => action.type === "send" && (action as { channel?: string }).channel === ALERTS) as { id: string }).id;
    const accepted = await rig.click(`moderation:acc:${cases(rig, IDS.bo)[0]!.case_id}`, { messageId: cardId, modal: "moderation-answer", fields: { note: "Welcome back" }, user: ADA });
    ok(accepted);
    assert.deepEqual(calls(accepted, "unban").map(call => call.args[1]), [IDS.bo]);
    assert.match(replyText(accepted), /Accepted by <@300000000000000001>\. They'll see it when they press Check my appeal\./);
    // Answered status outlives the 30-day submission window.
    rig.execIn(null, "update kv set value = json_set(value, '$.expires', ?) where key = ?", Date.now() - 1, `moderation:appeal:${IDS.guildA}:${cases(rig, IDS.bo)[0]!.case_id}`);
    const check = await inDm(rig, `moderation:check:${IDS.guildA}:${cases(rig, IDS.bo)[0]!.case_id}`, { messageId: dmId });
    assert.match(replyText(check), /^Recorded staff answer\. Later bans or timeouts may have changed your access\./);
    assert.match(replyText(check), /\*\*Good news\.\*\* The staff of \*\*Test server\*\* accepted your appeal\. You're unbanned\. You can join again with an invite\.\nThey said this\.\n```\nWelcome back\n```/);
  } finally { rig.close(); }
});

test("appeal polling is not postponed by new cases, and a broken entry does not block a banned member", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    const first = rig.alarms.get("moderation:appeals");
    assert.ok(first && first >= Date.now() + 290_000, "idle polling is every five minutes");
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "spam" }));
    assert.equal(rig.alarms.get("moderation:appeals"), first, "another case must not delay queued appeals");
    const id = cases(rig, IDS.bo)[0]!.case_id;
    rig.noSharedServer.add(IDS.bo);
    ok(await inDm(rig, `moderation:appeal:${IDS.guildA}:${id}`, { modal: "moderation-appeal", fields: { what: "Please reconsider" } }));
    rig.execIn(null, "insert into kv (key, value) values (?, ?)", `moderation:appeal-pending:${IDS.guildA}:0`, JSON.stringify({ user: null }));
    const run = (await rig.alarm("moderation:appeals"))!;
    ok(run);
    assert.ok(rig.query<{ appeal: string }>("select appeal from moderation_cases where case_id = ?", id)[0]!.appeal, "the valid appeal commits despite the bad entry and refused DM");
    assert.equal(cards(run).length, 1);
    assert.ok(rig.alarms.has("moderation:appeals"), "poll re-arms before processing entries");
    const retry = (await rig.alarm("moderation:appeals"))!;
    ok(retry);
    assert.equal(cards(retry).length, 0, "an imported appeal must not create orphan cards on the next poll");
  } finally { rig.close(); }
});

const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", on: {
  "tickets:open": (data, ctx, core) => { core.log("opened " + JSON.stringify(data)); return data.user.name === "Cy" ? { refused: "No." } : { opened: { number: 12, channel: "200000000000000099" } }; },
  "tickets:close": (data, ctx, core) => { core.log("closed " + JSON.stringify(data)); },
} });`;

test("33a: with Tickets, a timed-out member's appeal opens an appeal ticket (no card); Accept on its row closes it; a refused ticket gets the card", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  const rig = await rigWith({ ...files, "lib/probe/index.ts": PROBE, "bot.ts": botTs(["moderation", "probe"]) });
  try {
    await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" });
    const caseId = cases(rig, IDS.bo)[0]!.case_id;
    await inDm(rig, `moderation:appeal:${IDS.guildA}:${caseId}`, { modal: "moderation-appeal", fields: { what: "I was quiet", why: "Please" } });
    const appeal = (await rig.alarm("moderation:appeals"))!;
    ok(appeal);
    const opened = JSON.parse(appeal.logs.find(line => line.includes("opened "))!.replace(/^.*opened /, ""));
    assert.deepEqual([opened.type, opened.from, opened.ref, opened.answer], ["appeal", "moderation", `case:${caseId}`, false]);
    assert.deepEqual(cards(appeal), [], "no appeal card");
    assert.match((calls(appeal, "dm").at(-1)?.args[1] as Sent).content ?? "", /^Your appeal is with the staff of Test server\. They opened a ticket for it: <#200000000000000099>\. You'll see the answer there and when you press Check my appeal\.$/, "the member's form is answered");
    const ticketDm = calls(appeal, "dm")[0]?.args[1] as Sent;
    assert.match(ticketDm.content ?? "", /They opened a ticket for it: <#200000000000000099>/);
    assert.ok(components(ticketDm).some(c => c.customId === `moderation:check:${IDS.guildA}:${caseId}`), "the ticket's DM has Check my appeal");
    const accept = await rig.click(`moderation:acc:${caseId}`, { modal: "moderation-answer", fields: { note: "" }, user: ADA });
    ok(accept);
    const closed = JSON.parse(accept.logs.find(line => line.includes("closed "))!.replace(/^.*closed /, ""));
    assert.deepEqual([closed.number, closed.outcome], [12, "Accepted"]);

    await rig.command("mod timeout", { member: IDS.cy, duration: "1h" });
    await inDm(rig, `moderation:appeal:${IDS.guildA}:${cases(rig, IDS.cy)[0]!.case_id}`, { user: CY, modal: "moderation-appeal", fields: { what: "Hi" } });
    const refused = (await rig.alarm("moderation:appeals"))!;
    assert.equal(cards(refused).length, 1, "a refused ticket: the card");
  } finally { rig.close(); }
});

// ── Raids ──

const RAID_TEXT = "join the best server ever at this place now";

test("34, 35a: the same text from 5 members (3 new) starts raid mode: one raid card pinging the list, the 3 new senders timed out a day and their messages deleted (established members are let be); no notes or DMs; 5 old accounts cheering is no raid", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const senders = [BO, CY, newAccount(2, "N1"), newAccount(2, "N2"), newAccount(2, "N3")];
    const runs: Run[] = [];
    for (const [i, user] of senders.entries()) runs.push(await message(rig, RAID_TEXT, { user, channel: i % 2 ? A : B }));
    const last = runs.at(-1)!;
    ok(last);
    assert.ok(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core.raid'", IDS.guildA)[0]!.value).on, "core's raid mode is on");
    const card = cards(last).find(sent => sent.embeds?.[0]?.title === "Possible raid")!;
    assert.equal(card.content, `<@${IDS.ada}>, this needs someone now.`);
    assert.match(card.embeds?.[0]?.description ?? "", /5 accounts sent the same message\./);
    assert.match(field(card, "What else to do"), /lock channels by hand\./);
    assert.ok(!components(card).some(found => /Lock/.test(String(found.label))), "35a: no Lock down button");
    assert.deepEqual(jobs(rig, "timeout").map(job => JSON.parse(job.data).user).sort(), senders.slice(2).map(user => user.id).sort(), "only the new accounts");
    assert.ok(jobs(rig, "timeout").every(job => JSON.parse(job.data).ms === 86_400_000));
    assert.equal(deletedIds(last).length, 3);
    assert.deepEqual(calls(last, "deleteMessages").map(call => call.args[0]), [B], "bulk where several in one channel");
    assert.deepEqual(calls(last, "deleteMessage").map(call => call.args[1]).length, 1, "and the one in the other channel alone");
    assert.deepEqual([runs.flatMap(notes), jobs(rig, "dm")], [[], []]);
  } finally { rig.close(); }

  const cheer = await rigWith();
  try {
    for (const name of ["P1", "P2", "P3", "P4", "P5"]) await message(cheer, "LET'S GOOOOO", { user: newAccount(400, name) });
    assert.equal(cheer.query("select value from core_settings where module = 'core.raid'").length, 0);
  } finally { cheer.close(); }
});

const STARTER = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", manifest: { commands: [{ name: "raid", group: "probe", description: "Start raid mode" }] },
  async command(event, ctx, core) { await core.raid.start(event.guild!, { by: "verification", reason: "10 new accounts tried to verify within 2 minutes." }); await ctx.reply("ok"); } });`;

test("34a, 34b: raid mode started by another module: moderation's card says so, new accounts' hits time them out a day, End raid mode ends it; near the breaker, raid messages are left to Ban", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  const rig = await rigWith({ ...files, "lib/probe/index.ts": STARTER, "bot.ts": botTs(["moderation", "probe"]) });
  try {
    const started = await rig.command("probe raid");
    ok(started);
    const card = cards(started).find(sent => sent.embeds?.[0]?.title === "Possible raid")!;
    assert.match(card.embeds?.[0]?.description ?? "", /^Started by verification\. 10 new accounts tried to verify within 2 minutes\./);
    const fresh = newAccount(2, "Raider");
    const hit = await message(rig, "go to https://example.com/raid", { user: fresh });
    assert.deepEqual(calls(hit, "timeout").map(call => call.args.slice(1, 3)), [[fresh.id, 86_400]], "a day at once, no steps");
    assert.deepEqual(notes(hit), [], "no notes in a raid");

    setRow(rig, "", "deletes", { [String(Math.floor(Date.now() / 60_000))]: 300 });
    const held = await message(rig, "go to https://example.com/raid2", { user: newAccount(2, "Raider2"), channel: A });
    assert.deepEqual(deletedIds(held), [], "34b: past 300 raid deletes, not deleted");

    const raidId = rig.query<{ raid_id: number }>("select raid_id from moderation_raids where guild_id = ?", IDS.guildA)[0]!.raid_id;
    const ended = await rig.click(`moderation:raid:end:${raidId}`, { user: ADA });
    ok(ended);
    assert.equal(rig.query<{ state: string }>("select state from moderation_raids where guild_id = ?", IDS.guildA)[0]!.state, "ended");
    assert.equal(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core.raid'", IDS.guildA)[0]!.value).on, undefined);
  } finally { rig.close(); }
});

test("34b, 35, 38: a join flood starts raid mode and holds new accounts an hour; Ban notes it removes their messages; It's not a raid lifts holds and timeouts and keeps the same signs quiet for an hour", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
    for (const user of joiners) await rig.member("join", { user });
    const raid = rig.query<{ raid_id: number; held: string }>("select raid_id, held from moderation_raids where guild_id = ?", IDS.guildA)[0]!;
    assert.ok(raid, "raid mode started");
    const holds = jobs(rig, "timeout").map(job => JSON.parse(job.data));
    assert.ok(holds.length >= 1 && holds.every(hold => hold.ms === 3_600_000), JSON.stringify(holds));
    rig.exec("delete from core_queue");
    // A raid's message: its senders are timed out, and the card's Ban removes their messages.
    setRow(rig, "", "deletes", { [String(Math.floor(Date.now() / 60_000))]: 300 });
    for (const user of [BO, CY, ...joiners.slice(0, 3)]) await message(rig, RAID_TEXT, { user });
    const edited = all(await fireTimers(rig, "raidcard"));
    const card = edits(edited).find(sent => sent.embeds?.[0]?.title === "Possible raid")!;
    assert.match(field(card, "Done so far"), /Banning them also removes their messages\./);
    assert.ok(components(card).some(found => /^Ban the 3 spam accounts$/.test(String(found.label))));
    rig.exec("delete from core_queue");
    const not = await rig.click(`moderation:raid:not:${raid.raid_id}`, { user: ADA });
    ok(not);
    const lifts = jobs(rig, "timeout").map(job => JSON.parse(job.data));
    assert.ok(lifts.length >= 6 && lifts.every(lift => lift.ms === 0), `holds and raid timeouts lifted: ${JSON.stringify(lifts)}`);
    for (const name of ["Q1", "Q2", "Q3", "Q4", "Q5"]) await message(rig, "another raid message for sure here", { user: newAccount(2, name) });
    assert.equal(rig.query("select raid_id from moderation_raids where guild_id = ?", IDS.guildA).length, 1, "no new raid within the hour");
  } finally { rig.close(); }
});

// ── Staff's actions in Discord (the server log itself is the Logs module's: tests/templates-logs.test.ts) ──

const audit = (rig: TemplateRig, entry: Record<string, unknown>) => send(rig, { kind: "audit", guild: IDS.guildA, channel: null, user: { id: IDS.ada, name: "" }, entry: { id: snowflake(), type: 0, user: IDS.ada, reason: null, at: Date.now(), ...entry } });

test("42: a ban in Discord is a case (History is complete) and no card; this bot's own entries are skipped; deletes and edits are told to the log", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const banned = await audit(rig, { action: "ban", target: IDS.cy, reason: "spamming" });
    assert.deepEqual(cards(banned), []);
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.kind, c.by_id]), [["discord-ban", IDS.ada]]);
    await audit(rig, { action: "ban", target: IDS.bo, reason: `camel bot Mod (${BOT}): spam bot (by Ada) [case 4]` });
    assert.deepEqual(cases(rig, IDS.bo), [], "this bot's own ban");
    const id = snowflake();
    await message(rig, "see you at noon", { id });
    const gone = await send(rig, { kind: "messageDeleted", guild: IDS.guildA, channel: IDS.general, user: null, messages: [id] });
    ok(gone);
    assert.equal(rig.query<{ removed: number }>("select removed from moderation_messages where message_id = ?", id)[0]!.removed, 1, "gone from the cache's work");
  } finally { rig.close(); }
});

// Security round three, ruling 51, and the final check's ruling 55 (b): only the module's own mark hides an entry: a
// camel bot's reason (camel's "camel bot <name> (<id>): " first) ending in auditReason's " [case N]", of that member's
// case of what it did. A person's reason that cites a case keeps their ban on the record.
test("51 and 55: a ban in Discord whose reason cites a case, among its words or at its end, is a case; so is another camel bot's whose mark is of a case this server doesn't have, of another member, or of another action; one with its own member's and action's case is skipped", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const other = "camel bot Helper (300000000000000088): ";
    await audit(rig, { action: "ban", target: IDS.cy, reason: "see [case 1] in the old bot's log" });
    await audit(rig, { action: "kick", target: IDS.bo, reason: `${other}spam [case 999]` });
    assert.deepEqual(cases(rig).map(c => [c.case_id, c.kind]), [[1, "discord-ban"], [2, "discord-kick"]]);
    await audit(rig, { action: "ban", target: IDS.cy, reason: "Ban evasion, see [case 1]" });
    await audit(rig, { action: "ban", target: "300000000000000077", reason: `${other}spam bot (by Ann) [case 1]` });
    await audit(rig, { action: "kick", target: IDS.cy, reason: `${other}spam bot (by Ann) [case 1]` });
    assert.deepEqual(cases(rig).map(c => [c.case_id, c.kind]), [[1, "discord-ban"], [2, "discord-kick"], [3, "discord-ban"], [4, "discord-ban"], [5, "discord-kick"]],
      "a person's citing reason; another member's case; another action's");
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    const ban = cases(rig, IDS.bo).at(-1)!.case_id;
    await audit(rig, { action: "ban", target: IDS.bo, reason: `${other}spam (by Ada) [case ${ban}]` });
    assert.equal(cases(rig).length, ban, "another camel bot's mark of Bo's own ban: skipped");
  } finally { rig.close(); }
});

// The final check's ruling 55 (a): a timed ban's end is a case, so the ended ban stands no more.
test("55: a 1-day ban that runs out is unbanned by the bot with a case of its own (History says so), so a moderator's later ban in Discord citing the old case is recorded and Undo on the old case never lifts it", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam", for: "1" }));
    const old = cases(rig, IDS.bo).at(-1)!.case_id;
    const ended = all(await fireTimers(rig, "unban"));
    ok(ended);
    assert.deepEqual(ended.calls.filter(call => call.method === "unban").map(call => call.args[1]), [IDS.bo]);
    assert.deepEqual(cases(rig, IDS.bo).map(c => [c.kind, c.by_id, c.status]), [["ban", IDS.ada, "right"], ["unban", "", "right"]], "the bot's unban, a case");
    const history = await rig.command("mod history", { member: IDS.bo });
    assert.match(JSON.stringify(history.actions), /Unbanned by the bot/);
    await audit(rig, { action: "ban", target: IDS.bo, reason: `Ban evasion, see [case ${old}]` });
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["ban", "unban", "discord-ban"], "the moderator's ban is on the record");
    const undo = await rig.click(`moderation:sundo:${old}`, { user: ADA, messageId: cases(rig, IDS.bo)[0]!.card_id });
    assert.deepEqual(undo.calls.filter(call => call.method === "unban"), [], "the moderator's ban stands");
  } finally { rig.close(); }
});

// ── The rules panel: the Strikes page, the ping list (the rules import was cut for size, 2026-10-29: the spec's cut order) ──

test("46a: the Strikes page writes Strike steps; the Rules page has no import", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const panel = await rig.command("mod rules");
    const id = rig.lastMessageId(panel);
    assert.doesNotMatch(JSON.stringify(panel.actions), /Import from your rules channel|rules:import/);
    const strikes = await rig.click("moderation:rules:pick", { messageId: id, values: ["strikes"], user: ADA });
    ok(strikes);
    const banAt3 = await rig.click("moderation:rules:step:3", { messageId: id, values: ["ban"], user: ADA });
    ok(banAt3);
    const settings = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'moderation'", IDS.guildA)[0]!.value);
    assert.equal(settings.steps, "2 = 10m, 3 = ban");
    assert.match(textOf(edits(banAt3)[0]), /The bot will then kick or ban by itself\. It DMs them first\./);
  } finally { rig.close(); }
});

test("46b: Ping me for urgent cards: staff join the list (the owner is on it to start with); others are refused; a sixth finds it full", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    setStaff(rig, [IDS.roleA]);
    const staff = [BO, ...["S1", "S2", "S3", "S4"].map(name => newAccount(300, name))];
    for (const user of staff) rig.roles.set(user.id, new Set([IDS.roleA]));
    assert.equal(replyText(await rig.click("moderation:pingme", { user: BO })), "You'll be pinged for urgent cards here.");
    assert.deepEqual(rowValue(rig, IDS.guildA, "pings"), [IDS.ada, IDS.bo]);
    assert.match(replyText(await rig.click("moderation:pingme", { user: CY })), /^Only staff can use these buttons/);
    for (const user of staff.slice(1, 4)) await rig.click("moderation:pingme", { user });
    assert.equal(replyText(await rig.click("moderation:pingme", { user: staff[4] })), "The ping list is full (5 people). Someone has to leave it first.");
    assert.equal(replyText(await rig.click("moderation:pingstop", { user: ADA })), "You won't be pinged for urgent cards anymore.");
  } finally { rig.close(); }
});

test("decision 2's other way (MINORS_DELETE_AT_ONCE false): timed out at once, the message left up 10 minutes for staff to report, then deleted", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  const config = files["lib/moderation/config.ts"]!.replace("export const MINORS_DELETE_AT_ONCE = true;", "export const MINORS_DELETE_AT_ONCE = false;");
  const rig = await rigWith({ ...files, "lib/moderation/config.ts": config });
  try {
    decideWith(rig, { minors: 0.97 });
    const run = await message(rig, "something about a kid that's really wrong", { user: CY });
    assert.deepEqual(deletedIds(run), [], "left up for staff to report");
    assert.deepEqual(calls(run, "timeout").map(call => call.args[2]), [86_400]);
    const card = cards(run)[0]!;
    assert.match(card.embeds?.[0]?.description ?? "", /The message stays up for 10 minutes so you can report it/);
    assert.ok(components(card).some(found => found.label === "Delete it"));
    const later = all(await fireTimers(rig, "minors"));
    assert.equal(deletedIds(later).length, 1, "deleted 10 minutes later");
  } finally { rig.close(); }
});

test("camel's safety limits: a timeout refused by the rate is queued and the card says so with where to raise it; deletes refused by the breaker become an Unsure card that says why", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    rig.refusals.set("timeout", "slow down: a bot can make 30 moderation and role actions per 60 s (its owner can raise this for the bot, or have actions wait for room instead, in its settings: Safety limits)");
    const rate = await message(rig, "free nitro https://dlscord-gift.com/claim");
    assert.equal(jobs(rig, "timeout").length, 1, "tried again from the queue");
    assert.match(field(cards(rate)[0], "Done"), /Too many moderation actions this minute, so the bot will try again in a moment\. The owner can raise this on the bot's page at bots\.camelai\.com \(Settings, Safety limits\)\./);
    rig.refusals.clear();
    const until = new Date(Date.now() + 25 * 60_000).toISOString();
    rig.refusals.set("deleteMessage", `camel bots stopped this bot's bans and kicks, deletes of other people's messages for 25 more min (until ${until}): more than 500 messages deleted in 10 minutes, its limit against runaway bots. Everything else still works (messages, timeouts, roles). Its owner can raise the limit for this bot in its settings (Safety limits)`);
    const stopped = await message(rig, "what a r3tard", { user: CY, channel: A });
    const card = cards(stopped)[0]!;
    assert.equal(card.embeds?.[0]?.title, "Unsure · No blocked words");
    assert.match(field(card, "Done"), /camel paused this bot's deletes, bans and kicks until <t:\d+:t>, after more than 500 messages deleted in 10 minutes\. Until then the bot leaves messages up and asks you here\. The owner can raise this/);
    assert.deepEqual(cases(rig, IDS.cy).map(c => c.strikes), [0], "no strike for a message left up");
  } finally { rig.close(); }
});

for (const action of ["kick", "ban"] as const) {
  test(`${action}: check the app's role before the removal DM, including equal roles and only everyone`, { skip, timeout: 60_000 }, async () => {
    const rig = await rigWith();
    try {
      rig.roles.set(IDS.bo, new Set([MODERATOR]));
      for (const position of [1, 2]) {
        rig.botRole = { id: "100000000000000010", name: "camel", position };
        const run = await rig.command(action, { member: IDS.bo, reason: "spam" });
        ok(run);
        assert.match(replyText(run), new RegExp(`I can't ${action} <@${IDS.bo}>: their highest role is at or above mine`));
        assert.match(replyText(run), /Move my role above theirs in Server Settings > Roles\./);
        assert.deepEqual(calls(run, "dm"), []);
        assert.deepEqual(calls(run, action), []);
        assert.deepEqual(cases(rig, IDS.bo), []);
      }
      rig.roles.delete(IDS.bo);
      rig.botRole = null;
      const noRole = await rig.command(action, { member: IDS.bo, reason: "spam" });
      assert.deepEqual(calls(noRole, "dm"), []);
      assert.deepEqual(calls(noRole, action), []);
      const owner = await rig.command(action, { member: IDS.ada, reason: "spam" }, { user: CY, permissions: [action] });
      assert.deepEqual(calls(owner, "dm"), []);
      assert.deepEqual(calls(owner, action), []);
      // Reads that fail keep the old behavior: Discord decides, after the DM.
      rig.refusals.set("botRole", "Discord is unavailable");
      const unavailable = await rig.command(action, { member: IDS.bo, reason: "spam" });
      ok(unavailable);
      assert.deepEqual(unavailable.calls.map(call => call.method).filter(method => method === "dm" || method === action), ["dm", action]);
    } finally { rig.close(); }
  });
}

test("strike escalation checks the bot's role before any warning DM or removal job, from staff and automod", { skip, timeout: 60_000 }, async () => {
  for (const manual of [false, true]) {
    const rig = await rigWith(["moderation"], { steps: "3 = ban" });
    try {
      rig.botRole = null;
      pastStrike(rig, IDS.bo, 2, 1);
      pastStrike(rig, IDS.bo, 1, 2);
      const run = manual ? await rig.command("warn", { member: IDS.bo, reason: "spam" }) : await message(rig, "what a r3tard");
      ok(run);
      assert.deepEqual(calls(run, "dm"), []);
      assert.equal(jobs(rig, "dm").length, 0);
      assert.equal(jobs(rig, "remove").length, 0);
      assert.deepEqual(calls(run, "ban"), []);
      assert.match(manual ? replyText(run) : JSON.stringify(cards(run)), /I can't ban/);
    } finally { rig.close(); }
  }
});

test("a queued strike step checks again before its removal DM when the app's role moved", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { steps: "3 = kick" });
  try {
    pastStrike(rig, IDS.bo, 2, 1);
    pastStrike(rig, IDS.bo, 1, 2);
    await message(rig, "what a r3tard");
    assert.equal(jobs(rig, "remove").length, 1);
    rig.exec("delete from core_queue where kind = 'dm'");
    rig.botRole = null;
    const run = all(await fireTimers(rig));
    assert.deepEqual(calls(run, "dm"), []);
    assert.deepEqual(calls(run, "kick"), []);
    assert.ok(!cases(rig, IDS.bo).some(c => c.kind === "kick"));
    assert.match(JSON.stringify(calls(run, "edit")), /I can't kick/);
  } finally { rig.close(); }
});

test("raw here and everyone text count toward mass mentions only when Discord says they pinged", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const people = `<@${IDS.ada}> <@${IDS.bo}> <@${IDS.cy}> <@300000000000000004> <@300000000000000005>`;
    for (const word of ["@here", "@everyone"]) {
      const text = `${people} ${word} come`;
      const plain = await rig.message(text, { user: newAccount(450, "Fay"), channel: B });
      assert.deepEqual(deletedIds(plain), [], "unpinged text is not a sixth mention");
      const pinged = await rig.message(text, { user: newAccount(450, "Jay"), channel: B, mentionsEveryone: true });
      assert.equal(deletedIds(pinged).length, 1);
    }
  } finally { rig.close(); }
});
