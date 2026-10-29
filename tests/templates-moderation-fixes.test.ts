// The moderation template after the critic's first round (docs/templates/work/findings.md, "moderation + logs: round 1"):
// one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is blocker 1, S3 the
// third should-fix group, N the nice-to-haves). The rig is the acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BotHost, DecisionItem } from "../src/types.ts";
import { components, IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, alarms, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, edits, field, fireTimers, HOUR, jobs, message, MODERATOR, newAccount,
  notes, ok, pool, replyText, rigWith, rowValue, send, setMod, setRow, setStaff, skip, snowflake, type Sent,
} from "./templates-moderation-rig.ts";

const timeouts = (run: Run) => calls(run, "timeout").map(call => call.args.slice(1, 3));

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
