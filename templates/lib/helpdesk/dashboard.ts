// The help desk's dashboard (page.tsx): what its page reads and does. Reads stay in this server and change nothing;
// actions call the plain functions the cards and commands call (staff.ts, notes.ts, importer.ts), which check the
// person again. Every handler needs Manage Server, so only the server's managers use the page; volunteer staff keep
// the cards and commands. The page's words are PAGE in config.ts.
import type { Ctx, JsonSchema } from "camel-bots";
import { canonicalZone, fitText, isBusy, type ModuleUi, type PageCaller } from "../core/index.ts";
import { ADDRESSED_ONLY, CHAT_MODULE, COPY, DAILY_ANSWERS, LIMITS, PAGE, ROLE_PINGS, STARTER_NOTES, TICKETS_TYPE } from "./config.ts";
import { SETTINGS, type HelpdeskCore, type HelpdeskSettings } from "./settings.ts";
import { MARKED_ROW, NOT_PRIVATE, SHOWN, WAITING, WORDING, aiPending, askedPrivately, checkedIds, dropFinishedDeletion, getNote, getQuestion, helpRequest, idList,
  questionChecks, questionMessage, questionWords, readState, replyBlock, setQuestionCheck, shownIn, shownRow, staffAnswered, utcDay, waiting, weekCounts, type Note, type Question } from "./store.ts";
import { addNotes, clean, deleteNote, editNote, ensureState } from "./notes.ts";
import { mayStaff, recheckRequests, setPing, settingsChanged, workQuestion, type Refused } from "./staff.ts";
import { importChannel, type Imported } from "./importer.ts";
import { aiPaused } from "./agent.ts";

const needs = ["manageServer"] as const;
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean | string[]>;
const DAY = 86_400_000;
/**
 * The page's one cleaner for words people wrote: control characters (C0 and C1; tabs and line breaks stay, a carriage
 * return goes), direction marks (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069) and zero-width
 * characters (U+200B to U+200D, U+2060, U+FEFF) out. Every text a row shows goes through it, plain or markdown.
 */
const tidy = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
/** A Discord time chip (`<t:unix:style>`) in words, in the server's time zone: "9:00 PM", "Nov 16, 2026". */
function timeWords(seconds: number, style: string | undefined, zone: string | undefined): string {
  const at = new Date(seconds * 1000);
  if (!zone || !Number.isFinite(at.getTime())) return "a time";
  const shape: Intl.DateTimeFormatOptions = style === "t" || style === "T" ? { timeStyle: "short" }
    : style === "d" || style === "D" ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" };
  try { return new Intl.DateTimeFormat("en-US", { ...shape, timeZone: zone }).format(at).replace(/\u202f/g, " "); } catch { return "a time"; }
}
/** Words with no Discord markup: mentions read "someone", "a role", "a channel"; a time in the server's zone when known. */
const plainOf = (text: string, zone?: string) => tidy(text)
  .replace(/<@!?\d+>/g, "someone").replace(/<@&\d+>/g, "a role").replace(/<#\d+>/g, "a channel")
  .replace(/<t:(-?\d+)(?::([tTdDfFR]))?>/g, (_, at: string, style?: string) => timeWords(Number(at), style, zone)).replace(/<a?:([^:>]+):\d+>/g, ":$1:")
  .replace(/<\/([^:>]+):\d+>/g, "/$1").replace(/\d{15,}/g, "an ID");
/**
 * Each row's longest texts, cut (security round 2): ten rows of a member's longest words, quotes and line breaks (each
 * two characters in JSON) and full answers stay under the 64,000-character answer. The question is sent once.
 */
const ROW_TEXT = 500;
const nameOf = (text: string) => fitText(plainOf(text).trim(), 32);
const titleOf = (text: string) => fitText(plainOf(text).trim(), 60);
const open = (q: Question) => q.status === "unknown" || q.status === "unsure";
/** Staff can answer back where it was asked: never a private question (by its mode or its shape), nor a voice call's. */
const canAnswer = (q: Question) => !askedPrivately(q) && q.channel_id !== "" && q.user_id !== "";
const tellOk = (q: Question, now: number) => now - q.asked_at < LIMITS.tellMs && canAnswer(q);
const WAITING_OR_CHECKED = `(${WAITING} or (${MARKED_ROW}))`;
const QUESTION_ACTIONS = ["take", "done", "answer", "teach", "dismiss", "ping", "check", "uncheck"] as const;
const OPEN = "status in ('unknown', 'unsure')";
// The reads of kept questions below, made of fixed pieces only: SHOWN (store.ts) is fixed text with its own `?`.
const COUNTS_SQL = `select coalesce(sum(${WAITING_OR_CHECKED}), 0) as waiting,
  count(distinct case when status in ('unknown', 'unsure') and asked_at >= ? then ${WORDING} end) as unanswered,
  coalesce(sum(status in ('unknown', 'unsure') and asked_at >= ?), 0) as unanswered_times from helpdesk_questions where guild_id = ? and ${SHOWN}`;
const USED_SQL = `select count(distinct j.value) as total from helpdesk_questions q, json_each(q.notes) j where q.guild_id = ? and q.asked_at >= ? and ${SHOWN}`;
const SAME_SQL = `select norm, count(*) as total from helpdesk_questions where guild_id = ? and ${SHOWN} and status in ('unknown', 'unsure') and text != ''
  and norm in (select value from json_each(?)) group by norm`;
const RECENT_SQL = `select j.value as id, count(distinct q.id) as total from helpdesk_questions q, json_each(q.notes) j
  where q.guild_id = ? and ${SHOWN} and q.asked_at >= ? and j.value in (select value from json_each(?)) group by j.value`;

function pageOf(args: Args, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, most);
  return { limit, offset: (page - 1) * limit };
}

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller): T {
  if (value === undefined) return choices[0]!;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.refusal.reload);
  return value as T;
}

function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.refusal.reload);
  return value;
}

function boolArg(value: unknown, who: PageCaller): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") who.refuse(PAGE.refusal.reload);
  return value;
}

function numberArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) who.refuse(PAGE.refusal.reload);
  return value;
}

function idArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.refusal.reload);
  return value;
}

function idsArg(value: unknown, who: PageCaller): string[] {
  if (!Array.isArray(value)) who.refuse(PAGE.refusal.reload);
  return value.map(one => idArg(one, who));
}

function searchArg(args: Args, who: PageCaller): string {
  for (const key of ["page", "limit"]) if (args[key] !== undefined) numberArg(args[key], who);
  return textArg(args.q, who).trim().slice(0, 100);
}
const like = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/** Busy refuses the whole call; a page refusal's own throw must reach camel to undo its writes. */
async function guarded<T>(who: PageCaller, run: (caller: PageCaller) => Promise<T>): Promise<T> {
  let refusing = false;
  const caller: PageCaller = { ...who, refuse(words) { refusing = true; return who.refuse(words); } };
  try { return await run(caller); }
  catch (error) { if (!refusing && isBusy(error)) who.refuse(PAGE.refusal.busy); throw error; }
}

function refused(who: PageCaller, result: Refused, note = false): never {
  switch (result.why) {
    case "staff": return who.refuse(PAGE.refusal.staff);
    case "timedOut": return who.refuse(PAGE.refusal.timedOut);
    case "gone": return who.refuse(note ? PAGE.refusal.noteGone : PAGE.refusal.gone);
    case "handled": return who.refuse(PAGE.refusal.handled);
    case "done": return who.refuse(PAGE.refusal.doneAlready);
    case "claimed": return who.refuse(PAGE.refusal.claimed(PAGE.someone));
    case "cap": return who.refuse(PAGE.refusal.cap(LIMITS.notes));
    case "nothing": return who.refuse(PAGE.refusal.writeAnswer);
    case "unsaved": return who.refuse(PAGE.refusal.privateUnsaved);
    case "untitled": return who.refuse(PAGE.refusal.privateUntitled);
    case "noteNeedsTitle": return who.refuse(COPY.noteNeedsTitle);
    case "answering": return who.refuse(PAGE.refusal.answering);
  }
}

async function staff(who: PageCaller, core: HelpdeskCore): Promise<boolean> {
  const manager = await who.can("manageServer");
  const no = await mayStaff(core, who.guild.id, who.user.id, manager);
  if (no) refused(who, no);
  return manager;
}

/** Add whole extra sentences only while they fit in the page's answer. */
function pageWords(...lines: string[]): { done: string } {
  let words = "";
  for (const line of lines.filter(Boolean)) {
    const next = words ? `${words} ${line}` : line;
    if (next.length <= 200) words = next;
    else break;
  }
  return { done: words };
}

/** The stored card escaped staff names for Discord. Here each name is plain and short. */
function standsLine(q: Question, checked: boolean): string {
  const lines = (JSON.parse(q.card_lines || "[]") as string[]).map(line => {
    let text = line.replace(/^-# /, "").replace(/\\(.)/g, "$1");
    for (const template of [COPY.onIt, COPY.answeredBy, COPY.doneBy, COPY.dismissedBy]) {
      const [before = "", after = ""] = template.slice(3).split("{staff}");
      if (text.startsWith(before) && text.endsWith(after)) {
        text = before + nameOf(text.slice(before.length, text.length - after.length)) + after;
        break;
      }
    }
    return plainOf(text).trim();
  }).filter(Boolean);
  // The claim belongs to the question. Older cards sometimes started with empty lines even when it was taken.
  const claim = q.claimed_by ? PAGE.onIt(nameOf(q.claimed_by)) : PAGE.nobody;
  if ((checked || waiting(q)) && !lines.includes(claim) && (checked || q.claimed_by || !lines.length)) lines.push(claim);
  // A line a press, as on the card: the newest are kept whole, up to 400 characters, and "…" says there were more.
  const kept: string[] = [];
  for (let length = 0, at = lines.length - 1; at >= 0 && length + lines[at]!.length + 1 <= 400; at--) {
    length += lines[at]!.length + 1;
    kept.unshift(lines[at]!);
  }
  return kept.length < lines.length ? ["…", ...kept].join(" ") : kept.join(" ");
}

function questionRowOf(q: Question, core: HelpdeskCore, now: number, times: number, titles: Map<number, string>, zone: string, checkedBy: string, markWindow: boolean): Row {
  const isPrivate = askedPrivately(q), voice = q.channel_id === "", waits = waiting(q), unanswered = open(q);
  const recent = q.asked_at >= now - LIMITS.keepMs;
  const checked = !isPrivate && recent && Boolean(checkedBy);
  const followUp = checked && markWindow;
  const markedAnswer = followUp && !helpRequest(q);
  const answered = markedAnswer ? staffAnswered(q) : q.status === "answered";
  const tell = tellOk(q, now), ask = `/${core.command("ask")}`;
  const text = fitText(plainOf(questionWords(q), zone), ROW_TEXT), stands = standsLine(q, checked);
  const tag = aiPending(q) ? "answering"
    : q.status === "answered" && q.mode !== "notes" && q.mode !== "general" ? "staffAnswered" : q.status;
  const tone = tag === "answered" || tag === "staffAnswered" ? "success" : tag === "unknown" || tag === "unsure" ? "warning"
    : tag === "removed" ? "danger" : ["answering", "staff", "limited", "dismissed"].includes(tag) ? "muted" : "default";
  const row: Row = {
    id: q.id, at: q.asked_at, name: voice ? PAGE.someoneInVoice : nameOf(q.user_name) || PAGE.someone,
    said: fitText(tidy(q.answer || (q.quiet ? PAGE.quiet : COPY.iDidntKnow)), ROW_TEXT), tag: PAGE.tag[tag]!, tone,
    checked, checked_by: checked ? checkedBy : "", can_check: markWindow && !checked && !isPrivate && recent && !aiPending(q),
    can_uncheck: markWindow && checked,
    tell_ok: tell, can_take: (waits || followUp) && !q.claimed_by,
    can_answer: (waits || markedAnswer) && !aiPending(q) && canAnswer(q) && !answered, can_done: waits,
    can_teach: unanswered, can_dismiss: unanswered, save_default: !isPrivate,
  };
  if (text) row[q.text.includes("||") ? "spoiler_text" : "text"] = text;
  if (q.rating) {
    row.rating_tag = q.rating === 1 ? PAGE.rating.helped : PAGE.rating.unhelped;
    row.rating_tone = q.rating === 1 ? "success" : "danger";
  }
  if (!isPrivate && q.channel_id) row.channel_id = q.channel_id;
  if (questionMessage(q)) row.message_id = q.message_id;
  if (isPrivate) row.where_line = PAGE.privately(ask);
  else if (voice) row.where_line = PAGE.inVoice;
  if (q.mode === "notes" || q.mode === "quote") {
    const sources = idList(q.notes).map(id => titles.get(id)).filter(Boolean).join(" · ");
    if (sources) row.sources_line = fitText(sources, 300);
  }
  if (stands) row.stands_line = stands;
  const answer = fitText(tidy(replyBlock(q)), ROW_TEXT);
  if (answer) row.staff_answer = answer;
  if (times > 1) Object.assign(row, { times, times_line: PAGE.timesLine(times) });
  if (markedAnswer && answered) row.missing_line = PAGE.staffAnsweredAlready;
  else if ((waits || followUp) && !canAnswer(q)) row.missing_line = isPrivate ? PAGE.answerPrivate(ask) : PAGE.answerVoice;
  // A question asked privately never lends its words to a note: no title from them, and Save starts off.
  const title = isPrivate ? "" : plainOf(clean({ title: q.text, body: "" }).title, zone);
  if (title) row.title_default = title;
  if (unanswered) {
    const asker = voice ? "" : nameOf(q.user_name);
    const teach = PAGE.teachLine(times, asker);
    if (teach) row.teach_line = teach;
    if (times > 1) row.dismiss_line = PAGE.dismissLine(times);
    // Teach tells this row's asker only, as a card's Teach tells its own question's (the switch's hint says so); with
    // no switch, why nobody can be told.
    if (!tell) row.tell_why = isPrivate ? PAGE.tellPrivate : now - q.asked_at >= LIMITS.tellMs ? PAGE.tellOld : PAGE.tellNowhere;
  }
  return row;
}

/**
 * What a server hasn't set up yet, in order (notes, help channels, the help requests channel): the notice's first line
 * and its steps as a numbered markdown list. Nothing when all is done.
 */
function setupOf(notes: number, settings: Pick<HelpdeskSettings, "staffChannel" | "helpChannels">): { setup_line?: string; setup_steps?: string } {
  const steps: string[] = [];
  if (!notes) steps.push(PAGE.setupNotes);
  if (!ADDRESSED_ONLY && !settings.helpChannels.length) steps.push(PAGE.setupHelp);
  if (!settings.staffChannel) steps.push(PAGE.setupRequests);
  if (!steps.length) return {};
  return { setup_line: notes ? PAGE.setupLeft : PAGE.setupNone, setup_steps: steps.map((step, index) => `${index + 1}. ${step}`).join("\n") };
}

/** When AI answers start again (midnight UTC), in the server's time zone. */
function pausedUntil(now: number, zone: string): string {
  const midnight = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
  return PAGE.pausedUntil(timeWords(midnight / 1000, "t", zone), zone);
}

// ── Reads ──
async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    const guild = who.guild.id, now = Date.now(), settings = await core.settings(guild), state = await readState(ctx, guild);
    const shown = shownIn(settings.helpChannels);
    const since = now - LIMITS.keepMs;
    const [counts] = await ctx.sql.query<{ waiting: number; unanswered: number; unanswered_times: number }>(
      COUNTS_SQL, checkedIds(await questionChecks(ctx, guild)), since, since, since, guild, shown);
    const week = await weekCounts(ctx, guild, settings.helpChannels);
    const [notes] = await ctx.sql.query<{ notes: number; flagged: number }>(
      "select count(*) as notes, coalesce(sum(unhelpful >= helpful + 3), 0) as flagged from helpdesk_notes where guild_id = ?", guild);
    const [used] = await ctx.sql.query<{ total: number }>(USED_SQL, guild, now - 7 * DAY, shown);
    const ping = await ctx.sql.query("select user_id from helpdesk_pings where guild_id = ? and user_id = ?", guild, who.user.id);
    const imported = await ctx.sql.query<{ source_channel: string; total: number }>(
      "select source_channel, count(*) as total from helpdesk_notes where guild_id = ? and source = 'import' group by source_channel", guild);
    const perChannel = new Map(imported.map(row => [row.source_channel, row.total]));
    const days = await ctx.sql.query<{ day: string; written: number; quoted: number; unknown: number; handed: number }>(
      "select day, written, quoted, unknown + unsure as unknown, handed from helpdesk_days where guild_id = ? and day >= ? and day <= ?", guild, utcDay(now - 29 * DAY), utcDay(now));
    const perDay = new Map(days.map(row => [row.day, row]));
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    // The help requests channel's problems, as /settings shows them (post()'s refusals there): plain words from core.
    // Said in the help desk's own words by the problem's kind, never Discord's or the host's (core keeps their text).
    const found = await core.problems(guild);
    const problems = found.map(problem => PAGE.problemWhy(problem.kind, problem.purpose));
    const problemChannel = found.find(problem => problem.channel)?.channel;
    const answersOnly = found.length > 0 && found.every(problem => problem.purpose === "answer");
    const down = settings.staffChannel !== null && state?.staff_down === settings.staffChannel;
    // Before the bot's first event here its starter notes aren't written yet: they count as they will be.
    const noteCount = notes!.notes + (state?.seeded ? 0 : STARTER_NOTES.length);
    const zone = await core.timezone(guild), staffRoles = await core.staffRoles(guild);
    const chart = Array.from({ length: 30 }, (_, index) => {
      const at = new Date(now - (29 - index) * DAY), id = utcDay(at.getTime()), row = perDay.get(id);
      return { id, label: `${months[at.getUTCMonth()]} ${at.getUTCDate()}`, written: row?.written ?? 0, quoted: row?.quoted ?? 0, unknown: row?.unknown ?? 0, handed: row?.handed ?? 0 };
    });
    return {
      waiting: counts!.waiting, unanswered: counts!.unanswered, unanswered_hint: PAGE.unansweredTimes(counts!.unanswered_times),
      asked: week.asked, answered: week.answered, helped: week.helpful, unhelped: week.unhelpful, helped_hint: PAGE.helpedHint(week.unhelpful),
      ...(week.asked > 0 ? { asked_hint: PAGE.askedOf(week.asked) } : {}),
      // The bar says the truth: while the bot's AI allowance is used up, it's paused (amber) until midnight UTC.
      written: state?.written ?? 0, daily_answers: settings.dailyAnswers, ...(settings.dailyAnswers === 0 ? { written_off_line: PAGE.writtenOff } : {}),
      ...(aiPaused(state) ? { written_hint: PAGE.paused(pausedUntil(now, zone)), written_tone: "warning" } : { written_hint: PAGE.written }),
      // The notice's first line says what's broken; each problem's line says how to fix it.
      ...(down ? { down_line: problems.length ? PAGE.down : PAGE.downUnknown } : problems.length ? { down_line: answersOnly ? PAGE.answerProblem : PAGE.problem } : {}),
      ...(problems.length ? { problems_line: fitText([...new Set(problems)].join(" "), 600) } : {}),
      ...(problemChannel ? { problem_channel: problemChannel } : {}),
      ...setupOf(noteCount, settings),
      ...(TICKETS_TYPE !== null && core.module("tickets") !== null ? { tickets_line: PAGE.tickets } : {}),
      ping_on: ping.length > 0, notes: noteCount, notes_unit: PAGE.notesUnit(LIMITS.notes), flagged: notes!.flagged, used_week: used!.total,
      ...(noteCount ? { used_unit: PAGE.usedUnit(noteCount) } : {}),
      synced: settings.syncChannels.map(id => ({ id, channel_id: id, notes_line: PAGE.syncedNotes(perChannel.get(id) ?? 0) })),
      files_line: PAGE.files(core.command("import-notes"), core.command("export-notes")),
      days: chart, ...(chart.some(day => day.written + day.quoted + day.unknown + day.handed > 0) ? { days_any: true } : {}),
      settings: {
        helpChannels: settings.helpChannels, answerAddressed: settings.answerAddressed,
        ...(settings.staffChannel ? { staffChannel: settings.staffChannel } : {}), ...(settings.pingRole ? { pingRole: settings.pingRole } : {}),
        topic: settings.topic, confidence: settings.confidence, whenUnknown: settings.whenUnknown, unknownToStaff: settings.unknownToStaff,
        dailyAnswers: settings.dailyAnswers, perPerson: settings.perPerson, staffRoles, timezone: zone,
      },
      show_help_channels: !ADDRESSED_ONLY, show_ping_role: ROLE_PINGS,
    };
  });
}

async function questions(args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    const guild = who.guild.id, now = Date.now(), q = searchArg(args, who);
    const view = choice(args.view, ["waiting", "unanswered", "all", "rated"], who);
    // A note's window: the newest questions members rated down after it answered them, a few at most.
    const { limit, offset } = view === "rated" ? { limit: 3, offset: 0 } : pageOf(args, 10);
    const what = choice(args.what, ["all", "answered", "quoted", "unknown", "handed", "removed"], who);
    const rating = choice(args.rating, ["all", "helped", "unhelped", "none"], who);
    // Every view leaves out questions kept quietly outside today's help channels (SHOWN in store.ts).
    const shown = shownIn((await core.settings(guild)).helpChannels);
    const checks = await questionChecks(ctx, guild);
    const params: Array<string | number> = [guild, shown];
    let from: string;
    if (view === "waiting") {
      from = `from helpdesk_questions where guild_id = ? and ${SHOWN} and ${WAITING_OR_CHECKED}`;
      params.push(checkedIds(checks), now - LIMITS.keepMs);
    } else if (view === "rated") {
      // Never a question asked privately: answered ones are counted, never listed.
      from = `from helpdesk_questions where guild_id = ? and ${SHOWN} and asked_at >= ? and rating = -1 and ${NOT_PRIVATE}
        and exists (select 1 from json_each(notes) where value = ?)`;
      params.push(now - LIMITS.keepMs, numberArg(args.note, who));
    } else {
      params.push(now - LIMITS.keepMs);
      if (view === "unanswered") {
        from = `from (select *, count(*) over (partition by ${WORDING}) as times,
          row_number() over (partition by ${WORDING} order by asked_at desc, id desc) as place
          from helpdesk_questions where guild_id = ? and ${SHOWN} and asked_at >= ? and ${OPEN}) where place = 1`;
      } else {
        from = `from helpdesk_questions where guild_id = ? and ${SHOWN} and asked_at >= ?
          and (${NOT_PRIVATE} or ${OPEN} or handed_at > 0)`;
        if (what !== "all") from += ` and ${({ answered: "status = 'answered' and mode in ('notes', 'general')", quoted: "status = 'quoted'", unknown: OPEN, handed: "handed_at > 0", removed: "status = 'removed'" })[what]}`;
        if (rating !== "all") { from += " and rating = ?"; params.push({ helped: 1, unhelped: -1, none: 0 }[rating]); }
      }
    }
    if (q && view !== "rated") {
      from += ` and (text like ? escape '\\' collate nocase or user_name like ? escape '\\' collate nocase${view === "all" ? " or user_id = ?" : ""})`;
      params.push(like(q), like(q));
      if (view === "all") params.push(q);
    }
    // `from` is made of fixed pieces picked by checked choices; every value in it is a bound `?`.
    const countSql = `select count(*) as total ${from}`;
    const rowsSql = `select * ${from} order by ${view === "waiting" ? "coalesce(nullif(handed_at, 0), asked_at), id" : "asked_at desc, id desc"} limit ? offset ?`;
    const [count] = await ctx.sql.query<{ total: number }>(countSql, ...params);
    const rows = await ctx.sql.query<Question & { times?: number }>(rowsSql, ...params, limit, offset);
    const norms = [...new Set(rows.filter(row => open(row) && row.text).map(row => row.norm))];
    const same = view !== "unanswered" && norms.length ? await ctx.sql.query<{ norm: string; total: number }>(SAME_SQL, guild, shown, JSON.stringify(norms)) : [];
    const byWording = new Map(same.map(row => [row.norm, row.total]));
    const ids = [...new Set(rows.filter(row => row.mode === "notes" || row.mode === "quote").flatMap(row => idList(row.notes)))];
    const sources = ids.length ? await ctx.sql.query<{ id: number; title: string }>(
      "select id, title from helpdesk_notes where guild_id = ? and id in (select value from json_each(?))", guild, JSON.stringify(ids)) : [];
    const titles = new Map(sources.map(row => [row.id, plainOf(row.title)]));
    // Times members wrote as Discord chips read in the server's own zone (one read of General's setting).
    const zone = await core.timezone(guild);
    return { rows: rows.map(row => questionRowOf(row, core, now, open(row) && row.text ? row.times ?? byWording.get(row.norm) ?? 1 : 1,
      titles, zone, checks[row.id] ?? "", view === "all" || view === "waiting")), total: count!.total };
  });
}

function noteRowOf(note: Note, recent: number): Row {
  const also = note.also.split(",").map(text => fitText(plainOf(text).trim(), 100)).filter(Boolean).slice(0, 25);
  const source = ["import", "file", "setup", "tickets"].includes(note.source) ? note.source : "staff";
  const row: Row = {
    id: note.id, title: plainOf(note.title), tag: PAGE.source[source]!, uses: note.uses, helpful: note.helpful, unhelpful: note.unhelpful,
    body: fitText(tidy(note.body), 1_500), also_list: also,
    source_line: source === "staff" ? PAGE.sourceLine.staff(nameOf(note.author_name)) : source === "file" ? PAGE.sourceLine.file(fitText(plainOf(note.source_file).trim(), 100))
      : source === "import" ? PAGE.sourceLine.import : source === "setup" ? PAGE.sourceLine.setup : PAGE.sourceLine.tickets,
    uses_line: PAGE.uses(note.uses, recent, note.helpful, note.unhelpful),
  };
  if (also.length) row.also_line = also.join(", ");
  if (note.unhelpful >= note.helpful + 3) Object.assign(row, { flag: PAGE.flagged, flag_tone: "danger" });
  if (note.source === "import") {
    if (note.source_channel) row.source_channel = note.source_channel;
    if (note.source_message) { row.source_message = note.source_message; row.remove_line = PAGE.comesBack; }
    row.detach_line = PAGE.detach;
  }
  row.remove_line ??= PAGE.cantUndo;
  return row;
}

/**
 * The code's starter notes as rows, as they will be once the bot's first event here writes them (ids 1 to n: they are a
 * server's first notes). For a page opened before that, filtered and paged as the notes table would be.
 */
function starterNotes(args: Args = {}) {
  const q = typeof args.q === "string" ? args.q.trim().toLowerCase() : "";
  const shown = STARTER_NOTES.map((note, index): Note => ({
    ...clean({ title: note.title, body: note.body, also: note.also ?? "" }), id: index + 1, source: "setup", source_channel: "", source_message: "",
    source_file: "", author_name: "", uses: 0, helpful: 0, unhelpful: 0,
  })).filter(note => (args.source === undefined || args.source === "all" || args.source === "setup") && args.show !== "flagged"
    && (!q || [note.title, note.body, note.also].some(text => text.toLowerCase().includes(q))));
  if (args.order === "title") shown.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()) || a.id - b.id);
  if (args.order === "newest") shown.reverse();
  const page = typeof args.page === "number" && args.page >= 1 ? args.page : 1, limit = typeof args.limit === "number" && args.limit >= 1 ? Math.min(args.limit, 10) : 10;
  return { rows: shown.slice((page - 1) * limit, page * limit).map(note => noteRowOf(note, 0)), total: shown.length };
}

async function notes(args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    const guild = who.guild.id, q = searchArg(args, who), { limit, offset } = pageOf(args, 10);
    const source = choice(args.source, ["all", "staff", "import", "file", "setup", "tickets"], who);
    const show = choice(args.show, ["all", "flagged", "unused"], who), order = choice(args.order, ["used", "newest", "title"], who);
    if (STARTER_NOTES.length && !(await readState(ctx, guild))?.seeded) return starterNotes({ ...args, q, source, show, order });
    let from = "from helpdesk_notes where guild_id = ?";
    const params: Array<string | number> = [guild];
    if (source === "staff") from += " and source not in ('import', 'file', 'setup', 'tickets')";
    else if (source !== "all") { from += " and source = ?"; params.push(source); }
    if (show !== "all") from += show === "flagged" ? " and unhelpful >= helpful + 3" : " and uses = 0";
    if (q) {
      from += " and (title like ? escape '\\' collate nocase or body like ? escape '\\' collate nocase or also like ? escape '\\' collate nocase)";
      params.push(like(q), like(q), like(q));
    }
    // `from` is made of fixed pieces picked by checked choices; every value in it is a bound `?`.
    const countSql = `select count(*) as total ${from}`;
    // Most used puts the notes rated down first: they're the ones misleading members.
    const rowsSql = `select * ${from} order by ${{ used: "unhelpful >= helpful + 3 desc, uses desc, id", newest: "created_at desc, id desc", title: "title collate nocase, id" }[order]} limit ? offset ?`;
    const [count] = await ctx.sql.query<{ total: number }>(countSql, ...params);
    const rows = await ctx.sql.query<Note>(rowsSql, ...params, limit, offset);
    const recent = rows.length ? await ctx.sql.query<{ id: number; total: number }>(
      RECENT_SQL, guild, shownIn((await core.settings(guild)).helpChannels), Date.now() - 30 * DAY, JSON.stringify(rows.map(row => row.id))) : [];
    const uses = new Map(recent.map(row => [row.id, row.total]));
    return { rows: rows.map(row => noteRowOf(row, uses.get(row.id) ?? 0)), total: count!.total };
  });
}

// ── Actions ──
async function question(args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    const manager = await staff(who, core), guild = who.guild.id;
    const action = choice(args.action, QUESTION_ACTIONS, who);
    if (args.action === undefined) who.refuse(PAGE.refusal.reload);
    const answer = textArg(args.answer, who).trim(), title = textArg(args.title, who).trim();
    const save = boolArg(args.save, who), tell = boolArg(args.tell, who), on = boolArg(args.on, who);
    if (args.question !== undefined) numberArg(args.question, who);
    if (action === "ping") {
      if (on === undefined) who.refuse(PAGE.refusal.reload);
      await setPing(ctx, guild, who.user.id, on);
      return pageWords(on ? PAGE.done.pingOn : PAGE.done.pingOff);
    }
    const id = numberArg(args.question, who), row = await getQuestion(ctx, guild, id);
    // A question the lists don't show (SHOWN) is gone here too: Teach would put its words in a note and in the answer.
    const { helpChannels } = await core.settings(guild);
    if (!row || !shownRow(row, helpChannels)) who.refuse(PAGE.refusal.gone);
    const recent = row.asked_at >= Date.now() - LIMITS.keepMs;
    if (action === "check" || action === "uncheck") {
      if (askedPrivately(row)) who.refuse(PAGE.refusal.gone);
      if (action === "check" && !recent) who.refuse(PAGE.refusal.checkOld);
      if (action === "check" && aiPending(row)) who.refuse(PAGE.refusal.answering);
      if (!(await setQuestionCheck(ctx, guild, row, action === "check" ? who.user.id : "", helpChannels))) who.refuse(PAGE.refusal.checksFull);
      if (action === "uncheck") await dropFinishedDeletion(ctx, guild, row, helpChannels);
      return pageWords(action === "uncheck" && waiting(row) ? PAGE.done.uncheckRequest : PAGE.done[action]);
    }
    // The question's state (answered, dismissed, done, taken) is workQuestion's to check, for the cards and lists too;
    // the form's own checks below are for a question still in that state, so a stale one hears that first.
    const marked = (action === "answer" || action === "take" || action === "done") && recent && !askedPrivately(row) && Boolean((await questionChecks(ctx, guild))[id]);
    const followUp = marked && (action === "take" || (action === "answer" && !helpRequest(row)));
    if (action === "answer" && aiPending(row)) who.refuse(PAGE.refusal.answering);
    if (action === "answer" && !helpRequest(row) && recent && !askedPrivately(row) && staffAnswered(row)) {
      who.refuse(marked ? PAGE.staffAnsweredAlready : PAGE.refusal.answeredAlready);
    }
    if ((action === "answer" || action === "take") && !marked && !helpRequest(row)) who.refuse(PAGE.refusal.leftWaiting);
    const current = action === "teach" || action === "dismiss" ? open(row) : waiting(row) || followUp;
    if (current && action === "answer" && !canAnswer(row)) who.refuse(askedPrivately(row) ? PAGE.answerPrivate(`/${core.command("ask")}`) : PAGE.answerVoice);
    if (current && (action === "answer" || action === "teach") && !answer) who.refuse(PAGE.refusal.writeAnswer);
    if (current && action === "teach" && askedPrivately(row)) {
      // Asked privately: they can't be told, so only a note helps, under a title of the staff's own (never their words).
      // An old tab that sends no switch counts as off, as the switch starts.
      if (save !== true) who.refuse(PAGE.refusal.privateUnsaved);
      if (!title) who.refuse(PAGE.refusal.privateUntitled);
    }
    if (current && action === "teach" && save === false && (tell === false || !tellOk(row, Date.now()))) who.refuse(PAGE.refusal.nothingToDo);
    // Told only where the page's own check allows it (the plain function checks the mode alone).
    const told = tell !== false && tellOk(row, Date.now());
    const result = await workQuestion(ctx, core, guild, who.user, id, action, { answer, save, title, tell: told }, { manager, followUp });
    if (!result.ok && result.why === "claimed") who.refuse(PAGE.refusal.claimed(nameOf(row.claimed_by) || PAGE.someone));
    if (!result.ok) refused(who, result);
    const name = nameOf(row.user_name) || PAGE.them;
    if (action === "take") return pageWords(PAGE.done.take);
    if (action === "done") return pageWords(marked ? PAGE.done.doneMarked : PAGE.done.done);
    if (action === "dismiss") return pageWords(PAGE.done.dismissed(result.same ?? 1));
    if (action === "teach") {
      // Told when it could be: the switch on (or not shown) and the question still where it was asked.
      const untold = tell !== false && tellOk(row, Date.now()) && !result.told ? PAGE.done.notTold(name) : "";
      if (result.saved) return pageWords(PAGE.done.taught(titleOf(result.title ?? "")), result.told ? PAGE.done.told(name) : untold);
      return pageWords(result.told ? PAGE.done.told(name) : PAGE.done.answeredOnly, untold, PAGE.done.noNote);
    }
    const words = result.posted ? PAGE.done.posted(name) : result.fallback === "reply" ? PAGE.done.postedInReply : PAGE.done.notPosted(name);
    return pageWords(words, result.saved ? PAGE.done.savedToo : "", marked && (result.posted || result.fallback === "reply") ? PAGE.done.markCleared : "");
  });
}

function alsoArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (!Array.isArray(value) || value.length > 25 || value.some(text => typeof text !== "string")) who.refuse(PAGE.refusal.reload);
  const also = (value as string[]).map(text => text.trim()).filter(Boolean).join(", ");
  if (also.length > 300) who.refuse(PAGE.refusal.alsoTooLong);
  return also;
}

async function note(args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    await staff(who, core);
    const action = choice(args.action, ["edit", "remove"], who), id = numberArg(args.note, who), guild = who.guild.id;
    if (args.action === undefined) who.refuse(PAGE.refusal.reload);
    const title = textArg(args.title, who).trim(), body = textArg(args.body, who).trim(), also = alsoArg(args.helpdesk_also, who);
    // A starter note the page listed before the bot's first event here is written now, under the id it showed.
    await ensureState(ctx, core, guild);
    if (!(await getNote(ctx, guild, id))) who.refuse(PAGE.refusal.noteGone);
    if (action === "edit" && (!title || !body)) who.refuse(PAGE.refusal.writeNote);
    const result = action === "edit" ? await editNote(ctx, core, guild, id, { title, body, also }) : await deleteNote(ctx, guild, id);
    if (!result.ok) refused(who, result, true);
    return pageWords(action === "edit" ? PAGE.done.noteSaved(titleOf(result.title)) : PAGE.done.removed(titleOf(result.title)));
  });
}

async function add(args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    await staff(who, core);
    if (!Array.isArray(args.helpdesk_new) || args.helpdesk_new.length > 10) who.refuse(PAGE.refusal.reload);
    const rows: Array<{ title: string; body: string; also: string }> = [];
    for (const value of args.helpdesk_new) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) who.refuse(PAGE.refusal.reload);
      const row = value as Args, title = textArg(row.title, who).trim(), body = textArg(row.body, who).trim(), also = alsoArg(row.helpdesk_also, who);
      if (!title && !body && !also) continue;
      if (!title || !body) who.refuse(PAGE.refusal.writeNote);
      rows.push({ title, body, also });
    }
    if (!rows.length) who.refuse(PAGE.refusal.noNotes);
    const result = await addNotes(ctx, core, who.guild.id, who.user, rows);
    if (!result.ok) refused(who, result);
    return pageWords(result.full && result.saved < rows.length ? PAGE.done.addedSome(result.saved, rows.length - result.saved)
      : PAGE.done.added(result.saved, titleOf(result.titles[0] ?? "")));
  });
}

function importDone(who: PageCaller, result: Imported) {
  if (result.kind === "staff") who.refuse(PAGE.refusal.staffChannel);
  if (result.kind === "unreadable") who.refuse(PAGE.refusal.cantRead(titleOf(result.name)));
  const name = titleOf(result.name);
  const main = result.existing ? PAGE.done.reimported(result.updated, result.added, result.removed, name)
    : result.added ? PAGE.done.imported(result.added, result.used, name) : result.used ? "" : PAGE.done.nothingUsable(name);
  const words = pageWords(main, result.full ? PAGE.done.full(LIMITS.notes) : "", result.skipped ? PAGE.done.skipped(result.skipped) : "",
    result.pictures ? PAGE.done.pictures(result.pictures) : "", result.hidden ? PAGE.done.hidden : "", result.more ? PAGE.done.more : "");
  return words.done ? words : pageWords(PAGE.done.full(LIMITS.notes));
}

/**
 * The bot reads a channel's messages for the person on the page only when they may read them in Discord themselves
 * (View Channel and Read Message History there, asked fresh): Manage Server alone doesn't let them see every channel.
 */
async function mayRead(who: PageCaller, ctx: Ctx, channel: string, refusal: string = PAGE.refusal.cantSeeChannel): Promise<void> {
  let held: readonly string[] | null;
  try { held = await ctx.discord.memberPermissions(who.guild.id, who.user.id, channel); }
  catch (error) { if (isBusy(error)) throw error; return who.refuse(PAGE.refusal.cantCheckChannel); }
  if (!held?.includes("view") || !held.includes("history")) who.refuse(refusal);
}

/** A General setting saved, or the person told why not in the page's words (core's check throws on a value that doesn't fit). */
async function general(who: PageCaller, save: () => Promise<void>, words: string): Promise<void> {
  try { await save(); }
  catch (error) { if (isBusy(error)) throw error; who.refuse(words); }
}

const settingArgName = (key: string) => ["helpChannels", "staffChannel", "pingRole", "staffRoles"].includes(key) ? `helpdesk_${key}` : key;

function settingArg(key: keyof typeof SETTINGS, args: Args, who: PageCaller): HelpdeskSettings[keyof HelpdeskSettings] {
  const value = args[settingArgName(key)], setting = SETTINGS[key];
  if (value === undefined) {
    if (setting.kind === "channel" || setting.kind === "role") return null;
    if (setting.kind === "text") return "";
    if (setting.kind === "number") who.refuse(PAGE.refusal.number(setting.label));
    who.refuse(PAGE.refusal.reload);
  }
  switch (setting.kind) {
    case "channel": case "role": return idArg(value, who);
    case "channels": return idsArg(value, who);
    case "text": return textArg(value, who);
    case "toggle": return boolArg(value, who)!;
    case "choice": return textArg(value, who);
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) who.refuse(PAGE.refusal.reload);
      return value;
  }
}

async function settings(args: Args, who: PageCaller, ctx: Ctx, core: HelpdeskCore) {
  return guarded(who, async (who: PageCaller) => {
    await staff(who, core);
    const guild = who.guild.id, action = choice(args.action, ["save", "import", "reread", "unsync", "recheck"], who);
    if (args.action === undefined) who.refuse(PAGE.refusal.reload);
    // Only the fields this action or form can send are accepted, including fields hidden by code defaults.
    const part = choice(args.part, ["where", "how", "requests", "staff"], who);
    const parts: Record<string, string[]> = {
      where: ADDRESSED_ONLY ? ["answerAddressed"] : ["helpChannels", "answerAddressed", "whenUnknown"],
      how: ["topic", "confidence", "dailyAnswers", "perPerson"],
      requests: ROLE_PINGS ? ["staffChannel", "pingRole", "unknownToStaff"] : ["staffChannel", "unknownToStaff"],
      staff: ["staffRoles", "timezone"],
    };
    if (action === "save" && args.part === undefined) who.refuse(PAGE.refusal.reload);
    const keys = parts[part]!;
    const allowed = action === "save" ? ["action", "part", ...keys.map(settingArgName)]
      : ["action", ...(action === "import" ? ["helpdesk_channel"] : action === "reread" || action === "unsync" ? ["synced"] : [])];
    if (Object.keys(args).some(key => !allowed.includes(key))) who.refuse(PAGE.refusal.reload);
    if (action === "recheck") {
      await recheckRequests(ctx, core, guild);
      await core.problem(guild, "answer", null);
      return pageWords(PAGE.done.rechecked);
    }
    const current = await core.settings(guild);
    if (action !== "save") {
      const channel = idArg(action === "import" ? args.helpdesk_channel : args.synced, who);
      if (action !== "import" && !current.syncChannels.includes(channel)) who.refuse(PAGE.refusal.notSynced);
      if (action === "unsync") {
        await core.setSetting(guild, "syncChannels", current.syncChannels.filter(id => id !== channel));
        await settingsChanged(guild, ["syncChannels"], ctx, core);
        return pageWords(PAGE.done.unsynced);
      }
      await mayRead(who, ctx, channel);
      await ensureState(ctx, core, guild);
      return importDone(who, await importChannel(ctx, core, guild, channel, who.user, true));
    }
    // Every value is checked as /settings checks it (each channel or role as this server's) before any is saved; then
    // each changed one is saved, as /settings saves it, and the module hears the keys that changed.
    const changes: Array<[keyof typeof SETTINGS, HelpdeskSettings[keyof HelpdeskSettings]]> = [];
    for (const key of keys.filter(key => key !== "staffRoles" && key !== "timezone") as Array<keyof typeof SETTINGS>) {
      // checkSettingIn: a channel or role must also be one of this server's (one read of its list).
      const check = await core.checkSettingIn(guild, key, settingArg(key, args, who));
      if (!check.ok) who.refuse(check.words);
      if (JSON.stringify(check.value) !== JSON.stringify(current[key])) changes.push([key, check.value as HelpdeskSettings[keyof HelpdeskSettings]]);
    }
    // A help channel's questions show on this page: one the person adds must be one they may read in Discord themselves
    // (View Channel and Read Message History, asked fresh), as for an import. Ones already saved need no check.
    for (const [key, value] of changes) {
      if (key !== "helpChannels") continue;
      for (const channel of (value as string[]).filter(id => !current.helpChannels.includes(id))) await mayRead(who, ctx, channel, PAGE.refusal.cantSeeHelpChannel);
    }
    // The server's staff roles and time zone are General's, shared by every module: checked here, saved only through
    // core.setGeneral. A role must be this server's, never @everyone or a bot's or integration's own (checkSettingIn).
    let roles: string[] | null = null, zone: string | null = null;
    if (part === "staff") {
      if (args.helpdesk_staffRoles !== undefined) {
        const check = await core.checkSettingIn(guild, "staffRoles", [...new Set(idsArg(args.helpdesk_staffRoles, who))]);
        if (!check.ok) who.refuse(check.words);
        roles = check.value as string[];
        // With verification in the bot, its Verified role as a staff role would make everyone who verifies staff in
        // every module: refused as verification's own page refuses it, saved or not.
        const verified = await core.module("verification")?.verifiedRole(guild);
        if (verified && roles.includes(verified)) who.refuse(PAGE.refusal.verifiedStaff);
        if (JSON.stringify(roles) === JSON.stringify(await core.staffRoles(guild))) roles = null;
      }
      // Read as /settings reads a typed zone ("london" is Europe/London); empty is UTC.
      zone = canonicalZone(textArg(args.timezone, who).trim() || "UTC");
      if (zone === null) who.refuse(PAGE.refusal.zone);
      if (zone === (await core.timezone(guild))) zone = null;
    }
    const changed: string[] = [];
    for (const [key, value] of changes) {
      await core.setSetting(guild, key, value as never);
      changed.push(key);
    }
    if (roles) {
      await general(who, () => core.setGeneral(guild, "staffRoles", roles!), PAGE.refusal.roles);
      changed.push("core.staffRoles");
    }
    if (zone) {
      await general(who, () => core.setGeneral(guild, "timezone", zone!), PAGE.refusal.zone);
      changed.push("core.timezone");
    }
    if (changed.length) await settingsChanged(guild, changed, ctx, core);
    return pageWords(changed.length ? PAGE.done.saved : PAGE.done.unchanged);
  });
}

// ── Shapes ──
// Closed schemas list every field the page reads; a field that doesn't apply is left out (the subset has no null).
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const listOf = (items: JsonSchema, most: number): JsonSchema => ({ type: "array", items, maxItems: most });
/** A Discord id as the page sends one (the pickers' and the rows'): checked again before anything is kept under it. */
const id: JsonSchema = { type: "string", maxLength: 21 };
const choicesOf = (choices: Readonly<Record<string, string>>) => oneOf(...Object.keys(choices));
/** 30 days of questions at a busy server's few thousand a day, 10 a page. */
const paging = { page: { type: "integer", minimum: 1, maximum: 10_000 } as JsonSchema, limit: { type: "integer", minimum: 1, maximum: 200 } as JsonSchema, q: { type: "string", maxLength: 200 } as JsonSchema };
const listOutput = (row: JsonSchema) => object({ rows: listOf(row, 200), total: integer });
const emptyList = { rows: [], total: 0 };
const done = object({ done: string });

const settingValues = object({
  helpChannels: listOf(id, 10), answerAddressed: boolean, staffChannel: id, pingRole: id, topic: string,
  confidence: choicesOf(SETTINGS.confidence.choices), whenUnknown: choicesOf(SETTINGS.whenUnknown.choices),
  unknownToStaff: choicesOf(SETTINGS.unknownToStaff.choices), dailyAnswers: integer, perPerson: integer,
  staffRoles: listOf(id, 25), timezone: string,
}, ["helpChannels", "answerAddressed", "topic", "confidence", "whenUnknown", "unknownToStaff", "dailyAnswers", "perPerson", "staffRoles", "timezone"]);
/** The settings a server with none saved has: the defaults in settings.ts, and General's. */
const defaultSettings = {
  helpChannels: [], answerAddressed: !CHAT_MODULE, topic: SETTINGS.topic.default, confidence: SETTINGS.confidence.default,
  whenUnknown: SETTINGS.whenUnknown.default, unknownToStaff: SETTINGS.unknownToStaff.default, dailyAnswers: DAILY_ANSWERS,
  perPerson: SETTINGS.perPerson.default, staffRoles: [], timezone: "UTC",
};

const overviewOutput = object({
  ...fields(integer, "waiting unanswered asked answered helped unhelped written daily_answers notes used_week flagged"),
  ...fields(string, "unanswered_hint asked_hint helped_hint written_hint written_off_line down_line problems_line setup_line setup_steps tickets_line notes_unit used_unit files_line"),
  ...fields(boolean, "ping_on show_help_channels show_ping_role days_any"), problem_channel: id, written_tone: oneOf("warning"),
  days: listOf(object({ id: string, label: string, ...fields(integer, "written quoted unknown handed") }), 31),
  synced: listOf(object({ id: string, channel_id: id, notes_line: string }), 10),
  settings: settingValues,
}, [
  "waiting", "unanswered", "unanswered_hint", "asked", "answered", "helped", "unhelped", "helped_hint", "written", "written_hint",
  "daily_answers", "notes", "used_week", "flagged", "notes_unit", "ping_on", "show_help_channels", "show_ping_role", "days", "synced", "settings",
]);
/**
 * A new server's page, before the bot's first event there: the code's defaults (its starter notes, the settings'
 * defaults) and the first setup step. The file commands can't be named yet: their names depend on the bot.
 */
const overviewEmpty = {
  waiting: 0, unanswered: 0, unanswered_hint: PAGE.unansweredTimes(0), asked: 0, answered: 0, helped: 0, unhelped: 0, helped_hint: PAGE.helpedHint(0),
  written: 0, written_hint: PAGE.written, daily_answers: DAILY_ANSWERS,
  ...((DAILY_ANSWERS as number) === 0 ? { written_off_line: PAGE.writtenOff } : {}), notes: STARTER_NOTES.length, used_week: 0,
  ...(STARTER_NOTES.length ? { used_unit: PAGE.usedUnit(STARTER_NOTES.length) } : {}),
  flagged: 0, notes_unit: PAGE.notesUnit(LIMITS.notes), ping_on: false, show_help_channels: !ADDRESSED_ONLY, show_ping_role: ROLE_PINGS,
  ...setupOf(STARTER_NOTES.length, { staffChannel: null, helpChannels: [] }), files_line: PAGE.filesUnnamed,
  days: [], synced: [], settings: defaultSettings,
};

/** A question's row: every view's, and its window's. The `can_*` flags only hide buttons; the methods check again. */
const questionRow = object({
  id: integer, at: number, times: integer, checked_by: id,
  ...fields(string, "name text spoiler_text said tag tone rating_tag rating_tone channel_id message_id where_line sources_line stands_line staff_answer times_line missing_line teach_line dismiss_line title_default tell_why"),
  ...fields(boolean, "tell_ok can_take can_answer can_done can_teach can_dismiss save_default checked can_check can_uncheck"),
}, ["id", "at", "name", "said", "tag", "tone", "tell_ok", "can_take", "can_answer", "can_done", "can_teach", "can_dismiss", "save_default", "checked", "checked_by", "can_check", "can_uncheck"]);
const questionsInput = object({
  ...paging, view: oneOf("waiting", "unanswered", "all", "rated"), note: { type: "integer", minimum: 1 },
  what: oneOf("all", "answered", "quoted", "unknown", "handed", "removed"), rating: oneOf("all", "helped", "unhelped", "none"),
}, ["view"]);

const noteRow = object({
  id: integer, ...fields(integer, "uses helpful unhelpful"), also_list: listOf(string, 25),
  ...fields(string, "title tag flag flag_tone body also_line source_line source_channel source_message uses_line detach_line remove_line"),
}, ["id", "uses", "helpful", "unhelpful", "also_list", "title", "tag", "body", "source_line", "uses_line", "remove_line"]);
const notesInput = object({
  ...paging, source: oneOf("all", "staff", "import", "file", "setup", "tickets"), show: oneOf("all", "flagged", "unused"),
  order: oneOf("used", "newest", "title"),
}, []);

const questionInput = object({
  action: oneOf(...QUESTION_ACTIONS), question: { type: "integer", minimum: 1 },
  answer: string, save: boolean, title: string, tell: boolean, on: boolean,
}, ["action"]);
const chips = listOf(string, 25);
const noteInput = object({ action: oneOf("edit", "remove"), note: { type: "integer", minimum: 1 }, title: string, body: string, helpdesk_also: chips }, ["action", "note"]);
const addInput = object({ helpdesk_new: listOf(object({ title: string, body: string, helpdesk_also: chips }, []), 10) }, ["helpdesk_new"]);
const settingsInput = object({
  action: oneOf("save", "import", "reread", "unsync", "recheck"), part: oneOf("where", "how", "requests", "staff"),
  helpdesk_helpChannels: listOf(id, 10), answerAddressed: boolean, whenUnknown: choicesOf(SETTINGS.whenUnknown.choices),
  topic: string, confidence: choicesOf(SETTINGS.confidence.choices), dailyAnswers: number, perPerson: number,
  helpdesk_staffChannel: id, helpdesk_pingRole: id, unknownToStaff: choicesOf(SETTINGS.unknownToStaff.choices),
  helpdesk_staffRoles: listOf(id, 25), timezone: string, helpdesk_channel: id, synced: id,
}, ["action"]);

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, empty: overviewEmpty, output: overviewOutput },
    questions: { needs, run: questions, empty: emptyList, input: questionsInput, output: listOutput(questionRow) },
    notes: { needs, run: notes, empty: starterNotes(), input: notesInput, output: listOutput(noteRow) },
  },
  methods: {
    question: { needs, run: question, input: questionInput, output: done },
    note: { needs, run: note, input: noteInput, output: done },
    add: { needs, run: add, input: addInput, output: done },
    settings: { needs, run: settings, input: settingsInput, output: done },
  },
};
