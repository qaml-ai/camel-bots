import type { PageViewer } from "@shared/pages";
import { ApiError } from "../types";
import { kit2Book } from "./pages-kit2";
import { APPEAL, CARD, DONE, PAGE, RAID_TEXT, REPLY, actsFrom, agoWords, lengthWords, leftWords, reasonFor, stepWords } from "./pages-template-words";

/**
 * The moderation template's own dashboard, on bot_mochi (`?mockPages=template`): the tree of
 * templates/lib/moderation/page.tsx (pages-template-trees.ts), answered as templates/lib/moderation/dashboard.ts
 * answers. Its book is kit 2's moderation book (pages-kit2.ts: 300 people, 1,240 cases, a raid on) kept as the
 * module keeps its rows (a case's kind, status, card, strikes, appeal), and each handler here reads it as its namesake
 * in dashboard.ts reads the tables: the same lists, order, paging, flags and lines, in copy.ts's words
 * (pages-template-words.ts). A field that doesn't apply is left out, never null, as the handlers' closed schemas want.
 * pages-template.test.ts holds every answer to those schemas (tests/fixtures/pages/template/moderation-ui.json).
 *
 * `?mockMod=` (this page load, a comma list): `empty` is a new server (the module's tables, no cases); `noban` is a
 * viewer with Manage Server and without Ban Members (no Ban, no raid ban, no Accept on a ban's appeal, no Undo on a
 * staff ban); `long` gives quill a record of more than one page (LONG_RECORD).
 */

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** Needs a look holds the open cases of the last 30 days (dashboard.ts LOOK_MS, CASE_TEXT_DAYS). */
const LOOK_MS = 30 * DAY;
/** How long a removed message's words are kept on its case (config.ts CASE_TEXT_DAYS). */
const TEXT_MS = 30 * DAY;
/** The viewer: the bot's owner, staff here. kai is another moderator. */
const ROWAN = "399999999999999999", KAI = "399999999999999998";

export const TEMPLATE_DATA = ["moderation_overview", "moderation_cases", "moderation_people", "moderation_person", "moderation_case"] as const;
export const TEMPLATE_METHODS = ["moderation_answer", "moderation_undo", "moderation_unstrike", "moderation_act", "moderation_appeal", "moderation_allow_appeals", "moderation_raid"] as const;
export const isTemplateData = (name: string): boolean => (TEMPLATE_DATA as readonly string[]).includes(name);
export const isTemplateMethod = (name: string): boolean => (TEMPLATE_METHODS as readonly string[]).includes(name);

export interface TemplateMode { empty: boolean; noBan: boolean; long?: boolean }
/** `?mockMod=empty,noban,long`, read once when the mock loads. */
export function templateMode(search: string = globalThis.window?.location?.search ?? ""): TemplateMode {
  const words = (new URLSearchParams(search).get("mockMod") ?? "").split(",");
  return { empty: words.includes("empty"), noBan: words.includes("noban"), long: words.includes("long") };
}

type CardKind = "removal" | "urgent" | "unsure" | "safety" | "minorsHeld" | "staff" | "record";
type Status = "open" | "right" | "dismissed" | "onit" | "undone" | "accepted" | "kept";
type Tone = "default" | "success" | "warning" | "danger";
interface Appeal { what: string; why: string; at: number; gone: boolean; ticket?: number; ticketChannel?: string; answer?: "accepted" | "kept"; note?: string }
/** A row of moderation_cases, as the module keeps it (cases.ts Case); `card` and `deleted` are its card's notes. */
export interface ModCase {
  case_id: number; user_id: string; user_name: string; user_avatar: string; kind: string; rule_id: string;
  strikes: number; cleared: boolean; by_id: string; by_name: string; reason: string;
  /** The card's Why field (bot cases). */
  why: string;
  channel_id: string; message_id: string; text: string; files: number; score: number; status: Status;
  card: CardKind | null;
  /** A held Protect minors card drawn "Deleted ·". */
  deleted: boolean;
  /** The case whose card this one was merged onto, else 0. */
  card_case: number;
  appeal: Appeal | null; timed_out_until: number;
  /** A ban's Length field ("7 days"), "" forever. */
  length: string;
  /** The ban case a strike's step made (notes.ban), else 0. */
  ban: number;
  /** A scam's cleanup: how many of the member's other messages it deleted (notes.swept), whose words are kept with the case's. */
  swept: number;
  /** A raider's removal (notes.raid): the raid's card and block count it, so Needs a look leaves it out; History has it. */
  raid: boolean;
  at: number; handled_by: string;
}
interface ModMember { user_id: string; name: string; avatar: string; joined_at: number | null; timedOutUntil: number; banUntil: number; noAppeals: boolean; aboveBot: boolean; bot: boolean }
interface ModRaid {
  raid_id: number; started_at: number; signs: string; counts: { deleted: number; timedOut: number; held: number; banned: number; ban: number }; raiders: string[]; state: "on" | "ended" | "not";
  /** When each of the raid's own timeouts ends, by member (counts.ends): its lift takes only that one. */
  ends: Map<string, number>;
}
interface Rule { id: string; kind: "code" | "ai"; name: string; response: "strike" | "strike2" | "delete" | "watch" | "timeout"; timeoutFor?: number }
interface Step { at: number; kind: "timeout" | "kick" | "ban"; ms: number }

/** One server's moderation rows, and who is looking. */
export interface ModBook {
  now: number;
  members: Map<string, ModMember>;
  cases: ModCase[];
  raid: ModRaid | null;
  /** Tell them by DM. */
  dm: boolean;
  /** Camel's app puts the bot's name first: "/mochi mod rules". */
  prefix: string;
  viewer: { id: string; name: string; ban: boolean; kick: boolean; timeout: boolean };
  channels: Map<string, string>;
  staff: Map<string, string>;
}

// config.ts's built-in rules these cases are under, and the server's strike steps (settings.ts defaults).
const RULES: Readonly<Record<string, Rule>> = {
  scam: { id: "scam", kind: "code", name: "No scam links", response: "timeout", timeoutFor: DAY },
  invites: { id: "invites", kind: "code", name: "No invites to other servers", response: "strike" },
  files: { id: "files", kind: "code", name: "No risky files", response: "delete" },
  flood: { id: "flood", kind: "code", name: "No flooding", response: "timeout", timeoutFor: 5 * MINUTE },
  respect: { id: "respect", kind: "ai", name: "Be respectful", response: "strike" },
  spam: { id: "spam", kind: "ai", name: "No spam or scams", response: "strike" },
  minors: { id: "minors", kind: "ai", name: "Protect minors", response: "timeout", timeoutFor: DAY },
  selfharm: { id: "selfharm", kind: "ai", name: "Check on people at risk", response: "watch" },
};
const NEVER_LEARNS = ["minors", "selfharm"];
/** The safety rules whose message the page hides until pressed, as their cards do (config.ts SPOILERED). */
const SPOILERED = ["sexual", "minors", "selfharm"];
const STEPS: readonly Step[] = [{ at: 2, kind: "timeout", ms: 10 * MINUTE }, { at: 3, kind: "timeout", ms: HOUR }, { at: 4, kind: "timeout", ms: DAY }, { at: 5, kind: "timeout", ms: 7 * DAY }];
const STRIKES_LAST = 30 * DAY;
/** The AI acts from this line (balanced). */
const ACT_LINE = 90;
/** Kit 2's rule names, as these rules. */
const KIT_RULES: Readonly<Record<string, string>> = { "No scam links": "scam", "No invite links": "invites", "No spam": "spam", "Protect minors": "minors", "No slurs": "respect" };
const CHANNELS = ["trading", "general", "memes", "ticket-0412", "help", "introductions"];
const channelId = (index: number) => String(400000000000000000n + BigInt(index));
const messageId = (caseId: number) => String(500000000000000000n + BigInt(caseId));
const stepFor = (count: number): Step | null => [...STEPS].reverse().find(step => count >= step.at) ?? null;
const strikesFor = (rule: Rule | undefined) => (rule?.response === "strike" ? 1 : rule?.response === "strike2" ? 2 : 0);
const joinList = (items: readonly string[], last = "and") => (items.length <= 1 ? items[0] ?? "" : `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`);
const fitText = (text: string, max: number) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1), space = cut.lastIndexOf(" ");
  return `${space > max * 0.8 ? cut.slice(0, space) : cut}…`;
};
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
const plain = (text: string) => text.replace(/\\([\\`*_~|])/g, "$1").replace(/\*\*|__|~~|`|\|\|/g, "").trim();
const avatarOf = (id: string, stored: string) => (stored.startsWith("https://cdn.discordapp.com/") ? stored
  : `https://cdn.discordapp.com/embed/avatars/${/^\d{1,20}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`);
const madeAt = (id: string) => Number(BigInt(id) >> 22n) + 1_420_070_400_000;
const todayAt = (now: number) => Math.floor(now / DAY) * DAY;
function refuse(words: string): never { throw new ApiError(400, "refused", words); }

function blankCase(fields: Partial<ModCase> & Pick<ModCase, "case_id" | "user_id" | "kind" | "at">): ModCase {
  return {
    user_name: "", user_avatar: "", rule_id: "", strikes: 0, cleared: false, by_id: "", by_name: "", reason: "", why: "", channel_id: "", message_id: "",
    text: "", files: 0, score: 0, status: "right", card: null, deleted: false, card_case: 0, appeal: null, timed_out_until: 0, length: "", ban: 0, swept: 0, raid: false, handled_by: "",
    ...fields,
  };
}

/** The open cases Needs a look starts with: each kind of card the bot posts, as minutes ago. */
const OPEN: ReadonlyArray<{ id: number; member: number; rule: string; card: CardKind; text: string; sure?: number; files?: number; channel: number; onto?: number; swept?: number }> = [
  // gift4u's scam link: the bot's cleanup deleted their two other messages of the last 10 minutes with it.
  { id: 1240, member: 5, rule: "scam", card: "removal", text: "Free skins here, sign in through the link before the offer ends: steamcommunlty.com/gift", channel: 0, swept: 2 },
  { id: 1238, member: 2, rule: "minors", card: "urgent", text: "how old are you? add me on snap and don't tell your parents", sure: 0.97, channel: 1 },
  { id: 1237, member: 3, rule: "selfharm", card: "safety", text: "I've had a rough week and could use someone to talk to.", sure: 0.82, channel: 4 },
  { id: 1236, member: 0, rule: "respect", card: "removal", text: "you're so bad at this game, just uninstall already", sure: 0.93, files: 1, channel: 2 },
  { id: 1235, member: 8, rule: "spam", card: "unsure", text: "Anyone want free Nitro? DM me and I'll send the link.", sure: 0.81, channel: 1 },
  { id: 1234, member: 4, rule: "files", card: "removal", text: "", files: 1, channel: 0 },
  { id: 1233, member: 7, rule: "respect", card: "unsure", text: "lol you really thought that would work? embarrassing", sure: 0.78, channel: 2 },
  { id: 1232, member: 1, rule: "minors", card: "minorsHeld", text: "send me a picture of you, you seem really mature for 13", sure: 0.96, channel: 5 },
  { id: 1231, member: 6, rule: "selfharm", card: "safety", text: "nobody would even notice if I stopped showing up", sure: 0.79, channel: 1 },
  { id: 1230, member: 9, rule: "invites", card: "removal", text: "Come join my server. I left an invite above.", channel: 1 },
  // lumen's next flood, within 5 minutes, went onto the card of the first: one Undo takes back both.
  { id: 1229, member: 12, rule: "flood", card: "removal", text: "gg gg gg gg gg gg gg gg gg", channel: 2, onto: 1228 },
  { id: 1228, member: 12, rule: "flood", card: "removal", text: "gg gg gg gg gg gg gg", channel: 2 },
  { id: 1227, member: 13, rule: "spam", card: "unsure", text: "Anyone want free Nitro? DM me and I'll send the link.", sure: 0.79, channel: 4 },
];
/** Removal cards nobody pressed, from before Needs a look's 30 days: History has them, open, and Needs a look doesn't. */
const STALE = [612, 645, 690];
/**
 * `?mockMod=long`: these older cases of members who stayed (kit 2's, without an appeal) are quill's instead, so quill's
 * record is more than a page of the record window's 10, for its pager. Nothing else in the world changes.
 */
const LONG_RECORD = [62, 124, 186, 248, 310, 372, 434, 496, 558, 620, 682, 744];

/**
 * A server's book: kit 2's people, cases and raid as the module's rows (`empty`: a new server, no cases). Fixed choices
 * and the given clock make it the same every time.
 */
export function templateBook(now = Date.now(), mode: TemplateMode = { empty: false, noBan: false }): ModBook {
  const book: ModBook = {
    now, members: new Map(), cases: [], raid: null, dm: true, prefix: "mochi",
    viewer: { id: ROWAN, name: "Rowan", ban: !mode.noBan, kick: true, timeout: true },
    channels: new Map(CHANNELS.map((name, index) => [channelId(index), name])), staff: new Map([[ROWAN, "Rowan"], [KAI, "kai"]]),
  };
  if (mode.empty) return book;
  const kit = kit2Book(now);
  for (const member of kit.members) {
    book.members.set(member.user_id, {
      user_id: member.user_id, name: member.name, avatar: member.avatar ?? "", joined_at: member.banned ? null : member.joined_at,
      timedOutUntil: member.timeoutUntil ?? 0, banUntil: 0, noAppeals: member.appealsStopped, aboveBot: member.aboveBot, bot: false,
    });
  }
  const people = kit.members;
  // The raid's 37 accounts are new to the server: kit 2's records of earlier visits go to members who stayed (never
  // the first 14, whom the open cases name), so each member's oldest case comes after they joined.
  const raiders = new Set(kit.raid?.members ?? []), stayed = people.length - raiders.size - 14;
  const ownerOf = (record: { case_id: number; user_id: string }) => (raiders.has(record.user_id) ? people[14 + record.case_id % stayed]!.user_id : record.user_id);
  for (const record of kit.cases) {
    const userId = ownerOf(record), member = book.members.get(userId)!;
    const staffId = record.actor === "staff" ? (record.by === "by Rowan" ? ROWAN : KAI) : "";
    const ruleId = record.rule ? KIT_RULES[record.rule] ?? "" : "";
    const rule = RULES[ruleId];
    // An appeal comes after its case (kit 2's dax appealed 20 minutes ago a ban of 15 minutes ago: seen in the pictures).
    const appeal: Appeal | null = record.appeal ? {
      what: record.appeal.what, why: record.appeal.why, at: Math.max(record.appeal.at, record.at + MINUTE), gone: false, // set below
      ...(record.appeal.state === "accepted" || record.appeal.state === "kept" ? { answer: record.appeal.state } : {}),
      ...(record.appeal.ticket_id ? { ticket: 412, ticketChannel: record.appeal.ticket_id } : {}),
    } : null;
    // Kit 2's bot removals were all looked at (kai's right calls); its staff actions still stand.
    const status: Status = record.undoneAt !== null && record.appeal?.state !== "accepted" ? "undone" : appeal?.answer ?? "right";
    const common = { case_id: record.case_id, user_id: userId, user_name: member.name, user_avatar: member.avatar, at: record.at, appeal, status };
    if (record.actor === "bot") {
      const kind = ruleId === "minors" ? "urgent" : "remove";
      const sure = rule?.kind === "ai" ? 0.9 + (record.case_id % 10) / 100 : 0;
      book.cases.push(blankCase({
        ...common, kind, rule_id: ruleId, strikes: strikesFor(rule), reason: rule ? reasonFor(rule) : "", score: sure,
        why: rule?.kind === "ai" ? CARD.whyAi(Math.round(sure * 100), record.case_id % 3) : ruleId === "scam" ? CARD.whyScam("steamcommunlty.com", "Steam") : "Found discord.gg/tradehub.",
        channel_id: record.channel_id ?? channelId(0), message_id: messageId(record.case_id),
        text: record.at > now - TEXT_MS ? record.text ?? "" : "", files: record.files_line ? 1 : 0,
        card: kind === "urgent" ? "urgent" : "removal", timed_out_until: rule?.timeoutFor ? record.at + rule.timeoutFor : 0, handled_by: KAI,
      }));
    } else {
      book.cases.push(blankCase({
        ...common, kind: record.kind, by_id: staffId, by_name: book.staff.get(staffId)!, reason: record.reason ?? "",
        strikes: record.kind === "warn" ? 1 : 0, card: record.kind === "warn" || record.kind === "timeout" || record.kind === "ban" ? "staff" : record.kind === "kick" ? "record" : null,
        timed_out_until: record.kind === "timeout" ? record.at + HOUR : 0, handled_by: status === "right" ? "" : KAI,
      }));
    }
  }
  const byId = new Map(book.cases.map(c => [c.case_id, c]));
  // Needs a look: each kind of card, a minute to a quarter of an hour old.
  for (const open of OPEN) {
    const c = byId.get(open.id)!, person = people[open.member]!, rule = RULES[open.rule]!;
    const sure = open.sure ?? 0, unsure = open.card === "unsure", safety = open.card === "safety";
    Object.assign(c, blankCase({
      case_id: c.case_id, at: c.at, user_id: person.user_id, user_name: person.name, user_avatar: person.avatar ?? "",
      kind: safety ? "safety" : unsure ? "unsure" : open.rule === "minors" ? "urgent" : "remove", rule_id: rule.id,
      strikes: unsure || safety ? 0 : strikesFor(rule), reason: reasonFor(rule), score: sure,
      why: rule.kind === "ai" ? unsure ? CARD.whyUnsure(Math.round(sure * 100), ACT_LINE) : CARD.whyAi(Math.round(sure * 100), 2)
        : open.rule === "scam" ? CARD.whyScam("steamcommunlty.com", "Steam") : open.rule === "files" ? "Found free_skins.exe." : open.rule === "flood" ? "They sent 7 messages in 8 seconds." : "Found discord.gg/tradehub.",
      channel_id: channelId(open.channel), message_id: messageId(c.case_id), text: open.text, files: open.files ?? 0, status: "open", card: open.card,
      timed_out_until: rule.timeoutFor && !unsure ? c.at + rule.timeoutFor : 0, card_case: open.onto ?? 0, swept: open.swept ?? 0,
    }));
    const member = book.members.get(person.user_id)!;
    if (c.timed_out_until > now) member.timedOutUntil = Math.max(member.timedOutUntil, c.timed_out_until);
  }
  for (const id of STALE) Object.assign(byId.get(id)!, { status: "open", handled_by: "" });
  if (mode.long) {
    const quill = people[9]!;
    for (const id of LONG_RECORD) {
      const c = byId.get(id)!;
      if (!c.appeal && c.user_id !== quill.user_id) Object.assign(c, { user_id: quill.user_id, user_name: quill.name, user_avatar: quill.avatar ?? "" });
    }
  }
  // Kit 2 gave some members a kick or a ban with cases after it. As the server would have it, with every member in the
  // server joined before their oldest case (Discord's joined_at is the latest join, so nobody here ever left and came
  // back): whoever's newest case is a kick or a ban is out of the server (still banned, or unbanned and not back), and
  // an earlier one was an hour's staff timeout, as kit 2's timeouts are. Discord keeps one timeout a member, the one set
  // last, while it runs.
  for (const member of book.members.values()) {
    const own = book.cases.filter(c => c.user_id === member.user_id).sort((a, b) => a.at - b.at || a.case_id - b.case_id);
    for (const c of own) {
      if (!c.by_id || (c.kind !== "ban" && c.kind !== "kick")) continue;
      if (c === own.at(-1)) Object.assign(member, { joined_at: null, timedOutUntil: 0 });
      else Object.assign(c, { kind: "timeout", card: "staff", length: "", timed_out_until: c.at + HOUR });
    }
    if (member.joined_at === null || !own.length) continue;
    member.joined_at = Math.min(member.joined_at, own[0]!.at - DAY);
    const set = own.filter(c => c.timed_out_until > c.at && c.status !== "undone" && c.status !== "accepted").at(-1);
    member.timedOutUntil = set && set.timed_out_until > now ? set.timed_out_until : 0;
  }
  // A kick's or a ban's appeal is `gone` (appeals.ts goneKinds): they're out of the server, so they read the answer when
  // they press Check my appeal, never by DM. Set once each case's kind is final (an earlier kick or ban is a timeout above).
  for (const c of book.cases) if (c.appeal) c.appeal.gone = c.kind === "kick" || c.kind === "ban";
  // The raid: kit 2's 37 accounts, new, joined in the last few minutes. The first 9 caught were timed out for a day, as
  // its block says, and the raid keeps each of those ends (respond.ts noteRaidTimeout).
  if (kit.raid) {
    const started = now - 4 * MINUTE, ends = new Map<string, number>();
    kit.raid.members.slice(0, 9).forEach((id, index) => {
      const until = started + (index + 1) * 10_000 + DAY, member = book.members.get(id);
      ends.set(id, until);
      if (member) member.timedOutUntil = until;
    });
    book.raid = {
      raid_id: 1, started_at: started, signs: RAID_TEXT.signs.joins(kit.raid.accounts, 2),
      counts: { deleted: 12, timedOut: 9, held: 4, banned: 0, ban: 0 }, raiders: [...kit.raid.members], state: "on", ends,
    };
  }
  return book;
}

// ── Reads (dashboard.ts's data handlers) ──

const LOOKED = ["remove", "unsure", "urgent", "safety"];
const counts = (c: ModCase, now: number) => c.strikes > 0 && !c.cleared && c.status !== "undone" && c.status !== "accepted" && c.at > now - STRIKES_LAST;
/** Needs a look's cases, as its list, its count and the overview's tile have them: never a raider's removal (notes.raid). */
const isOpen = (c: ModCase, now: number) => c.status === "open" && c.by_id === "" && LOOKED.includes(c.kind) && c.at > now - LOOK_MS && !c.raid;
const activeStrikes = (book: ModBook, user: string) => book.cases.filter(c => c.user_id === user && counts(c, book.now)).reduce((sum, c) => sum + c.strikes, 0);
const inTicket = (appeal: Appeal) => Boolean(appeal.ticket && appeal.ticketChannel);
const ruleName = (c: ModCase) => RULES[c.rule_id]?.name ?? "a rule";
/** A name without bidi controls, before it goes into a line (dashboard.ts bare). */
const bare = (name: string) => name.replace(/[‎‏‪-‮⁦-⁩]/g, "");
const nameOf = (book: ModBook, c: ModCase) => bare(c.user_name || [...book.cases].reverse().find(other => other.user_id === c.user_id && other.user_name)?.user_name || "") || "Member";
const channelName = (book: ModBook, id: string, missing = "deleted-channel") => book.channels.get(id) ?? missing;
const staffSettled = (viewer: PageViewer) => viewer === "owner" || viewer === "guildAdmin";

/** Who handled a case, as the case window names them: you, another moderator, or a moderator. */
function handledName(book: ModBook, c: ModCase): string {
  if (c.handled_by === book.viewer.id) return PAGE.you;
  if (!c.handled_by) return PAGE.moderator;
  return bare(book.staff.get(c.handled_by) ?? book.members.get(c.handled_by)?.name ?? "") || PAGE.moderator;
}

function next(strikes: number): string {
  const step = stepFor(strikes + 1);
  return step ? PAGE.upper(stepWords(step)) : PAGE.justStrike;
}

/** What happened, in the board's words: the action alone ("Removed and timed out", "Warned"); the rule is its own part. */
function caseWords(c: ModCase): { what: string; headline: string; by: string; case_line: string } {
  const who = c.by_name ? PAGE.staffName(bare(c.by_name)) : c.by_id === "" ? PAGE.bot : PAGE.moderator;
  let what: string, headline: string;
  const timedFor = c.timed_out_until ? lengthWords(Math.round((c.timed_out_until - c.at) / MINUTE) * MINUTE) : "";
  // A held Protect minors message, still up: timed out and left up for staff to report (its card's words), then gone.
  if (c.card === "minorsHeld" && messageUp(c)) [what, headline] = [timedFor ? PAGE.heldWhat(timedFor) : PAGE.heldByBot, c.status === "open" ? PAGE.heldByBot : PAGE.flaggedByBot];
  else if (!c.by_id && (c.kind === "remove" || c.kind === "urgent")) [what, headline] = [c.timed_out_until ? PAGE.removedTimedOut : PAGE.tag.removed, PAGE.removedByBot];
  else if (c.kind === "unsure" || c.kind === "safety") [what, headline] = [c.kind === "unsure" ? PAGE.tag.unsure : PAGE.checkOnWhat, PAGE.flaggedByBot];
  else {
    what = PAGE.what[c.kind] ?? PAGE.staffAction;
    if (c.kind === "timeout" && timedFor) what = PAGE.withLength(what, timedFor);
    else if (c.kind === "ban" && c.length) what = PAGE.withLength(what, c.length);
    headline = PAGE.withName(PAGE.headline[c.kind] ?? PAGE.staffActionBy, who);
  }
  return { what, headline, by: PAGE.by(who), case_line: PAGE.caseLine(c.case_id) };
}

function stands(c: ModCase, who: string): string {
  // A sentence starts with a capital, but a name keeps its own case ("kai said it was the right call.").
  const name = [PAGE.you, PAGE.bot, PAGE.moderator].includes(who) ? PAGE.upper(who) : who;
  switch (c.status) {
    case "open": return PAGE.stands.open;
    case "right": return c.by_id ? PAGE.stands.still : c.handled_by ? PAGE.stands.right(name) : PAGE.stands.marked;
    case "dismissed": return c.card === "safety" ? PAGE.stands.joke(name) : PAGE.stands.fine(name);
    case "onit": return PAGE.stands.onit(name);
    case "undone": return PAGE.stands.undone(who);
    case "accepted": return PAGE.stands.accepted(name);
    case "kept": return PAGE.stands.kept(name);
    default: return PAGE.stands.still;
  }
}

function statusTag(c: ModCase): { tag?: string; tone?: Tone } {
  if (c.status === "undone") return { tag: PAGE.tag.undone, tone: "default" };
  if (c.appeal && !c.appeal.answer) return { tag: PAGE.tag.appealed, tone: "warning" };
  if (c.status === "accepted") return { tag: PAGE.tag.accepted, tone: "success" };
  return c.status === "kept" ? { tag: PAGE.tag.kept, tone: "default" } : {};
}

/** The cards whose Undo undoes every removal on them (undoCase's `merged`). */
const MERGED_UNDO = ["removal", "urgent", "minorsHeld"];
/** Whether a case is still as its card shows it, so Undo can take it back (cases.ts openOnCard). */
const openOnCard = (c: ModCase) => c.status === "open" || c.status === "right";
/**
 * What an Undo of a case reaches (dashboard.ts undoReach `of`): a removal's card and the removals merged onto it, any
 * other case itself; of those, only the ones still open on the card.
 */
function reachOf(book: ModBook, c: ModCase): ModCase[] {
  if (!MERGED_UNDO.includes(c.card ?? "")) return [c].filter(openOnCard);
  const owner = c.card_case || c.case_id;
  return book.cases.filter(one => one.case_id === owner || one.card_case === owner).sort((a, b) => a.case_id - b.case_id).filter(openOnCard);
}
const BAN_KINDS = ["ban", "discord-ban", "unban", "discord-unban"];
/**
 * The ban an Undo or Accept of a case is about (cases.ts BanState): whether it stands, whether a newer ban or unban
 * replaced it (`lifted`, when the newest is an unban: "time", the bot's at its time's end; "unban", anyone's), and
 * (`kept`) whether a strike step's ban had its own appeal kept, so it holds though the strike's Undo or Accept won't lift it.
 */
interface BanState { id: number; standing: boolean; replaced: boolean; lifted: "time" | "unban" | null; kept: boolean }
/**
 * A case's ban (cases.ts banStates; null: it has none): a ban's own case, or the ban its strike's step made, only while
 * that case is a ban of the same member. It is replaced once the member has a newer ban or unban (by anyone: that
 * case's now), the newest of them saying by what; until then it stands, a step's ban while its case is a right call
 * (kept on its own appeal, it holds and isn't the strike's).
 */
function banState(book: ModBook, c: ModCase): BanState | null {
  const id = c.kind === "ban" ? c.case_id : c.ban;
  const ban = id > 0 ? book.cases.find(one => one.case_id === id && one.kind === "ban") : undefined;
  if (!ban || ban.user_id !== c.user_id) return null;
  const newer = book.cases.filter(one => one.user_id === ban.user_id && one.case_id > ban.case_id && BAN_KINDS.includes(one.kind))
    .reduce<ModCase | null>((last, one) => (!last || one.case_id > last.case_id ? one : last), null);
  const replaced = Boolean(newer);
  // Only banTimeUp writes an unban with no one on it (the mock has no ban timer, so only a test writes one).
  const lifted = newer?.kind === "unban" && !newer.by_id ? "time" : newer?.kind === "unban" || newer?.kind === "discord-unban" ? "unban" : null;
  return { id, replaced, lifted, standing: !replaced && (c.kind === "ban" || ban.status === "right"), kept: !replaced && c.kind !== "ban" && ban.status === "kept" };
}
/**
 * Undo's and Accept's refusal on a ban a newer case replaced, in the page's words (cases.ts replacedWords through
 * dashboard.ts resultWords): after an unban there is no ban to lift; a newer ban is that case's.
 */
const replacedRefusal = (ban: Pick<BanState, "lifted">) => (ban.lifted === "time" ? PAGE.banEnded : ban.lifted === "unban" ? PAGE.unbannedSince : PAGE.refusal.banReplaced);
/**
 * A ban's own case an unban replaced (cases.ts liftedSince): what its appeal asked for has happened, so Accept closes
 * the appeal, lifting nothing (Keep it is refused). A ban a newer ban replaced is that case's.
 */
const liftedSince = (c: Pick<ModCase, "kind">, ban: Pick<BanState, "lifted"> | null) => c.kind === "ban" && Boolean(ban?.lifted);
/** Whether undoing or accepting a case lifts a ban: a ban's own case, or a strike whose step's ban, while it still stands (cases.ts unbans). */
const unbans = (book: ModBook, c: ModCase) => banState(book, c)?.standing === true;
/** Whether a ban of theirs stands now (cases.ts bannedNow): their newest ban or unban is a ban not undone or accepted since. */
function bannedNow(book: ModBook, user: string): boolean {
  const c = book.cases.filter(one => one.user_id === user && BAN_KINDS.includes(one.kind)).sort((a, b) => b.case_id - a.case_id)[0];
  return Boolean(c && (c.kind === "ban" || c.kind === "discord-ban") && c.status !== "undone" && c.status !== "accepted");
}
/**
 * Where a case stands while its appeal waits (dashboard.ts waitsLine): when it was appealed, unless it is a ban's own
 * case and they were unbanned since, which is what its appeal asked: then that.
 */
function waitsLine(book: ModBook, c: ModCase, ago: string): string {
  const lifted = c.kind === "ban" ? banState(book, c)?.lifted : null;
  return lifted === "unban" ? PAGE.stands.unbannedNow : lifted === "time" ? PAGE.stands.timeRanOut : PAGE.appealed(ago);
}
/** The unban command, for a ban a newer case replaced (PAGE.banReplaced). */
const unbanCommand = (book: ModBook) => `/${book.prefix} mod unban`;
// What an Undo of a case reaches, as dashboard.ts undoReach has it: whether a ban goes with it (`lifts`: one that still
// stands), whether it is a ban's case at all (`asks` Ban Members), the first a newer case replaced (`replaced`: Undo
// is refused), and how many cases its card has now, whatever their status (`count`: what Undo's window counted).
const lifts = (book: ModBook, c: ModCase) => reachOf(book, c).some(one => unbans(book, one));
const asks = (book: ModBook, c: ModCase) => reachOf(book, c).some(one => banState(book, one) !== null);
const replaced = (book: ModBook, c: ModCase): BanState | null => reachOf(book, c).map(one => banState(book, one)).find(ban => ban?.replaced) ?? null;
function cardCount(book: ModBook, c: ModCase): number {
  if (!MERGED_UNDO.includes(c.card ?? "")) return 1;
  const owner = c.card_case || c.case_id;
  return book.cases.filter(one => one.case_id === owner || one.card_case === owner).length || 1;
}
/**
 * Whether the bot could lift a staff timeout that is still on (dashboard.ts liftable): its role above the member's
 * (core's botMayActOn). Any other case, or one ended: yes.
 */
const liftable = (book: ModBook, c: ModCase) => c.kind !== "timeout" || c.timed_out_until <= book.now || botMayActOn(book, c.user_id);
/** What Undo or Accept does to a staff timeout: lifts it while it is the case's own. */
const staffTimeout = (c: ModCase, now: number) => (c.timed_out_until > now ? PAGE.timeoutUnlessChanged : PAGE.timeoutEnded);
/**
 * A message's words as the page shows them: a safety rule's (SPOILERED: sexual content, Protect minors, self-harm) as
 * `spoiler_text`, which the page hides until pressed, as the card's spoiler does.
 */
const messageWords = (c: ModCase, text: string): Record<string, string> => (SPOILERED.includes(c.rule_id) ? { spoiler_text: text } : { text });
/** Whether Undo puts a removed message back (buttons.ts putBack). */
const goesBack = (c: ModCase, now: number) => c.kind === "remove" && c.text !== "" && c.rule_id !== "minors" && c.at >= now - TEXT_MS;
/** A message with files and no words, inside the 30 days words are kept: it never had words, so it says its files. */
const onlyFiles = (c: ModCase, now: number) => !c.text && c.files > 0 && c.at >= now - TEXT_MS;
/** How many of a scam's cleanup Undo and Accept still put back: those whose words are kept (dashboard.ts sweptBack). */
const sweptBack = (reach: readonly ModCase[], now: number) => reach.reduce((n, one) => n + (one.at >= now - TEXT_MS ? one.swept : 0), 0);

function undoParts(c: ModCase, now: number, lifting: boolean, reach: readonly ModCase[] = [c]): string[] {
  const strikes = reach.reduce((n, one) => n + (one.strikes > 0 && !one.cleared ? one.strikes : 0), 0);
  // The timeout last: its "unless it was changed since" closes the sentence.
  return [
    goesBack(c, now) ? PAGE.undo.message : "", strikes ? PAGE.undo.strikes(strikes) : "", lifting ? PAGE.undo.ban : "",
    reach.some(one => one.timed_out_until > now) ? PAGE.undo.timeout : "",
  ].filter(Boolean);
}

function undoLine(book: ModBook, c: ModCase, name: string): string {
  const lifting = lifts(book, c), reach = reachOf(book, c);
  if (c.card === "staff") {
    if (c.kind === "ban") return PAGE.unbannedInvite;
    if (c.kind === "timeout") return staffTimeout(c, book.now);
    if (c.kind === "warn") return [PAGE.strikeOff, c.timed_out_until > book.now ? PAGE.timeoutLifted : "", lifting ? PAGE.banLifted : ""].filter(Boolean).join(" ");
  }
  const parts = undoParts(c, book.now, lifting, reach);
  // A held message still up stays up: Undo ends its case, so the bot never deletes it (buttons.ts deleteHeld).
  const lines = [c.card === "minorsHeld" && messageUp(c) ? PAGE.heldStays : "", parts.length ? PAGE.sentence(joinList(parts)) : ""].filter(Boolean);
  // The other removals on its card are undone with it (their messages put back too).
  const others = reach.filter(one => one.case_id !== c.case_id), back = others.filter(one => goesBack(one, book.now)).length;
  if (others.length) lines.push(back ? PAGE.alsoBack(back, others.length) : PAGE.alsoUndone(others.length));
  const swept = sweptBack(reach, book.now);
  if (swept) lines.push(PAGE.sweptBack(swept));
  if (book.dm && (c.kind === "remove" || c.kind === "urgent")) lines.push(PAGE.sorry(name));
  const rule = RULES[c.rule_id];
  if (!c.by_id && rule?.kind === "ai" && !NEVER_LEARNS.includes(rule.id)) lines.push(PAGE.learns);
  return lines.join(" ") || PAGE.nothingChanges;
}

function removeLine(c: ModCase, name: string, active: number): { gives_strike: boolean; remove_line: string } {
  const rule = RULES[c.rule_id];
  const only = { gives_strike: false, remove_line: PAGE.onlyMessage };
  if (!rule) return only;
  if (rule.id === "minors" || rule.response === "timeout") return { gives_strike: false, remove_line: PAGE.removeTimeout(name, lengthWords(rule.timeoutFor ?? DAY)) };
  if (rule.response === "delete") return only;
  const k = rule.response === "strike2" ? 2 : 1, n = active + k, step = stepFor(n);
  const then = step ? step.kind === "timeout" ? PAGE.thenTimeout(stepWords(step)) : step.kind === "kick" ? PAGE.thenKick : PAGE.thenBan : "";
  return { gives_strike: true, remove_line: PAGE.withStrikes(k, name, n, then) };
}

function acceptLine(book: ModBook, c: ModCase, name: string, gone: boolean): string {
  let line = "";
  // A ban they were unbanned from since (its time's end, or anyone's): Accept lifts nothing, it closes the appeal.
  const ban = banState(book, c);
  if (liftedSince(c, ban)) line = ban?.lifted === "time" ? PAGE.accept.ended : PAGE.accept.unbanned;
  else if (c.kind === "ban") line = PAGE.accept.ban;
  // A kick's says they stay banned while a ban of theirs stands, as the member's answer does.
  else if (c.kind === "kick") line = bannedNow(book, c.user_id) ? PAGE.accept.kickBanned : PAGE.accept.kick;
  else if (c.kind === "timeout") line = staffTimeout(c, book.now);
  else if (c.kind === "warn") line = [PAGE.strikeOff, c.timed_out_until > book.now ? PAGE.accept.timeoutToo : "", unbans(book, c) ? PAGE.banLifted : ""].filter(Boolean).join(" ");
  else if (!c.by_id) {
    // Accept undoes the case alone, its own scam cleanup with it (appeals.ts answerAppeal).
    const parts = undoParts(c, book.now, unbans(book, c)), swept = sweptBack([c], book.now);
    line = [parts.length ? PAGE.sentence(joinList(parts)) : PAGE.accept.takenBack, swept ? PAGE.sweptBack(swept) : ""].filter(Boolean).join(" ");
  }
  return [line, PAGE.keepLine(name, gone)].filter(Boolean).join(" ");
}

/** A removed message is still up on its card's kinds that leave it (a link goes to it only then). */
const messageUp = (c: ModCase) => c.card === "safety" || ((c.card === "unsure" || c.card === "minorsHeld") && !c.deleted);

/** The viewer's flags: staff by the page's gate, and each action's own Discord permission. */
const may = (book: ModBook, viewer: PageViewer, permission: "ban" | "kick" | "timeout") => staffSettled(viewer) && book.viewer[permission];
/**
 * Whether Accept shows: as Keep it does, but not on a ban's case whose ban a newer case replaced (a ban's own an unban
 * replaced is the exception: Accept closes it, liftedSince), nor on a strike whose step's ban had its own appeal kept,
 * nor on one when the viewer lacks Ban Members, nor when it lifts a timeout and they lack Timeout Members or the bot
 * can't (liftable).
 */
function mayAccept(book: ModBook, viewer: PageViewer, c: ModCase, can_answer: boolean): boolean {
  const ban = banState(book, c);
  return can_answer && (!ban?.replaced || liftedSince(c, ban)) && !ban?.kept && (!ban || may(book, viewer, "ban")) && (c.kind !== "timeout" || (may(book, viewer, "timeout") && liftable(book, c)));
}
/**
 * Whether the viewer is timed out now (dashboard.ts timedOutViewer): read only when they hold no moderation permission.
 * The mock's viewer never is (they aren't among the server's members here), so it is no.
 */
const timedOutViewer = (book: ModBook, viewer: PageViewer) => !may(book, viewer, "timeout") && !may(book, viewer, "kick") && !may(book, viewer, "ban")
  && (book.members.get(book.viewer.id)?.timedOutUntil ?? 0) > book.now;
/** core.mayActOn and botMayActOn: the viewer (the server's owner) may act on everyone but themself; the bot's role is below mika's. */
const mayActOn = (book: ModBook, member: string) => member !== book.viewer.id;
/** core.mayActOn's words: null when the viewer may. */
const targetWords = (book: ModBook, member: string, verb: string) => (mayActOn(book, member) ? null : `You can't ${verb} yourself.`);
/** A take-back's own-case check (staff.ts mayTakeBack): never the viewer's own case. */
const mine = (book: ModBook, c: { user_id: string }) => c.user_id === book.viewer.id;
const botMayActOn = (book: ModBook, member: string) => !book.members.get(member)?.aboveBot || book.members.get(member)?.joined_at === null;

function identity(book: ModBook, c: ModCase) {
  return { id: c.case_id, case_id: c.case_id, user_id: c.user_id, name: nameOf(book, c), avatar: avatarOf(c.user_id, c.user_avatar), at: c.at };
}

/**
 * Who the raid's Ban takes (dashboard.ts banLine): up to five of its accounts by the names they posted under, the first
 * caught first, then how many more. Every raider posted here, under their member name.
 */
function banLine(book: ModBook, left: readonly string[]): string {
  const named = left.slice(0, 5).map(id => fitText(bare(cleanText(book.members.get(id)?.name ?? "")).trim(), 32)).filter(Boolean);
  return fitText(PAGE.raidWho(named, left.length - named.length), 500);
}

function overview(book: ModBook, viewer: PageViewer) {
  const { now } = book, since = todayAt(now);
  const open = book.cases.filter(c => isOpen(c, now)).length;
  const removed = book.cases.filter(c => c.by_id === "" && c.at >= since && (c.kind === "remove" || c.kind === "urgent")).length;
  // "Undone of those": of the bot's removals today.
  const undone = book.cases.filter(c => c.by_id === "" && c.at >= since && (c.kind === "remove" || c.kind === "urgent") && c.status === "undone").length;
  const people = new Set(book.cases.filter(c => counts(c, now)).map(c => c.user_id)).size;
  const raid = book.raid?.state === "on" ? book.raid : null;
  const left = raid ? raid.raiders.slice(raid.counts.ban) : [], accounts = left.length;
  return {
    open, removed, undone, people, help_line: PAGE.help(`/${book.prefix} mod rules`, `/${book.prefix} settings`),
    ...(raid ? { raid: {
      raid_id: String(raid.raid_id), accounts, started_line: PAGE.raidStarted(agoWords(now - raid.started_at), raid.signs),
      done_line: PAGE.raidDone(RAID_TEXT.done(raid.counts.deleted, raid.counts.timedOut, raid.counts.held, raid.counts.banned, raid.counts.ban)),
      // It's not a raid lifts the raid's timeouts, which takes Timeout Members (raid.ts endRaid).
      ban_title: PAGE.banTitle(accounts), ban_line: banLine(book, left), can_ban: accounts > 0 && may(book, viewer, "ban"), can_not: may(book, viewer, "timeout"),
    } } : {}),
  };
}

function choice<T extends string>(value: unknown, choices: readonly T[], fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) refuse(PAGE.reload);
  return value as T;
}
function textArg(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") refuse(PAGE.reload);
  return value;
}
/** A member's Discord id: 15 to 21 digits, as the host takes one, and a 64-bit number, as every Discord id is. */
function memberArg(value: unknown): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) refuse(PAGE.reload);
  return value;
}
/** A raid's number, sent as text: raids are numbered per server from 1. */
function raidArg(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) refuse(PAGE.reload);
  return Number(value);
}
function caseArg(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) refuse(PAGE.reload);
  return value;
}
function pageOf(args: Record<string, unknown>, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, most);
  return { limit, offset: (page - 1) * limit };
}
const search = (args: Record<string, unknown>) => textArg(args.q).trim().slice(0, 100);
const matches = (c: ModCase, q: string) => !q || String(c.case_id) === q || c.user_id === q || c.user_name.toLowerCase().includes(q.toLowerCase());

/** The other removals' rules, when one of them broke another rule than this row's (which the row shows). */
function mergedRules(c: ModCase, others: readonly ModCase[]): string {
  const rules = [...new Set(others.map(ruleName))];
  return rules.every(rule => rule === ruleName(c)) ? "" : joinList(rules);
}

function openRows(book: ModBook, cases: ModCase[], viewer: PageViewer) {
  const { now } = book;
  const staff = staffSettled(viewer);
  return cases.map(c => {
    const name = nameOf(book, c), kind = c.card, own = mine(book, c);
    const urgent = kind === "urgent" || kind === "minorsHeld";
    const row: Record<string, string | number | boolean> = {
      ...identity(book, c), username: c.user_id,
      tag: urgent ? PAGE.tag.urgent : kind === "unsure" ? PAGE.tag.unsure : kind === "safety" ? PAGE.tag.checkOn : PAGE.tag.removed,
      tone: urgent ? "danger" : kind === "unsure" || kind === "safety" ? "warning" : "default",
      ...(c.text ? messageWords(c, fitText(cleanText(c.text), 500)) : { gone_line: onlyFiles(c, now) ? PAGE.files(c.files) : PAGE.textGone }), rule: ruleName(c),
      channel_id: c.channel_id, channel_name: channelName(book, c.channel_id),
      // Never the viewer's own flag: no Right call, It's fine, Remove it, Delete it, I'm on it, It was a joke or Undo on it (buttons.ts).
      can_right: staff && !own && (kind === "removal" || kind === "urgent"),
      can_undo: staff && !own && MERGED_UNDO.includes(kind ?? "") && !replaced(book, c) && (!asks(book, c) || may(book, viewer, "ban")),
      can_remove: staff && !own && kind === "unsure", can_fine: staff && !own && kind === "unsure",
      can_onit: staff && !own && kind === "safety", can_joke: staff && !own && kind === "safety", can_delete: staff && !own && kind === "minorsHeld" && !c.deleted,
    };
    if (c.message_id && messageUp(c)) row.message_id = c.message_id;
    if (c.score > 0) row.ai_line = PAGE.ai(Math.round(c.score * 100));
    const flagged = new Set(book.cases.filter(other => other.user_id === c.user_id && other.at > now - 30 * DAY && other.by_id === "" && ["remove", "unsure", "urgent"].includes(other.kind)).map(other => other.message_id)).size;
    if (flagged >= 2) row.times_line = PAGE.times(flagged);
    // The bot's open flags of the 30 days with the same words.
    const same = c.text ? new Set(book.cases.filter(other => other.status === "open" && other.by_id === "" && other.at > now - LOOK_MS && other.text === c.text).map(other => other.user_id)).size : 0;
    const others = reachOf(book, c).filter(one => one.case_id !== c.case_id);
    const note = kind === "safety" ? PAGE.safety : kind === "minorsHeld" ? c.deleted ? PAGE.heldGone : PAGE.held
      : others.length ? PAGE.merged(others.length, mergedRules(c, others))
        : same >= 2 ? PAGE.sameText(same) : kind === "removal" && c.timed_out_until > 0 ? PAGE.timedOutToo : "";
    if (note) row.note_line = note;
    if (row.can_undo) Object.assign(row, { undo_line: undoLine(book, c, name), undo_cases: cardCount(book, c) });
    if (row.can_remove) Object.assign(row, removeLine(c, name, activeStrikes(book, c.user_id)));
    if (row.can_delete) row.delete_line = PAGE.deleteLine(name, true);
    return row;
  });
}

function appealRows(book: ModBook, cases: ModCase[], viewer: PageViewer) {
  return cases.map(c => {
    const appeal = c.appeal!, name = nameOf(book, c), ticket = inTicket(appeal), words = caseWords(c);
    const can_answer = !ticket && staffSettled(viewer);
    // What happened, in History's words for the same case ("Removed and timed out", "Banned for 7 days").
    return {
      ...identity(book, c), headline: words.headline, case_line: PAGE.caseLine(c.case_id), appeal_at: appeal.at,
      appeal: fitText(cleanText(appeal.what), 500), what: words.what,
      ...(!c.by_id ? { rule: ruleName(c) } : {}), can_answer, can_accept: !mine(book, c) && mayAccept(book, viewer, c, can_answer),
      ...(can_answer ? { accept_line: acceptLine(book, c, name, appeal.gone), keep_line: PAGE.keepLine(name, appeal.gone) } : {}),
      ...(ticket ? { ticket_id: appeal.ticketChannel!, ticket_name: channelName(book, appeal.ticketChannel!, `ticket ${appeal.ticket}`) } : {}),
    };
  });
}

function reasonOf(c: ModCase): string {
  if (c.kind === "unstrike" && /^#\d+$/.test(c.reason)) return PAGE.fromCase(c.reason.slice(1));
  return c.reason;
}

function recordRows(book: ModBook, cases: ModCase[], viewer: PageViewer) {
  const staff = cases.some(c => counts(c, book.now)) && staffSettled(viewer);
  const active = staff ? activeStrikes(book, cases[0]!.user_id) : 0;
  return cases.map(c => {
    // The bot's rule as its own small part (the board's "Removed and timed out · No scam links"), staff's reason as theirs.
    const words = caseWords(c), rule = !c.by_id && c.kind !== "note" ? ruleName(c) : "";
    const reason = c.by_id || c.kind === "note" ? reasonOf(c) : "", counted = staff && !mine(book, c) && counts(c, book.now);
    const step = stepFor(active - c.strikes + 1);
    return {
      id: c.case_id, case_id: c.case_id, at: c.at, what: words.what, by: words.by, case_line: words.case_line, ...statusTag(c),
      ...(rule ? { rule: fitText(cleanText(rule), 500) } : {}), ...(reason ? { reason: fitText(cleanText(reason), 500) } : {}), counts: counted,
      ...(counted ? { unstrike_line: PAGE.unstrike(step ? stepWords(step) : "") } : {}),
    };
  });
}

/**
 * History's rows. An Unsure flag still open says whether Remove it gives a strike (`gives_strike`, as its Needs a look
 * row does): its case window's Give a strike switch reads it from the row, as a window's Field must.
 */
function historyRows(book: ModBook, cases: ModCase[]) {
  const unsure = (c: ModCase) => c.card === "unsure" && c.status === "open";
  return cases.map(c => ({ ...identity(book, c), ...caseWords(c), ...statusTag(c),
    ...(unsure(c) ? { gives_strike: removeLine(c, nameOf(book, c), activeStrikes(book, c.user_id)).gives_strike } : {}) }));
}

function cases(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const { now } = book;
  const view = choice(args.view, ["open", "appeals", "all", "member"] as const);
  const what = choice(args.what, ["all", "warn", "timeout", "kick", "ban", "remove", "note"] as const, "all");
  const by = choice(args.by, ["all", "bot", "staff"] as const, "all");
  const when = choice(args.when, ["all", "today", "7d", "30d"] as const, "all");
  const q = search(args), member = textArg(args.member);
  if (member.length > 20) refuse(PAGE.reload);
  const { limit, offset } = pageOf(args, view === "all" ? 50 : 25);
  let found: ModCase[];
  if (view === "open") {
    const rank = (c: ModCase) => (c.kind === "urgent" ? 0 : c.kind === "safety" ? 1 : 2);
    found = book.cases.filter(c => isOpen(c, now)).sort((a, b) => rank(a) - rank(b) || a.case_id - b.case_id);
  } else if (view === "appeals") {
    // An appeal whose case was undone since has nothing left to answer: not listed.
    found = book.cases.filter(c => c.appeal && !c.appeal.answer && openOnCard(c)).sort((a, b) => a.appeal!.at - b.appeal!.at || a.case_id - b.case_id);
  } else if (view === "member") {
    const id = memberArg(member);
    found = book.cases.filter(c => c.user_id === id).sort((a, b) => b.case_id - a.case_id);
  } else {
    const kinds: Record<string, string[]> = { warn: ["warn"], timeout: ["timeout", "discord-timeout"], kick: ["kick", "discord-kick"], ban: ["ban", "discord-ban"], remove: ["remove", "urgent"], note: ["note"] };
    const since = when === "all" ? 0 : when === "today" ? todayAt(now) : now - (when === "7d" ? 7 : 30) * DAY;
    found = book.cases.filter(c => (what === "all" || kinds[what]!.includes(c.kind)) && (what !== "remove" || c.by_id === "")
      && (by === "all" || (by === "bot" ? c.by_id === "" : c.by_id !== "")) && c.at >= since && (when === "all" || when === "today" || c.at > since)
      && matches(c, q)).sort((a, b) => b.case_id - a.case_id);
  }
  const total = found.length, shown = found.slice(offset, offset + limit);
  if (!shown.length) return { rows: [], total };
  const rows = view === "open" ? openRows(book, shown, viewer) : view === "appeals" ? appealRows(book, shown, viewer)
    : view === "member" ? recordRows(book, shown, viewer) : historyRows(book, shown);
  return { rows, total };
}

function people(book: ModBook, args: Record<string, unknown>) {
  const show = choice(args.who, ["strikes", "all"] as const, "strikes"), q = search(args);
  const { limit, offset } = pageOf(args, 100);
  const byUser = new Map<string, ModCase[]>();
  for (const c of book.cases) if (c.user_id) byUser.set(c.user_id, [...byUser.get(c.user_id) ?? [], c]);
  const rows = [...byUser].filter(([user, list]) => !q || user === q || list.some(c => c.user_name.toLowerCase().includes(q.toLowerCase())))
    .map(([user, list]) => {
      const strikes = list.filter(c => counts(c, book.now)).reduce((sum, c) => sum + c.strikes, 0);
      const newest = [...list].sort((a, b) => b.case_id - a.case_id);
      return { id: user, user_id: user, username: user, name: newest.find(c => c.user_name)?.user_name || "Member",
        avatar: avatarOf(user, newest.find(c => c.user_avatar)?.user_avatar ?? ""), strikes, next: next(strikes),
        last_at: Math.max(...list.map(c => c.at)), cases: list.length };
    })
    .filter(row => show === "all" || row.strikes > 0)
    .sort((a, b) => b.strikes - a.strikes || b.last_at - a.last_at || (a.user_id < b.user_id ? -1 : 1));
  return { rows: rows.slice(offset, offset + limit), total: rows.length };
}

/** Where someone not in the server is: banned (for a while), or not in it. */
function absentLine(book: ModBook, member: ModMember | undefined, id: string): { line: string; banned: boolean } {
  if (member?.banUntil && member.banUntil > book.now) return { line: PAGE.bannedFor(leftWords(member.banUntil - book.now)), banned: true };
  const c = book.cases.filter(one => one.user_id === id && BAN_KINDS.includes(one.kind)).sort((a, b) => b.case_id - a.case_id)[0];
  const banned = Boolean(c && (c.kind === "ban" || c.kind === "discord-ban") && c.status !== "undone" && c.status !== "accepted" && !c.length);
  return { line: banned ? PAGE.banned : PAGE.notIn, banned };
}

function person(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const id = memberArg(args.member), member = book.members.get(id), found = member && member.joined_at !== null ? member : null;
  const strikes = activeStrikes(book, id), staff = staffSettled(viewer);
  const holds = { timeout: may(book, viewer, "timeout"), kick: may(book, viewer, "kick"), ban: may(book, viewer, "ban") };
  // Who they are to the viewer (role order: null, they may) and whether the bot's role is above theirs: each read once,
  // and only when a button would use it.
  const order = holds.timeout || holds.kick || holds.ban ? targetWords(book, id, "act on") : null;
  const bot = found && order === null && (holds.timeout || holds.kick || holds.ban) ? botMayActOn(book, id) : true;
  const absent = found ? null : absentLine(book, member, id), banned = absent?.banned === true;
  const now_line = absent ? absent.line : found!.timedOutUntil > book.now ? PAGE.timedOutFor(leftWords(found!.timedOutUntil - book.now)) : "";
  // Someone banned has nothing to ban or warn, as Discord's Bans list: lifting it is the ban case's Undo.
  const flags = {
    can_warn: !banned && !found?.bot && holds.timeout && order === null, can_timeout: Boolean(found) && holds.timeout && order === null && bot,
    can_kick: Boolean(found) && holds.kick && order === null && bot, can_ban: !banned && holds.ban && order === null && bot,
  };
  // Warn never promises a step the bot can't take: the strike is kept, and the window says the step won't happen.
  const step = stepFor(strikes + 1), name = bare(found?.name ?? "") || "them";
  const warn_line = flags.can_warn && step && !bot ? PAGE.warnCant(strikes + 1, step.kind, name) : PAGE.warn(strikes + 1, step ? stepWords(step) : "");
  // Why a button is missing, in one line, where the viewer's role or permission or the bot's role hides it.
  const missing: string[] = [];
  if (order) missing.push(order);
  else if (staff) {
    if (!bot) missing.push(PAGE.botBelow(name));
    const lacking = ([
      ["Timeout Members", holds.timeout ? [] : [...(banned ? [] : ["warn"]), ...(found && bot ? ["time out"] : [])]],
      ["Kick Members", holds.kick || !found || !bot ? [] : ["kick"]], ["Ban Members", holds.ban || banned || !bot ? [] : ["ban"]],
    ] as Array<[string, string[]]>).filter(([, verbs]) => verbs.length);
    // A timed-out viewer holds what they lack here again once it ends: told that, not "You need …".
    if (lacking.length) missing.push(timedOutViewer(book, viewer) ? PAGE.timedOut : PAGE.youNeed(joinList(lacking.map(([permission]) => permission)), joinList(lacking.flatMap(([, verbs]) => verbs), "or")));
  }
  return {
    account_at: madeAt(id), ...(found ? { joined_at: found.joined_at! } : {}), strikes, next: next(strikes),
    warn_line, told_line: book.dm ? PAGE.toldOn : PAGE.toldOff(`/${book.prefix} settings`),
    ...(now_line ? { now_line } : {}), ...(missing.length ? { missing_line: missing.join(" ") } : {}),
    ...flags,
    can_allow: id !== book.viewer.id && staff && Boolean(member?.noAppeals),
  };
}

function caseOf(book: ModBook, id: number): ModCase {
  return book.cases.find(c => c.case_id === id) ?? refuse(PAGE.caseGone);
}

function caseDetail(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const c = caseOf(book, caseArg(args.case)), kind = c.card, appeal = c.appeal, now = book.now;
  const name = nameOf(book, c), handled = handledName(book, c), staff = staffSettled(viewer), own = mine(book, c);
  const removal = kind === "removal" || kind === "urgent";
  const can_right = removal && !own && c.status === "open" && staff;
  const undoable = ((removal || kind === "minorsHeld") && c.status === "open") || (kind === "staff" && c.status === "right");
  // Never on one's own case, nor beside Accept while an appeal the page can answer waits: Accept is the undo there, and
  // tells them (one in a ticket keeps Undo).
  const waits = Boolean(appeal && !appeal.answer && !inTicket(appeal) && openOnCard(c));
  // A staff timeout still on is lifted by the bot, whose role must be above theirs (liftable).
  const can_undo = undoable && !own && !waits && staff && !replaced(book, c) && (!asks(book, c) || may(book, viewer, "ban"))
    && (kind !== "staff" || c.kind !== "timeout" || (may(book, viewer, "timeout") && liftable(book, c)));
  const can_answer = waits && staff;
  const has_message = !c.by_id && LOOKED.includes(c.kind);
  const row: Record<string, string | number | boolean> = {
    has_message, can_right, can_undo, can_answer, can_accept: !own && mayAccept(book, viewer, c, can_answer),
    can_stop: Boolean(appeal) && !own && staff && !book.members.get(c.user_id)?.noAppeals,
    // While an appeal waits, that is where it stands ("Appealed 3 hours ago."), unless a ban's was unbanned since (what its
    // appeal asked); a ban a newer case replaced doesn't stand.
    stands_line: appeal && !appeal.answer && openOnCard(c) ? waitsLine(book, c, agoWords(now - appeal.at))
      : c.kind === "ban" && c.status === "right" && banState(book, c)?.replaced ? PAGE.stands.banChanged : stands(c, handled),
  };
  // Why Undo or Accept is missing, in one line: a ban a newer case replaced, a step's ban kept on its own appeal, the
  // viewer's permission (a ban's case, or lifting a timeout), or a timeout the bot's role isn't above.
  const undoHidden = !own && undoable && !waits && !can_undo && staff, acceptHidden = !own && can_answer && !row.can_accept;
  const accepting = acceptHidden ? banState(book, c) : null, closes = liftedSince(c, accepting);
  const replacedBan = (undoHidden ? replaced(book, c) : null) ?? (accepting?.replaced && !closes ? accepting : null);
  // A ban an unban replaced has nothing to lift: never "unban them".
  if (replacedBan) row.missing_line = replacedBan.lifted === "time" ? PAGE.banEnded : replacedBan.lifted === "unban" ? PAGE.unbannedSince : PAGE.banReplaced(unbanCommand(book));
  else if (accepting?.kept) row.missing_line = PAGE.banKept(unbanCommand(book));
  else if ((undoHidden || acceptHidden) && (acceptHidden ? banState(book, c) !== null : asks(book, c)) && !may(book, viewer, "ban")) {
    row.missing_line = timedOutViewer(book, viewer) ? PAGE.timedOut : PAGE.youNeed("Ban Members", closes ? "answer a ban's appeal" : "lift a ban");
  } else if ((undoHidden || acceptHidden) && c.kind === "timeout" && !may(book, viewer, "timeout")) {
    row.missing_line = timedOutViewer(book, viewer) ? PAGE.timedOut : PAGE.youNeed("Timeout Members", "lift a timeout");
  } else if ((undoHidden || acceptHidden) && c.kind === "timeout" && !liftable(book, c)) row.missing_line = PAGE.cantLift(name);
  // A flag still open has the buttons its Needs a look row has, with their lines (openRows), while Needs a look holds it.
  const flag = c.status === "open" && c.at > now - LOOK_MS && ["unsure", "safety", "minorsHeld"].includes(kind ?? "") && staff;
  Object.assign(row, { can_remove: flag && !own && kind === "unsure", can_fine: flag && !own && kind === "unsure", can_onit: flag && !own && kind === "safety", can_joke: flag && !own && kind === "safety",
    can_delete: flag && !own && kind === "minorsHeld" && !c.deleted });
  if (row.can_remove) Object.assign(row, removeLine(c, name, activeStrikes(book, c.user_id)));
  if (row.can_delete) row.delete_line = PAGE.deleteLine(name, true);
  // A Check on them case says what its buttons do, as its row does.
  if (row.can_onit) row.report_line = PAGE.safety;
  // A message that had only files says so in its files line alone.
  if (has_message) Object.assign(row, c.text ? messageWords(c, cleanText(c.text)) : onlyFiles(c, now) ? {} : { gone_line: PAGE.textGone });
  if (c.files) row.files_line = PAGE.files(c.files);
  if (!c.by_id) {
    row.rule = ruleName(c);
    // Why the bot acted is its card's Why field alone; a card that kept none has no Why. An Unsure card kept from before
    // version 20 says "It acts from 90%.": the page says it as cards do now.
    const why = cleanText(plain(c.why).replace(/\bIt acts from (\d+)%\./, (_, line: string) => actsFrom(Number(line))));
    if (why) row.why_line = why;
  }
  // Staff's reason, cleaned as the record's row is.
  const reason = (c.by_id || c.kind === "note") && c.reason ? cleanText(reasonOf(c)) : "";
  if (reason) row.reason = reason;
  if (c.channel_id) {
    row.channel_id = c.channel_id;
    row.channel_name = channelName(book, c.channel_id);
    if (c.message_id && messageUp(c)) row.message_id = c.message_id;
  }
  // As its message is now: gone (deleted at once, by Delete it or by the bot), held for its 10 minutes, or up after them.
  if (kind === "urgent" || kind === "minorsHeld") row.report_line = PAGE.report(kind === "urgent" || !messageUp(c) ? "gone" : c.status === "open" ? "held" : "up", c.user_id);
  if (appeal) {
    // The member's words and staff's note, without control characters, as every row's text.
    row.appeal_what = cleanText(appeal.what);
    if (cleanText(appeal.why)) row.appeal_why = cleanText(appeal.why);
    if (appeal.answer) row.answer_line = PAGE.answered(appeal.answer === "accepted", handled, cleanText(appeal.note ?? ""));
    // In a ticket, as its Appeals row says: answered there.
    else if (inTicket(appeal)) Object.assign(row, { ticket_id: appeal.ticketChannel!, ticket_name: channelName(book, appeal.ticketChannel!, `ticket ${appeal.ticket}`) });
    if (can_answer) Object.assign(row, { accept_line: acceptLine(book, c, name, appeal.gone), keep_line: PAGE.keepLine(name, appeal.gone) });
  }
  if (can_undo) Object.assign(row, { undo_line: undoLine(book, c, name), undo_cases: cardCount(book, c) });
  return row;
}

/** As the server does (src/api/page-routes.ts): someone without the right gets 403, never the bot's words. */
function checkAccess(viewer: PageViewer): void {
  if (!staffSettled(viewer)) throw new ApiError(403, "page_forbidden", "You no longer have access");
}

/** A data handler's answer: never sharing objects with the book. */
export function templateData(book: ModBook, name: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (!isTemplateData(name)) throw new ApiError(404, "not_found", `No data named "${name}"`);
  checkAccess(viewer);
  const answer = name === "moderation_overview" ? overview(book, viewer) : name === "moderation_cases" ? cases(book, args, viewer)
    : name === "moderation_people" ? people(book, args) : name === "moderation_person" ? person(book, args, viewer) : caseDetail(book, args, viewer);
  return structuredClone(answer);
}

// ── Actions (dashboard.ts's methods, doing what the plain functions do to the rows) ──

/** A new case, numbered after the server's last. */
function addCase(book: ModBook, fields: Partial<ModCase> & Pick<ModCase, "user_id" | "kind">): ModCase {
  const c = blankCase({ case_id: Math.max(0, ...book.cases.map(one => one.case_id)) + 1, at: book.now, ...fields });
  book.cases.push(c);
  return c;
}

const named = (book: ModBook, id: string) => {
  const newest = [...book.cases].reverse().find(c => c.user_id === id && c.user_name);
  return { name: newest?.user_name ?? book.members.get(id)?.name ?? "", avatar: newest?.user_avatar ?? book.members.get(id)?.avatar ?? "" };
};
const done = (words: string) => ({ done: words });

function answer(book: ModBook, args: Record<string, unknown>) {
  const c = caseOf(book, caseArg(args.case)), what = choice(args.answer, ["right", "fine", "remove", "onit", "joke", "delete"] as const);
  if (args.strike !== undefined && typeof args.strike !== "boolean") refuse(PAGE.reload);
  const viewer = book.viewer.id;
  if (what === "remove" || what === "delete") {
    const only = what === "delete" || args.strike === false;
    if (c.card !== "unsure" && !(c.card === "minorsHeld" && only)) refuse(PAGE.refusal.wrongCase);
    // Never one's own flag (buttons.ts removeFlagged).
    if (mine(book, c)) refuse(REPLY.ownCase);
    if (c.status !== "open") refuse(PAGE.handled);
    // Claimed as a right call, and its card drawn "Deleted ·" or "Removed ·": the message is no longer up.
    Object.assign(c, { status: "right", handled_by: viewer, deleted: true });
    const rule = RULES[c.rule_id];
    if (only || !rule) return done(DONE.deleted);
    // The rule's own response, as a removal of its own (respond.ts with noCard), in its done words: deleted, the strike,
    // the step's timeout (when it is longer than theirs now), and how they were told. That removal is the presser's right
    // call as it is made, so nothing new waits in Needs a look.
    const strikes = strikesFor(rule), active = activeStrikes(book, c.user_id) + strikes, step = strikes ? stepFor(active) : null;
    const timeoutMs = Math.max(rule.response === "timeout" ? rule.timeoutFor ?? 0 : 0, step?.kind === "timeout" ? step.ms : 0);
    const member = book.members.get(c.user_id), here = member && member.joined_at !== null ? member : null;
    const timesOut = timeoutMs > 0 && (!here || here.timedOutUntil < book.now + timeoutMs);
    // Discord won't time out a member above the bot (DONE.noTimeout), nor one who isn't in the server (REPLY.notIn).
    const timedOut = timesOut && Boolean(here) && !here!.aboveBot;
    addCase(book, { user_id: c.user_id, user_name: c.user_name, user_avatar: c.user_avatar, kind: "remove", rule_id: c.rule_id, strikes, reason: c.reason,
      channel_id: c.channel_id, message_id: c.message_id, text: c.text, files: c.files, score: c.score, status: "right", handled_by: viewer, card: "removal", at: c.at,
      timed_out_until: timedOut ? book.now + timeoutMs : 0 });
    if (timedOut) here!.timedOutUntil = book.now + timeoutMs;
    const said = [
      DONE.deleted, strikes === 2 ? DONE.strikes(active - 1, active) : strikes ? DONE.strike(active) : "",
      timedOut ? step?.kind === "timeout" ? DONE.step(active, `timed out for ${lengthWords(step.ms)}`) : DONE.timedOut(lengthWords(timeoutMs)) : timesOut ? here ? DONE.noTimeout : REPLY.notIn(c.user_name || "That member") : "",
      DONE.told(true, book.dm && rule.id !== "minors" && (strikes > 0 || timeoutMs > 0)),
    ];
    return done(said.filter(Boolean).join(" "));
  }
  const fits = { right: ["removal", "urgent"], fine: ["unsure"], joke: ["safety"], onit: ["safety"] }[what];
  if (!fits.includes(c.card ?? "")) refuse(PAGE.refusal.wrongCase);
  // Saying the bot was right or wrong about one's own message, or closing a Check on them flag about oneself, is no
  // one's own call (buttons.ts answerFlag).
  if (mine(book, c)) refuse(REPLY.ownCase);
  const onCard = book.cases.filter(one => one.case_id === (c.card_case || c.case_id) || one.card_case === (c.card_case || c.case_id));
  if (!onCard.some(one => one.status === "open")) refuse(PAGE.handled);
  for (const one of onCard) if (one.status === "open") Object.assign(one, { status: what === "onit" ? "onit" : what === "right" ? "right" : "dismissed", handled_by: viewer });
  return done(what === "right" ? "Thanks. The bot will keep doing this." : what === "onit" ? "Thanks for checking on them." : "Left as it is.");
}

/** Whether the timeout set for a case is still on and still theirs: not over, and nobody changed it since (cases.ts timeoutStillOn). */
function timeoutStillOn(book: ModBook, c: ModCase): boolean {
  const member = book.members.get(c.user_id);
  return c.timed_out_until > book.now && (!member || Math.abs(member.timedOutUntil - c.timed_out_until) < MINUTE);
}
/** Whether Discord refuses the bot a timeout of this member, set or lifted: their role is above the bot's (act.ts refusalOf "role"). */
const roleRefuses = (book: ModBook, user: string) => Boolean(book.members.get(user)?.aboveBot && book.members.get(user)?.joined_at !== null);
/**
 * Lift a case's own timeout (cases.ts liftOwnTimeout): true when lifted, false when it isn't theirs any more, or what
 * stays and why when Discord refuses (REPLY.timeoutStays: the bot's role is below theirs).
 */
function liftTimeout(book: ModBook, c: ModCase): boolean | string {
  if (!timeoutStillOn(book, c)) return false;
  if (roleRefuses(book, c.user_id)) return REPLY.timeoutStays(REPLY.botBelow);
  const member = book.members.get(c.user_id);
  if (member) member.timedOutUntil = 0;
  return true;
}

function undo(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const c = caseOf(book, caseArg(args.case));
  if (c.status === "undone") refuse(PAGE.alreadyUndone);
  const kind = c.card;
  if (((kind === "removal" || kind === "urgent" || kind === "minorsHeld") && c.status !== "open") || (kind === "staff" && c.status !== "right")) refuse(PAGE.handled);
  // How many cases its window counted on the card (an old tab sends none: all of them); merged since are left.
  const most = args.cases === undefined ? undefined : caseArg(args.cases);
  if (kind === "staff") {
    // A ban's case (a ban, or a strike whose step banned them) takes Ban Members whether or not that ban still stands,
    // and lifting a timeout Timeout Members, asked before anything changes; a ban a newer case replaced is refused, in
    // words that follow what replaced it (undoStaff's replacedWords, in resultWords' words).
    const ban = banState(book, c), unban = c.kind === "ban" && ban?.standing === true;
    if (ban && !may(book, viewer, "ban")) refuse(PAGE.refusal.permission("Ban Members"));
    if (ban?.replaced) refuse(replacedRefusal(ban));
    if (c.kind === "timeout" && !may(book, viewer, "timeout")) refuse(PAGE.refusal.permission("Timeout Members"));
    // Then who it is about: never their own case (staff.ts mayTakeBack; the viewer is above everyone else here).
    if (mine(book, c)) refuse(REPLY.ownCase);
    // A timeout the bot's role isn't above can't be lifted any more than set: the case stands, and it says so (REPLY.cantLift).
    if (c.kind === "timeout" && timeoutStillOn(book, c) && roleRefuses(book, c.user_id)) refuse(REPLY.cantLift(c.user_name || "them"));
    const lift = c.kind === "timeout" && liftTimeout(book, c) === true;
    const timedOut = lift ? "Their timeout is lifted." : c.timed_out_until > book.now ? REPLY.timeoutChanged : REPLY.timeoutOver;
    Object.assign(c, { status: "undone", handled_by: book.viewer.id });
    const member = book.members.get(c.user_id);
    if (unban && member) member.banUntil = 0;
    // A strike whose step banned them: that ban goes with it while it stands (liftStepBan).
    const stepId = c.kind !== "ban" && ban?.standing ? ban.id : 0, stepBan = stepId ? book.cases.find(one => one.case_id === stepId) : undefined;
    if (stepBan) {
      Object.assign(stepBan, { status: "undone", handled_by: book.viewer.id });
      if (member) member.banUntil = 0;
    }
    const lifted = c.kind === "warn" ? liftTimeout(book, c) : false;
    return done(`Undone. ${c.kind === "warn" ? "The strike is gone." : c.kind === "ban" ? "They're unbanned." : timedOut}${lifted === true ? " Their timeout is lifted too." : lifted ? ` ${lifted}` : ""}${stepBan ? " They're unbanned too." : ""}`);
  }
  if (kind !== "removal" && kind !== "urgent" && kind !== "minorsHeld") refuse(PAGE.refusal.cannotUndo);
  // The card's first `most` cases, oldest first (merges only add newer ones; the case pressed always among them), of
  // those still open on it: one put back alone, or whose appeal was answered, stays as it is (undoCase).
  const owner = c.card_case || c.case_id;
  const card = MERGED_UNDO.includes(c.card ?? "") ? book.cases.filter(one => one.case_id === owner || one.card_case === owner).sort((a, b) => a.case_id - b.case_id) : [c];
  const upto = most === undefined ? card.length : Math.max(most, card.indexOf(c) + 1);
  const reach = card.slice(0, upto).filter(openOnCard), left = card.slice(upto).filter(openOnCard).length;
  if (reach.some(one => banState(book, one)) && !may(book, viewer, "ban")) refuse(PAGE.refusal.permission("Ban Members"));
  // The first one a newer case replaced refuses it, in words that follow what replaced it (undoCase's replacedWords).
  const replacedBan = reach.map(one => banState(book, one)).find(ban => ban?.replaced);
  if (replacedBan) refuse(replacedRefusal(replacedBan));
  if (mine(book, c)) refuse(REPLY.ownCase);
  let kept = false;
  for (const one of reach) {
    Object.assign(one, { status: "undone", handled_by: book.viewer.id });
    kept = typeof liftTimeout(book, one) === "string" || kept;
  }
  // Its card's words have a time in them, which the page doesn't take: "Done.", and a timeout that stays (resultWords).
  // Then those merged since its window opened, which stay (PAGE.leftSince).
  const words = kept ? `${PAGE.done} ${PAGE.notDone.lift}` : PAGE.done;
  return done(left ? `${words} ${PAGE.leftSince(left)}` : words);
}

function unstrike(book: ModBook, args: Record<string, unknown>) {
  const id = caseArg(args.case), c = book.cases.find(one => one.case_id === id);
  if (!c || c.strikes <= 0) refuse(PAGE.strikeGone);
  if (!counts(c, book.now)) refuse(PAGE.strikeDone);
  if (mine(book, c)) refuse(REPLY.ownCase);
  c.cleared = true;
  addCase(book, { user_id: c.user_id, user_name: c.user_name, kind: "unstrike", by_id: book.viewer.id, by_name: book.viewer.name, reason: `#${c.case_id}` });
  return done(PAGE.done);
}

function act(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const id = memberArg(args.member), action = choice(args.what, ["warn", "timeout", "kick", "ban", "note"] as const);
  const reason = textArg(args.reason).trim(), note = textArg(args.note).trim();
  if (action === "warn" && !reason) refuse(PAGE.writeReason);
  if (action === "note" && !note) refuse(PAGE.writeNote);
  if (args.length !== undefined) choice(args.length, ["10m", "1h", "1d", "1w", "28d", "forever", "7d", "30d"]);
  if (args.delete !== undefined) choice(args.delete, ["none", "hour", "day", "week"]);
  const person = named(book, id), member = book.members.get(id), here = member && member.joined_at !== null ? member : null;
  if (action === "note") {
    addCase(book, { user_id: id, user_name: person.name, user_avatar: person.avatar, kind: "note", by_id: book.viewer.id, by_name: book.viewer.name, reason: fitText(note, 500) });
    return done(REPLY.noted);
  }
  const permission = action === "ban" ? "Ban Members" : action === "kick" ? "Kick Members" : "Timeout Members";
  if (!may(book, viewer, action === "ban" ? "ban" : action === "kick" ? "kick" : "timeout")) refuse(PAGE.refusal.permission(permission));
  // core.mayActOn's own sentence (staffAct): "You can't warn yourself."
  const target = targetWords(book, id, { warn: "warn", timeout: "time out", kick: "kick", ban: "ban" }[action]);
  if (target) refuse(target);
  if ((action === "kick" || action === "ban") && !botMayActOn(book, id)) refuse(PAGE.refusal.bot);
  const name = person.name || "them";
  // Discord's own no: the bot's role is below theirs, so a timeout, kick or ban of them doesn't go through.
  if (action !== "warn" && member?.aboveBot && here) refuse(REPLY.botRefused(action === "timeout" ? "time out" : action, name, permission));
  if ((action === "timeout" || action === "kick") && !here) refuse(`${name} isn't in this server.`);
  const fields = { user_id: id, user_name: person.name, user_avatar: person.avatar, by_id: book.viewer.id, by_name: book.viewer.name, reason: fitText(reason, 300) };
  if (action === "warn") {
    const c = addCase(book, { ...fields, kind: "warn", strikes: 1, card: "staff" });
    const step = stepFor(activeStrikes(book, id));
    if (step?.kind === "timeout") {
      // Discord won't time out a member above the bot, nor one who isn't in the server: the strike stands, and the
      // answer names the timeout that didn't go after "Done." (REPLY.botRefused's or REPLY.notIn's words, NOT_DONE).
      if (!here || here.aboveBot) return done(`${PAGE.done} ${PAGE.notDone.timeout}`);
      c.timed_out_until = book.now + step.ms;
      here.timedOutUntil = c.timed_out_until;
    }
  } else if (action === "timeout") {
    const ms = { "10m": 10 * MINUTE, "1h": HOUR, "1d": DAY, "1w": 7 * DAY, "28d": 28 * DAY }[choice(args.length, ["10m", "1h", "1d", "1w", "28d"] as const, "1h")];
    addCase(book, { ...fields, kind: "timeout", card: "staff", timed_out_until: book.now + ms });
    here!.timedOutUntil = book.now + ms;
  } else {
    const length = action === "ban" ? { forever: 0, "1d": DAY, "7d": 7 * DAY, "30d": 30 * DAY }[choice(args.length, ["forever", "1d", "7d", "30d"] as const, "forever")] : 0;
    addCase(book, { ...fields, kind: action, card: action === "ban" ? "staff" : "record", length: length ? lengthWords(length) : "" });
    if (member) Object.assign(member, { joined_at: null, timedOutUntil: 0, banUntil: length ? book.now + length : 0 });
  }
  // The answer names them in Discord's way, which the page doesn't take (dashboard.ts resultWords).
  return done(PAGE.done);
}

function appeal(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const c = book.cases.find(one => one.case_id === caseArg(args.case)), what = choice(args.answer, ["accept", "keep", "stop"] as const);
  const note = textArg(args.note);
  if (!c || !c.appeal) refuse(PAGE.appealGone);
  const member = book.members.get(c.user_id);
  if (what === "stop") {
    if (member?.noAppeals) refuse(PAGE.alreadyStopped);
    // Who it is about asks what Allow appeals asks: never one's own (appeals.ts stopAppeals, mayTakeBack).
    if (mine(book, c)) refuse(REPLY.ownCase);
    if (member) member.noAppeals = true;
    return done("Their appeals will be refused from now on.");
  }
  if (c.appeal.answer) refuse(PAGE.handled);
  // A case undone since (its card's Undo, Put one back) leaves the appeal nothing to answer.
  if (!openOnCard(c)) refuse(PAGE.appealUndone);
  if (inTicket(c.appeal)) refuse(PAGE.inTicket);
  const accepted = what === "accept", ban = banState(book, c), closes = liftedSince(c, ban);
  // A ban's case (a ban, or a strike whose step banned them) takes Ban Members whether or not that ban still stands, and
  // lifting a timeout Timeout Members, asked first; a ban a newer case replaced is refused, in words that follow what
  // replaced it, and so is a strike whose step's ban had its own appeal kept: that ban stays (answerAppeal). A ban's own
  // an unban replaced is the exception: Accept closes its appeal, lifting nothing; Keep it is refused (nothing to keep).
  if (accepted && ban && !may(book, viewer, "ban")) refuse(PAGE.refusal.permission("Ban Members"));
  if (accepted && ban?.replaced && !closes) refuse(replacedRefusal(ban));
  if (accepted && ban?.kept) refuse(PAGE.refusal.banKept);
  // Keep it on a ban's own appeal once they were unbanned (anyone's unban, or its time's end) keeps nothing.
  if (!accepted && closes) refuse(PAGE.refusal.nothingToKeep);
  if (accepted && c.kind === "timeout" && !may(book, viewer, "timeout")) refuse(PAGE.refusal.permission("Timeout Members"));
  if (accepted && mine(book, c)) refuse(REPLY.ownCase);
  // A staff timeout the bot's role isn't above can't be lifted: nothing is answered yet, and it says so (REPLY.cantLift).
  if (accepted && c.kind === "timeout" && timeoutStillOn(book, c) && roleRefuses(book, c.user_id)) refuse(REPLY.cantLift(c.user_name || "them"));
  const lift = accepted && c.kind !== "ban" && c.kind !== "kick" ? liftTimeout(book, c) : false;
  if (accepted && c.kind === "ban" && member) member.banUntil = 0;
  // The ban a strike's step made is lifted too, while it stands.
  const stepId = accepted && c.kind !== "ban" && ban?.standing ? ban.id : 0, stepBan = stepId ? book.cases.find(one => one.case_id === stepId) : undefined;
  if (stepBan) {
    Object.assign(stepBan, { status: "accepted", handled_by: book.viewer.id });
    if (member) member.banUntil = 0;
  }
  Object.assign(c, { status: accepted ? "accepted" : "kept", handled_by: book.viewer.id });
  c.appeal = { ...c.appeal, answer: accepted ? "accepted" : "kept", note: fitText(note.trim(), 500) };
  // An appeal Accept only closed says why it lifted nothing; a timeout the undo couldn't lift is said on its own line, in
  // its words (undo's `lost`).
  const closed = accepted && closes ? ban?.lifted === "time" ? REPLY.closesEnded : REPLY.closesUnbanned : "";
  return done(`${[`${accepted ? "Accepted" : "Kept"}.`, closed, c.appeal.gone ? APPEAL.toldCheck : APPEAL.toldDm].filter(Boolean).join(" ")}${typeof lift === "string" && c.kind !== "timeout" ? `\n${lift}` : ""}`);
}

function allowAppeals(book: ModBook, args: Record<string, unknown>) {
  const id = memberArg(args.member), member = book.members.get(id);
  if (!member?.noAppeals) refuse(PAGE.notStopped);
  if (id === book.viewer.id) refuse(REPLY.ownCase);
  member.noAppeals = false;
  addCase(book, { user_id: id, user_name: named(book, id).name, kind: "allowappeals", by_id: book.viewer.id, by_name: book.viewer.name });
  return done("They can appeal again.");
}

function raid(book: ModBook, args: Record<string, unknown>, viewer: PageViewer) {
  const id = raidArg(args.raid), what = choice(args.what, ["end", "not", "ban"] as const);
  // Ban's window counted these (an old tab sends none: all of them).
  const accounts = args.accounts === undefined ? Infinity : caseArg(args.accounts);
  const row = book.raid;
  if (!row || row.state !== "on" || row.raid_id !== id) refuse(PAGE.raidOver);
  if (what !== "ban") {
    // Not a raid lifts the raiders' timeouts, which takes Timeout Members (endRaid).
    if (what === "not" && !may(book, viewer, "timeout")) refuse(PAGE.refusal.permission("Timeout Members"));
    row.state = what === "not" ? "not" : "ended";
    // Only a timeout that is still the raid's own, by timeoutStillOn's rule (to the minute): one staff set since stays,
    // shorter or longer (runJob reads it against the raid's `ends`).
    if (what === "not") {
      for (const user of row.raiders) {
        const member = book.members.get(user), end = row.ends.get(user) ?? 0;
        if (member && end > book.now && Math.abs(member.timedOutUntil - end) < MINUTE) member.timedOutUntil = 0;
      }
    }
    return done(what === "not" ? RAID_TEXT.notRaid("You") : RAID_TEXT.ended("you"));
  }
  if (!may(book, viewer, "ban")) refuse(PAGE.refusal.permission("Ban Members"));
  const left = row.raiders.slice(row.counts.ban);
  if (!left.length) refuse("They're already being banned.");
  // At most the accounts its window counted, the first caught first; those caught since wait for the next press.
  const banning = left.slice(0, accounts);
  row.counts.ban += banning.length;
  // The bans are queued and the raid card counts them as they go; here they have all gone through.
  row.counts.banned += banning.length;
  for (const user of banning) { const member = book.members.get(user); if (member) Object.assign(member, { joined_at: null, timedOutUntil: 0 }); }
  return done(PAGE.raidBanning(banning.length, left.length - banning.length));
}

/** A method: what it did (`{ done }`), or the bot's no in its words (400 refused), which changes nothing. */
export function templateCall(book: ModBook, method: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (!isTemplateMethod(method)) throw new ApiError(404, "not_found", `No method named "${method}"`);
  checkAccess(viewer);
  switch (method) {
    case "moderation_answer": return answer(book, args);
    case "moderation_undo": return undo(book, args, viewer);
    case "moderation_unstrike": return unstrike(book, args);
    case "moderation_act": return act(book, args, viewer);
    case "moderation_appeal": return appeal(book, args, viewer);
    case "moderation_allow_appeals": return allowAppeals(book, args);
    default: return raid(book, args, viewer);
  }
}
