// Camel's app's limit on kicks and bans (#819, docs/operations/camel-app-rules.md) in moderation's words. Past it the
// host throws camel_app_kick_ban ("Not done: bots on Camel's app can kick or ban …"); core's kickBanLimit turns that
// into one plain sentence with camel's own numbers, and every path that kicks or bans says it: the page's Kick and
// Ban, a card's Kick and Ban forms, /mod kick and ban, a strike's step, and the raid's Ban the spam accounts (its card
// and the page's raid block). Unbans have no limit. The rig refuses as the host does, with the host's own message.
// Verification's kicks are in tests/templates-verification.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAMEL_APP_RULES, camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { kickBanLimit } from "../templates/lib/core/guard.ts";
import { IDS, type Run, type TemplateRig } from "./template-harness.ts";
import {
  A, ALERTS, all, BO, calls, cases, CY, decideWith, edits, field, fireTimers, message, newAccount, ok, replyText, rigWith, rowValue, send, skip, snowflake,
  type Person,
} from "./templates-moderation-rig.ts";

const options = { skip, timeout: 180_000 };
const GUILD = IDS.guildA;
/** What the host throws past the limit, and what staff read. */
const REFUSED = camelRuleMessage.camel_app_kick_ban;
const WORDS = `This bot has used its kicks and bans for now. Bots on Camel's app can do ${CAMEL_APP_RULES.kickBanPerHour} an hour and ${CAMEL_APP_RULES.kickBanPerDay} a day. Try again later.`;
const RUDE = "you're so dumb nobody wants you here";

const method = (rig: TemplateRig, name: string, args: Record<string, unknown>) => rig.pageAs("owner", "method", `moderation_${name}`, args);
async function read<T = Record<string, any>>(rig: TemplateRig, name: string): Promise<T> {
  const run = await rig.pageAs("owner", "data", `moderation_${name}`, {});
  ok(run);
  return run.outcome.result as T;
}
const answerText = (run: Run) => (run.outcome.result as { done?: string } | null | undefined)?.done ?? "";
function refused(run: Run, words: string) {
  assert.equal(run.outcome.ok, false, "it went through");
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.equal(run.outcome.error, words);
}
/** The bot's kicks and bans in its last 10 minutes, as act.ts counts them against camel's breaker. */
const removals = (rig: TemplateRig) => Object.values((rowValue(rig, "", "removals") ?? {}) as Record<string, number>).reduce((sum, n) => sum + n, 0);
const cardOf = (rig: TemplateRig, id: number) => rig.query<{ card_id: string }>("select card_id from moderation_cases where guild_id = ? and case_id = ?", GUILD, id)[0]!.card_id;
const press = (rig: TemplateRig, customId: string, messageId: string, more: NonNullable<Parameters<TemplateRig["click"]>[1]> = {}) => rig.click(customId, { messageId, channel: ALERTS, ...more });
/** An AI removal with its card: its case. */
async function aiRemoval(rig: TemplateRig, user: Person): Promise<number> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
  ok(await message(rig, RUDE, { user, id: snowflake() }));
  decideWith(rig, {});
  return cases(rig, user.id).at(-1)!.case_id;
}

test("kickBanLimit: camel's refusal of a kick or ban past Camel's app's limit, in plain words with camel's numbers; anything else is null", () => {
  assert.equal(kickBanLimit(new Error(REFUSED)), WORDS);
  // The sentence start, exactly: another rule's refusal, Discord's words, or the start further in, is none of it.
  for (const other of [camelRuleMessage.camel_app_dm_count, camelRuleMessage.camel_app_dm_not_used, "Missing Permissions (50013)", `Discord refused to ban Bo. ${REFUSED}`, REFUSED.toLowerCase()]) {
    assert.equal(kickBanLimit(new Error(other)), null, other);
  }
  // camel's numbers, whatever they are: never the module's own.
  const other = REFUSED.replace(`${CAMEL_APP_RULES.kickBanPerHour} people an hour and ${CAMEL_APP_RULES.kickBanPerDay} a day`, "7 people an hour and 31 a day");
  assert.notEqual(other, REFUSED);
  assert.equal(kickBanLimit(new Error(other)), "This bot has used its kicks and bans for now. Bots on Camel's app can do 7 an hour and 31 a day. Try again later.");
  // Numbers it can't read: the words without them, never made up.
  assert.equal(kickBanLimit(new Error("Not done: bots on Camel's app can kick or ban a few people now and then.")), "This bot has used its kicks and bans for now. Try again later.");
});

test("Kick and Ban on the page past the limit say core's words, not \"Discord said no\", keep no case, and aren't counted against the breaker", options, async () => {
  const rig = await rigWith();
  try {
    const quinn = newAccount(300, "Quinn");
    rig.refusals.set("ban", REFUSED);
    rig.refusals.set("kick", REFUSED);
    refused(await method(rig, "act", { member: quinn.id, what: "ban", reason: "spam" }), WORDS);
    refused(await method(rig, "act", { member: quinn.id, what: "kick", reason: "spam" }), WORDS);
    assert.deepEqual(cases(rig, quinn.id), [], "History lists nothing that didn't happen");
    assert.equal(removals(rig), 0, "camel never asked Discord");
  } finally { rig.close(); }
});

test("A card's Kick and Ban forms and /mod kick and ban past the limit answer core's words", options, async () => {
  const rig = await rigWith();
  try {
    const c = await aiRemoval(rig, BO);
    rig.refusals.set("ban", REFUSED);
    rig.refusals.set("kick", REFUSED);
    const banned = await press(rig, `moderation:ban:${IDS.bo}:${c}`, cardOf(rig, c), { modal: "moderation-ban", fields: { reason: "spam bot", delete: "86400", length: "0" } });
    assert.equal(replyText(banned), WORDS);
    const kicked = await press(rig, `moderation:kick:${IDS.bo}:${c}`, cardOf(rig, c), { modal: "moderation-kick", fields: { reason: "bye" } });
    assert.equal(replyText(kicked), WORDS);
    assert.equal(replyText(await rig.command("mod ban", { member: IDS.cy, reason: "spam" })), WORDS);
    assert.equal(replyText(await rig.command("mod kick", { member: IDS.cy, reason: "spam" })), WORDS);
    assert.deepEqual(cases(rig).filter(one => one.kind === "ban" || one.kind === "kick"), []);
  } finally { rig.close(); }
});

test("A strike's step ban past the limit: its card says they weren't banned, then core's words, and the ban's case goes; Remove it says the step at once, as it queues it", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    const c = await aiRemoval(rig, CY);
    rig.refusals.set("ban", REFUSED);
    const drained = all(await fireTimers(rig, "queue"));
    assert.equal(calls(drained, "ban").length, 1, "asked once");
    assert.ok(edits(drained).some(sent => field(sent, "Done").endsWith(`They weren't banned. ${WORDS}`)), JSON.stringify(edits(drained).map(sent => field(sent, "Done"))));
    assert.deepEqual(cases(rig, IDS.cy).map(one => one.case_id), [c], "no ban case");
    assert.deepEqual(rig.query("select id from core_queue where module = 'moderation' and kind = 'remove'"), [], "not tried again");

    // Remove it on an Unsure card: the step is queued, so its answer can only say what it set off.
    const rae = newAccount(200, "Rae");
    decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
    ok(await message(rig, "honestly you're a clown", { user: rae, channel: A }));
    decideWith(rig, {});
    const unsure = cases(rig, rae.id).at(-1)!;
    assert.equal(unsure.kind, "unsure");
    const removed = await method(rig, "answer", { case: unsure.case_id, answer: "remove", strike: true });
    ok(removed);
    assert.match(answerText(removed), /At 1 strike, banned\./);
    all(await fireTimers(rig, "queue"));
    assert.deepEqual(cases(rig, rae.id).filter(one => one.kind === "ban"), [], "the ban didn't happen, so no case says it did");
  } finally { rig.close(); }
});

test("Undo and Accept still unban past the limit: unbans have none", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const nia = newAccount(300, "Nia");
    for (const member of [IDS.bo, IDS.cy, nia.id]) ok(await rig.command("mod ban", { member, reason: "spam" }));
    const [bo, cy, ban] = [cases(rig, IDS.bo).at(-1)!, cases(rig, IDS.cy).at(-1)!, cases(rig, nia.id).at(-1)!];
    assert.deepEqual([bo.kind, cy.kind, ban.kind], ["ban", "ban", "ban"]);
    // Nia appeals her ban from the bot's DM.
    ok(await send(rig, {
      kind: "interaction", guild: null, channel: "200000000000000077", user: nia, customId: `moderation:appeal:${GUILD}:${ban.case_id}`, interaction: { id: snowflake(), token: "rig" },
      modal: "moderation-appeal", fields: { what: "I didn't mean it", why: "It won't happen again" },
    }));
    ok((await rig.alarm("moderation:appeals"))!);
    // Now every kick and ban is past the limit.
    rig.refusals.set("ban", REFUSED);
    rig.refusals.set("kick", REFUSED);
    const undone = await method(rig, "undo", { case: bo.case_id });
    ok(undone);
    assert.deepEqual(calls(undone, "unban").map(call => call.args[1]), [IDS.bo]);
    const pressed = await press(rig, `moderation:undo:${cy.case_id}`, cardOf(rig, cy.case_id));
    assert.deepEqual(calls(pressed, "unban").map(call => call.args[1]), [IDS.cy]);
    assert.match(replyText(pressed), /They're unbanned\./);
    const accepted = await method(rig, "appeal", { case: ban.case_id, answer: "accept" });
    ok(accepted);
    assert.deepEqual(calls(accepted, "unban").map(call => call.args[1]), [nia.id]);
  } finally { rig.close(); }
});

test("Ban the spam accounts past the limit: the raid card and the page's raid block say how many went and how many are left, in core's words, and those left can be banned again", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
    for (const user of joiners) ok(await rig.member("join", { user }));
    const raiders = joiners.slice(0, 3);
    for (const user of raiders) ok(await message(rig, "join https://discord.gg/abcdefg", { user, channel: A }));
    rig.exec("delete from core_queue");
    const [{ raid_id: raid }] = rig.query<{ raid_id: number }>("select raid_id from moderation_raids where guild_id = ? and state = 'on'", GUILD) as [{ raid_id: number }];
    ok(await method(rig, "raid", { raid: String(raid), what: "ban" }));
    // The first goes; then camel stops the rest.
    for (const user of raiders.slice(1)) rig.refusals.set(`ban:${user.id}`, REFUSED);
    const drained = all(await fireTimers(rig, "queue"));
    assert.equal(calls(drained, "ban").length, 3);
    assert.equal(removals(rig), 1, "only the ban that went counts");
    const card = edits(all(await fireTimers(rig, "raidcard"))).filter(sent => sent.embeds?.[0]?.title === "Possible raid").at(-1)!;
    const stopped = `Banned 1 · 2 accounts left to ban. ${WORDS}`;
    assert.ok(field(card, "Done so far").endsWith(stopped), field(card, "Done so far"));
    assert.ok(JSON.stringify(card.components).includes("Ban the 2 spam accounts"), "Ban is offered for those left");
    const block = (await read<{ raid: { done_line: string; accounts: number; can_ban: boolean } }>(rig, "overview")).raid;
    assert.ok(block.done_line.endsWith(stopped), block.done_line);
    assert.deepEqual([block.accounts, block.can_ban], [2, true]);

    // Later, with room again: those left go, and the words go with the limit.
    rig.refusals.clear();
    ok(await method(rig, "raid", { raid: String(raid), what: "ban" }));
    all(await fireTimers(rig, "queue"));
    const after = (await read<{ raid: { done_line: string; accounts: number } }>(rig, "overview")).raid;
    assert.ok(after.done_line.endsWith("Banned 3 of 3"), after.done_line);
    assert.equal(after.accounts, 0);
  } finally { rig.close(); }
});

test("Ban the spam accounts: once the limit stopped one, a later ban that goes keeps the card and the page saying how many are left, without the limit's words", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
    for (const user of joiners) ok(await rig.member("join", { user }));
    const raiders = joiners.slice(0, 3);
    for (const user of raiders) ok(await message(rig, "join https://discord.gg/abcdefg", { user, channel: A }));
    rig.exec("delete from core_queue");
    const [{ raid_id: raid }] = rig.query<{ raid_id: number }>("select raid_id from moderation_raids where guild_id = ? and state = 'on'", GUILD) as [{ raid_id: number }];
    ok(await method(rig, "raid", { raid: String(raid), what: "ban" }));
    // camel stops the first; then the hour has room again, and the other two go.
    rig.refusals.set(`ban:${raiders[0]!.id}`, REFUSED);
    assert.equal(calls(all(await fireTimers(rig, "queue")), "ban").length, 3);
    const card = edits(all(await fireTimers(rig, "raidcard"))).filter(sent => sent.embeds?.[0]?.title === "Possible raid").at(-1)!;
    const left = "Banned 2 · 1 account left to ban";
    assert.ok(field(card, "Done so far").endsWith(left), field(card, "Done so far"));
    assert.ok(!field(card, "Done so far").includes(WORDS), "the limit has room again");
    assert.ok(JSON.stringify(card.components).includes("Ban the 1 spam account"), "Ban is offered for the one left");
    const block = (await read<{ raid: { done_line: string; accounts: number } }>(rig, "overview")).raid;
    assert.ok(block.done_line.endsWith(left), block.done_line);
    assert.equal(block.accounts, 1);

    // The one left, banned: then the card counts the bans asked for again.
    rig.refusals.clear();
    ok(await method(rig, "raid", { raid: String(raid), what: "ban" }));
    all(await fireTimers(rig, "queue"));
    const after = (await read<{ raid: { done_line: string; accounts: number } }>(rig, "overview")).raid;
    assert.ok(after.done_line.endsWith("Banned 3 of 3"), after.done_line);
    assert.equal(after.accounts, 0);
  } finally { rig.close(); }
});
