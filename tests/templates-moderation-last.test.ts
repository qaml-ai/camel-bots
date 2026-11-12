// The moderation dashboard's last fixes before its PR, each on the card and on the page where it has both: the final
// security check's rulings 53 to 56 (S/templates/decisions-security-mod.md) and the code review's (decisions-code-review.md),
// one test or more each, named by its ruling. The rig is the moderation tests' (templates-moderation-rig.ts); a page call
// is camel's (rig.page, rig.pageAs), a press is Discord's (rig.click).
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, type PageAs, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import {
  all, ALERTS, BO, cases, CY, DAY, decideWith, fireTimers, HOUR, message, MODERATOR, newAccount, ok, replyText, rigWith, send, skip, snowflake, TIMED_OUT,
  type Person,
} from "./templates-moderation-rig.ts";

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
function moderator(rig: TemplateRig, name: string, holds: string[]): Person {
  const person = newAccount(300, name);
  rig.roles.set(person.id, new Set([MODERATOR]));
  rig.inServer.set(`${GUILD}:${person.id}`, holds);
  return person;
}
/** A page call as that moderator, whom camel calls a manager (they have Manage Server). */
const asManager = (rig: TemplateRig, person: Person, op: "data" | "method", name: string, args: Record<string, unknown>) =>
  rig.page(op, `moderation_${name}`, args, { user: person, rights: "manager" });

void [BO, CY, DAY, HOUR, TIMED_OUT, all, fireTimers, BOT_BELOW, RUDER, unsureFlag, aiRemoval, appealFrom, checkAppeal, acceptOnCard, rowsOf, answerText, refused, moderator, asManager, dms, statusOf, lastCase, cardOf, method, read];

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
