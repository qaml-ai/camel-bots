// The moderation template's staff actions as plain functions (templates/lib/moderation/staff.ts): each is called with
// the server, the person acting and ids, from an event that is nobody's press (a tool call in someone else's name,
// added to the module for these tests only). Every check is the function's own, a refusal comes back in the words a
// card gives, and a card is drawn again from where its case says it is. The Discord handlers that call the same
// functions are the acceptance tests'. The rig is theirs too (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { components, IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, ALERTS, B, BO, C, calls, cards, cases, CY, DAY, decideWith, deletedIds, edits, field, fireTimers, HOUR, jobs, message, MODERATOR, newAccount, ok,
  pastStrike, replyText, rigWith as baseRigWith, rowValue, send, setRow, setStaff, skip, snowflake, TIMED_OUT, type Person, type Sent,
} from "./templates-moderation-rig.ts";

// These scenarios include intentional cross-server staff calls supported by legacy bots.
async function rigWith(ids: string[] | Record<string, string> = ["moderation"], settings: Record<string, unknown> = {}, options: { gentle?: boolean } = {}) {
  const files = Array.isArray(ids) ? (await assembleTemplate(ids)).files : { ...ids };
  return baseRigWith({ ...files, "bot.ts": files["bot.ts"]!.replace(', { storage: "server" }', '') }, settings, options);
}

// ── The tool: the plain functions, reachable from an event with no press ──

const ANCHOR = "  sweep: (run, ctx, core) => sweep(run, ctx, core),";
const IMPORTS = `import { answerFlag, removeFlagged, undoCase, actOnMember } from "./buttons.ts";
import { removeStrike, addNote } from "./commands.ts";
import { endRaid, banRaiders } from "./raid.ts";
`;
const TOOL = `
  tools: { moderation_plain: { description: "Calls one of the plain staff functions (tests only).", input: { type: "object", properties: { fn: { type: "string" } } }, run: async (args, ctx, call, core) => {
    const by = { id: String(args.byId), name: String(args.byName) };
    const guild = String(args.inGuild);
    switch (args.fn) {
      case "answerFlag": return answerFlag(ctx, core, guild, by, Number(args.case), String(args.answer));
      case "removeFlagged": return removeFlagged(ctx, core, guild, by, Number(args.case), args.only === true);
      case "undoCase": return undoCase(ctx, core, guild, by, Number(args.case), args.alone === true);
      case "actOnMember": return actOnMember(ctx, core, guild, by, String(args.member), args.what, Number(args.flag ?? 0));
      case "removeStrike": return removeStrike(ctx, core, guild, by, String(args.member), Number(args.case));
      case "addNote": return addNote(ctx, core, guild, by, String(args.member), String(args.note ?? ""));
      case "answerAppeal": return answerAppeal(ctx, core, guild, by, Number(args.case), args.accept === true, String(args.words ?? ""));
      case "stopAppeals": return stopAppeals(ctx, core, guild, by, String(args.member));
      case "endRaid": return endRaid(ctx, core, guild, by, Number(args.raid), args.not === true);
      case "banRaiders": return banRaiders(ctx, core, guild, by, Number(args.raid));
    }
    throw new Error("no such function: " + args.fn);
  } } },`;

/** The moderation bot's files with the tool added to the module (and any other modules' files). */
async function filesWithTool(more: Record<string, string> = {}): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["moderation"]);
  const index = files["lib/moderation/index.ts"]!;
  assert.equal(index.split(ANCHOR).length, 2, "the module's sweep line, once");
  return { ...files, "lib/moderation/index.ts": IMPORTS + index.replace(ANCHOR, ANCHOR + TOOL), ...more };
}

type Answer = { ok: boolean; why?: string; text: string; case?: number; left?: number; allow?: string; banning?: number };

/**
 * One plain function, called from an event that is nobody's press: a tool call in Cy's name (Cy is no staff), in
 * `eventGuild`. Who acts (`by`) and where (`guild`) are the function's own arguments.
 */
async function plain(rig: TemplateRig, fn: string, args: Record<string, unknown> = {}, by: Person = ADA, guild: string = IDS.guildA, eventGuild: string = guild): Promise<{ run: Run; answer: Answer }> {
  const run = await rig.tool("moderation_plain", { fn, byId: by.id, byName: by.name, inGuild: guild, ...args }, { guild: eventGuild, user: CY });
  ok(run);
  return { run, answer: run.outcome.result as Answer };
}

const NOT_STAFF = "Only staff can use these buttons. The owner can add your role with /setup.";
const HANDLED_BY_ADA = "Already handled by <@300000000000000001>.";
const BY_ADA = /^By <@300000000000000001> <t:\d+:R>\.$/;
const BUSY = "Discord rate limited this request (try it again later)";
const BOT_BELOW = "Discord won't let the bot ban that member: its app's highest role must be above the member's";
const NO_DELETE = "Discord won't let the bot delete messages here: it lacks the Manage Messages permission";
const GREY = 0x99aab5;

const statusOf = (rig: TemplateRig, id: number) => cases(rig).find(c => c.case_id === id)!.status;
/** The message a case is about. */
const messageOf = (rig: TemplateRig, id: number) => rig.query<{ message_id: string }>("select message_id from moderation_cases where guild_id = ? and case_id = ?", IDS.guildA, id)[0]!.message_id;
const nameOn = (rig: TemplateRig, id: number) => rig.query<{ user_name: string }>("select user_name from moderation_cases where guild_id = ? and case_id = ?", IDS.guildA, id)[0]!.user_name;
const labels = (card: Sent | undefined) => components(card).map(found => found.label);
const logged = (run: Run, words: string) => run.logs.some(line => line.includes(words));
/** Where a run's edits went: [channel, message id] each. */
const editedAt = (run: Run) => calls(run, "edit").map(call => call.args.slice(0, 2));
/** The appeal card kept on a case (in its notes), "" when it has none. */
const appealCard = (rig: TemplateRig, id: number) =>
  (JSON.parse(rig.query<{ notes: string }>("select notes from moderation_cases where guild_id = ? and case_id = ?", IDS.guildA, id)[0]!.notes || "{}") as { appealCard?: string }).appealCard ?? "";
/** A case in the other server, with a removal's card kind and no card. */
const caseInB = (rig: TemplateRig, id: number, user: string = IDS.bo) =>
  rig.exec("insert into moderation_cases (guild_id, case_id, user_id, user_name, kind, rule_id, strikes, status, notes, at) values (?, ?, ?, 'Bo', 'remove', 'respect', 1, 'open', ?, ?)",
    IDS.guildB, id, user, JSON.stringify({ kind: "removal", embed: { title: "Removed · Be respectful" } }), Date.now());
const statusInB = (rig: TemplateRig, id: number) => rig.query<{ status: string }>("select status from moderation_cases where guild_id = ? and case_id = ?", IDS.guildB, id)[0]!.status;

/** An AI removal: the first pass and the second look both sure. */
async function aiRemoval(rig: TemplateRig, text = "you're so dumb nobody wants you here", user: Person = BO, channel: string = IDS.general): Promise<{ run: Run; caseId: number; messageId: string }> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
  const messageId = snowflake();
  const run = await message(rig, text, { user, channel, id: messageId });
  return { run, caseId: cases(rig, user.id).at(-1)!.case_id, messageId };
}

/** An Unsure flag (the second look below the line), on Cy unless told: its case. */
async function unsureFlag(rig: TemplateRig, user: Person = CY, text = "honestly you're a clown") {
  decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
  const run = await message(rig, text, { user, channel: B });
  assert.equal(cards(run)[0]?.embeds?.[0]?.title, "Unsure · Be respectful");
  return cases(rig, user.id).at(-1)!;
}

/** Staff by a role the owner added in General settings: staff here, with no Discord permission of their own. */
const helperIn = (rig: TemplateRig) => {
  setStaff(rig, [IDS.roleA]);
  const helper = newAccount(400, "Helper");
  rig.roles.set(helper.id, new Set([IDS.roleA]));
  return helper;
};

const inDm = (rig: TemplateRig, customId: string, options: { user?: Person; messageId?: string; modal?: string; fields?: Record<string, string> } = {}) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user: options.user ?? BO, customId, interaction: { id: snowflake(), token: "rig" },
  ...(options.messageId ? { message: { id: options.messageId } } : {}), ...(options.modal ? { modal: options.modal } : {}), ...(options.fields ? { fields: options.fields } : {}),
});

const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", on: {
  "tickets:open": (data, ctx, core) => { core.log("opened " + JSON.stringify(data)); return data.user.name === "Cy" ? { refused: "No." } : { opened: { number: 12, channel: "200000000000000099" } }; },
  "tickets:close": (data, ctx, core) => { core.log("closed " + JSON.stringify(data)); },
} });`;

/** A join flood has started raid mode; its joiners are 1-day-old accounts, and three of them posted an invite (the raiders). */
async function raidByJoins(files: Record<string, string>) {
  const rig = await rigWith(files);
  decideWith(rig, {});
  const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
  for (const user of joiners) await rig.member("join", { user });
  const raid = rig.query<{ raid_id: number }>("select raid_id from moderation_raids")[0]!;
  for (const user of joiners.slice(0, 3)) await message(rig, "join https://discord.gg/abcdefg", { user, channel: A });
  rig.exec("delete from core_queue");
  return { rig, joiners, raidId: raid.raid_id };
}
const raidRow = (rig: TemplateRig) => rig.query<{ state: string; card_id: string; card_channel: string }>("select state, card_id, card_channel from moderation_raids where guild_id = ?", IDS.guildA)[0]!;

// ── Flags ──

test("answerFlag: only staff, only this server's cases, only what the case's card offers; Right call, It's fine and I'm on it mark the case, tune the rule and draw the card handled with no press; once only; a card that is gone stops nothing", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    const removal = await aiRemoval(rig);
    const unsure = await unsureFlag(rig);
    assert.equal(unsure.kind, "unsure");
    const sam = newAccount(200, "Sam");
    decideWith(rig, { selfharm: 0.95 });
    const risk = await message(rig, "i don't want to be here anymore, i want to hurt myself", { user: sam, channel: C });
    assert.equal(cards(risk)[0]?.embeds?.[0]?.title, "Check on Sam");
    const safety = cases(rig, sam.id).at(-1)!;
    const hal = newAccount(200, "Hal");
    const second = await aiRemoval(rig, "you are such a dumb idiot honestly", hal, A);
    caseInB(rig, 700);
    const mo = newAccount(400, "Mo");
    rig.roles.set(mo.id, new Set([MODERATOR]));
    const cardId = cases(rig, IDS.bo)[0]!.card_id;
    assert.ok(cardId && unsure.card_id && safety.card_id, "each has a card");

    // Who may, and where.
    assert.deepEqual((await plain(rig, "answerFlag", { case: removal.caseId, answer: "right" }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.equal(statusOf(rig, removal.caseId), "open");
    assert.deepEqual((await plain(rig, "answerFlag", { case: removal.caseId, answer: "right" }, ADA, IDS.guildB)).answer, { ok: false, why: "gone", text: "That case is gone." }, "this server's case, asked for in another");
    assert.deepEqual((await plain(rig, "answerFlag", { case: 700, answer: "right" })).answer, { ok: false, why: "gone", text: "That case is gone." }, "another server's case, asked for in this one");
    assert.equal(statusInB(rig, 700), "open");
    assert.equal(statusOf(rig, removal.caseId), "open");
    assert.deepEqual((await plain(rig, "answerFlag", { case: 9999, answer: "right" })).answer, { ok: false, why: "gone", text: "That case is gone." });

    // A removal: Right call (It's fine is an Unsure card's).
    assert.deepEqual((await plain(rig, "answerFlag", { case: removal.caseId, answer: "fine" })).answer, { ok: false, why: "nothing", text: "" });
    assert.deepEqual((await plain(rig, "answerFlag", { case: removal.caseId, answer: "nonsense" })).answer, { ok: false, why: "nothing", text: "" });
    assert.equal(statusOf(rig, removal.caseId), "open");
    const right = await plain(rig, "answerFlag", { case: removal.caseId, answer: "right" });
    assert.deepEqual(right.answer, { ok: true, text: "Thanks. The bot will keep doing this." });
    assert.equal(statusOf(rig, removal.caseId), "right");
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.01);
    assert.deepEqual(editedAt(right.run), [[ALERTS, cardId]], "the card, where its case says it is");
    const drawn = edits(right.run)[0]!;
    assert.match(drawn.embeds?.[0]?.title ?? "", /^Right call · /);
    assert.equal(drawn.embeds?.[0]?.color, GREY);
    assert.match(field(drawn, "Handled"), BY_ADA);
    assert.deepEqual(labels(drawn), ["History", "Kick", "Ban"]);
    const again = await plain(rig, "answerFlag", { case: removal.caseId, answer: "right" });
    assert.deepEqual(again.answer, { ok: false, why: "handled", text: HANDLED_BY_ADA });
    assert.deepEqual(calls(again.run, "edit"), []);

    // An Unsure flag: It's fine, by a moderator.
    assert.deepEqual((await plain(rig, "answerFlag", { case: unsure.case_id, answer: "right" })).answer, { ok: false, why: "nothing", text: "" });
    const fine = await plain(rig, "answerFlag", { case: unsure.case_id, answer: "fine" }, mo);
    assert.deepEqual(fine.answer, { ok: true, text: "Left as it is." });
    assert.equal(statusOf(rig, unsure.case_id), "dismissed");
    assert.deepEqual(editedAt(fine.run), [[ALERTS, unsure.card_id]]);
    const dismissed = edits(fine.run)[0]!;
    assert.equal(dismissed.embeds?.[0]?.title, "Dismissed · Unsure · Be respectful");
    assert.deepEqual(labels(dismissed), ["History"]);
    assert.match(field(dismissed, "Handled"), new RegExp(`^By <@${mo.id}> <t:\\d+:R>\\.$`), "the person given, not the event's");
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, 0, "a little less strict again");

    // Someone at risk: I'm on it, and the rule is never tuned.
    const before = rowValue(rig, IDS.guildA, "rule:selfharm");
    const onIt = await plain(rig, "answerFlag", { case: safety.case_id, answer: "onit" });
    assert.deepEqual(onIt.answer, { ok: true, text: "Thanks for checking on them." });
    assert.equal(statusOf(rig, safety.case_id), "onit");
    assert.equal(edits(onIt.run)[0]?.embeds?.[0]?.title, "On it · Check on Sam");
    assert.deepEqual(rowValue(rig, IDS.guildA, "rule:selfharm"), before);
    assert.deepEqual((await plain(rig, "answerFlag", { case: safety.case_id, answer: "joke" })).answer, { ok: false, why: "handled", text: HANDLED_BY_ADA });

    // The other server's case is answered there (it has no card to draw).
    const there = await plain(rig, "answerFlag", { case: 700, answer: "right" }, ADA, IDS.guildB);
    assert.deepEqual(there.answer, { ok: true, text: "Thanks. The bot will keep doing this." });
    assert.equal(statusInB(rig, 700), "right");
    assert.deepEqual(calls(there.run, "edit"), []);

    // The card was deleted in Discord: the answer still counts.
    const halCard = cases(rig, hal.id).at(-1)!.card_id;
    assert.ok(halCard);
    rig.refusals.set(`edit:${halCard}`, "Unknown Message");
    const gone = await plain(rig, "answerFlag", { case: second.caseId, answer: "right" });
    rig.refusals.delete(`edit:${halCard}`);
    assert.deepEqual(gone.answer, { ok: true, text: "Thanks. The bot will keep doing this." });
    assert.equal(statusOf(rig, second.caseId), "right");
    assert.ok(logged(gone.run, "couldn't edit card"), "said in the bot's log");
  } finally { rig.close(); }
});

// ── Removing what was flagged ──

test("removeFlagged: only staff, only this server's cases, only what the case's card offers (an Unsure card both, a held Protect minors card the delete alone); Remove it deletes and gives the rule's response, Delete only deletes and nothing else, each with no press: the rule learns and the card is drawn handled; once only; a delete Discord refuses leaves the case open", { skip, timeout: 120_000 }, async () => {
  const files = await filesWithTool();
  const leftUp = "export const MINORS_DELETE_AT_ONCE = false;";
  const config = files["lib/moderation/config.ts"]!.replace("export const MINORS_DELETE_AT_ONCE = true;", leftUp);
  assert.ok(config.includes(leftUp));
  const rig = await rigWith({ ...files, "lib/moderation/config.ts": config });
  try {
    const removal = await aiRemoval(rig);
    decideWith(rig, { minors: 0.97 });
    const reported = await message(rig, "something about a kid that's really wrong", { user: CY });
    assert.ok(labels(cards(reported)[0]).includes("Delete it"), "a held Protect minors card");
    const held = cases(rig, IDS.cy).at(-1)!;
    const dee = newAccount(200, "Dee"), eve = newAccount(200, "Eve"), fay = newAccount(200, "Fay");
    const first = await unsureFlag(rig, dee);
    const second = await unsureFlag(rig, eve, "honestly you are kind of an idiot sometimes");
    const third = await unsureFlag(rig, fay, "you are such a dumb person honestly");
    assert.ok(held.card_id && first.card_id && second.card_id && third.card_id, "each has a card");
    caseInB(rig, 700);
    const mo = newAccount(400, "Mo");
    rig.roles.set(mo.id, new Set([MODERATOR]));
    decideWith(rig, {});
    const remove = (id: number, only = false, by: Person = ADA, guild: string = IDS.guildA) => plain(rig, "removeFlagged", { case: id, only }, by, guild);
    const of = (user: Person) => cases(rig, user.id).map(c => [c.kind, c.status, c.strikes]);
    const drawnOn = (run: Run, cardId: string) => calls(run, "edit").filter(call => call.args[1] === cardId);
    const nothing = { ok: false, why: "nothing", text: "" };
    const gone = { ok: false, why: "gone", text: "That case is gone." };

    // Who may, and where.
    assert.deepEqual((await remove(first.case_id, false, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await remove(first.case_id, false, ADA, IDS.guildB)).answer, gone, "this server's case, asked for in another");
    assert.deepEqual((await remove(700)).answer, gone, "another server's case, asked for in this one");
    assert.deepEqual((await remove(9999, true)).answer, gone);

    // Only what the case's card offers: a removal's has neither, a held Protect minors one only the delete.
    for (const [id, only] of [[removal.caseId, false], [removal.caseId, true], [held.case_id, false]] as const) {
      const refused = await remove(id, only);
      assert.deepEqual(refused.answer, nothing);
      assert.deepEqual([deletedIds(refused.run), calls(refused.run, "edit")], [[], []]);
    }
    assert.deepEqual([removal.caseId, held.case_id, first.case_id].map(id => statusOf(rig, id)), ["open", "open", "open"]);
    assert.equal(statusInB(rig, 700), "open");

    // Remove it: the message is deleted and the rule's response given, on a case of its own.
    const removed = await remove(first.case_id);
    assert.equal(removed.answer.ok, true);
    assert.match(removed.answer.text, /^Deleted\. Gave strike 1\./);
    assert.ok(deletedIds(removed.run).includes(messageOf(rig, first.case_id)));
    assert.deepEqual(of(dee), [["unsure", "right", 0], ["remove", "right", 1]]);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.01);
    const removedCard = drawnOn(removed.run, first.card_id);
    assert.deepEqual(removedCard.map(call => call.args[0]), [ALERTS], "the flag's card, where its case says it is");
    const shown = removedCard[0]!.args[2] as Sent;
    assert.equal(shown.embeds?.[0]?.title, "Removed · Unsure · Be respectful");
    assert.equal(shown.embeds?.[0]?.color, GREY);
    assert.match(field(shown, "Handled"), /^By <@300000000000000001> <t:\d+:R>\. Deleted\. Gave strike 1\./);
    assert.deepEqual(labels(shown), ["History"]);

    // Once only, whichever of the two is asked next.
    for (const only of [false, true]) {
      const again = await remove(first.case_id, only);
      assert.deepEqual(again.answer, { ok: false, why: "handled", text: HANDLED_BY_ADA });
      assert.deepEqual([deletedIds(again.run), calls(again.run, "edit")], [[], []]);
    }
    assert.deepEqual(of(dee), [["unsure", "right", 0], ["remove", "right", 1]]);

    // Delete only, by a moderator: the message goes, and nothing else happens to the member.
    const deleted = await remove(second.case_id, true, mo);
    assert.deepEqual(deleted.answer, { ok: true, text: "Deleted." });
    assert.deepEqual(deletedIds(deleted.run), [messageOf(rig, second.case_id)]);
    assert.deepEqual(of(eve), [["unsure", "right", 0]]);
    assert.deepEqual(editedAt(deleted.run), [[ALERTS, second.card_id]]);
    const alone = edits(deleted.run)[0]!;
    assert.equal(alone.embeds?.[0]?.title, "Deleted · Unsure · Be respectful");
    assert.equal(alone.embeds?.[0]?.color, GREY);
    assert.match(field(alone, "Handled"), new RegExp(`^By <@${mo.id}> <t:\\d+:R>\\.$`), "the person given, not the event's");
    assert.deepEqual(labels(alone), ["History"]);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.02);
    assert.deepEqual((await remove(second.case_id)).answer, { ok: false, why: "handled", text: `Already handled by <@${mo.id}>.` });

    // Discord refuses the delete, either way: said why, the case open again, nothing drawn, no case left behind.
    rig.refusals.set("deleteMessage", NO_DELETE);
    const refusedOnly = await remove(third.case_id, true);
    const refusedRemove = await remove(third.case_id);
    rig.refusals.delete("deleteMessage");
    assert.deepEqual([refusedOnly.answer.ok, refusedOnly.answer.why], [false, "discord"]);
    assert.match(refusedOnly.answer.text, /^Couldn't delete it\. The bot needs Manage Messages in <#\d+>\.$/);
    assert.deepEqual([refusedRemove.answer.ok, refusedRemove.answer.why], [false, "discord"]);
    assert.match(refusedRemove.answer.text, /^Couldn't delete it\. The bot needs Manage Messages in <#\d+>\./);
    assert.deepEqual(of(fay), [["unsure", "open", 0]]);
    assert.deepEqual([...drawnOn(refusedOnly.run, third.card_id), ...drawnOn(refusedRemove.run, third.card_id)], []);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.02, "nothing is learned from what didn't happen");
    const then = await remove(third.case_id);
    assert.equal(then.answer.ok, true);
    assert.deepEqual(of(fay), [["unsure", "right", 0], ["remove", "right", 1]]);

    // A held Protect minors card's Delete it: the message goes, and that rule is never tuned.
    const minors = rowValue(rig, IDS.guildA, "rule:minors");
    const reportedGone = await remove(held.case_id, true);
    assert.deepEqual(reportedGone.answer, { ok: true, text: "Deleted." });
    assert.deepEqual(deletedIds(reportedGone.run), [messageOf(rig, held.case_id)]);
    assert.equal(statusOf(rig, held.case_id), "right");
    const heldCard = drawnOn(reportedGone.run, held.card_id);
    assert.equal(heldCard.length, 1);
    assert.match((heldCard[0]!.args[2] as Sent).embeds?.[0]?.title ?? "", /^Deleted · /);
    assert.deepEqual(labels(heldCard[0]!.args[2] as Sent), ["History"]);
    assert.deepEqual(rowValue(rig, IDS.guildA, "rule:minors"), minors);
  } finally { rig.close(); }
});

// ── Undo ──

test("undoCase on something the bot removed: only staff, only this server's; the message is back, the strike and timeout gone, the rule learns and the card is drawn undone; once only; a blocked word offers Allow this word; a case with no Undo on a card has none here", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool(), { steps: "1 = 10m" });
  try {
    const { run: removed, caseId } = await aiRemoval(rig);
    assert.deepEqual(calls(removed, "timeout").map(call => call.args[2]), [600], "the step's timeout");
    assert.deepEqual((await plain(rig, "undoCase", { case: caseId }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await plain(rig, "undoCase", { case: caseId }, ADA, IDS.guildB)).answer, { ok: false, why: "gone", text: "That case is gone." });
    assert.equal(statusOf(rig, caseId), "open");

    const undo = await plain(rig, "undoCase", { case: caseId });
    assert.equal(undo.answer.ok, true);
    assert.match(undo.answer.text, /^Undone by you <t:\d+:R>\. The message is back, the strike is gone, their timeout is lifted, and the bot will be a little less strict about this rule\.$/);
    assert.equal(undo.answer.allow, undefined);
    assert.equal(statusOf(rig, caseId), "undone");
    assert.deepEqual(calls(undo.run, "timeout").map(call => call.args.slice(1, 3)), [[IDS.bo, null]]);
    const back = calls(undo.run, "send").find(call => call.args[0] === IDS.general)!.args[1] as Sent;
    assert.equal(back.embeds?.[0]?.title, "Bo");
    assert.match(jobs(rig, "dm").at(-1)!.data, /removed by mistake/);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, 0.02);
    const card = edits(undo.run).find(sent => sent.embeds?.[0]?.title?.startsWith("Undone ·"))!;
    assert.equal(card.embeds?.[0]?.color, GREY);
    assert.match(field(card, "Handled"), /^Undone by <@300000000000000001> /);
    assert.deepEqual(labels(card), ["History"]);
    assert.ok(editedAt(undo.run).some(([channel, id]) => channel === ALERTS && id === cases(rig, IDS.bo)[0]!.card_id), "the card, where its case says it is");
    assert.deepEqual((await plain(rig, "undoCase", { case: caseId })).answer, { ok: false, why: "handled", text: HANDLED_BY_ADA });

    decideWith(rig, {});
    const wes = newAccount(200, "Wes");
    await message(rig, "such a r3tard thing to say", { user: wes, channel: A });
    const word = await plain(rig, "undoCase", { case: cases(rig, wes.id).at(-1)!.case_id });
    assert.equal(word.answer.ok, true);
    assert.equal(word.answer.allow, "Allow this word");

    pastStrike(rig, IDS.cy, 2, 900);
    assert.deepEqual((await plain(rig, "undoCase", { case: 900 })).answer, { ok: false, why: "nothing", text: "" });
    assert.equal(statusOf(rig, 900), "open");
  } finally { rig.close(); }
});

// Security round one, ruling 3: lifting a timeout takes Timeout Members, as setting one does, and only the case's own
// timeout is lifted (one changed since, by staff above them, stays).
test("undoCase and answerAppeal on a staff timeout: Timeout Members is asked first; the timeout is lifted only while it is still the case's, and the member is told only what was done", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    decideWith(rig, {});
    ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
    ok(await rig.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "loud" }));
    const [bo, cy] = [IDS.bo, IDS.cy].map(user => cases(rig, user).find(c => c.kind === "timeout")!.case_id) as [number, number];
    ok(await inDm(rig, `moderation:appeal:${IDS.guildA}:${cy}`, { user: CY, modal: "moderation-appeal", fields: { what: "I was quiet", why: "" } }));
    const helper = helperIn(rig);
    const NO_LIFT = { ok: false, why: "permission", text: "You need Discord's Timeout Members permission to lift a timeout from a card." };
    const undo = await plain(rig, "undoCase", { case: bo }, helper);
    assert.deepEqual(undo.answer, NO_LIFT);
    const accept = await plain(rig, "answerAppeal", { case: cy, accept: true }, helper);
    assert.deepEqual(accept.answer, NO_LIFT);
    assert.deepEqual([...calls(undo.run, "timeout"), ...calls(accept.run, "timeout"), ...calls(accept.run, "dm")], []);
    assert.deepEqual([statusOf(rig, bo), statusOf(rig, cy)], ["right", "right"]);
    assert.equal(JSON.parse(rig.query<{ appeal: string }>("select appeal from moderation_cases where guild_id = ? and case_id = ?", IDS.guildA, cy)[0]!.appeal).answer, undefined, "the appeal still waits");

    // Someone above them made both timeouts a week long since: Undo and Accept leave them as they are.
    for (const user of [IDS.bo, IDS.cy]) TIMED_OUT.set(user, Date.now() + 7 * DAY);
    const kept = await plain(rig, "undoCase", { case: bo });
    assert.deepEqual([kept.answer.ok, kept.answer.text], [true, "Undone. Their timeout changed since, so it stays."]);
    const answered = await plain(rig, "answerAppeal", { case: cy, accept: true });
    assert.equal(answered.answer.ok, true);
    assert.deepEqual([...calls(kept.run, "timeout"), ...calls(answered.run, "timeout")], [], "no timeout lifted");
    assert.deepEqual([statusOf(rig, bo), statusOf(rig, cy)], ["undone", "accepted"]);
    const told = calls(answered.run, "dm").map(call => JSON.stringify(call.args[1])).join("\n");
    assert.match(told, /accepted your appeal\./);
    assert.doesNotMatch(told, /timeout is lifted/, "they aren't told it's lifted");
  } finally { rig.close(); }
});

test("undoCase on a staff action: unbanning takes the person's own Ban Members; Discord saying wait leaves it standing; then they're unbanned and the card says who; a strike and a timeout too; a kick can't be undone", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam" }));
    ok(await rig.command("mod warn", { member: IDS.bo, reason: "be nice" }));
    ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
    const wes = newAccount(200, "Wes");
    ok(await rig.command("mod kick", { member: wes.id, reason: "x" }));
    const ban = cases(rig, IDS.cy).find(c => c.kind === "ban")!;
    const warn = cases(rig, IDS.bo).find(c => c.kind === "warn")!;
    const timeout = cases(rig, IDS.bo).find(c => c.kind === "timeout")!;
    const kick = cases(rig, wes.id).find(c => c.kind === "kick")!;
    assert.deepEqual([ban.status, warn.status, timeout.status], ["right", "right", "right"]);
    assert.ok(ban.card_id);
    const helper = helperIn(rig);

    assert.deepEqual((await plain(rig, "undoCase", { case: ban.case_id }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    const without = await plain(rig, "undoCase", { case: ban.case_id }, helper);
    assert.deepEqual(without.answer, { ok: false, why: "permission", text: "You need Discord's Ban Members permission to unban from a card." });
    assert.deepEqual(calls(without.run, "unban"), []);
    assert.equal(statusOf(rig, ban.case_id), "right");
    assert.deepEqual((await plain(rig, "undoCase", { case: ban.case_id }, ADA, IDS.guildB)).answer, { ok: false, why: "gone", text: "That case is gone." });

    rig.refusals.set("unban", BUSY);
    const busy = await plain(rig, "undoCase", { case: ban.case_id });
    rig.refusals.delete("unban");
    assert.deepEqual(busy.answer, { ok: false, why: "discord", text: "Discord asked the bot to wait. Press Undo again in a minute." });
    assert.equal(statusOf(rig, ban.case_id), "right", "still on, so it can be undone again");

    const unbanned = await plain(rig, "undoCase", { case: ban.case_id });
    assert.deepEqual([unbanned.answer.ok, unbanned.answer.text], [true, "Undone. They're unbanned."]);
    assert.equal(statusOf(rig, ban.case_id), "undone");
    assert.deepEqual(calls(unbanned.run, "unban").map(call => call.args[1]), [IDS.cy]);
    assert.deepEqual(editedAt(unbanned.run), [[ALERTS, ban.card_id]]);
    const card = edits(unbanned.run)[0]!;
    assert.equal(card.embeds?.[0]?.title, "Undone · Banned · by Ada");
    assert.match(field(card, "Handled"), BY_ADA);
    assert.deepEqual(labels(card), ["History"]);
    assert.deepEqual((await plain(rig, "undoCase", { case: ban.case_id })).answer, { ok: false, why: "handled", text: HANDLED_BY_ADA });

    const struck = await plain(rig, "undoCase", { case: warn.case_id });
    assert.deepEqual([struck.answer.ok, struck.answer.text], [true, "Undone. The strike is gone."]);
    const lifted = await plain(rig, "undoCase", { case: timeout.case_id });
    assert.deepEqual([lifted.answer.ok, lifted.answer.text], [true, "Undone. Their timeout is lifted."]);
    assert.deepEqual(calls(lifted.run, "timeout").map(call => call.args.slice(1, 3)), [[IDS.bo, null]]);
    assert.deepEqual([statusOf(rig, warn.case_id), statusOf(rig, timeout.case_id)], ["undone", "undone"]);

    assert.deepEqual((await plain(rig, "undoCase", { case: kick.case_id })).answer, { ok: false, why: "nothing", text: "" });
    assert.equal(statusOf(rig, kick.case_id), "right");
  } finally { rig.close(); }
});

// ── Acting on a member ──

test("actOnMember: staff, then the action's own Discord permission, a length a form could send, the roles (theirs and the bot's), Discord's refusal and camel's cap, each in a card's words and none leaving a case; done: a strike, a timeout, a kick and a ban, with the flag's member named and an Unsure flag a right call", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    const removal = await aiRemoval(rig);
    const unsure = await unsureFlag(rig);
    caseInB(rig, 700);
    const mo = newAccount(400, "Mo"), ivy = newAccount(300, "Ivy");
    rig.roles.set(mo.id, new Set([MODERATOR]));
    rig.roles.set(ivy.id, new Set([MODERATOR]));
    const helper = helperIn(rig);
    decideWith(rig, {});
    const before = cases(rig).length;
    const BAN = { action: "ban", reason: "spam bot", deleteSeconds: 86_400, banFor: 0 };
    const AN_HOUR = { action: "timeout", reason: "", ms: HOUR };
    const act = (by: Person, member: string, what: Record<string, unknown>, flag = 0) => plain(rig, "actOnMember", { member, what, flag }, by);
    const nothing = { ok: false, why: "nothing", text: "" };

    // Refused, and nothing happens.
    assert.deepEqual((await act(CY, IDS.bo, BAN)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    const noBan = await act(helper, IDS.bo, BAN);
    assert.deepEqual(noBan.answer, { ok: false, why: "permission", text: "You need Discord's Ban Members permission to ban from a card." });
    assert.deepEqual([calls(noBan.run, "ban"), calls(noBan.run, "dm")], [[], []]);
    assert.deepEqual((await act(helper, IDS.bo, AN_HOUR)).answer, { ok: false, why: "permission", text: "You need Discord's Timeout Members permission to time out from a card." });
    assert.deepEqual((await act(helper, IDS.bo, { action: "kick", reason: "" })).answer, { ok: false, why: "permission", text: "You need Discord's Kick Members permission to kick from a card." });
    assert.deepEqual((await act(helper, IDS.bo, { action: "warn", reason: "be kind" })).answer, { ok: false, why: "permission", text: "" }, "a strike is a command's: no card names its permission");
    assert.deepEqual((await act(ADA, IDS.bo, { action: "mute", reason: "" })).answer, nothing);
    assert.deepEqual((await act(ADA, IDS.bo, { action: "constructor", reason: "" })).answer, nothing);
    assert.deepEqual((await act(ADA, "bo", BAN)).answer, nothing, "not an id");
    assert.deepEqual((await act(ADA, IDS.bo, { action: "timeout", reason: "", ms: 29 * DAY })).answer, nothing, "longer than Discord's 28 days");
    assert.deepEqual((await act(ADA, IDS.bo, { ...BAN, deleteSeconds: 604_801 })).answer, nothing, "more than 7 days of messages");
    const equal = await act(mo, ivy.id, AN_HOUR);
    assert.deepEqual(equal.answer, { ok: false, why: "target", text: "You can only time out members whose highest role is below yours." });
    assert.deepEqual(calls(equal.run, "timeout"), []);
    assert.deepEqual((await act(mo, mo.id, BAN)).answer, { ok: false, why: "target", text: "You can't ban yourself." });
    assert.deepEqual((await act(mo, IDS.ada, BAN)).answer, { ok: false, why: "target", text: "Nobody can ban the server's owner." });

    rig.botRole = null;
    const below = await act(ADA, IDS.bo, BAN);
    rig.botRole = undefined;
    assert.deepEqual(below.answer, { ok: false, why: "bot", text: `I can't ban <@${IDS.bo}>: their highest role is at or above mine. Move my role above theirs in Server Settings > Roles.` });
    assert.deepEqual([calls(below.run, "dm"), calls(below.run, "ban")], [[], []], "known before they're told");

    rig.refusals.set("ban", BOT_BELOW);
    const refused = await act(ADA, IDS.bo, BAN);
    rig.refusals.delete("ban");
    // Bo has no case with his name, so his member's (code review L6; the test host names a member "user <id>").
    assert.deepEqual(refused.answer, { ok: false, why: "discord", text: `Discord won't let the bot ban user ${IDS.bo}. Its role must be above theirs (Server Settings > Roles), and it needs Ban Members.` });
    assert.deepEqual(cards(refused.run), [], "no card for what didn't happen");
    assert.equal(calls(refused.run, "dm").length, 2, "told, then told it didn't happen");
    assert.equal(cases(rig).length, before, "no refusal left a case");
    assert.deepEqual([statusOf(rig, removal.caseId), statusOf(rig, unsure.case_id)], ["open", "open"]);

    // Done. A flag that is another member's, or another server's, is left alone, and its name isn't theirs: their
    // member's is (code review L6).
    const strike = await act(ADA, ivy.id, { action: "warn", reason: "be kind" }, unsure.case_id);
    assert.deepEqual([strike.answer.ok, strike.answer.text], [true, `Gave <@${ivy.id}> a strike. They have 1 now.`]);
    assert.equal(nameOn(rig, strike.answer.case!), `user ${ivy.id}`);
    assert.equal(statusOf(rig, unsure.case_id), "open");
    const other = await act(ADA, IDS.bo, AN_HOUR, 700);
    assert.deepEqual([other.answer.ok, other.answer.text], [true, `Timed out <@${IDS.bo}> for 1 hour.`]);
    assert.equal(nameOn(rig, other.answer.case!), `user ${IDS.bo}`);
    assert.equal(statusInB(rig, 700), "open");

    // From the member's own Unsure flag: their name, and the flag is a right call.
    const timed = await act(ADA, IDS.cy, AN_HOUR, unsure.case_id);
    assert.deepEqual([timed.answer.ok, timed.answer.text], [true, `Timed out <@${IDS.cy}> for 1 hour.`]);
    assert.deepEqual(calls(timed.run, "timeout").map(call => call.args.slice(1, 3)), [[IDS.cy, 3600]]);
    assert.equal(nameOn(rig, timed.answer.case!), "Cy");
    assert.equal(statusOf(rig, unsure.case_id), "right");
    const flagCard = calls(timed.run, "edit").find(call => call.args[1] === unsure.card_id)!;
    assert.equal(flagCard.args[0], ALERTS);
    assert.equal((flagCard.args[2] as Sent).embeds?.[0]?.title, "Right call · Unsure · Be respectful");
    assert.deepEqual(labels(flagCard.args[2] as Sent), ["History", "Kick", "Ban"]);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.01);

    const kicked = await act(ADA, ivy.id, { action: "kick", reason: "" });
    assert.deepEqual([kicked.answer.ok, kicked.answer.text], [true, `Kicked <@${ivy.id}>.`]);
    assert.deepEqual(calls(kicked.run, "kick").map(call => call.args[1]), [ivy.id]);

    const banned = await act(ADA, IDS.bo, BAN, removal.caseId);
    const banCase = cases(rig, IDS.bo).at(-1)!;
    assert.equal(banCase.kind, "ban");
    assert.deepEqual(banned.answer, { ok: true, text: `Banned <@${IDS.bo}>. Deleted their messages from the last day.`, case: banCase.case_id });
    assert.deepEqual(banned.run.calls.map(call => call.method).filter(method => method === "dm" || method === "ban"), ["dm", "ban"], "told before they're out");
    assert.deepEqual(calls(banned.run, "ban")[0]!.args.slice(1), [IDS.bo, { reason: `spam bot (by Ada) [case ${banCase.case_id}]`, deleteMessageSeconds: 86_400 }]);
    assert.equal(cards(banned.run)[0]?.embeds?.[0]?.title, "Banned · by Ada");
    assert.equal(nameOn(rig, banCase.case_id), "Bo");
    assert.equal(banCase.by_id, IDS.ada, "by the person given, not the event's");
    assert.equal(statusOf(rig, removal.caseId), "open", "a removal's card is still to answer");

    // camel's cap, known before anyone is told.
    const count = cases(rig).length;
    setRow(rig, "", "removals", { [String(Math.floor(Date.now() / 60_000))]: 20 });
    const capped = await act(ADA, IDS.cy, BAN);
    assert.deepEqual(capped.answer, { ok: false, why: "limit", text: "camel lets a bot ban 20 people in 10 minutes. Try again in a few minutes, or time them out now." });
    assert.deepEqual([calls(capped.run, "dm"), calls(capped.run, "ban")], [[], []]);
    assert.equal(cases(rig).length, count);
  } finally { rig.close(); }
});

test("actOnMember from the member's own Unsure flag: a Ban Discord refuses leaves the flag open, the rule as it was and its card untouched; the Ban that goes through makes it a right call", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    const unsure = await unsureFlag(rig);
    decideWith(rig, {});
    assert.ok(unsure.card_id, "the flag has a card");
    const rule = rowValue(rig, IDS.guildA, "rule:respect");
    const ban = () => plain(rig, "actOnMember", { member: IDS.cy, what: { action: "ban", reason: "spam bot", deleteSeconds: 86_400, banFor: 0 }, flag: unsure.case_id });
    const onFlag = (run: Run) => calls(run, "edit").filter(call => call.args[1] === unsure.card_id);

    rig.refusals.set("ban", BOT_BELOW);
    const refused = await ban();
    rig.refusals.delete("ban");
    assert.deepEqual(refused.answer, { ok: false, why: "discord", text: "Discord won't let the bot ban Cy. Its role must be above theirs (Server Settings > Roles), and it needs Ban Members." });
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.kind, c.status]), [["unsure", "open"]], "still to answer, and no case for what didn't happen");
    assert.deepEqual(rowValue(rig, IDS.guildA, "rule:respect"), rule, "nothing is learned from what didn't happen");
    assert.deepEqual(onFlag(refused.run), []);

    const banned = await ban();
    assert.equal(banned.answer.ok, true);
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.kind, c.status]), [["unsure", "right"], ["ban", "right"]]);
    assert.equal(rowValue(rig, IDS.guildA, "rule:respect").nudge, -0.01);
    const flagCard = onFlag(banned.run)[0]!;
    assert.equal(flagCard.args[0], ALERTS);
    assert.equal((flagCard.args[2] as Sent).embeds?.[0]?.title, "Right call · Unsure · Be respectful");
    assert.match(field(flagCard.args[2] as Sent, "Handled"), BY_ADA);
  } finally { rig.close(); }
});

// ── A member's record ──

test("removeStrike and addNote: only staff; only a strike of this member's that still counts, in this server; the strike goes once, logged, and they're told; a note is kept by who wrote it; the server is the one given, not the event's", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    pastStrike(rig, IDS.bo, 2, 1);
    pastStrike(rig, IDS.bo, 1, 2);
    rig.exec("insert into moderation_cases (guild_id, case_id, user_id, user_name, kind, rule_id, strikes, status, at) values (?, 50, ?, 'Bo', 'remove', 'words', 1, 'open', ?)", IDS.guildB, IDS.bo, Date.now() - DAY);
    const clearedInB = () => rig.query<{ cleared: number }>("select cleared from moderation_cases where guild_id = ? and case_id = 50", IDS.guildB)[0]!.cleared;
    const nothing = { ok: false, why: "nothing", text: "" };

    assert.deepEqual((await plain(rig, "removeStrike", { member: IDS.bo, case: 2 }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await plain(rig, "removeStrike", { member: IDS.bo, case: 9999 })).answer, { ok: false, why: "gone", text: "" });
    assert.deepEqual((await plain(rig, "removeStrike", { member: IDS.bo, case: 50 })).answer, { ok: false, why: "gone", text: "" }, "another server's strike");
    assert.equal(clearedInB(), 0);
    assert.deepEqual((await plain(rig, "removeStrike", { member: IDS.cy, case: 2 })).answer, nothing, "someone else's strike");
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["remove", "remove"]);
    assert.deepEqual(jobs(rig, "dm"), []);

    const removed = await plain(rig, "removeStrike", { member: IDS.bo, case: 2 });
    assert.deepEqual(removed.answer, { ok: true, text: "", left: 1 });
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["remove", "remove", "unstrike"]);
    assert.equal(cases(rig, IDS.bo).at(-1)!.by_id, IDS.ada);
    assert.match(jobs(rig, "dm").map(job => job.data).join("\n"), /A strike in \*\*Test server\*\* was removed\. You have 1 now\./);
    assert.deepEqual(calls(removed.run, "edit"), []);
    assert.deepEqual((await plain(rig, "removeStrike", { member: IDS.bo, case: 2 })).answer, nothing, "it no longer counts");
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["remove", "remove", "unstrike"]);

    assert.deepEqual((await plain(rig, "addNote", { member: IDS.cy, note: "watch the links" }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await plain(rig, "addNote", { member: IDS.cy, note: "   " })).answer, nothing);
    assert.deepEqual((await plain(rig, "addNote", { member: "cy", note: "watch the links" })).answer, nothing);
    assert.deepEqual(cases(rig, IDS.cy), []);
    const noted = await plain(rig, "addNote", { member: IDS.cy, note: "  watch the links  " });
    assert.deepEqual(noted.answer, { ok: true, text: "Note added." });
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.kind, c.by_id]), [["note", IDS.ada]]);
    assert.deepEqual(rig.query<{ reason: string }>("select reason from moderation_cases where guild_id = ? and user_id = ? and kind = 'note'", IDS.guildA, IDS.cy).map(row => row.reason), ["watch the links"]);
    assert.deepEqual(calls(noted.run, "edit"), []);

    // The event is in the other server: the note is kept where the function was told.
    const from = await plain(rig, "addNote", { member: IDS.cy, note: "second note" }, ADA, IDS.guildA, IDS.guildB);
    assert.deepEqual(from.answer, { ok: true, text: "Note added." });
    assert.deepEqual(cases(rig, IDS.cy).map(c => c.kind), ["note", "note"]);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from moderation_cases where guild_id = ? and kind = 'note'", IDS.guildB)[0]!.n, 0);
  } finally { rig.close(); }
});

// ── Appeals ──

test("answerAppeal and stopAppeals: only staff, only this server's appeals; accepting a ban takes Ban Members; Discord saying wait answers nothing; Accept unbans and the appeal card is drawn answered with no press; once only; Keep it tells them; a card that is gone stops nothing; stopped appeals are refused", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool());
  try {
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    const banId = cases(rig, IDS.bo)[0]!.case_id;
    ok(await rig.command("mod timeout", { member: IDS.cy, duration: "1h" }));
    const toId = cases(rig, IDS.cy)[0]!.case_id;
    const dmId = snowflake();
    const sent = await inDm(rig, `moderation:appeal:${IDS.guildA}:${banId}`, { modal: "moderation-appeal", messageId: dmId, fields: { what: "I posted a link once", why: "It was a mistake" } });
    ok(sent);
    assert.match(replyText(sent), /You'll see the answer when you press \*\*Check my appeal\*\* on this message\./);
    const cardId = appealCard(rig, banId);
    assert.ok(cardId, "the appeal card is kept on its case");
    assert.equal(cards(sent)[0]?.embeds?.[0]?.title, `Appeal · case ${banId} · Bo`);
    const helper = helperIn(rig);

    assert.deepEqual((await plain(rig, "answerAppeal", { case: banId, accept: true }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    const without = await plain(rig, "answerAppeal", { case: banId, accept: true }, helper);
    assert.deepEqual(without.answer, { ok: false, why: "permission", text: "You need Discord's Ban Members permission to unban from a card." });
    assert.deepEqual(calls(without.run, "unban"), []);
    rig.refusals.set("unban", BUSY);
    const busy = await plain(rig, "answerAppeal", { case: banId, accept: true });
    rig.refusals.delete("unban");
    assert.deepEqual(busy.answer, { ok: false, why: "discord", text: "Discord asked the bot to wait. Press Accept again in a minute." });
    assert.deepEqual(calls(busy.run, "edit"), []);
    assert.equal(statusOf(rig, banId), "right", "nothing is answered yet");
    assert.deepEqual((await plain(rig, "answerAppeal", { case: banId, accept: true }, ADA, IDS.guildB)).answer, { ok: false, why: "gone", text: "That appeal is gone." });
    assert.deepEqual((await plain(rig, "answerAppeal", { case: toId, accept: true })).answer, { ok: false, why: "gone", text: "That appeal is gone." }, "a case nobody appealed");
    assert.deepEqual((await plain(rig, "answerAppeal", { case: 9999, accept: false })).answer, { ok: false, why: "gone", text: "That appeal is gone." });

    const accepted = await plain(rig, "answerAppeal", { case: banId, accept: true, words: "Welcome back" });
    assert.equal(accepted.answer.ok, true);
    assert.match(accepted.answer.text, /^Accepted by <@300000000000000001>\. They'll see it when they press Check my appeal\.$/);
    assert.deepEqual(calls(accepted.run, "unban").map(call => call.args[1]), [IDS.bo]);
    assert.equal(statusOf(rig, banId), "accepted");
    assert.deepEqual(editedAt(accepted.run), [[ALERTS, cardId]], "the appeal card, where its case says it is");
    const card = edits(accepted.run)[0]!;
    assert.equal(card.embeds?.[0]?.title, `Accepted · Appeal · case ${banId} · Bo`);
    assert.equal(card.embeds?.[0]?.color, GREY);
    assert.equal(card.embeds?.[0]?.description, accepted.answer.text);
    assert.deepEqual(card.components, []);
    assert.deepEqual((await plain(rig, "answerAppeal", { case: banId, accept: false })).answer, { ok: false, why: "handled", text: HANDLED_BY_ADA });
    const check = await inDm(rig, `moderation:check:${IDS.guildA}:${banId}`, { messageId: dmId });
    assert.match(replyText(check), /\*\*Good news\.\*\* The staff of \*\*Test server\*\* accepted your appeal\. You're unbanned\. You can join again with an invite\.\nThey said this\.\n```\nWelcome back\n```/);

    // Keep it, on a timeout: they're told by DM.
    const second = await inDm(rig, `moderation:appeal:${IDS.guildA}:${toId}`, { user: CY, modal: "moderation-appeal", fields: { what: "I was quiet", why: "Please" } });
    assert.equal(replyText(second), "Your appeal is with the staff of **Test server**. You'll see the answer when you press **Check my appeal** on this message.");
    const kept = await plain(rig, "answerAppeal", { case: toId, accept: false });
    assert.deepEqual(kept.answer, { ok: true, text: "Kept by <@300000000000000001>. Told them by DM." });
    assert.equal(statusOf(rig, toId), "kept");
    assert.deepEqual(editedAt(kept.run), [[ALERTS, appealCard(rig, toId)]]);
    assert.equal(edits(kept.run)[0]?.embeds?.[0]?.title, `Kept · Appeal · case ${toId} · Cy`);
    assert.deepEqual(calls(kept.run, "timeout"), [], "the timeout stands");

    // The appeal card was deleted in Discord: the answer still counts.
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "be kind" }));
    const warnId = cases(rig, IDS.cy).at(-1)!.case_id;
    ok(await inDm(rig, `moderation:appeal:${IDS.guildA}:${warnId}`, { user: CY, modal: "moderation-appeal", fields: { what: "I was kind", why: "Please" } }));
    const warnCard = appealCard(rig, warnId);
    assert.ok(warnCard);
    rig.refusals.set(`edit:${warnCard}`, "Unknown Message");
    const gone = await plain(rig, "answerAppeal", { case: warnId, accept: false });
    rig.refusals.delete(`edit:${warnCard}`);
    assert.equal(gone.answer.ok, true);
    assert.equal(statusOf(rig, warnId), "kept");
    assert.ok(logged(gone.run, "couldn't edit appeal card"), "said in the bot's log");

    // Stop their appeals.
    const blocked = () => rig.query<{ n: number }>("select no_appeals as n from moderation_members where guild_id = ? and user_id = ?", IDS.guildA, IDS.cy)[0]?.n ?? 0;
    assert.deepEqual((await plain(rig, "stopAppeals", { member: IDS.cy }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await plain(rig, "stopAppeals", { member: "cy" })).answer, { ok: false, why: "nothing", text: "" });
    assert.equal(blocked(), 0);
    assert.deepEqual((await plain(rig, "stopAppeals", { member: IDS.cy })).answer, { ok: true, text: "Their appeals will be refused from now on." });
    assert.equal(blocked(), 1);
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "again" }));
    const nextId = cases(rig, IDS.cy).at(-1)!.case_id;
    const refused = await inDm(rig, `moderation:appeal:${IDS.guildA}:${nextId}`, { user: CY, modal: "moderation-appeal", fields: { what: "Again", why: "Please" } });
    assert.equal(replyText(refused), "Test server isn't taking appeals from you.");
    assert.equal(appealCard(rig, nextId), "");
  } finally { rig.close(); }
});

test("answerAppeal with Tickets: the appeal's ticket is closed with the answer and who gave it, and there is no appeal card to draw", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool({ "lib/probe/index.ts": PROBE, "bot.ts": botTs(["moderation", "probe"]) }));
  try {
    await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" });
    const caseId = cases(rig, IDS.bo)[0]!.case_id;
    const appeal = await inDm(rig, `moderation:appeal:${IDS.guildA}:${caseId}`, { modal: "moderation-appeal", fields: { what: "I was quiet", why: "Please" } });
    ok(appeal);
    assert.deepEqual(cards(appeal), [], "no appeal card: a ticket carries it");
    assert.equal(appealCard(rig, caseId), "");

    const kept = await plain(rig, "answerAppeal", { case: caseId, accept: false });
    assert.deepEqual(kept.answer, { ok: true, text: "Kept by <@300000000000000001>. Told them by DM." });
    const closed = JSON.parse(kept.run.logs.find(line => line.includes("closed "))!.replace(/^.*closed /, ""));
    assert.deepEqual([closed.guild, closed.number, closed.outcome, closed.by, closed.reason], [IDS.guildA, 12, "Kept", IDS.ada, "Appeal kept"]);
    assert.deepEqual(calls(kept.run, "edit"), []);
    assert.equal(statusOf(rig, caseId), "kept");
  } finally { rig.close(); }
});

test("an appeal that became a ticket keeps the ticket's number and its channel on the case, before and after it is answered", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith(await filesWithTool({ "lib/probe/index.ts": PROBE, "bot.ts": botTs(["moderation", "probe"]) }));
  try {
    await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" });
    const caseId = cases(rig, IDS.bo)[0]!.case_id;
    const stored = () => JSON.parse(rig.query<{ appeal: string }>("select appeal from moderation_cases where guild_id = ? and case_id = ?", IDS.guildA, caseId)[0]!.appeal) as { ticket?: number; ticketChannel?: string; answer?: string };
    ok(await inDm(rig, `moderation:appeal:${IDS.guildA}:${caseId}`, { modal: "moderation-appeal", fields: { what: "I was quiet", why: "Please" } }));
    assert.deepEqual([stored().ticket, stored().ticketChannel, stored().answer], [12, "200000000000000099", undefined]);
    assert.equal((await plain(rig, "answerAppeal", { case: caseId, accept: false })).answer.ok, true);
    assert.deepEqual([stored().ticket, stored().ticketChannel, stored().answer], [12, "200000000000000099", "kept"]);
  } finally { rig.close(); }
});

// ── Raids ──

test("banRaiders and endRaid: only staff, only this server's raid; Ban takes the person's own Ban Members and queues the spam accounts once; End raid mode ends it, the raid card is drawn ended where it was posted, and once only", { skip, timeout: 120_000 }, async () => {
  const { rig, raidId } = await raidByJoins(await filesWithTool());
  try {
    const helper = helperIn(rig);
    const gone = { ok: false, why: "gone", text: "That raid is gone." };
    assert.deepEqual((await plain(rig, "banRaiders", { raid: raidId }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await plain(rig, "endRaid", { raid: raidId }, CY)).answer, { ok: false, why: "staff", text: NOT_STAFF });
    assert.deepEqual((await plain(rig, "endRaid", { raid: raidId }, ADA, IDS.guildB)).answer, gone);
    assert.deepEqual((await plain(rig, "banRaiders", { raid: raidId }, ADA, IDS.guildB)).answer, gone);
    assert.deepEqual((await plain(rig, "endRaid", { raid: 0 })).answer, gone);
    assert.deepEqual((await plain(rig, "endRaid", { raid: 9999 })).answer, gone);
    assert.deepEqual((await plain(rig, "banRaiders", { raid: raidId }, helper)).answer, { ok: false, why: "permission", text: "You need Discord's Ban Members permission to ban from a card." });
    assert.deepEqual(jobs(rig, "raidban"), []);
    assert.equal(raidRow(rig).state, "on");

    assert.deepEqual((await plain(rig, "banRaiders", { raid: raidId })).answer, { ok: true, text: "Banning 3. The raid card counts them as they go.", banning: 3 });
    assert.equal(jobs(rig, "raidban").length, 3);
    assert.deepEqual(jobs(rig, "raidban").map(job => JSON.parse(job.data).by), ["Ada", "Ada", "Ada"], "by the person given, not the event's");
    assert.deepEqual((await plain(rig, "banRaiders", { raid: raidId })).answer, { ok: false, why: "handled", text: "They're already being banned." });
    assert.equal(jobs(rig, "raidban").length, 3, "queued once");

    const { card_id: cardId, card_channel: cardChannel } = raidRow(rig);
    assert.ok(cardId);
    assert.equal(cardChannel, ALERTS);
    const ended = await plain(rig, "endRaid", { raid: raidId });
    assert.deepEqual(ended.answer, { ok: true, text: "Ended by you." });
    assert.equal(raidRow(rig).state, "ended");
    assert.equal(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core.raid'", IDS.guildA)[0]!.value).on, undefined, "core's raid mode is off");
    assert.ok(calls(ended.run, "edit").length >= 1);
    assert.ok(editedAt(ended.run).every(([channel, id]) => channel === cardChannel && id === cardId), "the raid card, where it was posted");
    const card = edits(ended.run).at(-1)!;
    assert.equal(card.embeds?.[0]?.title, "Possible raid");
    assert.equal(card.embeds?.[0]?.color, GREY);
    assert.equal(field(card, "Raid mode"), "Ended by <@300000000000000001>.");
    assert.deepEqual(card.components, []);
    assert.deepEqual((await plain(rig, "endRaid", { raid: raidId })).answer, { ok: false, why: "handled", text: "Ended by <@300000000000000001>." });
  } finally { rig.close(); }
});

test("endRaid, it's not a raid: it takes Timeout Members (a helper without it is refused and the raid stays on); the holds and the raiders' timeouts are lifted; a raid card that is gone stops nothing", { skip, timeout: 120_000 }, async () => {
  const { rig, raidId } = await raidByJoins(await filesWithTool());
  try {
    const refused = await plain(rig, "endRaid", { raid: raidId, not: true }, helperIn(rig));
    assert.deepEqual(refused.answer, { ok: false, why: "permission", text: "You need Discord's Timeout Members permission to lift timeouts from a card." });
    assert.deepEqual([raidRow(rig).state, jobs(rig, "timeout")], ["on", []]);
    const cardId = raidRow(rig).card_id;
    assert.ok(cardId);
    rig.refusals.set(`edit:${cardId}`, "Unknown Message");
    const not = await plain(rig, "endRaid", { raid: raidId, not: true });
    rig.refusals.delete(`edit:${cardId}`);
    assert.deepEqual(not.answer, { ok: true, text: "You said it's not a raid. The raid's holds and timeouts are lifted." });
    assert.equal(raidRow(rig).state, "not");
    const lifts = jobs(rig, "timeout").map(job => JSON.parse(job.data) as { user: string; ms: number; reason: string });
    assert.ok(lifts.length >= 3);
    assert.ok(lifts.every(job => job.ms === 0));
    assert.equal(lifts.filter(job => job.reason === "Not a raid").length, 3, "the three raiders' timeouts");
    assert.ok(logged(not.run, "couldn't edit the raid card"), "said in the bot's log");
    assert.deepEqual((await plain(rig, "endRaid", { raid: raidId })).answer.why, "handled");
  } finally { rig.close(); }
});

test("endRaid on a raid that is already over answers with the line its card shows: ended by someone, said not to be a raid, or ended by itself", { skip, timeout: 180_000 }, async () => {
  const files = await filesWithTool();
  /** Core's raid mode runs out, and its timer ends it with nobody asking. */
  const runsOut = async (rig: TemplateRig): Promise<Run> => {
    const stored = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core.raid'", IDS.guildA)[0]!.value) as { on: { until: number } };
    stored.on.until = Date.now() - 1_000;
    rig.exec("update core_settings set value = ? where guild = ? and module = 'core.raid'", JSON.stringify(stored), IDS.guildA);
    const [run] = await fireTimers(rig, "raid");
    assert.ok(run, "core's alarm wasn't set");
    ok(run);
    return run;
  };
  const over: Array<[state: string, line: string, end: (rig: TemplateRig, raid: number) => Promise<Run>]> = [
    ["ended", "Ended by <@300000000000000001>.", async (rig, raid) => (await plain(rig, "endRaid", { raid })).run],
    ["not", "<@300000000000000001> said it's not a raid. The raid's holds and timeouts are lifted.", async (rig, raid) => (await plain(rig, "endRaid", { raid, not: true })).run],
    ["quiet", "It ended by itself, 15 minutes after the last sign.", runsOut],
  ];
  for (const [state, line, end] of over) {
    const { rig, raidId } = await raidByJoins(files);
    try {
      const cardId = raidRow(rig).card_id;
      assert.ok(cardId);
      const run = await end(rig, raidId);
      assert.equal(raidRow(rig).state, state);
      const card = calls(run, "edit").filter(call => call.args[1] === cardId).at(-1)?.args[2] as Sent | undefined;
      assert.equal(field(card, "Raid mode"), line, "what the raid card says");
      // Asked again, either way: the same line, and nothing is done.
      for (const not of [false, true]) {
        const again = await plain(rig, "endRaid", { raid: raidId, not });
        assert.deepEqual(again.answer, { ok: false, why: "handled", text: line });
        assert.deepEqual(calls(again.run, "edit"), []);
      }
      assert.equal(raidRow(rig).state, state);
    } finally { rig.close(); }
  }
});
