// Application lists, windows and live previews. These read the server's rows without changing them.
import type { Ctx, GuildRole, Json } from "camel-bots";
import { fillTemplate, fitText, joinList, userMention, type PageCaller } from "../core/index.ts";
import { DAY, LOCK_ACCEPTED, LOCK_DENIED, MAX_POSITIONS, MAX_QUESTIONS, PING_MAX } from "./config.ts";
import { COPY, PAGE, inWords } from "./copy.ts";
import { panelMessage } from "./panel.ts";
import { PRESET_NAMES } from "./positions.ts";
import { canReviewAny, isOpen, isSent, reviewState } from "./reviewers.ts";
import type { AppsCore } from "./settings.ts";
import { changedSince, getApp, listAnswers, listPositions, type App, type Facts, type Note, type Notes, type Outcome, type Position, type Vote } from "./store.ts";
import { createdAt, safe } from "./views.ts";

export type Args = Record<string, unknown>;
export const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
const bare = (text: string) => text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
export const clean = (name: string) => fitText(bare(cleanText(name)).trim(), 100);
export const isId = (value: unknown): value is string => typeof value === "string" && /^\d{15,21}$/.test(value);
const like = (q: string) => "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
const ago = (at: number, now: number) => inWords(now - at);
const titleOf = (p: { emoji: string; name: string } | { emoji: string; position_name: string }) =>
  clean(p.emoji.replace(/<a?:(\w+):\d+>/g, ":$1:") + " " + ("name" in p ? p.name : p.position_name));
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
    return [{ id: p.id, title: p.removed ? PAGE.removed(titleOf(p)) : titleOf(p), waiting: o?.waiting ?? 0, accepted: d?.accepted ?? 0,
      ...(o?.oldest != null ? { oldest_ms: now - o.oldest } : {}), ...(d?.median != null ? { decide_ms: d.median } : {}) }];
  });
  const oldest = open.reduce((min, r) => Math.min(min, r.oldest ?? Infinity), Infinity);
  const interview = open.reduce((n, r) => n + r.interview, 0), missing = open.reduce((n, r) => n + r.missing, 0);
  const [ping] = await ctx.sql.query("select user_id from applications_pings where guild_id = ? and user_id = ?", guild, who.user.id);
  return { waiting: open.reduce((n, r) => n + r.waiting, 0), ...(interview ? { waiting_hint: PAGE.inInterview(interview) } : {}),
    ...(Number.isFinite(oldest) ? { oldest_ms: now - oldest } : {}),
    ...(settings.remindAfter > 0 && now - oldest > settings.remindAfter ? { oldest_hint: PAGE.pastReminder(inWords(settings.remindAfter)) } : {}),
    accepted: overall?.accepted ?? 0, ...(overall?.denied ? { denied_hint: PAGE.denied(overall.denied) } : {}), ...(overall?.median != null ? { decide_ms: overall.median } : {}),
    positions, many_positions: positions.length >= 2, pinged: !!ping, ping_hint: PAGE.pingHint(PING_MAX),
    no_cards: missing, ...(missing ? { no_cards_line: PAGE.noCards(missing) } : {}), help_line: PAGE.help(core.command("records")),
    problems: (await core.problems(guild)).slice(0, 10).map(p => ({ id: p.purpose, text: fitText(p.text, 300), at: p.at, ...(p.channel ? { channel: p.channel } : {}) })) };
}

function beforeLine(facts: Facts, now: number) {
  const status = Object.keys(PAGE.outcomes).find(key => COPY.outcomes[key] === facts.lastOutcome);
  return facts.before ? PAGE.before(facts.before, status ? PAGE.outcomes[status]! : "", now - facts.lastAt) : PAGE.firstTime;
}

function aiLine(ai: Notes | null) {
  if (!ai || ai.state === "off") return "";
  if (ai.state === "reading") return PAGE.aiReading;
  if (ai.state === "failed") return PAGE.aiMissing(ai.why ?? "time");
  const count = Object.values(ai.flags).filter(flags => flags.length).length;
  return ai.overall === undefined ? PAGE.aiOnly(count) : PAGE.aiFit(ai.overall + 1, count);
}

const decided = (status: string) => status === "accepted" || status === "denied";
const tone = (status: string): string => status === "accepted" ? "success" : status === "denied" ? "danger" : status === "withdrawn" ? "muted" : "default";
function decisionLine(app: Pick<App, "status" | "decided_at" | "reopened_at">, now: number) {
  if (app.decided_at !== null && decided(app.status)) return PAGE.decided(PAGE.tag[app.status]!, now - app.decided_at);
  if (app.status === "withdrawn" && app.decided_at !== null) return PAGE.withdrawn(now - app.decided_at);
  return app.status === "waiting" && app.reopened_at !== null ? PAGE.reopened(now - app.reopened_at) : "";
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
  const options = [...all.filter(p => !p.removed), ...all.filter(p => p.removed && used.some(r => r.position_id === p.id))];
  const positions = [{ label: PAGE.allPositions, value: "all" }, ...options.map(p => ({ label: p.removed ? PAGE.removed(titleOf(p)) : titleOf(p), value: p.id }))].slice(0, 25);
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
      const v = votes.find(r => r.number === app.number), line = aiLine(app.ai ? JSON.parse(app.ai) : null);
      if (app.status === "waiting") {
        row.tag = PAGE.waitingFor(ago(app.sent_at, now));
        if (remindAfter > 0 && now - app.sent_at > remindAfter) row.tone = "warning";
      }
      return { ...row, votes_line: PAGE.votes(v?.up ?? 0, v?.down ?? 0, notes.find(r => r.number === app.number)?.n ?? 0),
        ...(line ? { ai_line: line } : {}), ...(facts ? { history_line: beforeLine(facts, now) } : {}) };
    }
    const line = decisionLine(app, now);
    return { ...row, ...(line ? { decided_line: line } : {}), ...(decided(app.status) && app.reason ? { reason: fitText(cleanText(app.reason), 500) } : {}),
      ...(app.answers_deleted_at !== null ? { deleted_line: PAGE.answersDeleted(now - app.answers_deleted_at) } : {}) };
  });
  return { rows, total: count?.n ?? 0, positions };
}

function marks(app: App, id: string) {
  const ai = app.ai;
  if (!ai) return "";
  const score = ai.state === "done" ? ai.fit[id] : undefined;
  const flags = (ai.flags[id] ?? []).flatMap(flag => {
    const key = Object.keys(COPY.flagNames).find(key => COPY.flagNames[key] === flag);
    if (key && PAGE.flags[key]) return [PAGE.flags[key]!];
    const match = /^same as (.+)'s answer \(<t:\d+:d>\)$/s.exec(flag);
    return match ? [PAGE.sameAs(clean(match[1]!.replace(/\\([\\*_~`|>#\[\]()-])/g, "$1").replace(/@\u200b/g, "@")))] : [];
  });
  return PAGE.marks(score === undefined ? "" : PAGE.fits[score] ?? "", flags);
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

async function answersPart(ctx: Ctx, guild: string, app: App, args: Args) {
  if (app.answers_deleted_at !== null || app.status === "withdrawn") return { rows: [], total: 0 };
  const { offset, limit } = pageOf(args, 10), answers = await listAnswers(ctx, guild, app.number);
  const rows = app.questions.slice(offset, offset + limit).map((q, i) => {
    const a = answers.get(q.id), line = marks(app, q.id);
    const row = { id: q.id, question: PAGE.question(offset + i + 1, cleanText(q.text)), ...(line ? { marks_line: line } : {}) };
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
  const app = await pageApp(args, who, ctx), guild = who.guild.id, viewer = who.user.id;
  if (args.part !== undefined) {
    if (choice(args.part, ["answers", "notes"], who) === "answers") return answersPart(ctx, guild, app, args);
    const { offset, limit } = pageOf(args, 10, 5);
    const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from applications_notes where guild_id = ? and number = ?", guild, app.number);
    const notes = await ctx.sql.query<Note>("select id, user_id, text, at from applications_notes where guild_id = ? and number = ? order by id desc limit ? offset ?", guild, app.number, limit, offset);
    return { total: count?.n ?? 0, rows: notes.map(n => ({ id: String(n.id), user_id: n.user_id, text: fitText(cleanText(n.text), 1_000), at: n.at })) };
  }
  const now = Date.now(), settings = await core.settings(guild), roles = roleNames(ctx, guild);
  const position = (await listPositions(ctx, guild)).find(p => p.id === app.position_id);
  const state = await reviewState(ctx, core, guild, viewer, position?.reviewerRoles ?? []);
  const own = app.user_id === viewer, may = state === "ok" && !own, open = isOpen(app);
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
  const mine = counts?.mine;
  const votes = await ctx.sql.query<Vote>("select user_id, vote from applications_votes where guild_id = ? and number = ? order by at, user_id limit 25", guild, app.number);
  const voters = votes.map(v => ({ id: v.user_id, user_id: v.user_id, tag: v.vote === 1 ? PAGE.voteFor : PAGE.voteAgainst, tone: v.vote === 1 ? "success" : "danger" }));
  const others = await ctx.sql.query<{ position_name: string; emoji: string; status: string; at: number }>(
    "select position_name, emoji, status, coalesce(decided_at, sent_at) as at from applications_apps where guild_id = ? and user_id = ? and number != ? and sent_at is not null order by sent_at desc, number desc limit 5", guild, app.user_id, app.number);
  const wait = settings.reapplyWait;
  const row: Record<string, Json> = {
    ...flags, number: app.number, user_id: app.user_id, position: titleOf(app), tag: PAGE.tag[app.status]!, tone: tone(app.status),
    before_line: app.facts ? beforeLine(app.facts, now) : PAGE.firstTime, ai_done: app.ai?.state === "done", has_answers: kept,
    votes_line: PAGE.voteCount(counts?.up ?? 0, counts?.down ?? 0), voters, vote_for_label: PAGE.forLabel(mine === 1), vote_against_label: PAGE.againstLabel(mine === -1),
    again_choices: wait ? PAGE.againChoices(inWords(wait)) : PAGE.againChoicesNoWait, again_default: wait ? "wait" : "now",
  };
  const joined = app.facts?.joinedAt, sent = app.sent_at;
  if (isId(app.user_id)) row.account_at = createdAt(app.user_id);
  if (joined != null) row.joined_at = joined;
  if (sent !== null) {
    row.sent_at = sent;
    row.finished_line = PAGE.finished(inWords(sent - app.started_at), joined != null && joined <= sent && sent - joined < DAY);
  }
  const ai = aiLine(app.ai);
  if (ai) row.ai_line = ai;
  if (app.ai?.state === "done" && app.ai.summary) row.ai_summary = cleanText(app.ai.summary);
  if (app.answers_deleted_at !== null) row.deleted_line = PAGE.answersDeletedKept(now - app.answers_deleted_at, inWords(settings.keepAnswers));
  if (mine) row.my_vote_line = PAGE.youVoted(mine > 0);
  const line = decisionLine(app, now);
  if (line) row.decided_line = line;
  if (decided(app.status)) {
    if (isId(app.decided_by)) row.decided_by = app.decided_by;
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
  } else if (app.status === "waiting" && app.reopened_at !== null && isId(app.reopened_by)) row.decided_by = app.reopened_by;
  if (others.length) row.others_line = PAGE.others(others.map(o => PAGE.other(titleOf(o), PAGE.outcomes[o.status]!, now - o.at)));
  if (kept && app.thread_id) row.thread_id = app.thread_id;
  if (app.review_message_id) {
    row.review_channel = app.review_channel;
    row.review_message_id = app.review_message_id;
  }
  if (missing) row.missing_line = missing;
  if (flags.can_accept) {
    const gives = await roles.list(position?.giveRoles ?? []), takes = gives && position ? await roles.list(position.takeRoles) : "";
    row.accept_line = PAGE.acceptLine(name, positionName, gives, takes, LOCK_ACCEPTED, !!settings.announceChannel);
  }
  if (flags.can_deny) row.deny_line = PAGE.denyLine(name, LOCK_DENIED);
  if (flags.can_interview) row.interview_line = PAGE.interviewLine(name);
  if (flags.can_roles) row.roles_label = app.failed_roles.every(id => app.outcome?.takeFailed?.includes(id)) ? PAGE.takeAgain : PAGE.giveAgain;
  if (canForget) {
    const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from applications_apps where guild_id = ? and user_id = ?", guild, app.user_id);
    row.forget_line = PAGE.forgetLine(name, count?.n ?? 0);
  }
  return row;
}

const CHOICES_ROOM = 30_000;

function positionDetail(p: Position, waiting: number) {
  const changed = changedSince(p), own = p.origin === "own", name = clean(p.name);
  const origin = own ? changed ? PAGE.botChanged : PAGE.ownCopy : p.origin === "code" ? PAGE.cameWithBot : "";
  // 25 questions of 25 long choices would pass the 64,000-character answer. Past CHOICES_ROOM a question's Change
  // window starts with no choices, which keeps them (an empty Choices field changes nothing).
  let room = CHOICES_ROOM;
  const questions = p.questions.map(q => {
    const all = (q.choices ?? []).map(cleanText), size = JSON.stringify(all).length;
    const choices = size <= room ? all : [];
    room -= choices.length ? size : 0;
    return { id: q.id, position: p.id, text: cleanText(q.text), kind: q.kind, kind_name: PAGE.kindNames[q.kind]!, choices, required: !q.optional,
      ...(q.kind === "one" || q.kind === "many" ? { choices_line: fitText(PAGE.choicesLine(all), 300) } : {}),
      ...(q.help ? { help: cleanText(q.help), help_line: PAGE.hintLine(cleanText(q.help)) } : {}),
      ...(q.good ? { good: cleanText(q.good), good_line: PAGE.goodLine(cleanText(q.good)) } : {}) };
  });
  return { position: { name, ...(p.emoji ? { emoji: p.emoji } : {}), description: cleanText(p.description), criteria: cleanText(p.criteria),
    gives: p.giveRoles, takes: p.takeRoles, needs: p.requiredRoles, reviewers: p.reviewerRoles, ...(p.reviewChannel ? { review_in: p.reviewChannel } : {}),
    min_account: p.minAccountDays, min_member: p.minMemberDays, ...(origin ? { origin_line: origin } : {}), own,
    undo_label: changed ? PAGE.useNew : PAGE.undoMine, undo_line: PAGE.undoLine, remove_line: PAGE.removeLine(name, waiting), questions_full: questions.length >= MAX_QUESTIONS }, questions };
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
    const rules = [];
    if (p.minAccountDays) rules.push(PAGE.accountAge(inWords(p.minAccountDays * DAY)));
    if (p.minMemberDays) rules.push(PAGE.inServerFor(inWords(p.minMemberDays * DAY)));
    if (p.requiredRoles.length) rules.push(PAGE.needsRole(await roles.list(p.requiredRoles, "or")));
    positions.push({ id: p.id, name: clean(p.name), title: titleOf(p), open: p.open, facts_line: PAGE.positionFacts(p.questions.length, await roles.list(p.giveRoles), waiting(p.id)),
      who_line: PAGE.whoCanApply(rules), ...(changedSince(p) ? { origin_line: PAGE.botChanged } : {}) });
  }
  const full = visible.length >= MAX_POSITIONS, ping = settings.pingRole;
  const known = ping ? await roles.all() : null;
  const pingOff = ping && known && !known.find(r => r.id === ping)?.mentionable;
  return { positions, presets: Object.keys(PRESET_NAMES).map(value => ({ label: PAGE.presets[value]!, value })), full, ...(full ? { full_line: PAGE.full } : {}),
    settings: Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null)),
    ...(pingOff ? { ping_line: PAGE.pingRoleOff(await roles.name(ping)) } : {}), general_line: PAGE.general([ctx.commandPrefix, "settings"].filter(Boolean).join(" ")) };
}
