// Moderation's dashboard (templates/lib/moderation/page.tsx, its handlers in dashboard.ts): what each data handler
// answers on a seeded server, field by field and in the page's words; which buttons a case has, by its card's kind;
// the page's fixed labels held against the cards the module draws; and the page itself, compiled, pruned and
// previewed. The server is seeded as live seeds it (messages through the AI stand-in, commands, appeals from a DM, a
// page action) plus older cases written with rig.exec. What each method does is
// templates-moderation-page-acts.test.ts's; who may do what is templates-moderation-page-who.test.ts's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolvePath, type PageItemAccess, type PageNode, type PagePath, type PageProp, type PageTree, type PageValue } from "../src/shared/pages/tree.ts";
import { checkBotClean, components, IDS, TemplateRig, textOf, type Checked, type PageAs, type PagePerson } from "./template-harness.ts";
import { A, B, BO, C, CY, DAY, HOUR, TIMED_OUT, decideWith, message, newAccount, ok, pool, rigWith, send, setMod, setRow, skip, snowflake, type Person } from "./templates-moderation-rig.ts";
import { readFileSync } from "node:fs";
import { CARD, DONE, RAID_TEXT, REPLY } from "../templates/lib/moderation/copy.ts";

const options = { skip, timeout: 300_000 };
const GUILD = IDS.guildA;
/** Strike steps short enough to show a timeout step and a kick step. */
const STEPS = { steps: "2 = 1d, 3 = kick" };
const NBSP = " ";
const READY = "select module, count from core_migrations";
const ELI = "300000000000000007", FAY = "300000000000000008", MOD = "300000000000000009", GUS = "300000000000000010";
const SAM = newAccount(200, "Sam"), KIM = newAccount(200, "Kim");
const BO_TEXT = "you're so dumb nobody wants you here";
const CY_TEXT = "honestly you're a clown";
const SAM_TEXT = "i don't want to be here anymore, i want to hurt myself";
const KIM_TEXT = "something about a kid that's really wrong";
const HELP = "Change the rules with /rules and everything else with /settings, in Discord.";
const TOLD_ON = "The bot tells them by DM, with your reason. Your name isn't in it.";
const BO_UNDO = "The message goes back up, the strike comes off and their timeout is lifted, unless it was changed since. Bo gets a DM that says sorry. The bot will be a little less strict about this rule.";
const KIM_UNDO = "Their timeout is lifted, unless it was changed since. Kim gets a DM that says sorry.";
const UNBAN = "They're unbanned. They need an invite to join again.";
/** A Check on them flag's line (look ruling 13): where it stands, then what its buttons do in the module's "Press …". */
const SAFETY = "The message is still up. They weren't told or punished. Press I'm on it to tell other staff you have it, or It was a joke to close it.";
/** A staff timeout's Undo and Accept lift it only while it is the case's own (security round one, ruling 3). */
const TIMEOUT_UNDO = "Their timeout is lifted, unless it was changed since.";
const FLAGS = ["can_right", "can_undo", "can_remove", "can_fine", "can_onit", "can_joke", "can_delete"] as const;
const CASE_FLAGS = ["can_right", "can_undo", "can_answer", "can_accept", "can_stop", "can_remove", "can_fine", "can_onit", "can_joke", "can_delete"] as const;

type Answer = Record<string, any>;
type Stored = { case_id: number; user_id: string; user_name: string; user_avatar: string; at: number; score: number; card_id: string; notes: string; appeal: string };
type RaidRow = { raid_id: number; signs: string; counts: string; raiders: string; card_id: string; state: string };

const opened: TemplateRig[] = [];
test.after(() => { for (const rig of opened) rig.close(); });

/** A data handler's answer, as camel calls it for the page (Ada, the bot's owner who owns the server, by default). */
async function read(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `moderation_${name}`, args, as);
  assert.equal(run.outcome.ok, true, `${name} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}`);
  return run.outcome.result as Answer;
}

/** A row's picture (spec 3.1): the stored one from Discord's CDN, else Discord's default picture for the id. */
const avatarOf = (id: string, stored: string) => stored.startsWith("https://cdn.discordapp.com/") ? stored
  : `https://cdn.discordapp.com/embed/avatars/${/^\d{1,20}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
/** When an account was made: Discord's clock in its id. */
const madeAt = (id: string) => Number(BigInt(id) >> 22n) + 1_420_070_400_000;
const stored = (rig: TemplateRig, id: number) => rig.query<Stored>("select * from moderation_cases where guild_id = ? and case_id = ?", GUILD, id)[0]!;
/** A flag's small line in the card's words (look ruling 1): no rule, no name, no period, as the row has both. */
const aiLine = (c: Stored) => (c.score > 0 ? { ai_line: `The AI was ${Math.round(c.score * 100)}% sure` } : {});
/** Each card flag, true for those named. */
const flags = (on: readonly string[]) => Object.fromEntries(FLAGS.map(flag => [flag, on.includes(flag)]));
const trueOf = (answer: Answer, names: readonly string[]) => names.filter(name => answer[name] === true);

function insertCase(rig: TemplateRig, fields: Record<string, string | number>) {
  const columns = Object.keys(fields);
  rig.exec(`insert into moderation_cases (guild_id, ${columns.join(", ")}) values (?${", ?".repeat(columns.length)})`, GUILD, ...Object.values(fields));
}

/** An interaction in someone's DM with the bot (an Appeal form, sent from the DM the bot sent them). */
const inDm = (rig: TemplateRig, customId: string, form: { user?: Person; messageId?: string; modal?: string; fields?: Record<string, string> } = {}) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user: form.user ?? BO, customId, interaction: { id: snowflake(), token: "rig" },
  ...(form.messageId ? { message: { id: form.messageId } } : {}), ...(form.modal ? { modal: form.modal } : {}), ...(form.fields ? { fields: form.fields } : {}),
});

// ── The seeded server ──

/**
 * Guild A, as a few weeks of moderation leave it. Older cases, written as the module writes them:
 *   1 Cy: a strike from Ada · 2 Bo: a blocked word, marked a right call (appealed below) · 3, 4 Eli: two strikes, the
 *   first removed (5, by Ada) · 6 Eli: kicked in Discord by a moderator · 7 Gus: banned in Discord, no name kept ·
 *   8 Fay: an invite, its appeal kept by Ada · 9 Cy: Ada's note · 10 Bo: a removal undone today.
 * Then live: 11 Bo: an AI removal, his second strike, so a 1-day timeout · 12 Cy: an Unsure flag · 13 Sam: someone at
 *   risk · 14 Kim: Protect minors, deleted at once · 15 Cy: timed out by /mod timeout · 16 Bo: banned by /mod ban ·
 *   appeals of 16, 15 and 2, in that order · 17 Fay: banned for 7 days from the page · Sam's appeals stopped.
 */
async function seedBoard() {
  const rig = await rigWith(["moderation"], STEPS);
  opened.push(rig);
  const now = Date.now();
  const card = (kind: string, title: string) => JSON.stringify({ kind, embed: { title, fields: [] } });
  const past: Array<Record<string, string | number>> = [
    { case_id: 1, user_id: IDS.cy, user_name: "Cy", kind: "warn", by_id: IDS.ada, by_name: "Ada", reason: "Spamming links", strikes: 1, status: "right", at: now - 3 * DAY },
    { case_id: 2, user_id: IDS.bo, user_name: "Bo", kind: "remove", rule_id: "words", strikes: 1, status: "right", handled_by: IDS.ada, channel_id: A, message_id: "210000000000000001", reason: "It has a word that isn't allowed here.", notes: card("removal", "Right call · Removed · No blocked words"), at: now - 2 * DAY },
    { case_id: 3, user_id: ELI, user_name: "Eli", kind: "remove", rule_id: "words", strikes: 1, cleared: 1, status: "right", message_id: "210000000000000002", at: now - 6 * DAY },
    { case_id: 4, user_id: ELI, user_name: "Eli", kind: "remove", rule_id: "words", strikes: 1, status: "right", message_id: "210000000000000003", at: now - 5 * DAY },
    { case_id: 5, user_id: ELI, user_name: "Eli", kind: "unstrike", by_id: IDS.ada, by_name: "Ada", reason: "#3", status: "right", at: now - 5 * DAY + HOUR },
    { case_id: 6, user_id: ELI, kind: "discord-kick", by_id: MOD, status: "right", at: now - 4 * DAY },
    { case_id: 7, user_id: GUS, kind: "discord-ban", by_id: MOD, status: "right", at: now - 4 * DAY },
    { case_id: 8, user_id: FAY, user_name: "Fay", kind: "remove", rule_id: "invites", status: "kept", handled_by: IDS.ada, message_id: "210000000000000005", at: now - 8 * DAY,
      appeal: JSON.stringify({ what: "It was my own server", why: "", at: now - 7 * DAY, dm: "", gone: false, answer: "kept", note: "Ask first." }) },
    { case_id: 9, user_id: IDS.cy, user_name: "Cy", kind: "note", by_id: IDS.ada, by_name: "Ada", reason: "Watch the links", status: "right", at: now - DAY },
    { case_id: 10, user_id: IDS.bo, user_name: "Bo", kind: "remove", rule_id: "words", status: "undone", handled_by: IDS.ada, channel_id: A, message_id: "210000000000000004", notes: card("removal", "Undone · Removed · No blocked words"), at: now },
  ];
  for (const fields of past) insertCase(rig, fields);
  rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
  // Existing cases have receipts created when their original member DM was sent.
  for (const fields of past) rig.execIn(null, "insert into kv (key, value) values (?, ?)", `moderation:appeal:${GUILD}:${fields.case_id}`, JSON.stringify({ user: fields.user_id, expires: now + 30 * DAY }));

  decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
  const bo = snowflake();
  ok(await message(rig, BO_TEXT, { user: BO, id: bo }));
  decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
  const cy = snowflake();
  ok(await message(rig, CY_TEXT, { user: CY, channel: B, id: cy }));
  decideWith(rig, { selfharm: 0.95 });
  const sam = snowflake();
  ok(await message(rig, SAM_TEXT, { user: SAM, channel: C, id: sam }));
  decideWith(rig, { minors: 0.97 });
  const kim = snowflake();
  ok(await message(rig, KIM_TEXT, { user: KIM, channel: A, id: kim }));
  decideWith(rig, {});
  ok(await rig.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "Too loud" }));
  ok(await rig.command("mod ban", { member: IDS.bo, reason: "Raiding" }));
  ok(await inDm(rig, `moderation:appeal:${GUILD}:16`, { modal: "moderation-appeal", messageId: snowflake(), fields: { what: "I posted a link once", why: "It was a mistake" } }));
  ok(await inDm(rig, `moderation:appeal:${GUILD}:15`, { user: CY, modal: "moderation-appeal", fields: { what: "I was quiet", why: "Please" } }));
  ok(await inDm(rig, `moderation:appeal:${GUILD}:2`, { modal: "moderation-appeal", fields: { what: "That word was a name", why: "" } }));
  ok((await rig.alarm("moderation:appeals"))!);
  ok(await rig.pageAs("owner", "method", "moderation_act", { member: FAY, what: "ban", length: "7d", reason: "Spam" }));
  rig.exec("insert into moderation_members (guild_id, user_id, first_seen, no_appeals) values (?, ?, ?, 1) on conflict (guild_id, user_id) do update set no_appeals = 1", GUILD, SAM.id, now);

  assert.deepEqual(rig.query<{ case_id: number; kind: string }>("select case_id, kind from moderation_cases where guild_id = ? order by case_id", GUILD).map(c => `${c.case_id} ${c.kind}`), [
    "1 warn", "2 remove", "3 remove", "4 remove", "5 unstrike", "6 discord-kick", "7 discord-ban", "8 remove", "9 note", "10 remove",
    "11 remove", "12 unsure", "13 safety", "14 urgent", "15 timeout", "16 ban", "17 ban",
  ], "the seeded cases");
  assert.deepEqual([11, 12, 13, 14].map(id => (JSON.parse(stored(rig, id).notes) as { kind: string }).kind), ["removal", "unsure", "safety", "urgent"], "the live flags' cards");
  return { rig, messages: { bo, cy, sam, kim }, seededAt: now };
}
let boarding: ReturnType<typeof seedBoard> | undefined;
const board = () => boarding ??= seedBoard();

/** A bot whose Protect minors holds the message for staff (MINORS_DELETE_AT_ONCE false), with a held flag and a raid on. */
async function seedHeld() {
  const { files } = await assembleTemplate(["moderation"]);
  const config = files["lib/moderation/config.ts"]!.replace("export const MINORS_DELETE_AT_ONCE = true;", "export const MINORS_DELETE_AT_ONCE = false;");
  assert.ok(config.includes("export const MINORS_DELETE_AT_ONCE = false;"), "config.ts names the switch");
  const rig = await rigWith({ ...files, "lib/moderation/config.ts": config });
  opened.push(rig);
  decideWith(rig, { minors: 0.97 });
  const kim = snowflake();
  ok(await message(rig, KIM_TEXT, { user: KIM, id: kim }));
  const held = rig.query<{ case_id: number; notes: string }>("select case_id, notes from moderation_cases where guild_id = ? and user_id = ?", GUILD, KIM.id);
  assert.deepEqual(held.map(c => (JSON.parse(c.notes) as { kind: string }).kind), ["minorsHeld"], "a held Protect minors card");
  // A join flood: 12 one-day-old accounts, three of which post an invite (the spam accounts).
  decideWith(rig, {});
  const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
  for (const user of joiners) await rig.member("join", { user });
  for (const user of joiners.slice(0, 3)) await message(rig, "join https://discord.gg/abcdefg", { user, channel: A });
  const [raid] = rig.query<RaidRow>("select * from moderation_raids where guild_id = ?", GUILD);
  assert.ok(raid && raid.state === "on", "the joins started a raid");
  return { rig, kim, held: held[0]!.case_id, raid: raid.raid_id };
}
let holding: ReturnType<typeof seedHeld> | undefined;
const heldBoard = () => holding ??= seedHeld();

// ── The compiled page ──

async function compile() {
  const { files } = await assembleTemplate(["moderation"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(found => found.id === "moderation");
  assert.ok(page, `the bot has the moderation page (pages: ${checked.pages?.map(found => found.id).join(", ")}; problems: ${checked.problems.join("; ")})`);
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();

const lit = (prop: PageProp | undefined): unknown => (prop && "lit" in prop ? prop.lit : undefined);
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const shown = (value: PageValue): unknown => ("lit" in value ? value.lit : "row" in value ? `row.${value.row.join(".")}` : JSON.stringify(value));
const accessOf = (checked: Checked): PageItemAccess => {
  const ui = checked.manifest!.ui!;
  return { data: Object.fromEntries(Object.entries(ui.data).map(([name, spec]) => [name, spec.access])), methods: Object.fromEntries(Object.entries(ui.methods).map(([name, spec]) => [name, spec.access])) };
};
/** The Lists and Tables a press on a row of opens a Window from. */
const openers = (tree: PageTree) => [...nodes(tree.root)].filter(node => (node.t === "List" || node.t === "Table") && node.p?.opens);
/** A Window's parts after its head (compile.ts checkWindow: a Person or title Text first, and the small Texts after it). */
function afterHead(window: PageNode): PageNode[] {
  const root = window.row;
  if (!root) return [];
  const parts = root.t === "Section" && !root.p?.title ? (root.c ?? []).filter(isPageNode) : [root];
  let next = 0;
  const first = parts[0];
  if (first && (first.t === "Person" || (first.t === "Text" && lit(first.p?.title)))) next = 1;
  while (next < parts.length && parts[next]!.t === "Text" && lit(parts[next]!.p?.size) === "sm") next++;
  return parts.slice(next);
}
/** The data fetches a node and everything in it read. */
function dataIn(node: PageNode, found = new Set<number>()): Set<number> {
  const values: PageValue[] = [];
  for (const prop of Object.values(node.p ?? {})) values.push(...("args" in prop ? Object.values(prop.args) : [prop]));
  for (const child of node.c ?? []) if (isPageNode(child)) dataIn(child, found); else values.push(child);
  for (const value of values) if ("data" in value) found.add(value.data);
  if (node.row) dataIn(node.row, found);
  return found;
}

const PAGE_ONLY = ["Warn", "Add a note", "Remove strike", "Allow appeals", "Stop appeals", "Ban the spam accounts"];
/** Each label the page shares with a card, and the cards the module draws it on. */
const ON_CARDS: Record<string, Array<"removal" | "urgent" | "unsure" | "safety" | "held" | "staff" | "appeal" | "raid">> = {
  "Right call": ["removal", "urgent"], "Undo": ["staff"], "Remove it": ["unsure"], "It's fine": ["unsure"],
  "I'm on it": ["safety"], "It was a joke": ["safety"], "Delete it": ["held"], "Accept": ["appeal"], "Keep it": ["appeal"],
  "End raid mode": ["raid"], "It's not a raid": ["raid"], "Time out": ["removal", "unsure"], "Kick": ["removal", "unsure"], "Ban": ["removal", "unsure"],
};

test("the moderation bot, page and all, checks with no problems and no warnings", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
});

test("the compiled page: 179 parts, 8 fetches in the plan's order, its 7 methods; its bytes", options, async () => {
  const { files, checked, page } = await compiled();
  assert.deepEqual(checked.problems, []);
  assert.deepEqual([page.access, lit(page.title)], ["guildAdmin", "Moderation"]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Text: 82, Button: 29, Section: 23, Field: 14, Stat: 6, Person: 5, Tab: 4, List: 4, Tag: 3, DiscordLink: 4, Window: 2, Page: 1, Tabs: 1, Table: 1 });
  assert.equal(Object.values(parts).reduce((sum, n) => sum + n, 0), 179);
  // A.3's table: the overview once, the four tabs' lists with their first page, then each Window's own.
  assert.deepEqual(page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, shown(value)]))]), [
    ["moderation_overview", {}],
    ["moderation_cases", { view: "open", page: 1, limit: 10 }],
    ["moderation_people", { who: "strikes", page: 1, limit: 10 }],
    ["moderation_cases", { view: "appeals", page: 1, limit: 10 }],
    ["moderation_cases", { view: "all", what: "all", by: "all", when: "all", page: 1, limit: 10 }],
    ["moderation_person", { member: "row.user_id" }],
    ["moderation_cases", { view: "member", member: "row.user_id", page: 1, limit: 10 }],
    ["moderation_case", { case: "row.case_id" }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["moderation_act", "moderation_allow_appeals", "moderation_answer", "moderation_appeal", "moderation_raid", "moderation_undo", "moderation_unstrike"]);
  const treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/moderation.tsx"]!);
  assert.ok(treeBytes <= PAGE_LIMITS.treeBytes && sourceBytes <= PAGE_LIMITS.sourceBytes, `${treeBytes} / ${sourceBytes}`);
  console.log(JSON.stringify({ moderationPage: { parts: 179, fetches: page.data.length, treeBytes, sourceBytes } }));
});

test("the page's fixed labels are the cards' own: each it shares with a card is on that card as the module draws it (or in RAID_TEXT), and the rest are the page's only", options, async () => {
  const { page } = await compiled();
  const { rig } = await board();
  const second = await heldBoard();
  const sentBy = (on: TemplateRig) => new Map(on.runs.flatMap(run => run.actions).flatMap(action => (action.type === "send" ? [[action.id, action.message] as [string, unknown]] : [])));
  const first = sentBy(rig), other = sentBy(second.rig);
  const cardOf = (sent: Map<string, unknown>, id: string, what: string) => {
    assert.ok(id && sent.has(id), `the ${what} card was posted`);
    return sent.get(id);
  };
  const raidCard = cardOf(other, second.rig.query<RaidRow>("select * from moderation_raids where guild_id = ? and raid_id = ?", GUILD, second.raid)[0]!.card_id, "raid");
  const cards = {
    removal: cardOf(first, stored(rig, 11).card_id, "removal"), unsure: cardOf(first, stored(rig, 12).card_id, "Unsure"),
    safety: cardOf(first, stored(rig, 13).card_id, "safety"), urgent: cardOf(first, stored(rig, 14).card_id, "urgent"),
    staff: cardOf(first, stored(rig, 16).card_id, "staff"), appeal: cardOf(first, (JSON.parse(stored(rig, 16).notes) as { appealCard: string }).appealCard, "appeal"),
    held: cardOf(other, stored(second.rig, second.held).card_id, "held Protect minors"), raid: raidCard,
  };
  const labelsOn = (card: unknown) => components(card).map(found => String(found.label));
  for (const [label, kinds] of Object.entries(ON_CARDS)) {
    for (const kind of kinds) assert.ok(labelsOn(cards[kind]).includes(label), `"${label}" is on the ${kind} card (${labelsOn(cards[kind]).join(", ")})`);
  }
  // The raid card's words are copy.ts's, and the page's raid block says the same.
  assert.deepEqual([RAID_TEXT.end, RAID_TEXT.notARaid, RAID_TEXT.title], ["End raid mode", "It's not a raid", "Possible raid"]);
  assert.ok(textOf(raidCard).split("\n").includes(RAID_TEXT.title), "the raid card's title");
  assert.ok([...nodes(page.root)].some(node => node.t === "Section" && lit(node.p?.title) === RAID_TEXT.title && lit(node.p?.tone) === "danger"), "the page's raid block");

  const labels = [...nodes(page.root)].filter(node => node.t === "Button").map(node => String(lit(node.p?.label)));
  assert.equal(labels.length, 29);
  assert.deepEqual([...new Set(labels)].sort(), [...Object.keys(ON_CARDS), ...PAGE_ONLY].sort(), "every label is a card's or the page's own");
});

/** The page's parts that show a field (by their `when`). */
const showing = (tree: PageTree, type: string, field: string) => [...nodes(tree.root)].filter(node => node.t === type && JSON.stringify(node.p?.when ?? null).includes(`"${field}"`));

test("the look rulings' sizes and tones: the foot line at the lead line's 14px, the member's head without the id again, the report line muted, the slips' words", options, async () => {
  const { page } = await compiled();
  const [foot] = showing(page, "Text", "help_line");
  assert.ok(foot, "the foot line");
  assert.deepEqual([lit(foot.p?.size), lit(foot.p?.tone)], [undefined, "muted"], "look ruling 5");
  const member = [...nodes(page.root)].find(node => node.t === "Window" && lit(node.p?.id) === "member")!;
  const head = [...nodes(member.row!)].find(node => node.t === "Person")!;
  assert.equal(head.p?.detail, undefined, "look ruling 7: the member's id shows once, as its User ID fact");
  // Look ruling 9 is not taken: a small Text right after the head is the head's, and the compiler holds the head to
  // the row (shown the moment the window opens), while the now line is the member's fresh read (moderation_person).
  const [now] = showing(page, "Text", "now_line");
  assert.equal(lit(now?.p?.size), undefined);
  // Look ruling 19: the slips' words.
  const stats = [...nodes(page.root)].filter(node => node.t === "Stat").map(node => lit(node.p?.label));
  // Round two's look ruling 12: the second tile fits a phone's tile (no wider than "People with strikes").
  assert.deepEqual(stats.slice(0, 4), ["Needs a look", "Bot removals today", "Undone of those", "People with strikes"]);
  const table = [...nodes(page.root)].find(node => node.t === "Table")!;
  assert.deepEqual((lit(table.p?.columns) as Array<{ label: string }>).map(column => column.label), ["Member", "Strikes", "Next strike", "Last case", "Times on record"]);
  // Round two's look ruling 18: a row and the window it opens show one time for one case, the case's (the appeal's own
  // is the window's "Appealed 3 hours ago."): the Appeals row read the appeal's.
  const times = openers(page).filter(list => list.t === "List").map(list => shown([...nodes(list.row!)].find(node => node.t === "Person")!.p!.time as PageValue));
  assert.deepEqual(times, ["row.at", "row.at", "row.at"]);
  const [report] = showing(page, "Text", "report_line");
  assert.deepEqual([lit(report?.p?.size), lit(report?.p?.tone)], [undefined, "muted"], "look ruling 13: the report line is muted, apart from Why");
  // Round two's look ruling 19: Needs a look's lead line says it holds the last 30 days (openRows' LOOK_MS).
  const lead = [...nodes(page.root)].find(node => node.t === "Text" && (node.c ?? []).some(part => !isPageNode(part) && "lit" in part && String(part.lit).includes("Say if it got each one right")));
  assert.equal(lead && shown(lead.c![0] as PageValue), "What the bot removed or wasn't sure about in the last 30 days. Say if it got each one right.");
  // Round two's look ruling 11: a note's and a reason's words in the record are in the board's colour, not muted.
  const reasons = showing(page, "Text", "reason");
  assert.deepEqual(reasons.map(node => [lit(node.p?.size), lit(node.p?.tone)]), [[undefined, undefined]]);
});

// Round two's look ruling 21: a spoilered rule's words are a spoiler on the page too (kit 3's <Text quote spoiler>).
test("the words of a sexual content, Protect minors or self-harm message are hidden until pressed, on Needs a look's rows and in the case window, and nothing else is; with the spoilers taken out it is the kit 2 page an old tab draws, the words shown", options, async () => {
  const { files, page } = await compiled();
  const spoilers = [...nodes(page.root)].filter(node => node.t === "Text" && lit(node.p?.spoiler) === true);
  assert.deepEqual(spoilers.map(node => [lit(node.p?.quote), JSON.stringify(node.p?.when).includes('"spoiler_text"')]), [[true, true], [true, true]]);
  assert.equal(page.kit, 3, "the spoiler is kit 3's");
  const source = files["ui/moderation.tsx"]!;
  assert.equal(source.split(" quote spoiler ").length, 3);
  const plain = await checkBotClean({ ...files, "ui/moderation.tsx": source.replaceAll(" quote spoiler ", " quote ") }, { pool });
  const old = plain.pages?.find(found => found.id === "moderation");
  assert.ok(old, plain.problems.join("; "));
  assert.equal(old.kit, 2, "nothing else on the page is newer than kit 2");
  const unspoiled = JSON.parse(JSON.stringify(page, (key, value) => (key === "spoiler" ? undefined : value))) as PageTree;
  assert.deepEqual({ ...unspoiled, kit: 2, sourceHash: old.sourceHash }, old, "an old tab, which skips the spoiler, draws the page that shows the words");
  // The handler puts those rules' words in spoiler_text, and every other's in text.
  const { rig } = await board();
  const rows = (await read(rig, "cases", { view: "open", limit: 25 })).rows as Answer[];
  assert.deepEqual(rows.map(row => [row.case_id, row.rule, "text" in row, "spoiler_text" in row]),
    [[14, "Protect minors", false, true], [13, "Check on people at risk", false, true], [11, "Be respectful", true, false], [12, "Be respectful", true, false]]);
  assert.deepEqual([(await read(rig, "case", { case: 13 })).spoiler_text, (await read(rig, "case", { case: 11 })).text], [SAM_TEXT, BO_TEXT]);
});

test("pruned for a member there is no page; for a manager and for the owner every fetch and method stays, and each list that opens a Window finds it, with something after its head", options, async () => {
  const { checked, page } = await compiled();
  const access = accessOf(checked);
  assert.deepEqual(Object.values(access.data ?? {}), ["guildAdmin", "guildAdmin", "guildAdmin", "guildAdmin", "guildAdmin"]);
  assert.deepEqual(Object.values(access.methods ?? {}), Array(7).fill("guildAdmin"));
  assert.equal(prunePage(page, "member", access), null);
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, viewer, access);
    assert.ok(tree, viewer);
    assert.deepEqual([tree.data.length, tree.methods.length], [8, 7], viewer);
    const windows = new Map((tree.root.c ?? []).filter(isPageNode).filter(node => node.t === "Window").map(node => [lit(node.p?.id), node]));
    const lists = openers(tree);
    assert.deepEqual(lists.map(list => lit(list.p!.opens)), ["member", "member", "case", "case"], viewer);
    for (const list of lists) {
      const id = lit(list.p!.opens);
      const window = windows.get(id);
      assert.ok(window, `${viewer}: a list opens "${id}", and the tree has that Window`);
      assert.ok(afterHead(window).length > 0, `${viewer}: the "${id}" Window has something after its head`);
    }
  }
});

test("a bot with no tables yet: each data handler answers its empty, which fits its output, after one read and no call to Discord", options, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  opened.push(rig);
  const ui = rig.version.manifest.ui!;
  assert.deepEqual(Object.keys(ui.data).sort(), ["moderation_case", "moderation_cases", "moderation_overview", "moderation_people", "moderation_person"]);
  const list = { rows: [], total: 0 };
  const empties: Array<[string, Record<string, unknown>, unknown]> = [
    ["moderation_overview", {}, { open: 0, removed: 0, undone: 0, people: 0 }],
    ["moderation_cases", { view: "open" }, list], ["moderation_cases", { view: "appeals" }, list], ["moderation_cases", { view: "all" }, list],
    ["moderation_cases", { view: "member", member: IDS.cy }, list], ["moderation_people", {}, list],
    ["moderation_person", { member: IDS.cy }, { strikes: 0, can_warn: false, can_timeout: false, can_kick: false, can_ban: false, can_allow: false }],
    ["moderation_case", { case: 1 }, { has_message: false, can_right: false, can_undo: false, can_answer: false, can_accept: false, can_stop: false, can_remove: false, can_fine: false, can_onit: false, can_joke: false, can_delete: false }],
  ];
  for (const [name, args, empty] of empties) {
    const run = await rig.pageAs("owner", "data", name, args);
    assert.equal(run.outcome.ok, true, `${name}: ${run.outcome.error}`);
    assert.deepEqual(run.outcome.result, empty, name);
    assert.equal(jsonValueProblem(ui.data[name]!.output!, run.outcome.result), null, `${name}: its empty fits its output`);
    assert.deepEqual([run.sql, run.calls], [[READY], []], name);
  }
});

test("the overview with no raid: Needs a look counts the open list, Removed and Undone are today's, People counts those with strikes now; the help line; no raid field", options, async () => {
  const { rig, seededAt } = await board();
  const day = new Date();
  const midnight = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  const overview = await read(rig, "overview");
  // todayNumbers' definitions: the bot's cases since midnight in the server's zone (UTC: none is set).
  const [today] = rig.query<{ removed: number; undone: number }>(
    "select coalesce(sum(kind in ('remove', 'urgent')), 0) as removed, coalesce(sum(status = 'undone'), 0) as undone from moderation_cases where guild_id = ? and by_id = '' and at >= ?", GUILD, midnight);
  assert.deepEqual(overview, { open: 4, removed: today!.removed, undone: today!.undone, people: 3, help_line: HELP });
  // Seeded today: cases 10 (undone), 11 and 14.
  if (seededAt >= midnight) assert.deepEqual([today!.removed, today!.undone], [3, 1]);
  assert.equal(overview.open, (await read(rig, "cases", { view: "open" })).total, "the open list's total");
  assert.equal(overview.people, (await read(rig, "people")).total, "the People list's total");
  assert.equal("raid" in overview, false);
});

test("the overview in a raid: every raid field; Ban 3 accounts? for three spam accounts and Ban 1 account? for one; no raid field once it is over", options, async () => {
  const { rig, raid } = await heldBoard();
  const where = "where guild_id = ? and raid_id = ?";
  const row = rig.query<RaidRow>(`select * from moderation_raids ${where}`, GUILD, raid)[0]!;
  const counts = JSON.parse(row.counts) as Record<string, number | undefined>;
  const raiders = JSON.parse(row.raiders) as string[];
  const n = (key: string) => counts[key] ?? 0;
  assert.equal(raiders.length - n("ban"), 3, "three spam accounts to ban");
  const count = (value: number, one: string) => `${value} ${value === 1 ? one : `${one}s`}`;
  // Round two's look ruling 15: fragments joined by " · ", so no period.
  const done = [`${count(n("deleted"), "message")} deleted`, `${count(n("timedOut"), "account")} timed out for 1 day`, `${count(n("held"), "new account")} held until it ends`, ...(n("ban") ? [`Banned ${n("banned")} of ${n("ban")}`] : [])].join(" · ");
  const signs = row.signs.split("\n").filter(Boolean).join(" ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const started = new RegExp(`^Started (just now|\\d+ minutes? ago)\\.${signs ? ` ${signs}` : ""}$`);

  const overview = await read(rig, "overview");
  assert.deepEqual(Object.keys(overview).sort(), ["help_line", "open", "people", "raid", "removed", "undone"]);
  assert.match(overview.raid.started_line, started);
  assert.deepEqual({ ...overview.raid, started_line: "", ban_line: "" }, { raid_id: String(raid), started_line: "", done_line: done, accounts: 3, ban_title: "Ban 3 accounts?", ban_line: "", can_ban: true, can_not: true });
  // Look ruling 17: Ban's window says who, by the names the accounts posted under.
  assert.match(overview.raid.ban_line, /^This bans J\d+, J\d+ and J\d+\.$/);

  try {
    rig.exec(`update moderation_raids set raiders = ? ${where}`, JSON.stringify(raiders.slice(0, 1 + n("ban"))), GUILD, raid);
    const one = (await read(rig, "overview")).raid;
    assert.deepEqual([one.accounts, one.ban_title, one.can_ban], [1, "Ban 1 account?", true]);
    assert.match(one.ban_line, /^This bans J\d+\.$/);
    // Up to five names, then how many more: four caught with no name the module saw.
    const unnamed = Array.from({ length: 4 }, (_, i) => `30000000000000090${i}`);
    rig.exec(`update moderation_raids set raiders = ? ${where}`, JSON.stringify([...raiders, ...unnamed]), GUILD, raid);
    assert.match((await read(rig, "overview")).raid.ban_line, /^This bans J\d+, J\d+, J\d+ and 4 more\.$/);
    rig.exec(`update moderation_raids set state = 'ended' ${where}`, GUILD, raid);
    assert.equal("raid" in await read(rig, "overview"), false, "an ended raid");
  } finally {
    rig.exec(`update moderation_raids set raiders = ?, state = ? ${where}`, row.raiders, row.state, GUILD, raid);
  }
});

test("Add a note says what is true for everyone who can open the page: the member isn't told (the bot's owner and editors read notes here too, so not \"Only staff see notes.\")", options, async () => {
  const { page } = await compiled();
  const note = [...nodes(page.root)].find(node => node.t === "Button" && lit(node.p?.label) === "Add a note")!;
  assert.equal(lit(note.p?.confirm), "They aren't told about notes.");
  // And it is so: a note sends nothing (templates-moderation-page-acts.test.ts, Add a note on the page).
  const rig = await rigWith();
  opened.push(rig);
  const run = await rig.pageAs("owner", "method", "moderation_act", { member: IDS.cy, what: "note", note: "Seen in another server" });
  assert.equal(run.outcome.ok, true, run.outcome.error);
  assert.deepEqual(run.calls.filter(call => ["dm", "send", "edit"].includes(call.method)), []);
});

// Security round one, ruling 24: the card and the page say one thing about notes.
test("the card's Add a note form says what the page's does: \"They aren't told about notes.\"", options, async () => {
  const { page } = await compiled();
  const onPage = lit([...nodes(page.root)].find(node => node.t === "Button" && lit(node.p?.label) === "Add a note")!.p?.confirm);
  const rig = await rigWith();
  opened.push(rig);
  const field = rig.version.manifest.modals?.["moderation-note"]?.fields.find(one => "id" in one && one.id === "note");
  assert.ok(field && "id" in field, "the card's form has its Note field");
  assert.equal(field.description, "They aren't told about notes.");
  assert.equal(field.description, onPage);
});

test("the page's Ban the spam accounts sends the count its window shows, beside the raid it is for (security round one, ruling 6)", options, async () => {
  const { page } = await compiled();
  const ban = [...nodes(page.root)].find(node => node.t === "Button" && lit(node.p?.label) === "Ban the spam accounts")!;
  const args = (ban.p!.args as unknown as { args: Record<string, PageValue> }).args;
  assert.deepEqual(Object.keys(args).sort(), ["accounts", "raid", "what"]);
  assert.equal(shown(args.what!), "ban");
  assert.deepEqual(args.accounts, JSON.parse(JSON.stringify(args.raid).replace('"raid_id"', '"accounts"')), "the overview's raid.accounts, the number its title counts");
});

test("the help line names /mod rules when the bot has a second module", options, async () => {
  const rig = await rigWith(["moderation", "leveling"]);
  opened.push(rig);
  assert.equal((await read(rig, "overview")).help_line, "Change the rules with /mod rules and everything else with /settings, in Discord.");
});

test("Needs a look: Urgent, then Check on them, then the rest oldest first; each row field by field with its words, and every row has id", options, async () => {
  const { rig, messages } = await board();
  const base = (id: number, name: string, channel: string) => {
    const c = stored(rig, id);
    return { id, case_id: id, user_id: c.user_id, name, avatar: avatarOf(c.user_id, c.user_avatar), username: c.user_id, at: c.at, channel_id: channel, channel_name: "deleted-channel", ...aiLine(c) };
  };
  assert.ok([11, 12].every(id => stored(rig, id).score > 0), "the AI's flags carry how sure it was");
  const answer = await read(rig, "cases", { view: "open", limit: 25 });
  assert.deepEqual(answer, { total: 4, rows: [
    { ...base(14, "Kim", A), tag: "Urgent", tone: "danger", spoiler_text: KIM_TEXT, rule: "Protect minors", ...flags(["can_right", "can_undo"]), undo_line: KIM_UNDO, undo_cases: 1 },
    { ...base(13, "Sam", C), tag: "Check on them", tone: "warning", spoiler_text: SAM_TEXT, rule: "Check on people at risk", message_id: messages.sam,
      note_line: SAFETY, ...flags(["can_onit", "can_joke"]) },
    { ...base(11, "Bo", IDS.general), tag: "Removed", tone: "default", text: BO_TEXT, rule: "Be respectful", times_line: "3 times in 30 days",
      note_line: "The bot timed them out too.", ...flags(["can_right", "can_undo"]), undo_line: BO_UNDO, undo_cases: 1 },
    { ...base(12, "Cy", B), tag: "Unsure", tone: "warning", text: CY_TEXT, rule: "Be respectful", message_id: messages.cy, ...flags(["can_remove", "can_fine"]),
      remove_line: `With a strike, Cy is at 2 strikes and gets a 1${NBSP}day timeout.`, gives_strike: true },
  ] });
  assert.ok(answer.rows.every((row: Answer) => row.id === row.case_id));
  // Look ruling 2: Check on them is no rule broken, and no row says one was.
  assert.deepEqual(answer.rows.filter((row: Answer) => /breaks this rule/.test(JSON.stringify(row))).map((row: Answer) => row.case_id), []);

  // Discord can't list the channels: each row still has its channel, by a plain word.
  rig.refusals.set("listChannels", "Discord is unavailable");
  try {
    assert.deepEqual((await read(rig, "cases", { view: "open", limit: 25 })).rows.map((row: Answer) => row.channel_name), ["channel", "channel", "channel", "channel"]);
  } finally { rig.refusals.delete("listChannels"); }
});

test("Needs a look holds the open cases of the last 30 days: a removal and an urgent flag 29 days old are in it, its count and the tile; the same two 31 days old are History's alone", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now();
  const flag = (id: number, days: number, kind: "remove" | "urgent") => insertCase(rig, {
    case_id: id, user_id: IDS.bo, user_name: "Bo", kind, rule_id: kind === "urgent" ? "threats" : "words", strikes: 1, status: "open", channel_id: A,
    message_id: `21000000000000010${id}`, text: BO_TEXT, at: now - days * DAY,
    notes: JSON.stringify(kind === "urgent" ? { kind: "urgent", embed: { title: "Urgent · No threats or doxxing", fields: [] } } : { kind: "removal", embed: { title: "Removed · No blocked words", fields: [] } }),
  });
  flag(1, 31, "urgent");
  flag(2, 31, "remove");
  flag(3, 29, "remove");
  flag(4, 29, "urgent");
  const open = await read(rig, "cases", { view: "open", limit: 25 });
  assert.deepEqual([open.total, open.rows.map((row: Answer) => row.case_id)], [2, [4, 3]], "the 29-day-old ones, urgent first");
  assert.equal((await read(rig, "overview")).open, 2, "the tile");
  assert.deepEqual((await read(rig, "cases", { view: "all", limit: 50 })).rows.map((row: Answer) => row.case_id), [4, 3, 2, 1], "History has all four");
  assert.equal((await read(rig, "case", { case: 1 })).stands_line, "Nobody has looked yet.", "the 31-day-old urgent flag is still open, in History");
});

// Look ruling 6: a name keeps its case at the start of a sentence; only the module's own words take a capital.
test("where a case stands names staff as they wrote their name: \"kai said it was the right call.\", and \"You said …\" for the viewer", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now(), KAI = "300000000000000021", card = JSON.stringify({ kind: "removal", embed: { title: "Right call · Removed · No blocked words", fields: [] } });
  insertCase(rig, { case_id: 1, user_id: IDS.cy, user_name: "Cy", kind: "note", by_id: KAI, by_name: "kai", reason: "Watch", status: "right", at: now - DAY });
  insertCase(rig, { case_id: 2, user_id: IDS.bo, user_name: "Bo", kind: "remove", rule_id: "words", status: "right", handled_by: KAI, notes: card, at: now - HOUR });
  insertCase(rig, { case_id: 3, user_id: IDS.bo, user_name: "Bo", kind: "remove", rule_id: "words", status: "right", handled_by: IDS.ada, notes: card, at: now });
  rig.inServer.set(`${GUILD}:${KAI}`, null);
  try {
    assert.equal((await read(rig, "case", { case: 2 })).stands_line, "kai said it was the right call.");
    assert.equal((await read(rig, "case", { case: 3 })).stands_line, "You said it was the right call.");
  } finally { rig.inServer.delete(`${GUILD}:${KAI}`); }
});

// Security round three, ruling 43: the case window's flag buttons keep Needs a look's 30 days.
test("an Unsure flag 31 days old, still open, has no Remove it or It's fine in its case window (History's alone); one 29 days old has both", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now(), card = JSON.stringify({ kind: "unsure", embed: { title: "Unsure · Be respectful", fields: [] } });
  for (const [id, days] of [[1, 31], [2, 29]] as const) insertCase(rig, { case_id: id, user_id: IDS.cy, user_name: "Cy", kind: "unsure", rule_id: "respect", status: "open", channel_id: B,
    message_id: `21000000000000050${id}`, text: id === 1 ? "" : CY_TEXT, notes: card, at: now - days * DAY });
  assert.deepEqual(trueOf(await read(rig, "case", { case: 1 }), CASE_FLAGS), []);
  assert.deepEqual(trueOf(await read(rig, "case", { case: 2 }), CASE_FLAGS), ["can_remove", "can_fine"]);
});

// Look ruling 18: an Unsure case says where the AI acts in plain words, on its card and in its window, a card kept
// from before (its Why field) too.
test("an Unsure case window says \"It removes a message on its own when it's 90% sure.\", for a card drawn now and one kept with the old words", options, async () => {
  const { rig } = await board();
  const now = await read(rig, "case", { case: 12 });
  assert.match(now.why_line, /^The AI was \d+% sure\. It removes a message on its own when it's \d+% sure\.$/);
  const fresh = await rigWith();
  opened.push(fresh);
  insertCase(fresh, { case_id: 1, user_id: IDS.cy, user_name: "Cy", kind: "unsure", rule_id: "respect", status: "open", channel_id: B, message_id: "210000000000000401", text: CY_TEXT,
    notes: JSON.stringify({ kind: "unsure", embed: { title: "Unsure · Be respectful", fields: [{ name: "Why", value: "The AI was 82% sure. It acts from 90%." }] } }), at: Date.now() - HOUR });
  assert.equal((await read(fresh, "case", { case: 1 })).why_line, "The AI was 82% sure. It removes a message on its own when it's 90% sure.");
});

// Look ruling 3 (and security ruling 39): a message with only a file never had words to lose.
test("a removal of a message with only a file says it had a file, in its row and its case window, never that its text is no longer kept; past the 30 days words are kept, it says so", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now(), card = JSON.stringify({ kind: "removal", embed: { title: "Removed · No risky files", fields: [] } });
  for (const [id, days] of [[1, 1], [2, 31]] as const) insertCase(rig, { case_id: id, user_id: IDS.bo, user_name: "Bo", kind: "remove", rule_id: "files", status: "open", channel_id: A,
    message_id: `21000000000000030${id}`, text: "", files: JSON.stringify(["setup.exe"]), notes: card, at: now - days * DAY });
  const row = (await read(rig, "cases", { view: "open", limit: 25 })).rows.find((found: Answer) => found.case_id === 1);
  assert.deepEqual([row.text, row.gone_line], [undefined, "It had 1 file."]);
  const window = await read(rig, "case", { case: 1 });
  assert.deepEqual([window.has_message, window.text, window.gone_line, window.files_line], [true, undefined, undefined, "It had 1 file."]);
  const old = await read(rig, "case", { case: 2 });
  assert.deepEqual([old.gone_line, old.files_line], ["The text is no longer kept.", "It had 1 file."]);
});

test("a name with bidi controls (U+202E turns what follows around) goes into each line without them, so the sentences staff read before Undo read as written (security round one, ruling 17)", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now(), flipped = "\u202Eevil\u202C\u2066x\u2069\u200F", BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  for (const id of [1, 2]) insertCase(rig, { case_id: id, user_id: IDS.bo, user_name: flipped, kind: "remove", rule_id: "words", strikes: 1, status: "open", channel_id: A,
    message_id: `21000000000000020${id}`, text: BO_TEXT, at: now - id * HOUR, notes: JSON.stringify({ kind: "removal", embed: { title: "Removed · No blocked words", fields: [] } }) });
  insertCase(rig, { case_id: 3, user_id: IDS.cy, user_name: "Cy", kind: "warn", by_id: ELI, by_name: flipped, strikes: 1, status: "right", reason: "rude", at: now });
  const words = (answer: Answer) => Object.entries(answer).filter(([key]) => key.endsWith("_line") || ["name", "headline", "by"].includes(key)).map(([, value]) => String(value));
  const open = await read(rig, "cases", { view: "open", limit: 25 });
  const lines = [...open.rows.flatMap(words), ...words(await read(rig, "case", { case: 1 })), ...(await read(rig, "cases", { view: "all", limit: 50 })).rows.flatMap(words)];
  assert.ok(lines.includes("2 times in 30 days"), lines.join(" | "));
  assert.ok(lines.some(line => line.endsWith("evilx gets a DM that says sorry.")) && lines.includes("Strike from evilx"), lines.join(" | "));
  assert.deepEqual(lines.filter(line => BIDI.test(line)), []);
});

// Security round two, ruling 29: Undo and Accept lift a timeout the bot set only while it is the case's own
// (timeoutStillOn), so the removal's, the warn's and the warn appeal's lines promise no more.
test("a staff warn whose step timed them out: its Undo line and its appeal's Accept line say the timeout is lifted unless it was changed since", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now();
  insertCase(rig, { case_id: 1, user_id: IDS.bo, user_name: "Bo", kind: "warn", by_id: IDS.ada, by_name: "Ada", strikes: 1, status: "right", reason: "rude", timed_out_until: now + HOUR,
    notes: JSON.stringify({ kind: "staff", embed: { title: "Strike · by Ada" } }), at: now - 60_000,
    appeal: JSON.stringify({ what: "sorry", why: "", at: now, dm: "", gone: false }) });
  const detail = await read(rig, "case", { case: 1 });
  assert.equal(detail.accept_line, "The strike comes off. Their timeout is lifted too, unless it was changed since. Bo is told by DM when the bot can reach them, and sees it when they press Check my appeal.");
  rig.exec("update moderation_cases set appeal = '' where guild_id = ? and case_id = 1", GUILD);
  assert.equal((await read(rig, "case", { case: 1 })).undo_line, "The strike comes off. Their timeout is lifted, unless it was changed since.");
});

// Security round three, ruling 48: the case window's reason and why line are cleaned as every row text is.
test("the case window's reason (a Discord case's is the audit log's, written by any tool) and its why line come without control characters", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now();
  insertCase(rig, { case_id: 1, user_id: IDS.bo, user_name: "Bo", kind: "discord-ban", by_id: ELI, reason: "spam\u0007 bot\u001b[2J", status: "right", at: now - HOUR });
  insertCase(rig, { case_id: 2, user_id: IDS.cy, user_name: "Cy", kind: "remove", rule_id: "words", strikes: 1, status: "open", channel_id: A, message_id: "210000000000000601", text: "x",
    notes: JSON.stringify({ kind: "removal", embed: { title: "Removed · No blocked words", fields: [{ name: "Why", value: "It has the word 'x\u0000y'." }] } }), at: now });
  assert.equal((await read(rig, "case", { case: 1 })).reason, "spam bot[2J");
  assert.equal((await read(rig, "case", { case: 2 })).why_line, "It has the word 'xy'.");
});

// Ruling 48's B-N7: a done answer names a part that didn't go by finding the module's own words in it (dashboard.ts
// NOT_DONE). Those words are copy.ts's, which a builder may rewrite: this fails the day a pattern stops finding them.
test("each NOT_DONE pattern finds the copy.ts words of the part it names, and a refused lift never reads as a timeout that wasn't set", () => {
  const source = readFileSync(new URL("../templates/lib/moderation/dashboard.ts", import.meta.url), "utf8");
  const block = /const NOT_DONE[^=]*= \[([\s\S]*?)\n\];/.exec(source)?.[1] ?? "";
  const patterns = new Map([...block.matchAll(/\[\/(.+?)\/, PAGE\.notDone\.(\w+)\]/g)].map(([, pattern, part]) => [part!, new RegExp(pattern!)]));
  // "Discord refused to delete messages of …" is act.ts's (refusalOf), not copy.ts's.
  const words: Record<string, string[]> = {
    timeout: [DONE.noTimeout, REPLY.botRefused("time out", "Mika", "Timeout Members"), REPLY.notIn("Mika")],
    kick: [REPLY.botRefused("kick", "Mika", "Kick Members")], ban: [REPLY.botRefused("ban", "Mika", "Ban Members")],
    unban: [REPLY.stillBanned("Unbanning needs Ban Members.")], back: [CARD.putBackFailed("<#200000000000000031>", "hi")],
    lift: [REPLY.timeoutStays(REPLY.botBelow), REPLY.timeoutStays("")],
  };
  assert.deepEqual([...patterns.keys()].sort(), [...Object.keys(words), "delete"].sort(), "every pattern is read");
  for (const [part, texts] of Object.entries(words)) for (const text of texts) assert.match(text, patterns.get(part)!, `${part}: ${text}`);
  for (const text of words.lift!) assert.doesNotMatch(text, patterns.get("timeout")!, text);
});

// Security round two, ruling 30: what the member wrote in the appeal and staff's note go through the rows' cleanText.
test("the case window's appeal and the note in its answer line come without control characters, as every row's text", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const now = Date.now(), CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  insertCase(rig, { case_id: 1, user_id: IDS.bo, user_name: "Bo", kind: "warn", by_id: IDS.ada, by_name: "Ada", strikes: 1, status: "kept", handled_by: IDS.ada, reason: "rude", at: now - HOUR,
    appeal: JSON.stringify({ what: "I\u0007 was\u001b[2J kind", why: "\u0000please", at: now, dm: "", gone: false, answer: "kept", note: "Ask\u0008 first.\u007f" }) });
  const detail = await read(rig, "case", { case: 1 });
  assert.deepEqual([detail.appeal_what, detail.appeal_why, detail.answer_line], ["I was[2J kind", "please", "Kept by you. Their note: Ask first."]);
  assert.equal(Object.values(detail).filter(value => typeof value === "string" && CONTROL.test(value)).length, 0);
});

test("the can_* flags follow the card's kind: removal and urgent Right call and Undo, Unsure Remove it and It's fine and no Undo, safety I'm on it and It was a joke, held Protect minors Delete it and Undo, a staff ban Undo (none beside Accept while an appeal waits), a case with no card nothing", options, async () => {
  const { rig } = await board();
  const open = await read(rig, "cases", { view: "open", limit: 25 });
  for (const row of open.rows as Answer[]) assert.deepEqual(FLAGS.filter(flag => !(flag in row)), [], `case ${row.case_id}: every flag is there`);
  assert.deepEqual(open.rows.map((row: Answer) => [row.case_id, trueOf(row, FLAGS)]), [
    [14, ["can_right", "can_undo"]], [13, ["can_onit", "can_joke"]], [11, ["can_right", "can_undo"]], [12, ["can_remove", "can_fine"]],
  ]);
  // The case window: a staff ban (by /mod ban, 16, and from the page, 17) can be undone; a note (9), a ban read from
  // the audit log (6) and a removed strike (5) have no card, so nothing.
  const windows: Array<[number, string[]]> = [];
  for (const id of [11, 12, 13, 14, 15, 16, 17, 9, 6, 5]) windows.push([id, trueOf(await read(rig, "case", { case: id }), CASE_FLAGS)]);
  assert.deepEqual(windows, [
    [11, ["can_right", "can_undo"]], [12, ["can_remove", "can_fine"]], [13, ["can_onit", "can_joke"]], [14, ["can_right", "can_undo"]], [15, ["can_answer", "can_accept", "can_stop"]],
    [16, ["can_answer", "can_accept", "can_stop"]], [17, ["can_undo"]], [9, []], [6, []], [5, []],
  ]);

  const second = await heldBoard();
  const held = (await read(second.rig, "cases", { view: "open", limit: 25 })).rows.find((row: Answer) => row.case_id === second.held);
  assert.deepEqual(trueOf(held, FLAGS), ["can_undo", "can_delete"]);
  assert.deepEqual(trueOf(await read(second.rig, "case", { case: second.held }), CASE_FLAGS), ["can_undo", "can_delete"]);
});

test("a held Protect minors flag: its row links to the message still up, says it stays up for staff, and offers Delete it and Undo with their lines (Undo's says the message stays up: look ruling 10); its case window has the report line for a message still up", options, async () => {
  const { rig, kim, held } = await heldBoard();
  const c = stored(rig, held);
  const row = (await read(rig, "cases", { view: "open", limit: 25 })).rows.find((found: Answer) => found.case_id === held);
  assert.deepEqual(row, {
    id: held, case_id: held, user_id: KIM.id, name: "Kim", avatar: avatarOf(KIM.id, c.user_avatar), username: KIM.id, at: c.at, tag: "Urgent", tone: "danger",
    spoiler_text: KIM_TEXT, rule: "Protect minors", channel_id: IDS.general, channel_name: "deleted-channel", message_id: kim, ...aiLine(c),
    note_line: "The message stays up for 10 minutes so staff can report it.", ...flags(["can_undo", "can_delete"]),
    undo_line: `The message stays up. ${KIM_UNDO}`, undo_cases: 1, delete_line: "It goes now, not in 10 minutes. Kim stays timed out.",
  });
  const { why_line, ...detail } = await read(rig, "case", { case: held });
  assert.match(why_line, /^The AI was \d+% sure/);
  assert.deepEqual(detail, {
    has_message: true, spoiler_text: KIM_TEXT, rule: "Protect minors", channel_id: IDS.general, channel_name: "deleted-channel", message_id: kim, stands_line: "Nobody has looked yet.",
    report_line: "If it's real, report their account to Discord: open their profile, press ⋯ and Report. The bot deletes it 10 minutes after it was posted, so you can report it until then. How to report: dis.gd/report.",
    can_right: false, can_undo: true, undo_line: `The message stays up. ${KIM_UNDO}`, undo_cases: 1, can_answer: false, can_accept: false, can_stop: false,
    can_remove: false, can_fine: false, can_onit: false, can_joke: false, can_delete: true, delete_line: "It goes now, not in 10 minutes. Kim stays timed out.",
  });
});

// Look ruling 10 (and security ruling 39): a case window has the buttons its row has, the rare one first.
test("an open flag's case window has its row's buttons and lines: Unsure Remove it and It's fine, Check on them I'm on it and It was a joke, a held message Delete it and Undo; the footer in the seventh note's order", options, async () => {
  const { page } = await compiled();
  const caseWindow = [...nodes(page.root)].find(node => node.t === "Window" && lit(node.p?.id) === "case")!;
  const footer = (caseWindow.row!.c ?? []).filter(isPageNode).filter(node => node.t === "Button").map(node => String(lit(node.p?.label)));
  assert.deepEqual(footer, ["Stop appeals", "Right call", "Remove it", "Delete it", "Undo", "It's fine", "I'm on it", "It was a joke", "Accept", "Keep it"]);
  // Look ruling 8: a held message's row has them in its window's order too, Delete it then Undo.
  const needsALook = [...nodes(page.root)].find(node => node.t === "List")!;
  assert.deepEqual([...nodes(needsALook.row!)].filter(node => node.t === "Button").map(node => String(lit(node.p?.label))),
    ["Right call", "Delete it", "Undo", "Remove it", "It's fine", "I'm on it", "It was a joke"]);
  const { rig } = await board();
  const open = (await read(rig, "cases", { view: "open", limit: 25 })).rows as Answer[];
  for (const id of [12, 13]) {
    const row = open.find(found => found.case_id === id)!, detail = await read(rig, "case", { case: id });
    for (const field of ["can_remove", "can_fine", "can_onit", "can_joke", "can_delete", "remove_line", "gives_strike", "delete_line"]) assert.equal(detail[field], row[field], `case ${id}: ${field}`);
  }
  // The window's Give a strike switch reads the row that opened it (a Field's when must): History's row has it.
  const history = (await read(rig, "cases", { view: "all", limit: 50 })).rows.find((found: Answer) => found.case_id === 12);
  assert.equal(history.gives_strike, open.find(found => found.case_id === 12)!.gives_strike);
  const second = await heldBoard();
  const held = (await read(second.rig, "cases", { view: "open", limit: 25 })).rows.find((found: Answer) => found.case_id === second.held);
  const detail = await read(second.rig, "case", { case: second.held });
  assert.deepEqual([detail.can_delete, detail.can_undo, detail.delete_line], [held.can_delete, held.can_undo, held.delete_line]);
  // Answered, it has none: a flag's buttons are for one still open.
  rig.exec("update moderation_cases set status = 'dismissed' where guild_id = ? and case_id = 12", GUILD);
  try {
    assert.deepEqual(trueOf(await read(rig, "case", { case: 12 }), ["can_remove", "can_fine"]), []);
  } finally { rig.exec("update moderation_cases set status = 'open' where guild_id = ? and case_id = 12", GUILD); }
});

// Look ruling 12 (and security ruling 39), then round two's 3: a held message is titled for what is happening now,
// History names it for what it is, and once it is deleted its report line says so.
test("a held Protect minors case is headed \"Left up for staff to report\" while its message is up, History says \"Timed out for 1 day, message left up\"; once it is deleted, \"Removed by the bot\", \"Removed and timed out\" and the gone message's report line", options, async () => {
  const rig = await rigWith(await assembleTemplate(["moderation"]).then(({ files }) => ({ ...files,
    "lib/moderation/config.ts": files["lib/moderation/config.ts"]!.replace("export const MINORS_DELETE_AT_ONCE = true;", "export const MINORS_DELETE_AT_ONCE = false;") })));
  opened.push(rig);
  decideWith(rig, { minors: 0.97 });
  ok(await message(rig, KIM_TEXT, { user: KIM }));
  decideWith(rig, {});
  const held = rig.query<{ case_id: number }>("select case_id from moderation_cases where guild_id = ? and user_id = ?", GUILD, KIM.id)[0]!.case_id;
  const inHistory = async () => (await read(rig, "cases", { view: "all", limit: 50 })).rows.find((row: Answer) => row.case_id === held);
  const up = await inHistory();
  assert.deepEqual([up.headline, up.what], ["Left up for staff to report", "Timed out for 1 day, message left up"]);
  ok(await rig.pageAs("owner", "method", "moderation_answer", { case: held, answer: "delete" }));
  const gone = await inHistory();
  assert.deepEqual([gone.headline, gone.what], ["Removed by the bot", "Removed and timed out"]);
  assert.equal((await read(rig, "case", { case: held })).report_line,
    `If it's real, report their account to Discord: open their profile, press ⋯ and Report. The message is gone, so give Discord their user ID (${KIM.id}) and what it said. How to report: dis.gd/report.`);
});

test("Remove it on an Unsure flag: gives_strike is true and remove_line says the strike and its step (the window's Give a strike switch shows, on by default, and the read never hears it); in the gentle start no strike", options, async () => {
  const { rig } = await board();
  const { page } = await compiled();
  const unsure = async () => {
    const row = (await read(rig, "cases", { view: "open", limit: 25 })).rows.find((found: Answer) => found.case_id === 12);
    return { gives_strike: row.gives_strike, remove_line: row.remove_line };
  };
  assert.deepEqual(await unsure(), { gives_strike: true, remove_line: `With a strike, Cy is at 2 strikes and gets a 1${NBSP}day timeout.` });
  const removeIt = [...nodes(page.root)].find(node => node.t === "Button" && lit(node.p?.label) === "Remove it")!;
  const field = (removeIt.c ?? []).filter(isPageNode).find(node => node.t === "Field")!;
  assert.deepEqual(Object.fromEntries(Object.entries(field.p ?? {}).map(([name, prop]) => [name, "args" in prop ? prop : shown(prop)])),
    { name: "strike", label: "Give a strike", type: "boolean", default: true, when: "row.gives_strike" });
  const told = await rig.pageAs("owner", "data", "moderation_cases", { view: "open", strike: false });
  assert.equal(told.outcome.reason, "request", "the switch is the method's, not the read's");

  rig.exec("delete from moderation_server where guild_id = ? and key = 'ended_gentle'", GUILD);
  setRow(rig, GUILD, "started", Date.now() - DAY);
  try {
    assert.deepEqual(await unsure(), { gives_strike: false, remove_line: "Only the message goes. The bot gives no strikes in its first days." });
  } finally {
    setRow(rig, GUILD, "ended_gentle", Date.now());
    setRow(rig, GUILD, "started", Date.now() - 10 * DAY);
  }
});

// Round two's look ruling 14: an Appeals row says what happened in History's words for the same case.
test("Appeals: those waiting, oldest appeal first, each with its case's words (History's: a timeout says how long), the rule for a case by the bot, and Accept's and Keep it's lines", options, async () => {
  const { rig } = await board();
  const head = (id: number, name: string) => {
    const c = stored(rig, id);
    return { id, case_id: id, user_id: c.user_id, name, avatar: avatarOf(c.user_id, c.user_avatar), at: c.at, case_line: `Case ${id}`, appeal_at: (JSON.parse(c.appeal) as { at: number }).at };
  };
  const answer = await read(rig, "cases", { view: "appeals", limit: 25 });
  assert.deepEqual(answer, { total: 3, rows: [
    { ...head(16, "Bo"), headline: "Banned by Ada", appeal: "I posted a link once", what: "Banned", can_answer: true, can_accept: true,
      accept_line: "The ban is lifted. They need an invite to join again. You can paste one in the note. Bo sees it when they press Check my appeal.",
      keep_line: "Bo sees it when they press Check my appeal." },
    { ...head(15, "Cy"), headline: "Timed out by Ada", appeal: "I was quiet", what: "Timed out for 1 hour", can_answer: true, can_accept: true,
      accept_line: `${TIMEOUT_UNDO} Cy is told by DM when the bot can reach them, and sees it when they press Check my appeal.`, keep_line: "Cy is told by DM when the bot can reach them, and sees it when they press Check my appeal." },
    { ...head(2, "Bo"), headline: "Removed by the bot", appeal: "That word was a name", what: "Removed", rule: "No blocked words", can_answer: true, can_accept: true,
      accept_line: "The strike comes off. Bo is told by DM when the bot can reach them, and sees it when they press Check my appeal.", keep_line: "Bo is told by DM when the bot can reach them, and sees it when they press Check my appeal." },
  ] });
  assert.ok(answer.rows.every((row: Answer, i: number) => row.id === row.case_id && (i === 0 || row.appeal_at >= answer.rows[i - 1].appeal_at)));
});

test("Accept on a ban's appeal is its own flag: a manager without Ban Members or Timeout Members (Bo) has Keep it on every appeal and Accept on none of the ban's, the timeout's or his own, in the list and the case window, and no Undo on the timeout; the methods still say no", options, async () => {
  const { rig } = await board();
  const answers = async (who: PagePerson) => (await read(rig, "cases", { view: "appeals", limit: 25 }, who)).rows.map((row: Answer) => [row.case_id, row.can_answer, row.can_accept]);
  assert.deepEqual(await answers("owner"), [[16, true, true], [15, true, true], [2, true, true]]);
  // Case 2 is Bo's own: no Accept on it either (security round two, ruling 34).
  assert.deepEqual(await answers("manager"), [[16, true, false], [15, true, false], [2, true, false]]);
  const flags = async (id: number) => { const detail = await read(rig, "case", { case: id }, "manager"); return [detail.can_undo, detail.can_answer, detail.can_accept]; };
  assert.deepEqual([await flags(16), await flags(15), await flags(2)], [[false, true, false], [false, true, false], [false, true, false]]);
  for (const [args, words, method] of [
    [{ case: 16, answer: "accept" }, "You need Ban Members in this server to do that.", "unban"], [{ case: 15, answer: "accept" }, "You need Timeout Members in this server to do that.", "timeout"],
  ] as const) {
    const accept = await rig.pageAs("manager", "method", "moderation_appeal", args);
    assert.deepEqual([accept.outcome.ok, accept.outcome.reason, accept.outcome.error], [false, "refused", words]);
    assert.deepEqual(accept.calls.filter(call => call.method === method), []);
  }
  const undo = await rig.pageAs("manager", "method", "moderation_undo", { case: 15 });
  assert.deepEqual([undo.outcome.ok, undo.outcome.reason, undo.outcome.error], [false, "refused", "You need Timeout Members in this server to do that."]);
  assert.deepEqual(undo.calls.filter(call => call.method === "timeout"), []);
  // Look ruling 16: each window says why a button is missing, in one line; never on his own case (16).
  const why = async (data: string, args: Record<string, unknown>) => (await read(rig, data, args, "manager")).missing_line;
  assert.deepEqual([await why("case", { case: 15 }), await why("case", { case: 17 }), await why("case", { case: 16 })],
    ["You need Timeout Members to lift a timeout.", "You need Ban Members to lift a ban.", undefined]);
  assert.equal(await why("person", { member: SAM.id }), "You need Timeout Members, Kick Members and Ban Members to warn, time out, kick or ban.");
  assert.equal((await read(rig, "person", { member: SAM.id })).missing_line, undefined, "the owner holds every one");
});

test("History: every case of the server, newest first, each with its headline, what happened (the action alone, in the board's words), by whom, and a tag for undone, appealed and kept; a name missing from a case is the member's newest, else Member", options, async () => {
  const { rig } = await board();
  const words: Array<[id: number, name: string, headline: string, what: string, by: string, tag?: [string, string]]> = [
    [17, "Fay", "Banned by Ada", "Banned for 1 week", "by Ada"],
    [16, "Bo", "Banned by Ada", "Banned", "by Ada", ["Appealed", "warning"]],
    [15, "Cy", "Timed out by Ada", "Timed out for 1 hour", "by Ada", ["Appealed", "warning"]],
    [14, "Kim", "Removed by the bot", "Removed and timed out", "by the bot"],
    [13, "Sam", "Flagged by the bot", "Flagged to check on them", "by the bot"],
    [12, "Cy", "Flagged by the bot", "Unsure", "by the bot"],
    [11, "Bo", "Removed by the bot", "Removed and timed out", "by the bot"],
    [10, "Bo", "Removed by the bot", "Removed", "by the bot", ["Undone", "default"]],
    [9, "Cy", "Note from Ada", "Note", "by Ada"],
    [8, "Fay", "Removed by the bot", "Removed", "by the bot", ["Kept", "default"]],
    [7, "Member", "Banned in Discord by a moderator", "Banned in Discord", "by a moderator"],
    [6, "Eli", "Kicked in Discord by a moderator", "Kicked in Discord", "by a moderator"],
    [5, "Eli", "Strike removed by Ada", "Strike removed", "by Ada"],
    [4, "Eli", "Removed by the bot", "Removed", "by the bot"],
    [3, "Eli", "Removed by the bot", "Removed", "by the bot"],
    [2, "Bo", "Removed by the bot", "Removed", "by the bot", ["Appealed", "warning"]],
    [1, "Cy", "Strike from Ada", "Warned", "by Ada"],
  ];
  const answer = await read(rig, "cases", { view: "all", limit: 50 });
  // Look ruling 8: staff are named plainly, never "@Ada".
  assert.deepEqual(answer.rows.filter((row: Answer) => /@/.test(`${row.headline} ${row.by}`)).map((row: Answer) => row.case_id), []);
  assert.deepEqual(answer, { total: 17, rows: words.map(([id, name, headline, what, by, tag]) => {
    const c = stored(rig, id);
    // Cy's open Unsure flag says whether its window's Remove it gives a strike (look ruling 10).
    return { id, case_id: id, user_id: c.user_id, name, avatar: avatarOf(c.user_id, c.user_avatar), at: c.at, headline, case_line: `Case ${id}`, what, by, ...(tag ? { tag: tag[0], tone: tag[1] } : {}),
      ...(id === 12 ? { gives_strike: true } : {}) };
  }) });
});

test("a member's record: their cases newest first, each with what happened in the board's words and its rule (a case by the bot) or reason (staff's words, a note's) once, and Remove strike with its line only on a strike that still counts", options, async () => {
  const { rig } = await board();
  const record = async (member: string) => read(rig, "cases", { view: "member", member, limit: 25 });
  const row = (id: number, what: string, by: string, more: Answer = {}) => ({ id, case_id: id, at: stored(rig, id).at, what, by, case_line: `Case ${id}`, counts: false, ...more });
  const appealed = { tag: "Appealed", tone: "warning" };
  assert.deepEqual(await record(IDS.cy), { total: 4, rows: [
    row(15, "Timed out for 1 hour", "by Ada", { ...appealed, reason: "Too loud" }),
    row(12, "Unsure", "by the bot", { rule: "Be respectful" }),
    row(9, "Note", "by Ada", { reason: "Watch the links" }),
    row(1, "Warned", "by Ada", { reason: "Spamming links", counts: true, unstrike_line: "Their next strike sets off nothing." }),
  ] });
  const after = `Their next strike becomes a 1${NBSP}day timeout.`;
  assert.deepEqual(await record(IDS.bo), { total: 4, rows: [
    row(16, "Banned", "by Ada", { ...appealed, reason: "Raiding" }),
    row(11, "Removed and timed out", "by the bot", { rule: "Be respectful", counts: true, unstrike_line: after }),
    row(10, "Removed", "by the bot", { tag: "Undone", tone: "default", rule: "No blocked words" }),
    row(2, "Removed", "by the bot", { ...appealed, rule: "No blocked words", counts: true, unstrike_line: after }),
  ] });
  assert.deepEqual(await record(ELI), { total: 4, rows: [
    row(6, "Kicked in Discord", "by a moderator"),
    row(5, "Strike removed", "by Ada", { reason: "From case 3." }),
    row(4, "Removed", "by the bot", { rule: "No blocked words", counts: true, unstrike_line: "Their next strike sets off nothing." }),
    row(3, "Removed", "by the bot", { rule: "No blocked words" }),
  ] });
});

test("People: those with strikes now, most strikes first and then the latest case, with what their next strike brings; Anyone with a record lists the rest after them; every row has id", options, async () => {
  const { rig } = await board();
  const facts = (id: string) => rig.query<{ last_at: number; cases: number }>("select max(at) as last_at, count(*) as cases from moderation_cases where guild_id = ? and user_id = ?", GUILD, id)[0]!;
  const picture = (id: string) => rig.query<{ user_avatar: string }>("select user_avatar from moderation_cases where guild_id = ? and user_id = ? and user_avatar != '' order by case_id desc limit 1", GUILD, id)[0]?.user_avatar ?? "";
  const person = (id: string, name: string, strikes: number, next: string) => ({ id, user_id: id, username: id, name, avatar: avatarOf(id, picture(id)), strikes, next, ...facts(id) });
  const day = `1${NBSP}day timeout`;
  const strikes = await read(rig, "people", { limit: 100 });
  assert.deepEqual(strikes, { total: 3, rows: [person(IDS.bo, "Bo", 2, "Kick"), person(IDS.cy, "Cy", 1, day), person(ELI, "Eli", 1, day)] });
  assert.deepEqual(strikes.rows.map((row: Answer) => row.cases), [4, 4, 4]);
  const all = await read(rig, "people", { who: "all", limit: 100 });
  assert.equal(all.total, 7);
  assert.deepEqual(all.rows.map((row: Answer) => row.user_id), [IDS.bo, IDS.cy, ELI, FAY, KIM.id, SAM.id, GUS]);
  assert.deepEqual(all.rows.at(-1), person(GUS, "Member", 0, "Only a strike"));
  assert.ok([...strikes.rows, ...all.rows].every((row: Answer) => row.id === row.user_id));
});

test("a member's window: their strikes, what the next one brings, Warn's line with its no-break space, the told line with Tell them by DM on and off, and where they are now: timed out, banned, banned for a while, not in the server", options, async () => {
  const { rig } = await board();
  const away = [IDS.bo, FAY, ELI].map(id => `${GUILD}:${id}`);
  for (const key of away) rig.inServer.set(key, null);
  TIMED_OUT.set(IDS.cy, Date.now() + 2 * HOUR + 5 * 60_000);
  // Look ruling 2: someone banned has no Warn and no Ban (unbanning is the ban case's Undo); someone who left keeps both.
  const flagsFor = (inServer: boolean, allow = false, banned = false) => ({ can_warn: !banned, can_timeout: inServer, can_kick: inServer, can_ban: !banned, can_allow: allow });
  const day = `1${NBSP}day timeout`;
  try {
    const cy = await read(rig, "person", { member: IDS.cy });
    assert.equal(typeof cy.joined_at, "number");
    assert.deepEqual(cy, { account_at: madeAt(IDS.cy), joined_at: cy.joined_at, strikes: 1, next: day, warn_line: `That will be strike 2. It sets off a 1${NBSP}day timeout.`,
      told_line: TOLD_ON, now_line: "Timed out for 2 more hours.", ...flagsFor(true) });
    assert.deepEqual(await read(rig, "person", { member: IDS.bo }), { account_at: madeAt(IDS.bo), strikes: 2, next: "Kick", warn_line: "That will be strike 3. It sets off a kick.",
      told_line: TOLD_ON, now_line: "Banned.", ...flagsFor(false, false, true) });
    assert.deepEqual(await read(rig, "person", { member: FAY }), { account_at: madeAt(FAY), strikes: 0, next: "Only a strike", warn_line: "That will be strike 1.",
      told_line: TOLD_ON, now_line: "Banned for 6 more days.", ...flagsFor(false, false, true) });
    assert.deepEqual(await read(rig, "person", { member: ELI }), { account_at: madeAt(ELI), strikes: 1, next: day, warn_line: `That will be strike 2. It sets off a 1${NBSP}day timeout.`,
      told_line: TOLD_ON, now_line: "Not in the server.", ...flagsFor(false) });
    // In the server and not timed out: no now line. Their appeals were stopped: Allow appeals.
    const sam = await read(rig, "person", { member: SAM.id });
    assert.deepEqual(sam, { account_at: madeAt(SAM.id), joined_at: sam.joined_at, strikes: 0, next: "Only a strike", warn_line: "That will be strike 1.", told_line: TOLD_ON, ...flagsFor(true, true) });
    setMod(rig, { ...STEPS, dm: false });
    assert.equal((await read(rig, "person", { member: SAM.id })).told_line, "The bot doesn't tell them. Tell them by DM is off in /settings.");
    // Look ruling 15: a member the bot's role isn't above has no Time out, as no Kick or Ban (Warn is the bot's own case).
    rig.botRole = { id: "100000000000000099", name: "camel", position: 0 };
    try {
      const above = await read(rig, "person", { member: SAM.id });
      assert.deepEqual([above.can_warn, above.can_timeout, above.can_kick, above.can_ban], [true, false, false, false]);
      assert.match(above.missing_line, /^The bot's role isn't above .+, so it can only warn them\.$/, "look ruling 16");
      // Look ruling 4: and Warn never promises a step the bot can't take (Cy's next strike sets off a day's timeout).
      assert.match((await read(rig, "person", { member: IDS.cy })).warn_line, /^That will be strike 2\. The strike is kept, but the bot's role isn't above .+, so it can't time them out\.$/);
    } finally { rig.botRole = undefined; }
  } finally {
    setMod(rig, STEPS);
    for (const key of away) rig.inServer.delete(key);
  }
});

test("the case window, field by field: the message and its rule, where it was, where it stands, why the bot acted, staff's reason, the appeal and its answer, Undo's and Accept's lines; a case that isn't there is gone", options, async () => {
  const { rig, messages } = await board();
  const none = { can_right: false, can_undo: false, can_answer: false, can_accept: false, can_stop: false, can_remove: false, can_fine: false, can_onit: false, can_joke: false, can_delete: false };
  const at = (channel: string) => ({ channel_id: channel, channel_name: "deleted-channel" });
  const gone = "The text is no longer kept.";
  const detail = (id: number) => read(rig, "case", { case: id });

  const { why_line: why11, ...bo } = await detail(11);
  // Look ruling 1: "Why the bot acted" is the card's Why field alone, never the rule again or the member's reason.
  assert.match(why11, /^The AI was \d+% sure/);
  assert.deepEqual(bo, { has_message: true, text: BO_TEXT, rule: "Be respectful", ...at(IDS.general), stands_line: "Nobody has looked yet.",
    ...none, can_right: true, can_undo: true, undo_line: BO_UNDO, undo_cases: 1 });
  const { why_line: why14, ...kim } = await detail(14);
  assert.match(why14, /^The AI was \d+% sure/);
  assert.deepEqual(kim, { has_message: true, spoiler_text: KIM_TEXT, rule: "Protect minors", ...at(A), stands_line: "Nobody has looked yet.",
    report_line: `If it's real, report their account to Discord: open their profile, press ⋯ and Report. The message is gone, so give Discord their user ID (${KIM.id}) and what it said. How to report: dis.gd/report.`,
    ...none, can_right: true, can_undo: true, undo_line: KIM_UNDO, undo_cases: 1 });
  // Still up: an Unsure flag's and a safety flag's message are linked.
  assert.deepEqual([(await detail(12)).message_id, (await detail(13)).message_id], [messages.cy, messages.sam]);
  // Look rulings 9 and 13: a Check on them window says what its two buttons do, as its row does.
  assert.equal((await detail(13)).report_line, SAFETY);

  // Look ruling 7: while an appeal waits, that is where the case stands, in relative words.
  const appealed = ({ stands_line, ...rest }: Answer) => {
    assert.match(stands_line, /^Appealed (just now|\d+ minutes? ago)\.$/);
    return rest;
  };
  assert.deepEqual(appealed(await detail(16)), { has_message: false, reason: "Raiding", appeal_what: "I posted a link once", appeal_why: "It was a mistake",
    ...none, can_answer: true, can_accept: true, can_stop: true,
    accept_line: "The ban is lifted. They need an invite to join again. You can paste one in the note. Bo sees it when they press Check my appeal.", keep_line: "Bo sees it when they press Check my appeal." });
  assert.deepEqual(await detail(17), { has_message: false, reason: "Spam", stands_line: "It still stands.", ...none, can_undo: true, undo_line: UNBAN, undo_cases: 1 });
  assert.deepEqual(appealed(await detail(15)), { has_message: false, reason: "Too loud", appeal_what: "I was quiet", appeal_why: "Please",
    ...none, can_answer: true, can_accept: true, can_stop: true, accept_line: `${TIMEOUT_UNDO} Cy is told by DM when the bot can reach them, and sees it when they press Check my appeal.`, keep_line: "Cy is told by DM when the bot can reach them, and sees it when they press Check my appeal." });
  // An older removal Ada marked a right call, now appealed: its text is gone, and its card kept no Why, so none.
  assert.deepEqual(appealed(await detail(2)), { has_message: true, gone_line: gone, rule: "No blocked words", ...at(A),
    appeal_what: "That word was a name", ...none, can_answer: true, can_accept: true, can_stop: true,
    accept_line: "The strike comes off. Bo is told by DM when the bot can reach them, and sees it when they press Check my appeal.", keep_line: "Bo is told by DM when the bot can reach them, and sees it when they press Check my appeal." });
  assert.deepEqual(await detail(8), { has_message: true, gone_line: gone, rule: "No invites to other servers", stands_line: "You kept the decision after their appeal.",
    appeal_what: "It was my own server", answer_line: "Kept by you. Their note: Ask first.", ...none, can_stop: true });
  assert.deepEqual(await detail(10), { has_message: true, gone_line: gone, rule: "No blocked words", ...at(A), stands_line: "Undone by you.", ...none });
  assert.deepEqual(await detail(9), { has_message: false, reason: "Watch the links", stands_line: "It still stands.", ...none });
  assert.deepEqual(await detail(6), { has_message: false, stands_line: "It still stands.", ...none });
  assert.deepEqual(await detail(5), { has_message: false, reason: "From case 3.", stands_line: "It still stands.", ...none });

  const missing = await rig.pageAs("owner", "data", "moderation_case", { case: 999 });
  assert.deepEqual([missing.outcome.ok, missing.outcome.reason, missing.outcome.error], [false, "refused", "That case is gone."]);
});

test("the preview: with the server's data, every fetch of the compiled page answers as the owner and as a manager; a member is turned away by camel and gets no page", options, async () => {
  const { checked, page } = await compiled();
  const { rig } = await board();
  const lists = openers(page);
  const windows = (page.root.c ?? []).filter(isPageNode).filter(node => node.t === "Window");
  const windowOf = new Map<number, string>();
  for (const window of windows) for (const index of dataIn(window)) windowOf.set(index, String(lit(window.p?.id)));
  const argsUsed: Array<Record<string, unknown>> = [];
  for (const who of ["owner", "manager"] as const) {
    const results: unknown[] = [];
    for (const [index, fetch] of page.data.entries()) {
      // A Window's fetch takes the row that opened it: the first row of the first list that opens it.
      const window = windowOf.get(index);
      let row: unknown;
      if (window) {
        const of = lists.find(list => lit(list.p?.opens) === window)!.p!.of as { data: number; path: PagePath };
        row = (resolvePath(results[of.data], of.path) as unknown[] | undefined)?.[0];
        assert.ok(row, `${who}: a row opens the ${window} window`);
      }
      const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, "lit" in value ? value.lit : "row" in value ? resolvePath(row, value.row) : undefined]));
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      assert.equal(run.outcome.ok, true, `${who} ${fetch.name} ${JSON.stringify(args)}: ${run.outcome.error}`);
      results[index] = run.outcome.result;
      argsUsed[index] = args;
    }
  }
  for (const [index, fetch] of page.data.entries()) {
    const run = await rig.pageAs("member", "data", fetch.name, argsUsed[index], { preview: true });
    assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []], `${fetch.name}: ${run.outcome.error}`);
  }
  assert.equal(prunePage(page, "member", accessOf(checked)), null);
});
