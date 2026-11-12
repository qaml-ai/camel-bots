// The moderation dashboard's last fixes before its PR, each on the card and on the page where it has both: the final
// security check's rulings 53 to 56, the fresh check's 57 to 59 and the re-checks' 62 to 67, 68 to 70 and 71 to 74
// (S/templates/decisions-security-mod.md) and the code review's (decisions-code-review.md), one test or more each, named
// by its ruling. The rig is the moderation
// tests' (templates-moderation-rig.ts); a page call is camel's (rig.page, rig.pageAs), a press is Discord's (rig.click).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { CommandPermission } from "../src/types.ts";
import { IDS, type PageAs, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import {
  all, ALERTS, BO, cases, CY, DAY, decideWith, fireTimers, host, HOUR, message, MODERATOR, newAccount, ok, replyText, rigWith as baseRigWith, send, skip, snowflake, TIMED_OUT,
  type Person,
} from "./templates-moderation-rig.ts";

// These v20 regressions exercise legacy synchronous DM appeals, including checking a
// current ban from the DM database. Server-mode inbox delivery is covered separately.
async function rigWith(ids: string[] | Record<string, string> = ["moderation"], settings: Record<string, unknown> = {}, options: { gentle?: boolean } = {}) {
  const files = Array.isArray(ids) ? (await assembleTemplate(ids)).files : { ...ids };
  return baseRigWith({ ...files, "bot.ts": files["bot.ts"]!.replace(', { storage: "server" }', '') }, settings, options);
}

const options = { skip, timeout: 180_000 };
const GUILD = IDS.guildA;
const RUDE = "you're so dumb nobody wants you here";
const RUDER = "you are such a dumb idiot honestly";
const BOT_BELOW = "Discord won't let the bot ban that member: its app's highest role must be above the member's";

const lastCase = (rig: TemplateRig, user: string) => cases(rig, user).at(-1)!.case_id;
const statusOf = (rig: TemplateRig, id: number) => cases(rig).find(c => c.case_id === id)?.status;
const notesOf = (rig: TemplateRig, id: number) =>
  JSON.parse(rig.query<{ notes: string }>("select notes from moderation_cases where guild_id = ? and case_id = ?", GUILD, id)[0]?.notes || "{}") as Record<string, unknown>;
const appealOf = (rig: TemplateRig, id: number) => {
  const [row] = rig.query<{ appeal: string }>("select appeal from moderation_cases where guild_id = ? and case_id = ?", GUILD, id);
  return row?.appeal ? JSON.parse(row.appeal) as { answer?: string; ticket?: number; ticketChannel?: string } : null;
};
function cardOf(rig: TemplateRig, id: number): string {
  const [row] = rig.query<{ card_id: string }>("select card_id from moderation_cases where guild_id = ? and case_id = ?", GUILD, id);
  assert.ok(row?.card_id, `case ${id} has a card`);
  return row.card_id;
}
function appealCardOf(rig: TemplateRig, id: number): string {
  const card = notesOf(rig, id).appealCard;
  assert.ok(typeof card === "string" && card, `case ${id} has an appeal card`);
  return card;
}
const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const dms = (run: Run) => calls(run, "dm").map(call => JSON.stringify(call.args[1]));

/** An AI removal (the first pass and the second look both sure): its case. */
async function aiRemoval(rig: TemplateRig, user: Person, text = RUDE, channel: string = IDS.general): Promise<number> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
  ok(await message(rig, text, { user, channel, id: snowflake() }));
  const c = cases(rig, user.id).at(-1)!;
  assert.equal(c.kind, "remove");
  return c.case_id;
}
/** An Unsure flag (the second look below the line): its case. */
async function unsureFlag(rig: TemplateRig, user: Person, text = "honestly you're a clown"): Promise<number> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
  ok(await message(rig, text, { user, id: snowflake() }));
  const c = cases(rig, user.id).at(-1)!;
  assert.equal(c.kind, "unsure");
  return c.case_id;
}

/** The member's Appeal form, sent from their DM (which has no server). */
const appealFrom = (rig: TemplateRig, caseId: number, user: Person) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user, customId: `moderation:appeal:${GUILD}:${caseId}`, interaction: { id: snowflake(), token: "rig" },
  modal: "moderation-appeal", fields: { what: "I didn't mean it", why: "It won't happen again" },
});
/** Check my appeal, pressed on their DM. */
const checkAppeal = (rig: TemplateRig, caseId: number, user: Person) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user, customId: `moderation:check:${GUILD}:${caseId}`, interaction: { id: snowflake(), token: "rig" },
});

type ClickOptions = NonNullable<Parameters<TemplateRig["click"]>[1]>;
/** A press on a card in Mod alerts (Ada's, unless told), as Discord sends it. */
const press = (rig: TemplateRig, customId: string, messageId: string, more: ClickOptions = {}) => rig.click(customId, { messageId, channel: ALERTS, ...more });
/** Accept on an appeal card: its form, with no note. */
const acceptOnCard = (rig: TemplateRig, id: number, more: ClickOptions = {}) => press(rig, `moderation:acc:${id}`, appealCardOf(rig, id), { modal: "moderation-answer", fields: { note: "" }, ...more });
/** A page method or read, as camel calls it (the bot's owner, Ada, unless told). */
const method = (rig: TemplateRig, name: string, args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}) => rig.pageAs(who, "method", `moderation_${name}`, args, as);
async function read<T = Record<string, any>>(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<T> {
  const run = await rig.pageAs(who, "data", `moderation_${name}`, args, as);
  ok(run);
  return run.outcome.result as T;
}
const rowsOf = async (rig: TemplateRig, args: Record<string, unknown>, who: PagePerson = "owner") => (await read<{ rows: Array<Record<string, any>>; total: number }>(rig, "cases", { limit: 25, ...args }, who));
const answerText = (run: Run) => (run.outcome.result as { done?: string } | null | undefined)?.done ?? "";
function refused(run: Run, words: string) {
  assert.equal(run.outcome.ok, false, "it went through");
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.equal(run.outcome.error, words);
}

/** A moderator by role, with these Discord permissions (Ada, the owner, has every one). */
function moderator(rig: TemplateRig, name: string, holds: CommandPermission[]): Person {
  const person = newAccount(300, name);
  rig.roles.set(person.id, new Set([MODERATOR]));
  rig.inServer.set(`${GUILD}:${person.id}`, holds);
  return person;
}
/** A page call as that moderator, whom camel calls a manager (they have Manage Server). */
const asManager = (rig: TemplateRig, person: Person, op: "data" | "method", name: string, args: Record<string, unknown>) =>
  rig.page(op, `moderation_${name}`, args, { user: person, rights: "manager" });

// ── Security ruling 53: a replaced ban takes Ban Members like any ban, and is never "accepted" while banned ──

const REPLACED_CARD = "The ban was changed since. Unban with /unban, or answer the newer case.";
const REPLACED_PAGE = "The ban was changed since. Unban them in Discord, or answer the newer case.";
const REPLACED_LINE = "The ban was changed since. Unban with /unban in Discord, or answer the newer case.";
/** Ruling 59 and the lead's addition: a ban an unban replaced (its time's end, or anyone's) leaves no ban to lift. */
const ENDED = "The ban already ended, so there's no ban to lift.";
const UNBANNED = "They were unbanned since, so there's no ban to lift.";
const NEEDS_BAN = "You need Discord's Ban Members permission to unban from a card.";

test("53: Undo and Accept on a ban's case a newer ban replaced ask for Ban Members first, on the card and the page (a moderator without it is told so), and then are refused by everyone; nothing is lifted, marked or sent", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam", for: "1" }));
    const old = lastCase(rig, IDS.bo);
    ok(await appealFrom(rig, old, BO));
    ok(all(await fireTimers(rig, "unban")));
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam again" }));
    const kai = moderator(rig, "Kai", ["manageServer", "timeout", "kick"]);
    const runs = [
      await press(rig, `moderation:sundo:${old}`, cardOf(rig, old), { user: kai }), await acceptOnCard(rig, old, { user: kai }),
    ];
    for (const run of runs) assert.equal(replyText(run), NEEDS_BAN);
    refused(await asManager(rig, kai, "method", "undo", { case: old }), "You need Ban Members in this server to do that.");
    refused(await asManager(rig, kai, "method", "appeal", { case: old, answer: "accept" }), "You need Ban Members in this server to do that.");
    const window = await asManager(rig, kai, "data", "case", { case: old });
    ok(window);
    assert.deepEqual([(window.outcome.result as Record<string, unknown>).can_accept, (window.outcome.result as Record<string, unknown>).missing_line], [false, REPLACED_LINE]);
    // Ada holds Ban Members: refused all the same, before anything changes.
    const owner = [await press(rig, `moderation:sundo:${old}`, cardOf(rig, old)), await acceptOnCard(rig, old)];
    for (const run of owner) assert.equal(replyText(run), REPLACED_CARD);
    refused(await method(rig, "appeal", { case: old, answer: "accept" }), REPLACED_PAGE);
    assert.deepEqual([...runs, ...owner].flatMap(run => [...calls(run, "unban"), ...calls(run, "dm")]), []);
    assert.deepEqual([statusOf(rig, old), appealOf(rig, old)?.answer], ["right", undefined]);
    assert.doesNotMatch(replyText(await checkAppeal(rig, old, BO)), /Good news/, "Check my appeal still says it waits");
  } finally { rig.close(); }
});

test("53 and 59: a strike whose step banned them, then unbanned with /mod unban: its Undo is refused saying there's no ban to lift (the page hides it and says why), and its Accept too; a step ban Discord won't lift leaves the appeal unanswered and sends nothing, and the strike stands", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    decideWith(rig, {});
    for (const person of [BO, CY]) ok(await rig.command("mod warn", { member: person.id, reason: "spam" }));
    const [bo, cy] = [cases(rig, IDS.bo)[0]!.case_id, cases(rig, IDS.cy)[0]!.case_id];
    ok(all(await fireTimers(rig, "queue")));
    assert.deepEqual([IDS.bo, IDS.cy].map(user => cases(rig, user).map(c => c.kind)), [["warn", "ban"], ["warn", "ban"]], "each step banned them");
    for (const [id, person] of [[bo, BO], [cy, CY]] as const) ok(await appealFrom(rig, id, person));

    // Bo: unbanned with /mod unban since. His strike's ban was replaced, and he has no ban to lift.
    ok(await rig.command("mod unban", { member: IDS.bo }));
    const undo = await press(rig, `moderation:sundo:${bo}`, cardOf(rig, bo));
    assert.equal(replyText(undo), UNBANNED);
    refused(await method(rig, "appeal", { case: bo, answer: "accept" }), UNBANNED);
    const window = await read(rig, "case", { case: bo });
    assert.deepEqual([window.can_accept, window.missing_line], [false, UNBANNED]);
    assert.equal(statusOf(rig, bo), "right");

    // Cy: Discord won't unban. Accept answers nothing, and tells Cy nothing.
    rig.refusals.set("unban", "Discord is not letting the bot unban that member");
    const accept = await acceptOnCard(rig, cy);
    assert.match(replyText(accept), /^Discord refused to unban Cy\./);
    const page = await method(rig, "appeal", { case: cy, answer: "accept" });
    refused(page, "Discord said no. Try again in a minute.");
    assert.deepEqual([...dms(accept), ...dms(page)], []);
    assert.deepEqual(cases(rig, IDS.cy).map(c => c.status), ["right", "right"], "the strike and its ban stand");
    assert.equal(appealOf(rig, cy)?.answer, undefined);
    // Once Discord lets it: unbanned, the strike gone, and told so.
    rig.refusals.delete("unban");
    const went = await acceptOnCard(rig, cy);
    assert.deepEqual(calls(went, "unban").map(call => call.args[1]), [IDS.cy], "one unban, not two");
    assert.deepEqual(cases(rig, IDS.cy).map(c => c.status), ["accepted", "accepted"]);
    assert.match(dms(went).join(""), /Good news.*The strike is gone\. You're unbanned\./);
  } finally { rig.close(); }
});

// ── Security ruling 54 (code review L2): the queued step timeout is its case's ──

test("54: a warn's step timeout camel said to wait on is its case's: undone before the queue runs, it is never set; set later, its case keeps it, so the strike's Undo lifts it; and it never cuts a longer timeout set since", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 1h" });
  try {
    decideWith(rig, {});
    const people = [newAccount(300, "Lee"), newAccount(300, "Max"), newAccount(300, "Sam")];
    rig.refusals.set("timeout", "slow down: too many moderation actions this minute");
    for (const person of people) ok(await rig.command("mod warn", { member: person.id, reason: "be kind" }));
    rig.refusals.delete("timeout");
    const [lee, max, sam] = people.map(person => lastCase(rig, person.id)) as [number, number, number];
    const queued = rig.query<{ data: string }>("select data from core_queue where module = 'moderation' and kind = 'timeout' order by id");
    assert.deepEqual(queued.map(row => (JSON.parse(row.data) as { case: number }).case), [lee, max, sam], "each queued with its case");

    assert.equal(replyText(await press(rig, `moderation:sundo:${lee}`, cardOf(rig, lee))), "Undone. The strike is gone.");
    TIMED_OUT.set(people[2]!.id, Date.now() + 7 * DAY);
    const ran = all(await fireTimers(rig, "queue"));
    assert.deepEqual(calls(ran, "timeout").map(call => call.args[1]), [people[1]!.id], "Lee's strike was undone, and Sam's week stays");
    const kept = cases(rig, people[1]!.id)[0]!.timed_out_until;
    assert.ok(kept > Date.now() + HOUR - 60_000 && kept <= Date.now() + HOUR, "Max's case keeps when it ends");
    const undo = await press(rig, `moderation:sundo:${max}`, cardOf(rig, max));
    assert.equal(replyText(undo), "Undone. The strike is gone. Their timeout is lifted too.");
    assert.deepEqual(calls(undo, "timeout").map(call => [call.args[1], call.args[2]]), [[people[1]!.id, null]]);
    assert.equal(statusOf(rig, sam), "right");
  } finally { rig.close(); }
});

// ── Code review M1: an appeal on a case undone since has nothing left to answer ──

test("M1: an appeal on a removal undone since leaves Appeals and its count, its window offers no answer and says it was undone, and Accept and Keep it are refused on the card and the page: no \"kept\" DM after the sorry one", options, async () => {
  const rig = await rigWith();
  try {
    const removal = await aiRemoval(rig, BO);
    decideWith(rig, {});
    ok(await appealFrom(rig, removal, BO));
    assert.equal((await rowsOf(rig, { view: "appeals" })).total, 1);
    ok(await method(rig, "undo", { case: removal }));
    assert.deepEqual(await rowsOf(rig, { view: "appeals" }), { rows: [], total: 0 }, "nothing left to answer");
    const window = await read(rig, "case", { case: removal });
    assert.deepEqual([window.can_answer, window.can_accept, window.stands_line], [false, false, "Undone by you."]);
    const words = "This case was undone, so the appeal has nothing left to answer.";
    const card = [await press(rig, `moderation:keep:${removal}`, appealCardOf(rig, removal), { modal: "moderation-answer", fields: { note: "" } }), await acceptOnCard(rig, removal)];
    for (const run of card) assert.equal(replyText(run), words);
    for (const answer of ["keep", "accept"]) refused(await method(rig, "appeal", { case: removal, answer }), words);
    assert.deepEqual(card.flatMap(dms), []);
    assert.equal(appealOf(rig, removal)?.answer, undefined);
    assert.equal(statusOf(rig, removal), "undone");
  } finally { rig.close(); }
});

// ── Code review M2: Remove it leaves nothing new in Needs a look ──

test("M2: Remove it on an Unsure flag, on the page or the card: its removal is the presser's right call as it is made, so Needs a look and its count go down by one, no new row asks for a Right call, and the rule learns once", options, async () => {
  const rig = await rigWith();
  try {
    const [page, card] = [await unsureFlag(rig, BO), await unsureFlag(rig, CY, "honestly you are kind of an idiot sometimes")];
    decideWith(rig, {});
    const nudge = () => (rig.query<{ value: string }>("select value from moderation_server where guild_id = ? and key = 'rule:respect'", GUILD).map(row => JSON.parse(row.value) as { nudge: number })[0]?.nudge ?? 0);
    const before = { open: (await read(rig, "overview")).open, nudge: nudge() };
    assert.equal(before.open, 2);
    ok(await method(rig, "answer", { case: page, answer: "remove" }));
    const once = nudge();
    assert.notEqual(once, before.nudge, "the rule learned");
    ok(await press(rig, `moderation:rm:${card}`, cardOf(rig, card)));
    for (const user of [IDS.bo, IDS.cy]) assert.deepEqual(cases(rig, user).map(c => [c.kind, c.status]), [["unsure", "right"], ["remove", "right"]]);
    assert.equal((await read(rig, "overview")).open, 0);
    assert.deepEqual(await rowsOf(rig, { view: "open" }), { rows: [], total: 0 });
    assert.equal(nudge() - once, once - before.nudge, "each Remove it taught the rule once");
  } finally { rig.close(); }
});

// ── Code review M4: Undo takes back what its window counted ──

test("M4: a removal merged onto Bo's card after Undo's window opened is left: the page's Undo takes back the cases its window counted and says one more was removed since; that one's own window counts the card as it is now (an old tab's Undo, with no count, and the card's take back all: page-acts' merged-card tests)", options, async () => {
  const rig = await rigWith();
  try {
    const first = await aiRemoval(rig, BO);
    const [row] = (await rowsOf(rig, { view: "open" })).rows;
    assert.deepEqual([row?.case_id, row?.undo_cases], [first, 1], "the window counts the card's one case");
    const window = await read(rig, "case", { case: first });
    assert.equal(window.undo_cases, 1);
    const second = await aiRemoval(rig, BO, RUDER);
    assert.equal(cases(rig).find(c => c.case_id === second)!.card_id, cardOf(rig, first), "merged onto the same card since");
    decideWith(rig, {});
    const undone = await method(rig, "undo", { case: first, cases: row!.undo_cases });
    ok(undone);
    assert.match(answerText(undone), / 1 more message was removed since\. It stays removed\.$/);
    assert.deepEqual([statusOf(rig, first), statusOf(rig, second)], ["undone", "open"]);
    assert.deepEqual(calls(undone, "send").filter(call => JSON.stringify(call.args[1]).includes(RUDER)), [], "the newer message stays removed");
    // The newer one's own window counts the card as it is now (both), and an Undo with that count takes back what is left.
    assert.equal((await read(rig, "case", { case: second })).undo_cases, 2);
    const rest = await method(rig, "undo", { case: second, cases: 2 });
    ok(rest);
    assert.doesNotMatch(answerText(rest), /since/);
    assert.equal(statusOf(rig, second), "undone");
  } finally { rig.close(); }
});

// ── Code review L1: the accepted appeal's DM says the timeout is lifted only when it was ──

test("L1: an accepted appeal on a removal whose step timed them out: lifted, the DM says so; lengthened by staff since, or refused by Discord, it says nothing of a timeout", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 10m" });
  try {
    const mika = newAccount(300, "Mika"), lee = newAccount(300, "Lee");
    const [bo, mi, le] = [await aiRemoval(rig, BO), await aiRemoval(rig, mika), await aiRemoval(rig, lee)];
    decideWith(rig, {});
    assert.ok([bo, mi, le].every(id => cases(rig).find(c => c.case_id === id)!.timed_out_until > Date.now()), "each strike's step timed them out");
    for (const [id, person] of [[bo, BO], [mi, mika], [le, lee]] as const) ok(await appealFrom(rig, id, person));
    ok(await rig.command("mod timeout", { member: mika.id, duration: "28d", reason: "worse since" }));
    const told = async (id: number) => {
      const run = await method(rig, "appeal", { case: id, answer: "accept" });
      ok(run);
      return dms(run).join("");
    };
    assert.match(await told(bo), /accepted your appeal\. Your timeout is lifted\./);
    assert.doesNotMatch(await told(mi), /timeout/, "Mika's 28 days stay, and the DM doesn't say otherwise");
    rig.refusals.set("timeout", "Discord won't let the bot time out that member: its app's highest role must be above the member's");
    assert.doesNotMatch(await told(le), /timeout/, "Discord refused the lift");
  } finally { rig.close(); }
});

// ── Code review L3: It's not a raid only for those who may lift the timeouts ──

test("L3: It's not a raid shows only to a viewer with Timeout Members (can_not); on a raid already over, the card's It's not a raid says it is over, whoever presses, before it asks for the permission", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 0; i < 12; i++) ok(await rig.member("join", { user: newAccount(1, `J${i}`) }));
    const [row] = rig.query<{ raid_id: number; card_id: string }>("select raid_id, card_id from moderation_raids where guild_id = ? and state = 'on'", GUILD);
    assert.ok(row, "raid mode is on");
    const kai = moderator(rig, "Kai", ["manageServer", "kick"]);
    assert.equal((await read(rig, "overview")).raid.can_not, true, "the owner's");
    const asKai = await asManager(rig, kai, "data", "overview", {});
    ok(asKai);
    assert.equal((asKai.outcome.result as { raid: { can_not: boolean } }).raid.can_not, false, "Kai has no Timeout Members");
    assert.equal(replyText(await press(rig, `moderation:raid:not:${row!.raid_id}`, row!.card_id, { user: kai })), "You need Discord's Timeout Members permission to lift timeouts from a card.");
    ok(await method(rig, "raid", { raid: String(row!.raid_id), what: "end" }));
    assert.equal(replyText(await press(rig, `moderation:raid:not:${row!.raid_id}`, row!.card_id, { user: kai })), `Ended by <@${IDS.ada}>.`);
  } finally { rig.close(); }
});

// ── Code review L4: an appeal whose ticket closed unanswered is the page's to answer ──

test("L4: an appeal ticket closed with no answer keeps its number and drops its channel, so Appeals offers Accept and Keep it and the page answers it", options, async () => {
  const rig = await rigWith(["moderation", "tickets"]);
  try {
    ok(await rig.command("ticket panel", {}, { channel: IDS.general }));
    decideWith(rig, {});
    ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
    const caseId = lastCase(rig, IDS.bo);
    ok(await appealFrom(rig, caseId, BO));
    const appeal = appealOf(rig, caseId)!;
    assert.ok(appeal.ticket && appeal.ticketChannel, "the appeal became a ticket");
    ok(await rig.command("ticket close", { reason: "talked it over" }, { channel: appeal.ticketChannel }));
    assert.deepEqual(appealOf(rig, caseId), JSON.parse(JSON.stringify({ ...appeal, ticketChannel: undefined })), "its number kept, its channel gone");
    const [row] = (await rowsOf(rig, { view: "appeals" })).rows;
    assert.deepEqual([row?.case_id, row?.can_answer, row?.can_accept, row?.ticket_id], [caseId, true, true, undefined]);
    ok(await method(rig, "appeal", { case: caseId, answer: "keep" }));
    assert.equal(appealOf(rig, caseId)?.answer, "kept");
  } finally { rig.close(); }
});

// ── Code review L5: "Undone of those" ──

test("L5: the tile beside \"Bot removals today\" is \"Undone of those\" and counts only today's bot removals undone since: a strike step's ban undone with its strike is no removal", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    const removal = await aiRemoval(rig, BO);
    decideWith(rig, {});
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "spam" }));
    const strike = lastCase(rig, IDS.cy);
    ok(all(await fireTimers(rig, "queue")));
    ok(await press(rig, `moderation:sundo:${strike}`, cardOf(rig, strike)));
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.kind, c.by_id, c.status]), [["warn", IDS.ada, "undone"], ["ban", "", "undone"]], "the bot's step ban, undone with it");
    ok(await method(rig, "undo", { case: removal }));
    const overview = await read(rig, "overview");
    assert.deepEqual([overview.removed, overview.undone], [1, 1]);
  } finally { rig.close(); }
});

// ── Code review L6: a new case's name is the member's own before "That member" ──

test("L6: Warn on the page for a member whose only case is a note (no name kept) names the new case by their member's name", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const lee = newAccount(300, "Lee");
    ok(await method(rig, "act", { member: lee.id, what: "note", note: "watch the links" }));
    // Lee's member as a live server gives it (the test host names only the event's person).
    const real = host.fetchMember!;
    host.fetchMember = async function (this: unknown, ...args: unknown[]) {
      const member = (await real.apply(this, args)) as Record<string, unknown> | null;
      return member && args[1] === lee.id ? { ...member, name: "Lee" } : member;
    };
    try {
      ok(await method(rig, "act", { member: lee.id, what: "warn", reason: "be kind" }));
    } finally { host.fetchMember = real; }
    assert.deepEqual(rig.query<{ kind: string; user_name: string }>("select kind, user_name from moderation_cases where guild_id = ? and user_id = ? order by case_id", GUILD, lee.id),
      [{ kind: "note", user_name: "" }, { kind: "warn", user_name: "Lee" }]);
  } finally { rig.close(); }
});

// ── Code review L10: I'm on it and It was a joke aren't one's own flag's either ──

test("L10: a Check on them flag about a moderator (from before they were staff): I'm on it and It was a joke are refused to them on the card and the page, and the page offers neither; another moderator's go through", options, async () => {
  const rig = await rigWith();
  try {
    const mo = newAccount(300, "Mo");
    decideWith(rig, { selfharm: 0.95 });
    ok(await message(rig, "i don't want to be here anymore honestly", { user: mo, id: snowflake() }));
    const flag = cases(rig, mo.id).at(-1)!;
    assert.equal(flag.kind, "safety");
    decideWith(rig, {});
    rig.roles.set(mo.id, new Set([MODERATOR]));
    rig.inServer.set(`${GUILD}:${mo.id}`, ["manageServer", "timeout", "kick", "ban", "manageMessages"]);
    const own = "You can't answer your own case.";
    for (const answer of ["onit", "joke"]) {
      assert.equal(replyText(await press(rig, `moderation:${answer}:${flag.case_id}`, flag.card_id, { user: mo })), own);
      refused(await asManager(rig, mo, "method", "answer", { case: flag.case_id, answer }), own);
    }
    const list = await asManager(rig, mo, "data", "cases", { view: "open" });
    ok(list);
    const [row] = (list.outcome.result as { rows: Array<Record<string, unknown>> }).rows;
    assert.deepEqual([row?.case_id, row?.can_onit, row?.can_joke], [flag.case_id, false, false]);
    const window = await asManager(rig, mo, "data", "case", { case: flag.case_id });
    ok(window);
    assert.deepEqual([(window.outcome.result as Record<string, unknown>).can_onit, (window.outcome.result as Record<string, unknown>).can_joke], [false, false]);
    assert.equal(statusOf(rig, flag.case_id), "open");
    ok(await method(rig, "answer", { case: flag.case_id, answer: "onit" }));
    assert.equal(statusOf(rig, flag.case_id), "onit", "the owner's I'm on it");
  } finally { rig.close(); }
});

// ── Code review L11: Remove a strike only while it counts ──

test("L11: History's Remove a strike from a stale card, on a strike undone since: nothing is removed or kept, Bo isn't told, and History is drawn again", options, async () => {
  const rig = await rigWith();
  try {
    const removal = await aiRemoval(rig, BO);
    decideWith(rig, {});
    const history = await rig.command("mod history", { member: IDS.bo });
    ok(history);
    ok(await method(rig, "undo", { case: removal }));
    rig.exec("delete from core_queue");
    const picked = await rig.click(`moderation:unstrike:${IDS.bo}`, { messageId: rig.lastMessageId(history), values: [String(removal)] });
    ok(picked);
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["remove"], "no unstrike case");
    assert.deepEqual(rig.query("select kind from core_queue where module = 'moderation'"), [], "no DM");
    assert.equal(rig.query<{ cleared: number }>("select cleared from moderation_cases where guild_id = ? and case_id = ?", GUILD, removal)[0]!.cleared, 0);
    assert.equal(calls(picked, "edit").length, 1, "History drawn again");
  } finally { rig.close(); }
});

// ── Code review L12: a role-order read Discord doesn't answer refuses in words, for every moderator ──

test("L12: a moderator's Undo, Remove it and Warn when Discord doesn't answer the member read for role order: refused \"Discord didn't answer. Try again in a minute.\" on the card and the page, and nothing is done", options, async () => {
  const rig = await rigWith();
  try {
    const flag = await unsureFlag(rig, CY);
    decideWith(rig, {});
    ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
    const timeout = lastCase(rig, IDS.bo);
    const mo = moderator(rig, "Mo", ["manageServer", "timeout", "kick", "ban", "manageMessages"]);
    const words = "Discord didn't answer. Try again in a minute.";
    const before = cases(rig);
    rig.refusals.set("fetchMember", "Discord is unavailable");
    const cards = [await press(rig, `moderation:sundo:${timeout}`, cardOf(rig, timeout), { user: mo }), await press(rig, `moderation:rm:${flag}`, cardOf(rig, flag), { user: mo })];
    for (const run of cards) assert.equal(replyText(run), words);
    for (const [name, args] of [["undo", { case: timeout }], ["answer", { case: flag, answer: "remove" }], ["act", { member: IDS.bo, what: "warn", reason: "x" }]] as const) {
      refused(await asManager(rig, mo, "method", name, args), words);
    }
    rig.refusals.delete("fetchMember");
    assert.deepEqual(cases(rig), before, "nothing done");
    assert.deepEqual(cards.flatMap(run => [...calls(run, "timeout"), ...calls(run, "deleteMessage")]), []);
  } finally { rig.close(); }
});

// ── Code review L14: a raid's removals are the raid's, not Needs a look's ──

test("L14: removals summed onto the raid's card stay out of Needs a look and its count (the raid block has them) and are in History; a member's removal outside the raid is listed as before", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
    for (const user of joiners) ok(await rig.member("join", { user }));
    for (const user of joiners.slice(0, 2)) ok(await message(rig, `join my server https://discord.gg/abc${user.name}`, { user, id: snowflake() }));
    const raiders = rig.query<{ case_id: number; notes: string }>("select case_id, notes from moderation_cases where guild_id = ? and kind = 'remove'", GUILD);
    assert.ok(raiders.length >= 1 && raiders.every(c => (JSON.parse(c.notes) as { raid?: boolean }).raid === true), "the raiders' removals are the raid's");
    const removal = await aiRemoval(rig, BO);
    const open = await rowsOf(rig, { view: "open" });
    assert.deepEqual([open.total, open.rows.map(row => row.case_id)], [1, [removal]]);
    assert.equal((await read(rig, "overview")).open, 1);
    const history = (await rowsOf(rig, { view: "all" })).rows.map(row => row.case_id);
    assert.ok(raiders.every(c => history.includes(c.case_id)), "History has them");
  } finally { rig.close(); }
});

// ── Code review ruling 22 (the lead's, after the final pictures): a timeout the bot's role can't lift ──

test("22: a staff timeout on a member the bot's role isn't above: no Undo and no Accept on the page, and the window says why; the card's and the page's press is refused in the lift's words; with the bot above them again, both are back", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (const id of [IDS.bo, IDS.cy]) ok(await rig.command("mod timeout", { member: id, duration: "1h", reason: "loud" }));
    const [bo, cy] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy)];
    ok(await appealFrom(rig, bo, BO));
    for (const id of [IDS.bo, IDS.cy]) rig.roles.set(id, new Set([MODERATOR]));
    rig.botRole = { id: "100000000000000099", name: "camel", position: 0 };
    rig.refusals.set("timeout", "Discord won't let the bot time out that member: its app's highest role must be above the member's");
    const words = (name: string) => `The bot's role isn't above ${name}, so it can't lift their timeout.`;
    const [boWindow, cyWindow] = [await read(rig, "case", { case: bo }), await read(rig, "case", { case: cy })];
    assert.deepEqual([boWindow.can_answer, boWindow.can_accept, boWindow.missing_line], [true, false, words("Bo")]);
    assert.deepEqual([cyWindow.can_undo, cyWindow.missing_line], [false, words("Cy")]);
    const [row] = (await rowsOf(rig, { view: "appeals" })).rows;
    assert.deepEqual([row?.case_id, row?.can_answer, row?.can_accept], [bo, true, false]);
    assert.equal(replyText(await acceptOnCard(rig, bo)), words("Bo"));
    refused(await method(rig, "appeal", { case: bo, answer: "accept" }), words("Bo"));
    assert.equal(replyText(await press(rig, `moderation:sundo:${cy}`, cardOf(rig, cy))), words("Cy"));
    refused(await method(rig, "undo", { case: cy }), words("Cy"));
    assert.deepEqual([statusOf(rig, bo), statusOf(rig, cy), appealOf(rig, bo)?.answer], ["right", "right", undefined], "nothing changed");
    rig.botRole = undefined;
    rig.refusals.delete("timeout");
    assert.equal((await read(rig, "case", { case: cy })).can_undo, true);
    assert.equal((await read(rig, "case", { case: bo })).can_accept, true);
  } finally {
    rig.botRole = undefined;
    rig.close();
  }
});

// ── The code review's nits taken ──

test("nits: a bot's member window offers no Warn (staffAct refuses a bot a strike); a person's does", options, async () => {
  const rig = await rigWith();
  try {
    const helper = newAccount(300, "Helper bot"), real = host.fetchMember!;
    host.fetchMember = async function (this: unknown, ...args: unknown[]) {
      const member = (await real.apply(this, args)) as Record<string, unknown> | null;
      return member && args[1] === helper.id ? { ...member, bot: true } : member;
    };
    try {
      assert.deepEqual([(await read(rig, "person", { member: helper.id })).can_warn, (await read(rig, "person", { member: IDS.bo })).can_warn], [false, true]);
    } finally { host.fetchMember = real; }
  } finally { rig.close(); }
});

// ── Code review M5: a raid's hold renewal never cuts or brings back a timeout staff set ──

test("M5: the raid's hold renewal renews only the holds still the raid's own: a held account Ada timed out for 28 days keeps it, one she let go stays free, the rest are held another hour", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
    for (const user of joiners) ok(await rig.member("join", { user }));
    const [row] = rig.query<{ held: string }>("select held from moderation_raids where guild_id = ? and state = 'on'", GUILD);
    const held = JSON.parse(row!.held) as string[];
    assert.ok(held.length >= 3, `held accounts (${held.length})`);
    ok(all(await fireTimers(rig, "queue")));
    assert.ok(held.every(user => (TIMED_OUT.get(user) ?? 0) > Date.now()), "each held for an hour");
    ok(await rig.command("mod timeout", { member: held[0]!, duration: "28d", reason: "a real troll" }));
    ok(await rig.command("mod timeout", { member: held[1]!, duration: "0", reason: "a friend" }));
    const troll = TIMED_OUT.get(held[0]!);
    ok(all(await fireTimers(rig, "raid:renew")));
    const renewed = all(await fireTimers(rig, "queue"));
    const set = calls(renewed, "timeout").map(call => call.args[1] as string);
    assert.deepEqual([...set].sort(), held.slice(2).sort(), "the raid's own holds, renewed");
    assert.equal(TIMED_OUT.get(held[0]!), troll, "Ada's 28 days stand");
    assert.equal(TIMED_OUT.has(held[1]!), false, "the one Ada let go stays free");
  } finally { rig.close(); }
});

// ── Security ruling 56: a timed-out moderator's lines on the page ──

test("56: a moderator Discord timed out (camel still calls him a manager) reads why the buttons are missing as his timeout, in the member window and the case window; one who simply lacks the permissions reads what he needs", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const troll = newAccount(300, "Troll");
    ok(await rig.command("mod timeout", { member: troll.id, duration: "1h", reason: "loud" }));
    const timeout = lastCase(rig, troll.id);
    const mo = moderator(rig, "Mo", ["view", "history"]), kai = moderator(rig, "Kai", ["manageServer"]);
    TIMED_OUT.set(mo.id, Date.now() + DAY);
    const timedOut = "You're timed out in this server, so you can't do that until it ends.";
    const line = async (person: Person, name: string, args: Record<string, unknown>) => {
      const run = await asManager(rig, person, "data", name, args);
      ok(run);
      return (run.outcome.result as { missing_line?: string }).missing_line;
    };
    assert.deepEqual([await line(mo, "person", { member: troll.id }), await line(mo, "case", { case: timeout })], [timedOut, timedOut]);
    assert.deepEqual([await line(kai, "person", { member: troll.id }), await line(kai, "case", { case: timeout })],
      ["You need Timeout Members, Kick Members and Ban Members to warn, time out, kick or ban.", "You need Timeout Members to lift a timeout."]);
  } finally { rig.close(); }
});

// ── Code review L7: the page's door says "timed out" whatever the masked list holds ──

test("L7: a timed-out moderator in a server where only channels' own rules give View Channel (Discord's answer holds nothing) is told at the page's door that he is timed out", options, async () => {
  const rig = await rigWith();
  try {
    const mo = moderator(rig, "Mo", []);
    TIMED_OUT.set(mo.id, Date.now() + DAY);
    refused(await asManager(rig, mo, "method", "act", { member: IDS.bo, what: "warn", reason: "x" }), "You're timed out in this server, so you can't do that until it ends.");
    TIMED_OUT.delete(mo.id);
    refused(await asManager(rig, mo, "method", "act", { member: IDS.bo, what: "warn", reason: "x" }), "You need Manage Server in this server to do that.");
  } finally { rig.close(); }
});

// ── Code review M6: a step's ban is its own member's, and a dropped one leaves its strike ──

test("M6: a strike's step ban Discord refuses for good leaves the strike with no ban; the server's next case (Cy's warn, under the same number) is never claimed by the strike's Undo, nor is a number kept from before", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    decideWith(rig, {});
    ok(await rig.command("mod warn", { member: IDS.bo, reason: "spam" }));
    const strike = lastCase(rig, IDS.bo);
    rig.refusals.set("ban", BOT_BELOW);
    const stepped = all(await fireTimers(rig, "queue"));
    assert.equal(calls(stepped, "ban").length, 1, "the step's ban was asked for");
    rig.refusals.delete("ban");
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["warn"], "the refused ban's case is gone");
    assert.equal(notesOf(rig, strike).ban, undefined, "and its number left the strike");
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "be kind" }));
    const reused = lastCase(rig, IDS.cy);
    assert.equal(reused, strike + 1, "Cy's warn took the dropped case's number");

    // A strike that still keeps that number (written before this fix): Cy's warn is no ban of Bo's.
    rig.exec("update moderation_cases set notes = ? where guild_id = ? and case_id = ?", JSON.stringify({ ...notesOf(rig, strike), ban: reused }), GUILD, strike);
    const mo = moderator(rig, "Mo", ["manageServer", "timeout", "kick"]);
    const window = await asManager(rig, mo, "data", "case", { case: strike });
    ok(window);
    assert.equal((window.outcome.result as { can_undo: boolean }).can_undo, true, "no Ban Members asked for a ban that isn't Bo's");
    const undone = await press(rig, `moderation:sundo:${strike}`, cardOf(rig, strike), { user: mo });
    assert.equal(replyText(undone), "Undone. The strike is gone.");
    assert.deepEqual(calls(undone, "unban"), []);
    assert.deepEqual([statusOf(rig, strike), statusOf(rig, reused)], ["undone", "right"], "Cy's warn still counts");
  } finally { rig.close(); }
});

// ── The fresh check of the last fixes (security-mod5.md), ruling 57: a step's ban kept on its own appeal stays, so its strike is never accepted while banned ──

const KEPT_CARD = "The ban's appeal was kept, so the ban stays. Unban with /unban.";
const KEPT_PAGE = "The ban's appeal was kept, so the ban stays. Unban them in Discord.";
const KEPT_LINE = "The ban's appeal was kept, so the ban stays. Unban with /unban in Discord.";

test("57: a strike whose step banned Bo, both appealed, Keep it on the ban's: Accept on the strike is refused on the card and the page before anything changes (no unban, no DM, both cases as they were, Check my appeal still waits); Appeals and the window offer no Accept, and the window names the ban", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = ban" });
  try {
    decideWith(rig, {});
    ok(await rig.command("mod warn", { member: IDS.bo, reason: "spam" }));
    ok(all(await fireTimers(rig, "queue")));
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["warn", "ban"], "the step banned him");
    const [strike, ban] = cases(rig, IDS.bo).map(c => c.case_id) as [number, number];
    for (const id of [strike, ban]) ok(await appealFrom(rig, id, BO));
    ok(await method(rig, "appeal", { case: ban, answer: "keep" }));
    assert.equal(statusOf(rig, ban), "kept");

    const window = await read(rig, "case", { case: strike });
    assert.deepEqual([window.can_answer, window.can_accept, window.missing_line], [true, false, KEPT_LINE]);
    const [row] = (await rowsOf(rig, { view: "appeals" })).rows.filter(found => found.case_id === strike);
    assert.deepEqual([row?.can_answer, row?.can_accept], [true, false]);

    const card = await acceptOnCard(rig, strike);
    assert.equal(replyText(card), KEPT_CARD);
    const page = await method(rig, "appeal", { case: strike, answer: "accept" });
    refused(page, KEPT_PAGE);
    assert.deepEqual([card, page].flatMap(run => [...calls(run, "unban"), ...calls(run, "dm")]), [], "nothing lifted or sent");
    assert.deepEqual([statusOf(rig, strike), statusOf(rig, ban), appealOf(rig, strike)?.answer], ["right", "kept", undefined]);
    assert.equal(replyText(await checkAppeal(rig, strike, BO)), "Staff haven't answered yet. Check again later.");
  } finally { rig.close(); }
});

// ── Ruling 58: a timed ban's end lifts that ban only ──

/** A moderator's action in Discord itself, as its audit log entry reaches the bot (Ada's). */
const audit = (rig: TemplateRig, entry: Record<string, unknown>) => send(rig, {
  kind: "audit", guild: GUILD, channel: null, user: { id: IDS.ada, name: "" }, entry: { id: snowflake(), type: 0, user: IDS.ada, reason: null, at: Date.now(), ...entry },
});

test("58: a 7-day ban lifted early in Discord's Bans list, then a ban for good there: the 7 days' timer lifts nothing and writes no case, so the newer ban stays; a timer set before timers carried their case unbans as before", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam", for: "7" }));
    const ban = lastCase(rig, IDS.bo);
    const timer = (user: string) => JSON.parse(rig.query<{ data: string }>("select data from core_timers where module = 'moderation' and kind = 'unban' and key = ?", user)[0]!.data) as { case?: number };
    assert.equal(timer(IDS.bo).case, ban, "the timer carries its ban's case");
    await audit(rig, { action: "unban", target: IDS.bo });
    await audit(rig, { action: "ban", target: IDS.bo, reason: "back and spamming" });
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["ban", "discord-unban", "discord-ban"]);
    const fired = all(await fireTimers(rig, "unban"));
    ok(fired);
    assert.deepEqual(calls(fired, "unban"), [], "the newer ban stays");
    assert.deepEqual(cases(rig, IDS.bo).map(c => c.kind), ["ban", "discord-unban", "discord-ban"], "and no case is written");

    // A timer from before (its data the name alone) still ends its ban.
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam", for: "1" }));
    rig.exec("update core_timers set data = ? where module = 'moderation' and kind = 'unban' and key = ?", JSON.stringify({ name: "Cy" }), IDS.cy);
    const old = all(await fireTimers(rig, "unban"));
    assert.deepEqual(calls(old, "unban").map(call => call.args[1]), [IDS.cy]);
    assert.deepEqual(cases(rig, IDS.cy).map(c => [c.kind, c.by_id]), [["ban", IDS.ada], ["unban", ""]]);
  } finally { rig.close(); }
});

// ── Ruling 59: no "you can join again" while a ban stands, and no "unban them" for someone who isn't banned ──

test("59: a kick's accepted appeal tells Bo he can join again only while no ban of his stands: banned since, Check my appeal leaves it out; unbanned again, it says it", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod kick", { member: IDS.bo, reason: "spam" }));
    const kick = lastCase(rig, IDS.bo);
    ok(await appealFrom(rig, kick, BO));
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "back and spamming" }));
    // Banned, he isn't in the server (the member's words read it: ruling 68).
    rig.inServer.set(`${GUILD}:${IDS.bo}`, null);
    ok(await acceptOnCard(rig, kick));
    assert.equal(appealOf(rig, kick)?.answer, "accepted");
    // Ruling 63: nor "Good news" (its own test is below); rulings 69 and 74: a kick can't be taken back, so it was on their record.
    assert.equal(replyText(await checkAppeal(rig, kick, BO)), "The staff of **Test server** looked at your appeal and took back the kick on your record. You're still banned from **Test server**.");
    ok(await rig.command("mod unban", { member: IDS.bo }));
    assert.equal(replyText(await checkAppeal(rig, kick, BO)), "**Good news.** The staff of **Test server** accepted your appeal. You can join again with an invite.");
  } finally { rig.close(); }
});

test("59 and the lead's addition: a ban an unban replaced is never refused with \"unban them\": a 1-day ban that ran out says the ban already ended, one Kai lifted in Discord says they were unbanned since, on the card's Undo, the page's Undo and the case window; nothing is lifted, marked or sent (Accept on such a ban's appeal closes it: ruling 71's test)", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam", for: "1" }));
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam" }));
    const [bo, cy] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy)];
    ok(all(await fireTimers(rig, "unban")));
    await audit(rig, { action: "unban", target: IDS.cy, user: newAccount(300, "Kai").id });
    assert.deepEqual([IDS.bo, IDS.cy].map(user => cases(rig, user).map(c => c.kind)), [["ban", "unban"], ["ban", "discord-unban"]]);
    for (const [id, words] of [[bo, ENDED], [cy, UNBANNED]] as const) {
      const card = await press(rig, `moderation:sundo:${id}`, cardOf(rig, id));
      assert.equal(replyText(card), words, `case ${id}`);
      const page = await method(rig, "undo", { case: id });
      refused(page, words);
      const window = await read(rig, "case", { case: id });
      assert.deepEqual([window.can_undo, window.missing_line], [false, words], `case ${id}`);
      assert.deepEqual([card, page].flatMap(run => [...calls(run, "unban"), ...calls(run, "dm")]), [], `case ${id}`);
      assert.equal(statusOf(rig, id), "right", `case ${id}`);
    }
  } finally { rig.close(); }
});

// ── The re-check of the four fixes (security-mod6.md), ruling 62: an accepted ban's answer never says "You're unbanned" to someone banned again ──

test("62: a ban's appeal accepted, then banned again before reading it (Bo with /mod ban, Cy in Discord): Check my appeal says nothing of being unbanned or joining again; unbanned once more, it does", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (const person of [BO, CY]) ok(await rig.command("mod ban", { member: person.id, reason: "spam" }));
    const [bo, cy] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy)];
    for (const [id, person] of [[bo, BO], [cy, CY]] as const) {
      ok(await appealFrom(rig, id, person));
      ok(await acceptOnCard(rig, id));
      assert.deepEqual([statusOf(rig, id), appealOf(rig, id)?.answer], ["accepted", "accepted"], `case ${id}`);
    }
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "back and spamming" }));
    await audit(rig, { action: "ban", target: IDS.cy, reason: "I don't agree" });
    for (const user of [IDS.bo, IDS.cy]) rig.inServer.set(`${GUILD}:${user}`, null);
    assert.deepEqual([IDS.bo, IDS.cy].map(user => cases(rig, user).map(c => c.kind)), [["ban", "ban"], ["ban", "discord-ban"]]);
    // And, ruling 63, never "Good news": what was taken back, and that they were banned since.
    for (const [id, person] of [[bo, BO], [cy, CY]] as const) {
      assert.equal(replyText(await checkAppeal(rig, id, person)), "The staff of **Test server** looked at your appeal and took back the ban. You've been banned from **Test server** again since.", `case ${id}`);
    }
    ok(await rig.command("mod unban", { member: IDS.bo }));
    assert.equal(replyText(await checkAppeal(rig, bo, BO)), "**Good news.** The staff of **Test server** accepted your appeal. You're unbanned. You can join again with an invite.");
  } finally { rig.close(); }
});

// ── Ruling 63: an accepted appeal while a ban of theirs stands is never "Good news" ──

const STILL_BANNED = (what: string) => `The staff of **Test server** looked at your appeal and took back ${what}. You're still banned from **Test server**.`;
/** Rulings 69 and 74: what can't be taken back (a kick, a timeout that wasn't lifted) was taken back on their record, never "accepted". */
const ON_RECORD_BANNED = (what: string) => `The staff of **Test server** looked at your appeal and took back ${what} on your record. You're still banned from **Test server**.`;

test("63: while a ban of theirs stands, an accepted appeal says what was taken back and that they're still banned, never \"Good news\" or \"join again\": Bo's kick (Check my appeal) and Cy's strike (the page's Accept: its DM, and Check my appeal)", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod kick", { member: IDS.bo, reason: "spam" }));
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "spam" }));
    const [kick, strike] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy)];
    ok(await appealFrom(rig, kick, BO));
    ok(await appealFrom(rig, strike, CY));
    for (const person of [BO, CY]) {
      ok(await rig.command("mod ban", { member: person.id, reason: "back and spamming" }));
      rig.inServer.set(`${GUILD}:${person.id}`, null);
    }

    const card = await acceptOnCard(rig, kick);
    ok(card);
    assert.deepEqual(dms(card), [], "a kick's answer waits for Check my appeal");
    assert.equal(replyText(await checkAppeal(rig, kick, BO)), ON_RECORD_BANNED("the kick"));

    const page = await method(rig, "appeal", { case: strike, answer: "accept" });
    ok(page);
    assert.equal(answerText(page), "Accepted. Told them by DM.");
    assert.deepEqual(calls(page, "dm").map(call => call.args[1]), [STILL_BANNED("the strike")]);
    assert.equal(statusOf(rig, strike), "accepted");
    assert.equal(replyText(await checkAppeal(rig, strike, CY)), STILL_BANNED("the strike"));
  } finally { rig.close(); }
});

// ── Ruling 64: Accept on a timed ban's appeal ends its timer, as Undo does ──

test("64: Accept on a 7-day ban's appeal, on the card (Bo) and the page (Cy), ends its unban timer as Undo does: the member window says \"Not in the server.\", not \"Banned for\", and the timer's time lifts nothing and writes no case", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const timers = (user: string) => rig.query<{ n: number }>("select count(*) as n from core_timers where module = 'moderation' and kind = 'unban' and key = ?", user)[0]!.n;
    for (const person of [BO, CY]) {
      ok(await rig.command("mod ban", { member: person.id, reason: "spam", for: "7" }));
      rig.inServer.set(`${GUILD}:${person.id}`, null);
    }
    const [bo, cy] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy)];
    for (const [id, person] of [[bo, BO], [cy, CY]] as const) ok(await appealFrom(rig, id, person));
    assert.deepEqual([timers(IDS.bo), timers(IDS.cy)], [1, 1]);
    assert.match((await read(rig, "person", { member: IDS.bo })).now_line, /^Banned for /);

    ok(await acceptOnCard(rig, bo));
    ok(await method(rig, "appeal", { case: cy, answer: "accept" }));
    assert.deepEqual([statusOf(rig, bo), statusOf(rig, cy)], ["accepted", "accepted"]);
    assert.deepEqual([timers(IDS.bo), timers(IDS.cy)], [0, 0], "no unban timer left");
    for (const user of [IDS.bo, IDS.cy]) assert.equal((await read(rig, "person", { member: user })).now_line, "Not in the server.", user);
    const fired = all(await fireTimers(rig, "unban"));
    assert.deepEqual(calls(fired, "unban"), []);
    assert.deepEqual([IDS.bo, IDS.cy].map(user => cases(rig, user).map(c => c.kind)), [["ban"], ["ban"]], "and no case is written");
  } finally { rig.close(); }
});

// ── Ruling 66: the page's Accept line for a kick follows the member's words ──

const KICK_LINE = "Being kicked can't be taken back, so this only marks it.";

test("66: the page's Accept line for a kick says a ban of theirs stands and they stay banned while one does (Bo, banned since), on the Appeals row and the case window, as his answer says; with none (Cy, and Bo once unbanned in Discord), that they can join again", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (const person of [BO, CY]) ok(await rig.command("mod kick", { member: person.id, reason: "spam" }));
    const [bo, cy] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy)];
    for (const [id, person] of [[bo, BO], [cy, CY]] as const) ok(await appealFrom(rig, id, person));
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "back and spamming" }));
    const stays = `${KICK_LINE} A ban of theirs stands, so they stay banned. Bo sees it when they press Check my appeal.`;
    const again = (name: string) => `${KICK_LINE} They can join again with an invite. ${name} sees it when they press Check my appeal.`;
    const rowLines = async () => {
      const { rows } = await rowsOf(rig, { view: "appeals" });
      return [bo, cy].map(id => rows.find(row => row.case_id === id)?.accept_line);
    };
    assert.deepEqual(await rowLines(), [stays, again("Cy")]);
    assert.equal((await read(rig, "case", { case: bo })).accept_line, stays);
    await audit(rig, { action: "unban", target: IDS.bo });
    assert.deepEqual(await rowLines(), [again("Bo"), again("Cy")]);
    assert.equal((await read(rig, "case", { case: bo })).accept_line, again("Bo"));
  } finally { rig.close(); }
});

// ── Ruling 67: "Where it stands" on a waiting appeal says when they were unbanned another way ──

test("67: a ban's case whose appeal waits says where it stands as what happened, not \"Appealed …\", once they were unbanned since: Bo by Kai in Discord, Cy at his 1-day ban's end; a ban a newer ban replaced (Mo) still says when it was appealed", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam", for: "1" }));
    ok(await rig.command("mod ban", { member: mo.id, reason: "spam" }));
    const [bo, cy, old] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy), lastCase(rig, mo.id)];
    for (const [id, person] of [[bo, BO], [cy, CY], [old, mo]] as const) ok(await appealFrom(rig, id, person));
    const standsOf = async (id: number) => (await read(rig, "case", { case: id })).stands_line;
    for (const id of [bo, cy, old]) assert.match(await standsOf(id), /^Appealed (just now|\d+ minutes? ago)\.$/, `case ${id}`);

    await audit(rig, { action: "unban", target: IDS.bo, user: newAccount(300, "Kai").id });
    ok(all(await fireTimers(rig, "unban")));
    ok(await rig.command("mod ban", { member: mo.id, reason: "spam again" }));
    assert.equal(await standsOf(bo), "They're unbanned now.");
    assert.equal(await standsOf(cy), "The ban's time ran out.");
    assert.match(await standsOf(old), /^Appealed (just now|\d+ minutes? ago)\.$/);
    // Bo's and Cy's appeals are closed by Accept (ruling 71's test); Mo's has none, and why is said below it (ruling 53).
    for (const [id, accept, line] of [[bo, true, undefined], [cy, true, undefined], [old, false, REPLACED_LINE]] as const) {
      const window = await read(rig, "case", { case: id });
      assert.deepEqual([window.can_accept, window.missing_line], [accept, line], `case ${id}`);
    }
  } finally { rig.close(); }
});

// ── The re-check of 62 to 67 (security-mod7.md), ruling 68: a member who is in the server isn't banned ──

const GOOD_NEWS_STRIKE = "**Good news.** The staff of **Test server** accepted your appeal. The strike is gone.";

test("68: a 1-day ban that ended on a bot from before version 20 (no case for its end), Bo and Cy back in the server: a strike's accepted appeal is \"Good news\" on the card (Bo) and the page (Cy), never \"still banned\"; the member is read once, only to clear it, so Mo, whose read fails, is still told he's banned", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    const strikes: number[] = [];
    for (const person of [BO, CY, mo]) {
      ok(await rig.command("mod ban", { member: person.id, reason: "spam", for: "1" }));
      // Its day ended on the old bot: it unbanned them and wrote no case, so no timer and no unban are left.
      rig.exec("delete from core_timers where module = 'moderation' and kind = 'unban' and key = ?", person.id);
      ok(await rig.command("mod warn", { member: person.id, reason: "spam again" }));
      strikes.push(lastCase(rig, person.id));
      ok(await appealFrom(rig, strikes.at(-1)!, person));
      assert.deepEqual(cases(rig, person.id).map(c => [c.kind, c.status]), [["ban", "right"], ["warn", "right"]], person.name);
    }
    const [bo, cy, old] = strikes as [number, number, number];
    const reads = (run: Run, user: string) => calls(run, "fetchMember").filter(call => call.args[1] === user).length;

    const card = await acceptOnCard(rig, bo);
    assert.deepEqual(calls(card, "dm").map(call => call.args[1]), [GOOD_NEWS_STRIKE]);
    assert.equal(reads(card, IDS.bo), 1, "Bo is read once");
    const page = await method(rig, "appeal", { case: cy, answer: "accept" });
    assert.equal(answerText(page), "Accepted. Told them by DM.");
    assert.deepEqual(calls(page, "dm").map(call => call.args[1]), [GOOD_NEWS_STRIKE]);
    assert.equal(reads(page, IDS.cy), 1, "Cy is read once");

    // A read Discord doesn't answer never clears it: the words stay those of a ban that stands.
    rig.refusals.set(`fetchMember:${mo.id}`, "Discord is having trouble");
    const failed = await method(rig, "appeal", { case: old, answer: "accept" });
    assert.equal(answerText(failed), "Accepted. Told them by DM.");
    assert.deepEqual(calls(failed, "dm").map(call => call.args[1]), [STILL_BANNED("the strike")]);
    assert.deepEqual([bo, cy, old].map(id => statusOf(rig, id)), ["accepted", "accepted", "accepted"]);
  } finally { rig.close(); }
});

// ── Ruling 69: the banned member's answer names only what was taken back ──

test("69: while a ban of theirs stands, an accepted appeal names only what was taken back: Bo's kick was taken back on his record (Check my appeal: ruling 74's words), so was Cy's staff timeout that ended before the answer (the page), and Mo's, lifted by the answer, says the timeout was taken back (the card)", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    ok(await rig.command("mod kick", { member: IDS.bo, reason: "spam" }));
    for (const person of [CY, mo]) ok(await rig.command("mod timeout", { member: person.id, duration: "1h", reason: "loud" }));
    const [kick, ended, lifted] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy), lastCase(rig, mo.id)];
    for (const [id, person] of [[kick, BO], [ended, CY], [lifted, mo]] as const) ok(await appealFrom(rig, id, person));
    rig.exec("update moderation_cases set timed_out_until = ? where guild_id = ? and case_id = ?", Date.now() - 60_000, GUILD, ended);
    for (const person of [BO, CY, mo]) {
      ok(await rig.command("mod ban", { member: person.id, reason: "back and spamming" }));
      rig.inServer.set(`${GUILD}:${person.id}`, null);
    }

    ok(await acceptOnCard(rig, kick));
    assert.equal(replyText(await checkAppeal(rig, kick, BO)), ON_RECORD_BANNED("the kick"));
    const page = await method(rig, "appeal", { case: ended, answer: "accept" });
    assert.equal(answerText(page), "Accepted. Told them by DM.");
    assert.deepEqual(calls(page, "dm").map(call => call.args[1]), [ON_RECORD_BANNED("the timeout")]);
    const card = await acceptOnCard(rig, lifted);
    assert.ok(calls(card, "timeout").some(call => call.args[1] === mo.id), "the answer lifted Mo's timeout");
    assert.deepEqual(calls(card, "dm").map(call => call.args[1]), [STILL_BANNED("the timeout")]);
    assert.deepEqual([kick, ended, lifted].map(id => statusOf(rig, id)), ["accepted", "accepted", "accepted"]);
  } finally { rig.close(); }
});

// ── Ruling 70: Keep it on a ban's appeal after an unban keeps nothing ──

const NOTHING_TO_KEEP = "They're unbanned now, so there's nothing to keep.";
/** Keep it on an appeal card: its form, with no note. */
const keepOnCard = (rig: TemplateRig, id: number) => press(rig, `moderation:keep:${id}`, appealCardOf(rig, id), { modal: "moderation-answer", fields: { note: "" } });

test("70: Keep it on a ban's appeal once they were unbanned (Bo by Kai in Discord, Cy at his 1-day ban's end) is refused on the card and the page before anything changes, and no answer reaches them (Check my appeal still waits); a ban a newer ban replaced (Mo) can still be kept", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam", for: "1" }));
    ok(await rig.command("mod ban", { member: mo.id, reason: "spam" }));
    const [bo, cy, old] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy), lastCase(rig, mo.id)];
    for (const [id, person] of [[bo, BO], [cy, CY], [old, mo]] as const) ok(await appealFrom(rig, id, person));
    await audit(rig, { action: "unban", target: IDS.bo, user: newAccount(300, "Kai").id });
    ok(all(await fireTimers(rig, "unban")));
    ok(await rig.command("mod ban", { member: mo.id, reason: "spam again" }));
    assert.deepEqual([IDS.bo, IDS.cy, mo.id].map(user => cases(rig, user).map(c => c.kind)), [["ban", "discord-unban"], ["ban", "unban"], ["ban", "ban"]]);

    for (const [id, person] of [[bo, BO], [cy, CY]] as const) {
      const card = await keepOnCard(rig, id);
      assert.equal(replyText(card), NOTHING_TO_KEEP, `case ${id}`);
      const page = await method(rig, "appeal", { case: id, answer: "keep" });
      refused(page, NOTHING_TO_KEEP);
      assert.deepEqual([card, page].flatMap(run => calls(run, "dm")), [], `case ${id}`);
      assert.deepEqual([statusOf(rig, id), appealOf(rig, id)?.answer], ["right", undefined], `case ${id}`);
      assert.equal(replyText(await checkAppeal(rig, id, person)), "Staff haven't answered yet. Check again later.", `case ${id}`);
    }
    const kept = await method(rig, "appeal", { case: old, answer: "keep" });
    assert.equal(answerText(kept), "Kept. They'll see it when they press Check my appeal.");
    assert.equal(statusOf(rig, old), "kept");
  } finally { rig.close(); }
});

// ── After builder O (86d130fe), ruling 71: a ban's appeal after an unban is closed by Accept ──

const CLOSES_UNBANNED = "They were unbanned since, so this closes the appeal.";
const CLOSES_ENDED = "The ban already ended, so this closes the appeal.";
const GOOD_NEWS_BAN = "**Good news.** The staff of **Test server** accepted your appeal. You're unbanned. You can join again with an invite.";

test("71: a ban's appeal once they were unbanned (Bo by Kai in Discord, Cy at his 1-day ban's end) is closed by Accept on the card (Bo) and the page (Cy): nothing is lifted or sent, it is accepted, staff read they were unbanned since, and Check my appeal says they're unbanned; it still takes Ban Members, Keep it stays refused, and a ban a newer ban replaced (Mo) keeps ruling 53's refusal", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
    ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam", for: "1" }));
    ok(await rig.command("mod ban", { member: mo.id, reason: "spam" }));
    const [bo, cy, old] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy), lastCase(rig, mo.id)];
    for (const [id, person] of [[bo, BO], [cy, CY], [old, mo]] as const) ok(await appealFrom(rig, id, person));
    await audit(rig, { action: "unban", target: IDS.bo, user: newAccount(300, "Kai").id });
    ok(all(await fireTimers(rig, "unban")));
    ok(await rig.command("mod ban", { member: mo.id, reason: "spam again" }));
    assert.deepEqual([IDS.bo, IDS.cy, mo.id].map(user => cases(rig, user).map(c => c.kind)), [["ban", "discord-unban"], ["ban", "unban"], ["ban", "ban"]]);

    // The page offers Accept, and its window says it closes the appeal.
    for (const [id, closes, name] of [[bo, CLOSES_UNBANNED, "Bo"], [cy, CLOSES_ENDED, "Cy"]] as const) {
      const window = await read(rig, "case", { case: id });
      assert.deepEqual([window.can_accept, window.accept_line, window.missing_line], [true, `${closes} ${name} sees it when they press Check my appeal.`, undefined], `case ${id}`);
    }
    const appeals = async () => (await rowsOf(rig, { view: "appeals" })).rows;
    const listed = await appeals();
    assert.deepEqual([bo, cy, old].map(id => listed.find(row => row.case_id === id)?.can_accept), [true, true, false]);
    // A ban's case still takes Ban Members, as every ban's Accept does.
    const kai = moderator(rig, "Kai", ["manageServer", "timeout", "kick"]);
    const window = await asManager(rig, kai, "data", "case", { case: bo });
    ok(window);
    const shown = window.outcome.result as Record<string, unknown>;
    assert.deepEqual([shown.can_accept, shown.missing_line], [false, "You need Ban Members to answer a ban's appeal."]);
    assert.equal(replyText(await acceptOnCard(rig, bo, { user: kai })), NEEDS_BAN);
    refused(await asManager(rig, kai, "method", "appeal", { case: bo, answer: "accept" }), "You need Ban Members in this server to do that.");
    // Keep it is still refused (ruling 70): there's nothing to keep.
    assert.equal(replyText(await keepOnCard(rig, bo)), NOTHING_TO_KEEP);

    const card = await acceptOnCard(rig, bo);
    assert.equal(replyText(card), `Accepted by <@${IDS.ada}>. ${CLOSES_UNBANNED} They'll see it when they press Check my appeal.`);
    const page = await method(rig, "appeal", { case: cy, answer: "accept" });
    assert.equal(answerText(page), `Accepted. ${CLOSES_ENDED} They'll see it when they press Check my appeal.`);
    assert.deepEqual([card, page].flatMap(run => [...calls(run, "unban"), ...calls(run, "dm")]), [], "nothing is lifted, and nothing sent");
    for (const [id, person] of [[bo, BO], [cy, CY]] as const) {
      assert.deepEqual([statusOf(rig, id), appealOf(rig, id)?.answer], ["accepted", "accepted"], `case ${id}`);
      assert.equal(replyText(await checkAppeal(rig, id, person)), GOOD_NEWS_BAN, `case ${id}`);
    }
    // Answered, they leave Appeals: none waits for good.
    assert.deepEqual((await appeals()).map(row => row.case_id).filter(id => id === bo || id === cy), []);

    // Mo's ban was replaced by a newer ban: Accept is refused as before, on the card and the page, and nothing changes.
    assert.equal(replyText(await acceptOnCard(rig, old)), REPLACED_CARD);
    refused(await method(rig, "appeal", { case: old, answer: "accept" }), REPLACED_PAGE);
    assert.deepEqual([statusOf(rig, old), appealOf(rig, old)?.answer], ["right", undefined]);
    assert.equal(replyText(await checkAppeal(rig, old, mo)), "Staff haven't answered yet. Check again later.");
  } finally { rig.close(); }
});

// ── The re-check of 68 to 70 (security-mod8.md), ruling 73: the member's words follow the lift, not the intent ──

test("73: an accepted timeout's appeal whose lift Discord answers \"Unknown Member\" (they aren't in the server) never says the timeout was lifted: Bo (the card) and Cy (the page), banned since, read it was taken back on their record (ruling 74's words) and they're still banned; Mo, who left, reads \"Good news\" and nothing of a timeout", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    for (const person of [BO, CY, mo]) ok(await rig.command("mod timeout", { member: person.id, duration: "1h", reason: "loud" }));
    const [bo, cy, left] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy), lastCase(rig, mo.id)];
    for (const [id, person] of [[bo, BO], [cy, CY], [left, mo]] as const) ok(await appealFrom(rig, id, person));
    for (const person of [BO, CY]) ok(await rig.command("mod ban", { member: person.id, reason: "back and spamming" }));
    // None of them is in the server, so Discord lifts nothing: it answers that they aren't a member.
    for (const person of [BO, CY, mo]) {
      rig.inServer.set(`${GUILD}:${person.id}`, null);
      rig.refusals.set(`timeout:${person.id}`, "Unknown Member");
    }

    const card = await acceptOnCard(rig, bo);
    assert.ok(calls(card, "timeout").some(call => call.args[1] === IDS.bo), "the lift was tried");
    assert.deepEqual(calls(card, "dm").map(call => call.args[1]), [ON_RECORD_BANNED("the timeout")]);
    const page = await method(rig, "appeal", { case: cy, answer: "accept" });
    assert.equal(answerText(page), "Accepted. Told them by DM.");
    assert.deepEqual(calls(page, "dm").map(call => call.args[1]), [ON_RECORD_BANNED("the timeout")]);
    const gone = await acceptOnCard(rig, left);
    assert.deepEqual(calls(gone, "dm").map(call => call.args[1]), ["**Good news.** The staff of **Test server** accepted your appeal."]);
    assert.deepEqual([bo, cy, left].map(id => statusOf(rig, id)), ["accepted", "accepted", "accepted"]);
  } finally { rig.close(); }
});

// ── Ruling 74: a banned member is never told "accepted" ──

test("74: while a ban of theirs stands, no answer says \"accepted\": Bo's kick (the card, then Check my appeal) and Cy's staff timeout that ended (the page's DM) were taken back on their record, Mo's strike (the page's DM, then Check my appeal) was taken back; each says they're still banned, never \"Good news\" or \"join again\"", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const mo = newAccount(300, "Mo");
    ok(await rig.command("mod kick", { member: IDS.bo, reason: "spam" }));
    ok(await rig.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "loud" }));
    ok(await rig.command("mod warn", { member: mo.id, reason: "spam" }));
    const [kick, ended, strike] = [lastCase(rig, IDS.bo), lastCase(rig, IDS.cy), lastCase(rig, mo.id)];
    for (const [id, person] of [[kick, BO], [ended, CY], [strike, mo]] as const) ok(await appealFrom(rig, id, person));
    rig.exec("update moderation_cases set timed_out_until = ? where guild_id = ? and case_id = ?", Date.now() - 60_000, GUILD, ended);
    for (const person of [BO, CY, mo]) {
      ok(await rig.command("mod ban", { member: person.id, reason: "back and spamming" }));
      rig.inServer.set(`${GUILD}:${person.id}`, null);
    }

    const card = await acceptOnCard(rig, kick);
    assert.deepEqual(dms(card), [], "a kick's answer waits for Check my appeal");
    const page = [await method(rig, "appeal", { case: ended, answer: "accept" }), await method(rig, "appeal", { case: strike, answer: "accept" })];
    for (const run of page) assert.equal(answerText(run), "Accepted. Told them by DM.");
    const words = [replyText(await checkAppeal(rig, kick, BO)), ...page.flatMap(run => calls(run, "dm").map(call => String(call.args[1]))), replyText(await checkAppeal(rig, strike, mo))];
    assert.deepEqual(words, [ON_RECORD_BANNED("the kick"), ON_RECORD_BANNED("the timeout"), STILL_BANNED("the strike"), STILL_BANNED("the strike")]);
    for (const text of words) assert.doesNotMatch(text, /accept|good news|join again|unbanned/i, text);
  } finally { rig.close(); }
});
