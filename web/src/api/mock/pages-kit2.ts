import type { PageAccess, PageViewer } from "@shared/pages";
import { ApiError } from "../types";

/** Access for the mock's pruning and for direct calls. */
export const KIT2_ACCESS: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> } = {
  data: {
    moderation_overview: "guildAdmin", moderation_cases: "guildAdmin", moderation_people: "guildAdmin",
    moderation_person: "guildAdmin", moderation_case: "guildAdmin",
    people: "guildAdmin", cases: "guildAdmin", flagged: "guildAdmin", overview: "guildAdmin", case: "guildAdmin",
    members: "guildAdmin", notes: "guildAdmin", person: "guildAdmin", member: "guildAdmin", latest: "guildAdmin",
    alerts: "guildAdmin", reports: "guildAdmin", owner: "member", status: "member", tickets: "member",
  },
  methods: {
    moderation_answer: "guildAdmin", moderation_undo: "guildAdmin", moderation_unstrike: "guildAdmin",
    moderation_act: "guildAdmin", moderation_appeal: "guildAdmin", moderation_allow_appeals: "guildAdmin",
    moderation_raid: "guildAdmin", act: "guildAdmin", answer: "guildAdmin", undo: "guildAdmin",
    end_raid: "guildAdmin", raid: "guildAdmin",
  },
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
type Tone = "default" | "muted" | "success" | "warning" | "danger";
type Kind = "remove" | "warn" | "timeout" | "kick" | "ban" | "note";
type Review = "Removed" | "Unsure" | "Urgent" | "Check on them";
interface Member {
  user_id: string;
  name: string;
  username: string;
  avatar: string | null;
  account_at: number;
  joined_at: number | null;
  appealsStopped: boolean;
  aboveBot: boolean;
  banned: boolean;
  banCase: number | null;
  timeoutUntil: number | null;
  timeoutCase: number | null;
}
interface Appeal {
  at: number;
  what: string;
  why: string;
  state: "waiting" | "accepted" | "kept" | "stopped";
  answerLine: string | null;
  ticket_id: string | null;
  ticket_name: string | null;
}
interface Case {
  case_id: number;
  user_id: string;
  at: number;
  kind: Kind;
  what: string;
  by: string;
  actor: "bot" | "staff";
  reason: string | null;
  rule: string | null;
  text: string | null;
  hasMessage: boolean;
  files_line: string | null;
  channel_id: string | null;
  channel_name: string | null;
  message_id: string | null;
  ai_line: string | null;
  times_line: string | null;
  review: Review | null;
  urgent: boolean;
  held: boolean;
  givesStrike: boolean;
  counts: boolean;
  removedAt: number | null;
  undoneAt: number | null;
  stands_line: string;
  appeal: Appeal | null;
}
interface Raid {
  raid_id: string;
  started_line: string;
  done_line: string;
  accounts: number;
  can_ban: boolean;
  members: string[];
}

/** One server's records. Live and preview can each keep their own book. */
export interface Kit2Book {
  now: number;
  members: Member[];
  cases: Case[];
  raid: Raid | null;
  nextCase: number;
  tellByDm: boolean;
  fixtureFlags: number[];
}

const CHANNELS = ["trading", "general", "memes", "ticket-0412", "help", "introductions"];
const RULES = ["No scam links", "No invite links", "No spam", "Protect minors", "No slurs"];
const MESSAGES = [
  "Free skins here, sign in through the link before the offer ends.",
  "Come join my server. I left an invite above.",
  "Anyone trading a blue cape? Anyone trading a blue cape? Anyone trading a blue cape?",
  "Someone keeps asking me for private pictures. Can a moderator help?",
  "You don't belong here. Leave the group.",
];
const NOTE_WORDS = [
  "Asked them to keep trades in #trading. They agreed.",
  "Checked the report with both members. No further action needed.",
  "They fixed the invite link after we explained the rule.",
  "Follow up tomorrow if the unwanted messages continue.",
];
const channelId = (index: number) => String(400000000000000000n + BigInt(index));
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${(BigInt(id) >> 22n) % 6n}.png`;
const stepFor = (strike: number) => strike <= 2 ? "10 minute timeout" : strike === 3 ? "1 hour timeout" : "1 day timeout";
const stepMs = (strike: number) => strike <= 2 ? 10 * MINUTE : strike === 3 ? 60 * MINUTE : DAY;
function invalid(words: string): never { throw new ApiError(400, "invalid_request", words); }
function refuse(words: string): never { throw new ApiError(400, "refused", words); }

function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Fixed choices and a supplied clock make every new book reproducible. */
export function kit2Book(now = Date.now()): Kit2Book {
  const random = randomFrom(0x4b495432);
  const firstNames = ["mika", "tov", "sneaky", "wren", "bex", "gift4u", "oleander", "kato", "noor", "quill", "juno", "dax", "lumen", "ada"];
  const moreNames = ["ash", "bea", "cal", "drew", "eli", "fern", "gray", "hope", "iris", "jay", "kit", "leo", "moss", "nell", "oak", "pip", "reed", "sage", "teo", "uma", "val", "wes", "yara", "zed"];
  const members: Member[] = Array.from({ length: 300 }, (_, index) => {
    const user_id = String(300000000000000000n + BigInt(index) * 4194304n + BigInt(Math.floor(random() * 1_000_000)));
    const name = firstNames[index] ?? `${moreNames[Math.floor(random() * moreNames.length)]}${index % 4 === 0 ? "" : index}`;
    const joined_at = now - (130 + Math.floor(random() * 500)) * DAY;
    return {
      user_id, name, username: index === 0 ? "mikarolls" : index % 19 === 18 ? user_id : name,
      avatar: index % 23 === 22 ? null : avatarOf(user_id),
      account_at: joined_at - (30 + Math.floor(random() * 900)) * DAY, joined_at,
      // tov's appeals are stopped, so their record starts with Allow appeals.
      appealsStopped: index === 1,
      // mika keeps her buttons: the Discord role refusal is shown after the press.
      aboveBot: index === 0, banned: false, banCase: null, timeoutUntil: null, timeoutCase: null,
    };
  });
  const kinds: Kind[] = ["remove", "remove", "warn", "timeout", "kick", "ban", "note"];
  const cases: Case[] = Array.from({ length: 1240 }, (_, index) => {
    const case_id = index + 1;
    const age = 1240 - case_id;
    const at = now - (age < 60 ? (age + 1) * MINUTE : 60 * MINUTE + (age - 59) / 1180 * (120 * DAY - 60 * MINUTE));
    const kind: Kind = index < 900 ? index % 3 === 0 ? "warn" : "remove" : kinds[Math.floor(random() * kinds.length)]!;
    const ruleIndex = Math.floor(random() * RULES.length);
    const channel = Math.floor(random() * CHANNELS.length);
    const actor = kind === "remove" ? "bot" : "staff";
    const by = actor === "bot" ? "by warden" : index % 2 ? "by Rowan" : "by @kai";
    const text = kind === "remove" && index % 7 !== 0 ? MESSAGES[ruleIndex]! : null;
    return {
      case_id, user_id: members[index % members.length]!.user_id, at, kind, actor, by,
      what: kind === "remove" ? "Message removed" : kind === "warn" ? "Warned" : kind === "timeout" ? "Timed out for 1 hour"
        : kind === "kick" ? "Kicked" : kind === "ban" ? "Banned" : `Note from ${by.slice(3)}`,
      reason: kind === "note" ? NOTE_WORDS[index % NOTE_WORDS.length]! : actor === "staff" ? "Repeated unwanted messages after a reminder." : null,
      rule: kind === "remove" ? RULES[ruleIndex]! : null,
      text, hasMessage: kind === "remove", files_line: kind === "remove" && index % 9 === 0 ? "It had a file, skins.png." : null,
      channel_id: kind === "remove" ? channelId(channel) : null, channel_name: kind === "remove" ? CHANNELS[channel]! : null,
      message_id: text ? String(500000000000000000n + BigInt(case_id)) : null,
      ai_line: kind === "remove" && index % 2 === 0 ? `The AI was ${58 + index % 39}% sure` : null,
      times_line: kind === "remove" && index % 4 === 0 ? "3 times in 30 days" : null,
      review: null, urgent: false, held: false, givesStrike: kind === "warn" || kind === "remove", counts: false,
      removedAt: kind === "remove" ? at : null, undoneAt: null, stands_line: "Reviewed by @kai.", appeal: null,
    };
  });
  const book: Kit2Book = { now, members, cases, raid: null, nextCase: 1241, tellByDm: true, fixtureFlags: [] };
  const seedCase = (id: number, member: number, kind: Kind): Case => {
    const record = cases[id - 1]!;
    const message = kind === "remove";
    Object.assign(record, {
      user_id: members[member]!.user_id, kind, actor: message ? "bot" : "staff", by: message ? "by warden" : "by Rowan",
      what: message ? "Message removed" : kind === "timeout" ? "Timed out for 1 hour" : "Banned",
      reason: message ? null : "Repeated unwanted messages after a reminder.",
      hasMessage: message, text: message ? MESSAGES[0] : null, rule: message ? RULES[0] : null,
      channel_id: message ? channelId(0) : null, channel_name: message ? CHANNELS[0] : null,
      message_id: message ? String(500000000000000000n + BigInt(id)) : null,
      files_line: null, ai_line: message ? "The AI was 58% sure" : null, times_line: message ? "3 times in 30 days" : null,
      givesStrike: message, removedAt: message ? record.at : null,
    });
    return record;
  };
  seedCase(1240, 5, "remove");
  seedCase(1239, 0, "timeout");
  members[0]!.timeoutUntil = now + 58 * MINUTE;
  members[0]!.timeoutCase = 1239;
  const reviews: Review[] = ["Urgent", "Check on them", "Removed", "Unsure", "Removed", "Unsure", "Urgent", "Check on them", "Removed", "Unsure", "Removed", "Unsure"];
  const reviewMembers = [2, 3, 0, 8, 4, 7, 1, 6, 9, 10, 12, 13];
  reviews.forEach((review, index) => {
    const record = seedCase(1238 - index, reviewMembers[index]!, "remove");
    record.review = review;
    record.urgent = review === "Urgent";
    record.rule = review === "Urgent" ? "Protect minors" : review === "Check on them" ? "Check on them" : RULES[index % RULES.length]!;
    record.text = review === "Check on them" ? "I've had a rough week and could use someone to talk to."
      : review === "Urgent" ? MESSAGES[3]! : MESSAGES[index % MESSAGES.length]!;
    record.held = index === 6;
    record.givesStrike = review !== "Check on them" && !record.held && index !== 5;
    record.removedAt = review === "Removed" || (review === "Urgent" && !record.held) ? record.at : null;
    record.what = review === "Check on them" ? "Flagged for a check-in" : review === "Unsure" ? "Flagged for review" : record.held ? "Message held for review" : "Message removed";
    record.stands_line = "Nobody has looked yet.";
    if (index === 4) { record.text = null; record.message_id = null; }
    if (index === 2) record.files_line = "It had a file, skins.png.";
    if (review === "Removed" || review === "Unsure") book.fixtureFlags.push(record.case_id);
  });
  book.fixtureFlags = book.fixtureFlags.slice(0, 6);
  [1226, 1225, 1224].forEach((id, index) => {
    const record = seedCase(id, [11, 1, 7][index]!, index === 0 ? "ban" : index === 1 ? "remove" : "timeout");
    record.appeal = {
      at: now - (20 - index * 5) * MINUTE,
      what: ["I was banned after sharing the trade link.", "My message was removed, but I was warning people about the scam.", "I was timed out while trying to explain what happened."][index]!,
      why: "Please read the messages just before mine. I can explain in more detail if that helps.",
      state: "waiting", answerLine: null, ticket_id: index === 2 ? channelId(3) : null, ticket_name: index === 2 ? "ticket-0412" : null,
    };
    if (index === 0) { members[11]!.banned = true; members[11]!.banCase = id; members[11]!.joined_at = null; }
    if (index === 2) { members[7]!.timeoutUntil = record.at + 60 * MINUTE; members[7]!.timeoutCase = id; }
  });
  for (const record of cases) {
    if (record.case_id >= 1224 || !["remove", "warn", "timeout", "ban"].includes(record.kind)) continue;
    if (record.case_id % 29 === 0) {
      record.undoneAt = record.at + MINUTE;
      record.stands_line = "Undone by @kai after review.";
    } else if (record.case_id % 53 === 0) {
      const accepted = record.case_id % 2 === 0;
      record.appeal = {
        at: record.at + MINUTE, what: "I think this missed the context of our conversation.", why: "Please check the earlier messages.",
        state: accepted ? "accepted" : "kept", answerLine: `${accepted ? "Accepted" : "Kept"} by @kai after review.`,
        ticket_id: null, ticket_name: null,
      };
      if (accepted) record.undoneAt = record.at + 2 * MINUTE;
      record.stands_line = record.appeal.answerLine!;
    }
  }
  members.forEach((member, index) => {
    let strikes = index < 14 ? [3, 2, 1, 0, 2, 1, 0, 2, 1, 0, 1, 2, 0, 1][index]! : Math.floor(random() * 4);
    if (index >= 263) strikes = 0;
    for (let i = cases.length - 1; i >= 0 && strikes > 0; i--) {
      const record = cases[i]!;
      if (record.user_id !== member.user_id || !record.givesStrike || record.undoneAt !== null
        || record.review === "Unsure" || record.review === "Check on them" || record.held) continue;
      record.counts = true;
      strikes--;
    }
  });
  const raiders = members.slice(-37);
  // These accounts have records from earlier visits and have just joined again.
  raiders.forEach((member, index) => {
    member.joined_at = now - 4 * MINUTE + index / 36 * 2 * MINUTE;
  });
  book.raid = {
    raid_id: "raid-1", started_line: "Started 4 minutes ago. 37 accounts joined in 2 minutes.",
    done_line: "12 messages deleted · 9 accounts timed out for 1 day · 4 new accounts held until it ends",
    accounts: 37, can_ban: true, members: raiders.map(member => member.user_id),
  };
  return book;
}

export const isKit2Data = (name: string): boolean => Object.hasOwn(KIT2_ACCESS.data, name);
export const isKit2Method = (name: string): boolean => Object.hasOwn(KIT2_ACCESS.methods, name);

/** As the server does (src/api/page-routes.ts): someone without the right gets 403, never the bot's words. */
function checkAccess(access: PageAccess, viewer: PageViewer): void {
  const may = viewer === "owner" || (viewer === "guildAdmin" ? access !== "owner" : access === "member");
  if (!may) throw new ApiError(403, "page_forbidden", "You no longer have access");
}

function pick<T extends string>(args: Record<string, unknown>, key: string, choices: readonly T[], fallback?: T): T {
  const value = args[key];
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) return invalid(`${key} must be one of: ${choices.join(", ")}.`);
  return value as T;
}

function textArg(args: Record<string, unknown>, key: string, max = 500): string {
  const value = args[key];
  if (value === undefined) return "";
  if (typeof value !== "string") return invalid(`${key} must be text.`);
  return value.slice(0, max).trim();
}

function boolArg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") return invalid(`${key} must be true or false.`);
  return value;
}

function idArg(args: Record<string, unknown>, key: string, numeric = false): string {
  const value = args[key];
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  if (numeric && typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return invalid(`${key} must be an ID made of digits.`);
}

function pageOf(args: Record<string, unknown>): { page: number; limit: number; offset: number } {
  const page = typeof args.page === "number" && Number.isInteger(args.page) && args.page >= 1 ? args.page : 1;
  const limit = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 200 ? args.limit : 10;
  return { page, limit, offset: (page - 1) * limit };
}

function paged<T>(rows: T[], args: Record<string, unknown>): { rows: T[]; total: number } {
  const { offset, limit } = pageOf(args);
  return { rows: rows.slice(offset, offset + limit), total: rows.length };
}

function memberOf(book: Kit2Book, id: string): Member {
  return book.members.find(member => member.user_id === id) ?? refuse("That member isn't in this server's records.");
}

function caseOf(book: Kit2Book, args: Record<string, unknown>): Case {
  const id = idArg(args, "case", true);
  return book.cases.find(record => String(record.case_id) === id) ?? refuse("That case isn't in this server's records.");
}

const strikesOf = (book: Kit2Book, id: string): number => book.cases.filter(record => record.user_id === id && record.counts).length;
const identity = (member: Member) => ({ user_id: member.user_id, name: member.name, username: member.username, avatar: member.avatar });
const matchesPerson = (member: Member, q: string): boolean => [member.name, member.username, member.user_id].some(value => value.toLowerCase().includes(q));
const todayAt = (book: Kit2Book): number => Math.floor(book.now / DAY) * DAY;

function personData(book: Kit2Book, member: Member) {
  const strikes = strikesOf(book, member.user_id);
  const remaining = member.timeoutUntil === null ? 0 : Math.ceil((member.timeoutUntil - book.now) / MINUTE);
  const hours = Math.ceil(remaining / 60);
  const days = Math.ceil(remaining / 1440);
  const duration = remaining < 60 ? `${remaining} more ${remaining === 1 ? "minute" : "minutes"}`
    : remaining < 1440 ? `${hours} more ${hours === 1 ? "hour" : "hours"}` : `${days} more ${days === 1 ? "day" : "days"}`;
  return {
    account_at: member.account_at, joined_at: member.joined_at, strikes, next: stepFor(strikes + 1),
    warn_line: `That will be strike ${strikes + 1}. It sets off a ${stepFor(strikes + 1)}.`,
    told_line: book.tellByDm ? "The bot tells them by DM, with your reason. Your name isn't in it."
      : "The bot doesn't tell them. Tell them by DM is off in /settings.",
    now_line: member.banned ? "Banned." : member.joined_at === null ? "Not in the server." : remaining > 0 ? `Timed out for ${duration}.` : null,
    can_warn: !member.banned && member.joined_at !== null, can_timeout: !member.banned && member.joined_at !== null,
    can_kick: !member.banned && member.joined_at !== null, can_ban: !member.banned, can_allow: member.appealsStopped,
  };
}

function historyTag(record: Case): { tag: string | null; tone: Tone } {
  if (record.undoneAt !== null && record.stands_line.startsWith("Undone")) return { tag: "Undone", tone: "default" };
  if (record.appeal?.state === "accepted") return { tag: "Accepted", tone: "success" };
  if (record.undoneAt !== null) return { tag: "Undone", tone: "default" };
  if (record.appeal?.state === "waiting") return { tag: "Appealed", tone: "warning" };
  if (record.appeal?.state === "kept") return { tag: "Kept", tone: "default" };
  return { tag: null, tone: "default" };
}

function historyRow(book: Kit2Book, record: Case) {
  return {
    ...identity(memberOf(book, record.user_id)), case_id: record.case_id, at: record.at,
    headline: record.kind === "remove" && record.removedAt !== null ? `Removed ${record.by}` : record.kind === "note" ? record.what : `${record.what} ${record.by}`,
    case_line: `Case ${record.case_id}`, what: record.what, by: record.by, ...historyTag(record),
  };
}

function canUndo(record: Case): boolean {
  return record.undoneAt === null && (record.kind === "warn" || record.kind === "timeout" || record.kind === "ban"
    || (record.kind === "remove" && (record.removedAt !== null || record.held)));
}

function undoLine(book: Kit2Book, record: Case): string {
  const member = memberOf(book, record.user_id);
  const parts: string[] = [];
  if (record.kind === "remove") parts.push("The message goes back up.");
  if (record.counts) parts.push("The strike comes off.");
  if (member.timeoutCase === record.case_id && member.timeoutUntil !== null) parts.push("The timeout ends.");
  if (record.kind === "ban" || member.banCase === record.case_id) parts.push("The ban is lifted. They need an invite to join again. You can paste one in the note.");
  if (record.kind === "kick") parts.push("They need an invite to join again. You can paste one in the note.");
  parts.push(`${member.name} ${book.tellByDm ? "gets a DM that says sorry." : "sees the decision when they press Check my appeal."}`);
  return parts.join(" ");
}

function caseData(book: Kit2Book, record: Case) {
  const member = memberOf(book, record.user_id);
  const can_answer = record.appeal?.state === "waiting" && record.appeal.ticket_id === null;
  return {
    has_message: record.hasMessage, text: record.text,
    gone_line: record.hasMessage && !record.text ? "The text is no longer kept." : null,
    files_line: record.files_line, rule: record.rule, channel_id: record.channel_id, channel_name: record.channel_name,
    message_id: record.message_id, stands_line: record.stands_line,
    why_line: record.ai_line ? `The message may break ${record.rule}. ${record.ai_line}.` : null,
    reason: record.reason,
    report_line: record.urgent ? "If someone is at risk, report the message to Discord too." : null,
    appeal_what: record.appeal?.what ?? null, appeal_why: record.appeal?.why ?? null, answer_line: record.appeal?.answerLine ?? null,
    can_right: record.review === "Removed" || record.review === "Urgent", can_undo: canUndo(record),
    undo_line: canUndo(record) ? undoLine(book, record) : null, can_answer,
    accept_line: can_answer ? undoLine(book, record) : null,
    keep_line: can_answer ? `${member.name} ${book.tellByDm ? "is told by DM." : "sees it when they press Check my appeal."}` : null,
    can_stop: record.appeal !== null && !member.appealsStopped && record.appeal.ticket_id === null,
  };
}

function openRow(book: Kit2Book, record: Case) {
  const member = memberOf(book, record.user_id);
  const strikes = strikesOf(book, member.user_id);
  const unsure = record.review === "Unsure";
  const tone: Tone = record.review === "Urgent" ? "danger" : record.review === "Removed" ? "default" : "warning";
  return {
    ...identity(member), case_id: record.case_id, at: record.at, tag: record.review, tone,
    text: record.text?.slice(0, 500) ?? null, gone_line: record.hasMessage && !record.text ? "The text is no longer kept." : null,
    rule: record.rule, channel_id: record.channel_id, channel_name: record.channel_name, message_id: record.message_id,
    ai_line: record.ai_line, times_line: record.times_line,
    note_line: record.review === "Check on them" ? "The message is still up. They weren't told or punished." : null,
    can_right: record.review === "Removed" || record.review === "Urgent", can_undo: canUndo(record),
    can_remove: unsure, can_fine: unsure, can_onit: record.review === "Check on them", can_joke: record.review === "Check on them",
    can_delete: record.held, undo_line: canUndo(record) ? undoLine(book, record) : null,
    remove_line: unsure ? record.givesStrike ? `With a strike, ${member.name} is at ${strikes + 1} strikes and gets a ${stepFor(strikes + 1)}.`
      : "The message is deleted. No strike is added." : null,
    gives_strike: unsure && record.givesStrike,
  };
}

function memberRow(book: Kit2Book, record: Case) {
  return {
    ...historyRow(book, record), reason: record.reason ?? record.rule, counts: record.counts,
    unstrike_line: record.counts ? `Their next strike becomes a ${stepFor(strikesOf(book, record.user_id))}.` : null,
  };
}

function casesData(book: Kit2Book, args: Record<string, unknown>) {
  const view = pick(args, "view", ["open", "appeals", "all", "member"]);
  const q = textArg(args, "q").toLowerCase();
  const what = pick(args, "what", ["all", "warn", "timeout", "kick", "ban", "remove", "note"], "all");
  const by = pick(args, "by", ["all", "bot", "staff"], "all");
  const when = pick(args, "when", ["all", "today", "7d", "30d"], "all");
  const member = view === "member" || args.member !== undefined ? memberOf(book, idArg(args, "member")) : null;
  if (view === "open") {
    const rank = (record: Case) => record.review === "Urgent" ? 0 : record.review === "Check on them" ? 1 : 2;
    const records = book.cases.filter(record => record.review !== null).sort((a, b) => rank(a) - rank(b) || a.at - b.at || a.case_id - b.case_id);
    const page = paged(records, args);
    return { rows: page.rows.map(record => openRow(book, record)), total: page.total };
  }
  if (view === "appeals") {
    const records = book.cases.filter(record => record.appeal?.state === "waiting").sort((a, b) => a.appeal!.at - b.appeal!.at);
    const page = paged(records, args);
    return { rows: page.rows.map(record => {
      const detail = caseData(book, record);
      return {
        ...historyRow(book, record), appeal_at: record.appeal!.at, appeal: record.appeal!.what.slice(0, 500), rule: record.rule,
        can_answer: detail.can_answer, accept_line: detail.accept_line, keep_line: detail.keep_line,
        ticket_id: record.appeal!.ticket_id, ticket_name: record.appeal!.ticket_name,
      };
    }), total: page.total };
  }
  const since = when === "today" ? todayAt(book) : when === "7d" ? book.now - 7 * DAY : when === "30d" ? book.now - 30 * DAY : -Infinity;
  const caseNumber = /^(?:case\s+)?(\d+)$/.exec(q)?.[1];
  const records = book.cases.filter(record => view === "member" ? record.user_id === member!.user_id
    : (what === "all" || record.kind === what) && (by === "all" || record.actor === by) && record.at >= since
      && (!q || matchesPerson(memberOf(book, record.user_id), q) || (caseNumber !== undefined && String(record.case_id) === caseNumber)))
    .sort((a, b) => b.at - a.at || b.case_id - a.case_id);
  const page = paged(records, args);
  return { rows: page.rows.map(record => view === "member" ? memberRow(book, record) : historyRow(book, record)), total: page.total };
}

function peopleRows(book: Kit2Book) {
  return book.members.map(member => {
    const records = book.cases.filter(record => record.user_id === member.user_id);
    const strikes = records.filter(record => record.counts).length;
    return { ...identity(member), strikes, next: stepFor(strikes + 1), last_at: records.length ? Math.max(...records.map(record => record.at)) : null, cases: records.length };
  });
}

function overviewData(book: Kit2Book) {
  const today = todayAt(book);
  return {
    open: book.cases.filter(record => record.review !== null).length,
    removed: book.cases.filter(record => record.removedAt !== null && record.removedAt >= today).length,
    undone: book.cases.filter(record => record.undoneAt !== null && record.undoneAt >= today).length,
    people: new Set(book.cases.filter(record => record.counts).map(record => record.user_id)).size,
    raid: book.raid ? { raid_id: book.raid.raid_id, started_line: book.raid.started_line, done_line: book.raid.done_line, accounts: book.raid.accounts, can_ban: book.raid.can_ban } : null,
  };
}

function dataOf(book: Kit2Book, name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case "moderation_overview": return overviewData(book);
    case "moderation_cases": return casesData(book, args);
    case "moderation_people": {
      const who = pick(args, "who", ["strikes", "all"], "strikes");
      const q = textArg(args, "q").toLowerCase();
      const rows = peopleRows(book).filter(row => (who === "all" ? row.cases > 0 : row.strikes > 0)
        && [row.name, row.username, row.user_id].some(value => value.toLowerCase().includes(q)))
        .sort((a, b) => b.strikes - a.strikes || (b.last_at ?? -Infinity) - (a.last_at ?? -Infinity) || a.user_id.localeCompare(b.user_id));
      return paged(rows, args);
    }
    case "moderation_person": return personData(book, memberOf(book, idArg(args, "member")));
    case "moderation_case":
    case "case": return caseData(book, caseOf(book, args));
    case "people": {
      const rows = peopleRows(book).slice(0, 6);
      return args.page !== undefined || args.limit !== undefined ? paged(rows, args) : rows;
    }
    case "members": return book.members.slice(0, 6).map(member => ({ ...identity(member), timeout_line: personData(book, member).now_line ?? "They can send messages and join voice." }));
    case "person": return { ...identity(memberOf(book, idArg(args, "user"))), ...personData(book, memberOf(book, idArg(args, "user"))) };
    case "cases": {
      if (args.member !== undefined) return casesData(book, { ...args, view: "member" });
      return [...book.cases].sort((a, b) => b.case_id - a.case_id).slice(0, 6).map(record => ({
        ...historyRow(book, record), status: historyTag(record).tag ?? record.what,
        channel_id: record.channel_id, channel_name: record.channel_name, message_id: record.message_id,
      }));
    }
    case "flagged": return book.cases.filter(record => book.fixtureFlags.includes(record.case_id) && record.review !== null)
      .sort((a, b) => b.case_id - a.case_id).map(record => ({
        ...openRow(book, record), gives_strike: record.givesStrike,
        remove_line: record.givesStrike ? `With a strike, ${memberOf(book, record.user_id).name} gets a ${stepFor(strikesOf(book, record.user_id) + 1)}.` : "The message is deleted. No strike is added.",
      }));
    case "overview": {
      const overview = overviewData(book);
      return { ...overview, queue: overview.open, raid: overview.raid ? { ...overview.raid, can_end: true } : null };
    }
    case "alerts":
    case "reports": return book.cases.filter(record => record.hasMessage).slice(-5).reverse().map(record => ({
      ...historyRow(book, record), rule: record.rule, channel_id: record.channel_id, channel_name: record.channel_name,
      message_id: record.message_id, user_name: memberOf(book, record.user_id).name,
      summary: `${memberOf(book, record.user_id).name}'s message was flagged in #${record.channel_name}.`,
    }));
    case "latest": return [...book.cases].sort((a, b) => b.case_id - a.case_id).slice(0, 5).map(record => historyRow(book, record));
    case "owner": return { name: "Rowan", user_id: "399999999999999999", avatar: avatarOf("399999999999999999") };
    case "member": {
      const member = book.members[0]!;
      const detail = personData(book, member);
      return { ...identity(member), ...detail, status: detail.now_line ?? "In the server", tone: detail.now_line ? "warning" : "success",
        channel_id: channelId(0), channel_name: "trading", inviter_name: "Rowan", inviter_avatar: avatarOf("399999999999999999"), note: null };
    }
    case "status": return { words: "3 waiting", tone: "warning" };
    case "tickets": return [
      { title: "Can't see the rules channel", status: "Waiting", tone: "warning" },
      { title: "Timeout appeal", status: "With staff", tone: "default" },
      { title: "Trade report", status: "Urgent", tone: "danger" },
      { title: "Role restored", status: "Closed", tone: "success" },
    ];
    case "notes": {
      const q = textArg(args, "q").toLowerCase();
      const kind = pick(args, "kind", ["all", "mine"], "all");
      return book.cases.filter(record => record.kind === "note" && (kind === "all" || record.by === "by Rowan")
        && (record.reason ?? "").toLowerCase().includes(q)).sort((a, b) => b.case_id - a.case_id).slice(0, 6)
        .map(record => ({ case_id: record.case_id, text: record.reason, by: record.by, at: record.at }));
    }
    default: throw new ApiError(404, "not_found", `No data named "${name}"`);
  }
}

/** Responses never share mutable objects with the book. */
export function kit2Data(book: Kit2Book, name: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (!isKit2Data(name)) throw new ApiError(404, "not_found", `No data named "${name}"`);
  checkAccess(KIT2_ACCESS.data[name]!, viewer);
  return structuredClone(dataOf(book, name, args));
}

function addCase(book: Kit2Book, member: Member, kind: Kind, what: string, reason: string | null): Case {
  const record: Case = {
    case_id: book.nextCase++, user_id: member.user_id, at: book.now, kind, what, by: "by Rowan", actor: "staff", reason,
    rule: null, text: null, hasMessage: false, files_line: null, channel_id: null, channel_name: null, message_id: null,
    ai_line: null, times_line: null, review: null, urgent: false, held: false, givesStrike: kind === "warn", counts: kind === "warn",
    removedAt: null, undoneAt: null, stands_line: "Recorded by Rowan just now.", appeal: null,
  };
  book.cases.push(record);
  return record;
}

function applyStrike(book: Kit2Book, record: Case): void {
  record.counts = true;
  const member = memberOf(book, record.user_id);
  const until = book.now + stepMs(strikesOf(book, member.user_id));
  if (!member.banned && member.joined_at !== null && until > (member.timeoutUntil ?? 0)) {
    member.timeoutUntil = until;
    member.timeoutCase = record.case_id;
  }
}

function undoCase(book: Kit2Book, record: Case): void {
  record.counts = false;
  record.review = null;
  record.held = false;
  record.undoneAt = book.now;
  record.stands_line = "Undone by Rowan just now.";
  const member = memberOf(book, record.user_id);
  if (member.timeoutCase === record.case_id) { member.timeoutUntil = null; member.timeoutCase = null; }
  if (member.banCase === record.case_id) { member.banned = false; member.banCase = null; }
}

function answerCase(book: Kit2Book, args: Record<string, unknown>, fixture = false): void {
  const record = caseOf(book, args);
  const answer = pick(args, "answer", ["right", "fine", "remove", "onit", "joke", "delete"]);
  const strike = boolArg(args, "strike", record.givesStrike);
  const note = textArg(args, "note");
  if (record.review === null) return refuse("This case is already answered.");
  const removed = record.review === "Removed" || record.review === "Urgent";
  const fits = answer === "right" ? removed : answer === "remove" ? record.review === "Unsure" || (fixture && removed)
    : answer === "fine" ? record.review === "Unsure" : answer === "delete" ? record.held
      : record.review === "Check on them";
  if (!fits) return refuse("That answer doesn't fit this case.");
  if (answer === "remove" || answer === "delete") {
    record.removedAt ??= book.now;
    record.what = "Message removed";
    if (answer === "remove" && strike && record.givesStrike && !record.counts) applyStrike(book, record);
    record.held = false;
  }
  if (answer === "fine") record.what = "Message left up";
  if (answer === "onit") record.what = "Rowan is checking on them";
  if (answer === "joke") record.what = "Checked; it was a joke";
  record.stands_line = answer === "right" ? "Confirmed by Rowan just now." : answer === "fine" ? "Marked fine by Rowan just now."
    : answer === "onit" ? "Rowan is checking on them." : answer === "joke" ? "Marked as a joke by Rowan just now." : "Removed by Rowan just now.";
  if (note) record.reason = note;
  record.review = null;
}

function actOnMember(book: Kit2Book, args: Record<string, unknown>): void {
  // The button-window fixture predates the moderation page's `member` argument.
  const member = memberOf(book, idArg(args, args.member === undefined ? "user" : "member"));
  if (args.member !== undefined && args.user !== undefined && idArg(args, "user") !== member.user_id) return invalid("user and member must name the same person.");
  const what = pick(args, "what", ["warn", "timeout", "kick", "ban", "note"]);
  const reason = textArg(args, "reason");
  const note = textArg(args, "note");
  boolArg(args, "tell", book.tellByDm);
  const timeout = what === "timeout" ? pick(args, "length", ["10m", "1h", "1d", "1w", "28d"], "1h") : null;
  const ban = what === "ban" ? pick(args, "length", ["forever", "1d", "7d", "30d"], "forever") : null;
  if (what === "ban") pick(args, "delete", ["none", "hour", "day", "week"], "day");
  if (what === "warn" && !reason) return refuse("Write a reason for the warning.");
  if (what === "note" && !note) return refuse("Write the note.");
  if ((what === "ban" || what === "kick") && member.aboveBot) {
    refuse(`Discord won't let the bot ${what} ${member.name}. Its role must be above theirs (Server Settings > Roles), and it needs ${what === "ban" ? "Ban" : "Kick"} Members.`);
  }
  if (what === "ban" && member.banned) return refuse("They are already banned.");
  if (["warn", "timeout", "kick"].includes(what) && (member.banned || member.joined_at === null)) return refuse("They aren't in the server.");
  const durations = { "10m": 10 * MINUTE, "1h": 60 * MINUTE, "1d": DAY, "1w": 7 * DAY, "28d": 28 * DAY };
  const words = { "10m": "10 minutes", "1h": "1 hour", "1d": "1 day", "1w": "1 week", "28d": "28 days" };
  const record = addCase(book, member, what, what === "warn" ? "Warned" : what === "note" ? "Note from Rowan"
    : what === "kick" ? "Kicked" : timeout ? `Timed out for ${words[timeout]}` : ban === "forever" ? "Banned" : `Banned for ${ban === "1d" ? "1 day" : ban === "7d" ? "7 days" : "30 days"}`,
  what === "note" ? note : reason || null);
  if (what === "warn") applyStrike(book, record);
  if (timeout) { member.timeoutUntil = book.now + durations[timeout]; member.timeoutCase = record.case_id; }
  if (what === "kick" || what === "ban") { member.joined_at = null; member.timeoutUntil = null; member.timeoutCase = null; }
  if (what === "ban") { member.banned = true; member.banCase = record.case_id; }
}

function appealCase(book: Kit2Book, args: Record<string, unknown>): void {
  const record = caseOf(book, args);
  const answer = pick(args, "answer", ["accept", "keep", "stop"]);
  const note = textArg(args, "note");
  const appeal = record.appeal;
  if (!appeal) return refuse("This case has no appeal.");
  if (appeal.ticket_id) return refuse("Answer this appeal in its ticket.");
  const member = memberOf(book, record.user_id);
  if (answer === "stop") {
    if (member.appealsStopped) return refuse("Appeals from them are already stopped.");
    member.appealsStopped = true;
    for (const other of book.cases) {
      if (other.user_id === member.user_id && other.appeal?.state === "waiting") {
        other.appeal.state = "stopped";
        other.appeal.answerLine = "Appeals stopped by Rowan just now.";
      }
    }
    addCase(book, member, "note", "Note from Rowan", "Stopped appeals from this member.");
    return;
  }
  if (appeal.state !== "waiting") return refuse("This appeal is already answered.");
  if (answer === "accept") undoCase(book, record);
  appeal.state = answer === "accept" ? "accepted" : "kept";
  appeal.answerLine = `${answer === "accept" ? "Accepted" : "Kept"} by Rowan just now.${note ? ` Note: ${note}` : ""}`;
  record.stands_line = appeal.answerLine;
  record.review = null;
}

function raidAction(book: Kit2Book, args: Record<string, unknown>): void {
  const what = pick(args, "what", ["end", "not", "ban"]);
  if (typeof args.raid !== "string" || !args.raid) return invalid("raid must be the raid ID.");
  const raid = book.raid;
  if (!raid || raid.raid_id !== args.raid) return refuse("That raid is over.");
  if (what !== "ban") { book.raid = null; return; }
  if (!raid.can_ban) return refuse("Those accounts are already banned.");
  for (const id of raid.members) {
    const member = memberOf(book, id);
    if (member.banned) continue;
    const record = addCase(book, member, "ban", "Banned", "Spam during the raid. Messages from the last day deleted.");
    member.banned = true;
    member.banCase = record.case_id;
    member.joined_at = null;
    member.timeoutUntil = null;
    member.timeoutCase = null;
  }
  raid.can_ban = false;
  raid.done_line += ` · Banned ${raid.accounts} of ${raid.accounts}`;
}

/** Calls check the current state again; an old window cannot answer twice. */
export function kit2Call(book: Kit2Book, method: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (!isKit2Method(method)) throw new ApiError(404, "not_found", `No method named "${method}"`);
  checkAccess(KIT2_ACCESS.methods[method]!, viewer);
  switch (method) {
    case "moderation_answer": answerCase(book, args); break;
    case "answer": answerCase(book, args, true); break;
    case "moderation_act":
    case "act": actOnMember(book, args); break;
    case "moderation_undo":
    case "undo": {
      const record = caseOf(book, args);
      if (record.undoneAt !== null) return refuse("This case is already undone.");
      if (!canUndo(record)) return refuse("This case can't be undone.");
      undoCase(book, record);
      if (record.appeal?.state === "waiting") {
        record.appeal.state = "accepted";
        record.appeal.answerLine = "Accepted when Rowan undid the case just now.";
      }
      break;
    }
    case "moderation_unstrike": {
      const record = caseOf(book, args);
      if (!record.counts) return refuse("This strike no longer counts.");
      record.counts = false;
      addCase(book, memberOf(book, record.user_id), "note", "Note from Rowan", `Removed the strike from Case ${record.case_id}.`);
      break;
    }
    case "moderation_appeal": appealCase(book, args); break;
    case "moderation_allow_appeals": {
      const member = memberOf(book, idArg(args, "member"));
      if (!member.appealsStopped) return refuse("Appeals from them are already allowed.");
      member.appealsStopped = false;
      addCase(book, member, "note", "Note from Rowan", "Allowed appeals from this member again.");
      break;
    }
    case "moderation_raid":
    case "raid": raidAction(book, args); break;
    case "end_raid": raidAction(book, { raid: book.raid?.raid_id ?? "raid-1", what: "end" }); break;
  }
  return { ok: true };
}
