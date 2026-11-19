// Application lists, windows and live previews. These read the server's rows without changing them.
import type { Ctx, GuildRole, Json } from "camel-bots";
import { fillTemplate, fitText, joinList, userMention, type PageCaller } from "../core/index.ts";
import { DAY, LOCK_ACCEPTED, LOCK_DENIED, MAX_POSITIONS, MAX_QUESTIONS, PING_MAX } from "./config.ts";
import { COPY, PAGE, inWords } from "./copy.ts";
import { roleProblem } from "./builder.ts";
import { panelMessage } from "./panel.ts";
import { PRESET_NAMES } from "./positions.ts";
import { canReviewAny, isOpen, isSent, reviewState } from "./reviewers.ts";
import { SETTINGS, type AppsCore, type AppsSettings } from "./settings.ts";
import { reviewAccessRoles } from "./setup.ts";
import { changedSince, defaultPositions, getApp, listAnswers, listPanels, listPositions, type App, type Facts, type Note, type Notes, type Outcome, type Position, type Vote } from "./store.ts";
import { createdAt, safe } from "./views.ts";

export type Args = Record<string, unknown>;
/** What a manager wrote and edits again (a position's words): no control characters (line breaks stay) and no direction marks. */
export const cleanSource = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
/**
 * The page's one cleaner for words it shows (answers, notes, reasons, AI notes, names): hidden characters first, so a
 * split mention can't rebuild one, then Discord's markup as words, never as markup or a bare id.
 */
export const cleanText = (text: string) => cleanSource(text).replace(/[\u200b-\u200d\u2060-\u2064\ufeff]/g, "")
  .replace(/<@!?\d+>/g, PAGE.markup.user).replace(/<@&\d+>/g, PAGE.markup.role).replace(/<#\d+>/g, PAGE.markup.channel)
  .replace(/<t:(-?\d+)(?::[a-zA-Z])?>/g, (_, s: string) => { const d = new Date(Number(s) * 1000); return Number.isNaN(d.getTime()) ? PAGE.markup.date : PAGE.date(d); })
  .replace(/<\/([^:>]+):\d+>/g, "/$1").replace(/<a?:(\w+):\d+>/g, ":$1:").replace(/\d{15,}/g, PAGE.markup.id);
export const clean = (name: string) => fitText(cleanText(name).trim(), 100);
/** A position's emoji as its Field takes it: one of the server's own (<:name:id>), or a short emoji with no markup. */
const emojiOf = (emoji: string) => /^<a?:\w{2,32}:\d{15,21}>$/.test(emoji) ? emoji : /[<>]|\d{15,}/.test(emoji) || emoji.length > 32 ? "" : cleanSource(emoji);
export const isId = (value: unknown): value is string => typeof value === "string" && /^\d{15,21}$/.test(value);
const like = (q: string) => "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
/** A tile's or table's time, to whole days past a day, whole hours past an hour, else whole minutes ("26d", not "26d 30m"). */
const round = (ms: number) => {
  const unit = ms >= DAY ? DAY : ms >= 3_600_000 ? 3_600_000 : 60_000;
  return Math.max(1, Math.floor(ms / unit)) * unit;
};
const titleOf = (p: { emoji: string; name: string } | { emoji: string; position_name: string }) =>
  clean(p.emoji + " " + ("name" in p ? p.name : p.position_name));
const avatarOf = (id: string, stored: string) => stored.startsWith("https://cdn.discordapp.com/") ? stored
  : "https://cdn.discordapp.com/embed/avatars/" + (isId(id) ? Number((BigInt(id) >> 22n) % 6n) : 0) + ".png";

function pageOf(args: Args, most: number, defaultLimit = 10) {
  const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
  const page = whole(args.page) ? Math.min(args.page, 1_000) : 1;
  const limit = Math.min(whole(args.limit) ? args.limit : defaultLimit, most);
  return { limit, offset: (page - 1) * limit };
}

export function choice<const T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.refusal.reload);
  return value as T;
}

export function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.refusal.reload);
  return value;
}

export async function pageApp(args: Args, who: PageCaller, ctx: Ctx) {
  if (typeof args.app !== "number" || !Number.isSafeInteger(args.app) || args.app < 1) who.refuse(PAGE.refusal.reload);
  const app = await getApp(ctx, who.guild.id, args.app);
  if (!app || !isSent(app)) who.refuse(PAGE.refusal.gone);
  return app;
}

export function roleNames(ctx: Ctx, guild: string) {
  let pending: Promise<GuildRole[] | null> | undefined;
  const all = () => pending ??= ctx.discord.listRoles(guild).catch(() => null);
  const name = async (id: string) => {
    const roles = await all();
    if (!roles) return PAGE.role;
    const role = roles.find(r => r.id === id);
    return role ? clean(role.name) || PAGE.role : PAGE.deletedRole;
  };
  return { all, name, list: async (ids: readonly string[], last = "and") => joinList(await Promise.all(ids.map(name)), last) };
}

async function openCounts(ctx: Ctx, guild: string) {
  return ctx.sql.query<{ position_id: string; waiting: number; interview: number; oldest: number | null; missing: number }>(
    "select position_id, count(*) as waiting, sum(status = 'interview') as interview, min(case when status = 'waiting' then sent_at end) as oldest, sum(review_message_id = '') as missing from applications_apps where guild_id = ? and status in ('waiting','interview') group by position_id", guild);
}

export async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const guild = who.guild.id, now = Date.now();
  const settings = await core.settings(guild), open = await openCounts(ctx, guild);
  // Rank decision times twice: within each position and across the whole server. Average the middle one or two.
  const decisions = await ctx.sql.query<{ position_id: string | null; accepted: number; denied: number; median: number | null }>(
    `with recent as (select position_id, status, decided_at - sent_at as ms from applications_apps
      where guild_id = ? and status in ('accepted','denied') and decided_at between ? and ?),
      both as (select * from recent union all select null, status, ms from recent),
      ranked as (select *, row_number() over (partition by position_id order by ms nulls last) as i, count(ms) over (partition by position_id) as n from both)
      select position_id, sum(status = 'accepted') as accepted, sum(status = 'denied') as denied,
        avg(case when i between (n + 1) / 2 and (n + 2) / 2 then ms end) as median from ranked group by position_id`, guild, now - 30 * DAY, now);
  const overall = decisions.find(row => row.position_id === null);
  const all = await listPositions(ctx, guild);
  const positions = [...all.filter(p => !p.removed), ...all.filter(p => p.removed)].flatMap(p => {
    const o = open.find(r => r.position_id === p.id), d = decisions.find(r => r.position_id === p.id);
    if (p.removed && !o) return [];
    return [{ ...positionTile(p), waiting: o?.waiting ?? 0, accepted: d?.accepted ?? 0,
      ...(o?.oldest != null ? { oldest_ms: round(now - o.oldest) } : {}), ...(d?.median != null ? { decide_ms: round(d.median) } : {}) }];
  });
  const oldest = open.reduce((min, r) => Math.min(min, r.oldest ?? Infinity), Infinity);
  const interview = open.reduce((n, r) => n + r.interview, 0), missing = open.reduce((n, r) => n + r.missing, 0);
  // Cards are missing because no review channel is set for them, or because the one set refused them.
  const unset = open.some(r => r.missing && !(all.find(p => p.id === r.position_id)?.reviewChannel ?? settings.reviewChannel));
  const [ping] = await ctx.sql.query("select user_id from applications_pings where guild_id = ? and user_id = ?", guild, who.user.id);
  const problems = (await core.problems(guild)).slice(0, 10);
  // The module's own problems in the page's words: who the bot couldn't give a role to, and the thread it couldn't open.
  const [failed] = problems.some(p => p.purpose === "roles") ? await ctx.sql.query<{ user_name: string }>(
    "select user_name from applications_apps where guild_id = ? and status = 'accepted' and failed_roles != '[]' order by decided_at desc limit 1", guild) : [];
  // The review channel the bot made: the roles still to let in or take out, by name, from its record.
  const access = problems.some(p => p.purpose === "review-access") ? await reviewAccessRoles(ctx, core, guild) : { notIn: [], stillIn: [] };
  const names = roleNames(ctx, guild), notIn = await names.list(access.notIn), stillIn = await names.list(access.stillIn);
  // A Reopen that couldn't change roles back: whose and which, from the application, which keeps them on record.
  const reopened = new Map<string, string>();
  for (const p of problems.filter(found => found.purpose.startsWith("roles-back:"))) {
    const app = await getApp(ctx, guild, Number(p.purpose.slice("roles-back:".length)));
    const kept = app?.given_roles ?? [], notBack = app?.taken_roles ?? [];
    reopened.set(p.purpose, PAGE.problem.reopenRoles(clean(app?.user_name ?? "") || PAGE.someone, await names.list(kept), await names.list(notBack), await names.list([...kept, ...notBack])));
  }
  // A post's problem by its kind, never Discord's or the host's words.
  const words = (p: { purpose: string; kind: string; text: string }) => p.purpose === "roles" ? PAGE.problem.roles(clean(failed?.user_name ?? "") || PAGE.someone, /^I couldn't take /.test(p.text))
    : p.purpose === "thread" ? PAGE.problem.thread : p.purpose === "review-access" ? PAGE.problem.reviewAccess(notIn, stillIn)
    : reopened.get(p.purpose) ?? PAGE.problem.post(p.kind, p.purpose);
  return { waiting: open.reduce((n, r) => n + r.waiting, 0), ...(interview ? { waiting_hint: PAGE.inInterview(interview) } : {}),
    ...(Number.isFinite(oldest) ? { oldest_ms: round(now - oldest) } : {}),
    ...(!Number.isFinite(oldest) ? { oldest_hint: PAGE.noneWaiting(interview > 0) } : settings.remindAfter > 0 && now - oldest > settings.remindAfter ? { oldest_hint: PAGE.pastReminder } : {}),
    accepted: overall?.accepted ?? 0, ...(overall?.denied ? { denied_hint: PAGE.denied(overall.denied) } : {}),
    ...(overall?.median != null ? { decide_ms: round(overall.median), decide_hint: PAGE.usualTime } : { decide_hint: PAGE.noDecisions }),
    positions, many_positions: positions.length >= 2, pinged: !!ping, ping_hint: PAGE.pingHint(PING_MAX),
    no_cards: missing, ...(missing ? { no_cards_line: PAGE.noCards(missing, unset) } : {}), help_line: PAGE.help(core.command("records")),
    // With no panel posted nobody can apply: Waiting says how to start.
    ...(!(await listPanels(ctx, guild)).length ? { no_panel_line: PAGE.noPanel } : {}),
    problems: problems.map(p => ({ id: p.purpose, text: words(p), at: p.at, ...(p.channel ? { channel: p.channel } : {}) })) };
}

const positionTile = (p: Position) => ({ id: p.id, title: p.removed ? PAGE.removed(titleOf(p)) : titleOf(p) });

/** What came before, as a row's phrase or the window's sentences. */
function beforeLine(facts: Facts, now: number, row = false) {
  const status = Object.keys(PAGE.outcomes).find(key => COPY.outcomes[key] === facts.lastOutcome);
  const outcome = status ? PAGE.outcomes[status]! : "";
  if (!facts.before) return row ? "" : PAGE.firstTime;
  return (row ? PAGE.beforeRow : PAGE.before)(facts.before, outcome, now - facts.lastAt);
}

/** The AI notes, as a row's phrase or the window's sentences. */
function aiLine(ai: Notes | null, row = false) {
  if (!ai || ai.state === "off") return "";
  if (ai.state === "reading") return row ? PAGE.aiReadingRow : PAGE.aiReading;
  if (ai.state === "failed") return (row ? PAGE.aiMissingRow : PAGE.aiMissing)(ai.why ?? "time");
  const count = Object.values(ai.flags).filter(flags => flags.length).length, fit = ai.overall === undefined ? undefined : ai.overall + 1;
  return row ? PAGE.aiRow(fit, count) : fit === undefined ? PAGE.aiOnly(count) : PAGE.aiFit(fit, count);
}

const decided = (status: string) => status === "accepted" || status === "denied";
const tone = (status: string): string => status === "accepted" ? "success" : status === "denied" ? "danger" : status === "withdrawn" ? "muted" : "default";
function decisionLine(app: Pick<App, "status" | "decided_at" | "reopened_at">, now: number, row = false) {
  if (app.decided_at !== null && decided(app.status)) return PAGE.decided(PAGE.tag[app.status]!, now - app.decided_at, row);
  if (app.status === "withdrawn" && app.decided_at !== null) return PAGE.withdrawn(now - app.decided_at, row);
  return app.status === "waiting" && app.reopened_at !== null ? PAGE.reopened(now - app.reopened_at, row) : "";
}

type ListApp = Pick<App, "number" | "user_id" | "user_name" | "status" | "emoji" | "position_name" | "decided_at" | "reason" | "reopened_at" | "answers_deleted_at"> &
  { sent_at: number; facts: string | null; ai: string | null };

const FILTER = ` from applications_apps where guild_id = ? and sent_at is not null and (? = 'all' or position_id = ?)
  and (? = 'all' or status in (select value from json_each(?))) and sent_at >= ?
  and (? = '' or number = ? or user_id = ? or user_name like ? escape '\\')`;
const COUNT = "select count(*) as n" + FILTER;
const LIST = "select number,user_id,user_name,status,emoji,position_name,decided_at,reason,reopened_at,answers_deleted_at,sent_at,facts,ai" + FILTER;
const OLDEST = LIST + " order by sent_at, number limit ? offset ?";
const NEWEST = LIST + " order by sent_at desc, number desc limit ? offset ?";

export async function list(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const guild = who.guild.id, now = Date.now(), { limit, offset } = pageOf(args, 25);
  const view = choice(args.view, ["waiting", "history"], who);
  const waiting = view === "waiting";
  const show = choice(args.show, ["open", "waiting", "interview"], who, "open");
  const order = choice(args.order, ["oldest", "newest"], who, "oldest");
  const outcome = choice(args.outcome, ["all", "open", "accepted", "denied", "withdrawn"], who, "all");
  const when = choice(args.when, ["all", "30d", "90d", "year"], who, "all");
  const position = args.position === undefined ? "all" : textArg(args.position, who);
  const all = await listPositions(ctx, guild);
  if (position !== "all" && !all.some(p => p.id === position)) who.refuse(PAGE.refusal.reload);
  const used = all.some(p => p.removed) ? await ctx.sql.query<{ position_id: string }>("select distinct position_id from applications_apps where guild_id = ?", guild) : [];
  const positions = positionChoices([...all.filter(p => !p.removed), ...all.filter(p => p.removed && used.some(r => r.position_id === p.id))]);
  const status = waiting ? show : outcome;
  const since = waiting || when === "all" ? 0 : now - (when === "year" ? 365 : when === "30d" ? 30 : 90) * DAY;
  const q = textArg(args.q, who).trim().slice(0, 100);
  const params = [guild, position, position, status, JSON.stringify(status === "open" ? ["waiting", "interview"] : [status]), since,
    q, /^#?\d{1,9}$/.test(q) ? Number(q.replace("#", "")) : null, isId(q) ? q : null, like(q)];
  const [count] = await ctx.sql.query<{ n: number }>(COUNT, ...params);
  const found = await ctx.sql.query<ListApp>(waiting && order === "oldest" ? OLDEST : NEWEST, ...params, limit, offset);
  const numbers = JSON.stringify(found.map(app => app.number));
  const votes = waiting && found.length ? await ctx.sql.query<{ number: number; up: number; down: number }>(
    "select number, sum(vote = 1) as up, sum(vote = -1) as down from applications_votes where guild_id = ? and number in (select value from json_each(?)) group by number", guild, numbers) : [];
  const notes = waiting && found.length ? await ctx.sql.query<{ number: number; n: number }>(
    "select number, count(*) as n from applications_notes where guild_id = ? and number in (select value from json_each(?)) group by number", guild, numbers) : [];
  const { remindAfter } = await core.settings(guild);
  const rows = found.map(app => {
    const facts: Facts | null = app.facts ? JSON.parse(app.facts) : null;
    const row = { id: String(app.number), number: app.number, user_id: app.user_id, name: clean(app.user_name) || PAGE.member, avatar: avatarOf(app.user_id, facts?.avatar ?? ""),
      sent_at: app.sent_at, position: titleOf(app), tag: PAGE.tag[app.status]!, tone: tone(app.status) };
    if (waiting) {
      const v = votes.find(r => r.number === app.number), line = aiLine(app.ai ? JSON.parse(app.ai) : null, true);
      if (app.status === "waiting") Object.assign(row, waitingTag(app.sent_at, now, remindAfter, true));
      // One's own application shows none of what reviewers say about it, as the cards keep it from the applicant.
      const review = app.user_id === who.user.id ? {} : { votes_line: PAGE.votes(v?.up ?? 0, v?.down ?? 0, notes.find(r => r.number === app.number)?.n ?? 0), ...(line ? { ai_line: line } : {}) };
      // Only the rows that applied before say so: the window says "First application here."
      return { ...row, ...review, ...(facts?.before ? { history_line: beforeLine(facts, now, true) } : {}) };
    }
    // History speaks as Waiting does: a waiting row's tag is how long, and the lines are phrases.
    if (app.status === "waiting") Object.assign(row, waitingTag(app.sent_at, now, remindAfter, true));
    const line = decisionLine(app, now, true) || (app.status === "waiting" ? PAGE.waitingRow : "");
    return { ...row, ...(line ? { decided_line: line } : {}), ...(decided(app.status) && app.reason ? { reason: fitText(cleanText(app.reason), 500) } : {}),
      ...(app.answers_deleted_at !== null ? { deleted_line: PAGE.answersDeleted(now - app.answers_deleted_at) } : {}) };
  });
  return { rows, total: count?.n ?? 0, positions };
}

const positionChoices = (shown: readonly Position[]) =>
  [{ label: PAGE.allPositions, value: "all" }, ...shown.map(p => ({ label: positionTile(p).title, value: p.id }))].slice(0, 25);

/** A waiting application's tag: how long it has waited (the row says only the time), amber past the reminder. */
const waitingTag = (sent: number, now: number, remindAfter: number, row: boolean) =>
  ({ tag: row ? inWords(now - sent) : PAGE.waitingFor(inWords(now - sent)), ...(remindAfter > 0 && now - sent > remindAfter ? { tone: "warning" } : {}) });

/** An answer's AI marks: its fit, muted, and its flags, in amber, as the AI line counts them. */
function marks(app: App, id: string) {
  const ai = app.ai;
  if (!ai) return {};
  const score = ai.state === "done" ? ai.fit[id] : undefined;
  const flags = (ai.flags[id] ?? []).flatMap(flag => {
    const key = Object.keys(COPY.flagNames).find(key => COPY.flagNames[key] === flag);
    if (key && PAGE.flags[key]) return [PAGE.flags[key]!];
    const match = /^same as (.+)'s answer \(<t:\d+:d>\)$/s.exec(flag);
    return match ? [PAGE.sameAs(clean(match[1]!.replace(/\\([\\*_~`|>#\[\]()-])/g, "$1").replace(/@\u200b/g, "@")))] : [];
  });
  const fit = score === undefined ? "" : PAGE.fits[score] ?? "";
  return { ...(fit ? { fit_line: PAGE.fitLine(fit) } : {}), ...(flags.length ? { flags_line: PAGE.flagsLine(flags) } : {}) };
}

/**
 * Ten answers a page must fit the 64,000-character answer as JSON: one of 4,000 characters is about 4,000, but quotes,
 * backslashes and line breaks count twice. Only such an answer is cut, to ANSWER_ROOM.
 */
const ANSWER_ROOM = 5_000;
function fitJson(text: string, room: number): string {
  let cut = text;
  for (let size = JSON.stringify(cut).length; size > room; size = JSON.stringify(cut).length) cut = fitText(cut, Math.floor((cut.length * room) / size) - 1);
  return cut;
}

async function answersPart(ctx: Ctx, guild: string, app: App, args: Args, own: boolean) {
  if (app.answers_deleted_at !== null || app.status === "withdrawn") return { rows: [], total: 0 };
  const { offset, limit } = pageOf(args, 10), answers = await listAnswers(ctx, guild, app.number);
  const rows = app.questions.slice(offset, offset + limit).map((q, i) => {
    const a = answers.get(q.id);
    const row = { id: q.id, question: PAGE.question(offset + i + 1, cleanText(q.text)), ...(own ? {} : marks(app, q.id)) };
    if (!a) return { ...row, skipped: true };
    const words = cleanText(a.text).slice(0, 4_000);
    const answer = fitJson(["one", "many", "yesno"].includes(q.kind) ? words.split("\n").join(", ") : words.replace(/\n{3,}/g, "\n\n"), ANSWER_ROOM);
    return { ...row, ...(answer ? { answer } : {}), ...(a.files ? { files_line: PAGE.files(a.files.names.length), thread_id: app.thread_id, message_id: a.message_id } : {}) };
  });
  return { rows, total: app.questions.length };
}

export async function roleProblems(roles: ReturnType<typeof roleNames>, name: string, failed: string[], outcome: Outcome) {
  const takes = outcome.takeFailed ?? [], gives = failed.filter(id => !takes.includes(id));
  return [outcome.noRole && PAGE.noRoleSet(name), outcome.left && PAGE.leftServer,
    gives.length && PAGE.roleRefused(await roles.list(gives)), takes.length && PAGE.takeRefused(await roles.list(takes)),
    outcome.grantFailed && PAGE.grantFailed, outcome.threadGone && PAGE.notTold].filter(Boolean).join(" ");
}

export async function application(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const app = await pageApp(args, who, ctx), guild = who.guild.id, viewer = who.user.id, own = app.user_id === viewer;
  if (args.part !== undefined) {
    if (choice(args.part, ["answers", "notes"], who) === "answers") return answersPart(ctx, guild, app, args, own);
    if (own) return { total: 0, rows: [] };
    const { offset, limit } = pageOf(args, 10, 5);
    const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from applications_notes where guild_id = ? and number = ?", guild, app.number);
    const notes = await ctx.sql.query<Note>("select id, user_id, text, at from applications_notes where guild_id = ? and number = ? order by id desc limit ? offset ?", guild, app.number, limit, offset);
    return { total: count?.n ?? 0, rows: notes.map(n => ({ id: String(n.id), user_id: n.user_id, text: fitText(cleanText(n.text), 1_000), at: n.at })) };
  }
  const now = Date.now(), settings = await core.settings(guild), roles = roleNames(ctx, guild);
  const position = (await listPositions(ctx, guild)).find(p => p.id === app.position_id);
  const state = await reviewState(ctx, core, guild, viewer, position?.reviewerRoles ?? []);
  const may = state === "ok" && !own, open = isOpen(app);
  const kept = app.answers_deleted_at === null && app.status !== "withdrawn";
  // A timed-out manager is refused at the page's door, so no button for them.
  const timedOut = state === "timedOut" || ((await core.member(guild, viewer))?.timedOutUntil ?? 0) > now;
  const canForget = !own && !timedOut && await core.isStaff(guild, viewer) && (state !== "reviewer" || await canReviewAny(ctx, core, guild, viewer));
  const flags = { can_accept: may && open, can_deny: may && open, can_interview: may && app.status === "waiting", can_vote: may && open,
    can_note: may && kept, can_join: may && kept && !!app.thread_id, can_reopen: may && kept && decided(app.status),
    can_roles: may && app.status === "accepted" && app.failed_roles.length > 0, can_retry_ai: may && open && app.ai?.state === "failed", can_forget: canForget };
  const name = clean(app.user_name) || PAGE.member, positionName = clean(app.position_name);
  const missing = own ? PAGE.missing.own : state === "reviewer" ? PAGE.missing.reviewer(positionName)
    : state === "timedOut" ? PAGE.missing.timedOut : !canForget ? PAGE.missing.notStaff : "";
  const [counts] = await ctx.sql.query<{ up: number; down: number; mine: number | null }>(
    "select count(case when vote = 1 then 1 end) as up, count(case when vote = -1 then 1 end) as down, max(case when user_id = ? then vote end) as mine from applications_votes where guild_id = ? and number = ?", viewer, guild, app.number);
  // One's own application hides its votes, notes and AI notes from them, as the cards keep them from the applicant.
  const mine = counts?.mine, up = own ? 0 : counts?.up ?? 0, down = own ? 0 : counts?.down ?? 0;
  const [noted] = own ? [] : await ctx.sql.query<{ n: number }>("select count(*) as n from applications_notes where guild_id = ? and number = ?", guild, app.number);
  const [made] = await ctx.sql.query<{ n: number }>("select count(*) as n from applications_apps where guild_id = ? and user_id = ?", guild, app.user_id);
  const votes = own ? [] : await ctx.sql.query<Vote>("select user_id, vote from applications_votes where guild_id = ? and number = ? order by at, user_id limit 25", guild, app.number);
  const voters = votes.map(v => ({ id: v.user_id, user_id: v.user_id, tag: v.vote === 1 ? PAGE.voteFor : PAGE.voteAgainst, tone: v.vote === 1 ? "success" : "danger" }));
  const others = await ctx.sql.query<{ position_name: string; emoji: string; status: string; decided_at: number | null }>(
    "select position_name, emoji, status, decided_at from applications_apps where guild_id = ? and user_id = ? and number != ? and sent_at is not null order by sent_at desc, number desc limit 5", guild, app.user_id, app.number);
  const wait = settings.reapplyWait;
  const row: Record<string, Json> = {
    ...flags, number: app.number, user_id: app.user_id, position: titleOf(app), tag: PAGE.tag[app.status]!, tone: tone(app.status),
    ...(app.status === "waiting" && app.sent_at !== null ? waitingTag(app.sent_at, now, settings.remindAfter, false) : {}),
    ai_done: !own && app.ai?.state === "done", has_answers: kept, voters, vote_for_label: PAGE.forLabel(mine === 1), vote_against_label: PAGE.againstLabel(mine === -1),
    // Votes and notes show while there are some, or the viewer can add one: never "yet" on an application nobody can review now.
    has_review: up + down + (noted?.n ?? 0) > 0 || flags.can_vote || flags.can_note, has_notes: (noted?.n ?? 0) > 0,
    again_choices: wait ? PAGE.againChoices(inWords(wait)) : PAGE.againChoicesNoWait, again_default: wait ? "wait" : "now",
    records_line: PAGE.recordsLine(name, made?.n ?? 1),
  };
  if (up || down || flags.can_vote) row.votes_line = PAGE.voteCount(up, down);
  const joined = app.facts?.joinedAt, sent = app.sent_at, before = app.facts ? beforeLine(app.facts, now) : PAGE.firstTime;
  if (isId(app.user_id)) row.account_at = createdAt(app.user_id);
  if (joined != null) row.joined_at = joined;
  row.about_line = sent === null ? before : `${before} ${PAGE.finished(inWords(sent - app.started_at), joined != null && joined <= sent && sent - joined < DAY)}`;
  if (sent !== null) row.sent_at = sent;
  const ai = own ? "" : aiLine(app.ai);
  if (ai) row.ai_line = ai;
  if (ai && app.ai?.state === "done" && app.ai.summary) row.ai_summary = cleanText(app.ai.summary);
  if (app.answers_deleted_at !== null) row.deleted_line = PAGE.answersDeletedKept(now - app.answers_deleted_at, inWords(settings.keepAnswers));
  else if (app.status === "withdrawn") row.deleted_line = PAGE.withdrewKept;
  if (mine && !own) row.my_vote_line = PAGE.youVoted(mine > 0, flags.can_vote);
  const line = decisionLine(app, now);
  if (line) row.decided_line = line;
  // Who decided or reopened it stays off one's own application too, as its votes do: the applicant's own message never names them.
  if (decided(app.status)) {
    if (isId(app.decided_by) && !own) row.decided_by = app.decided_by;
    if (app.reason) row.reason = cleanText(app.reason);
    if (app.status === "denied") {
      const left = (app.decided_at ?? now) + wait - now;
      row.again_line = app.reapply_at === -1 ? PAGE.again.never(positionName) : app.reapply_at === 0 || !wait || left <= 0 ? PAGE.again.now : PAGE.again.on(inWords(left));
    }
    const given = await roles.list(app.given_roles), taken = await roles.list(app.taken_roles);
    if (given || taken) row.roles_line = [given && PAGE.gave(given), taken && PAGE.tookAway(taken)].filter(Boolean).join(" ");
    const problems = await roleProblems(roles, positionName, app.failed_roles, app.outcome ?? {});
    if (problems) row.problem_line = problems;
    if (flags.can_reopen) row.reopen_line = PAGE.reopenLine(name, given, app.given_roles.length > 1, taken, app.taken_roles.length > 1, !!app.announce_message_id);
  } else if (app.status === "waiting" && app.reopened_at !== null && isId(app.reopened_by) && !own) row.decided_by = app.reopened_by;
  if (others.length) row.others_line = PAGE.others(others.map(o => PAGE.other(titleOf(o), PAGE.outcomes[o.status]!, o.status === "waiting" || o.status === "interview" || o.decided_at === null ? undefined : now - o.decided_at)));
  if (kept && app.thread_id) row.thread_id = app.thread_id;
  if (app.review_message_id) {
    row.review_channel = app.review_channel;
    row.review_message_id = app.review_message_id;
  }
  if (missing) row.missing_line = missing;
  if (flags.can_accept) {
    const gives = await roles.list(position?.giveRoles ?? []), takes = gives && position ? await roles.list(position.takeRoles) : "";
    row.accept_line = PAGE.acceptLine(positionName, gives, takes, LOCK_ACCEPTED, !!settings.announceChannel);
    // A role at or above the bot's own can't be given: said before the press, by the check setup makes when a role is
    // picked (roleProblem, with the list already read). Accept stays pressable: the decision is still recorded.
    const cant = position?.giveRoles.length ? await roleProblem(ctx, core, guild, position.giveRoles, false, false, async () => (await roles.all()) ?? []) : null;
    if (cant?.why === "above") row.accept_role_line = PAGE.cantGiveYet(await roles.name(cant.role));
  }
  if (flags.can_deny) row.deny_line = PAGE.denyLine(LOCK_DENIED);
  if (flags.can_interview) row.interview_line = PAGE.interviewLine;
  if (flags.can_roles) row.roles_label = app.failed_roles.every(id => app.outcome?.takeFailed?.includes(id)) ? PAGE.takeAgain : PAGE.giveAgain;
  if (canForget) row.forget_line = PAGE.forgetLine(name, made?.n ?? 1);
  return row;
}

/** A position's window as JSON, under the 64,000-character answer with room to spare. */
const WINDOW_ROOM = 60_000;

function positionDetail(p: Position, waiting: number) {
  const changed = changedSince(p), own = p.origin === "own", name = fitText(cleanSource(p.name).trim(), 100);
  const origin = own ? changed ? PAGE.botChanged : PAGE.ownCopy : p.origin === "code" ? PAGE.cameWithBot : "";
  // Each text once, the hint and what a good answer says cut to what the card takes (the page words them around).
  const questions = p.questions.map(q => ({ id: q.id, position: p.id, text: cleanSource(q.text), kind: q.kind, kind_line: PAGE.kindLine(q.kind, !q.optional), choices: [] as string[],
    required: !q.optional, ...(q.kind === "one" || q.kind === "many" ? { choices_line: fitText(PAGE.choicesLine((q.choices ?? []).map(cleanSource)), 300) } : {}),
    ...(q.help ? { help: fitText(cleanSource(q.help), 100) } : {}), ...(q.good ? { good: fitText(cleanSource(q.good), 300) } : {}) }));
  const emoji = emojiOf(p.emoji);
  const detail = { position: { name, ...(emoji ? { emoji } : {}), description: cleanSource(p.description), criteria: cleanSource(p.criteria),
    gives: p.giveRoles, takes: p.takeRoles, needs: p.requiredRoles, reviewers: p.reviewerRoles, ...(p.reviewChannel ? { review_in: p.reviewChannel } : {}),
    min_account: p.minAccountDays, min_member: p.minMemberDays, ...(origin ? { origin_line: origin } : {}), own,
    undo_label: changed ? PAGE.useNew : PAGE.undoMine, undo_line: PAGE.undoLine, ...(waiting ? { remove_line: PAGE.removeLine(waiting) } : {}), questions_full: questions.length >= MAX_QUESTIONS }, questions };
  // The Change windows' choices go in while they fit. Past that a question's window starts with none, which keeps them
  // (an empty Choices field changes nothing).
  let room = WINDOW_ROOM - JSON.stringify(detail).length;
  for (const [i, q] of p.questions.entries()) {
    const all = (q.choices ?? []).map(cleanSource), size = JSON.stringify(all).length;
    if (!all.length || size > room) continue;
    questions[i]!.choices = all;
    room -= size;
  }
  return detail;
}

export async function setup(args: Args, who: PageCaller, ctx: Ctx, core: AppsCore) {
  const guild = who.guild.id, settings = await core.settings(guild), all = await listPositions(ctx, guild);
  const visible = all.filter(p => !p.removed);
  if (args.part !== undefined) {
    if (choice(args.part, ["panel", "welcome"], who) === "panel") return { panel: panelMessage(all, { ...settings,
      panelTitle: args.panelTitle === undefined ? settings.panelTitle : textArg(args.panelTitle, who),
      panelText: args.panelText === undefined ? settings.panelText : textArg(args.panelText, who) }) };
    return { welcome: fillTemplate(args.announceText === undefined ? settings.announceText : textArg(args.announceText, who),
      { user: userMention(who.user.id), name: safe(who.user.name), position: visible.find(p => p.open)?.name ?? PAGE.presets.staff! }) };
  }
  const counts = await openCounts(ctx, guild);
  const waiting = (id: string) => counts.find(r => r.position_id === id)?.waiting ?? 0;
  if (args.position !== undefined) {
    const p = visible.find(p => p.id === args.position);
    if (!p) who.refuse(PAGE.refusal.positionGone);
    return positionDetail(p, waiting(p.id));
  }
  const roles = roleNames(ctx, guild), positions = [];
  for (const p of visible) {
    const needs = p.requiredRoles.length ? PAGE.needsRole(await roles.list(p.requiredRoles, "or"), p.requiredRoles.length > 1) : "";
    positions.push(positionRow(p, waiting(p.id), await roles.list(p.giveRoles), needs));
  }
  const full = visible.length >= MAX_POSITIONS, ping = settings.pingRole;
  const known = ping ? await roles.all() : null;
  const pingOff = ping && known && !known.find(r => r.id === ping)?.mentionable;
  // The newest panel, which members apply on.
  const panels = await listPanels(ctx, guild), panel = panels.at(-1);
  return { positions, presets: presets(), full, ...(full ? { full_line: PAGE.full } : {}),
    settings: Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null)),
    ...(pingOff ? { ping_line: PAGE.pingRoleOff(await roles.name(ping)) } : {}), general_line: PAGE.general([ctx.commandPrefix, "settings"].filter(Boolean).join(" ")),
    ...(panels.length === 1 ? {} : { panel_line: PAGE.panelLine(panels.length) }), ...(panel ? { panel_channel: panel.channel_id, panel_message: panel.message_id } : {}) };
}

const presets = () => Object.keys(PRESET_NAMES).map(value => ({ label: PAGE.presets[value]!, value }));

/** A position's row on the Positions tab. `gives`: the roles it gives, named; `needs`: the role rule, in words. */
function positionRow(p: Position, waiting: number, gives: string, needs: string) {
  const rules = [p.minAccountDays ? PAGE.accountAge(inWords(p.minAccountDays * DAY)) : "", p.minMemberDays ? PAGE.inServerFor(inWords(p.minMemberDays * DAY)) : "", needs];
  return { id: p.id, name: clean(p.name), title: titleOf(p), open: p.open, facts_line: PAGE.positionFacts(p.questions.length, gives, waiting),
    who_line: PAGE.whoCanApply(rules.filter(Boolean)), ...(changedSince(p) ? { origin_line: PAGE.botChangedRow } : {}) };
}

/**
 * What the page gets on a server whose tables aren't there yet (core serves it without calling the handlers): the
 * handlers' answers for a server that changed nothing, from the code's positions and settings. Commands are left out
 * of its words, as the page can't know how the bot names them there.
 */
export function newServer() {
  const positions = defaultPositions(), only = positions.length === 1 ? positionDetail(positions[0]!, 0) : {};
  const settings = Object.fromEntries(Object.entries(SETTINGS).flatMap(([key, s]): [string, Json][] => "default" in s ? [[key, s.default]] : s.kind === "roles" ? [[key, []]] : []));
  return {
    overview: { waiting: 0, accepted: 0, oldest_hint: PAGE.noneWaiting(false), decide_hint: PAGE.noDecisions,
      positions: positions.map(p => ({ ...positionTile(p), waiting: 0, accepted: 0 })), many_positions: positions.length >= 2, pinged: false,
      ping_hint: PAGE.pingHint(PING_MAX), no_cards: 0, help_line: PAGE.help(), no_panel_line: PAGE.noPanel, problems: [] },
    list: { rows: [], total: 0, positions: positionChoices(positions) },
    // One position's window fits any position only while the code has one: Staff, out of the box.
    // The previews draw what the bot will post with the defaults, before anyone is accepted.
    setup: { positions: positions.map(p => positionRow(p, 0, "", "")), presets: presets(), full: false, settings, general_line: PAGE.general(), panel_line: PAGE.panelLine(0),
      panel: panelMessage(positions, settings as unknown as AppsSettings) as unknown as Json,
      welcome: fillTemplate(String(settings.announceText), { user: PAGE.newMember, name: PAGE.newMember, position: positions[0]?.name ?? PAGE.presets.staff! }), ...only },
  };
}
