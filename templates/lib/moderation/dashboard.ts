// Moderation's dashboard reads and actions. Reads stay in this server and change nothing; actions call the same
// plain functions as the cards, which check the person again. copy.ts keeps the page's words.
import type { Ctx, JsonSchema } from "camel-bots";
import { fitText, joinList, localDate, zonedTime, type ModuleUi, type PageCaller } from "../core/index.ts";
import { PAGE, RAID_TEXT, REPLY, actsFrom, agoWords, leftWords, lengthWords, stepWords } from "./copy.ts";
import { CASE_TEXT_DAYS, GENTLE, NEVER_LEARNS, RAID, SPOILERED } from "./config.ts";
import { bannedNow, banStates, getCase, liftedSince, openOnCard, ruleNameOf, unbans, type Bans, type Case, type CardNotes } from "./cases.ts";
import { gentleUntil, readServer, type Rule, type Server } from "./server.ts";
import { activeStrikes, parseSteps, stepFor, type Step } from "./strikes.ts";
import { accountMadeAt } from "./checks.ts";
import { answerFlag, removeFlagged, undoCase, actOnMember } from "./buttons.ts";
import { addNote, removeStrike, type StaffAction } from "./commands.ts";
import { answerAppeal, stopAppeals, allowAppeals } from "./appeals.ts";
import { endRaid, banRaiders, leftToBan, signLines } from "./raid.ts";
import { isId, type Result } from "./staff.ts";
import type { ModCore, ModSettings, SETTINGS } from "./settings.ts";

const MINUTE = 60_000, DAY = 86_400_000;
/** Needs a look holds the open cases of the last 30 days, as long as the module keeps a message's words; older ones are History's. */
const LOOK_MS = CASE_TEXT_DAYS * DAY;
// Needs a look and its counts leave out a raider's removal, `instr(notes, '"raid":true') = 0` (its notes' `raid`: the
// raid's card and block count it; History has it). A key in the notes' JSON, which no text in them can spell (JSON
// escapes a string's quotes). Written out in each statement, as SQL takes no values in its text.
const needs = ["manageServer"] as const;
const cut = fitText;
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
/**
 * A name without bidi controls (U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F): the page isolates each value it
 * shows, but a name inside a _line would turn the rest of that sentence around (staff read them before Undo).
 */
const bare = (name: string) => name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean>;
type Appeal = { what: string; why: string; at: number; gone: boolean; ticket?: number; ticketChannel?: string; answer?: string; note?: string };
type RaidRow = { raid_id: number; started_at: number; signs: string; counts: string; raiders: string; state: string };
const notesOf = (c: Case) => JSON.parse(c.notes || "{}") as Partial<CardNotes>;
const cardKind = (c: Case) => notesOf(c).kind;
const appealOf = (c: Case): Appeal | null => c.appeal ? JSON.parse(c.appeal) as Appeal : null;
const inTicket = (appeal: Appeal) => Boolean(appeal.ticket && appeal.ticketChannel);
const ruleOf = (server: Server, c: Case) => server.rules.find(rule => rule.id === c.rule_id);
const ruleName = (server: Server, c: Case) => ruleOf(server, c)?.name ?? ruleNameOf(c);
const fieldOf = (c: Case, name: string) => notesOf(c).embed?.fields?.find(field => field.name === name)?.value ?? "";
const settingsCommand = (ctx: Ctx) => `/${ctx.commandPrefix ? `${ctx.commandPrefix} ` : ""}settings`;
const unbanCommand = (core: ModCore) => `/${core.command("unban", "mod")}`;
const counts = (c: Case, settings: ModSettings, now: number) => c.strikes > 0 && c.cleared === 0 && !["undone", "accepted"].includes(c.status) && c.at > now - settings.strikesLast;
const plain = (text: string) => text.replace(/\\([\\`*_~|])/g, "$1").replace(/\*\*|__|~~|`|\|\|/g, "").trim();

/** Staff cases keep a few reasons in Discord's notation. */
function reasonOf(c: Case): string {
  if (c.kind === "unstrike" && /^#\d+$/.test(c.reason)) return PAGE.fromCase(c.reason.slice(1));
  return c.kind === "purge" ? c.reason.replace(/ in <#\d+>$/, "") : c.reason;
}

function next(steps: readonly Step[], strikes: number): string {
  const step = stepFor(strikes + 1, steps);
  return step ? PAGE.upper(stepWords(step)) : PAGE.justStrike;
}

function warnLine(steps: readonly Step[], strikes: number): string {
  const n = strikes + 1, step = stepFor(n, steps);
  return PAGE.warn(n, step ? stepWords(step) : "");
}

function unstrikeLine(steps: readonly Step[], strikes: number, removed: number): string {
  const step = stepFor(strikes - removed + 1, steps);
  return PAGE.unstrike(step ? stepWords(step) : "");
}

/** What happened, in the board's words: the action alone ("Removed and timed out", "Warned"); the rule is its own part. */
function caseWords(c: Case, length: string): { what: string; headline: string; by: string; case_line: string } {
  const who = c.by_name ? PAGE.staffName(bare(c.by_name)) : c.by_id === "" ? PAGE.bot : PAGE.moderator;
  let what: string, headline: string;
  const timedFor = c.timed_out_until ? lengthWords(Math.round((c.timed_out_until - c.at) / MINUTE) * MINUTE) : "";
  // A held Protect minors message, still up: timed out and left up for staff to report (its card's words), then gone.
  if (cardKind(c) === "minorsHeld" && messageUp(c)) [what, headline] = [timedFor ? PAGE.heldWhat(timedFor) : PAGE.heldByBot, c.status === "open" ? PAGE.heldByBot : PAGE.flaggedByBot];
  else if (!c.by_id && (c.kind === "remove" || c.kind === "urgent")) [what, headline] = [c.timed_out_until ? PAGE.removedTimedOut : PAGE.tag.removed, PAGE.removedByBot];
  else if (c.kind === "unsure" || c.kind === "safety") [what, headline] = [c.kind === "unsure" ? PAGE.tag.unsure : PAGE.checkOnWhat, PAGE.flaggedByBot];
  else {
    what = PAGE.what[c.kind] ?? PAGE.staffAction;
    if (c.kind === "timeout" && timedFor) what = PAGE.withLength(what, timedFor);
    else if (c.kind === "ban" && length) what = PAGE.withLength(what, length);
    headline = PAGE.withName(PAGE.headline[c.kind] ?? PAGE.staffActionBy, who);
  }
  return { what, headline, by: PAGE.by(who), case_line: PAGE.caseLine(c.case_id) };
}

function stands(c: Case, who: string, safety: boolean): string {
  // A sentence starts with a capital, but a name keeps its own case ("kai said it was the right call.").
  const name = [PAGE.you, PAGE.bot, PAGE.moderator].includes(who) ? PAGE.upper(who) : who;
  switch (c.status) {
    case "open": return PAGE.stands.open;
    case "right": return c.by_id ? PAGE.stands.still : c.handled_by ? PAGE.stands.right(name) : PAGE.stands.marked;
    case "dismissed": return safety ? PAGE.stands.joke(name) : PAGE.stands.fine(name);
    case "onit": return PAGE.stands.onit(name);
    case "undone": return PAGE.stands.undone(who);
    case "accepted": return PAGE.stands.accepted(name);
    case "kept": return PAGE.stands.kept(name);
    default: return PAGE.stands.still;
  }
}

/**
 * Where a case stands while its appeal waits: when it was appealed, unless it is a ban's own case and they were unbanned
 * since (`lifted`, banStates), which is what its appeal asked: then that.
 */
function waitsLine(c: Case, bans: Bans, ago: string): string {
  const lifted = c.kind === "ban" ? bans(c)?.lifted : null;
  return lifted === "unban" ? PAGE.stands.unbannedNow : lifted === "time" ? PAGE.stands.timeRanOut : PAGE.appealed(ago);
}

/** What Undo or Accept does to a staff timeout: lifts it while it is the case's own (undoStaff, answerAppeal). */
const staffTimeout = (c: Case, now: number) => c.timed_out_until > now ? PAGE.timeoutUnlessChanged : PAGE.timeoutEnded;

/**
 * A message's words as the page shows them: a safety rule's (SPOILERED: sexual content, Protect minors, self-harm) as
 * `spoiler_text`, which the page hides until pressed, as the card's spoiler does (an old tab shows the words).
 */
const messageWords = (c: Case, text: string): Record<string, string> => (SPOILERED.includes(c.rule_id) ? { spoiler_text: text } : { text });

/** How many files a case's message had. */
const filesOf = (c: Case) => (JSON.parse(c.files || "[]") as string[]).length;
/** A message with files and no words, inside the 30 days words are kept: it never had words, so it says its files. */
const onlyFiles = (c: Case, now: number) => !c.text && filesOf(c) > 0 && c.at >= now - CASE_TEXT_DAYS * DAY;

/** Whether Undo puts a removed message back (buttons.ts putBack). */
const goesBack = (c: Case, now: number) => c.kind === "remove" && c.text !== "" && c.rule_id !== "minors" && c.at >= now - CASE_TEXT_DAYS * DAY;

/**
 * What an Undo or Accept takes back, over the cases it reaches (`reach`: the removals on the card an Undo undoes
 * together, or the case alone). `lifts`: a ban goes with it (unbans), so "their ban is lifted" only when it will be.
 */
function undoParts(c: Case, now: number, lifts: boolean, reach: readonly Case[] = [c]): string[] {
  const strikes = reach.reduce((n, one) => n + (one.strikes > 0 && !one.cleared ? one.strikes : 0), 0);
  // The timeout last: its "unless it was changed since" closes the sentence.
  return [
    goesBack(c, now) ? PAGE.undo.message : "", strikes ? PAGE.undo.strikes(strikes) : "", lifts ? PAGE.undo.ban : "",
    reach.some(one => one.timed_out_until > now) ? PAGE.undo.timeout : "",
  ].filter(Boolean);
}

function undoLine(c: Case, name: string, rule: Rule | undefined, settings: ModSettings, now: number, lifts: boolean, reach: readonly Case[] = [c], swept = 0): string {
  const notes = notesOf(c);
  if (notes.kind === "staff") {
    if (c.kind === "ban") return PAGE.unbannedInvite;
    if (c.kind === "timeout") return staffTimeout(c, now);
    if (c.kind === "warn") return [PAGE.strikeOff, c.timed_out_until > now ? PAGE.timeoutLifted : "", lifts ? PAGE.banLifted : ""].filter(Boolean).join(" ");
  }
  const parts = undoParts(c, now, lifts, reach);
  // A held message still up stays up: Undo ends its case, so the bot never deletes it (buttons.ts deleteHeld).
  const lines = [notes.kind === "minorsHeld" && messageUp(c) ? PAGE.heldStays : "", parts.length ? PAGE.sentence(joinList(parts)) : ""].filter(Boolean);
  // The other removals on its card are undone with it (their messages put back too), though their rows say nothing of it.
  const others = reach.filter(one => one.case_id !== c.case_id), back = others.filter(one => goesBack(one, now)).length;
  if (others.length) lines.push(back ? PAGE.alsoBack(back, others.length) : PAGE.alsoUndone(others.length));
  if (swept) lines.push(PAGE.sweptBack(swept));
  if (settings.dm && (c.kind === "remove" || c.kind === "urgent")) lines.push(PAGE.sorry(name));
  if (!c.by_id && rule?.kind === "ai" && !NEVER_LEARNS.includes(rule.id)) lines.push(PAGE.learns);
  return lines.join(" ") || PAGE.nothingChanges;
}

function removeLine(rule: Rule | undefined, server: Server, name: string, steps: readonly Step[], active: number): { gives_strike: boolean; remove_line: string } {
  const only = { gives_strike: false, remove_line: PAGE.onlyMessage };
  if (!rule) return only;
  if (rule.id === "minors" || rule.response === "timeout") return { gives_strike: false, remove_line: PAGE.removeTimeout(name, lengthWords(rule.id === "minors" ? rule.timeoutFor || RAID.timeoutMs : rule.timeoutFor)) };
  if (rule.response === "delete") return only;
  if (rule.kind === "ai" && gentleUntil(server) > 0 && !GENTLE.strikes) return { gives_strike: false, remove_line: PAGE.gentleRemoval };
  const k = rule.response === "strike2" ? 2 : 1, n = active + k, step = stepFor(n, steps);
  const then = step ? step.kind === "timeout" ? PAGE.thenTimeout(stepWords(step)) : step.kind === "kick" ? PAGE.thenKick : PAGE.thenBan : "";
  return { gives_strike: true, remove_line: PAGE.withStrikes(k, name, n, then) };
}

/** `banned`: a kick's member has a ban that stands (bannedNow), so its line says they stay banned, as their answer does. */
function acceptLine(c: Case, name: string, gone: boolean, now: number, bans: Bans, swept: number, banned: boolean): string {
  let line = "";
  // A ban they were unbanned from since (its time's end, or anyone's): Accept lifts nothing, it closes the appeal.
  if (liftedSince(c, bans(c))) line = bans(c)?.lifted === "time" ? PAGE.accept.ended : PAGE.accept.unbanned;
  else if (c.kind === "ban") line = PAGE.accept.ban;
  else if (c.kind === "kick") line = banned ? PAGE.accept.kickBanned : PAGE.accept.kick;
  else if (c.kind === "timeout") line = staffTimeout(c, now);
  else if (c.kind === "warn") line = [PAGE.strikeOff, c.timed_out_until > now ? PAGE.accept.timeoutToo : "", unbans(c, bans) ? PAGE.banLifted : ""].filter(Boolean).join(" ");
  else if (!c.by_id) {
    const parts = undoParts(c, now, unbans(c, bans));
    line = [parts.length ? PAGE.sentence(joinList(parts)) : PAGE.accept.takenBack, swept ? PAGE.sweptBack(swept) : ""].filter(Boolean).join(" ");
  }
  return [line, PAGE.keepLine(name, gone)].filter(Boolean).join(" ");
}

/**
 * The parts of a done answer that didn't go, as the plain functions word them (Discord's no after "Discord refused to …",
 * or the module's own), each named in the page's words.
 */
const NOT_DONE: ReadonlyArray<readonly [RegExp, string]> = [
  [/Discord refused to time out |Discord won't let the bot time out |Couldn't time them out\.| isn't in this server\./, PAGE.notDone.timeout],
  [/Discord refused to kick |Discord won't let the bot kick |I can't kick /, PAGE.notDone.kick],
  [/Discord refused to ban |Discord won't let the bot ban |I can't ban /, PAGE.notDone.ban],
  [/Discord refused to unban |They're still banned\./, PAGE.notDone.unban],
  [/Their timeout couldn't be lifted\./, PAGE.notDone.lift],
  [/Discord refused to delete messages of /, PAGE.notDone.delete],
  [/Couldn't put it back in /, PAGE.notDone.back],
];

function resultWords(fn: string, result: Result, permission: string): string {
  let text = result.text.replace(/ That member/g, " them");
  if (fn === "answerAppeal" && result.ok) text = text.replace(/ by <@!?\d+>/g, "");
  // The module's own sentences only: never Discord's or the host's words, which refusalOf keeps after "Discord refused
  // to …" (act.ts) and which can hold an address or database text.
  const clean = text.trim() !== "" && !/<@|<#|<t:|card|button|\//i.test(text) && !/Discord refused to /.test(text);
  if (result.ok) {
    if (clean) return text;
    // Done, with a part that wasn't: that part is named, never hidden behind "Done.".
    return [PAGE.done, ...NOT_DONE.filter(([found]) => found.test(text)).map(([, words]) => words)].join(" ");
  }
  switch (result.why) {
    case "staff": return PAGE.refusal.staff;
    // The plain function's words name the permission it asked for (Ban Members to unban, Timeout Members to lift a timeout).
    case "permission": return PAGE.refusal.permission(/\b(?:Ban|Kick|Timeout) Members\b/.exec(result.text)?.[0] ?? permission);
    case "gone": return fn === "answerAppeal" ? PAGE.appealGone : fn === "endRaid" || fn === "banRaiders" ? PAGE.raidOver : fn === "removeStrike" ? PAGE.strikeGone : PAGE.caseGone;
    // A ban a newer case replaced (undoCase, answerAppeal), or a step's ban kept on its own appeal (answerAppeal): what
    // to do instead, without the command's slash (after an unban, that there's no ban to lift, or to keep).
    case "handled": return fn === "endRaid" ? PAGE.refusal.raidHandled : fn === "banRaiders" ? clean ? text : PAGE.refusal.banning
      : /^The ban was changed since\./.test(text) ? PAGE.refusal.banReplaced : /^The ban's appeal was kept,/.test(text) ? PAGE.refusal.banKept
        : text === REPLY.banEnded ? PAGE.banEnded : text === REPLY.unbannedSince ? PAGE.unbannedSince
          : text === REPLY.nothingToKeep ? PAGE.refusal.nothingToKeep : PAGE.handled;
    case "nothing": return fn === "answerFlag" || fn === "removeFlagged" ? PAGE.refusal.wrongCase : fn === "undoCase" ? PAGE.refusal.cannotUndo : fn === "removeStrike" ? PAGE.strikeDone : PAGE.reload;
    // The roles' own sentence (mayActOn), or a take-back on the person's own case.
    case "target": return clean ? text : PAGE.refusal.target;
    // The bot's role (actOnMember; a timeout it can't lift: undoCase, answerAppeal): its own sentence, as the roles'.
    case "bot": return clean ? text : fn === "actOnMember" ? PAGE.refusal.bot : PAGE.reload;
    case "limit": return clean ? text : PAGE.refusal.limit;
    // A delete the bot has no Manage Messages for (DONE.noDelete) says so: trying again in a minute never works.
    case "discord": return clean ? text : /needs Manage Messages/.test(text) ? PAGE.refusal.noDelete : PAGE.refusal.discord;
    default: return PAGE.reload;
  }
}

function pageOf(args: Args, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, most);
  return { limit, offset: (page - 1) * limit };
}

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}

function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.reload);
  return value;
}

/**
 * A member's Discord id: 15 to 21 digits, as the host takes one (a shorter one would make its read throw), and a 64-bit
 * number, as every Discord id is (Discord answers a bigger one with an error, which the host throws).
 */
function memberArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

/** A raid's number, sent as text: raids are numbered per server from 1, so not a member's id. */
function raidArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "string" || !isId(value)) who.refuse(PAGE.reload);
  return Number(value);
}

function caseArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) who.refuse(PAGE.reload);
  return value;
}

const search = (args: Args, who: PageCaller) => textArg(args.q, who).trim().slice(0, 100);
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

/** A flag asks only when needed, and a failed permission read stays false for this call. */
function viewer(who: PageCaller) {
  let staff: Promise<boolean> | undefined;
  const held = new Map<string, Promise<boolean>>();
  const isStaff = () => staff ??= who.can("manageServer").catch(() => false);
  return {
    staff: isStaff,
    may(p: "ban" | "kick" | "timeout") {
      if (!held.has(p)) held.set(p, isStaff().then(ok => ok && who.can("manageServer", p)).catch(() => false));
      return held.get(p)!;
    },
  };
}

/**
 * Whether the viewer is timed out now: Discord then leaves them no moderation permission, so their member is read
 * only when every one came back false (and only for a line that says why a button is missing). A failed read is no.
 */
async function timedOutViewer(core: ModCore, who: PageCaller, view: ReturnType<typeof viewer>): Promise<boolean> {
  if (await view.may("timeout") || await view.may("kick") || await view.may("ban")) return false;
  return ((await core.member(who.guild.id, who.user.id).catch(() => null))?.timedOutUntil ?? 0) > Date.now();
}

function avatarOf(id: string, stored: string): string {
  return stored.startsWith("https://cdn.discordapp.com/") ? stored
    : `https://cdn.discordapp.com/embed/avatars/${isId(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
}

async function namesOf(ctx: Ctx, guild: string, cases: Case[]): Promise<(c: Case) => string> {
  const ids = [...new Set(cases.filter(c => !c.user_name).map(c => c.user_id))];
  const found = ids.length ? await ctx.sql.query<{ user_id: string; user_name: string }>(
    "select user_id, user_name, max(case_id) as newest from moderation_cases where guild_id = ? and user_id in (select value from json_each(?)) and user_name != '' group by user_id", guild, JSON.stringify(ids)) : [];
  const names = new Map(found.map(row => [row.user_id, row.user_name]));
  return c => bare(c.user_name || names.get(c.user_id) || "") || "Member";
}

function channelsOf(ctx: Ctx, guild: string) {
  let channels: Promise<Map<string, string> | null> | undefined;
  return async (id: string, missing = "deleted-channel") => {
    channels ??= ctx.discord.listChannels(guild).then(rows => new Map(rows.map(row => [row.id, row.name]))).catch(() => null);
    const found = await channels;
    return found ? found.get(id) ?? missing : "channel";
  };
}

async function handledName(ctx: Ctx, core: ModCore, who: PageCaller, c: Case): Promise<string> {
  if (c.handled_by === who.user.id) return PAGE.you;
  if (!c.handled_by) return PAGE.moderator;
  const member = await core.member(who.guild.id, c.handled_by).catch(() => null);
  if (member?.name && bare(member.name)) return bare(member.name);
  const [row] = await ctx.sql.query<{ by_name: string }>(
    "select by_name from moderation_cases where guild_id = ? and by_id = ? and by_name != '' order by case_id desc limit 1", who.guild.id, c.handled_by);
  return bare(row?.by_name ?? "") || PAGE.moderator;
}

async function midnight(core: ModCore, guild: string, now: number): Promise<number> {
  const zone = await core.timezone(guild);
  const [year, month, day] = localDate(now, zone).split("-").map(Number);
  return zonedTime({ year: year!, month: month!, day: day!, hour: 0, minute: 0 }, zone);
}

async function latestRaid(ctx: Ctx, guild: string, running = false): Promise<RaidRow | undefined> {
  const [row] = await ctx.sql.query<RaidRow>(
    "select raid_id, started_at, signs, counts, raiders, state from moderation_raids where guild_id = ? and (? = 0 or state = 'on') order by raid_id desc limit 1", guild, running ? 1 : 0);
  return row;
}

async function stopped(ctx: Ctx, guild: string, member: string): Promise<boolean> {
  const [row] = await ctx.sql.query<{ no_appeals: number }>("select no_appeals from moderation_members where guild_id = ? and user_id = ?", guild, member);
  return row?.no_appeals === 1;
}

function messageUp(c: Case): boolean {
  const kind = cardKind(c), title = notesOf(c).embed?.title ?? "";
  return kind === "safety" || ((kind === "unsure" || kind === "minorsHeld") && !/^(Deleted|Removed) ·/.test(title));
}

function statusTag(c: Case): Row {
  if (c.status === "undone") return { tag: PAGE.tag.undone, tone: "default" };
  const appeal = appealOf(c);
  if (appeal && !appeal.answer) return { tag: PAGE.tag.appealed, tone: "warning" };
  if (c.status === "accepted") return { tag: PAGE.tag.accepted, tone: "success" };
  return c.status === "kept" ? { tag: PAGE.tag.kept, tone: "default" } : {};
}

/**
 * Whether the bot could lift a staff timeout that is still on: its role above the member's, as look-two ruling 15 asks
 * of Time out (core's botMayActOn: a read that fails leaves it to Discord). Any other case, or one ended: yes, no read.
 */
const liftable = async (core: ModCore, guild: string, c: Case, now: number) =>
  c.kind !== "timeout" || c.timed_out_until <= now || (await core.botMayActOn(guild, c.user_id, "time out")) === null;

/**
 * Whether Accept shows: as Keep it does (`can_answer`), but not on a ban's case (a ban, or a strike whose step banned)
 * whose ban a newer case replaced (a ban's own an unban replaced is the exception: Accept closes it, liftedSince), nor
 * on a strike whose step's ban had its own appeal kept, nor on one when the viewer lacks Ban Members, nor when it lifts
 * a timeout and they lack Timeout Members or the bot can't (`lifts`, read last). answerAppeal checks again.
 */
async function mayAccept(c: Case, can_answer: boolean, view: ReturnType<typeof viewer>, bans: Bans, lifts: () => Promise<boolean>): Promise<boolean> {
  const ban = bans(c);
  return can_answer && (!ban?.replaced || liftedSince(c, ban)) && !ban?.kept && (!ban || await view.may("ban")) && (c.kind !== "timeout" || (await view.may("timeout") && await lifts()));
}

/** `swept`: the case's own scam cleanup that can go back, as Accept undoes the case alone (appeals.ts answerAppeal). */
function appealLines(c: Case, name: string, appeal: Appeal, now: number, bans: Bans, swept: number, banned: boolean) {
  return { accept_line: acceptLine(c, name, appeal.gone, now, bans, swept, banned), keep_line: PAGE.keepLine(name, appeal.gone) };
}

/**
 * How many of the other messages a scam's cleanup took (`swept` in its card notes) Undo and Accept still put back:
 * those whose words the module still keeps (buttons.ts putBackSwept). One read, and only when a case has any.
 */
async function sweptBack(ctx: Ctx, guild: string, cases: readonly Case[], now: number): Promise<(reach: readonly Case[]) => number> {
  const ids = [...new Set(cases.flatMap(c => notesOf(c).swept ?? []))];
  const kept = new Set(ids.length ? (await ctx.sql.query<{ message_id: string }>(
    "select message_id from moderation_messages where guild_id = ? and message_id in (select value from json_each(?)) and text != '' and at >= ?",
    guild, JSON.stringify(ids), now - CASE_TEXT_DAYS * DAY)).map(row => row.message_id) : []);
  return reach => [...new Set(reach.flatMap(c => notesOf(c).swept ?? []))].filter(id => kept.has(id)).length;
}

/** The cards whose Undo undoes every removal on them (undoCase's `merged`). */
const MERGED_UNDO = ["removal", "urgent", "minorsHeld"];

/**
 * What an Undo of each case reaches, as undoCase undoes it: a removal's card and the removals merged onto it (any
 * other case: itself), whether a ban goes with it (`lifts`: a step's ban that still stands), whether it is a ban's
 * case at all (`asks` Ban Members), the first a newer case replaced (`replaced`: Undo is refused), and how many of a
 * scam's other messages go back with it (`swept`; `back` for a case alone). Two reads for a list, three with a scam's
 * cleanup.
 */
async function undoReach(ctx: Ctx, guild: string, cases: readonly Case[], now: number) {
  const owners = [...new Set(cases.filter(c => MERGED_UNDO.includes(cardKind(c) ?? "")).map(c => c.card_case || c.case_id))];
  const found = owners.length ? await ctx.sql.query<Case>(
    "select * from moderation_cases where guild_id = ? and (case_id in (select value from json_each(?)) or card_case in (select value from json_each(?))) order by case_id", guild, JSON.stringify(owners), JSON.stringify(owners)) : [];
  const cards = new Map<number, Case[]>();
  for (const one of found) cards.set(one.card_case || one.case_id, [...(cards.get(one.card_case || one.case_id) ?? []), one]);
  const bans = await banStates(ctx, guild, [...cases, ...found]), back = await sweptBack(ctx, guild, [...cases, ...found], now);
  // Only the cases undo takes back: those still open on their card (buttons.ts undo).
  const of = (c: Case) => ((MERGED_UNDO.includes(cardKind(c) ?? "") ? cards.get(c.card_case || c.case_id) : undefined) ?? [c]).filter(openOnCard);
  // How many cases its card has now, whatever their status: what Undo's window counted (undoCase's `most`).
  const count = (c: Case) => (MERGED_UNDO.includes(cardKind(c) ?? "") ? cards.get(c.card_case || c.case_id)?.length : undefined) ?? 1;
  return { of, bans, back, count, lifts: (c: Case) => of(c).some(one => unbans(one, bans)), asks: (c: Case) => of(c).some(one => bans(one) !== null),
    replaced: (c: Case) => of(c).map(one => bans(one)).find(ban => ban?.replaced) ?? null, swept: (c: Case) => back(of(c)) };
}

/** Pass through only words that work away from Discord: a no is refused in them, a yes answers them as `done`. */
function pageWords(who: PageCaller, fn: string, result: Result, permission = "Ban Members") {
  const words = resultWords(fn, result, permission);
  if (!result.ok) who.refuse(words);
  return { done: words };
}

/**
 * Who the raid's Ban takes: up to five of its accounts by the names they posted under (the first caught first), then how
 * many more. Raiders pick their own names, so each is cleaned and cut as any row's text.
 */
async function banLine(ctx: Ctx, guild: string, left: readonly string[]): Promise<string> {
  const first = JSON.stringify(left.slice(0, 5));
  const found = left.length ? await ctx.sql.query<{ user_id: string; user_name: string }>(
    `select user_id, max(user_name) as user_name from (select user_id, user_name from moderation_messages where guild_id = ? and user_id in (select value from json_each(?)) and user_name != ''
       union all select user_id, user_name from moderation_cases where guild_id = ? and user_id in (select value from json_each(?)) and user_name != '') group by user_id`, guild, first, guild, first) : [];
  const names = new Map(found.map(row => [row.user_id, cut(bare(cleanText(row.user_name)).trim(), 32)]));
  const named = left.slice(0, 5).map(id => names.get(id) ?? "").filter(Boolean);
  return cut(PAGE.raidWho(named, left.length - named.length), 500);
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const guild = who.guild.id, now = Date.now(), settings = await core.settings(guild);
  const since = await midnight(core, guild, now);
  // Keep the open condition identical here and in the open list and its count.
  const [row] = await ctx.sql.query<{ open: number; removed: number; undone: number; people: number }>(
    `select coalesce(sum(status = 'open' and by_id = '' and kind in ('remove','unsure','urgent','safety') and at > ? and instr(notes, '"raid":true') = 0), 0) as open,
       coalesce(sum(by_id = '' and at >= ? and kind in ('remove','urgent')), 0) as removed,
       coalesce(sum(by_id = '' and at >= ? and kind in ('remove','urgent') and status = 'undone'), 0) as undone,
       (select count(*) from (select user_id from moderation_cases where guild_id = ? and strikes > 0 and cleared = 0 and status not in ('undone','accepted') and at > ? group by user_id)) as people
     from moderation_cases where guild_id = ?`, now - LOOK_MS, since, since, guild, now - settings.strikesLast, guild);
  const raid = await latestRaid(ctx, guild), view = viewer(who);
  let active;
  if (raid?.state === "on") {
    const counts = JSON.parse(raid.counts) as { deleted: number; timedOut: number; held: number; banned: number; ban: number; stopped?: string; capped?: boolean };
    const left = (JSON.parse(raid.raiders) as string[]).slice(counts.ban || 0), accounts = left.length;
    active = {
      raid_id: String(raid.raid_id), accounts,
      started_line: PAGE.raidStarted(agoWords(now - raid.started_at), signLines(raid.signs).join(" ")),
      // Camel's app's limit stopped its bans: how many went, how many are left, and core's words, as the card says.
      done_line: PAGE.raidDone(RAID_TEXT.done(counts.deleted, counts.timedOut, counts.held, counts.banned, counts.ban, leftToBan(counts, accounts)), counts.stopped),
      // It's not a raid lifts the raid's timeouts, which takes Timeout Members (raid.ts endRaid).
      ban_title: PAGE.banTitle(accounts), ban_line: await banLine(ctx, guild, left), can_ban: accounts > 0 && await view.may("ban"), can_not: await view.may("timeout"),
    };
  }
  return { ...(row ?? { open: 0, removed: 0, undone: 0, people: 0 }), help_line: PAGE.help(`/${core.command("rules", "mod")}`, settingsCommand(ctx)), ...(active ? { raid: active } : {}) };
}

/** The list and its count share every condition and bound value. */
async function caseFilters(args: Args, who: PageCaller, core: ModCore, now: number) {
  const view = choice(args.view, ["open", "appeals", "all", "member"] as const, who);
  const what = choice(args.what, ["all", "warn", "timeout", "kick", "ban", "remove", "note"] as const, who, "all");
  const by = choice(args.by, ["all", "bot", "staff"] as const, who, "all");
  const when = choice(args.when, ["all", "today", "7d", "30d"] as const, who, "all");
  const q = search(args, who), member = textArg(args.member, who);
  if (member.length > 20) who.refuse(PAGE.reload);
  const values: Array<string | number | null> = [who.guild.id];
  if (view === "open") values.push(now - LOOK_MS);
  if (view === "member") values.push(memberArg(member, who));
  if (view === "all") {
    const kinds = { warn: ["warn"], timeout: ["timeout", "discord-timeout"], kick: ["kick", "discord-kick"], ban: ["ban", "discord-ban"], remove: ["remove", "urgent"], note: ["note"] };
    const kind = what === "all" ? "[]" : JSON.stringify(kinds[what]), botOnly = what === "remove" ? 1 : 0;
    const since = when === "all" ? 0 : when === "today" ? await midnight(core, who.guild.id, now) : now - (when === "7d" ? 7 : 30) * DAY;
    // Today includes midnight; only rolling windows exclude the cutoff.
    const strict = when === "7d" || when === "30d" ? 1 : 0;
    const digits = /^\d+$/.test(q);
    values.push(kind, kind, botOnly, by, by, by, since, strict, since, q, digits ? q : -1, digits ? q : null, like(q));
  }
  return { view, values };
}

type View = {
  who: PageCaller; ctx: Ctx; core: ModCore; server: Server; settings: ModSettings; now: number;
  viewer: ReturnType<typeof viewer>; name(c: Case): string; channel: ReturnType<typeof channelsOf>;
};
const identity = (c: Case, view: View): Row => ({ id: c.case_id, case_id: c.case_id, user_id: c.user_id, name: view.name(c), avatar: avatarOf(c.user_id, c.user_avatar), at: c.at });

async function strikesOf(ctx: Ctx, guild: string, ids: string[], settings: ModSettings, now: number): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = await ctx.sql.query<{ user_id: string; n: number }>(
    "select user_id, sum(strikes) as n from moderation_cases where guild_id = ? and user_id in (select value from json_each(?)) and strikes > 0 and cleared = 0 and status not in ('undone','accepted') and at > ? group by user_id", guild, JSON.stringify(ids), now - settings.strikesLast);
  return new Map(rows.map(row => [row.user_id, row.n]));
}

/** The other removals' rules, when one of them broke another rule than this row's (which the row shows). */
function mergedRules(server: Server, c: Case, others: readonly Case[]): string {
  const rules = [...new Set(others.map(one => ruleName(server, one)))];
  return rules.every(rule => rule === ruleName(server, c)) ? "" : joinList(rules);
}

async function openRows(cases: Case[], view: View): Promise<Row[]> {
  const { ctx, who, settings, server, now } = view, guild = who.guild.id;
  const ids = JSON.stringify([...new Set(cases.map(c => c.user_id))]);
  const flagged = await ctx.sql.query<{ user_id: string; n: number }>(
    "select user_id, count(distinct message_id) as n from moderation_cases where guild_id = ? and user_id in (select value from json_each(?)) and at > ? and by_id = '' and kind in ('remove','unsure','urgent') group by user_id", guild, ids, now - 30 * DAY);
  const flags = new Map(flagged.map(row => [row.user_id, row.n]));
  const texts = [...new Set(cases.map(c => c.text).filter(Boolean))];
  const same = texts.length ? await ctx.sql.query<{ text: string; n: number }>(
    "select text, count(distinct user_id) as n from moderation_cases where guild_id = ? and status = 'open' and by_id = '' and at > ? and text in (select value from json_each(?)) group by text", guild, now - LOOK_MS, JSON.stringify(texts)) : [];
  const repeats = new Map(same.map(row => [row.text, row.n]));
  const staff = cases.some(c => ["removal", "urgent", "unsure", "safety", "minorsHeld"].includes(cardKind(c) ?? "")) && await view.viewer.staff();
  const strikes = await strikesOf(ctx, guild, staff ? [...new Set(cases.filter(c => cardKind(c) === "unsure").map(c => c.user_id))] : [], settings, now);
  const steps = parseSteps(settings.steps).steps, reach = await undoReach(ctx, guild, cases, now);
  const rows: Row[] = [];
  for (const c of cases) {
    const name = view.name(c), kind = cardKind(c), deleted = (notesOf(c).embed?.title ?? "").startsWith("Deleted ·"), mine = c.user_id === who.user.id;
    const shown = kind ?? (c.kind === "remove" ? "removal" : c.kind);
    const urgent = shown === "urgent" || shown === "minorsHeld";
    const row: Row = {
      ...identity(c, view), username: c.user_id,
      tag: urgent ? PAGE.tag.urgent : shown === "unsure" ? PAGE.tag.unsure : shown === "safety" ? PAGE.tag.checkOn : PAGE.tag.removed,
      tone: urgent ? "danger" : shown === "unsure" || shown === "safety" ? "warning" : "default",
      ...(c.text ? messageWords(c, cut(cleanText(c.text), 500)) : { gone_line: onlyFiles(c, now) ? PAGE.files(filesOf(c)) : PAGE.textGone }), rule: ruleName(server, c),
      channel_id: c.channel_id, channel_name: await view.channel(c.channel_id),
      // Never the viewer's own flag: no Right call, It's fine, Remove it, Delete it, I'm on it, It was a joke or Undo on it (buttons.ts).
      can_right: staff && !mine && (kind === "removal" || kind === "urgent"),
      can_undo: staff && !mine && MERGED_UNDO.includes(kind ?? "") && !reach.replaced(c) && (!reach.asks(c) || await view.viewer.may("ban")),
      can_remove: staff && !mine && kind === "unsure", can_fine: staff && !mine && kind === "unsure",
      can_onit: staff && !mine && kind === "safety", can_joke: staff && !mine && kind === "safety", can_delete: staff && !mine && kind === "minorsHeld" && !deleted,
    };
    if (c.message_id && messageUp(c)) row.message_id = c.message_id;
    if (c.score > 0) row.ai_line = PAGE.ai(Math.round(c.score * 100));
    const n = flags.get(c.user_id) ?? 0, same = repeats.get(c.text) ?? 0;
    if (n >= 2) row.times_line = PAGE.times(n);
    const others = reach.of(c).filter(one => one.case_id !== c.case_id);
    const undeleted = notesOf(c).undeleted;
    const note = shown === "safety" ? PAGE.safety : kind === "minorsHeld" ? deleted ? PAGE.heldGone : undeleted ? PAGE.undeleted(undeleted === "permission") : PAGE.held
      : others.length ? PAGE.merged(others.length, mergedRules(server, c, others))
        : same >= 2 ? PAGE.sameText(same) : shown === "removal" && c.timed_out_until > 0 ? PAGE.timedOutToo : "";
    if (note) row.note_line = note;
    if (row.can_undo) Object.assign(row, { undo_line: undoLine(c, name, ruleOf(server, c), settings, now, reach.lifts(c), reach.of(c), reach.swept(c)), undo_cases: reach.count(c) });
    if (row.can_remove) Object.assign(row, removeLine(ruleOf(server, c), server, name, steps, strikes.get(c.user_id) ?? 0));
    if (row.can_delete) row.delete_line = PAGE.deleteLine(name, !undeleted);
    rows.push(row);
  }
  return rows;
}

async function appealRows(cases: Case[], view: View): Promise<Row[]> {
  const rows: Row[] = [], bans = await banStates(view.ctx, view.who.guild.id, cases);
  const swept = await sweptBack(view.ctx, view.who.guild.id, cases, view.now);
  // A kick's Accept line says whether a ban of theirs stands: one read for the page's kicks, none without one.
  const banned = await bannedNow(view.ctx, view.who.guild.id, cases.filter(c => c.kind === "kick").map(c => c.user_id));
  for (const c of cases) {
    const appeal = appealOf(c)!, name = view.name(c), ticket = inTicket(appeal), words = caseWords(c, fieldOf(c, "Length"));
    const can_answer = !ticket && await view.viewer.staff();
    // What happened, in History's words for the same case ("Removed and timed out", "Banned for 7 days").
    rows.push({
      ...identity(c, view), headline: words.headline,
      case_line: PAGE.caseLine(c.case_id), appeal_at: appeal.at, appeal: cut(cleanText(appeal.what), 500), what: words.what,
      ...(!c.by_id ? { rule: ruleName(view.server, c) } : {}), can_answer, can_accept: c.user_id !== view.who.user.id && await mayAccept(c, can_answer, view.viewer, bans, () => liftable(view.core, view.who.guild.id, c, view.now)),
      ...(can_answer ? appealLines(c, name, appeal, view.now, bans, swept([c]), banned.has(c.user_id)) : {}),
      ...(ticket ? { ticket_id: appeal.ticketChannel!, ticket_name: await view.channel(appeal.ticketChannel!, `ticket ${appeal.ticket}`) } : {}),
    });
  }
  return rows;
}

async function recordRows(cases: Case[], view: View): Promise<Row[]> {
  const { who, ctx, settings, now } = view;
  const staff = cases.some(c => counts(c, settings, now)) && await view.viewer.staff();
  const active = staff ? await activeStrikes(ctx, who.guild.id, cases[0]!.user_id, settings.strikesLast, now) : 0;
  const steps = parseSteps(settings.steps).steps;
  return cases.map(c => {
    // The bot's rule as its own small part (the board's "Removed and timed out · No scam links"), staff's reason as theirs.
    const words = caseWords(c, fieldOf(c, "Length")), rule = !c.by_id && c.kind !== "note" ? ruleName(view.server, c) : "";
    const reason = c.by_id || c.kind === "note" ? reasonOf(c) : "", counted = staff && c.user_id !== who.user.id && counts(c, settings, now);
    return { id: c.case_id, case_id: c.case_id, at: c.at, what: words.what, by: words.by, case_line: words.case_line,
      ...statusTag(c), ...(rule ? { rule: cut(cleanText(rule), 500) } : {}), ...(reason ? { reason: cut(cleanText(reason), 500) } : {}), counts: counted,
      ...(counted ? { unstrike_line: unstrikeLine(steps, active, c.strikes) } : {}) };
  });
}

/**
 * History's rows. An Unsure flag still open says whether Remove it gives a strike (`gives_strike`, as its Needs a look
 * row does): its case window's Give a strike switch reads it from the row, as a window's Field must. One read, no Discord.
 */
async function historyRows(cases: Case[], view: View): Promise<Row[]> {
  const { ctx, who, server, settings, now } = view, unsure = (c: Case) => cardKind(c) === "unsure" && c.status === "open";
  const strikes = await strikesOf(ctx, who.guild.id, [...new Set(cases.filter(unsure).map(c => c.user_id))], settings, now);
  const steps = parseSteps(settings.steps).steps;
  return cases.map(c => ({ ...identity(c, view), ...caseWords(c, fieldOf(c, "Length")), ...statusTag(c),
    ...(unsure(c) ? { gives_strike: removeLine(ruleOf(server, c), server, view.name(c), steps, strikes.get(c.user_id) ?? 0).gives_strike } : {}) }));
}

async function cases(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const now = Date.now(), query = await caseFilters(args, who, core, now);
  const { limit, offset } = pageOf(args, query.view === "all" ? 50 : 25);
  let found: Case[], count: { n: number } | undefined;
  if (query.view === "open") {
    found = await ctx.sql.query<Case>(
      `select * from moderation_cases where guild_id = ? and status = 'open' and by_id = '' and kind in ('remove','unsure','urgent','safety') and at > ? and instr(notes, '"raid":true') = 0
       order by case kind when 'urgent' then 0 when 'safety' then 1 else 2 end, case_id asc limit ? offset ?`, ...query.values, limit, offset);
    [count] = await ctx.sql.query<{ n: number }>(
      `select count(*) as n from moderation_cases where guild_id = ? and status = 'open' and by_id = '' and kind in ('remove','unsure','urgent','safety') and at > ? and instr(notes, '"raid":true') = 0`, ...query.values);
  } else if (query.view === "appeals") {
    found = await ctx.sql.query<Case>(
      `select * from moderation_cases where guild_id = ? and appeal != '' and json_extract(appeal, '$.answer') is null and status in ('open', 'right')
       order by json_extract(appeal, '$.at'), case_id limit ? offset ?`, ...query.values, limit, offset);
    // An appeal whose case was undone since has nothing left to answer (answerAppeal refuses it): not listed.
    [count] = await ctx.sql.query<{ n: number }>(
      "select count(*) as n from moderation_cases where guild_id = ? and appeal != '' and json_extract(appeal, '$.answer') is null and status in ('open', 'right')", ...query.values);
  } else if (query.view === "member") {
    found = await ctx.sql.query<Case>("select * from moderation_cases where guild_id = ? and user_id = ? order by case_id desc limit ? offset ?", ...query.values, limit, offset);
    [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_cases where guild_id = ? and user_id = ?", ...query.values);
  } else {
    found = await ctx.sql.query<Case>(
      `select * from moderation_cases where guild_id = ? and (? = '[]' or kind in (select value from json_each(?))) and (? = 0 or by_id = '')
       and (? = 'all' or (? = 'bot' and by_id = '') or (? = 'staff' and by_id != '')) and at >= ? and (? = 0 or at > ?)
       and (? = '' or case_id = ? or user_id = ? or user_name like ? escape '\\' collate nocase) order by case_id desc limit ? offset ?`, ...query.values, limit, offset);
    [count] = await ctx.sql.query<{ n: number }>(
      `select count(*) as n from moderation_cases where guild_id = ? and (? = '[]' or kind in (select value from json_each(?))) and (? = 0 or by_id = '')
       and (? = 'all' or (? = 'bot' and by_id = '') or (? = 'staff' and by_id != '')) and at >= ? and (? = 0 or at > ?)
       and (? = '' or case_id = ? or user_id = ? or user_name like ? escape '\\' collate nocase)`, ...query.values);
  }
  const total = count?.n ?? 0;
  if (!found.length) return { rows: [], total };
  const server = await readServer(ctx, who.guild.id), settings = await core.settings(who.guild.id);
  const view: View = { who, ctx, core, server, settings, now, viewer: viewer(who),
    name: query.view === "member" ? c => bare(c.user_name) || "Member" : await namesOf(ctx, who.guild.id, found), channel: channelsOf(ctx, who.guild.id) };
  const rows = query.view === "open" ? await openRows(found, view) : query.view === "appeals" ? await appealRows(found, view)
    : query.view === "member" ? await recordRows(found, view) : await historyRows(found, view);
  return { rows, total };
}

async function people(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const show = choice(args.who, ["strikes", "all"] as const, who, "strikes"), q = search(args, who);
  const { limit, offset } = pageOf(args, 100), guild = who.guild.id, settings = await core.settings(guild);
  const since = Date.now() - settings.strikesLast;
  // The left join keeps the total even when the requested page is past the last person.
  const found = await ctx.sql.query<{ user_id: string | null; strikes: number; last_at: number; cases: number; total: number }>(
    `with people as (
       select user_id, coalesce(sum(case when strikes > 0 and cleared = 0 and status not in ('undone','accepted') and at > ? then strikes else 0 end), 0) as strikes,
         max(at) as last_at, count(*) as cases, count(*) over () as total
       from moderation_cases where guild_id = ? and user_id != ''
         and (? = '' or user_id in (select user_id from moderation_cases where guild_id = ? and (user_id = ? or user_name like ? escape '\\' collate nocase))) group by user_id
       having ? = 'all' or sum(case when strikes > 0 and cleared = 0 and status not in ('undone','accepted') and at > ? then strikes else 0 end) > 0
     ) select page.user_id, page.strikes, page.last_at, page.cases, totals.total
       from (select coalesce(max(total), 0) as total from people) totals
       left join (select * from people order by strikes desc, last_at desc, user_id limit ? offset ?) page on 1 = 1
       order by page.strikes desc, page.last_at desc, page.user_id`, since, guild, q, guild, q, like(q), show, since, limit, offset);
  const listed = found.filter((row): row is typeof row & { user_id: string } => row.user_id !== null);
  const names = listed.length ? await ctx.sql.query<{ user_id: string; name: string; avatar: string }>(
    `select distinct user_id,
       first_value(user_name) over (partition by user_id order by (user_name = ''), case_id desc) as name,
       first_value(user_avatar) over (partition by user_id order by (user_avatar = ''), case_id desc) as avatar
     from moderation_cases where guild_id = ? and user_id in (select value from json_each(?))`, guild, JSON.stringify(listed.map(row => row.user_id))) : [];
  const named = new Map(names.map(row => [row.user_id, row])), steps = parseSteps(settings.steps).steps;
  return { rows: listed.map(row => ({ id: row.user_id, user_id: row.user_id, username: row.user_id,
    name: named.get(row.user_id)?.name || "Member", avatar: avatarOf(row.user_id, named.get(row.user_id)?.avatar ?? ""),
    strikes: row.strikes, next: next(steps, row.strikes), last_at: row.last_at, cases: row.cases })), total: found[0]?.total ?? 0 };
}

/** Where someone not in the server is: banned (for a while), or not in it. */
async function absentLine(ctx: Ctx, guild: string, member: string, now: number): Promise<{ line: string; banned: boolean }> {
  const [timer] = await ctx.sql.query<{ due: number }>(
    "select due from core_timers where guild = ? and module = 'moderation' and kind = 'unban' and key = ?", guild, member);
  if (timer) return { line: PAGE.bannedFor(leftWords(timer.due - now)), banned: true };
  const [c] = await ctx.sql.query<Case>(
    "select * from moderation_cases where guild_id = ? and user_id = ? and kind in ('ban','discord-ban','unban','discord-unban') order by case_id desc limit 1", guild, member);
  const banned = Boolean(c && (c.kind === "ban" || c.kind === "discord-ban") && !["undone", "accepted"].includes(c.status) && !fieldOf(c, "Length"));
  return { line: banned ? PAGE.banned : PAGE.notIn, banned };
}

async function person(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const member = memberArg(args.member, who), guild = who.guild.id, now = Date.now();
  const settings = await core.settings(guild), steps = parseSteps(settings.steps).steps;
  const found = await core.member(guild, member), strikes = await activeStrikes(ctx, guild, member, settings.strikesLast, now);
  const view = viewer(who), staff = await view.staff();
  const holds = { timeout: await view.may("timeout"), kick: await view.may("kick"), ban: await view.may("ban") };
  // Who they are to the viewer (role order: null, they may) and whether the bot's role is above theirs (Discord decides
  // when it can't tell): each read once, and only when a button would use it.
  const order = holds.timeout || holds.kick || holds.ban ? await core.mayActOn(guild, who.user.id, member, "act on").catch(() => PAGE.refusal.target) : null;
  const bot = found && order === null && (holds.timeout || holds.kick || holds.ban) ? await core.botMayActOn(guild, member, "act on").then(why => why === null).catch(() => false) : true;
  const absent = found ? null : await absentLine(ctx, guild, member, now), banned = absent?.banned === true;
  const now_line = absent ? absent.line : (found!.timedOutUntil ?? 0) > now ? PAGE.timedOutFor(leftWords(found!.timedOutUntil! - now)) : "";
  // Someone banned has nothing to ban or warn, as Discord's Bans list: lifting it is the ban case's Undo.
  const flags = {
    can_warn: !banned && !found?.bot && holds.timeout && order === null, can_timeout: Boolean(found) && holds.timeout && order === null && bot,
    can_kick: Boolean(found) && holds.kick && order === null && bot, can_ban: !banned && holds.ban && order === null && bot,
  };
  // Warn never promises a step the bot can't take: the strike is kept, and the window says the step won't happen.
  const step = stepFor(strikes + 1, steps), name = bare(found?.name ?? "") || "them";
  const warn_line = flags.can_warn && step && !bot ? PAGE.warnCant(strikes + 1, step.kind, name) : warnLine(steps, strikes);
  // Why a button is missing, in one line, where the viewer's role or permission or the bot's role hides it (not being in
  // the server, or banned, the now line says).
  const missing: string[] = [];
  if (order) missing.push(order);
  else if (staff) {
    if (!bot) missing.push(PAGE.botBelow(name));
    const lacking = ([
      ["Timeout Members", holds.timeout ? [] : [...(banned ? [] : ["warn"]), ...(found && bot ? ["time out"] : [])]],
      ["Kick Members", holds.kick || !found || !bot ? [] : ["kick"]], ["Ban Members", holds.ban || banned || !bot ? [] : ["ban"]],
    ] as Array<[string, string[]]>).filter(([, verbs]) => verbs.length);
    // A timed-out viewer holds what they lack here again once it ends: told that (ruling 56), not "You need …".
    if (lacking.length) missing.push(await timedOutViewer(core, who, view) ? PAGE.timedOut : PAGE.youNeed(joinList(lacking.map(([permission]) => permission)), joinList(lacking.flatMap(([, verbs]) => verbs), "or")));
  }
  return {
    account_at: accountMadeAt(member), ...(found ? { joined_at: found.joinedAt } : {}), strikes, next: next(steps, strikes),
    warn_line, told_line: settings.dm ? PAGE.toldOn : PAGE.toldOff(settingsCommand(ctx)),
    ...(now_line ? { now_line } : {}), ...(missing.length ? { missing_line: missing.join(" ") } : {}),
    ...flags,
    can_allow: member !== who.user.id && staff && await stopped(ctx, guild, member),
  };
}

async function caseDetail(args: Args, who: PageCaller, ctx: Ctx, core: ModCore): Promise<Row> {
  const id = caseArg(args.case, who), c = await getCase(ctx, who.guild.id, id);
  if (!c) who.refuse(PAGE.caseGone);
  const guild = who.guild.id, now = Date.now(), kind = cardKind(c), appeal = appealOf(c);
  const server = await readServer(ctx, guild), settings = await core.settings(guild), view = viewer(who);
  const name = (await namesOf(ctx, guild, [c]))(c), handled = await handledName(ctx, core, who, c);
  const removal = kind === "removal" || kind === "urgent", mine = c.user_id === who.user.id;
  const can_right = removal && !mine && c.status === "open" && await view.staff();
  const undoable = ((removal || kind === "minorsHeld") && c.status === "open") || (kind === "staff" && c.status === "right");
  const reach = await undoReach(ctx, guild, [c], now);
  // Never on one's own case (a take-back: buttons.ts undoCase, mayTakeBack), nor beside Accept while an appeal the page
  // can answer waits: Accept is the undo there, and tells them (one in a ticket keeps Undo).
  const waits = Boolean(appeal && !appeal.answer && !inTicket(appeal) && openOnCard(c));
  // A staff timeout still on is lifted by the bot, whose role must be above theirs (read once, and only then).
  let liftRead: Promise<boolean> | undefined;
  const lifts = () => (liftRead ??= liftable(core, guild, c, now));
  const can_undo = undoable && !mine && !waits && await view.staff() && !reach.replaced(c) && (!reach.asks(c) || await view.may("ban"))
    && (kind !== "staff" || c.kind !== "timeout" || (await view.may("timeout") && await lifts()));
  const can_answer = waits && await view.staff();
  const has_message = !c.by_id && ["remove", "unsure", "urgent", "safety"].includes(c.kind);
  const row: Row = { has_message, can_right, can_undo, can_answer, can_accept: !mine && await mayAccept(c, can_answer, view, reach.bans, lifts),
    can_stop: Boolean(appeal) && !mine && await view.staff() && !await stopped(ctx, guild, c.user_id),
    // While an appeal waits, that is where it stands ("Appealed 3 hours ago.", as the board), unless what a ban's appeal
    // asks happened another way (unbanned since: anyone's unban, or its time's end); a ban a newer case changed since
    // doesn't stand, whatever its own status (banStates).
    stands_line: appeal && !appeal.answer && openOnCard(c) ? waitsLine(c, reach.bans, agoWords(now - appeal.at))
      : c.kind === "ban" && c.status === "right" && reach.bans(c)?.replaced ? PAGE.stands.banChanged : stands(c, handled, kind === "safety") };
  // Why Undo or Accept is missing, in one line: a ban a newer case replaced, a step's ban kept on its own appeal, or the
  // viewer's permission (a ban's case, or lifting a timeout).
  const undoHidden = !mine && undoable && !waits && !can_undo && await view.staff(), acceptHidden = !mine && can_answer && !row.can_accept;
  const accepting = acceptHidden ? reach.bans(c) : null, closes = liftedSince(c, accepting);
  const replaced = (undoHidden ? reach.replaced(c) : null) ?? (accepting?.replaced && !closes ? accepting : null);
  // A ban an unban replaced has nothing to lift: never "unban them".
  if (replaced) row.missing_line = replaced.lifted === "time" ? PAGE.banEnded : replaced.lifted === "unban" ? PAGE.unbannedSince : PAGE.banReplaced(unbanCommand(core));
  else if (accepting?.kept) row.missing_line = PAGE.banKept(unbanCommand(core));
  else if ((undoHidden || acceptHidden) && (acceptHidden ? reach.bans(c) !== null : reach.asks(c)) && !await view.may("ban")) {
    row.missing_line = await timedOutViewer(core, who, view) ? PAGE.timedOut : PAGE.youNeed("Ban Members", closes ? "answer a ban's appeal" : "lift a ban");
  } else if ((undoHidden || acceptHidden) && c.kind === "timeout" && !await view.may("timeout")) {
    row.missing_line = await timedOutViewer(core, who, view) ? PAGE.timedOut : PAGE.youNeed("Timeout Members", "lift a timeout");
  } else if ((undoHidden || acceptHidden) && c.kind === "timeout" && !await lifts()) row.missing_line = PAGE.cantLift(name);
  // A flag still open has the buttons its Needs a look row has, with their lines (openRows), while Needs a look holds it
  // (its 30 days: older ones are History's alone).
  const flag = c.status === "open" && c.at > now - LOOK_MS && ["unsure", "safety", "minorsHeld"].includes(kind ?? "") && await view.staff();
  const deleted = (notesOf(c).embed?.title ?? "").startsWith("Deleted ·");
  Object.assign(row, { can_remove: flag && !mine && kind === "unsure", can_fine: flag && !mine && kind === "unsure", can_onit: flag && !mine && kind === "safety", can_joke: flag && !mine && kind === "safety",
    can_delete: flag && !mine && kind === "minorsHeld" && !deleted });
  if (row.can_remove) {
    const steps = parseSteps(settings.steps).steps, strikes = await strikesOf(ctx, guild, [c.user_id], settings, now);
    Object.assign(row, removeLine(ruleOf(server, c), server, name, steps, strikes.get(c.user_id) ?? 0));
  }
  if (row.can_delete) row.delete_line = PAGE.deleteLine(name, !notesOf(c).undeleted);
  // A Check on them case says what its buttons do, as its row does.
  if (row.can_onit) row.report_line = PAGE.safety;
  // A message that had only files says so in its files line alone.
  if (has_message) Object.assign(row, c.text ? messageWords(c, cleanText(c.text)) : onlyFiles(c, now) ? {} : { gone_line: PAGE.textGone });
  if (filesOf(c)) row.files_line = PAGE.files(filesOf(c));
  if (!c.by_id) {
    row.rule = ruleName(server, c);
    // Why the bot acted is its card's Why field alone (the rule is its own fact, and the member's reason is written to
    // them); a card that kept none has no Why. An Unsure card kept from before version 20 says "It acts from 90%.":
    // the page says it as cards do now. Without control characters, as every row's text.
    const why = cleanText(plain(fieldOf(c, "Why")).replace(/\bIt acts from (\d+)%\./, (_, line: string) => actsFrom(Number(line))));
    if (why) row.why_line = why;
  }
  // Staff's reason, or a Discord case's (the audit log's, from any tool), cleaned as the record's row is.
  const reason = (c.by_id || c.kind === "note") && c.reason ? cleanText(reasonOf(c)) : "";
  if (reason) row.reason = reason;
  const channel = channelsOf(ctx, guild);
  if (c.channel_id) {
    row.channel_id = c.channel_id;
    row.channel_name = await channel(c.channel_id);
    if (c.message_id && messageUp(c)) row.message_id = c.message_id;
  }
  // As its message is now: gone (deleted at once, by Delete it or by the bot), held for its 10 minutes, or up after them.
  // One the bot couldn't delete says so first, as its card does.
  const undeleted = messageUp(c) ? notesOf(c).undeleted : undefined;
  if (kind === "urgent" || kind === "minorsHeld") {
    row.report_line = [undeleted ? PAGE.undeleted(undeleted === "permission") : "", PAGE.report(kind === "urgent" || !messageUp(c) ? "gone" : c.status === "open" && !undeleted ? "held" : "up", c.user_id)].filter(Boolean).join(" ");
  }
  if (appeal) {
    // The member's words and staff's note, without control characters, as every row's text.
    row.appeal_what = cleanText(appeal.what);
    if (cleanText(appeal.why)) row.appeal_why = cleanText(appeal.why);
    if (appeal.answer) row.answer_line = PAGE.answered(appeal.answer === "accepted", handled, cleanText(appeal.note ?? ""));
    // In a ticket, as its Appeals row says: answered there.
    else if (inTicket(appeal)) Object.assign(row, { ticket_id: appeal.ticketChannel!, ticket_name: await channel(appeal.ticketChannel!, `ticket ${appeal.ticket}`) });
    if (can_answer) {
      const banned = c.kind === "kick" && (await bannedNow(ctx, guild, [c.user_id])).has(c.user_id);
      Object.assign(row, appealLines(c, name, appeal, now, reach.bans, reach.back([c]), banned));
    }
  }
  if (can_undo) Object.assign(row, { undo_line: undoLine(c, name, ruleOf(server, c), settings, now, reach.lifts(c), reach.of(c), reach.swept(c)), undo_cases: reach.count(c) });
  return row;
}

async function answer(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const id = caseArg(args.case, who), answer = choice(args.answer, ["right", "fine", "remove", "onit", "joke", "delete"] as const, who);
  if (args.strike !== undefined && typeof args.strike !== "boolean") who.refuse(PAGE.reload);
  if (!await getCase(ctx, who.guild.id, id)) who.refuse(PAGE.caseGone);
  const remove = answer === "remove" || answer === "delete";
  const result = remove ? await removeFlagged(ctx, core, who.guild.id, who.user, id, answer === "delete" || args.strike === false)
    : await answerFlag(ctx, core, who.guild.id, who.user, id, answer);
  return pageWords(who, remove ? "removeFlagged" : "answerFlag", result);
}

async function undo(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const id = caseArg(args.case, who), c = await getCase(ctx, who.guild.id, id);
  if (!c) who.refuse(PAGE.caseGone);
  if (c.status === "undone") who.refuse(PAGE.alreadyUndone);
  const kind = cardKind(c);
  if (((kind === "removal" || kind === "urgent" || kind === "minorsHeld") && c.status !== "open") || (kind === "staff" && c.status !== "right")) who.refuse(PAGE.handled);
  // How many cases its window counted on the card (an old tab sends none: all of them); merged since are left.
  const most = args.cases === undefined ? undefined : caseArg(args.cases, who);
  const result = await undoCase(ctx, core, who.guild.id, who.user, id, false, most), words = pageWords(who, "undoCase", result);
  return result.ok && result.left ? { done: `${words.done} ${PAGE.leftSince(result.left)}` } : words;
}

async function unstrike(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const id = caseArg(args.case, who), c = await getCase(ctx, who.guild.id, id);
  if (!c || c.strikes <= 0) who.refuse(PAGE.strikeGone);
  if (!counts(c, await core.settings(who.guild.id), Date.now())) who.refuse(PAGE.strikeDone);
  return pageWords(who, "removeStrike", await removeStrike(ctx, core, who.guild.id, who.user, c.user_id, id));
}

async function act(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const member = memberArg(args.member, who), action = choice(args.what, ["warn", "timeout", "kick", "ban", "note"] as const, who);
  const reason = textArg(args.reason, who).trim(), note = textArg(args.note, who).trim();
  if (action === "warn" && !reason) who.refuse(PAGE.writeReason);
  if (action === "note" && !note) who.refuse(PAGE.writeNote);
  if (args.length !== undefined) choice(args.length, ["10m", "1h", "1d", "1w", "28d", "forever", "7d", "30d"], who);
  if (args.delete !== undefined) choice(args.delete, ["none", "hour", "day", "week"], who);
  if (action === "note") return pageWords(who, "addNote", await addNote(ctx, core, who.guild.id, who.user, member, note));
  const what: StaffAction = { action, reason };
  if (action === "timeout") {
    const length = choice(args.length, ["10m", "1h", "1d", "1w", "28d"] as const, who, "1h");
    what.ms = { "10m": 600_000, "1h": 3_600_000, "1d": DAY, "1w": 7 * DAY, "28d": 28 * DAY }[length];
  } else if (action === "ban") {
    const length = choice(args.length, ["forever", "1d", "7d", "30d"] as const, who, "forever");
    const deleted = choice(args.delete, ["none", "hour", "day", "week"] as const, who, "day");
    what.banFor = { forever: 0, "1d": DAY, "7d": 7 * DAY, "30d": 30 * DAY }[length];
    what.deleteSeconds = { none: 0, hour: 3600, day: 86400, week: 604800 }[deleted];
  }
  // Their name and picture from their newest case that has them; no card is behind a page's action, so no flag.
  const [named] = await ctx.sql.query<{ name: string; avatar: string }>(
    "select user_name as name, user_avatar as avatar from moderation_cases where guild_id = ? and user_id = ? and user_name != '' order by case_id desc limit 1", who.guild.id, member);
  const permission = action === "ban" ? "Ban Members" : action === "kick" ? "Kick Members" : "Timeout Members";
  return pageWords(who, "actOnMember", await actOnMember(ctx, core, who.guild.id, who.user, member, what, 0, named), permission);
}

async function appeal(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const id = caseArg(args.case, who), answer = choice(args.answer, ["accept", "keep", "stop"] as const, who);
  const note = textArg(args.note, who), c = await getCase(ctx, who.guild.id, id), appeal = c && appealOf(c);
  if (!c || !appeal) who.refuse(PAGE.appealGone);
  if (answer === "stop") {
    if (await stopped(ctx, who.guild.id, c.user_id)) who.refuse(PAGE.alreadyStopped);
    return pageWords(who, "stopAppeals", await stopAppeals(ctx, core, who.guild.id, who.user, c.user_id));
  }
  if (appeal.answer) who.refuse(PAGE.handled);
  if (!openOnCard(c)) who.refuse(PAGE.appealUndone);
  if (inTicket(appeal)) who.refuse(PAGE.inTicket);
  return pageWords(who, "answerAppeal", await answerAppeal(ctx, core, who.guild.id, who.user, id, answer === "accept", note));
}

async function allow(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const member = memberArg(args.member, who);
  if (!await stopped(ctx, who.guild.id, member)) who.refuse(PAGE.notStopped);
  return pageWords(who, "allowAppeals", await allowAppeals(ctx, core, who.guild.id, who.user, member));
}

async function raid(args: Args, who: PageCaller, ctx: Ctx, core: ModCore) {
  const id = raidArg(args.raid, who), action = choice(args.what, ["end", "not", "ban"] as const, who);
  // Ban's window counted these (an old tab sends none: all of them); a whole number from 1, as a case's is.
  const accounts = args.accounts === undefined ? Infinity : caseArg(args.accounts, who);
  const row = await latestRaid(ctx, who.guild.id, true);
  if (!row || row.raid_id !== id) who.refuse(PAGE.raidOver);
  if (action !== "ban") return pageWords(who, "endRaid", await endRaid(ctx, core, who.guild.id, who.user, row.raid_id, action === "not"));
  const left = (JSON.parse(row.raiders) as string[]).length - ((JSON.parse(row.counts) as { ban?: number }).ban || 0);
  const result = await banRaiders(ctx, core, who.guild.id, who.user, row.raid_id, accounts);
  if (!result.ok) return pageWords(who, "banRaiders", result);
  return { done: PAGE.raidBanning(result.banning, Math.max(0, left - result.banning)) };
}

// Closed schemas list every field the page reads, including each view's optional fields.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const member: JsonSchema = { type: "string", maxLength: 20 }, caseId: JsonSchema = { type: "integer", minimum: 1 };
/** The most pages a list has: 10,000 cases at the page's 10 a page (a page past SQLite's offset would be its error, not a no). */
const paging = { page: { type: "integer", maximum: 1_000 } as JsonSchema, limit: integer, q: string };
const caseInput = object({ case: caseId }), memberInput = object({ member });
const listOutput = (row: JsonSchema) => object({ rows: { type: "array", items: row }, total: integer });
const emptyList = { rows: [], total: 0 };
const caseRow = object({
  ...fields(integer, "id case_id undo_cases"), ...fields(number, "at appeal_at"),
  ...fields(string, "user_id name avatar username tag tone text spoiler_text gone_line rule channel_id channel_name message_id ai_line times_line note_line undo_line remove_line delete_line headline case_line appeal what accept_line keep_line ticket_id ticket_name by reason unstrike_line"),
  ...fields(boolean, "can_right can_undo can_remove can_fine can_onit can_joke can_delete gives_strike can_answer can_accept counts"),
}, ["id", "case_id"]);
const personFlags = fields(boolean, "can_warn can_timeout can_kick can_ban can_allow");
const caseFlags = fields(boolean, "has_message can_right can_undo can_answer can_accept can_stop can_remove can_fine can_onit can_joke can_delete");
const method = (input: JsonSchema, run: typeof answer) => ({ needs, input, output: object({ done: string }), run });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, empty: { open: 0, removed: 0, undone: 0, people: 0 },
      output: object({ ...fields(integer, "open removed undone people"), help_line: string,
        raid: object({ ...fields(string, "raid_id started_line done_line ban_title ban_line"), accounts: integer, can_ban: boolean, can_not: boolean }),
      }, ["open", "removed", "undone", "people"]) },
    cases: { needs, run: cases, empty: emptyList, output: listOutput(caseRow),
      input: object({ ...paging, view: oneOf("open", "appeals", "all", "member"), what: oneOf("all", "warn", "timeout", "kick", "ban", "remove", "note"),
        by: oneOf("all", "bot", "staff"), when: oneOf("all", "today", "7d", "30d"), member }, ["view"]) },
    people: { needs, run: people, empty: emptyList, input: object({ ...paging, who: oneOf("strikes", "all") }, []),
      output: listOutput(object({ ...fields(string, "id user_id name avatar username next"), ...fields(integer, "strikes cases"), last_at: number })) },
    person: { needs, run: person, input: memberInput,
      empty: { strikes: 0, can_warn: false, can_timeout: false, can_kick: false, can_ban: false, can_allow: false },
      output: object({ ...personFlags, strikes: integer, ...fields(number, "account_at joined_at"), ...fields(string, "next warn_line told_line now_line missing_line") }, ["strikes", ...Object.keys(personFlags)]) },
    case: { needs, run: caseDetail, input: caseInput,
      empty: { has_message: false, can_right: false, can_undo: false, can_answer: false, can_accept: false, can_stop: false, can_remove: false, can_fine: false, can_onit: false, can_joke: false, can_delete: false },
      output: object({ ...caseFlags, gives_strike: boolean, undo_cases: integer, ...fields(string, "text spoiler_text gone_line files_line rule channel_id channel_name message_id stands_line why_line reason report_line appeal_what appeal_why answer_line ticket_id ticket_name undo_line accept_line keep_line remove_line delete_line missing_line") }, Object.keys(caseFlags)) },
  },
  methods: {
    answer: method(object({ case: caseId, answer: oneOf("right", "fine", "remove", "onit", "joke", "delete"), strike: boolean }, ["case", "answer"]), answer),
    undo: method(object({ case: caseId, cases: { type: "integer", minimum: 1 } }, ["case"]), undo), unstrike: method(caseInput, unstrike),
    act: method(object({ member, what: oneOf("warn", "timeout", "kick", "ban", "note"), reason: string, note: string,
      length: oneOf("10m", "1h", "1d", "1w", "28d", "forever", "7d", "30d"), delete: oneOf("none", "hour", "day", "week") }, ["member", "what"]), act),
    appeal: method(object({ case: caseId, answer: oneOf("accept", "keep", "stop"), note: string }, ["case", "answer"]), appeal),
    allow_appeals: method(memberInput, allow), raid: method(object({ raid: member, what: oneOf("end", "not", "ban"), accounts: { type: "integer", minimum: 1 } }, ["raid", "what"]), raid),
  },
};
