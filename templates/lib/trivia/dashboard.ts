// Trivia's dashboard reads and actions (the page is page.tsx, a bot's ui/trivia.tsx). Member reads show only what any
// member of the server may see: names, points, places and wins (the cards make those public), the viewer's own stats
// and daily answers (private in Discord), each listed player's week, month and all-time points and places (what the
// board's Show choices already show), and the latest rounds in channels the viewer can view. No member read touches
// a question an answer could still be asked for: the server's own questions, the AI cache, or an open daily
// question's answer. Admin reads and actions need Manage Server, and call the same plain functions as the cards and
// commands. Words are copy.ts's PAGE.
import type { Ctx, Json, JsonSchema } from "camel-bots";
import { errorText, fitText, formatNumber, joinList, localDate, type ModuleUi, type PageCaller } from "../core/index.ts";
import { AI_CHECKS_A_DAY, DAILY_POINTS, NOTIFY_MAX, OWN_MAX, POINTS, REPORTS_TO_BENCH, SPEED_SHARE, STREAK_BONUS, STREAK_FROM, STUCK_MS } from "./config.ts";
import { COPY, PAGE } from "./copy.ts";
import { categoryName } from "./bank.ts";
import { nextDaily, setNotify, settingsChanged } from "./daily.ts";
import { questionByKey, type Asked } from "./questions.ts";
import { SETTINGS, type TriviaCore, type TriviaSettings } from "./settings.ts";
import { addQuestion, changePoints, forgetOwn, importQuestions, keepReported, questionOf, removeReported, resetEveryone, resetMember } from "./staff.ts";
import { periodsAt, usageToday } from "./store.ts";

const DAY = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The most answered days the You tab lists, newest first. */
const DAYS_SHOWN = 10;
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean | string[]>;

/** Without control characters (names and words members typed). */
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
/** Without bidi controls, which would turn the rest of a sentence around (moderation's `bare`). */
const bare = (text: string) => text.replace(/[‎‏‪-‮⁦-⁩]/g, "");
/** Member-written words as the page shows them: cleaned, on one line, cut. */
const words = (text: string, most: number) => fitText(bare(cleanText(text)).replace(/\s+/g, " ").trim(), most);
/** A question's first words, cut: how a row's windows name it (the lists show no numbers). */
const shortOf = (question: string) => words(question, 60);
/** A player's name, as the cards show it ("Someone" when none was kept). */
const nameOf = (name: string) => words(name, 32) || PAGE.someone;
/** Discord's default picture for a person: its own pick from the id, as Discord shows someone with none. */
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${/^\d{15,21}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
/** "2026-11-03" → "Nov 3". */
const dateWords = (date: string) => { const [, month = 1, day = 1] = date.split("-").map(Number); return `${MONTHS[month - 1] ?? ""} ${day}`; };
/** "2026-11-03" → "Tue": a chart's day, short enough that seven fit a phone. */
const weekday = (date: string) => { const [year = 1970, month = 1, day = 1] = date.split("-").map(Number); return WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]!; };
/** A time zone as people say it: "New York time", "UTC". */
const zoneWords = (zone: string) => (/^(Etc\/)?(UTC|GMT)$/.test(zone) || !zone.includes("/") ? zone.replace(/^Etc\//, "") : PAGE.zoneName(zone.split("/").pop()!.replace(/_/g, " ")));
/** /settings as people type it on this bot's app. */
const settingsCommand = (ctx: Ctx) => `${ctx.commandPrefix ? `${ctx.commandPrefix} ` : ""}settings`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;
const list = (items: readonly string[], most: number) => fitText(joinList(items.map(item => words(item, 80))), most);

/** Page and limit, from the one place they are read: whole numbers from 1, the limit at most `most` (`fallback` when none). */
function pageOf(args: Args, most: number, fallback = 10) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : fallback, most);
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

const search = (args: Args, who: PageCaller) => textArg(args.q, who).trim().slice(0, 100);

/** A member's Discord id: 15 to 21 digits and a 64-bit number, as every Discord id is. */
function memberArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

function idArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) who.refuse(PAGE.reload);
  return value;
}

/** A question's key as reports and the bench name it: `b:<bank id>`, `q:<own id>`, `a:<AI cache id>`. */
function keyArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^(b:[a-z0-9]{1,20}|[qa]:[1-9]\d{0,11})$/.test(value)) who.refuse(PAGE.reload);
  return value;
}

/** Words a list of words arg holds: strings, `most` of them at most. */
function wordsArg(value: unknown, most: number, who: PageCaller): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > most || !value.every(item => typeof item === "string")) who.refuse(PAGE.reload);
  return value as string[];
}

/** The period a board shows: this week's, this month's, last week's, or all time (null). */
function periodOf(when: "week" | "month" | "last" | "all", zone: string, now: number): string | null {
  if (when === "all") return null;
  return when === "month" ? periodsAt(now, zone).month : periodsAt(when === "last" ? now - 7 * DAY : now, zone).week;
}

// ── The reads' SQL: whole statements made of fixed pieces, every value a `?` ──

/** The board, all time or one period: everyone with points, placed best first over the whole board (ties by id). */
const ALL_TIME = "select user_id, name, points, row_number() over (order by points desc, user_id) as place from trivia_scores where guild_id = ? and points > 0";
const IN_PERIOD = `select p.user_id, coalesce(s.name, '') as name, p.points, row_number() over (order by p.points desc, p.user_id) as place
  from trivia_periods p left join trivia_scores s on s.guild_id = p.guild_id and s.user_id = p.user_id where p.guild_id = ? and p.period = ? and p.points > 0`;
/** A search keeps the names it matches, each with its place on the whole board. */
const NAMED = "(? = '' or name like ? escape '\\' collate nocase)";
/** Rounds the list shows: playing now, or asked in the last 7 days (one that ended before its first question isn't). */
const LISTED_ROUNDS = "guild_id = ? and (state <> 'done' or asked_at >= ?)";
/** A member's list: only the channels Discord said they can view (a manager's: every channel). */
const SEEN = "(? = 0 or channel_id in (select value from json_each(?)))";
const NEWEST = "order by (state <> 'done' and due_at >= ?) desc, asked_at desc, channel_id";
/** The server's own questions: all, benched or typed only, searched in the question and its answer. */
const OWN = `from trivia_questions q left join trivia_benched b on b.guild_id = q.guild_id and b.qkey = 'q:' || q.id
  where q.guild_id = ? and q.source = 'own' and (? = 'all' or (? = 'benched' and b.state = 'benched') or (? = 'typed' and q.kind = 'typed'))
  and (? = '' or q.question like ? escape '\\' collate nocase or q.answer like ? escape '\\' collate nocase)`;
/** Questions this server reported or benched, but not those it removed. */
const LISTED = `with r as (select qkey, count(*) as reports, max(at) as last from trivia_reports where guild_id = ? group by qkey),
  k as (select qkey from r union select qkey from trivia_benched where guild_id = ? and state = 'benched'),
  listed as (select k.qkey, coalesce(r.reports, 0) as reports, coalesce(r.last, 0) as last, coalesce(b.state, '') as state from k
    left join r on r.qkey = k.qkey left join trivia_benched b on b.guild_id = ? and b.qkey = k.qkey where coalesce(b.state, '') <> 'removed')`;
const SQL = {
  allCount: `with ranked as (${ALL_TIME}) select count(*) as n from ranked where ${NAMED}`,
  allPage: `with ranked as (${ALL_TIME}) select * from ranked where ${NAMED} order by place limit ? offset ?`,
  periodCount: `with ranked as (${IN_PERIOD}) select count(*) as n from ranked where ${NAMED}`,
  periodPage: `with ranked as (${IN_PERIOD}) select * from ranked where ${NAMED} order by place limit ? offset ?`,
  /** Some players' points and places on a whole board, and how many are on it: the player window's. */
  allStanding: `with ranked as (${ALL_TIME}) select user_id, points, place, (select count(*) from ranked) as players from ranked where user_id in (select value from json_each(?))`,
  periodStanding: `with ranked as (${IN_PERIOD}) select user_id, points, place, (select count(*) from ranked) as players from ranked where user_id in (select value from json_each(?))`,
  roundChannels: `select channel_id from trivia_rounds where ${LISTED_ROUNDS} ${NEWEST} limit ?`,
  roundCount: `select count(*) as n from trivia_rounds where ${LISTED_ROUNDS} and ${SEEN}`,
  roundPage: `select * from trivia_rounds where ${LISTED_ROUNDS} and ${SEEN} ${NEWEST} limit ? offset ?`,
  ownCount: `select count(*) as n ${OWN}`,
  ownPage: `select q.id, q.question, q.answer, q.also, q.wrong, q.category, q.kind, b.state ${OWN} order by q.id limit ? offset ?`,
  listedCount: `${LISTED} select count(*) as n from listed`,
  listedPage: `${LISTED} select qkey, reports, state from listed order by (state = 'benched') desc, last desc, qkey limit ? offset ?`,
} as const;

// ── Reads for everyone in the server ──

/**
 * The leaderboard: one page of a period's players, best first, each with their place on the whole board. Each row also
 * holds that player's points and place this week, this month and all time (the player window's, so it needs no fetch
 * of its own): what the board's Show choices show anyone in the server, one query for each.
 */
async function leaderboard(args: Args, who: PageCaller, ctx: Ctx, core: TriviaCore) {
  const when = choice(args.when, ["week", "month", "all", "last"] as const, who, "week");
  const q = search(args, who), { limit, offset } = pageOf(args, 50), guild = who.guild.id, now = Date.now();
  const zone = await core.timezone(guild), period = periodOf(when, zone, now);
  // Places are counted over the whole board, then a search keeps the names it matches.
  const values = period === null ? [guild] : [guild, period];
  const [count] = await ctx.sql.query<{ n: number }>(period === null ? SQL.allCount : SQL.periodCount, ...values, q, like(q));
  const found = await ctx.sql.query<{ user_id: string; name: string; points: number; place: number }>(
    period === null ? SQL.allPage : SQL.periodPage, ...values, q, like(q), limit, offset);
  const ids = JSON.stringify(found.map(row => row.user_id));
  /** The page's players on one board: "#3 of 38 players" and their points, by id. */
  const standing = async (on: string | null) => new Map((found.length ? await ctx.sql.query<{ user_id: string; points: number; place: number; players: number }>(
    on === null ? SQL.allStanding : SQL.periodStanding, ...(on === null ? [guild] : [guild, on]), ids) : []).map(row => [row.user_id, row]));
  const { week, month } = periodsAt(now, zone);
  const [weeks, months, ever] = [await standing(week), await standing(month), await standing(null)];
  const on = (board: Map<string, { points: number; place: number; players: number }>, id: string, key: "week" | "month" | "all") => {
    const mine = board.get(id);
    return { [`${key}_points`]: mine?.points ?? 0, ...(mine ? { [`${key}_line`]: PAGE.place(mine.place, mine.players) } : {}) };
  };
  return {
    // `row_name` is the Player column's: the viewer's own ends in " (you)". The window's head and buttons take `name`.
    rows: found.map(row => ({
      id: row.user_id, user_id: row.user_id, avatar: avatarOf(row.user_id), place: row.place, place_label: `#${formatNumber(row.place)}`, name: nameOf(row.name),
      row_name: row.user_id === who.user.id ? PAGE.you(nameOf(row.name)) : nameOf(row.name), points: row.points,
      ...on(weeks, row.user_id, "week"), ...on(months, row.user_id, "month"), ...on(ever, row.user_id, "all"),
    })),
    total: count?.n ?? 0,
  };
}

type RoundRow = { channel_id: string; starter_name: string; source: string; category: string; topic: string; total: number; n: number; state: string; asked_at: number; due_at: number };
type Player = { channel_id: string; user_id: string; name: string; points: number };

/** Where a round stands, in the page's words: its tag, how far it got, and who leads or won (names and points only). */
function roundRow(round: RoundRow, players: readonly Player[], now: number): Row {
  const live = round.state !== "done" && round.due_at >= now - STUCK_MS;
  const title = round.topic ? COPY.lobbyTitle.topic(words(round.topic, 100)) : round.category === "own" ? COPY.lobbyTitle.own : COPY.lobbyTitle.category(categoryName(round.category));
  const progress = live
    ? round.state === "lobby" ? PAGE.progress.lobby : round.state === "writing" ? PAGE.progress.writing : PAGE.progress.asking(round.n, round.total)
    : round.state !== "done" ? COPY.away : round.n >= round.total ? PAGE.progress.all(round.total) : PAGE.progress.early(round.n, round.total);
  // As the end card has it (roundResults, endRound): best first, and a winner only with two or more playing.
  const top = players[0];
  const result = !players.length ? (live ? PAGE.result.waiting : PAGE.result.nobody)
    : live ? (top && top.points > 0 ? PAGE.result.leads(nameOf(top.name), top.points, players.length) : PAGE.result.noLead(players.length))
      : players.length === 1 ? PAGE.result.solo(nameOf(top!.name), top!.points)
        : top && top.points > 0 ? PAGE.result.won(nameOf(top.name), top.points, players.length) : PAGE.result.noScore(players.length);
  const starter = words(round.starter_name, 32);
  return {
    id: round.channel_id, channel_id: round.channel_id, title, tag: live ? PAGE.roundTag.on : PAGE.roundTag.ended, tone: live ? "success" : "default",
    progress_line: progress, result_line: result, ...(starter ? { started_line: PAGE.startedBy(starter) } : {}), ...(round.asked_at ? { at: round.asked_at } : {}),
  };
}

/**
 * The most channels a Rounds list asks Discord about, per call, the newest rounds' first: one read each, and rows in
 * further channels are left out for anyone who doesn't manage the server. Each read takes one of the bot's Discord
 * actions, which all its servers share, so a member reloading the page can't use them up.
 */
const MEMBER_CHANNELS = 2;

/**
 * Whether the viewer sees every channel's rounds (they manage the server: who.can, which camel answers in a read with
 * no call to Discord for a manager and for a member, and asks once for the bot's owner or an editor), and if not, the
 * channels of `channels` (the newest rounds' first) Discord says they can view, asked one at a time. A read that fails
 * is can't view, so a server that added the bot by its public link without allowing roles shows a member none. In the
 * builder's preview, who.can follows who they view the page as.
 */
async function viewer(ctx: Ctx, who: PageCaller, channels: readonly string[]): Promise<{ manager: boolean; seen: string[] }> {
  if (await who.can("manageServer").catch(() => false)) return { manager: true, seen: [] };
  const seen: string[] = [];
  for (const channel of channels) {
    const held = await ctx.discord.memberPermissions(who.guild.id, who.user.id, channel).catch(() => null);
    if (held?.includes("view")) seen.push(channel);
  }
  return { manager: false, seen };
}

/**
 * Rounds: the latest round of each channel, playing now or played in the last 7 days (a channel keeps only its last
 * one, and its answers 7 days). A manager sees every channel's. Anyone else sees those of the newest rounds' first 2
 * channels (MEMBER_CHANNELS) that Discord says they can view, and none further, so a round in a staff channel shows
 * its topic and players only to those who can open it. Whether they manage the server is camel's answer (viewer), so
 * a manager costs no read and a member two at most. With no round to list, Discord is asked nothing.
 * Anyone but a manager gets one line whenever their list is empty (no round at all, rounds only in channels they
 * can't see, or reads that failed), so it never says that rounds ran where they can't look.
 */
async function rounds(args: Args, who: PageCaller, ctx: Ctx) {
  // The page shows one list of up to 25, newest first (a page and limit still work, for a list someone pages).
  const guild = who.guild.id, now = Date.now(), { limit, offset } = pageOf(args, 25, 25);
  // The channels the list shows first, one past those a member's list asks about: whether rounds go on past them.
  const first = (await ctx.sql.query<{ channel_id: string }>(SQL.roundChannels, guild, now - 7 * DAY, now - STUCK_MS, MEMBER_CHANNELS + 1)).map(row => row.channel_id);
  // Who views it isn't known yet (that takes a read), so it is the members' one line.
  if (!first.length) return { rows: [], total: 0, empty_line: PAGE.noRoundsYet };
  const asked = first.slice(0, MEMBER_CHANNELS), view = await viewer(ctx, who, asked);
  let channels: string[] | null = null, empty_line: string = PAGE.noRounds;
  if (!view.manager) {
    channels = view.seen;
    empty_line = PAGE.noRoundsYet;
  }
  const only = channels === null ? [0, "[]"] : [1, JSON.stringify(channels)];
  const [count] = await ctx.sql.query<{ n: number }>(SQL.roundCount, guild, now - 7 * DAY, ...only);
  const found = await ctx.sql.query<RoundRow>(SQL.roundPage, guild, now - 7 * DAY, ...only, now - STUCK_MS, limit, offset);
  // Each listed round's players, best first as its end card has them (points, right answers, time): one read.
  const players = found.length ? await ctx.sql.query<Player>(
    `select a.channel_id, a.user_id, max(a.name) as name, sum(a.points) as points from trivia_answers a
       join trivia_round_questions q on q.guild_id = a.guild_id and q.channel_id = a.channel_id and q.n = a.n
     where a.guild_id = ? and a.channel_id in (select value from json_each(?)) group by a.channel_id, a.user_id
     order by a.channel_id, points desc, sum(a.correct) desc, sum(case when a.correct = 1 then a.at - q.asked_at else 0 end) asc, a.user_id`,
    guild, JSON.stringify(found.map(round => round.channel_id))) : [];
  return {
    rows: found.map(round => roundRow(round, players.filter(player => player.channel_id === round.channel_id), now)),
    total: count?.n ?? 0, empty_line,
  };
}

async function board(args: Args, who: PageCaller, ctx: Ctx, core: TriviaCore) {
  return choice(args.view, ["board", "rounds"] as const, who, "board") === "rounds" ? rounds(args, who, ctx) : leaderboard(args, who, ctx, core);
}

type Day = { day: number; date: string; snap: string; channel_id: string; message_id: string; closes_at: number };

/**
 * The viewer's own trivia: points and places, right answers, streaks, rounds, the question of the day as it stands for
 * them, and the days they answered. Only their own rows (My stats and the daily replies are private in Discord). A day's
 * answer shows only once a newer day has posted: Discord takes answers to the latest day until then.
 */
async function me(_args: Args, who: PageCaller, ctx: Ctx, core: TriviaCore) {
  const guild = who.guild.id, user = who.user.id, now = Date.now();
  const zone = await core.timezone(guild), settings = await core.settings(guild), { week, month } = periodsAt(now, zone);
  const [mine] = await ctx.sql.query<{ points: number; correct: number; answered: number; rounds: number; wins: number; best_streak: number; daily_streak: number; daily_best: number; daily_last: number; notify: number }>(
    "select points, correct, answered, rounds, wins, best_streak, daily_streak, daily_best, daily_last, notify from trivia_scores where guild_id = ? and user_id = ?", guild, user);
  const periods = await ctx.sql.query<{ period: string; points: number }>("select period, points from trivia_periods where guild_id = ? and user_id = ? and period in (?, ?)", guild, user, week, month);
  const weekPoints = periods.find(row => row.period === week)?.points ?? 0, monthPoints = periods.find(row => row.period === month)?.points ?? 0;
  const [weekly] = await ctx.sql.query<{ above: number; players: number }>(
    "select coalesce(sum(points > ?), 0) as above, coalesce(sum(points > 0), 0) as players from trivia_periods where guild_id = ? and period = ?", weekPoints, guild, week);
  const all = mine?.points ?? 0;
  const [ever] = await ctx.sql.query<{ above: number; players: number }>(
    "select coalesce(sum(points > ?), 0) as above, coalesce(sum(points > 0), 0) as players from trivia_scores where guild_id = ?", all, guild);
  const [latest] = await ctx.sql.query<Day>("select day, date, snap, channel_id, message_id, closes_at from trivia_daily where guild_id = ? order by day desc limit 1", guild);
  // A streak is alive until a day is missed (statsCard): the latest day or the one before it was answered.
  const streak = mine && mine.daily_last >= (latest?.day ?? 0) - 1 ? mine.daily_streak : 0;
  const open = latest !== undefined && latest.closes_at > now;
  const [todays] = open ? await ctx.sql.query<{ correct: number }>("select correct from trivia_daily_answers where guild_id = ? and day = ? and user_id = ?", guild, latest.day, user) : [];
  const answered = await ctx.sql.query<{ day: number; correct: number; date: string; snap: string }>(
    `select a.day, a.correct, d.date, d.snap from trivia_daily_answers a join trivia_daily d on d.guild_id = a.guild_id and d.day = a.day
     where a.guild_id = ? and a.user_id = ? order by a.day desc limit ?`, guild, user, DAYS_SHOWN);
  const days = answered.map(row => {
    const asked = JSON.parse(row.snap) as Asked;
    return {
      id: String(row.day), day_line: PAGE.dayLine(words(asked.cat, 40), dateWords(row.date)), question: words(asked.q, 300),
      ...(latest && row.day < latest.day ? { answer_line: PAGE.answerWas(words(asked.a, 80)) } : {}),
      tag: row.correct ? PAGE.dayTag.right : PAGE.dayTag.wrong, tone: row.correct ? "success" : "default",
    };
  });
  const daily = Boolean(settings.dailyChannel);
  const today_line = !daily ? PAGE.today.off : !open ? PAGE.today.waiting : !todays ? PAGE.today.open : todays.correct ? PAGE.today.right : PAGE.today.wrong;
  const nothing = !mine || (!mine.points && !mine.answered && !mine.daily_best);
  return {
    // The You head: the viewer's name and Discord's picture, as leveling's card has.
    name: nameOf(who.user.name), avatar: avatarOf(user),
    week_points: weekPoints, month_points: monthPoints, all_points: all,
    // As leveling's rank: "#20", with "of 38 players this week" under it.
    ...(weekPoints > 0 ? { week_place: PAGE.rank((weekly?.above ?? 0) + 1), week_place_hint: PAGE.ofPlayers(weekly?.players ?? 1) } : { week_place: PAGE.noPlace }),
    ...(all > 0 ? { all_place_line: PAGE.place((ever?.above ?? 0) + 1, ever?.players ?? 1) } : {}),
    right: mine?.correct ?? 0, answered: mine?.answered ?? 0, right_hint: PAGE.rightHint(mine?.correct ?? 0, mine?.answered ?? 0),
    best_streak: mine?.best_streak ?? 0, rounds: mine?.rounds ?? 0, wins: mine?.wins ?? 0,
    daily_streak: streak, streak_unit: PAGE.days(streak), daily_best: mine?.daily_best ?? 0, notify: mine?.notify === 1,
    daily_on: daily, today_line,
    ...(open ? { today_closes_at: latest.closes_at, ...(latest.message_id ? { today_channel_id: latest.channel_id, today_message_id: latest.message_id } : {}) } : {}),
    ...(daily && !open ? { next_at: nextDaily(now, zone, settings.dailyHour) } : {}),
    days, points_line: PAGE.pointsLine(POINTS, SPEED_SHARE, STREAK_FROM, STREAK_BONUS, DAILY_POINTS), rounds_line: PAGE.roundsLine(core.command("play")),
    ...(nothing ? { me_line: PAGE.meNone(core.command("play")) } : {}),
  };
}

// ── Reads for managers ──

type OwnRow = { id: number; question: string; answer: string; also: string; wrong: string; category: string; kind: string; state: string | null };

/** A question's lines: its answer, its wrong options (or typed only), its other right answers. */
function answerLines(answer: string, wrong: readonly string[], also: readonly string[]): Row {
  return {
    answer_line: PAGE.answerIs(words(answer, 80)), wrong_line: wrong.length ? PAGE.wrongOptions(list(wrong, 300)) : PAGE.typedOnly,
    ...(also.length ? { also_line: PAGE.alsoRight(list(also, 500), also.length) } : {}),
  };
}

/**
 * An own question's Edit window, as it starts: its words as written (an import's other right answers cut to the form's
 * 10), its number (the method's), and its first words, which name it in its windows.
 */
type OwnWords = Pick<OwnRow, "id" | "question" | "answer" | "also" | "wrong" | "category">;
function editOf(row: OwnWords) {
  return {
    id: String(row.id), question_id: row.id, short: shortOf(row.question), question: cleanText(row.question).slice(0, 300), answer: cleanText(row.answer).slice(0, 80),
    wrong: (JSON.parse(row.wrong) as string[]).slice(0, 3).map(item => fitText(item, 80)), also: (JSON.parse(row.also) as string[]).slice(0, 10).map(item => fitText(item, 80)),
    category: cleanText(row.category).slice(0, 40),
  };
}

/** The server's own questions, by number: all of them, the benched ones or the typed-only ones, searched by words. */
async function ownQuestions(args: Args, who: PageCaller, ctx: Ctx) {
  const show = choice(args.show, ["all", "benched", "typed"] as const, who, "all");
  const q = search(args, who), { limit, offset } = pageOf(args, 10), guild = who.guild.id;
  const values = [guild, show, show, show, q, like(q), like(q)];
  const [count] = await ctx.sql.query<{ n: number }>(SQL.ownCount, ...values);
  const found = await ctx.sql.query<OwnRow>(SQL.ownPage, ...values, limit, offset);
  return {
    rows: found.map(row => {
      const benched = row.state === "benched", typed = row.kind === "typed", edit = editOf(row);
      return {
        ...edit, ...answerLines(row.answer, edit.wrong, edit.also), ...(row.category ? { category_line: words(row.category, 40) } : {}),
        ...(benched ? { tag: PAGE.questionTag.benched, tone: "warning" } : typed ? { tag: PAGE.questionTag.typed, tone: "default" } : {}),
      };
    }),
    total: count?.n ?? 0,
  };
}

/**
 * Questions players reported, or benched: built-in, AI-written or the server's own, benched ones first. The AI cache is
 * read only by the keys of this server's own reports and bench (questions already played here).
 */
async function reportedQuestions(args: Args, who: PageCaller, ctx: Ctx) {
  const { limit, offset } = pageOf(args, 10), guild = who.guild.id;
  const [count] = await ctx.sql.query<{ n: number }>(SQL.listedCount, guild, guild, guild);
  const found = await ctx.sql.query<{ qkey: string; reports: number; state: string }>(SQL.listedPage, guild, guild, guild, limit, offset);
  // The server's own among them, as written, for their Edit window: one read.
  const ownIds = found.filter(row => row.qkey.startsWith("q:")).map(row => Number(row.qkey.slice(2)));
  const owned = new Map(ownIds.length ? (await ctx.sql.query<OwnWords>(
    "select id, question, answer, also, wrong, category from trivia_questions where guild_id = ? and source = 'own' and id in (select value from json_each(?))", guild, JSON.stringify(ownIds)))
    .map(row => [row.id, row]) : []);
  const rows: Row[] = [];
  for (const row of found) {
    const question = await questionByKey(ctx, guild, row.qkey), benched = row.state === "benched", own = row.qkey.startsWith("q:");
    const mine = own ? owned.get(Number(row.qkey.slice(2))) : undefined;
    rows.push({
      id: row.qkey, key: row.qkey, question: question ? words(question.q, 300) : PAGE.gone, short: question ? shortOf(question.q) : PAGE.gone,
      ...(question ? answerLines(question.a, question.wrong, []) : {}),
      ...(mine ? { ...editOf(mine), id: row.qkey } : {}),
      from_line: row.qkey.startsWith("b:") ? PAGE.from.bank(question?.cat) : own ? PAGE.from.own : PAGE.from.ai(question ? words(question.cat, 60) : undefined),
      reports_line: PAGE.reports(row.reports), tag: benched ? PAGE.questionTag.benched : PAGE.questionTag.reported, tone: benched ? "warning" : "default",
      keep_line: benched ? PAGE.keepBenched : PAGE.keepReported, remove_line: own ? PAGE.removeOwn : PAGE.removeOther,
    });
  }
  return { rows, total: count?.n ?? 0 };
}

async function questions(args: Args, who: PageCaller, ctx: Ctx) {
  return choice(args.view, ["own", "reported"] as const, who) === "own" ? ownQuestions(args, who, ctx) : reportedQuestions(args, who, ctx);
}

/** How many questions players reported or benched now (the Reported list's total, and the tab's count). */
async function reportedCount(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(
    `select count(*) as n from (select qkey from trivia_reports where guild_id = ? union select qkey from trivia_benched where guild_id = ? and state = 'benched') k
     where not exists (select 1 from trivia_benched b where b.guild_id = ? and b.qkey = k.qkey and b.state = 'removed')`, guild, guild, guild);
  return row?.n ?? 0;
}

/** The settings the page shows (every one but the hidden champion role), as the Forms' defaults. */
function shownSettings(settings: TriviaSettings): Row {
  const shown: Row = {};
  for (const key of SHOWN) {
    const value = settings[key];
    if (value !== null) shown[key] = Array.isArray(value) ? [...value] : value;
  }
  return shown;
}

/** What the Questions and Settings tabs show: the settings, counts, AI use today and the last 7 days, the daily line. */
async function admin(_args: Args, who: PageCaller, ctx: Ctx, core: TriviaCore) {
  const guild = who.guild.id, now = Date.now(), settings = await core.settings(guild), zone = await core.timezone(guild);
  const [own] = await ctx.sql.query<{ n: number; benched: number }>(
    `select count(*) as n, coalesce(sum(exists (select 1 from trivia_benched b where b.guild_id = q.guild_id and b.qkey = 'q:' || q.id and b.state = 'benched')), 0) as benched
     from trivia_questions q where q.guild_id = ? and q.source = 'own'`, guild);
  const [benched] = await ctx.sql.query<{ n: number }>("select count(*) as n from trivia_benched where guild_id = ? and state = 'benched'", guild);
  const today = await usageToday(ctx, guild, localDate(now, zone));
  const dates = Array.from({ length: 7 }, (_, i) => localDate(now - (6 - i) * DAY, zone));
  const used = new Map((await ctx.sql.query<{ date: string; ai_rounds: number }>("select date, ai_rounds from trivia_usage where guild_id = ? and date in (select value from json_each(?))", guild, JSON.stringify(dates))).map(row => [row.date, row.ai_rounds]));
  const [players] = await ctx.sql.query<{ n: number }>("select count(*) as n from trivia_scores where guild_id = ? and points > 0", guild);
  return {
    settings: shownSettings(settings), daily_on: Boolean(settings.dailyChannel),
    own: own?.n ?? 0, own_hint: PAGE.ownHint(OWN_MAX), own_benched: own?.benched ?? 0, benched: benched?.n ?? 0, reported: await reportedCount(ctx, guild),
    report_line: PAGE.reportLine(REPORTS_TO_BENCH), own_line: PAGE.ownLine(OWN_MAX),
    ai_today: today.ai_rounds, ai_max: settings.aiRounds, checks_today: today.ai_checks, checks_max: AI_CHECKS_A_DAY,
    ai_days: dates.map(date => ({ id: date, day: weekday(date), rounds: used.get(date) ?? 0 })),
    daily_line: settings.dailyChannel ? PAGE.dailyOn(settings.dailyHour.padStart(2, "0")) : PAGE.dailyOff,
    ...(settings.dailyChannel ? { next_at: nextDaily(now, zone, settings.dailyHour) } : {}),
    zone_line: PAGE.zone(zoneWords(zone), settingsCommand(ctx)), reset_line: PAGE.resetLine(players?.n ?? 0),
  };
}

// ── Actions ──

/** The page's names for settings whose Fields are pickers, durations or lists (prefixed, so modules never clash). */
const FIELD_KEYS = { trivia_questionTime: "questionTime", trivia_channels: "channels", trivia_dailyChannel: "dailyChannel" } as const;
/** Every setting the page changes: all but the champion role, hidden while TRIVIA_CHAMPION is off. */
const SHOWN = ["answerMode", "questions", "questionTime", "difficulty", "channels", "language", "aiRounds", "dailyChannel", "dailyHour", "dailySource", "dailyTopic", "weekly"] as const;
type Shown = typeof SHOWN[number];

/** A setting's value checked as /settings checks it (core.checkSetting): the clean value, or no in its words. */
function checked(core: TriviaCore, who: PageCaller, key: Shown, value: unknown) {
  const result = core.checkSetting(key, value);
  return result.ok ? result.value : who.refuse(result.words);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** The setting kinds whose ids must be this server's (core.checkSettingIn). */
const PICKED: ReadonlyArray<string> = ["channel", "channels", "role", "roles"];

/**
 * What the form opened with (`was`: the admin answer's `settings`, which its defaults come from), or a refusal in the
 * page's reload words when it isn't an object of the page's settings. A setting it doesn't hold opened empty (the
 * daily channel, while the question of the day is off).
 */
function openedWith(value: unknown, who: PageCaller): Partial<Record<Shown, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return who.refuse(PAGE.reload);
  if (Object.keys(value).some(key => !(SHOWN as readonly string[]).includes(key))) who.refuse(PAGE.reload);
  return value as Partial<Record<Shown, unknown>>;
}

/** A setting's value as the form opened with it, as checkSetting reads it (as it was, when it reads as nothing). */
function opened(core: TriviaCore, key: Shown, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  const result = core.checkSetting(key, value);
  return result.ok ? result.value : value;
}

/**
 * Save settings as /settings does: each value checked as /settings checks it (core.checkSetting), then only the ones
 * the person changed: a value that differs from what the form opened with (`was`), so a tab opened before a change in
 * /settings or another tab never puts an old value back. Of those, a value that differs from what is stored now is
 * saved (core.setSetting), a channel first checked to be this server's and of the setting's kinds (core.checkSettingIn,
 * one read of its channels for each channel setting that changed), then the module's own settingsChanged on them (the
 * same function /settings calls). Every check comes before the first write, so a refused form saves nothing. Nothing
 * changed when no value differs from `was`. The page's pickers check their ids too, but only where this bot's page
 * offers the method, and a bot can have the method without the page (an update never adds one).
 * `daily` (the question of the day's on/off switch): off clears the daily channel, on needs one (sent, or kept).
 */
async function saveSettings(args: Args, who: PageCaller, ctx: Ctx, core: TriviaCore) {
  const guild = who.guild.id, was = openedWith(args.was, who), stored = await core.settings(guild);
  const sent: Partial<Record<Shown, unknown>> = {};
  for (const key of SHOWN) {
    const arg = (Object.entries(FIELD_KEYS).find(([, setting]) => setting === key)?.[0] ?? key) as keyof typeof args;
    if (args[arg] !== undefined) sent[key] = args[arg];
  }
  // A form without the on/off switch (another section's, an old tab's) leaves the daily channel as it sends it.
  // The question of the day was on when the form opened if it opened with a channel (admin's `daily_on`).
  if (args.daily !== undefined && typeof args.daily !== "boolean") who.refuse(PAGE.reload);
  const daily = typeof args.daily === "boolean" ? args.daily : null;
  let touched = daily !== null && daily !== Boolean(was.dailyChannel);
  if (daily === false) sent.dailyChannel = null;
  else if (daily === true && sent.dailyChannel === undefined && !was.dailyChannel && !stored.dailyChannel) who.refuse(PAGE.pickChannel);
  // Typed words as /settings reads them: trimmed, and empty is the default.
  for (const key of ["language", "dailyTopic"] as const) {
    if (typeof sent[key] === "string") sent[key] = (sent[key] as string).trim() || SETTINGS[key].default;
  }
  const changes: Array<[Shown, unknown]> = [];
  for (const key of SHOWN) {
    if (sent[key] === undefined) continue;
    const value = checked(core, who, key, sent[key]);
    // Left as the form opened with it: never saved, even where the setting moved since.
    if (same(value, opened(core, key, was[key]))) continue;
    touched = true;
    if (same(value, stored[key])) continue;
    // A channel the server didn't pick from its own is refused, as Discord's pickers in /settings only offer those.
    if (PICKED.includes(SETTINGS[key].kind)) {
      const there = await core.checkSettingIn(guild, key, value);
      if (!there.ok) who.refuse(there.words);
    }
    changes.push([key, value]);
  }
  for (const [key, value] of changes) await core.setSetting(guild, key, value as never);
  const changed = changes.map(([key]) => key);
  if (!touched) return { done: PAGE.nothingChanged };
  // Changed here, and already so (another tab, /settings): nothing to save.
  if (!changed.length) return { done: PAGE.saved };
  const writing = await settingsChanged(guild, changed, ctx, core);
  const now = await core.settings(guild), topic = words(now.dailyTopic, 40);
  if (writing === "written") return { done: fitText(PAGE.writing(topic), 200) };
  if (writing === "used") return { done: fitText(PAGE.usedUp(topic, now.aiRounds === 0, Boolean(now.dailyChannel)), 200) };
  return { done: PAGE.saved };
}

/** The server's own question a page names, or a refusal in the words for one that never was. */
async function ownQuestion(ctx: Ctx, who: PageCaller, id: number): Promise<{ question: string; answer: string; category: string; also: string; wrong: string }> {
  const [row] = await ctx.sql.query<{ question: string; answer: string; category: string; also: string; wrong: string }>(
    "select question, answer, category, also, wrong from trivia_questions where guild_id = ? and source = 'own' and id = ?", who.guild.id, id);
  return row ?? who.refuse(PAGE.questionGone);
}

/** Whether this server reported or benched the question a key names (not one it removed): else it is gone. */
async function listedKey(ctx: Ctx, who: PageCaller, key: string): Promise<{ benched: boolean }> {
  const guild = who.guild.id;
  const [state] = await ctx.sql.query<{ state: string }>("select state from trivia_benched where guild_id = ? and qkey = ?", guild, key);
  const [reports] = await ctx.sql.query<{ n: number }>("select count(*) as n from trivia_reports where guild_id = ? and qkey = ?", guild, key);
  if (state?.state === "removed" || (state?.state !== "benched" && !reports?.n)) who.refuse(PAGE.questionGone);
  return { benched: state?.state === "benched" };
}

/** A question's parts from the page's fields, checked as the add form checks them, with the form's lengths. */
function partsOf(args: Args, who: PageCaller) {
  const item = questionOf({
    question: textArg(args.question, who), answer: textArg(args.answer, who), category: textArg(args.category, who),
    wrong: wordsArg(args.trivia_wrong, 3, who), also: wordsArg(args.trivia_also, 10, who),
  });
  if (!item.question || !item.answer) who.refuse(PAGE.writeQuestion);
  if (item.question.length > 300 || [item.answer, ...item.wrong, ...item.also].some(text => text.length > 80)) who.refuse(PAGE.tooLong);
  return item;
}

/** Add, edit, remove or import the server's own questions; keep or remove a reported one. As `trivia questions` does. */
async function question(args: Args, who: PageCaller, ctx: Ctx) {
  const what = choice(args.what, ["add", "edit", "remove", "import", "keep", "drop"] as const, who), guild = who.guild.id, now = Date.now();
  if (what === "add" || what === "edit") {
    const item = partsOf(args, who);
    // An edit is saved as a new question: the old one goes with its reports, so they never stick to new words.
    if (what === "edit") {
      const id = idArg(args.question_id, who), was = await ownQuestion(ctx, who, id);
      const same = item.question === was.question && item.answer === was.answer && item.category === was.category
        && JSON.stringify(item.wrong) === was.wrong && JSON.stringify(item.also) === was.also;
      if (same) return { done: PAGE.nothingChanged };
      await forgetOwn(ctx, guild, id);
    }
    const added = await addQuestion(ctx, guild, item, who.user.id, now);
    if (!added.ok) return who.refuse(added.why === "right" ? COPY.wrongIsRight : added.why === "full" ? COPY.full : added.why === "duplicate" ? PAGE.duplicate : COPY.needThree);
    // The page's lists show no numbers, so its done words name none.
    return { done: what === "edit" ? PAGE.savedAgain : added.typed ? PAGE.addedTyped : PAGE.added };
  }
  if (what === "remove") {
    const id = idArg(args.question_id, who);
    await ownQuestion(ctx, who, id);
    await forgetOwn(ctx, guild, id);
    return { done: PAGE.removed };
  }
  if (what === "import") {
    const text = textArg(args.text, who);
    if (!text.trim()) who.refuse(PAGE.pasteSome);
    const plan = await importQuestions(ctx, guild, text, who.user.id, now);
    return { done: fitText([COPY.imported(plan.adding.length, plan.skipped.length), ...plan.skipped.slice(0, 3)].join(" "), 200) };
  }
  const key = keyArg(args.key, who), { benched } = await listedKey(ctx, who, key);
  if (what === "keep") {
    await keepReported(ctx, guild, key);
    return { done: benched ? COPY.kept : PAGE.keptReported };
  }
  await removeReported(ctx, guild, key);
  return { done: key.startsWith("q:") ? PAGE.removed : COPY.dropped };
}

/**
 * Give, take or reset one member's points, or reset everyone's, as `trivia points` does. The picker's window sends its
 * "What to do" pick as `what`; the player window's Give, Take and Reset buttons send theirs as `action`.
 */
async function points(args: Args, who: PageCaller, ctx: Ctx, core: TriviaCore) {
  const guild = who.guild.id;
  if (args.everyone !== undefined && args.everyone !== true) who.refuse(PAGE.reload);
  if (args.everyone === true) return { done: COPY.resetAllDone(await resetEveryone(ctx, guild)) };
  if (args.what !== undefined && args.action !== undefined) who.refuse(PAGE.reload);
  const what = choice(args.what ?? args.action, ["give", "take", "reset"] as const, who);
  // The member picker's field, or a leaderboard row's.
  const member = memberArg(args.trivia_member ?? args.member, who);
  const found = await core.member(guild, member).catch(() => who.refuse(PAGE.discordBusy));
  if (found?.bot) who.refuse(COPY.noBots);
  const [row] = await ctx.sql.query<{ name: string }>("select name from trivia_scores where guild_id = ? and user_id = ?", guild, member);
  if (!found && !row) who.refuse(PAGE.notHere);
  const name = bare(cleanText(found?.name || row?.name || "")).trim();
  if (what === "reset") {
    await resetMember(ctx, guild, member);
    return { done: PAGE.pointsReset(fitText(name || PAGE.someone, 32)) };
  }
  const amount = args.amount;
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > 100_000) who.refuse(COPY.pointsAmount);
  const after = await changePoints(ctx, core, guild, { id: member, name: found?.name ?? row?.name ?? "" }, what === "give" ? amount : -amount, Date.now());
  return { done: PAGE.pointsNow(fitText(name || PAGE.someone, 32), after.all, after.week) };
}

/** Mention me when the question of the day posts: on or off for the person pressing, 40 people at most. */
async function notify(args: Args, who: PageCaller, ctx: Ctx) {
  if (typeof args.on !== "boolean") who.refuse(PAGE.reload);
  const now = await setNotify(ctx, who.guild.id, who.user, args.on);
  if (now === "full") who.refuse(COPY.notifyFull(NOTIFY_MAX));
  return { done: now === "on" ? PAGE.notifyOn : COPY.notifyOff };
}

// ── Schemas: closed, every field the page reads ──

const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const strings: JsonSchema = { type: "array", items: string };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
/** The most pages a list has: 5,000 players at 10 a page, with room (a page past SQLite's offset would be its error). */
const paging = { page: { type: "integer", maximum: 1_000 } as JsonSchema, limit: integer, q: { type: "string", maxLength: 200 } as JsonSchema };
const listOf = (row: JsonSchema, more: Record<string, JsonSchema> = {}) => object({ rows: { type: "array", items: row }, total: integer, ...more }, ["rows", "total"]);
const emptyList = { rows: [], total: 0 };
const text = (most: number): JsonSchema => ({ type: "string", maxLength: most });
const done = object({ done: string });
const manager = ["manageServer"] as const;

const boardRow = object({
  ...fields(string, "id user_id avatar name row_name place_label week_line month_line all_line channel_id title tag tone progress_line result_line started_line"),
  ...fields(integer, "place points week_points month_points all_points"), at: number,
}, ["id"]);
const meOutput = object({
  ...fields(integer, "week_points month_points all_points right answered best_streak rounds wins daily_streak daily_best"),
  ...fields(string, "name avatar week_place week_place_hint all_place_line right_hint streak_unit today_line today_channel_id today_message_id points_line rounds_line me_line"),
  ...fields(boolean, "notify daily_on"), ...fields(number, "today_closes_at next_at"),
  days: { type: "array", items: object({ ...fields(string, "id day_line question answer_line tag tone") }, ["id", "day_line", "question", "tag", "tone"]) },
}, ["week_points", "month_points", "all_points", "week_place", "right", "answered", "right_hint", "best_streak", "rounds", "wins", "daily_streak", "streak_unit", "daily_best", "notify", "daily_on", "today_line", "days", "points_line", "rounds_line"]);
/** Before trivia's tables exist: nothing yet, the question of the day off (the default), and how points work. */
const meEmpty = {
  week_points: 0, month_points: 0, all_points: 0, week_place: PAGE.noPlace, right: 0, answered: 0, right_hint: PAGE.rightHint(0, 0),
  best_streak: 0, rounds: 0, wins: 0, daily_streak: 0, streak_unit: PAGE.days(0), daily_best: 0, notify: false,
  daily_on: false, today_line: PAGE.today.off, days: [], points_line: PAGE.pointsLine(POINTS, SPEED_SHARE, STREAK_FROM, STREAK_BONUS, DAILY_POINTS),
  rounds_line: PAGE.roundsLine(),
};
const questionRow = object({
  ...fields(string, "id key question short answer category answer_line wrong_line also_line category_line from_line reports_line keep_line remove_line tag tone"),
  question_id: integer, wrong: strings, also: strings,
}, ["id"]);
const settingsFields = {
  ...fields(string, "answerMode difficulty language dailyChannel dailyHour dailySource dailyTopic"), ...fields(integer, "questions questionTime aiRounds"),
  channels: strings, weekly: boolean,
};
const settingsOutput = object(settingsFields, ["answerMode", "questions", "questionTime", "difficulty", "channels", "language", "aiRounds", "dailyHour", "dailySource", "dailyTopic", "weekly"]);
const adminOutput = object({
  settings: settingsOutput, daily_on: boolean,
  ...fields(integer, "own own_benched benched reported ai_today ai_max checks_today checks_max"), ...fields(string, "own_hint own_line report_line daily_line zone_line reset_line"),
  next_at: number, ai_days: { type: "array", items: object({ id: string, day: string, rounds: integer }) },
}, ["settings", "daily_on", "own", "own_hint", "own_benched", "benched", "reported", "report_line", "own_line", "ai_today", "ai_max", "checks_today", "checks_max", "ai_days", "daily_line", "zone_line", "reset_line"]);
/** What the page gets before trivia's tables exist: the defaults, and nothing counted. */
const adminEmpty = (() => {
  const settings: Record<string, Json> = Object.fromEntries(SHOWN.filter(key => key !== "dailyChannel").map(key => {
    const setting = SETTINGS[key] as { default?: Json };
    return [key, key === "channels" ? [] : setting.default ?? null];
  }));
  return {
    settings, daily_on: false, own: 0, own_hint: PAGE.ownHint(OWN_MAX), own_benched: 0, benched: 0, reported: 0, report_line: PAGE.reportLine(REPORTS_TO_BENCH), own_line: PAGE.ownLine(OWN_MAX), ai_today: 0, ai_max: SETTINGS.aiRounds.default,
    checks_today: 0, checks_max: AI_CHECKS_A_DAY, ai_days: [], daily_line: PAGE.dailyOff, zone_line: PAGE.zone("UTC", "settings"), reset_line: PAGE.resetLine(0),
  };
})();
const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour));

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    board: {
      needs: [], run: board, empty: { ...emptyList, empty_line: PAGE.noRoundsYet }, output: listOf(boardRow, { empty_line: string }),
      input: object({ ...paging, view: oneOf("board", "rounds"), when: oneOf("week", "month", "all", "last") }, []),
    },
    me: { needs: [], run: me, empty: meEmpty, output: meOutput },
    questions: {
      needs: manager, run: questions, empty: emptyList, output: listOf(questionRow),
      input: object({ ...paging, view: oneOf("own", "reported"), show: oneOf("all", "benched", "typed") }, ["view"]),
    },
    admin: { needs: manager, run: admin, empty: adminEmpty, output: adminOutput },
  },
  methods: {
    settings: {
      needs: manager, run: saveSettings, output: done,
      input: object({
        answerMode: oneOf(...Object.keys(SETTINGS.answerMode.choices)), questions: integer, trivia_questionTime: integer, difficulty: oneOf(...Object.keys(SETTINGS.difficulty.choices)),
        trivia_channels: { type: "array", items: text(20), maxItems: 25 }, language: text(200), aiRounds: integer, daily: boolean, trivia_dailyChannel: text(20),
        dailyHour: oneOf(...HOURS), dailySource: oneOf(...Object.keys(SETTINGS.dailySource.choices)), dailyTopic: text(500), weekly: boolean,
        // What the form opened with: trivia_admin's settings, as the page binds them. A call without it is refused in
        // the page's reload words (saveSettings); one of another shape is turned away before the module runs.
        was: object(settingsFields, []),
      }, []),
    },
    question: {
      needs: manager, run: question, output: done,
      input: object({
        what: oneOf("add", "edit", "remove", "import", "keep", "drop"), question_id: { type: "integer", minimum: 1 }, key: text(40),
        question: text(1_000), answer: text(500), trivia_wrong: { type: "array", items: text(100), maxItems: 3 }, trivia_also: { type: "array", items: text(100), maxItems: 10 },
        category: text(100), text: text(20_000),
      }, ["what"]),
    },
    points: {
      needs: manager, run: points, output: done,
      input: object({ member: text(20), trivia_member: text(20), what: oneOf("give", "take", "reset"), action: oneOf("give", "take", "reset"), amount: integer, everyone: boolean }, []),
    },
    notify: { needs: [], run: notify, output: done, input: object({ on: boolean }) },
  },
};
