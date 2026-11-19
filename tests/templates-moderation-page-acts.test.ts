// The moderation dashboard's methods (templates/lib/moderation/dashboard.ts) against the cards' own buttons. Two rigs
// are seeded the same way; the card's button is pressed in one and the page's method called in the other (by the
// bot's owner, as camel calls it), and what each did is compared: the cases after, the rules' tuning, the DMs sent or
// queued, what Discord was asked to do, and the card in Mod alerts drawn again. Then every appeal's answer read with
// Check my appeal (and what staff read when the member's DM didn't go), Allow appeals, the methods'
// refusals in the page's words (copy.ts PAGE, the spec's 4.3), an appeal that became a ticket, and an old tab's call
// with no fields. The rig is the moderation tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { components, IDS, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
import {
  A, all, ALERTS, B, BO, C, calls, cases, CY, DAY, decideWith, deletedIds, fireTimers, host, HOUR, message, MODERATOR, newAccount, NSFW, ok, pastStrike,
  replyText, rigWith, send, setRow, skip, snowflake, TIMED_OUT, type Person, type Sent,
} from "./templates-moderation-rig.ts";
import { PAGE_DM_ELSEWHERE } from "../src/discord/host.ts";

const options = { skip, timeout: 180_000 };
const GUILD = IDS.guildA;
const RELOAD = "That didn't work. Reload the page and try again.";
const RUDE = "you're so dumb nobody wants you here";
const RUDER = "you are such a dumb idiot honestly";
const BUSY = "Discord rate limited this request (try it again later)";
const BOT_BELOW = "Discord won't let the bot ban that member: its app's highest role must be above the member's";
const NO_DELETE = "Discord won't let the bot delete messages here: it lacks the Manage Messages permission";

// ── What a press or a call did ──

/** What Discord is asked to do (reads are left out; edits are compared by the message they change). */
const DISCORD_ACTS = new Set(["send", "dm", "delete", "deleteMessage", "deleteMessages", "timeout", "kick", "ban", "unban", "addRole", "removeRole", "createThread", "editThread", "setPermissions"]);
const actsOf = (run: Run) => run.calls.filter(call => DISCORD_ACTS.has(call.method) || call.method === "edit").map(call => call.method);

/** The bot's own cards by message id (random in each rig), named by what they are for. */
function cardNames(rig: TemplateRig): Map<string, string> {
  const names = new Map<string, string>();
  for (const row of rig.query<{ case_id: number; card_id: string; notes: string }>("select case_id, card_id, notes from moderation_cases where guild_id = ? order by case_id", GUILD)) {
    if (row.card_id && !names.has(row.card_id)) names.set(row.card_id, `<card of case ${row.case_id}>`);
    const appealCard = (JSON.parse(row.notes || "{}") as { appealCard?: string }).appealCard;
    if (appealCard) names.set(appealCard, `<appeal card of case ${row.case_id}>`);
  }
  for (const row of rig.query<{ raid_id: number; card_id: string }>("select raid_id, card_id from moderation_raids where guild_id = ?", GUILD)) {
    if (row.card_id) names.set(row.card_id, `<raid card ${row.raid_id}>`);
  }
  // Its other posts (a note in a channel, kept for its timer), in the order it sent them: the same in both twins.
  let posted = 0;
  for (const run of rig.runs) for (const action of run.actions) if (action.type === "send" && !names.has(action.id)) names.set(action.id, `<message ${++posted}>`);
  return names;
}

/** A value as two rigs that did the same thing both hold it: cards by name, times and Discord's time tags blanked, JSON in text read. */
function steady(value: unknown, names: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    if (/^\s*[[{]/.test(value)) {
      try { return steady(JSON.parse(value), names); } catch { /* text that starts with a bracket */ }
    }
    let text = value;
    for (const [id, name] of names) text = text.split(id).join(name);
    return text.replace(/<t:\d+(:[a-zA-Z])?>/g, "<t:…>");
  }
  if (typeof value === "number") return value > 1e12 ? "<time>" : value;
  if (Array.isArray(value)) return value.map(item => steady(item, names));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, steady(item, names)]));
  return value;
}

type CaseRow = { guild_id: string; case_id: number; user_id: string; user_name: string; kind: string; status: string; strikes: number; cleared: number; handled_by: string; by_id: string; by_name: string; reason: string; timed_minutes: number };

/**
 * Everything a staff action can change, read back from the rig, and what its runs asked of Discord. `now`: the one
 * instant both twins' timers are read from (`sameAsCard`), so a timer set for a clock time reads the same in each.
 */
function effectsOf(rig: TemplateRig, runs: Run[], now: number) {
  const names = cardNames(rig), made = runs.flatMap(run => run.calls);
  const s = (value: unknown) => steady(value, names);
  const edits = made.filter(call => call.method === "edit");
  return {
    cases: s(rig.query(`select guild_id, case_id, user_id, user_name, user_avatar, kind, rule_id, strikes, cleared, status, handled_by, by_id, by_name, reason,
      card_id, card_channel, card_case, summed, appeal, notes, case when timed_out_until > 0 then round((timed_out_until - at) / 60000.0) else 0 end as timed_minutes
      from moderation_cases order by guild_id, case_id`)) as CaseRow[],
    members: rig.query("select guild_id, user_id, no_appeals from moderation_members order by guild_id, user_id"),
    rules: s(rig.query("select guild_id, key, value from moderation_server where key like 'rule:%' order by guild_id, key")),
    raids: s(rig.query("select guild_id, raid_id, state, by, signs, counts, raiders, held, card_id, card_channel from moderation_raids order by guild_id, raid_id")),
    raidMode: rig.query("select guild, json_extract(value, '$.on') is not null as on_now from core_settings where module = 'core.raid' order by guild"),
    queued: s(rig.query("select module, guild, kind, lane, data from core_queue order by id")),
    // Sorted once named: a timer's key may be a message's random id.
    timers: (s(rig.query("select module, guild, kind, key, round((due - ?) / 3600000.0) as hours from core_timers", now)) as Array<{ kind: string; key: string; hours: number }>)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    removed: rig.query("select message_id from moderation_messages where removed = 1 order by message_id"),
    discord: s(made.filter(call => DISCORD_ACTS.has(call.method)).map(call => [call.method, ...call.args])) as unknown[][],
    cards: s(edits.filter(call => names.has(String(call.args[1]))).map(call => call.args)) as unknown[][],
    otherEdits: s(edits.filter(call => !names.has(String(call.args[1]))).map(call => call.args.slice(0, 2))) as unknown[][],
  };
}
type Effects = ReturnType<typeof effectsOf>;
const caseOf = (effects: Effects, id: number) => effects.cases.find(row => row.guild_id === GUILD && row.case_id === id)!;
const nudgeOf = (effects: Effects, rule: string) => ((effects.rules as Array<{ key: string; value: { nudge?: number } }>).find(row => row.key === `rule:${rule}`)?.value.nudge ?? 0);
const named = (effects: Effects, method: string) => effects.discord.filter(call => call[0] === method);
/** The messages Discord was asked to delete, one at a time or together. */
const deletedIn = (effects: Effects) => [...named(effects, "deleteMessage").map(call => call[2]), ...named(effects, "deleteMessages").flatMap(call => call[2] as unknown[])];

/** What makes words wrong on a page (spec 4): a mention, channel or time tag, a bare id, Discord's cards, a slash command, an empty sentence. */
function wordProblems(words: string): string[] {
  if (!words.trim()) return ["no words"];
  const problems: string[] = [];
  if (/Discord refused|ECONNRESET|\(\d{5}\)|\b\d{3} \(/.test(words)) problems.push("Discord's or the host's own words");
  if (/<@|<#|<t:/.test(words)) problems.push("a mention, channel or time tag");
  if (/\d{15,}/.test(words)) problems.push("a bare id");
  if (/\b(cards?|buttons?)\b/i.test(words)) problems.push("a card or button");
  if (/(^|\s)\//.test(words)) problems.push("a slash command");
  if (!/[.?!]$/.test(words.trim())) problems.push("no full stop at the end");
  if (words.trim().split(/(?<=[.?!])\s+/).some(sentence => !/[\p{L}\p{N}]/u.test(sentence))) problems.push("an empty sentence");
  return problems;
}
const answerText = (run: Run) => (run.outcome.result as { done?: string } | null | undefined)?.done ?? "";

type Act<T> = (rig: TemplateRig, seeded: T) => Promise<Run | Run[]>;
interface Twin<T> { start?: () => Promise<TemplateRig>; seed: (rig: TemplateRig) => Promise<T>; card: Act<T>; page: Act<T>; except?: ReadonlyArray<keyof Effects> }

/** One rig: seeded, then acted on; what it did, its timers read from `now`. */
async function side<T>(twin: Twin<T>, act: Act<T>, now: number) {
  TIMED_OUT.clear();
  NSFW.clear();
  const rig = await (twin.start ?? (() => rigWith()))();
  try {
    const seeded = await twin.seed(rig);
    decideWith(rig, {});
    const acted = await act(rig, seeded);
    const runs = Array.isArray(acted) ? acted : [acted];
    for (const run of runs) ok(run);
    return { seeded, runs, effects: effectsOf(rig, runs, now) };
  } finally { rig.close(); }
}

/** The card's button pressed in one rig, the page's method called in its twin: both did the same (`except` aside). */
async function sameAsCard<T>(twin: Twin<T>) {
  // Both twins' timers are read from this one instant, taken before either runs. Read each from its own end, the hourly
  // summary (due at the next whole hour) rounded to 1 hour left in one twin and 0 in the other whenever the half hour
  // fell between them.
  const now = Date.now();
  const card = await side(twin, twin.card, now);
  const page = await side(twin, twin.page, now);
  assert.deepEqual(page.seeded, card.seeded, "the twins were seeded the same way");
  for (const key of Object.keys(card.effects) as Array<keyof Effects>) {
    if (!twin.except?.includes(key)) assert.deepEqual(page.effects[key], card.effects[key], `${key}: the page's method did something else than the card's button`);
  }
  for (const run of page.runs) assert.deepEqual(wordProblems(answerText(run)), [], `the page's answer: ${answerText(run)}`);
  return { card: card.effects, page: page.effects, seeded: card.seeded, pageRuns: page.runs };
}

function refused(run: Run, words: string) {
  assert.equal(run.outcome.ok, false, "it went through");
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.equal(run.outcome.error, words);
}

// ── Seeding ──

const lastCase = (rig: TemplateRig, user: string) => cases(rig, user).at(-1)!.case_id;
const statusOf = (rig: TemplateRig, id: number) => cases(rig).find(c => c.case_id === id)!.status;
const appealOf = (rig: TemplateRig, id: number) => {
  const [row] = rig.query<{ appeal: string }>("select appeal from moderation_cases where guild_id = ? and case_id = ?", GUILD, id);
  return row?.appeal ? JSON.parse(row.appeal) as { ticket?: number; ticketChannel?: string; answer?: string } : null;
};
const noAppeals = (rig: TemplateRig, user: string) => rig.query<{ n: number }>("select no_appeals as n from moderation_members where guild_id = ? and user_id = ?", GUILD, user)[0]?.n ?? 0;

/** A case's card in Mod alerts. */
function cardOf(rig: TemplateRig, id: number): string {
  const [row] = rig.query<{ card_id: string }>("select card_id from moderation_cases where guild_id = ? and case_id = ?", GUILD, id);
  assert.ok(row?.card_id, `case ${id} has a card`);
  return row.card_id;
}
function appealCardOf(rig: TemplateRig, id: number): string {
  const [row] = rig.query<{ notes: string }>("select notes from moderation_cases where guild_id = ? and case_id = ?", GUILD, id);
  const card = (JSON.parse(row?.notes || "{}") as { appealCard?: string }).appealCard;
  assert.ok(card, `case ${id} has an appeal card`);
  return card;
}
function raidCardOf(rig: TemplateRig): string {
  const [row] = rig.query<{ card_id: string }>("select card_id from moderation_raids where guild_id = ? order by raid_id desc limit 1", GUILD);
  assert.ok(row?.card_id, "the raid has a card");
  return row.card_id;
}

/** An AI removal (the first pass and the second look both sure): its case. */
async function aiRemoval(rig: TemplateRig, user: Person, id: string, text = RUDE, channel: string = IDS.general): Promise<number> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
  ok(await message(rig, text, { user, channel, id }));
  const c = cases(rig, user.id).at(-1)!;
  assert.equal(c.kind, "remove");
  return c.case_id;
}
/** An Unsure flag (the second look below the line): its case. */
async function unsureFlag(rig: TemplateRig, user: Person, id: string, text = "honestly you're a clown"): Promise<number> {
  decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
  ok(await message(rig, text, { user, channel: B, id }));
  const c = cases(rig, user.id).at(-1)!;
  assert.equal(c.kind, "unsure");
  return c.case_id;
}
/** Someone at risk: a safety card ("Check on …"). */
async function safetyFlag(rig: TemplateRig, user: Person, id: string, text: string): Promise<number> {
  decideWith(rig, { selfharm: 0.95 });
  ok(await message(rig, text, { user, channel: C, id }));
  const c = cases(rig, user.id).at(-1)!;
  assert.equal(c.kind, "safety");
  return c.case_id;
}
/** A Protect minors message: held up for staff to report when MINORS_DELETE_AT_ONCE is off. */
async function minorsFlag(rig: TemplateRig, user: Person, id: string): Promise<number> {
  decideWith(rig, { minors: 0.97 });
  ok(await message(rig, "something about a kid that's really wrong", { user, id }));
  return lastCase(rig, user.id);
}

let held: Promise<Record<string, string>> | undefined;
/** The moderation bot with MINORS_DELETE_AT_ONCE false in its lib/moderation/config.ts. */
const heldFiles = () => (held ??= assembleTemplate(["moderation"]).then(({ files }) => {
  const config = files["lib/moderation/config.ts"]!.replace("export const MINORS_DELETE_AT_ONCE = true;", "export const MINORS_DELETE_AT_ONCE = false;");
  assert.ok(config.includes("MINORS_DELETE_AT_ONCE = false;"));
  return { ...files, "lib/moderation/config.ts": config };
}));

/** The member's Appeal form, sent from their DM (which has no server). */
const appealFrom = async (rig: TemplateRig, caseId: number, user: Person) => {
  const submitted = await send(rig, {
    kind: "interaction", guild: null, channel: "200000000000000077", user, customId: `moderation:appeal:${GUILD}:${caseId}`, interaction: { id: snowflake(), token: "rig" },
    modal: "moderation-appeal", fields: { what: "I didn't mean it", why: "It won't happen again" },
  });
  ok(submitted);
  return (await rig.alarm("moderation:appeals"))!;
};

/** Twelve 1-day-old accounts joining, three of them posting an invite: the raiders. Made once, for both twins. */
function raiders() {
  const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
  return { joiners, posts: joiners.slice(0, 3).map(() => snowflake()) };
}
async function raidOn(rig: TemplateRig, { joiners, posts }: ReturnType<typeof raiders>): Promise<number> {
  decideWith(rig, {});
  for (const user of joiners) ok(await rig.member("join", { user }));
  const [row] = rig.query<{ raid_id: number }>("select raid_id from moderation_raids where guild_id = ? and state = 'on'", GUILD);
  assert.ok(row, "the join flood started raid mode");
  for (const [i, user] of joiners.slice(0, 3).entries()) ok(await message(rig, "join https://discord.gg/abcdefg", { user, channel: A, id: posts[i]! }));
  rig.exec("delete from core_queue");
  return row.raid_id;
}

type ClickOptions = NonNullable<Parameters<TemplateRig["click"]>[1]>;
/** Ada's press on a card in Mod alerts, as Discord sends it (the card's message, in its channel). */
const press = (rig: TemplateRig, customId: string, messageId: string, more: ClickOptions = {}) => rig.click(customId, { messageId, channel: ALERTS, ...more });
/** A page method, as camel calls it (the bot's owner, Ada, unless told). */
const method = (rig: TemplateRig, name: string, args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}) => rig.pageAs(who, "method", `moderation_${name}`, args, as);
const rowsOf = async (rig: TemplateRig, args: Record<string, unknown>) => {
  const run = await rig.pageAs("owner", "data", "moderation_cases", args);
  ok(run);
  return (run.outcome.result as { rows: Array<Record<string, unknown>> }).rows;
};

// ── 1. Each method does what the card's button does ──

test("Right call on the page does what a removal card's Right call does: a right call, the rule a little stricter, the card drawn handled", options, async () => {
  const id = snowflake();
  const { page, seeded } = await sameAsCard({
    seed: rig => aiRemoval(rig, BO, id),
    card: (rig, c) => press(rig, `moderation:right:${c}`, cardOf(rig, c)),
    page: (rig, c) => method(rig, "answer", { case: c, answer: "right" }),
  });
  assert.deepEqual([caseOf(page, seeded).status, caseOf(page, seeded).handled_by], ["right", IDS.ada]);
  assert.equal(nudgeOf(page, "respect"), -0.01);
  assert.equal(page.cards.length, 1, "its card, drawn again");
});

test("It's fine on the page does what an Unsure card's It's fine does: dismissed, the rule a little less strict, the card drawn handled", options, async () => {
  const id = snowflake(), cy = newAccount(200, "Cyd");
  const { page, seeded } = await sameAsCard({
    seed: rig => unsureFlag(rig, cy, id),
    card: (rig, c) => press(rig, `moderation:fine:${c}`, cardOf(rig, c)),
    page: (rig, c) => method(rig, "answer", { case: c, answer: "fine" }),
  });
  assert.equal(caseOf(page, seeded).status, "dismissed");
  assert.equal(nudgeOf(page, "respect"), 0.01);
  assert.deepEqual(page.discord, [], "nothing done to the member");
  assert.equal(page.cards.length, 1);
});

test("I'm on it and It was a joke on the page do what a safety card's two buttons do: on it, dismissed, the rule never tuned, each card drawn handled", options, async () => {
  const sam = newAccount(200, "Sam"), tia = newAccount(200, "Tia"), ids = [snowflake(), snowflake()];
  const { page, seeded } = await sameAsCard({
    seed: async rig => [await safetyFlag(rig, sam, ids[0]!, "i don't want to be here anymore, i want to hurt myself"),
      await safetyFlag(rig, tia, ids[1]!, "honestly i want to hurt myself, nobody would care")] as const,
    card: async (rig, [onit, joke]) => [await press(rig, `moderation:onit:${onit}`, cardOf(rig, onit)), await press(rig, `moderation:joke:${joke}`, cardOf(rig, joke))],
    page: async (rig, [onit, joke]) => [await method(rig, "answer", { case: onit, answer: "onit" }), await method(rig, "answer", { case: joke, answer: "joke" })],
  });
  assert.deepEqual([caseOf(page, seeded[0]).status, caseOf(page, seeded[1]).status], ["onit", "dismissed"]);
  assert.equal(nudgeOf(page, "selfharm"), 0);
  assert.equal(page.cards.length, 2);
});

test("Undo on the page does what a removal card's Undo does: every removal on the card undone, the message back, the strike and the bot's timeout gone, a sorry DM, the rule less strict", options, async () => {
  const ids = [snowflake(), snowflake()];
  const { page, seeded } = await sameAsCard({
    start: () => rigWith(["moderation"], { steps: "1 = 10m" }),
    seed: async rig => {
      const first = await aiRemoval(rig, BO, ids[0]!);
      const second = await aiRemoval(rig, BO, ids[1]!, RUDER);
      assert.equal(cases(rig).find(c => c.case_id === second)!.card_id, cardOf(rig, first), "the second removal is on the first one's card");
      return [first, second] as const;
    },
    card: (rig, [first]) => press(rig, `moderation:undo:${first}`, cardOf(rig, first)),
    page: (rig, [first]) => method(rig, "undo", { case: first }),
  });
  assert.deepEqual(seeded.map(id => caseOf(page, id).status), ["undone", "undone"]);
  const lifted = named(page, "timeout").map(call => call.slice(2, 4));
  assert.ok(lifted.length >= 1 && lifted.every(([user, until]) => user === IDS.bo && until === null), "the bot's timeout lifted");
  assert.equal(named(page, "send").filter(call => call[1] === IDS.general).length, 2, "both messages put back");
  assert.ok((page.queued as Array<{ kind: string }>).some(job => job.kind === "dm"), "a sorry DM queued");
  assert.ok(nudgeOf(page, "respect") > 0);
  assert.ok(page.cards.length >= 1);
});

// Security round one, ruling 5: a strike's step would kick or ban the bot it was given to.
test("Warn refuses a bot in the command's words, on the page and with /mod warn (one check, in staffAct), and keeps no case; a person is warned as before", options, async () => {
  const rig = await rigWith();
  const bot = newAccount(300, "Helper bot"), real = host.fetchMember!;
  host.fetchMember = async function (this: unknown, ...args: unknown[]) {
    const member = (await real.apply(this, args)) as Record<string, unknown> | null;
    return member && args[1] === bot.id ? { ...member, bot: true } : member;
  };
  try {
    decideWith(rig, {});
    const before = cases(rig);
    const page = await method(rig, "act", { member: bot.id, what: "warn", reason: "spam" });
    refused(page, "Bots don't get strikes.");
    const command = await rig.command("mod warn", { member: bot.id, reason: "spam" });
    assert.equal(replyText(command), "Bots don't get strikes.");
    for (const run of [page, command]) assert.deepEqual(actsOf(run), []);
    assert.deepEqual(cases(rig), before, "no strike kept");
    ok(await method(rig, "act", { member: IDS.bo, what: "warn", reason: "spam" }));
    assert.deepEqual(cases(rig, IDS.bo).map(row => row.kind), ["warn"]);
  } finally {
    host.fetchMember = real;
    rig.close();
  }
});

// Security round one, ruling 4: Remove it runs the rule's response on the member, so the presser's role order counts.
test("Remove it on a member promoted to the presser's role since the flag is refused in the roles' words, on the card and on the page, and nothing is done; the owner's goes through", options, async () => {
  const rig = await rigWith();
  try {
    const mo = newAccount(300, "Mo"), ivy = newAccount(300, "Ivy");
    const c = await unsureFlag(rig, ivy, snowflake());
    decideWith(rig, {});
    rig.roles.set(mo.id, new Set([MODERATOR]));
    rig.inServer.set(`${GUILD}:${mo.id}`, ["manageServer", "timeout", "kick", "ban", "manageMessages"]);
    rig.roles.set(ivy.id, new Set([MODERATOR]));
    const words = "You can only act on members whose highest role is below yours.";
    const before = cases(rig);
    const card = await press(rig, `moderation:rm:${c}`, cardOf(rig, c), { user: mo });
    assert.equal(replyText(card), words);
    const page = await rig.page("method", "moderation_answer", { case: c, answer: "remove" }, { user: mo, rights: "manager" });
    refused(page, words);
    for (const run of [card, page]) assert.deepEqual(actsOf(run), [], "nothing deleted, no strike, no card drawn");
    assert.deepEqual(cases(rig), before, "the flag is still open, and no case was made");

    ok(await method(rig, "answer", { case: c, answer: "remove" }));
    assert.deepEqual(cases(rig, ivy.id).map(row => [row.kind, row.status]), [["unsure", "right"], ["remove", "right"]], "the owner's Remove it: its removal a right call (code review M2)");
  } finally { rig.close(); }
});

// Security round two, ruling 34: taking something back asks who it is about, as giving it did.
test("Undo, Accept, Remove strike and Allow appeals: never on one's own case, and only on a member below the presser's highest role, on the card and on the page; the owner's go through", options, async () => {
  const rig = await rigWith();
  try {
    const mo = newAccount(300, "Mo"), ivy = newAccount(300, "Ivy");
    for (const person of [mo, ivy]) rig.roles.set(person.id, new Set([MODERATOR]));
    rig.inServer.set(`${GUILD}:${mo.id}`, ["manageServer", "timeout", "kick", "ban", "manageMessages"]);
    decideWith(rig, {});
    // Ada gives each of them a strike, and a timeout to Ivy; both appeal; Ada stops both their appeals after.
    const given: Record<string, { warn: number; timeout?: number }> = {};
    for (const person of [mo, ivy]) {
      ok(await rig.command("mod warn", { member: person.id, reason: "be kind" }));
      given[person.id] = { warn: lastCase(rig, person.id) };
      ok(await appealFrom(rig, given[person.id]!.warn, person));
    }
    ok(await rig.command("mod timeout", { member: ivy.id, duration: "1h", reason: "loud" }));
    given[ivy.id]!.timeout = lastCase(rig, ivy.id);
    const asMo = (name: string, args: Record<string, unknown>) => rig.page("method", `moderation_${name}`, args, { user: mo, rights: "manager" });
    const before = cases(rig);

    const own = "You can't answer your own case.";
    refused(await asMo("undo", { case: given[mo.id]!.warn }), own);
    refused(await asMo("appeal", { case: given[mo.id]!.warn, answer: "accept" }), own);
    refused(await asMo("unstrike", { case: given[mo.id]!.warn }), own);
    assert.equal(replyText(await press(rig, `moderation:sundo:${given[mo.id]!.warn}`, cardOf(rig, given[mo.id]!.warn), { user: mo })), own);
    assert.equal(replyText(await press(rig, `moderation:acc:${given[mo.id]!.warn}`, appealCardOf(rig, given[mo.id]!.warn), { user: mo, modal: "moderation-answer", fields: { note: "" } })), own);

    const below = (verb: string) => `You can only ${verb} members whose highest role is below yours.`;
    refused(await asMo("undo", { case: given[ivy.id]!.timeout }), below("undo cases of"));
    refused(await asMo("undo", { case: given[ivy.id]!.warn }), below("undo cases of"));
    refused(await asMo("appeal", { case: given[ivy.id]!.warn, answer: "accept" }), below("accept appeals of"));
    refused(await asMo("unstrike", { case: given[ivy.id]!.warn }), below("remove strikes of"));
    assert.equal(replyText(await press(rig, `moderation:sundo:${given[ivy.id]!.timeout}`, cardOf(rig, given[ivy.id]!.timeout!), { user: mo })), below("undo cases of"));
    // History's Remove a strike select draws History again, whatever was removed: the strike still counts.
    const history = await rig.command("mod history", { member: ivy.id }, { user: mo, permissions: ["timeout"] });
    ok(history);
    ok(await rig.click(`moderation:unstrike:${ivy.id}`, { user: mo, messageId: rig.lastMessageId(history), values: [String(given[ivy.id]!.warn)] }));
    assert.deepEqual(cases(rig), before, "nothing taken back, no case kept");
    assert.deepEqual(rig.query("select case_id from moderation_cases where guild_id = ? and cleared = 1", GUILD), [], "no strike removed");
    assert.deepEqual([appealOf(rig, given[mo.id]!.warn)?.answer, appealOf(rig, given[ivy.id]!.warn)?.answer], [undefined, undefined], "both appeals still wait");

    for (const person of [mo, ivy]) ok(await method(rig, "appeal", { case: given[person.id]!.warn, answer: "stop" }));
    refused(await asMo("allow_appeals", { member: mo.id }), own);
    refused(await asMo("allow_appeals", { member: ivy.id }), below("allow appeals of"));
    assert.deepEqual([noAppeals(rig, mo.id), noAppeals(rig, ivy.id)], [1, 1]);

    // The page hides what it would refuse on one's own case: no Undo, no Accept, no Remove strike, no Allow appeals.
    const window = await rig.page("data", "moderation_case", { case: given[mo.id]!.warn }, { user: mo, rights: "manager" });
    ok(window);
    assert.deepEqual([(window.outcome.result as Record<string, unknown>).can_undo, (window.outcome.result as Record<string, unknown>).can_accept], [false, false]);
    const record = await rig.page("data", "moderation_cases", { view: "member", member: mo.id }, { user: mo, rights: "manager" });
    ok(record);
    assert.ok((record.outcome.result as { rows: Array<{ counts: boolean }> }).rows.every(row => row.counts === false));
    const person = await rig.page("data", "moderation_person", { member: mo.id }, { user: mo, rights: "manager" });
    ok(person);
    assert.equal((person.outcome.result as { can_allow: boolean }).can_allow, false);

    // The owner may take back each.
    ok(await method(rig, "allow_appeals", { member: ivy.id }));
    ok(await method(rig, "unstrike", { case: given[ivy.id]!.warn }));
    ok(await method(rig, "undo", { case: given[ivy.id]!.timeout }));
    assert.deepEqual([statusOf(rig, given[ivy.id]!.timeout!), noAppeals(rig, ivy.id)], ["undone", 0]);
  } finally { rig.close(); }
});

// Security round three, ruling 44: one's own flag isn't one's to answer; Stop appeals asks the role order Allow
// appeals asks; a refused Remove a strike on a card says why.
test("Right call, It's fine and Remove it on one's own flag (flagged before they were staff) are refused on the card and the page, and the page offers none; Stop appeals is refused on a member at the presser's role; History's Remove a strike says why it was refused", options, async () => {
  const rig = await rigWith();
  try {
    const mo = newAccount(300, "Mo"), ivy = newAccount(300, "Ivy");
    const removal = await aiRemoval(rig, mo, snowflake()), unsure = await unsureFlag(rig, mo, snowflake());
    decideWith(rig, {});
    for (const person of [mo, ivy]) rig.roles.set(person.id, new Set([MODERATOR]));
    rig.inServer.set(`${GUILD}:${mo.id}`, ["manageServer", "timeout", "kick", "ban", "manageMessages"]);
    const asMo = (op: "data" | "method", name: string, args: Record<string, unknown>) => rig.page(op, `moderation_${name}`, args, { user: mo, rights: "manager" });
    const own = "You can't answer your own case.";
    const before = cases(rig);
    const presses = [
      await press(rig, `moderation:right:${removal}`, cardOf(rig, removal), { user: mo }), await press(rig, `moderation:fine:${unsure}`, cardOf(rig, unsure), { user: mo }),
      await press(rig, `moderation:rm:${unsure}`, cardOf(rig, unsure), { user: mo }), await press(rig, `moderation:del:${unsure}`, cardOf(rig, unsure), { user: mo }),
    ];
    for (const run of presses) assert.equal(replyText(run), own);
    for (const args of [{ case: removal, answer: "right" }, { case: unsure, answer: "fine" }, { case: unsure, answer: "remove" }, { case: unsure, answer: "remove", strike: false }]) {
      refused(await asMo("method", "answer", args), own);
    }
    assert.deepEqual(cases(rig), before, "both flags still open, the rule untaught");
    const rows = (await asMo("data", "cases", { view: "open" })).outcome.result as { rows: Array<Record<string, unknown>> };
    assert.deepEqual(rows.rows.map(row => [row.case_id, row.can_right, row.can_undo, row.can_remove, row.can_fine]), [[removal, false, false, false, false], [unsure, false, false, false, false]]);
    for (const id of [removal, unsure]) {
      const window = (await asMo("data", "case", { case: id })).outcome.result as Record<string, unknown>;
      assert.deepEqual([window.can_right, window.can_remove, window.can_fine], [false, false, false], `case ${id}`);
    }

    // Stop appeals: Ivy shares Mo's highest role.
    ok(await rig.command("mod warn", { member: ivy.id, reason: "be kind" }));
    const warn = lastCase(rig, ivy.id);
    ok(await appealFrom(rig, warn, ivy));
    const below = "You can only stop appeals of members whose highest role is below yours.";
    assert.equal(replyText(await press(rig, `moderation:noappeal:${ivy.id}`, appealCardOf(rig, warn), { user: mo })), below);
    refused(await asMo("method", "appeal", { case: warn, answer: "stop" }), below);
    assert.equal(noAppeals(rig, ivy.id), 0);
    ok(await method(rig, "appeal", { case: warn, answer: "stop" }));
    assert.equal(noAppeals(rig, ivy.id), 1, "the owner's goes through");

    // History's Remove a strike on Mo's own strike: refused, in words, and History is left as it was.
    const history = await rig.command("mod history", { member: mo.id }, { user: mo, permissions: ["timeout"] });
    ok(history);
    const picked = await rig.click(`moderation:unstrike:${mo.id}`, { user: mo, messageId: rig.lastMessageId(history), values: [String(removal)] });
    assert.equal(replyText(picked), own);
    assert.deepEqual(picked.calls.filter(call => call.method === "edit"), []);
    assert.deepEqual(rig.query("select case_id from moderation_cases where guild_id = ? and cleared = 1", GUILD), []);
  } finally { rig.close(); }
});

// Security round three, ruling 42, and the final check's ruling 53: an old ban case never lifts a ban a newer case
// made, and its Undo and Accept are refused, so the member is never told "accepted" while banned.
test("A 1-day ban that ran out, then a 7-day ban: Undo on the old ban's card and Accept on its appeal on the page are refused, saying the ban changed since; the window offers neither and says why; the new ban stands and the appeal still waits", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam", for: "1" }));
    const old = lastCase(rig, IDS.bo);
    ok(all(await fireTimers(rig, "unban")));
    ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam again", for: "7" }));
    const now = lastCase(rig, IDS.bo);
    assert.ok(now > old, "a newer ban");
    ok(await appealFrom(rig, old, BO));
    const window = await rig.pageAs("owner", "data", "moderation_case", { case: old });
    ok(window);
    const detail = window.outcome.result as Record<string, unknown>;
    assert.deepEqual([detail.stands_line, detail.can_undo, detail.can_answer, detail.can_accept, detail.missing_line],
      ["Appealed just now.", false, true, false, "The ban was changed since. Unban with /unban in Discord, or answer the newer case."]);
    const [row] = (await rowsOf(rig, { view: "appeals" })).filter(found => found.case_id === old);
    assert.deepEqual([row?.can_answer, row?.can_accept], [true, false]);

    const unbans = (run: Run) => run.calls.filter(call => call.method === "unban");
    const card = await press(rig, `moderation:sundo:${old}`, cardOf(rig, old));
    assert.equal(replyText(card), "The ban was changed since. Unban with /unban, or answer the newer case.");
    const accepted = await press(rig, `moderation:acc:${old}`, appealCardOf(rig, old), { modal: "moderation-answer", fields: { note: "" } });
    assert.equal(replyText(accepted), "The ban was changed since. Unban with /unban, or answer the newer case.");
    const accept = await method(rig, "appeal", { case: old, answer: "accept" });
    refused(accept, "The ban was changed since. Unban them in Discord, or answer the newer case.");
    assert.deepEqual([...unbans(card), ...unbans(accepted), ...unbans(accept)], [], "the newer ban is left as it is");
    assert.deepEqual([card, accepted, accept].flatMap(run => run.calls.filter(call => call.method === "dm")), [], "nothing is sent");
    assert.deepEqual([statusOf(rig, old), statusOf(rig, now)], ["right", "right"]);
    assert.equal(appealOf(rig, old)?.answer, undefined, "the appeal still waits");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from core_timers where module = 'moderation' and kind = 'unban'")[0]!.n, 1, "the new ban's 7 days still end it");
    const checked = await send(rig, { kind: "interaction", guild: null, channel: "200000000000000077", user: BO, customId: `moderation:check:${GUILD}:${old}`, interaction: { id: snowflake(), token: "rig" } });
    assert.doesNotMatch(replyText(checked), /Good news|accepted/);
    // Keep it is still theirs to press: what was done stays, and it is true.
    ok(await method(rig, "appeal", { case: old, answer: "keep" }));
    assert.equal(appealOf(rig, old)?.answer, "kept");
  } finally { rig.close(); }
});

// Security round one, ruling 2: Undo on one row of a card undoes every removal on that card, so each row says so.
test("A flood and a scam link merged on one card: each row says the other is on it, each Undo line says the other message goes back too, and the page's Undo of one row undoes both", options, async () => {
  const rig = await rigWith();
  try {
    const mika = newAccount(300, "Mika"), scam = snowflake();
    decideWith(rig, {});
    for (let i = 1; i <= 7; i++) ok(await message(rig, `quick msg ${i} here`, { user: mika, channel: A }));
    ok(await message(rig, "hey everyone, free nitro here https://dlscord-gift.com/claim", { user: mika, channel: C, id: scam }));
    const found = rig.query<{ case_id: number; rule_id: string; card_id: string; card_case: number }>("select case_id, rule_id, card_id, card_case from moderation_cases where guild_id = ? and user_id = ? order by case_id", GUILD, mika.id);
    assert.deepEqual(found.map(c => [c.rule_id, c.card_case]), [["flood", 0], ["scam", found[0]!.case_id]], "the scam link went onto the flood's card");
    const [flood, link] = found.map(c => c.case_id) as [number, number];

    const rows = await rowsOf(rig, { view: "open", limit: 25 });
    const row = (id: number) => rows.find(found => found.case_id === id)!;
    assert.deepEqual([row(flood).note_line, row(link).note_line], ["Removed with 1 more message, for No scam links.", "Removed with 1 more message, for No flooding."]);
    for (const id of [flood, link]) assert.match(String(row(id).undo_line), /^The message goes back up and their timeout is lifted, unless it was changed since\. This also puts back the other message removed with it\. /, `case ${id}`);
    const window = await rig.pageAs("owner", "data", "moderation_case", { case: flood });
    ok(window);
    assert.equal((window.outcome.result as { undo_line: string }).undo_line, row(flood).undo_line, "the case window says the same");

    const undone = await method(rig, "undo", { case: flood });
    ok(undone);
    assert.deepEqual([statusOf(rig, flood), statusOf(rig, link)], ["undone", "undone"], "Undo of the flood's row undid the scam link too");
    assert.ok(undone.calls.some(call => call.method === "send" && call.args[0] === C && JSON.stringify(call.args[1]).includes("free nitro here")), "the scam message put back, as the row's line said");
  } finally { rig.close(); }
});

// Security round two, rulings 32 and 35: Undo of a card takes back only the cases still open on it.
test("A card of three removals, one put back alone and one whose appeal was kept: the third's Undo says nothing of them and puts back its own message only; the other two stay as they were", options, async () => {
  const rig = await rigWith();
  try {
    const texts = [RUDE, RUDER, "you are a total clown and an idiot"];
    const [first, back, kept] = [await aiRemoval(rig, BO, snowflake(), texts[0]), await aiRemoval(rig, BO, snowflake(), texts[1]), await aiRemoval(rig, BO, snowflake(), texts[2])];
    assert.deepEqual([back, kept].map(id => cases(rig).find(c => c.case_id === id)!.card_id), [cardOf(rig, first), cardOf(rig, first)], "one card for the three");
    decideWith(rig, {});
    const before = await rowsOf(rig, { view: "open", limit: 25 });
    assert.match(String(before.find(row => row.case_id === first)!.undo_line), /This also puts back the other 2 messages removed with it\./);
    // Look ruling 6: the same rule, so the line says only what the row doesn't.
    assert.equal(before.find(row => row.case_id === first)!.note_line, "Removed with 2 more messages.");
    ok(await rig.click("moderation:back", { values: [String(back)] }));
    ok(await appealFrom(rig, kept, BO));
    ok(await method(rig, "appeal", { case: kept, answer: "keep" }));
    assert.deepEqual([statusOf(rig, back), statusOf(rig, kept)], ["undone", "kept"]);

    const row = (await rowsOf(rig, { view: "open", limit: 25 })).find(found => found.case_id === first)!;
    assert.equal(row.note_line, undefined, "the row no longer says the others are on its card");
    assert.doesNotMatch(String(row.undo_line), /This also/);
    const undone = await method(rig, "undo", { case: first });
    ok(undone);
    const putBack = texts.filter(text => undone.calls.some(call => call.method === "send" && JSON.stringify(call.args[1]).includes(text)));
    assert.deepEqual(putBack, [texts[0]], "only its own message went back: none posted twice, none kept put back");
    assert.deepEqual(undone.calls.filter(call => call.method === "timeout"), [], "the kept one's step timeout stays");
    assert.deepEqual([statusOf(rig, first), statusOf(rig, back), statusOf(rig, kept)], ["undone", "undone", "kept"]);
  } finally { rig.close(); }
});

// Security round one, ruling 25: a scam link's cleanup deletes the member's other messages of the last 10 minutes,
// and Undo (and Accept) put those back too, so the lines say so while their words are still kept.
test("A scam link's Undo and Accept lines count the other messages its cleanup deleted that can still go back, and the page's Undo puts back exactly those", options, async () => {
  const rig = await rigWith();
  try {
    const mika = newAccount(300, "Mika"), texts = ["anyone up for a match later", "gg everyone"];
    decideWith(rig, {});
    ok(await message(rig, texts[0]!, { user: mika, channel: A }));
    ok(await message(rig, texts[1]!, { user: mika, channel: B }));
    ok(await message(rig, "hey everyone, free nitro here https://dlscord-gift.com/claim", { user: mika, channel: C, id: snowflake() }));
    const [link, ...more] = rig.query<{ case_id: number; rule_id: string; notes: string }>("select case_id, rule_id, notes from moderation_cases where guild_id = ? and user_id = ?", GUILD, mika.id);
    assert.deepEqual([link?.rule_id, more.length], ["scam", 0], "one case: the scam link");
    const swept = (JSON.parse(link!.notes) as { swept?: string[] }).swept ?? [];
    assert.equal(swept.length, 2, "the cleanup deleted both other messages");
    const sweptLine = (n: number) => `This also puts back ${n === 1 ? "1 more message" : `${n} more messages`} of theirs that the bot deleted with the scam link.`;
    const undoLineNow = async () => String((await rowsOf(rig, { view: "open", limit: 25 })).find(row => row.case_id === link!.case_id)!.undo_line);

    const line = await undoLineNow();
    assert.ok(line.includes(sweptLine(2)), line);
    const window = await rig.pageAs("owner", "data", "moderation_case", { case: link!.case_id });
    ok(window);
    assert.equal((window.outcome.result as { undo_line: string }).undo_line, line, "the case window says the same");
    ok(await appealFrom(rig, link!.case_id, mika));
    const appeal = (await rowsOf(rig, { view: "appeals", limit: 25 })).find(row => row.case_id === link!.case_id)!;
    assert.ok(String(appeal.accept_line).includes(sweptLine(2)), String(appeal.accept_line));

    // Once a message's words are gone (Keep message text for), it can't go back, and the lines stop counting it.
    const [gone] = rig.query<{ text: string }>("select text from moderation_messages where guild_id = ? and message_id = ?", GUILD, swept[0]!);
    rig.exec("delete from moderation_messages where guild_id = ? and message_id = ?", GUILD, swept[0]!);
    const after = await undoLineNow();
    assert.ok(after.includes(sweptLine(1)) && !after.includes(sweptLine(2)), after);

    const undone = await method(rig, "undo", { case: link!.case_id });
    ok(undone);
    const back = texts.filter(text => undone.calls.some(call => call.method === "send" && JSON.stringify(call.args[1]).includes(text)));
    assert.deepEqual(back, texts.filter(text => text !== gone!.text), "the one message still kept went back, as the line said");
  } finally { rig.close(); }
});

test("Remove it on the page does what an Unsure card's Remove it does with Give a strike on, and its Delete only with it off", options, async () => {
  const rae = newAccount(200, "Rae"), tom = newAccount(200, "Tom"), ids = [snowflake(), snowflake()];
  const { page } = await sameAsCard({
    seed: async rig => [await unsureFlag(rig, rae, ids[0]!), await unsureFlag(rig, tom, ids[1]!, "honestly you are kind of an idiot sometimes")] as const,
    card: async (rig, [strike, only]) => [await press(rig, `moderation:rm:${strike}`, cardOf(rig, strike)), await press(rig, `moderation:del:${only}`, cardOf(rig, only))],
    page: async (rig, [strike, only]) => [await method(rig, "answer", { case: strike, answer: "remove", strike: true }), await method(rig, "answer", { case: only, answer: "remove", strike: false })],
  });
  assert.deepEqual(page.cases.filter(row => row.user_id === rae.id).map(row => [row.kind, row.status, row.strikes]), [["unsure", "right", 0], ["remove", "right", 1]], "removed, with a strike, its removal a right call (code review M2)");
  assert.deepEqual(page.cases.filter(row => row.user_id === tom.id).map(row => [row.kind, row.status, row.strikes]), [["unsure", "right", 0]], "deleted, and nothing else");
  assert.deepEqual(deletedIn(page).sort(), [...ids].sort());
  assert.equal(page.cards.length, 2);
});

// Security round two, ruling 27: a done answer with a part Discord refused names that part, never "Done." alone.
test("Remove it whose strike's timeout step Discord refuses with words the module doesn't know: the card says Discord's no, the page \"Done. They couldn't be timed out.\"", options, async () => {
  const id = snowflake(), rae = newAccount(200, "Rae");
  const refusal = "the gateway hung up mid-call (EPIPE)";
  const { card, page, pageRuns } = await sameAsCard({
    start: () => rigWith(["moderation"], { steps: "1 = 10m" }),
    seed: async rig => {
      const c = await unsureFlag(rig, rae, id);
      rig.refusals.set("timeout", refusal);
      return c;
    },
    card: (rig, c) => press(rig, `moderation:rm:${c}`, cardOf(rig, c)),
    page: (rig, c) => method(rig, "answer", { case: c, answer: "remove" }),
  });
  assert.deepEqual(named(page, "timeout"), named(card, "timeout"), "the same refused timeout");
  assert.equal(page.cases.filter(row => row.user_id === rae.id && row.kind === "remove").length, 1, "removed, with its strike");
  assert.deepEqual(pageRuns.map(answerText), ["Done. They couldn't be timed out."]);
});

// Security round three, ruling 46: the two answers that still said "Done." alone name the part that didn't go.
test("A warn whose step timeout Discord refuses (the bot's role) answers \"Done. They couldn't be timed out.\"; an Undo whose lift Discord refuses says so on the card and answers \"Done. Their timeout couldn't be lifted.\", never that a timeout wasn't set", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 10m" });
  try {
    const below = "Discord won't let the bot time out that member: its app's highest role must be above the member's";
    const [bo, cy] = [await aiRemoval(rig, BO, snowflake()), await aiRemoval(rig, CY, snowflake())];
    decideWith(rig, {});
    assert.ok([bo, cy].every(id => cases(rig).find(c => c.case_id === id)!.timed_out_until > Date.now()), "each removal's strike timed them out");
    const lee = newAccount(300, "Lee");
    rig.refusals.set("timeout", below);
    const warned = await method(rig, "act", { member: lee.id, what: "warn", reason: "be kind" });
    ok(warned);
    assert.equal(answerText(warned), "Done. They couldn't be timed out.");

    const page = await method(rig, "undo", { case: bo });
    ok(page);
    assert.equal(answerText(page), "Done. Their timeout couldn't be lifted.");
    const card = await press(rig, `moderation:undo:${cy}`, cardOf(rig, cy));
    assert.match(replyText(card), /\nTheir timeout couldn't be lifted\. The bot's role must be above theirs \(Server Settings > Roles\), and it needs Timeout Members\.$/);
    assert.doesNotMatch(replyText(card), /their timeout is lifted/i);
    assert.deepEqual([statusOf(rig, bo), statusOf(rig, cy)], ["undone", "undone"], "the rest of each Undo went");
  } finally { rig.close(); }
});

// Security round three, ruling 49: the retry a warn's words promise is queued, as a removal's is (respond.ts).
test("A warn whose step timeout camel says to slow down on says the bot will try again, and it does: the timeout waits in the queue and is set when it runs", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 10m" });
  try {
    decideWith(rig, {});
    const lee = newAccount(300, "Lee");
    rig.refusals.set("timeout", "slow down: too many moderation actions this minute");
    const warned = await rig.command("mod warn", { member: lee.id, reason: "be kind" });
    ok(warned);
    assert.match(replyText(warned), /so the bot will try again in a moment\./);
    const queued = rig.query<{ data: string }>("select data from core_queue where module = 'moderation' and kind = 'timeout'").map(row => JSON.parse(row.data) as { user: string; ms: number; reason: string });
    assert.deepEqual(queued.map(job => [job.user, job.ms]), [[lee.id, 600_000]]);
    assert.match(queued[0]!.reason, /\[case \d+\]$/, "with the case in its audit reason, as the warn's own timeout");
    rig.refusals.delete("timeout");
    const ran = all(await fireTimers(rig, "queue"));
    assert.deepEqual(ran.calls.filter(call => call.method === "timeout").map(call => call.args.slice(1, 3)), [[lee.id, 600]]);
  } finally { rig.close(); }
});

test("Delete it on the page does what a held Protect minors card's Delete it does: the message goes now, the case a right call, the rule never tuned", options, async () => {
  const id = snowflake(), cy = newAccount(200, "Kid");
  const { page, seeded } = await sameAsCard({
    start: async () => rigWith(await heldFiles()),
    seed: async rig => {
      const c = await minorsFlag(rig, cy, id);
      assert.ok(rig.query<{ notes: string }>("select notes from moderation_cases where guild_id = ? and case_id = ?", GUILD, c)[0]!.notes.includes("\"minorsHeld\""), "a held Protect minors card");
      return c;
    },
    card: (rig, c) => press(rig, `moderation:del:${c}`, cardOf(rig, c)),
    page: (rig, c) => method(rig, "answer", { case: c, answer: "delete" }),
  });
  assert.equal(caseOf(page, seeded).status, "right");
  assert.deepEqual(deletedIn(page), [id]);
  assert.equal(nudgeOf(page, "minors"), 0);
  assert.equal(page.cards.length, 1);
});


/** Runs one after another (each is an event, in order). */
async function inOrder(steps: Array<() => Promise<Run>>): Promise<Run[]> {
  const runs: Run[] = [];
  for (const step of steps) runs.push(await step());
  return runs;
}

test("Undo on the page does what a staff card's Undo does: a ban's case unbans, a strike comes off, a timeout is lifted, each card drawn undone", options, async () => {
  const { page, seeded } = await sameAsCard({
    seed: async rig => {
      decideWith(rig, {});
      ok(await rig.command("mod ban", { member: IDS.cy, reason: "spam" }));
      ok(await rig.command("mod warn", { member: IDS.bo, reason: "be nice" }));
      const warn = lastCase(rig, IDS.bo);
      ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
      return [lastCase(rig, IDS.cy), warn, lastCase(rig, IDS.bo)] as const;
    },
    card: (rig, ids) => inOrder(ids.map(id => () => press(rig, `moderation:sundo:${id}`, cardOf(rig, id)))),
    page: (rig, ids) => inOrder(ids.map(id => () => method(rig, "undo", { case: id }))),
  });
  assert.deepEqual(seeded.map(id => caseOf(page, id).status), ["undone", "undone", "undone"]);
  assert.deepEqual(named(page, "unban").map(call => call[2]), [IDS.cy], "the ban's case unbans");
  assert.deepEqual(named(page, "timeout").map(call => call.slice(2, 4)), [[IDS.bo, null]]);
  assert.equal(page.cards.length, 3);
});

test("Warn on the page does what /mod warn does: a strike from the person, its step, the DM and the staff card", options, async () => {
  const id = snowflake();
  const { page } = await sameAsCard({
    seed: rig => aiRemoval(rig, BO, id),
    card: rig => rig.command("mod warn", { member: IDS.bo, reason: "be nice" }),
    page: rig => method(rig, "act", { member: IDS.bo, what: "warn", reason: "be nice" }),
  });
  const warn = page.cases.at(-1)!;
  assert.deepEqual([warn.kind, warn.strikes, warn.status, warn.by_id, warn.user_name, warn.reason], ["warn", 1, "right", IDS.ada, "Bo", "be nice"]);
  assert.deepEqual(named(page, "timeout").map(call => call.slice(2, 4)), [[IDS.bo, 600]], "the second strike's 10 minutes");
  assert.equal(named(page, "dm").length, 1);
});

test("Time out on the page does what a removal card's Time out form does: the timeout, a case with their name, the DM and the staff card", options, async () => {
  const id = snowflake();
  const { page } = await sameAsCard({
    seed: rig => aiRemoval(rig, BO, id),
    card: (rig, c) => press(rig, `moderation:to:${IDS.bo}:${c}`, cardOf(rig, c), { modal: "moderation-timeout", fields: { length: String(DAY), reason: "cool off" } }),
    page: rig => method(rig, "act", { member: IDS.bo, what: "timeout", length: "1d", reason: "cool off" }),
  });
  assert.deepEqual(named(page, "timeout").map(call => call.slice(2, 4)), [[IDS.bo, 86_400]]);
  const timeout = page.cases.at(-1)!;
  assert.deepEqual([timeout.kind, timeout.user_name, timeout.timed_minutes, timeout.reason], ["timeout", "Bo", 1440, "cool off"]);
  assert.equal(named(page, "dm").length, 1);
  assert.equal(named(page, "send").filter(call => call[1] === ALERTS).length, 1, "the staff card");
});

test("Kick on the page does what a removal card's Kick form does: told, kicked, a case and a card", options, async () => {
  const id = snowflake();
  const { page } = await sameAsCard({
    seed: rig => aiRemoval(rig, BO, id),
    card: (rig, c) => press(rig, `moderation:kick:${IDS.bo}:${c}`, cardOf(rig, c), { modal: "moderation-kick", fields: { reason: "bye" } }),
    page: rig => method(rig, "act", { member: IDS.bo, what: "kick", reason: "bye" }),
  });
  assert.deepEqual(named(page, "kick").map(call => call[2]), [IDS.bo]);
  assert.deepEqual([page.cases.at(-1)!.kind, page.cases.at(-1)!.user_name], ["kick", "Bo"]);
});

test("Ban on the page does what a removal card's Ban form does: 7 days, a week of messages deleted, an unban timer", options, async () => {
  const id = snowflake();
  const { page } = await sameAsCard({
    seed: rig => aiRemoval(rig, BO, id),
    card: (rig, c) => press(rig, `moderation:ban:${IDS.bo}:${c}`, cardOf(rig, c), { modal: "moderation-ban", fields: { reason: "spam bot", delete: "604800", length: String(7 * DAY) } }),
    page: rig => method(rig, "act", { member: IDS.bo, what: "ban", reason: "spam bot", length: "7d", delete: "week" }),
  });
  const ban = page.cases.at(-1)!;
  assert.equal(ban.kind, "ban");
  assert.deepEqual(named(page, "ban").map(call => call.slice(2)), [[IDS.bo, { reason: `spam bot (by Ada) [case ${ban.case_id}]`, deleteMessageSeconds: 604_800 }]]);
  assert.deepEqual(page.timers.filter(timer => timer.kind === "unban").map(timer => [timer.key, timer.hours]), [[IDS.bo, 168]]);
});

test("Add a note on the page does what History's Add a note does: a note case by the person, nothing sent", options, async () => {
  const id = snowflake();
  const { page } = await sameAsCard({
    seed: rig => aiRemoval(rig, BO, id),
    card: rig => rig.click(`moderation:note:${IDS.bo}`, { modal: "moderation-note", fields: { note: "watch the links" } }),
    page: rig => method(rig, "act", { member: IDS.bo, what: "note", note: "watch the links" }),
  });
  const note = page.cases.at(-1)!;
  assert.deepEqual([note.kind, note.by_id, note.by_name, note.reason, note.strikes], ["note", IDS.ada, "Ada", "watch the links", 0]);
  assert.deepEqual(page.discord, []);
});

test("Remove strike on the page does what History's Remove a strike select does: the strike cleared, kept as a case, the member told how many are left", options, async () => {
  const { card, page } = await sameAsCard({
    seed: async rig => {
      pastStrike(rig, IDS.bo, 2, 1);
      pastStrike(rig, IDS.bo, 1, 2);
      return 2;
    },
    card: async (rig, c) => {
      const history = await rig.command("mod history", { member: IDS.bo });
      ok(history);
      return [history, await rig.click(`moderation:unstrike:${IDS.bo}`, { messageId: rig.lastMessageId(history), values: [String(c)] })];
    },
    page: (rig, c) => method(rig, "unstrike", { case: c }),
    except: ["otherEdits"],
  });
  assert.deepEqual(page.cases.map(row => [row.case_id, row.kind, row.cleared]), [[1, "remove", 0], [2, "remove", 1], [3, "unstrike", 0]]);
  assert.equal(page.cases.at(-1)!.reason, "#2");
  assert.ok((page.queued as unknown[]).some(job => JSON.stringify(job).includes("You have 1 now.")), "told how many are left");
  assert.equal(card.otherEdits.length, 1, "History, drawn again: the card's own message");
  assert.deepEqual(page.otherEdits, [], "the page edits no message of the person's");
});

test("Accept, Keep it and Stop appeals on the page do what the appeal card's buttons do: unbanned, kept and told, stopped; each card drawn answered", options, async () => {
  const { page, seeded } = await sameAsCard({
    seed: async rig => {
      decideWith(rig, {});
      ok(await rig.command("mod ban", { member: IDS.bo, reason: "spam" }));
      const ban = lastCase(rig, IDS.bo);
      ok(await appealFrom(rig, ban, BO));
      ok(await rig.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "loud" }));
      const timeout = lastCase(rig, IDS.cy);
      ok(await appealFrom(rig, timeout, CY));
      return { ban, timeout };
    },
    // The card's Stop their appeals is gone once the appeal is answered: it goes first.
    card: (rig, { ban, timeout }) => inOrder([
      () => press(rig, `moderation:noappeal:${IDS.cy}`, appealCardOf(rig, timeout)),
      () => press(rig, `moderation:keep:${timeout}`, appealCardOf(rig, timeout), { modal: "moderation-answer", fields: { note: "" } }),
      () => press(rig, `moderation:acc:${ban}`, appealCardOf(rig, ban), { modal: "moderation-answer", fields: { note: "Welcome back" } }),
    ]),
    page: (rig, { ban, timeout }) => inOrder([
      () => method(rig, "appeal", { case: timeout, answer: "stop" }),
      () => method(rig, "appeal", { case: timeout, answer: "keep" }),
      () => method(rig, "appeal", { case: ban, answer: "accept", note: "Welcome back" }),
    ]),
  });
  assert.deepEqual([caseOf(page, seeded.ban).status, caseOf(page, seeded.timeout).status], ["accepted", "kept"]);
  assert.deepEqual(named(page, "unban").map(call => call[2]), [IDS.bo]);
  assert.deepEqual(named(page, "dm").map(call => call[1]), [IDS.cy], "the member still in the server is told by DM");
  assert.deepEqual(page.members.filter(row => row.user_id === IDS.cy).map(row => row.no_appeals), [1]);
  assert.equal(page.cards.length, 2, "both appeal cards drawn answered");
});

// ── Every appeal's answer is read with Check my appeal ──

const DM_CHANNEL = "200000000000000077";
/** A press or the Appeal form on the member's DM `dm` (the bot's message to them), as Discord sends it: no server. */
const onDm = (rig: TemplateRig, user: Person, customId: string, dm: string, form?: Record<string, string>) => send(rig, {
  kind: "interaction", guild: null, channel: DM_CHANNEL, user, customId, interaction: { id: snowflake(), token: "rig" }, message: { id: dm },
  ...(form ? { modal: "moderation-appeal", fields: form } : {}),
});
/** Whether a message has the case's Check my appeal button. */
const hasCheck = (message: unknown, caseId: number) => components(message).some(found => found.customId === `moderation:check:${GUILD}:${caseId}` && found.label === "Check my appeal");
/** The member's DM `dm` as the run edited it, once, and Discord took the edit (the module's catch would hide a refused one). */
function editedDm(run: Run, dm: string): Sent {
  const edits = calls(run, "edit").filter(call => call.args[1] === dm);
  assert.equal(edits.length, 1, "the DM they pressed is edited once");
  assert.ok(run.actions.some(action => action.type === "edit" && (action as { messageId?: string }).messageId === dm), "Discord took the edit");
  return edits[0]!.args[2] as Sent;
}

test("Every appeal says its answer comes with Check my appeal, and the page never says the member was DMed when they weren't: a timeout's, a strike's and a ban's appeal from the DM, and one the server's alarm imports, each answered and its DM pressed showing Check my appeal; staff whose page can't DM them read \"Couldn't DM them\", a DM that goes \"Told them by DM.\", and Check my appeal shows the answer", options, async () => {
  const SENT = "Your appeal is with the staff of **Test server**. You'll see the answer when you press **Check my appeal** on this message.";
  const SENT_LINE = /^Appeal sent <t:\d+(:[a-zA-Z])?>\. You'll see the answer when you press Check my appeal on this message\.$/;
  const QUEUED = "Your appeal is sent. You'll see the answer when you press Check my appeal on this message.";
  const KEPT = "The staff of **Test server** looked at your appeal and kept their decision.";
  const NOT_DMED = "Kept. Couldn't DM them. They'll see it when they press Check my appeal.";
  const form = { what: "I didn't mean it", why: "It won't happen again" };
  const gus = newAccount(300, "Gus");

  // The bot's storage: the form is answered in the DM it was sent from.
  const { files } = await assembleTemplate(["moderation"]);
  const bot = files["bot.ts"]!.replace(', { storage: "server" }', "");
  assert.notEqual(bot, files["bot.ts"], "the bot's own storage");
  const rig = await rigWith({ ...files, "bot.ts": bot });
  try {
    decideWith(rig, {});
    ok(await rig.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "loud" }));
    const timeout = lastCase(rig, IDS.cy);
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "be kind" }));
    const strike = lastCase(rig, IDS.cy);
    ok(await rig.command("mod ban", { member: gus.id, reason: "spam" }));
    const ban = lastCase(rig, gus.id);
    const dms = new Map<number, string>();
    for (const [c, who] of [[timeout, CY], [strike, CY], [ban, gus]] as const) {
      const dm = snowflake();
      dms.set(c, dm);
      const sent = await onDm(rig, who, `moderation:appeal:${GUILD}:${c}`, dm, form);
      ok(sent);
      assert.equal(replyText(sent), SENT, `case ${c}: the reply says where the answer is`);
      const edited = editedDm(sent, dm);
      assert.match(edited.content ?? "", SENT_LINE);
      assert.ok(hasCheck(edited, c), `case ${c}: the DM they pressed keeps Check my appeal`);
    }

    // Staff (Bo, Manage Server) answer from the page, which DMs only members of its server: Cy's DM is refused.
    rig.refusals.set(`dm:${IDS.cy}`, PAGE_DM_ELSEWHERE);
    const kept = await method(rig, "appeal", { case: timeout, answer: "keep" }, "manager");
    ok(kept);
    assert.deepEqual(calls(kept, "dm").map(call => call.args[0]), [IDS.cy], "the DM was tried");
    assert.equal(answerText(kept), NOT_DMED, "never \"Told them by DM.\"");
    rig.refusals.delete(`dm:${IDS.cy}`);
    // A DM that goes says so.
    const accepted = await method(rig, "appeal", { case: strike, answer: "accept" });
    ok(accepted);
    assert.equal(answerText(accepted), "Accepted. Told them by DM.");
    // A ban's: no DM is tried, and the words say where they read it.
    const keptBan = await method(rig, "appeal", { case: ban, answer: "keep" }, "manager");
    ok(keptBan);
    assert.deepEqual(calls(keptBan, "dm"), []);
    assert.equal(answerText(keptBan), "Kept. They'll see it when they press Check my appeal.");
    for (const run of [kept, accepted, keptBan]) assert.deepEqual(wordProblems(answerText(run)), [], answerText(run));

    // Check my appeal, on the DM each pressed: the answer, whether or not a DM told them.
    const check = async (c: number, who: Person) => {
      const run = await onDm(rig, who, `moderation:check:${GUILD}:${c}`, dms.get(c)!);
      ok(run);
      return replyText(run);
    };
    assert.equal(await check(timeout, CY), KEPT);
    assert.match(await check(strike, CY), /^\*\*Good news\.\*\* The staff of \*\*Test server\*\* accepted your appeal\. The strike is gone\./);
    assert.equal(await check(ban, gus), KEPT);
  } finally { rig.close(); }

  // The server's storage: the DM's form is queued, and the server's alarm imports it.
  const server = await rigWith();
  try {
    decideWith(server, {});
    ok(await server.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "loud" }));
    const c = lastCase(server, IDS.cy), dm = snowflake();
    const queued = await onDm(server, CY, `moderation:appeal:${GUILD}:${c}`, dm, form);
    ok(queued);
    assert.equal(replyText(queued), `${QUEUED}\nCheck my appeal`, "the reply, and its button");
    assert.ok(hasCheck((queued.actions.find(action => action.type === "reply") as { message?: unknown } | undefined)?.message, c), "the reply has Check my appeal");
    const edited = editedDm(queued, dm);
    assert.match(edited.content ?? "", SENT_LINE);
    assert.ok(hasCheck(edited, c), "the DM they pressed keeps Check my appeal");

    const imported = (await server.alarm("moderation:appeals"))!;
    ok(imported);
    const told = calls(imported, "dm").filter(call => call.args[0] === IDS.cy).map(call => call.args[1] as Sent);
    assert.deepEqual(told.map(message => message.content), [SENT], "the import tells them where the answer is");
    assert.ok(hasCheck(told[0], c), "the import's DM has Check my appeal");

    server.refusals.set(`dm:${IDS.cy}`, PAGE_DM_ELSEWHERE);
    const kept = await method(server, "appeal", { case: c, answer: "keep" }, "manager");
    ok(kept);
    assert.deepEqual(calls(kept, "dm").map(call => call.args[0]), [IDS.cy]);
    assert.equal(answerText(kept), NOT_DMED);
    server.refusals.delete(`dm:${IDS.cy}`);
    const checked = await onDm(server, CY, `moderation:check:${GUILD}:${c}`, dm);
    ok(checked);
    assert.equal(replyText(checked), `Recorded staff answer. Later bans or timeouts may have changed your access.\n\n${KEPT}`);
  } finally { server.close(); }
});

test("End raid mode on the page does what the raid card's End raid mode does: raid mode off, the raid ended, its card drawn ended", options, async () => {
  const people = raiders();
  const { page } = await sameAsCard({
    seed: rig => raidOn(rig, people),
    card: (rig, raid) => press(rig, `moderation:raid:end:${raid}`, raidCardOf(rig)),
    page: (rig, raid) => method(rig, "raid", { raid: String(raid), what: "end" }),
  });
  assert.equal((page.raids as Array<{ state: string }>)[0]!.state, "ended");
  assert.deepEqual(page.raidMode.map(row => row.on_now), [0]);
  assert.ok(page.cards.length >= 1);
});

test("It's not a raid on the page does what the raid card's It's not a raid does: ended as not a raid, the raiders' timeouts lifted", options, async () => {
  const people = raiders();
  const { page } = await sameAsCard({
    seed: rig => raidOn(rig, people),
    card: (rig, raid) => press(rig, `moderation:raid:not:${raid}`, raidCardOf(rig)),
    page: (rig, raid) => method(rig, "raid", { raid: String(raid), what: "not" }),
  });
  assert.equal((page.raids as Array<{ state: string }>)[0]!.state, "not");
  const lifts = (page.queued as Array<{ kind: string; data: { user: string; ms: number; reason: string } }>).filter(job => job.kind === "timeout");
  assert.equal(lifts.filter(job => job.data.reason === "Not a raid" && job.data.ms === 0).length, 3, "the three raiders'");
});

// Security round two, ruling 37: Not a raid and the end of raid mode lift only the raid's own timeouts. Round three,
// ruling 50: by timeoutStillOn's rule (the end the raid set, kept as its queue set each), and a read Discord doesn't
// answer is tried once more from the queue.
test("It's not a raid lifts the raid's own timeouts and holds, each by the end the raid set it to: one staff set since stays, 28 days or 2 hours on a raider, 28 days or 30 minutes on a held account; a read Discord doesn't answer waits for the queue's next try", options, async () => {
  const rig = await rigWith();
  try {
    const { joiners, posts } = raiders();
    decideWith(rig, {});
    for (const user of joiners) ok(await rig.member("join", { user }));
    for (const [i, user] of joiners.slice(0, 3).entries()) ok(await message(rig, "join https://discord.gg/abcdefg", { user, channel: A, id: posts[i]! }));
    const [row] = rig.query<{ raid_id: number; raiders: string; held: string }>("select raid_id, raiders, held from moderation_raids where guild_id = ? and state = 'on'", GUILD);
    const caught = JSON.parse(row!.raiders) as string[], held = (JSON.parse(row!.held) as string[]).filter(user => !caught.includes(user));
    assert.ok(caught.length === 3 && held.length >= 3, `three raiders, three or more held (${held.length})`);
    // The raid's queue runs: its day for the raiders, its hour for the held, the end of each kept.
    all(await fireTimers(rig, "queue"));
    assert.ok([...caught, ...held].every(user => (TIMED_OUT.get(user) ?? 0) > Date.now()), "the raid timed each out");
    // Then Ada sets her own on two raiders and two held accounts.
    for (const [user, duration] of [[caught[0]!, "28d"], [caught[1]!, "2h"], [held[0]!, "28d"], [held[1]!, "30m"]] as const) {
      ok(await rig.command("mod timeout", { member: user, duration, reason: "a real troll" }));
    }
    const ada = new Map([caught[0]!, caught[1]!, held[0]!, held[1]!].map(user => [user, TIMED_OUT.get(user)!]));
    rig.exec("delete from core_queue");

    ok(await method(rig, "raid", { raid: String(row!.raid_id), what: "not" }));
    rig.refusals.set("fetchMember", "Discord is unavailable");
    const unread = all(await fireTimers(rig, "queue"));
    assert.deepEqual(unread.calls.filter(call => call.method === "timeout"), [], "nothing lifted blind");
    const waiting = rig.query<{ tries: number }>("select tries from core_queue where module = 'moderation' and kind = 'timeout'");
    assert.ok(waiting.length > 0 && waiting.every(job => job.tries === 1), "each lift waits for its one more try");
    rig.refusals.delete("fetchMember");
    rig.exec("update core_queue set not_before = 0");
    const ran = all(await fireTimers(rig, "queue"));
    const lifted = ran.calls.filter(call => call.method === "timeout" && call.args[2] === null).map(call => call.args[1]);
    assert.deepEqual([...lifted].sort(), [...caught.slice(2), ...held.slice(2)].sort(), "every timeout still the raid's, and none of Ada's");
    for (const [user, until] of ada) assert.equal(TIMED_OUT.get(user), until, "Ada's stands");
  } finally { rig.close(); }
});

test("Ban the spam accounts on the page does what the raid card's Ban (and its Ban them) does: the raiders queued to be banned once", options, async () => {
  const people = raiders();
  const { page } = await sameAsCard({
    seed: rig => raidOn(rig, people),
    card: async (rig, raid) => {
      const asked = await press(rig, `moderation:raid:ban:${raid}`, raidCardOf(rig));
      ok(asked);
      return [asked, await press(rig, `moderation:raid:banyes:${raid}`, rig.lastMessageId(asked))];
    },
    page: (rig, raid) => method(rig, "raid", { raid: String(raid), what: "ban" }),
  });
  const bans = (page.queued as Array<{ kind: string; data: { user: string; by: string } }>).filter(job => job.kind === "raidban");
  assert.deepEqual(bans.map(job => [job.data.user, job.data.by]), people.joiners.slice(0, 3).map(user => [user.id, "Ada"]));
});

// Security round one, ruling 6: "Ban 3 accounts?" bans those 3, whoever was caught after the window opened.
test("Ban the spam accounts bans as many as its window counted, the first caught first, and says how many were caught since; the next press bans those", options, async () => {
  const rig = await rigWith();
  try {
    const raid = await raidOn(rig, raiders());
    decideWith(rig, {});
    const overview = await rig.pageAs("owner", "data", "moderation_overview");
    ok(overview);
    const shown = (overview.outcome.result as { raid: { accounts: number; ban_title: string } }).raid;
    assert.deepEqual([shown.accounts, shown.ban_title], [3, "Ban 3 accounts?"], "the window opens on three");
    // Two more spam accounts are caught while it is open.
    const [row] = rig.query<{ raiders: string }>("select raiders from moderation_raids where guild_id = ? and raid_id = ?", GUILD, raid);
    const first = JSON.parse(row!.raiders) as string[], later = [newAccount(1, "K1").id, newAccount(1, "K2").id];
    rig.exec("update moderation_raids set raiders = ? where guild_id = ? and raid_id = ?", JSON.stringify([...first, ...later]), GUILD, raid);

    const pressed = await method(rig, "raid", { raid: String(raid), what: "ban", accounts: shown.accounts });
    ok(pressed);
    assert.deepEqual(pressed.outcome.result, { done: "Banning 3 accounts. 2 more joined since." });
    const queued = () => rig.query<{ data: string }>("select data from core_queue where module = 'moderation' and kind = 'raidban' order by id").map(job => (JSON.parse(job.data) as { user: string }).user);
    assert.deepEqual(queued(), first, "the three the window counted");
    const again = await rig.pageAs("owner", "data", "moderation_overview");
    ok(again);
    assert.equal((again.outcome.result as { raid: { accounts: number } }).raid.accounts, 2, "the two caught since are left");

    // A count past those left (an old window) bans those left, and no one twice.
    const next = await method(rig, "raid", { raid: String(raid), what: "ban", accounts: 5 });
    ok(next);
    assert.deepEqual(next.outcome.result, { done: "Banning 2 accounts." });
    assert.deepEqual(queued(), [...first, ...later]);
  } finally { rig.close(); }
});

test("Time out on the page for a member whose only case is an open Unsure flag leaves the flag open, as the spec says (the Unsure card's Time out makes it a right call)", options, async () => {
  const id = snowflake(), lee = newAccount(200, "Lee");
  const { card, page, seeded } = await sameAsCard({
    seed: rig => unsureFlag(rig, lee, id),
    card: (rig, c) => press(rig, `moderation:to:${lee.id}:${c}`, cardOf(rig, c), { modal: "moderation-timeout", fields: { length: "3600000", reason: "" } }),
    page: rig => method(rig, "act", { member: lee.id, what: "timeout", length: "1h" }),
    // On purpose (spec 3.7, act: "never marks a flag right from the page"): the flag, its card and the staff card's name.
    except: ["cases", "cards", "discord", "rules"],
  });
  assert.equal(caseOf(card, seeded).status, "right", "the card's Time out answers the flag");
  assert.equal(caseOf(page, seeded).status, "open", "the page's leaves it to answer");
  assert.deepEqual(page.cards, []);
  assert.deepEqual(named(page, "timeout"), named(card, "timeout"), "the same timeout");
  assert.deepEqual(page.cases.at(-1)!.kind, "timeout");
});

test("Time out on the page for a member whose only case is an open Unsure flag names them on the new case, as the Unsure card's Time out does", options, async () => {
  const rig = await rigWith();
  try {
    const lee = newAccount(200, "Lee");
    await unsureFlag(rig, lee, snowflake());
    decideWith(rig, {});
    ok(await method(rig, "act", { member: lee.id, what: "timeout", length: "1h" }));
    const [made] = rig.query<{ user_name: string; user_avatar: string }>("select user_name, user_avatar from moderation_cases where guild_id = ? and user_id = ? and kind = 'timeout'", GUILD, lee.id);
    assert.equal(made?.user_name, "Lee");
  } finally { rig.close(); }
});

// Security round two, ruling 38: whether a timeout is still the case's own is read first, and unread is no.
test("Undo and Accept that would lift a timeout, when Discord doesn't answer the read of it: refused \"Discord didn't answer. Try again in a minute.\" on the card and the page, and nothing changes; answered, they go through", options, async () => {
  const rig = await rigWith(["moderation"], { steps: "1 = 10m" });
  try {
    const removal = await aiRemoval(rig, CY, snowflake());
    decideWith(rig, {});
    ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
    const timeout = lastCase(rig, IDS.bo);
    ok(await appealFrom(rig, timeout, BO));
    assert.ok([removal, timeout].every(id => cases(rig).find(c => c.case_id === id)!.timed_out_until > Date.now()), "both timed them out");
    const words = "Discord didn't answer. Try again in a minute.";
    const before = cases(rig);
    rig.refusals.set("fetchMember", "Discord is unavailable");
    const runs = [
      await method(rig, "undo", { case: timeout }), await method(rig, "appeal", { case: timeout, answer: "accept" }), await method(rig, "undo", { case: removal }),
    ];
    for (const run of runs) refused(run, words);
    const cards = [await press(rig, `moderation:sundo:${timeout}`, cardOf(rig, timeout)), await press(rig, `moderation:undo:${removal}`, cardOf(rig, removal))];
    for (const run of cards) assert.equal(replyText(run), words);
    for (const run of [...runs, ...cards]) assert.deepEqual(actsOf(run).filter(act => act !== "reply"), [], "nothing lifted, put back or drawn");
    assert.deepEqual(cases(rig), before, "every case as it was, and the appeal still waits");
    assert.equal(appealOf(rig, timeout)?.answer, undefined);

    rig.refusals.delete("fetchMember");
    ok(await method(rig, "undo", { case: removal }));
    ok(await method(rig, "appeal", { case: timeout, answer: "accept" }));
    assert.deepEqual([statusOf(rig, removal), statusOf(rig, timeout)], ["undone", "accepted"]);
  } finally { rig.close(); }
});

test("Undo on the page after a Right call is refused, as the handled card has no Undo", options, async () => {
  const rig = await rigWith();
  try {
    const c = await aiRemoval(rig, BO, snowflake());
    decideWith(rig, {});
    const right = await press(rig, `moderation:right:${c}`, cardOf(rig, c));
    ok(right);
    const drawn = right.calls.filter(call => call.method === "edit").at(-1)!.args[2];
    assert.deepEqual(components(drawn).map(found => found.label), ["History", "Kick", "Ban"], "no Undo on the handled card");
    const undo = await method(rig, "undo", { case: c });
    refused(undo, "Someone already handled this.");
    assert.equal(statusOf(rig, c), "right");
  } finally { rig.close(); }
});

test("After the bot deletes a held Protect minors message, its case is a right call by the bot: it leaves Needs a look and its count, History has it, and the page offers no Undo, as its card has none; one staff deleted first is left as they left it", options, async () => {
  const rig = await rigWith(await heldFiles());
  try {
    const [up, early] = [snowflake(), snowflake()];
    const c = await minorsFlag(rig, newAccount(200, "Kid"), up);
    const staffs = await minorsFlag(rig, newAccount(200, "Pip"), early);
    decideWith(rig, {});
    ok(await press(rig, `moderation:del:${staffs}`, cardOf(rig, staffs)));
    const open = async () => {
      const run = await rig.pageAs("owner", "data", "moderation_cases", { view: "open", limit: 25 });
      ok(run);
      return run.outcome.result as { rows: Array<Record<string, unknown>>; total: number };
    };
    const before = await open();
    assert.deepEqual(before.rows.filter(row => row.case_id === c || row.case_id === staffs).map(row => row.case_id), [c], "the held one is open before the timer");

    const [deleted] = await fireTimers(rig, "minors");
    assert.ok(deleted, "the 10-minute timer fired");
    ok(deleted);
    assert.deepEqual(deletedIds(deleted), [up], "only the message still up is deleted");
    const drawn = deleted.calls.filter(call => call.method === "edit" && call.args[1] === cardOf(rig, c)).at(-1)!.args[2] as { embeds?: Array<{ title?: string }> };
    assert.match(drawn.embeds?.[0]?.title ?? "", /^Deleted · /);
    assert.deepEqual(components(drawn).map(found => found.label), ["History", "Kick", "Ban"], "no Undo on the card");
    const stored = (id: number) => rig.query<{ status: string; handled_by: string }>("select status, handled_by from moderation_cases where guild_id = ? and case_id = ?", GUILD, id)[0];
    assert.deepEqual({ ...stored(c) }, { status: "right", handled_by: "" }, "a right call by the bot");
    assert.deepEqual({ ...stored(staffs) }, { status: "right", handled_by: IDS.ada }, "staff's Delete it stands");

    const after = await open();
    assert.deepEqual(after.rows.filter(row => row.case_id === c), [], "it left Needs a look");
    assert.equal(after.total, before.total - 1, "and its count");
    const overview = await rig.pageAs("owner", "data", "moderation_overview");
    ok(overview);
    assert.equal((overview.outcome.result as { open: number }).open, after.total, "the tile too");
    assert.ok((await rowsOf(rig, { view: "all", limit: 50 })).some(row => row.case_id === c), "History has it");
    const window = await rig.pageAs("owner", "data", "moderation_case", { case: c });
    ok(window);
    const detail = window.outcome.result as Record<string, unknown>;
    assert.deepEqual([detail.can_undo, detail.can_right, detail.stands_line], [false, false, "Marked a right call."]);
    refused(await method(rig, "undo", { case: c }), "Someone already handled this.");
  } finally { rig.close(); }
});

// Security round three, ruling 47: a held message the bot couldn't delete is still up, and every line says so.
test("A held Protect minors message the bot couldn't delete at its 10 minutes (no Manage Messages there): its row, Delete it's line and its window say it is still up and why, as its card does; Delete it is refused in those words", options, async () => {
  const rig = await rigWith(await heldFiles());
  try {
    const kid = newAccount(200, "Kid"), id = snowflake();
    const c = await minorsFlag(rig, kid, id);
    decideWith(rig, {});
    rig.refusals.set("deleteMessage", NO_DELETE);
    const [timer] = await fireTimers(rig, "minors");
    ok(timer);
    assert.equal(statusOf(rig, c), "open", "the delete was refused, so the case stays open");
    const drawn = timer.calls.filter(call => call.method === "edit" && call.args[1] === cardOf(rig, c)).at(-1)!.args[2] as { embeds?: Array<{ fields?: Array<{ name: string; value: string }> }> };
    assert.match(drawn.embeds?.[0]?.fields?.find(field => field.name === "Done")?.value ?? "", /Couldn't delete it\. The bot needs Manage Messages in <#\d+>\./, "the card says so");

    const [row] = (await rowsOf(rig, { view: "open", limit: 25 })).filter(found => found.case_id === c);
    assert.deepEqual([row?.note_line, row?.delete_line, row?.message_id], ["The bot couldn't delete it. It needs Manage Messages in that channel.", "It goes now. Kid stays timed out.", id]);
    const window = await rig.pageAs("owner", "data", "moderation_case", { case: c });
    ok(window);
    assert.equal((window.outcome.result as Record<string, unknown>).report_line, "The bot couldn't delete it. It needs Manage Messages in that channel. If it's real, report their account to Discord: open their profile, press ⋯ and Report. The message is still up, so you can report it. How to report: dis.gd/report.");
    refused(await method(rig, "answer", { case: c, answer: "delete" }), "The bot can't delete messages in that channel. Give it Manage Messages there.");
    assert.equal(statusOf(rig, c), "open");
  } finally { rig.close(); }
});

// ── 2. Allow appeals ──

test("Allow appeals on the page undoes Stop their appeals: a later appeal is taken, and it is kept as a case of kind allowappeals", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "be kind" }));
    const first = lastCase(rig, IDS.cy);
    ok(await appealFrom(rig, first, CY));
    ok(await press(rig, `moderation:noappeal:${IDS.cy}`, appealCardOf(rig, first)));
    assert.equal(noAppeals(rig, IDS.cy), 1);
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "again" }));
    const second = lastCase(rig, IDS.cy);
    assert.equal((calls(await appealFrom(rig, second, CY), "dm").at(-1)?.args[1] as { content: string }).content, "Test server isn't taking appeals from you.", "stopped");
    assert.equal(appealOf(rig, second), null);

    const allowed = await method(rig, "allow_appeals", { member: IDS.cy });
    ok(allowed);
    assert.deepEqual(allowed.outcome.result, { done: "They can appeal again." });
    assert.equal(noAppeals(rig, IDS.cy), 0);
    const [kept] = rig.query("select kind, status, by_id, by_name, user_name from moderation_cases where guild_id = ? and user_id = ? order by case_id desc limit 1", GUILD, IDS.cy);
    assert.deepEqual(kept, { kind: "allowappeals", status: "right", by_id: IDS.ada, by_name: "Ada", user_name: "Cy" });

    const again = await appealFrom(rig, second, CY);
    ok(again);
    assert.equal((calls(again, "dm").at(-1)?.args[1] as { content: string }).content, "Your appeal is with the staff of **Test server**. You'll see the answer when you press **Check my appeal** on this message.");
    assert.ok(appealOf(rig, second), "their appeal is kept");
  } finally { rig.close(); }
});

test("Allow appeals refuses \"Their appeals aren't stopped.\" for someone whose appeals aren't stopped, and keeps no case", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    ok(await rig.command("mod warn", { member: IDS.cy, reason: "be kind" }));
    const before = cases(rig).length;
    refused(await method(rig, "allow_appeals", { member: IDS.cy }), "Their appeals aren't stopped.");
    refused(await method(rig, "allow_appeals", { member: IDS.bo }), "Their appeals aren't stopped.");
    const warned = lastCase(rig, IDS.cy);
    ok(await appealFrom(rig, warned, CY));
    ok(await method(rig, "appeal", { case: warned, answer: "stop" }));
    ok(await method(rig, "allow_appeals", { member: IDS.cy }));
    refused(await method(rig, "allow_appeals", { member: IDS.cy }), "Their appeals aren't stopped.");
    assert.equal(cases(rig).filter(c => c.kind === "allowappeals").length, 1, "only the one that allowed them");
    assert.equal(cases(rig).length, before + 1);
  } finally { rig.close(); }
});

// ── 3. Refusals, each in the page's words ──

/** One refusal: the method, why (the spec's name for it), the words it must give, and whether Discord may have been asked to act. */
interface Refusal { method: string; why: string; words: string; run: Run; quiet: boolean }

let sweeping: Promise<Refusal[]> | undefined;
/**
 * Every refusal of the seven methods one rig can reach (each row of the spec's 4.3 table a page can get to, and each
 * fixed refusal), made once for the tests below. Not reachable from a page, by design: endRaid's "handled" (a raid that
 * isn't running is "That raid is over." first), answerAppeal's and removeStrike's "gone" and removeStrike's "nothing"
 * (the method's own checks come first, in the same words), actOnMember's "nothing" (the page sends only the forms' choices).
 */
const sweep = () => (sweeping ??= refusals());

async function refusals(): Promise<Refusal[]> {
  TIMED_OUT.clear();
  const rig = await rigWith();
  const found: Refusal[] = [];
  const call = (name: string, args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}) => method(rig, name, args, who, as);
  const no = async (name: string, why: string, words: string, run: Promise<Run>, quiet = true) => { found.push({ method: name, why, words, run: await run, quiet }); };
  const done = async (run: Promise<Run>) => ok(await run);
  try {
    const [wes, una, kay, zed, nia, pia, ola, quinn, mo, ivy] = ["Wes", "Una", "Kay", "Zed", "Nia", "Pia", "Ola", "Quinn", "Mo", "Ivy"].map(name => newAccount(300, name)) as [Person, Person, Person, Person, Person, Person, Person, Person, Person, Person];
    const removal = await aiRemoval(rig, wes, snowflake());
    const kept = await aiRemoval(rig, una, snowflake(), RUDER, A);
    rig.exec("update moderation_cases set status = 'kept' where guild_id = ? and case_id = ?", GUILD, kept);
    const unsure = await unsureFlag(rig, kay, snowflake());
    decideWith(rig, {});
    ok(await rig.command("mod kick", { member: zed.id, reason: "spam" }));
    const kick = lastCase(rig, zed.id);
    ok(await rig.command("mod ban", { member: nia.id, reason: "spam" }));
    const ban = lastCase(rig, nia.id);
    ok(await appealFrom(rig, ban, nia));
    ok(await rig.command("mod timeout", { member: pia.id, duration: "1h", reason: "loud" }));
    const timeout = lastCase(rig, pia.id);
    ok(await appealFrom(rig, timeout, pia));
    ok(await rig.command("mod warn", { member: pia.id, reason: "be kind" }));
    const warn = lastCase(rig, pia.id);
    ok(await rig.command("mod warn", { member: ola.id, reason: "rude" }));
    const ticketed = lastCase(rig, ola.id);
    rig.exec("update moderation_cases set appeal = ? where guild_id = ? and case_id = ?",
      JSON.stringify({ what: "I was kind", why: "", at: Date.now(), dm: "", gone: false, ticket: 4, ticketChannel: "200000000000000099" }), GUILD, ticketed);
    pastStrike(rig, wes.id, 60, 900);

    // moderation_answer
    await no("answer", "caseGone", "That case is gone.", call("answer", { case: 9999, answer: "right" }));
    await no("answer", "wrongCase", "That doesn't fit this case.", call("answer", { case: removal, answer: "fine" }));
    await no("answer", "wrongCase", "That doesn't fit this case.", call("answer", { case: removal, answer: "remove" }));
    await no("answer", "wrongCase", "That doesn't fit this case.", call("answer", { case: unsure, answer: "joke" }));
    await done(call("answer", { case: removal, answer: "right" }));
    await no("answer", "handled", "Someone already handled this.", call("answer", { case: removal, answer: "right" }));
    rig.refusals.set("deleteMessage", NO_DELETE);
    // Security round three, ruling 47: a delete the bot has no Manage Messages for says so.
    await no("answer", "discord", "The bot can't delete messages in that channel. Give it Manage Messages there.", call("answer", { case: unsure, answer: "remove", strike: false }), false);
    rig.refusals.delete("deleteMessage");
    // The builder's preview, viewing as a stand-in with no permissions: camel lets the call in, the module's own check doesn't.
    await no("answer", "staff", "Only staff can do this.", call("answer", { case: unsure, answer: "fine" }, "member", { rights: "manager", preview: true }));

    // moderation_undo
    await no("undo", "caseGone", "That case is gone.", call("undo", { case: 9999 }));
    await no("undo", "cannotUndo", "This can't be undone.", call("undo", { case: kick }));
    await no("undo", "cannotUndo", "This can't be undone.", call("undo", { case: unsure }));
    await no("undo", "handled", "Someone already handled this.", call("undo", { case: kept }));
    await no("undo", "permission", "You need Ban Members in this server to do that.", call("undo", { case: ban }, "manager"));
    rig.refusals.set("unban", BUSY);
    await no("undo", "discord", "Discord asked the bot to wait. Press Undo again in a minute.", call("undo", { case: ban }), false);
    // An error the module doesn't know: the host's own words never reach the page (security round one, ruling 15).
    rig.refusals.set("unban", "bridge closed before the call returned (ECONNRESET 10.0.3.7:4100)");
    await no("undo", "discord", "Discord said no. Try again in a minute.", call("undo", { case: ban }), false);
    rig.refusals.delete("unban");
    // Lifting a timeout takes Timeout Members, as setting one does (security round one, ruling 3).
    await no("undo", "permission", "You need Timeout Members in this server to do that.", call("undo", { case: timeout }, "manager"));
    await no("appeal", "permission", "You need Timeout Members in this server to do that.", call("appeal", { case: timeout, answer: "accept" }, "manager"));
    await done(call("undo", { case: timeout }));
    await no("undo", "alreadyUndone", "This is already undone.", call("undo", { case: timeout }));

    // moderation_unstrike
    await no("unstrike", "strikeGone", "That strike is gone.", call("unstrike", { case: 9999 }));
    await no("unstrike", "strikeGone", "That strike is gone.", call("unstrike", { case: kick }));
    await no("unstrike", "strikeDone", "That strike doesn't count any more.", call("unstrike", { case: 900 }));
    await done(call("unstrike", { case: warn }));
    await no("unstrike", "strikeDone", "That strike doesn't count any more.", call("unstrike", { case: warn }));

    // moderation_act
    await no("act", "reload", RELOAD, call("act", { member: "abc", what: "warn", reason: "rude" }));
    await no("act", "reload", RELOAD, call("act", { member: wes.id, what: "ban", length: "1w" }));
    await no("act", "reload", RELOAD, call("act", { member: wes.id, what: "timeout", length: "forever" }));
    await no("act", "writeReason", "Write a reason first.", call("act", { member: wes.id, what: "warn" }));
    await no("act", "writeReason", "Write a reason first.", call("act", { member: wes.id, what: "warn", reason: "   " }));
    await no("act", "writeNote", "Write the note first.", call("act", { member: wes.id, what: "note" }));
    await no("act", "writeNote", "Write the note first.", call("act", { member: wes.id, what: "note", note: " \n " }));
    for (const [what, permission] of [["ban", "Ban Members"], ["kick", "Kick Members"], ["timeout", "Timeout Members"], ["warn", "Timeout Members"]] as const) {
      await no("act", "permission", `You need ${permission} in this server to do that.`, call("act", { member: wes.id, what, reason: "rude" }, "manager"));
    }
    // Mo and Ivy are moderators by the same role: Mo may time out, kick and ban, but not someone as high as him.
    rig.roles.set(mo.id, new Set([MODERATOR]));
    rig.roles.set(ivy.id, new Set([MODERATOR]));
    rig.inServer.set(`${GUILD}:${mo.id}`, ["manageServer", "timeout", "kick", "ban"]);
    const asMo = (args: Record<string, unknown>) => rig.page("method", "moderation_act", args, { user: mo, rights: "manager" });
    await no("act", "target", "You can only time out members whose highest role is below yours.", asMo({ member: ivy.id, what: "timeout" }));
    await no("act", "target", "Nobody can ban the server's owner.", asMo({ member: IDS.ada, what: "ban" }));
    await no("act", "target", "You can't ban yourself.", call("act", { member: IDS.ada, what: "ban" }));
    rig.botRole = null;
    await no("act", "bot", "The bot can't do that. Check its role and permissions in Discord.", call("act", { member: quinn.id, what: "ban" }));
    await no("act", "bot", "The bot can't do that. Check its role and permissions in Discord.", call("act", { member: quinn.id, what: "kick" }));
    rig.botRole = undefined;
    setRow(rig, "", "removals", { [String(Math.floor(Date.now() / 60_000))]: 20 });
    await no("act", "limit", "camel lets a bot ban 20 people in 10 minutes. Try again in a few minutes, or time them out now.", call("act", { member: quinn.id, what: "ban" }));
    rig.exec("delete from moderation_server where guild_id = '' and key = 'removals'");
    // Nor do Discord's own (the host passes on its status and code).
    rig.refusals.set("ban", "Discord refused it: 403 (50001) Missing Access");
    await no("act", "discord", "Discord said no. Try again in a minute.", call("act", { member: quinn.id, what: "ban" }), false);
    rig.refusals.set("ban", BOT_BELOW);
    // Quinn has no case with a name, so his member's (code review L6), as a live server names him.
    const named = host.fetchMember!;
    host.fetchMember = async function (this: unknown, ...args: unknown[]) {
      const member = (await named.apply(this, args)) as Record<string, unknown> | null;
      return member && args[1] === quinn.id ? { ...member, name: "Quinn" } : member;
    };
    try {
      await no("act", "discord", "Discord won't let the bot ban Quinn. Its role must be above theirs (Server Settings > Roles), and it needs Ban Members.", call("act", { member: quinn.id, what: "ban" }), false);
    } finally { host.fetchMember = named; }
    rig.refusals.delete("ban");

    // moderation_allow_appeals
    await no("allow_appeals", "reload", RELOAD, call("allow_appeals", { member: "abc" }));
    await no("allow_appeals", "notStopped", "Their appeals aren't stopped.", call("allow_appeals", { member: wes.id }));

    // moderation_appeal
    await no("appeal", "appealGone", "That appeal is gone.", call("appeal", { case: 9999, answer: "accept" }));
    await no("appeal", "appealGone", "That appeal is gone.", call("appeal", { case: removal, answer: "keep" }));
    await no("appeal", "appealGone", "That appeal is gone.", call("appeal", { case: removal, answer: "stop" }));
    await no("appeal", "inTicket", "This appeal is in a ticket. Answer it there.", call("appeal", { case: ticketed, answer: "accept" }));
    await no("appeal", "permission", "You need Ban Members in this server to do that.", call("appeal", { case: ban, answer: "accept" }, "manager"));
    rig.refusals.set("unban", BUSY);
    await no("appeal", "discord", "Discord asked the bot to wait. Press Accept again in a minute.", call("appeal", { case: ban, answer: "accept" }), false);
    rig.refusals.delete("unban");
    await done(call("appeal", { case: ban, answer: "stop" }));
    await no("appeal", "alreadyStopped", "Their appeals are already stopped.", call("appeal", { case: ban, answer: "stop" }));
    await done(call("appeal", { case: ban, answer: "accept" }));
    await no("appeal", "handled", "Someone already handled this.", call("appeal", { case: ban, answer: "keep" }));
    await no("appeal", "handled", "Someone already handled this.", call("appeal", { case: ban, answer: "accept" }));

    // moderation_raid
    await no("raid", "reload", RELOAD, call("raid", { raid: "abc", what: "end" }));
    await no("raid", "raidOver", "That raid is over.", call("raid", { raid: "1", what: "end" }));
    const raid = await raidOn(rig, raiders());
    decideWith(rig, {});
    await no("raid", "raidOver", "That raid is over.", call("raid", { raid: String(raid + 1), what: "end" }));
    await no("raid", "permission", "You need Ban Members in this server to do that.", call("raid", { raid: String(raid), what: "ban" }, "manager"));
    await no("raid", "permission", "You need Timeout Members in this server to do that.", call("raid", { raid: String(raid), what: "not" }, "manager"));
    await done(call("raid", { raid: String(raid), what: "ban" }));
    await no("raid", "handled", "They're already being banned.", call("raid", { raid: String(raid), what: "ban" }));
    await done(call("raid", { raid: String(raid), what: "end" }));
    await no("raid", "raidOver", "That raid is over.", call("raid", { raid: String(raid), what: "end" }));
    await no("raid", "raidOver", "That raid is over.", call("raid", { raid: String(raid), what: "not" }));
    await no("raid", "raidOver", "That raid is over.", call("raid", { raid: String(raid), what: "ban" }));
    return found;
  } finally { rig.close(); }
}

async function refusalsFor(method: string, why: string): Promise<Refusal[]> {
  const found = (await sweep()).filter(refusal => refusal.method === method && refusal.why === why);
  assert.ok(found.length, `the sweep has ${method}'s ${why}`);
  return found;
}
const allRefused = async (method: string, why: string, words: string) => {
  for (const refusal of await refusalsFor(method, why)) refused(refusal.run, words);
};

test("A flag that is no longer open: the page's Right call is refused \"Someone already handled this.\"", options, async () => {
  await allRefused("answer", "handled", "Someone already handled this.");
});

test("Undo on the page of what is already undone is refused \"This is already undone.\"", options, async () => {
  await allRefused("undo", "alreadyUndone", "This is already undone.");
});

test("An appeal that is already answered: Accept and Keep it on the page are refused \"Someone already handled this.\"", options, async () => {
  await allRefused("appeal", "handled", "Someone already handled this.");
});

test("A raid that is not the one running (another id, one already ended, none at all) is refused \"That raid is over.\"", options, async () => {
  assert.equal((await refusalsFor("raid", "raidOver")).length, 5);
  await allRefused("raid", "raidOver", "That raid is over.");
});

test("Warn on the page with no reason (or only spaces) is refused \"Write a reason first.\"", options, async () => {
  await allRefused("act", "writeReason", "Write a reason first.");
});

test("Add a note on the page with no words is refused \"Write the note first.\"", options, async () => {
  await allRefused("act", "writeNote", "Write the note first.");
});

test("Acting on a member whose highest role is as high as the viewer's is refused in the roles' own words", options, async () => {
  const [above] = await refusalsFor("act", "target");
  refused(above!.run, "You can only time out members whose highest role is below yours.");
  assert.deepEqual(actsOf(above!.run), []);
});

test("Acting on a member above the bot's role is refused \"The bot can't do that. Check its role and permissions in Discord.\"", options, async () => {
  await allRefused("act", "bot", "The bot can't do that. Check its role and permissions in Discord.");
  for (const refusal of await refusalsFor("act", "bot")) assert.deepEqual(actsOf(refusal.run), [], "known before anyone is told");
});

test("Every refusal the seven methods can give is in the page's words: whole sentences with no mention, channel, time tag or id, and none of them acts", options, async () => {
  const all = await sweep();
  assert.deepEqual([...new Set(all.map(refusal => refusal.method))].sort(), ["act", "allow_appeals", "answer", "appeal", "raid", "undo", "unstrike"]);
  for (const refusal of all) {
    const at = `${refusal.method} (${refusal.why})`;
    assert.equal(refusal.run.outcome.error, refusal.words, at);
    assert.deepEqual(wordProblems(refusal.run.outcome.error ?? ""), [], `${at}: ${refusal.run.outcome.error}`);
    if (refusal.quiet) assert.deepEqual(actsOf(refusal.run), [], `${at} asked Discord to act`);
  }
  // The methods' own fixed refusals (spec 4.3), each reached.
  const fixed = [RELOAD, "That case is gone.", "This is already undone.", "That strike is gone.", "That strike doesn't count any more.", "Write a reason first.",
    "Write the note first.", "That appeal is gone.", "This appeal is in a ticket. Answer it there.", "Their appeals are already stopped.", "Their appeals aren't stopped.",
    "That raid is over.", "Someone already handled this."];
  for (const words of fixed) assert.ok(all.some(refusal => refusal.words === words), `never reached: ${words}`);
  // And each row of 4.3's table a page can reach.
  for (const why of ["staff", "permission", "handled", "wrongCase", "cannotUndo", "target", "bot", "limit", "discord"]) assert.ok(all.some(refusal => refusal.why === why), `never reached: ${why}`);
});

test("The page's methods never fail for something the person can fix: every refusal is the bot's own no (reason refused), and nothing is logged as a crash", options, async () => {
  for (const refusal of await sweep()) {
    const at = `${refusal.method} (${refusal.why})`;
    assert.equal(refusal.run.outcome.reason, "refused", `${at}: ${refusal.run.outcome.error}`);
    assert.deepEqual(refusal.run.logs.filter(line => /^error:|\b[A-Z][a-zA-Z]*Error\b|\n\s+at /.test(line)), [], at);
  }
});

// ── 4. An appeal in a ticket ──

/** Bo's timeout, appealed from his DM in a bot with Tickets: it becomes a ticket. */
async function ticketedAppeal(rig: TemplateRig) {
  ok(await rig.command("ticket panel", {}, { channel: IDS.general }));
  decideWith(rig, {});
  ok(await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" }));
  const caseId = lastCase(rig, IDS.bo);
  ok(await appealFrom(rig, caseId, BO));
  const appeal = appealOf(rig, caseId);
  assert.ok(appeal?.ticket && appeal.ticketChannel, "the appeal became a ticket");
  return { caseId, ticket: appeal!.ticket!, channel: appeal!.ticketChannel! };
}
const ticketRow = (rig: TemplateRig, number: number) =>
  rig.query<{ status: string; outcome: string; closed_by: string }>("select status, outcome, closed_by from tickets_tickets where guild_id = ? and number = ?", GUILD, number)[0]!;

test("An appeal in a ticket (its channel kept): its row has no buttons and names the ticket, and Accept and Keep it are refused \"This appeal is in a ticket. Answer it there.\"", options, async () => {
  const rig = await rigWith(["moderation", "tickets"]);
  try {
    const { caseId, ticket, channel } = await ticketedAppeal(rig);
    const row = (await rowsOf(rig, { view: "appeals" })).find(found => found.case_id === caseId);
    assert.ok(row, "listed under Appeals");
    assert.deepEqual([row.can_answer, row.can_accept], [false, false]);
    assert.equal(row.ticket_id, channel);
    assert.equal(row.ticket_name, `ticket ${ticket}`, "a thread isn't in the server's channel list");
    assert.deepEqual([row.accept_line, row.keep_line], [undefined, undefined]);
    for (const answer of ["accept", "keep"]) refused(await method(rig, "appeal", { case: caseId, answer }), "This appeal is in a ticket. Answer it there.");
    // Look ruling 11: Undo waits beside Accept only for an appeal the page answers; one in a ticket keeps it.
    const window = await rig.pageAs("owner", "data", "moderation_case", { case: caseId });
    ok(window);
    const detail = window.outcome.result as Record<string, unknown>;
    assert.deepEqual([detail.can_undo, detail.can_accept], [true, false]);
    // Look ruling 14: the case window says where to answer it, as its row does.
    assert.deepEqual([detail.ticket_id, detail.ticket_name], [row.ticket_id, row.ticket_name]);
    assert.equal(statusOf(rig, caseId), "right");
    assert.equal(ticketRow(rig, ticket).status, "open");
  } finally { rig.close(); }
});

test("An older appeal in a ticket (only its number kept) is answered on the page like any other, and its ticket is closed with the answer", options, async () => {
  const rig = await rigWith(["moderation", "tickets"]);
  try {
    const { caseId, ticket } = await ticketedAppeal(rig);
    rig.exec("update moderation_cases set appeal = json_remove(appeal, '$.ticketChannel') where guild_id = ? and case_id = ?", GUILD, caseId);
    const row = (await rowsOf(rig, { view: "appeals" })).find(found => found.case_id === caseId);
    assert.ok(row, "listed under Appeals");
    assert.deepEqual([row.can_answer, row.can_accept], [true, true]);
    assert.deepEqual([row.ticket_id, row.ticket_name], [undefined, undefined]);
    assert.equal(typeof row.keep_line, "string");
    ok(await method(rig, "appeal", { case: caseId, answer: "keep" }));
    assert.equal(statusOf(rig, caseId), "kept");
    assert.deepEqual(ticketRow(rig, ticket), { status: "closed", outcome: "Kept", closed_by: IDS.ada });
  } finally { rig.close(); }
});

// ── 5. Old tabs ──

test("An old tab's Time out and Ban with no fields take the forms' starting choices: 1 hour; forever, with the last day's messages deleted", options, async () => {
  const ids = [snowflake(), snowflake()];
  const { page } = await sameAsCard({
    seed: async rig => [await aiRemoval(rig, BO, ids[0]!), await aiRemoval(rig, CY, ids[1]!, RUDER, A)] as const,
    card: (rig, [bo, cy]) => inOrder([
      () => press(rig, `moderation:to:${IDS.bo}:${bo}`, cardOf(rig, bo), { modal: "moderation-timeout", fields: {} }),
      () => press(rig, `moderation:ban:${IDS.cy}:${cy}`, cardOf(rig, cy), { modal: "moderation-ban", fields: {} }),
    ]),
    page: rig => inOrder([
      () => method(rig, "act", { member: IDS.bo, what: "timeout" }),
      () => method(rig, "act", { member: IDS.cy, what: "ban" }),
    ]),
  });
  assert.deepEqual(named(page, "timeout").map(call => call.slice(2, 4)), [[IDS.bo, 3600]]);
  const ban = page.cases.filter(row => row.user_id === IDS.cy && row.kind === "ban");
  assert.equal(ban.length, 1);
  assert.deepEqual(named(page, "ban").map(call => call.slice(2)), [[IDS.cy, { reason: `No reason given (by Ada) [case ${ban[0]!.case_id}]`, deleteMessageSeconds: 86_400 }]]);
  assert.deepEqual(page.timers.filter(timer => timer.kind === "unban"), [], "forever: no unban timer");
});

test("An old tab's Warn with no fields is refused \"Write a reason first.\" and writes nothing: no empty warning", options, async () => {
  const rig = await rigWith();
  try {
    await aiRemoval(rig, BO, snowflake());
    decideWith(rig, {});
    const before = cases(rig);
    const run = await method(rig, "act", { member: IDS.bo, what: "warn" });
    refused(run, "Write a reason first.");
    assert.deepEqual(cases(rig), before);
    assert.deepEqual(run.sql.filter(statement => /^\s*(insert|update|delete|replace)\b/i.test(statement) && /moderation_|core_queue|core_timers/.test(statement)), [], "nothing written");
    assert.deepEqual(actsOf(run), []);
  } finally { rig.close(); }
});
