// The moderation template after its first review:
// one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is blocker 1, S3 the
// third should-fix group, N the nice-to-haves). The rig is the acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { BotHost, DecisionItem } from "../src/types.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, components, IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, ALERTS, alarms, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, edits, field, fireTimers, HOUR, DAY, jobs, message, MODERATOR, newAccount,
  notes, ok, pastStrike, pool, replyText, rigWith, rowValue, send, setMod, setRow, setStaff, skip, snowflake, type Sent, LOG,
} from "./templates-moderation-rig.ts";

const timeouts = (run: Run) => calls(run, "timeout").map(call => call.args.slice(1, 3));

// ── Size: the flagship's ceiling, measured as tests/templates.test.ts does (with every core helper kept on both sides) ──

test("moderation's own code stays under its ceiling, and logs under its", { skip, timeout: 120_000 }, async () => {
  const kept = async (ids: string[]) => {
    const { files } = await assembleTemplate(ids);
    return (await bundleSize({ ...files, "bot.ts": `${files["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n` }, pool)).bytes;
  };
  const core = await kept([]);
  for (const id of ["moderation", "logs"]) {
    const own = (await kept([id])) - core;
    assert.ok(own <= BUNDLE_BUDGET.module(id), `${id}'s own code bundles to ${own} bytes: its ceiling is ${BUNDLE_BUDGET.module(id)}`);
  }
});

// ── Blockers ──

test("B1: ordinary chat is left alone: a Steam deal on Epic, an Acer Nitro and a PS5, ETH news on twitter.com, a word that is also a gearbox", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    const people = Array.from({ length: 6 }, (_, i) => newAccount(400 + i, `M${i}`));
    const said = [
      "free on steam this weekend, grab it: https://store.epicgames.com/en-US/free-games",
      "got the Acer Nitro 5 laptop and a PS5 on sale, grab it https://www.amazon.com/deals",
      "the airdrop for eth holders is live, details https://twitter.com/ethereum",
      "that's the chink in their armor, push mid",
      "my tranny is slipping again on the civic",
      "the spic and span guide is here https://www.youtube.com/watch?v=1",
    ];
    for (const [i, text] of said.entries()) {
      const run = await message(rig, text, { user: people[i]! });
      assert.deepEqual([deletedIds(run).length, timeouts(run)], [0, []], text);
    }
    assert.deepEqual(cases(rig), []);
  } finally { rig.close(); }
});

test("B1: a free-gift line to an unlisted site is taken down and nothing more; so is a scam link someone asks about; Allowed sites are never touched", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { allowedSites: "youtube.com, twitter.com, giftz.example" });
  try {
    decideWith(rig, {});
    const [m1, m2, m3, m4] = [1, 2, 3, 4].map(i => newAccount(400 + i, `M${i}`));
    const bait = await message(rig, "claim your free nitro gift now https://nitro-gifts.example/claim", { user: m1!, channel: A });
    const reporting = await message(rig, "someone DMed me 'free nitro https://dlscord-gift.com/x' is this a scam??", { user: m2!, channel: B });
    const airdrop = await message(rig, "ETH airdrop is live, claim it here https://eth-drop.example/go", { user: m3!, channel: C });
    const allowed = await message(rig, "claim your free nitro gift https://giftz.example/claim", { user: m4! });
    for (const run of [bait, reporting, airdrop]) {
      assert.equal(deletedIds(run).length, 1);
      assert.deepEqual(timeouts(run), [], "a scam-like line isn't a timeout");
      assert.deepEqual(calls(run, "deleteMessages"), [], "and no sweep of their other messages");
      assert.match(notes(run)[0] ?? "", /^<@\d+>, I removed your message\. It has a link that looks like a scam\.$/);
    }
    assert.deepEqual(deletedIds(allowed), [], "a link on Allowed sites is never touched");
    assert.deepEqual(cases(rig).map(c => [c.rule_id, c.strikes, c.status]), [["scamline", 0, "open"], ["scamline", 0, "open"], ["scamline", 0, "open"]]);
    const summary = all(await fireTimers(rig, "summary"));
    assert.match(cards(summary)[0]?.embeds?.[0]?.description ?? "", /3 messages removed by No scam-like lines, from 3 members\./);
  } finally { rig.close(); }
});

test("B3: a text is skipped for the day only when its first pass stayed below every ask line; one the second look cleared, or whose second look failed, is judged again where it is said next", { skip, timeout: 60_000 }, async () => {
  const text = "you should just kill yourself lol";
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, { respect: 0.95 }, { respect: 0.3 });
    const joking = await message(rig, text, { user: CY });
    assert.deepEqual([asked.length, deletedIds(joking).length], [2, 0], "the first pass and the second look, which cleared it in that talk");
    asked.length = 0;
    decideWith(rig, { respect: 0.95 }, { respect: 0.97 }, asked);
    const meant = await message(rig, text, { user: BO, channel: B });
    assert.equal(asked.length, 2, "asked again: it was only cleared in the other conversation");
    assert.equal(deletedIds(meant).length, 1, "and removed where it was meant");
    assert.deepEqual(rig.query<{ ai: string }>("select ai from moderation_messages order by at").map(row => row.ai), ["looked", "hit"]);
  } finally { rig.close(); }

  const failing = await rigWith();
  try {
    const asked: DecisionItem[] = [];
    failing.decide = (async request => {
      const results = ("items" in request ? request.items : [request]).map(item => {
        asked.push(item);
        return typeof item.state === "string" ? { answers: { respect: { type: "noul" as const, noul: 0.95 } } } : { error: { message: "the model was busy" } };
      });
      return "items" in request ? { results } : results[0];
    }) as BotHost["decide"];
    await message(failing, text, { user: CY });
    assert.equal(asked.length, 2);
    await message(failing, text, { user: BO, channel: B });
    assert.equal(asked.length, 4, "a failed second look is not a clean text");
    assert.deepEqual(failing.query<{ ai: string }>("select ai from moderation_messages order by at").map(row => row.ai), ["looked", "looked"]);
  } finally { failing.close(); }
});

const CLOSED_DMS = "Discord won't deliver a DM to that user: they turned off DMs from this server's members, blocked the app, or share no server with it";

/** Nine quick messages from Bo: three flooding cases on one card, with a DM each waiting. */
async function floodedCard(rig: TemplateRig) {
  decideWith(rig, {});
  for (let i = 1; i <= 9; i++) await message(rig, `msg ${i} about the game tonight`, { channel: i % 2 ? A : B });
  const mine = cases(rig, IDS.bo);
  assert.equal(mine.length, 3);
  assert.deepEqual([...new Set(mine.map(c => c.card_id))].length, 1, "one card");
  return mine;
}

test("B4: a closed DM noted on a merged card redraws the whole card (its first case's buttons), and Undo on it undoes every case", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const [first, , third] = await floodedCard(rig);
    rig.refusals.set("dm", CLOSED_DMS);
    const drained = all(await fireTimers(rig, "queue"));
    rig.refusals.delete("dm");
    const redrawn = edits(drained).at(-1);
    assert.match(redrawn?.embeds?.[0]?.title ?? "", /^3 messages removed/, "still the merged card");
    assert.match(field(redrawn, "Done"), /DM/, "the note is on the card");
    const buttons = components(redrawn).map(found => String(found.customId));
    assert.ok(buttons.includes(`moderation:undo:${first!.case_id}`) && buttons.every(id => !id.endsWith(`:${third!.case_id}`)), `buttons of the card's first case only: ${buttons}`);
    ok(await rig.click(`moderation:undo:${first!.case_id}`, { messageId: first!.card_id, user: ADA }));
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.status), ["undone", "undone", "undone"]);
  } finally { rig.close(); }
});

test("B4: a button left from a merged case undoes the whole card, and once a card is handled a later note on it (a DM that didn't go) keeps it handled", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const [first, , third] = await floodedCard(rig);
    ok(await rig.click(`moderation:undo:${third!.case_id}`, { messageId: first!.card_id, user: ADA }));
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.status), ["undone", "undone", "undone"]);
    rig.refusals.set("dm", CLOSED_DMS);
    const drained = all(await fireTimers(rig, "queue"));
    rig.refusals.delete("dm");
    const redrawn = edits(drained).filter(sent => /DM/.test(field(sent, "Done"))).at(-1);
    assert.ok(redrawn, "the note was added");
    assert.match(redrawn.embeds?.[0]?.title ?? "", /^Undone · /);
    assert.deepEqual(components(redrawn).map(found => found.label), ["History"], "only History: no live Undo on an undone card");
  } finally { rig.close(); }
});

test("B7: Protect minors says nothing in the channel and nothing by DM; the member is timed out a day and staff get the urgent card", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { minors: 0.97 });
    const run = await message(rig, "something about a kid that's really wrong", { user: CY });
    assert.equal(deletedIds(run).length, 1);
    assert.deepEqual(notes(run), [], "no note in the channel naming the rule");
    assert.deepEqual(jobs(rig, "dm"), []);
    assert.deepEqual(calls(run, "timeout").map(call => call.args.slice(1, 3)), [[IDS.cy, 86_400]]);
    assert.equal(cards(run)[0]?.embeds?.[0]?.title, "Urgent · Protect minors");
    assert.match(field(cards(run)[0], "Done"), /^Deleted\. Timed them out for 1 day\.$/, "and the card doesn't claim they were told");
  } finally { rig.close(); }
});

const dms = (run: Run) => calls(run, "dm").map(call => (call.args[1] as Sent).embeds?.[0]);
const BOT_BELOW = "Discord won't let the bot ban that member: its app's highest role must be above the member's";

/** Bo has two strikes already; the next blocked word is the third, and a ban step (`steps`) is queued. */
async function thirdStrike(settings: Record<string, unknown> = {}) {
  const rig = await rigWith(["moderation"], { steps: "3 = ban", ...settings });
  decideWith(rig, {});
  pastStrike(rig, IDS.bo, 2, 1);
  pastStrike(rig, IDS.bo, 1, 2);
  await message(rig, "what a r3tard");
  const strike = cases(rig, IDS.bo).at(-1)!;
  assert.equal(strike.case_id, 3);
  assert.equal(jobs(rig, "remove").length, 1, "the ban job is queued");
  return { rig, strike };
}

test("B5: a ban step is not carried out when its strike was undone while it waited, and the member isn't told", { skip, timeout: 60_000 }, async () => {
  const { rig, strike } = await thirdStrike();
  try {
    ok(await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: ADA }));
    const done = all(await fireTimers(rig));
    assert.deepEqual(calls(done, "ban"), [], "no ban");
    assert.ok(dms(done).every(embed => !/banned/.test(embed?.title ?? "")), "and no 'you were banned' DM");
    assert.deepEqual(cases(rig, IDS.bo).filter(c => c.kind === "ban"), []);
    assert.equal(jobs(rig, "remove").length, 0, "the job is finished");
  } finally { rig.close(); }
});

test("B5: a ban step makes a ban case of its own (by the bot): told once even when camel's rate makes it wait, Appeal on it, no appeals for bans refuses it, Accept unbans", { skip, timeout: 60_000 }, async () => {
  const { rig, strike } = await thirdStrike({ appeals: "on" });
  try {
    rig.refusals.set("ban", "slow down: camel allows 30 moderation actions a minute");
    const waits = all(await fireTimers(rig));
    assert.equal(dms(waits).filter(embed => /banned/.test(embed?.title ?? "")).length, 1, "told before the first try");
    assert.equal(cases(rig, IDS.bo).filter(c => c.kind === "ban").length, 1);
    assert.equal(cases(rig, IDS.bo).filter(c => c.kind === "ban").length, 1, "its case is kept while it waits");
    assert.equal(jobs(rig, "remove").length, 0, "the job ended without a throw (a throw would undo its case); a timer brings it back");
    rig.refusals.delete("ban");
    const done = all([...(await fireTimers(rig, "step")), ...(await fireTimers(rig, "queue"))]);
    assert.equal(calls(done, "ban").length, 1);
    assert.equal(dms(done).filter(embed => /banned/.test(embed?.title ?? "")).length, 0, "not told again on the retry");
    const [ban] = cases(rig, IDS.bo).filter(c => c.kind === "ban");
    assert.deepEqual([ban!.by_id, ban!.status, cases(rig, IDS.bo).length], ["", "right", 4]);
    assert.deepEqual(calls(done, "ban")[0]!.args.slice(1), [IDS.bo, { reason: "3 strikes. The last one was for breaking the rule No blocked words. [case 4]", deleteMessageSeconds: 0 }]);

    // The appeal: Accept unbans.
    const appeal = await rig.click(`moderation:appeal:${IDS.guildA}:${ban!.case_id}`, { user: BO, modal: "moderation-appeal", fields: { what: "I was joking", why: "sorry" } });
    ok(appeal);
    const accepted = await rig.click(`moderation:acc:${ban!.case_id}`, { user: ADA, modal: "moderation-answer", fields: { note: "welcome back" } });
    ok(accepted);
    assert.deepEqual(calls(accepted, "unban").map(call => call.args[1]), [IDS.bo]);
    assert.equal(cases(rig, IDS.bo).find(c => c.kind === "ban")!.status, "accepted");
  } finally { rig.close(); }

  const nobans = await thirdStrike({ appeals: "nobans" });
  try {
    all(await fireTimers(nobans.rig));
    const ban = cases(nobans.rig, IDS.bo).find(c => c.kind === "ban")!;
    for (const caseId of [ban.case_id, nobans.strike.case_id]) {
      const refused = await nobans.rig.click(`moderation:appeal:${IDS.guildA}:${caseId}`, { user: BO, modal: "moderation-appeal", fields: { what: "x" } });
      assert.match(replyText(refused), /doesn't take appeals for bans/, `case ${caseId}`);
    }
  } finally { nobans.rig.close(); }
});

test("B6: a ban Discord refuses after the member was told leaves no case, and they are told it didn't happen; a refused kick or timeout likewise", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    await message(rig, "you are so dumb nobody likes you", { user: CY });
    const removal = cases(rig, IDS.cy)[0]!;
    const before = cases(rig).length;
    rig.refusals.set("ban", BOT_BELOW);
    const run = await rig.click(`moderation:ban:${IDS.cy}:${removal.case_id}`, { modal: "moderation-ban", fields: { reason: "spam", delete: "86400", length: "0" }, user: ADA });
    assert.match(replyText(run), /Discord won't let the bot ban Cy\./);
    assert.deepEqual(dms(run).map(embed => embed?.title ?? embed?.description), ["You were banned from Test server.", "Sorry. You were not banned from **Test server** after all."]);
    assert.equal(cases(rig).length, before, "no ban case");
    assert.deepEqual(cards(run), [], "and no staff card");
    rig.refusals.delete("ban");

    rig.refusals.set("kick", BOT_BELOW.replace("ban", "kick"));
    const kick = await rig.click(`moderation:kick:${IDS.cy}:${removal.case_id}`, { modal: "moderation-kick", fields: { reason: "spam" }, user: ADA });
    assert.deepEqual(dms(kick).map(embed => embed?.title ?? embed?.description), ["You were removed from Test server.", "Sorry. You were not removed from **Test server** after all."]);
    rig.refusals.delete("kick");

    rig.refusals.set("timeout", "Discord won't let the bot time out that member: its app's highest role must be above the member's");
    const timeout = await rig.click(`moderation:to:${IDS.cy}:${removal.case_id}`, { modal: "moderation-timeout", fields: { reason: "x", length: "3600000" }, user: ADA });
    assert.match(replyText(timeout), /Discord won't let the bot/);
    assert.equal(cases(rig).length, before, "no timeout case either");
  } finally { rig.close(); }

  // camel's cap on bans is known before anyone is told.
  const capped = await rigWith();
  try {
    setRow(capped, "", "removals", { [String(Math.floor(Date.now() / 60_000))]: 20 });
    const run = await capped.click(`moderation:ban:${IDS.cy}:0`, { modal: "moderation-ban", fields: { reason: "spam", delete: "0", length: "0" }, user: ADA });
    assert.match(replyText(run), /camel lets a bot ban 20 people in 10 minutes/);
    assert.deepEqual([dms(run), cases(capped)], [[], []]);
  } finally { capped.close(); }
});

// ── The rule for every module: a busy Discord is waited out, never read as "no" ──

test("R: when Discord is busy, a member who can't be read is not taken for non-staff (nothing is done to the message), and a busy DM is tried again, not called closed", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    setStaff(rig, [IDS.roleA]);
    rig.roles.set(IDS.cy, new Set([IDS.roleA]));
    rig.refusals.set("fetchMember", "slow down: Discord asked the bot to wait");
    const busy = await message(rig, "free nitro https://dlscord-gift.com/claim", { user: CY });
    assert.deepEqual([deletedIds(busy), cases(rig), timeouts(busy)], [[], [], []], "a staff member's scam link is not punished while the bot can't tell");
    rig.refusals.delete("fetchMember");
    assert.deepEqual(deletedIds(await message(rig, "free nitro https://dlscord-gift.com/claim", { user: CY })), [], "and once it can, staff are still let be");
    const stranger = await message(rig, "free nitro https://dlscord-gift.com/claim", { user: newAccount(400, "Eve") });
    assert.equal(deletedIds(stranger).length, 1);

    // A busy DM waits in the queue; the card is not told "their DMs are closed".
    await message(rig, "what a r3tard", { user: BO });
    const strike = cases(rig, IDS.bo)[0]!;
    rig.refusals.set("dm", "slow down: Discord asked the bot to wait");
    const drained = all(await fireTimers(rig, "queue"));
    assert.equal(jobs(rig, "dm").length >= 1, true, "the DM job waits");
    assert.doesNotMatch(JSON.stringify(edits(drained)), /DMs are closed/);
    rig.refusals.delete("dm");
    rig.exec("update core_queue set not_before = 0");
    const later = all(await fireTimers(rig, "queue"));
    assert.equal(calls(later, "dm").length >= 1, true);
    assert.ok(strike.case_id);
  } finally { rig.close(); }
});

// ── Nice to have ──

test("N: a blocked word with zero-width characters, Cyrillic lookalikes or spaced letters is still caught; a lookalike Discord site is a scam; plain chat is not", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const people = Array.from({ length: 9 }, (_, i) => newAccount(400 + i, `P${i}`));
    const caught = ["you r​etard", "you rеtаrd", "you r e t a r d", "you R.E.T.A.R.D", "wow, such a ret­ard"];
    for (const [i, text] of caught.entries()) assert.equal(deletedIds(await message(rig, text, { user: people[i]! })).length, 1, text);
    const fine = ["I tard the school bus", "we are a team, a really great team", "ok kys", "тест сообщения на русском языке"];
    const left: number[] = [];
    for (const [i, text] of fine.entries()) left.push(deletedIds(await message(rig, text, { user: newAccount(300 + i, `Q${i}`) })).length);
    assert.deepEqual(left, [0, 0, 1, 0], "kys is on the list whole, and nothing else here");
    const twin = await message(rig, "claim it here https://dіscord-gift.com/free", { user: people[5]!, channel: A });
    assert.equal(deletedIds(twin).length, 1);
    assert.match(field(cards(twin)[0], "Why"), /Found dіscord-gift\.com, which looks like Discord but isn't\./);
    assert.deepEqual(calls(twin, "timeout").map(call => call.args[2]), [86_400], "a Discord lookalike with Cyrillic і is a scam link: a day");
  } finally { rig.close(); }
});

test("N: a purge leaves a case on the member's record when it was theirs, and a bulk-delete entry in the server log", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "logs"]);
  try {
    rig.exec("insert into core_settings (guild, module, value) values (?, 'logs', ?)", IDS.guildA, JSON.stringify({ logChannel: LOG }));
    for (const text of ["one", "two", "three"]) rig.addHistory(IDS.general, text, { user: BO });
    rig.addHistory(IDS.general, "four", { user: CY });
    const run = await rig.command("mod purge", { count: 10, member: IDS.bo });
    ok(run);
    assert.equal(replyText(run), "Deleted 3 messages.");
    const [purge] = cases(rig, IDS.bo);
    assert.deepEqual([purge!.kind, purge!.by_id, purge!.status], ["purge", IDS.ada, "right"]);
    const history = await rig.command("mod history", { member: IDS.bo });
    assert.match(JSON.stringify(history.actions), /Messages purged by <@300000000000000001> · '3 messages in <#200000000000000001>'/);
    const logged = all(await fireTimers(rig, "flush"));
    const entry = calls(logged, "send").find(call => call.args[0] === LOG)!.args[1] as Sent;
    assert.equal(entry.embeds?.[0]?.title, `3 messages deleted in <#${IDS.general}>`);
  } finally { rig.close(); }
});

// ── Should fix: raid mode ──

/** A join flood has started raid mode; its joiners are 1-day-old accounts. */
async function raidByJoins(settings: Record<string, unknown> = {}) {
  const rig = await rigWith(["moderation"], settings);
  decideWith(rig, {});
  const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
  for (const user of joiners) await rig.member("join", { user });
  const raid = rig.query<{ raid_id: number }>("select raid_id from moderation_raids")[0]!;
  rig.exec("delete from core_queue");
  return { rig, joiners, raidId: raid.raid_id };
}

test("S1: in raid mode an established member's strike still gets its note, DM and card", { skip, timeout: 60_000 }, async () => {
  const { rig } = await raidByJoins();
  try {
    decideWith(rig, { respect: 0.97 });
    const run = await message(rig, "you are so dumb nobody likes you", { user: CY });
    assert.deepEqual([deletedIds(run).length, notes(run).length, jobs(rig, "dm").length, cards(run).length], [1, 1, 1, 0 + 1]);
    assert.equal(cases(rig, IDS.cy)[0]!.strikes, 1);
    assert.equal(cases(rig, IDS.cy)[0]!.summed, 0, "a card of its own, not a summary line");
  } finally { rig.close(); }
});

test("S1: new accounts breaking a rule in raid mode are raiders on the raid card once (one timeout each), so Ban the N spam accounts appears and counts", { skip, timeout: 60_000 }, async () => {
  const { rig, joiners, raidId } = await raidByJoins();
  try {
    const raiders = joiners.slice(0, 3);
    const runs: Run[] = [];
    for (const user of raiders) runs.push(await message(rig, "join https://discord.gg/abcdefg", { user, channel: A }));
    assert.deepEqual(runs.map(run => timeouts(run).length), [1, 1, 1], "one timeout each, a day, at once");
    assert.deepEqual(jobs(rig, "timeout").filter(job => JSON.parse(job.data).ms === 86_400_000), [], "and none queued on top");
    // The same raider again: deleted, not timed out again.
    const again = await message(rig, "join https://discord.gg/abcdefg", { user: raiders[0]!, channel: B });
    assert.deepEqual([deletedIds(again).length, timeouts(again).length], [1, 0]);
    const edited = all(await fireTimers(rig, "raidcard"));
    const card = edits(edited).find(sent => sent.embeds?.[0]?.title === "Possible raid")!;
    assert.match(field(card, "Done so far"), /^4 messages deleted · 3 accounts timed out for 1 day · \d+ new accounts held until it ends$/);
    assert.ok(components(card).some(found => /^Ban the 3 spam accounts$/.test(String(found.label))));
    assert.equal(JSON.parse(rig.query<{ raiders: string }>("select raiders from moderation_raids where raid_id = ?", raidId)[0]!.raiders).length, 3);
  } finally { rig.close(); }
});

test("S1: the raid card's Ban needs the presser's own Ban Members, and a second Ban them queues nobody twice", { skip, timeout: 60_000 }, async () => {
  const { rig, joiners, raidId } = await raidByJoins();
  try {
    for (const user of joiners.slice(0, 3)) await message(rig, "join https://discord.gg/abcdefg", { user, channel: A });
    setStaff(rig, [IDS.roleA]);
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    const refused = await rig.click(`moderation:raid:ban:${raidId}`, { user: BO });
    assert.match(replyText(refused), /You need Discord's Ban Members permission to ban from a card\./);
    assert.deepEqual(jobs(rig, "raidban"), []);
    const asked = await rig.click(`moderation:raid:ban:${raidId}`, { user: ADA });
    assert.match(replyText(asked), /Ban 3 accounts/);
    const sure = await rig.click(`moderation:raid:banyes:${raidId}`, { user: ADA });
    assert.match(replyText(sure), /Banning 3\./);
    assert.equal(jobs(rig, "raidban").length, 3);
    const twice = await rig.click(`moderation:raid:banyes:${raidId}`, { user: ADA });
    assert.match(replyText(twice), /already being banned/);
    assert.equal(jobs(rig, "raidban").length, 3, "nobody queued twice");
    // A raider found later is asked for on its own.
    await message(rig, "join https://discord.gg/abcdefg", { user: joiners[5]!, channel: A });
    ok(await rig.click(`moderation:raid:banyes:${raidId}`, { user: ADA }));
    assert.equal(jobs(rig, "raidban").length, 4);
  } finally { rig.close(); }
});

test("S1: the raid card says when timeouts wait their turn in the queue's lane", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const senders = [BO, CY, newAccount(2, "N1"), newAccount(2, "N2"), newAccount(2, "N3")];
    for (const user of senders) await message(rig, "everyone join the best server ever at this place now", { user });
    assert.equal(jobs(rig, "timeout").length, 3);
    const edited = all(await fireTimers(rig, "raidcard"));
    const card = edits(edited).find(sent => sent.embeds?.[0]?.title === "Possible raid")!;
    assert.match(field(card, "Done so far"), /3 timeouts wait their turn \(100 actions a minute\)\./);
  } finally { rig.close(); }
});

// ── Should fix: staff setup ──

test("S2: roles picked in setup after the bot made #mod-alerts are told how to get in; roles it was made for are not", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    await message(rig, "you absolute r3tard", { user: CY });
    assert.equal(rowValue(rig, IDS.guildA, "alerts_made").roles.length, 0, "made before any staff roles");
    const setup = await rig.command("mod setup");
    const pick = await rig.click("moderation:setup:staff", { values: [MODERATOR], messageId: rig.lastMessageId(setup), user: ADA });
    const shown = JSON.stringify(calls(pick, "edit")[0]!.args);
    assert.match(shown, /can't see <#\d+> yet, and the bot can't change that\. Open the settings of <#\d+>, then Permissions, and add <@&100000000000000011> with View Channel\./);
  } finally { rig.close(); }

  const staffFirst = await TemplateRig.start(["moderation"], pool);
  try {
    await staffFirst.command("help");
    decideWith(staffFirst, {});
    setStaff(staffFirst, [MODERATOR]);
    await message(staffFirst, "you absolute r3tard", { user: CY });
    assert.deepEqual(rowValue(staffFirst, IDS.guildA, "alerts_made").roles, [MODERATOR]);
    const setup = await staffFirst.command("mod setup");
    const pick = await staffFirst.click("moderation:setup:staff", { values: [MODERATOR], messageId: staffFirst.lastMessageId(setup), user: ADA });
    assert.doesNotMatch(JSON.stringify(calls(pick, "edit")[0]!.args), /can't see/);
  } finally { staffFirst.close(); }
});

test("S2: an admin or moderator by Discord permission presses the cards' buttons without a staff role; someone with neither is told who can", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    setStaff(rig, [IDS.roleA]);
    const mod = newAccount(400, "Mo");
    rig.roles.set(mod.id, new Set([MODERATOR]));
    decideWith(rig, { respect: 0.97 });
    await message(rig, "you are so dumb nobody likes you", { user: CY });
    const strike = cases(rig, IDS.cy)[0]!;
    const refused = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: BO });
    assert.match(replyText(refused), /^Only staff can use these buttons\./);
    assert.equal(cases(rig, IDS.cy)[0]!.status, "open");
    const undone = await rig.click(`moderation:undo:${strike.case_id}`, { messageId: strike.card_id, user: mod });
    assert.match(replyText(undone), /^Undone by you/);
    assert.equal(cases(rig, IDS.cy)[0]!.status, "undone");
  } finally { rig.close(); }
});

// keeper: a test module that hears General's staff roles and lets each into #levels (as verification's #verify and
// applications' review channel follow them), noting what it let in.
const KEEPER = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "keeper", title: "Keeper", staff: true,
  migrations: ["create table if not exists keeper_log (n integer primary key, role text not null)"],
  manifest: { manageChannels: true },
  async settingsChanged(guild, changed, ctx, core) {
    if (!changed.includes("core.staffRoles")) return;
    for (const role of await core.staffRoles(guild)) {
      await ctx.discord.setPermissions("${LOG}", { role }, { allow: ["view"] });
      await ctx.sql.exec("insert into keeper_log (role) values (?)", role);
    }
  },
});`;

test("core-7 ruling 1: /mod setup's card that can't be drawn again never undoes what was done: staff roles another module's hook acted on stay saved, and a #mod-alerts made stays the channel", { skip, timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["moderation"]);
  const rig = await TemplateRig.start({ ...files, "bot.ts": botTs([...modules, "keeper"], true), "lib/keeper/index.ts": KEEPER }, pool);
  try {
    const id = rig.lastMessageId(await rig.command("mod setup"));
    rig.refusals.set("edit", "slow down: a bot can make 200 Discord actions per 10 s");
    const staff = await rig.click("moderation:setup:staff", { values: [MODERATOR], messageId: id, user: ADA });
    ok(staff);
    assert.deepEqual(calls(staff, "setPermissions").map(call => call.args.slice(0, 2)), [[LOG, { role: MODERATOR }]], "keeper's hook changed Discord");
    assert.deepEqual(JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'core'")[0]!.value).staffRoles, [MODERATOR]);
    assert.deepEqual(rig.query("select role from keeper_log"), [{ role: MODERATOR }], "and keeper's own note is kept");
    assert.equal(replyText(staff), "Your change is saved. The card shows it next time.");
    // A #mod-alerts made while the card can't be drawn: it stays the Mod alerts channel, so the next press makes none.
    const make = await rig.click("moderation:setup:make", { messageId: id, user: ADA });
    ok(make);
    assert.equal(calls(make, "createChannel").length, 1);
    const made = rowValue(rig, IDS.guildA, "alerts_made").channel as string;
    assert.equal(JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'moderation'")[0]!.value).alertChannel, made);
    assert.equal(replyText(make), `✅ Made <#${made}>. The card shows it next time.`);
    rig.refusals.delete("edit");
    const again = await rig.click("moderation:setup:make", { messageId: id, user: ADA });
    ok(again);
    assert.deepEqual([calls(again, "createChannel").length, calls(again, "edit").length], [0, 1]);
    // A press that changed nothing still fails as before when the card can't be drawn (nothing to keep).
    rig.refusals.set("edit", "slow down: a bot can make 200 Discord actions per 10 s");
    assert.equal((await rig.click("moderation:setup:go:3", { messageId: id, user: ADA })).outcome.ok, false);
  } finally { rig.close(); }
});

// ── Should fix: deletes, and the batch ──

const NO_DELETE = "Discord won't let the bot delete messages here: it lacks the Manage Messages permission";
const removedRows = (rig: TemplateRig) => rig.query<{ message_id: string; removed: number }>("select message_id, removed from moderation_messages order by at");

test("S3: a message is marked removed only when its delete went; Delete only and the held minors delete say when Discord refused, and don't mark a card deleted", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.8 });
    rig.refusals.set("deleteMessage", NO_DELETE);
    const invite = await message(rig, "come to https://discord.gg/abcdefg", { user: CY });
    ok(invite);
    assert.deepEqual(removedRows(rig).map(row => row.removed), [0], "the delete was refused: it is still there");
    rig.refusals.delete("deleteMessage");
    await message(rig, "come to https://discord.gg/hijklmn", { user: newAccount(300, "Dee") });
    assert.deepEqual(removedRows(rig).map(row => row.removed), [0, 1]);

    // An Unsure card's Delete only, refused: told why, the card stays open, nothing marked deleted.
    await message(rig, "you are such a dumb person honestly", { user: BO, channel: B });
    const unsure = cases(rig, IDS.bo).find(c => c.kind === "unsure")!;
    rig.refusals.set("deleteMessage", NO_DELETE);
    const refused = await rig.click(`moderation:del:${unsure.case_id}`, { messageId: unsure.card_id, user: ADA });
    assert.match(replyText(refused), /^Couldn't delete it\. The bot needs Manage Messages in <#\d+>\.$/);
    assert.deepEqual(edits(refused).filter(sent => /^Deleted/.test(sent.embeds?.[0]?.title ?? "")), []);
    assert.equal(cases(rig, IDS.bo).find(c => c.kind === "unsure")!.status, "open");
    rig.refusals.delete("deleteMessage");
    const deleted = await rig.click(`moderation:del:${unsure.case_id}`, { messageId: unsure.card_id, user: ADA });
    assert.equal(replyText(deleted), "Deleted.");
    assert.equal(cases(rig, IDS.bo).find(c => c.kind === "unsure")!.status, "right");
  } finally { rig.close(); }
});

test("S3: the held Protect minors delete that Discord refuses is noted on the card and left open; camel's rate makes it try again", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  const config = files["lib/moderation/config.ts"]!.replace("export const MINORS_DELETE_AT_ONCE = true;", "export const MINORS_DELETE_AT_ONCE = false;");
  const rig = await rigWith({ ...files, "lib/moderation/config.ts": config });
  try {
    decideWith(rig, { minors: 0.97 });
    await message(rig, "something about a kid that's really wrong", { user: CY });
    const held = cases(rig, IDS.cy)[0]!;
    rig.refusals.set("deleteMessage", "slow down: Discord asked the bot to wait");
    all(await fireTimers(rig, "minors"));
    assert.equal(rig.query("select * from core_timers where kind = 'minors'").length, 1, "tried again soon");
    assert.equal(cases(rig, IDS.cy)[0]!.status, "open");
    rig.refusals.set("deleteMessage", NO_DELETE);
    const refused = all(await fireTimers(rig, "minors"));
    assert.match(field(edits(refused).at(-1), "Done"), /Couldn't delete it\. The bot needs Manage Messages in <#\d+>\./);
    assert.equal(cases(rig, IDS.cy)[0]!.status, "open", "still open for staff");
    rig.refusals.delete("deleteMessage");
    assert.ok(held.card_id);
  } finally { rig.close(); }
});

test("S3: the batch keeps a refusal to its channel, acts on at most 24 hits an event and leaves the rest waiting, and never deletes a message it has no case for", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const users = Array.from({ length: 35 }, (_, i) => newAccount(400, `U${i}`));
    for (const [i, user] of users.entries()) await message(rig, `come to https://discord.gg/abc${i}x`, { user, channel: i % 2 ? A : B, at: Date.now() - 3_000 });
    assert.equal(rig.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'")[0]!.n, 35);
    rig.refusals.set(`deleteMessages:${A}`, NO_DELETE);
    const first = all(await fireTimers(rig, "ai:batch"));
    ok(first);
    const byKind = (kind: string) => cases(rig).filter(c => c.kind === kind).length;
    assert.equal(byKind("remove") + byKind("unsure"), 24, "24 hits acted on; each has its case");
    assert.equal(byKind("remove"), 12, "channel B's went");
    assert.equal(byKind("unsure"), 12, "channel A's refusal stayed with channel A: Unsure cards, not removals");
    const waiting = rig.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'")[0]!.n;
    assert.equal(waiting, 11, "the rest wait");
    const gone = removedRows(rig).filter(row => row.removed === 1).map(row => row.message_id);
    const carded = new Set(cases(rig).map(c => (rig.query<{ message_id: string }>("select message_id from moderation_cases where case_id = ?", c.case_id)[0]!).message_id));
    assert.ok(gone.every(id => carded.has(id)), "no deleted message without a case");
    rig.refusals.delete(`deleteMessages:${A}`);
    all(await fireTimers(rig, "ai:batch"));
    assert.equal(byKind("remove") + byKind("unsure"), 35, "the next batch takes the rest");
  } finally { rig.close(); }
});

// ── Should fix: the AI budget ──

test("S4: when the bot's AI budget is used, every server it is in gets the pause card and the problem, once per pause, until the AI answers", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    await rig.command("help", {}, { guild: IDS.guildB });
    rig.execIn(IDS.guildB, "insert into core_settings (guild, module, value) values (?, 'moderation', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildB, JSON.stringify({ alertChannel: ALERTS }));
    rig.execIn(IDS.guildB, "insert into moderation_server (guild_id, key, value) values (?, 'ended_gentle', ?)", IDS.guildB, JSON.stringify(Date.now()));
    rig.decide = (async () => { throw new Error("This bot has used today's AI budget ($5); it resets at midnight UTC"); }) as BotHost["decide"];
    const a = await message(rig, "this is a normal message in A");
    assert.deepEqual(cards(a).map(card => card.embeds?.[0]?.title), ["The AI check is paused"]);
    const b = await message(rig, "this is a normal message in B", { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.deepEqual(cards(b).map(card => card.embeds?.[0]), cards(a).map(card => card.embeds?.[0]), "B gets the same budget explanation as A");
    assert.deepEqual([IDS.guildA, IDS.guildB].flatMap(guild => rig.queryIn(guild, "select guild, purpose from core_problems order by guild")), [{ guild: IDS.guildA, purpose: "ai-budget" }, { guild: IDS.guildB, purpose: "ai-budget" }]);
    // A card marker from an older bot also holds the alert open.
    rig.execIn(IDS.guildB, "update moderation_server set value = ? where guild_id = ? and key = 'pause_card'", JSON.stringify("2026-10-01"), IDS.guildB);
    const again = await message(rig, "and another one in B for good measure", { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.deepEqual(calls(again, "send"), [], "once per pause");
    // Turning the check off in A clears its problem even while the bot is paused.
    setMod(rig, { ai: false });
    await message(rig, "the AI check is off in A now");
    assert.equal(rowValue(rig, IDS.guildA, "pause_card"), undefined);
    assert.deepEqual(rig.query("select purpose from core_problems where purpose = 'ai-budget'"), []);

    // The next retry answers, clearing B's problem.
    rig.execIn(null, "update kv set value = ? where key = 'moderation:ai-pause'", JSON.stringify({ ai_budget_until: Date.now() - 1, ai_paused_until: Date.now() - 1 }));
    decideWith(rig, {});
    await message(rig, "good morning to everyone in B", { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.deepEqual(rig.queryIn(IDS.guildB, "select guild from core_problems where guild = ?", IDS.guildB), []);
  } finally { rig.close(); }
});

// ── Should fix: the rules ──

test("S5: rewording a built-in rule asks with the new words but keeps the built-in rule's criteria", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, {});
    await message(rig, "anyone up for ranked tonight", { user: CY });
    const base = asked[0]!.questions.respect as { instructions: string; criteria: { false?: string } };
    assert.ok(base.criteria.false && base.criteria.false.length > 20, "the built-in rule has criteria");
    setRow(rig, IDS.guildA, "rule:respect", { reworded: true, name: "Be kind", meaning: "No being mean to each other." });
    asked.length = 0;
    await message(rig, "what a lovely day it is today", { user: BO });
    const reworded = asked[0]!.questions.respect as { instructions: string; criteria: { false?: string } };
    assert.match(reworded.instructions, /Be kind\. No being mean to each other\./);
    assert.equal(reworded.criteria.false, base.criteria.false, "the criteria stay");
  } finally { rig.close(); }
});

test("S5: Protect minors and Check on people at risk don't offer what happens (it is fixed), and a crafted choice is refused; AI rules count when on", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const panel = await rig.command("mod rules");
    const id = rig.lastMessageId(panel);
    for (const [rule, text] of [["minors", /always does the same\. It times them out for 1 day and alerts staff\./], ["selfharm", /never removes a message or punishes anyone\./]] as const) {
      const page = await rig.click("moderation:rules:pick", { messageId: id, values: [rule] });
      const shown = JSON.stringify(calls(page, "edit")[0]!.args);
      assert.match(shown, text);
      assert.doesNotMatch(shown, new RegExp(`moderation:rules:resp:${rule}`));
      const crafted = await rig.click(`moderation:rules:resp:${rule}`, { messageId: id, values: ["delete"] });
      assert.equal(rowValue(rig, IDS.guildA, `rule:${rule}`), undefined, "nothing was saved");
      assert.match(JSON.stringify(calls(crafted, "edit")[0]!.args), text);
    }
    const tested = await rig.click("moderation:rules:test", { modal: "moderation-test", fields: { text: "something about a kid" } });
    decideWith(rig, { minors: 0.97 });
    const again = await rig.click("moderation:rules:test", { modal: "moderation-test", fields: { text: "something about a kid" } });
    ok(tested);
    assert.match(replyText(again), /\*\*Staff would be alerted, and they'd be timed out for 1 day\.\*\*/);

    // Seven AI rules ship on; turning some off leaves room for more than 5 of its own (up to 24 rules in all, 18 built-in).
    for (const rule of ["hate", "sexual"]) await rig.click(`moderation:rules:onoff:${rule}`, { messageId: id });
    for (let n = 1; n <= 7; n++) await rig.click("moderation:rules:add", { messageId: id, modal: "moderation-rule", fields: { name: `Rule ${n}`, meaning: `Rule number ${n}.` } });
    assert.equal(rig.query<{ n: number }>("select count(*) as n from moderation_server where key like 'rule:custom-%'")[0]!.n, 6, "11 on: 5 built-in and 6 of its own; the 7th is past 24 rules");
    const full = await rig.click("moderation:rules:add", { messageId: id, modal: "moderation-rule", fields: { name: "Too many", meaning: "One more." } });
    assert.match(replyText(full), /^This server has 24 rules/);
    await rig.click("moderation:rules:onoff:hate", { messageId: id });
    assert.equal(rowValue(rig, IDS.guildA, "rule:hate").on, true, "12 on: allowed");
    const on = await rig.click("moderation:rules:onoff:sexual", { messageId: id });
    assert.match(JSON.stringify(calls(on, "edit")[0]!.args), /12 AI rules on/);
    assert.equal(rowValue(rig, IDS.guildA, "rule:sexual").on, false, "a 13th stays off");
  } finally { rig.close(); }
});

// ── Should fix: lockdown is gone ──

test("S6: no lockdown: its settings, manifest asks and promises are gone, and the raid card says to lock by hand", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  const source = Object.entries(files).filter(([path]) => path.startsWith("lib/moderation/") && path.endsWith(".ts")).map(([, text]) => text).join("\n");
  assert.doesNotMatch(source, /LOCKDOWN|LOCK_SETTINGS|raidLock|lockChannels|lockFor|\/mod lockdown/);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  assert.equal(checked.manifest!.manageChannels, undefined);
  const rig = await rigWith();
  try {
    // Every page of Moderation's settings.
    const pages = [];
    for (let page = 0; page < 4; page++) pages.push(JSON.stringify((await rig.click(`core:s:go:moderation:${page}`, { user: ADA })).actions));
    assert.match(pages.join(""), /Raid protection/);
    assert.doesNotMatch(pages.join(""), /Lock channels|Lockdowns last|Channels to lock/);
  } finally { rig.close(); }
});

test("S6: ROLE_PINGS is off: no mention of roles in the manifest and no Ping a role setting; flipped on, they come back and an urgent card pings the role", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["moderation"]);
  const pages = async (rig: TemplateRig) => {
    const shown = [];
    for (let page = 0; page < 4; page++) shown.push(JSON.stringify((await rig.click(`core:s:go:moderation:${page}`, { user: ADA })).actions));
    return shown.join("");
  };
  const urgent = async (rig: TemplateRig) => {
    setMod(rig, { pingRole: MODERATOR });
    decideWith(rig, { minors: 0.97 });
    return cards(await message(rig, "something about a kid that's really wrong", { user: CY }))[0]!.content ?? "";
  };
  const off = await rigWith();
  try {
    assert.doesNotMatch(await pages(off), /Ping a role/);
  } finally { off.close(); }
  const config = files["lib/moderation/config.ts"]!.replace("export const ROLE_PINGS = false;", "export const ROLE_PINGS = true;");
  assert.notEqual(config, files["lib/moderation/config.ts"]);
  const on = await rigWith({ ...files, "lib/moderation/config.ts": config });
  try {
    assert.match(await pages(on), /Ping a role/);
    assert.equal(await urgent(on), `<@${IDS.ada}> and <@&${MODERATOR}>, this needs someone now.`);
    assert.equal((await checkBotClean({ ...files, "lib/moderation/config.ts": config }, { pool })).manifest!.mentionRoles, true);
  } finally { on.close(); }
});

// ── Should fix: copy ──

test("S7: Undo says the strike is gone only when there was one", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 1; i <= 7; i++) await message(rig, `quick msg ${i} here`, { channel: A });
    const flood = cases(rig, IDS.bo)[0]!;
    assert.equal(flood.strikes, 0, "flooding is a timeout, not a strike");
    rig.exec("delete from core_queue");
    const undone = await rig.click(`moderation:undo:${flood.case_id}`, { messageId: flood.card_id, user: ADA });
    assert.match(replyText(undone), /^Undone by you <t:\d+:R>\. The message is back, their timeout is lifted\.$/);
    assert.match(jobs(rig, "dm").map(job => JSON.parse(job.data).message as string).join("\n"), /Sorry about that\. Your message in \*\*Test server\*\* was removed by mistake\. Staff put it back\./);
    assert.doesNotMatch(JSON.stringify(jobs(rig, "dm")), /strike is gone/);
  } finally { rig.close(); }

  const deleteOnly = await rigWith();
  try {
    decideWith(deleteOnly, {});
    await message(deleteOnly, "great https://discord.gg/abcdefg", { user: CY });
    const warned = cases(deleteOnly, IDS.cy)[0]!;
    assert.equal(warned.strikes, 0, "the first invite is a warning");
    deleteOnly.exec("delete from core_queue");
    const run = await deleteOnly.click(`moderation:undo:${warned.case_id}`, { messageId: warned.card_id, user: ADA });
    assert.doesNotMatch(replyText(run), /strike/);
  } finally { deleteOnly.close(); }
});

test("S7: a built-in check's card says why from what it found", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const words = await message(rig, "you absolute r3tard", { user: CY });
    assert.equal(field(cards(words)[0], "Why"), "It has the word 'retard'.");
    let last: Run | undefined;
    for (let i = 1; i <= 7; i++) last = await message(rig, `quick msg ${i} here`, { channel: A });
    assert.equal(field(cards(last!)[0], "Why"), "They sent 7 messages in 8 seconds.");
  } finally { rig.close(); }
});

// ── Should fix: smaller items ──

test("S8: a card's strike count follows Strikes last; the first version's tables and the dead log buffer are not made", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(["moderation"], { strikesLast: 7 * DAY });
  try {
    decideWith(rig, { respect: 0.8 });
    pastStrike(rig, IDS.bo, 20, 1);
    pastStrike(rig, IDS.bo, 3, 2);
    await message(rig, "you are such a dumb person honestly", { user: BO });
    const unsure = cases(rig, IDS.bo).find(c => c.kind === "unsure")!;
    const card = JSON.parse(rig.query<{ notes: string }>("select notes from moderation_cases where case_id = ?", unsure.case_id)[0]!.notes).embed;
    assert.match(card.fields.find((one: { name: string }) => one.name === "Strikes").value, /^1 now/, "the one from 20 days ago is gone after 7 days");
    const tables = rig.query<{ name: string }>("select name from sqlite_master where type = 'table' and name like 'moderation_%'").map(row => row.name);
    assert.deepEqual(tables.filter(name => /warnings|recent|logbuf/.test(name)), []);
  } finally { rig.close(); }
});

test("S8: Undo on a scam card puts back the messages the sweep took too, in their channels", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    await message(rig, "buy now my friends", { channel: A });
    await message(rig, "buy now again", { channel: B });
    const scam = await message(rig, "free nitro https://dlscord-gift.com/claim", { channel: C });
    assert.equal(deletedIds(scam).length, 3, "the scam and the two others");
    const c = cases(rig, IDS.bo)[0]!;
    rig.exec("delete from core_queue");
    const undone = await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    ok(undone);
    const back = calls(undone, "send").filter(call => typeof call.args[1] !== "string" && (call.args[1] as Sent).embeds?.[0]?.footer?.text?.startsWith("Put back by staff"));
    assert.deepEqual(back.map(call => [call.args[0], (call.args[1] as Sent).embeds?.[0]?.description?.replace(/\n.*$/, "")]).sort(), [[A, "buy now my friends"], [B, "buy now again"], [C, "free nitro https://dlscord-gift.com/claim"]].sort());
  } finally { rig.close(); }
});

const RAID_LINE = "free robux for the first 100 members https://robux-free.example/join";
const raidRows = (rig: TemplateRig) => rig.query<{ state: string; raiders: string }>("select state, raiders from moderation_raids");

test("B2: five established members greeting someone with the same mention start no raid, and nothing is deleted or timed out", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const people = Array.from({ length: 6 }, (_, i) => newAccount(400 + i * 30, `Old${i}`));
    const runs: Run[] = [];
    for (const person of people) runs.push(await message(rig, `<@${ADA.id}> happy birthday!`, { user: person, channel: A }));
    assert.deepEqual(runs.map(run => [deletedIds(run).length, timeouts(run), cards(run).length]), runs.map(() => [0, [], 0]));
    assert.deepEqual([raidRows(rig), rig.query("select value from core_settings where module = 'core.raid'")], [[], []]);
    assert.deepEqual(jobs(rig, "timeout"), []);
  } finally { rig.close(); }
});

test("B2: in a real raid only the new accounts are punished; established members and staff who repeat the text keep their messages, and the message the raid took is a STOP", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "leveling"]);
  try {
    decideWith(rig, {});
    setStaff(rig, [IDS.roleA]);
    const mod = newAccount(400, "Mo");
    rig.roles.set(mod.id, new Set([MODERATOR]));
    const staff = newAccount(400, "Sam");
    rig.roles.set(staff.id, new Set([IDS.roleA]));
    const old = newAccount(400, "Old");
    const raiders = [1, 2, 3].map(i => newAccount(2, `Raider${i}`));
    for (const person of [mod, staff, old]) assert.deepEqual(deletedIds(await message(rig, RAID_LINE, { user: person, channel: A })), [], "nothing is a raid yet");
    for (const person of raiders) await message(rig, RAID_LINE, { user: person, channel: B });
    assert.deepEqual(raidRows(rig).map(row => [row.state, new Set(JSON.parse(row.raiders)).size]), [["on", 3]]);
    assert.deepEqual(new Set(jobs(rig, "timeout").map(job => JSON.parse(job.data).user)), new Set(raiders.map(person => person.id)));
    assert.deepEqual(rig.query("select xp from leveling_members where user_id = ?", raiders[2]!.id), [], "STOP: the raid took the message, so leveling didn't count it");
    assert.equal(rig.query("select count(*) as n from moderation_messages where removed = 1")[0]!.n, 3);
    // An established member repeating it later, in the raid, is still left alone.
    const later = await message(rig, RAID_LINE, { user: newAccount(500, "Older"), channel: A });
    assert.deepEqual(deletedIds(later), []);
    assert.equal(rig.query("select count(*) as n from moderation_messages where removed = 1 and user_id in (?, ?, ?)", mod.id, staff.id, old.id)[0]!.n, 0);
  } finally { rig.close(); }
});
