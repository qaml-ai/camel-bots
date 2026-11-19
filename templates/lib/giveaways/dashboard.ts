// Giveaways' dashboard reads and actions (page.tsx; words in PAGE, config.ts). Reads stay in this server and change
// nothing. Actions call the same plain functions as the buttons and commands (joinGiveaway, leaveGiveaway, claimPrize,
// startGiveaway, endGiveaway, rerollGiveaway, cancelNow), which check the state again at the press.
//
// Anyone in the server reads `board` and presses `entry`, for themselves alone. A manager (camel's who.can, no Discord
// call for a manager or a member) sees every channel's giveaways. Anyone else sees a giveaway only in a channel Discord
// says they can view: the distinct channels a list would show (at most VIEW_CHANNELS, the newest giveaways' first), one
// // memberPermissions each per call, and the SQL kept to those channels, so paging and totals stay right. The running
// cards read the person's member once more (core.member), only when a card's rules need their roles or join date, so a
// card offers Join only when the press would pass (ruleRefusal, the rule function a Join uses). A Join makes its free
// SQL checks first and at most one Discord read of its own (that channel's view); the member facts its rules need come
// from core's member read, which core shares within the call. Manage Server reads `admin` and `preview` and runs `run`
// and `settings`.
import type { Ctx, GuildMember, JsonSchema } from "camel-bots";
import { errorText, fitText, isBusy, joinList, plural, type ModuleUi, type PageCaller } from "../core/index.ts";
import {
  ENTRIES_KEPT_MS, GIVEAWAYS_DM, LATE_NOTE_MS, LEVEL_RULE, MAX_ABOUT, MAX_DURATION, MAX_PRIZE, MAX_RUNNING, MAX_TRIES, MAX_WINNERS, MIN_DURATION,
  NEW_ACCOUNT_WARN_MS, NEW_MEMBER_WARN_MS, PAGE, ROLE_PINGS, TEXT,
} from "./config.ts";
import { SETTINGS, type GiveawaySettings, type GiveawaysCore } from "./settings.ts";
import { getGiveaway, poolTickets, winnersOf, type Giveaway, type Winner } from "./store.ts";
import { accountMadeAt, accountRefusal, needsRules, ruleRefusal, type JoinRefusal } from "./rules.ts";
import { joinGiveaway, leaveGiveaway, showCount, type Joined } from "./enter.ts";
import { claimPrize } from "./claim.ts";
import { startGiveaway, startProblem, type StartOptions } from "./start.ts";
import { cancelNow, drawEmptyPlaces, endGiveaway, rerollGiveaway, stoppedAtCap } from "./finish.ts";
import { announcement, current, lengthWords, runningPost } from "./views.ts";

const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
/**
 * The most channels a member's list asks Discord about, per call, the newest giveaways' channels first: rows in further
 * channels are left out. Each ask takes one of the bot's Discord actions, which all its servers share, so a member
 * reloading the page can't use them up. Newest first: a giveaway staff just started, or just drew, always shows to
 * whoever can see its channel.
 */
const VIEW_CHANNELS = 2;
/** Running cards: every running giveaway (MAX_RUNNING at most, unless the bot's owner raised it). */
const RUNNING_ROWS = 25;
const needs = ["manageServer"] as const;
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean>;
type Key = Extract<keyof typeof SETTINGS, string>;

const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
/** A name without bidi controls (U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F), which would turn a line around. */
const bare = (name: string) => name.replace(/[‎‏‪-‮⁦-⁩]/g, "");
/** A stored name (an entry's, a host's), as the page shows it: plain, never a mention. */
const nameOf = (name: string) => fitText(bare(cleanText(name)).trim(), 80) || "Someone";
const prizeOf = (g: Pick<Giveaway, "prize">) => fitText(bare(cleanText(g.prize)).trim(), MAX_PRIZE) || PAGE.previewPrize;
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;
const ids = (values: readonly (string | number)[]) => JSON.stringify(values);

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

/** A giveaway's number: a whole number from 1, as the server numbers them. */
function numberArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) who.refuse(PAGE.reload);
  return value;
}

/** A Discord id (a member, a channel, a role): 15 to 21 digits and a 64-bit number, as the host takes one. */
function idArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

const search = (args: Args, who: PageCaller) => textArg(args.q, who).trim().slice(0, 100);

/** A wait in words, rounded up (a refusal says when they can enter): "in 3 days", "in 2 hours", "in 5 minutes". */
function waitWords(ms: number): string {
  if (ms >= 2 * DAY) return plural(Math.ceil(ms / DAY), "day");
  if (ms >= HOUR) return plural(Math.ceil(ms / HOUR), "hour");
  return plural(Math.max(1, Math.ceil(ms / MINUTE)), "minute");
}

/**
 * The time left before a deadline, rounded down and said with "over", so it never says more time than the deadline's
 * exact date shows (Claim by): "over 2 days", "over 28 hours", "over 40 minutes", "under a minute".
 */
function leftWords(ms: number): string {
  if (ms < MINUTE) return PAGE.underAMinute;
  return PAGE.over(ms >= 2 * DAY ? plural(Math.floor(ms / DAY), "day") : ms >= HOUR ? plural(Math.floor(ms / HOUR), "hour") : plural(Math.floor(ms / MINUTE), "minute"));
}

/** Why someone can't join, in the page's words: a card's line, or a Join's refusal. */
function refusalWords(refusal: JoinRefusal, g: Pick<Giveaway, "ends_at" | "level">, s: GiveawaySettings, now: number): string {
  switch (refusal.why) {
    case "account": return refusal.from! > g.ends_at ? PAGE.accountThis(lengthWords(s.accountAge)) : PAGE.accountSoonIn(waitWords(refusal.from! - now));
    case "new": return refusal.from! > g.ends_at ? PAGE.memberThis(lengthWords(s.memberAge)) : PAGE.memberSoonIn(waitWords(refusal.from! - now));
    case "blocked": return PAGE.blocked;
    case "role": return PAGE.needRole;
    case "level": return PAGE.needLevel(g.level, refusal.level ?? 0);
    default: return PAGE.unread;
  }
}

/**
 * Whether the person using the page can view a channel, as Discord says now: one memberPermissions per channel per
 * call, kept for the call. A read that fails, someone not in the server, or a server that hasn't allowed the bot to
 * read roles: not shown. The builder's preview has no Discord, and its test server's channels are everyone's.
 */
function channelViews(ctx: Ctx, who: PageCaller) {
  const seen = new Map<string, Promise<string[]>>();
  const held = (channel: string): Promise<string[]> => {
    let found = seen.get(channel);
    if (!found) {
      found = ctx.discord.memberPermissions(who.guild.id, who.user.id, channel).then(got => got ?? [], () => []);
      seen.set(channel, found);
    }
    return found;
  };
  return (channel: string): Promise<boolean> => (who.preview ? Promise.resolve(true) : held(channel).then(got => got.includes("view")));
}

/**
 * The channels a list may show: for a manager, every channel of the giveaways it would list (`which`: running, or
 * settled ended ones); for anyone else, the first VIEW_CHANNELS of them by their newest giveaway (the latest started,
 * or the latest ended) that the person can view. Whether they manage the server is camel's answer (who.can: in a read,
 * no Discord call for a manager or a member; one for the bot's owner or an editor), never a channel's permissions,
 * which a channel overwrite could give Manage Server. In the builder's preview it follows who they view the page as.
 */
async function shownChannels(ctx: Ctx, who: PageCaller, which: "running" | "ended", can: ReturnType<typeof channelViews>): Promise<string[]> {
  const rows = which === "running"
    ? await ctx.sql.query<{ channel_id: string }>("select channel_id, max(number) as newest from giveaways_giveaways where guild_id = ? and status = 'running' group by channel_id order by newest desc limit ?", who.guild.id, VIEW_CHANNELS)
    : await ctx.sql.query<{ channel_id: string }>("select channel_id, max(ended_at) as latest, max(number) as newest from giveaways_giveaways where guild_id = ? and status = 'ended' and step = '' group by channel_id order by latest desc, newest desc limit ?", who.guild.id, VIEW_CHANNELS);
  // A manager sees every channel's giveaways, with no channel read (one more query for the channels).
  if (rows.length && await who.can("manageServer").catch(() => false)) {
    return (which === "running"
      ? await ctx.sql.query<{ channel_id: string }>("select distinct channel_id from giveaways_giveaways where guild_id = ? and status = 'running'", who.guild.id)
      : await ctx.sql.query<{ channel_id: string }>("select distinct channel_id from giveaways_giveaways where guild_id = ? and status = 'ended' and step = ''", who.guild.id)).map(row => row.channel_id);
  }
  const viewable = await Promise.all(rows.map(row => can(row.channel_id)));
  return rows.filter((_, at) => viewable[at]).map(row => row.channel_id);
}

/** Whether a round is still being drawn past this winner's row, so it isn't theirs yet (claimPrize's `committed`). */
const settled = (w: Pick<Winner, "round" | "status" | "out_round">, g: { round: number; step: string }) =>
  !(w.round === g.round && ["draw", "post", "commit"].includes(g.step)) && !(w.status === "replaced" && w.out_round === g.round && g.step !== "");

/** Whether a win can be claimed now, as Discord offers the button: a claim window still open, or a prize ticket (tickets in the bot). */
const claimable = (w: Pick<Winner, "status" | "claim_by">, now: number, tickets: boolean) =>
  w.status === "won" && (w.claim_by !== null ? w.claim_by >= now : tickets);

/** Their chance of winning as it stands, an estimate (winners × their entries over all entries). */
function chanceLine(g: Giveaway, mine: number): string {
  if (g.entries <= g.winners) return PAGE.chanceAll(mine);
  const p = Math.min(1, (g.winners * mine) / Math.max(1, g.tickets));
  return PAGE.chance(mine, p >= 0.5 ? `${Math.round(p * 100)}%` : `1 in ${Math.max(2, Math.round(1 / p))}`);
}

// ── The board: anyone in the server ──

/** The rules that hold for every giveaway here, for How entering works. Role lists as ids, each drawn as its role. */
function rules(s: GiveawaySettings): Record<string, unknown> {
  return {
    ...(s.accountAge > 0 ? { account_line: PAGE.ruleAccount(lengthWords(s.accountAge)) } : {}),
    ...(s.memberAge > 0 ? { member_line: PAGE.ruleMember(lengthWords(s.memberAge)) } : {}),
    ...(s.blockedRoles.length ? { blocked_line: PAGE.ruleBlocked } : {}), blocked_roles: s.blockedRoles.map(id => ({ id })),
    ...(s.bonusRoles.length ? { bonus_line: PAGE.ruleBonus(s.bonusEntries) } : {}), bonus_roles: s.bonusRoles.map(id => ({ id })),
    ...(s.claimTime > 0 ? { claim_rule_line: PAGE.ruleClaim(lengthWords(s.claimTime)) } : {}),
  };
}

/** `refusal`: why they can't join it (account age, or a rule their member fails), null when a Join would pass. */
function runningRow(g: Giveaway & { mine: number }, s: GiveawaySettings, refusal: JoinRefusal | null, now: number): Row {
  const shut = now >= g.ends_at || g.step !== "";
  const row: Row = {
    id: g.number, number: g.number, prize: prizeOf(g), winners: g.winners, entries: g.entries,
    entered_line: PAGE.entered(g.entries, g.tickets), host: nameOf(g.host_name), channel_id: g.channel_id, message_id: g.message_id,
    in: g.mine > 0, can_join: !g.mine && !shut && !refusal, can_leave: g.mine > 0 && !shut,
    // Past its end (being drawn) it has no "Ends": closed_line says what is happening.
    ...(shut ? {} : { ends_at: g.ends_at }),
  };
  if (g.about) row.about = fitText(cleanText(g.about), 300);
  if (g.role_id) row.role_id = g.role_id;
  if (g.level > 0) row.level = g.level;
  if (shut) row.closed_line = PAGE.beingDrawn;
  else if (g.mine) row.chance_line = chanceLine(g, g.mine);
  else if (refusal) row.cant_line = refusalWords(refusal, g, s, now);
  return row;
}

/**
 * Why the person can't join each running giveaway they could press Join on: the account age (free), then the rules
 * that need their member (ruleRefusal, as a Join checks them). Their member is read once, and only when such a rule
 * applies to a card. A failed read leaves those cards' Join on: the press checks everything again.
 */
async function refusals(running: ReadonlyArray<Giveaway & { mine: number }>, s: GiveawaySettings, who: PageCaller, core: GiveawaysCore, now: number) {
  const me = who.user.id, found = new Map<number, JoinRefusal>(), asks: Array<Giveaway & { mine: number }> = [];
  for (const g of running) {
    if (g.mine || now >= g.ends_at || g.step !== "") continue;
    const account = accountRefusal(g, s, me, now);
    if (account) found.set(g.number, account);
    else if (needsRules(g, s)) asks.push(g);
  }
  const member: GuildMember | null = asks.length ? await core.member(who.guild.id, me).catch(() => null) : null;
  if (member) {
    for (const g of asks) {
      const refusal = await ruleRefusal(core, g, s, me, member, now);
      if (refusal) found.set(g.number, refusal);
    }
  }
  return found;
}

/** The tiles, the prize to claim, How entering works and the running cards: what the page's top and Running read. */
async function home(who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const guild = who.guild.id, me = who.user.id, now = Date.now(), s = await core.settings(guild);
  const channels = await shownChannels(ctx, who, "running", channelViews(ctx, who));
  const running = channels.length ? await ctx.sql.query<Giveaway & { mine: number }>(
    `select g.*, coalesce(e.tickets, 0) as mine from giveaways_giveaways g left join giveaways_entries e on e.guild_id = g.guild_id and e.number = g.number and e.user_id = ?
     where g.guild_id = ? and g.status = 'running' and g.channel_id in (select value from json_each(?)) order by g.ends_at, g.number limit ?`, me, guild, ids(channels), RUNNING_ROWS) : [];
  const [count] = channels.length ? await ctx.sql.query<{ n: number }>(
    "select count(*) as n from giveaways_giveaways where guild_id = ? and status = 'running' and channel_id in (select value from json_each(?))", guild, ids(channels)) : [];
  const [entered] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from giveaways_entries e join giveaways_giveaways g on g.guild_id = e.guild_id and g.number = e.number where e.guild_id = ? and e.user_id = ? and g.status = 'running'", guild, me);
  const wins = await ctx.sql.query<Winner & { number: number; prize: string; g_round: number; step: string }>(
    `select w.*, g.prize, g.round as g_round, g.step from giveaways_winners w join giveaways_giveaways g on g.guild_id = w.guild_id and g.number = w.number
     where w.guild_id = ? and w.user_id = ? and g.status = 'ended' and w.status in ('won', 'claimed') order by w.claim_by is null, w.claim_by, w.number`, guild, me);
  const tickets = core.module("tickets") !== null;
  const mine = wins.filter(w => settled(w, { round: w.g_round, step: w.step }));
  const toClaim = mine.filter(w => claimable(w, now, tickets));
  const first = toClaim[0], cant = await refusals(running, s, who, core, now);
  return {
    running_count: count?.n ?? 0, mine: entered?.n ?? 0, to_claim: toClaim.length, wins: mine.length,
    ...(first ? {
      claim_giveaway: first.number, claim_label: first.claim_by === null ? PAGE.ticketLabel : PAGE.claimLabel,
      claim_line: PAGE.claimNotice(prizeOf(first), first.claim_by === null, toClaim.length - 1, first.claim_by === null ? "" : leftWords(first.claim_by - now)),
    } : {}),
    running: running.map(g => runningRow(g, s, cant.get(g.number) ?? null, now)),
    ...rules(s),
  };
}

/** Yours: their running entries and their wins (to claim first), paged. Their own rows: no Discord read. */
async function mine(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const guild = who.guild.id, me = who.user.id, now = Date.now(), { limit, offset } = pageOf(args, 25);
  const entries = await ctx.sql.query<Pick<Giveaway, "number" | "prize" | "channel_id" | "message_id" | "ends_at" | "step"> & { tickets: number }>(
    `select g.number, g.prize, g.channel_id, g.message_id, g.ends_at, g.step, e.tickets from giveaways_entries e join giveaways_giveaways g on g.guild_id = e.guild_id and g.number = e.number
     where e.guild_id = ? and e.user_id = ? and g.status = 'running'`, guild, me);
  const wins = await ctx.sql.query<Winner & Pick<Giveaway, "prize" | "channel_id" | "message_id" | "host_name" | "step"> & { number: number; g_round: number }>(
    `select w.*, g.prize, g.channel_id, g.message_id, g.host_name, g.round as g_round, g.step from giveaways_winners w join giveaways_giveaways g on g.guild_id = w.guild_id and g.number = w.number
     where w.guild_id = ? and w.user_id = ? and g.status = 'ended' and w.status in ('won', 'claimed', 'expired', 'replaced') order by w.drawn_at desc limit 1000`, guild, me);
  const tickets = core.module("tickets") !== null;
  const rows: Array<Row & { order: number; sort: number }> = [];
  for (const e of entries) {
    const shut = now >= e.ends_at || e.step !== "";
    rows.push({ id: e.number, number: e.number, prize: prizeOf(e), tag: PAGE.tag.in, tone: "success", state_line: shut ? PAGE.beingDrawn : PAGE.youreIn(e.tickets),
      ...(shut ? {} : { ends_at: e.ends_at }), channel_id: e.channel_id, message_id: e.message_id, can_leave: !shut, can_claim: false, order: 1, sort: e.ends_at });
  }
  for (const w of wins) {
    if (!settled(w, { round: w.g_round, step: w.step })) continue;
    const can = claimable(w, now, tickets);
    const [tag, tone, state] = w.status === "claimed" ? [PAGE.tag.claimed, "success", PAGE.claimedIt]
      : w.status === "expired" ? [PAGE.tag.late, "muted", PAGE.expired]
        : w.status === "replaced" ? [PAGE.tag.replaced, "muted", PAGE.replaced]
          : can ? [PAGE.tag.won, "warning", w.claim_by === null ? PAGE.wonTicket : PAGE.wonClaim]
            : w.claim_by !== null && w.claim_by < now ? [PAGE.tag.late, "muted", PAGE.wonLate] : [PAGE.tag.won, "success", PAGE.wonHost(nameOf(w.host_name))];
    rows.push({ id: w.number, number: w.number, prize: prizeOf(w), tag, tone, state_line: state, drawn_at: w.drawn_at, channel_id: w.channel_id, message_id: w.message_id,
      can_leave: false, can_claim: can, ...(can ? { claim_label: w.claim_by === null ? PAGE.ticketLabel : PAGE.claimLabel } : {}),
      ...(can && w.claim_by !== null ? { claim_by: w.claim_by } : {}), order: can ? 0 : 2, sort: can ? w.claim_by ?? Infinity : -w.drawn_at });
  }
  rows.sort((a, b) => a.order - b.order || a.sort - b.sort || (a.number as number) - (b.number as number));
  return { rows: rows.slice(offset, offset + limit).map(({ order: _order, sort: _sort, ...row }) => row), total: rows.length };
}

/** A settled giveaway's results, in the Results card's words (names, never mentions). */
async function resultLines(ctx: Ctx, g: Giveaway, winners: readonly Winner[], tickets: number | undefined, me: string, now: number): Promise<Row> {
  const names = new Map(winners.map(w => [w.user_id, nameOf(w.name)]));
  const won = current(winners), purged = now > g.ends_at + ENTRIES_KEPT_MS;
  // The person viewing is "you", named first: "Won by you and Cy.", "You and Cy" (the window's fact), "You claimed it."
  const youFirst = (list: readonly Winner[]) => [...list].sort((a, b) => Number(b.user_id === me) - Number(a.user_id === me));
  const namesOf = (list: readonly Winner[], start: boolean) =>
    youFirst(list).map((w, at) => (w.user_id !== me ? names.get(w.user_id)! : start && at === 0 ? PAGE.youStart : PAGE.you));
  const nobody = won.length ? "" : (await stoppedAtCap(ctx, g, winners)) ? PAGE.drawStopped : g.entries ? PAGE.nobodyCould : PAGE.nobodyEntered;
  const row: Row = {
    id: g.number, number: g.number, prize: prizeOf(g), ended_at: g.ended_at ?? g.ends_at, drawn_at: g.ended_at ?? g.ends_at, channel_id: g.channel_id, message_id: g.message_id,
    host: nameOf(g.host_name), entered_fact: PAGE.enteredCount(g.entries, g.tickets), won_line: won.length ? PAGE.wonBy(namesOf(won, false)) : nobody,
  };
  // The window's facts: who won, or the sentence that says why nobody did.
  if (won.length) row.winner_names = joinList(namesOf(won, true));
  else row.nobody_line = nobody;
  // Nobody entered: the won line says so already.
  if (g.entries) row.entered_line = PAGE.enteredAll(g.entries, g.tickets);
  // The list says only what happened to their own entry, and a win is in the won line already. "You won this one" is
  // the window's green line, and "You didn't enter" is in the window alone.
  if (won.some(w => w.user_id === me)) row.you_won_line = PAGE.youWon;
  else if (!purged && tickets) row.your_line = row.you_in_line = PAGE.youWereIn(tickets);
  else if (!purged) row.out_line = PAGE.youWerent;
  const claimed = winners.filter(w => w.status === "claimed");
  if (claimed.length) row.claimed_line = PAGE.claimedBy(namesOf(claimed, true));
  const redraws = winners.filter(w => w.replaces).map(w => {
    const old = winners.find(o => o.user_id === w.replaces), oldName = names.get(w.replaces!) ?? "someone";
    return old?.status === "expired" ? PAGE.redrawClaim(names.get(w.user_id)!, oldName) : PAGE.redrawStaff(names.get(w.user_id)!, oldName);
  });
  if (redraws.length) row.redraw_line = redraws.join(" ");
  const skipped = winners.filter(w => w.status === "skipped").length;
  if (skipped) row.skipped_line = PAGE.skipped(skipped);
  if (g.late_ms > LATE_NOTE_MS) row.late_line = PAGE.late(lengthWords(g.late_ms));
  if (g.ended_by) row.ended_line = PAGE.endedEarly(nameOf(g.ended_by));
  return row;
}

/** Results: settled giveaways in channels they can view, newest first, paged, by prize or number. */
async function ended(args: Args, who: PageCaller, ctx: Ctx) {
  const guild = who.guild.id, now = Date.now(), q = search(args, who), { limit, offset } = pageOf(args, 25);
  const channels = await shownChannels(ctx, who, "ended", channelViews(ctx, who));
  if (!channels.length) return { rows: [], total: 0 };
  const digits = /^#?\d{1,9}$/.test(q) ? Number(q.replace("#", "")) : -1;
  const values = [guild, ids(channels), q, digits, like(q)];
  // The same filter twice, written out (a query's text is fixed words; everything else is a `?`).
  const found = await ctx.sql.query<Giveaway>(
    `select * from giveaways_giveaways where guild_id = ? and status = 'ended' and step = '' and channel_id in (select value from json_each(?))
     and (? = '' or number = ? or prize like ? escape '\\' collate nocase) order by ended_at desc, number desc limit ? offset ?`, ...values, limit, offset);
  const [count] = await ctx.sql.query<{ n: number }>(
    `select count(*) as n from giveaways_giveaways where guild_id = ? and status = 'ended' and step = '' and channel_id in (select value from json_each(?))
     and (? = '' or number = ? or prize like ? escape '\\' collate nocase)`, ...values);
  if (!found.length) return { rows: [], total: count?.n ?? 0 };
  const numbers = ids(found.map(g => g.number));
  const drawn = await ctx.sql.query<Winner & { number: number }>("select * from giveaways_winners where guild_id = ? and number in (select value from json_each(?)) order by number, round, drawn_at, user_id", guild, numbers);
  const theirs = await ctx.sql.query<{ number: number; tickets: number }>("select number, tickets from giveaways_entries where guild_id = ? and user_id = ? and number in (select value from json_each(?))", guild, who.user.id, numbers);
  const mineOf = new Map(theirs.map(row => [row.number, row.tickets]));
  const rows: Row[] = [];
  for (const g of found) rows.push(await resultLines(ctx, g, drawn.filter(w => w.number === g.number), mineOf.get(g.number), who.user.id, now));
  return { rows, total: count?.n ?? 0 };
}

async function board(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const view = choice(args.view, ["home", "mine", "ended"] as const, who, "home");
  if (view === "mine") return mine(args, who, ctx, core);
  if (view === "ended") return ended(args, who, ctx);
  return home(who, ctx, core);
}

// ── Joining, leaving and claiming from the page: anyone in the server, for themselves ──

function joinWords(joined: Exclude<Joined, { ok: true }>, s: GiveawaySettings, now: number): string {
  if ("refused" in joined) return refusalWords(joined, joined.g, s, now);
  if (joined.why === "already") return PAGE.already;
  return joined.why === "before" ? PAGE.cantSee : PAGE.shut[joined.why];
}

/**
 * Join's own Discord read, after the free checks: whether they can view the giveaway's channel now (a role or member
 * deny included). Someone who can't is refused; so is a server that hasn't allowed the bot to read roles.
 */
async function mayView(ctx: Ctx, who: PageCaller, g: Giveaway): Promise<boolean> {
  if (who.preview) return true;
  let refusal: string;
  try {
    if ((await ctx.discord.memberPermissions(who.guild.id, who.user.id, g.channel_id))?.includes("view")) return true;
    refusal = PAGE.cantSee;
  } catch (error) {
    refusal = errorText(error).startsWith("This server hasn't allowed ") ? PAGE.cantCheck : PAGE.checkFailed;
  }
  return who.refuse(refusal);
}

async function entry(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const action = choice(args.action, ["join", "leave", "claim"] as const, who), number = numberArg(args.giveaway, who);
  const guild = who.guild.id, now = Date.now();
  if (action === "join") {
    const joined = await joinGiveaway(ctx, core, guild, who.user, number, now, g => mayView(ctx, who, g));
    if (!joined.ok) who.refuse(joinWords(joined, await core.settings(guild), now));
    // The post's count, batched as the button's (at most one edit every REFRESH_MS in a rush).
    await showCount(ctx, core, joined.g, joined.s, now);
    return { done: joined.tickets > 1 ? PAGE.joinedExtra(joined.tickets) : PAGE.joined };
  }
  if (action === "leave") {
    const left = await leaveGiveaway(ctx, guild, who.user.id, number, now);
    // After the end time Leave changes nothing, and a card can still show it (the page doesn't refresh). Someone who
    // is in it hears that it ended; anyone else hears they aren't in it, as for a running one, so a giveaway in a
    // channel they can't see says nothing more. A cancel drops its entries, so they aren't in it any more.
    if (!left.ok) {
      const [entered] = await ctx.sql.query<{ tickets: number }>("select tickets from giveaways_entries where guild_id = ? and number = ? and user_id = ?", guild, number, who.user.id);
      who.refuse(entered ? PAGE.leaveClosed : PAGE.notIn);
    }
    if (!left.tickets) who.refuse(PAGE.notIn);
    if (left.counted) await showCount(ctx, core, left.counted, await core.settings(guild), now);
    return { done: PAGE.left(prizeOf(left.g)) };
  }
  const claimed = await claimPrize(ctx, core, guild, who.user, number);
  if (!claimed.ok) who.refuse(PAGE.claim[claimed.why]);
  const prize = prizeOf(claimed.g), host = nameOf(claimed.g.host_name), ticket = claimed.ticket;
  return { done: ticket && "opened" in ticket ? PAGE.claimedTicket(prize) : ticket ? PAGE.claimedNoTicket(prize, host) : PAGE.claimed(prize, host) };
}

// ── Manage: Manage Server ──

/** `waiting`: an ended giveaway with a winner who hasn't claimed yet and still can. */
function statusTag(g: Pick<Giveaway, "status" | "step" | "ends_at">, now: number, waiting = false): Row {
  if (g.status === "cancelled") return { tag: PAGE.status.cancelled, tone: "muted" };
  if (g.step !== "" || (g.status === "running" && now >= g.ends_at)) return { tag: PAGE.status.drawing, tone: "warning" };
  if (g.status === "running") return { tag: PAGE.status.running, tone: "success" };
  return waiting ? { tag: PAGE.status.waiting, tone: "warning" } : { tag: PAGE.status.ended, tone: "default" };
}

/** Whether a winner is waiting to claim, as staff can still reroll them (a claim window open, the draw settled). */
const waitingClaim = (w: Pick<Winner, "status" | "claim_by">, g: Pick<Giveaway, "status" | "step">, now: number) =>
  g.status === "ended" && g.step === "" && w.status === "won" && w.claim_by !== null && w.claim_by >= now;

async function summary(who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const guild = who.guild.id, now = Date.now(), s = await core.settings(guild);
  const [row] = await ctx.sql.query<{ running: number; entries: number; ended_week: number }>(
    `select coalesce(sum(status = 'running'), 0) as running, coalesce(sum(case when status = 'running' then entries end), 0) as entries,
       coalesce(sum(status = 'ended' and ended_at >= ?), 0) as ended_week from giveaways_giveaways where guild_id = ?`, now - 7 * DAY, guild);
  const [waiting] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from giveaways_winners w join giveaways_giveaways g on g.guild_id = w.guild_id and g.number = w.number where w.guild_id = ? and g.status = 'ended' and g.step = '' and w.status = 'won' and w.claim_by >= ?", guild, now);
  return {
    running: row?.running ?? 0, entries: row?.entries ?? 0, ended_week: row?.ended_week ?? 0, waiting: waiting?.n ?? 0, who_line: PAGE.whoLine,
    ...(GIVEAWAYS_DM && ROLE_PINGS ? {} : { owner_line: PAGE.ownerLine(GIVEAWAYS_DM, ROLE_PINGS) }),
    settings: settingsOf(s),
  };
}

/** The settings as the Settings form starts on them (a channel left out when there is none). */
function settingsOf(s: GiveawaySettings) {
  return {
    ...(s.channel ? { channel: s.channel } : {}), ...(s.logChannel ? { log_channel: s.logChannel } : {}), ...(ROLE_PINGS && s.pingRole ? { ping_role: s.pingRole } : {}),
    account_age: s.accountAge, member_age: s.memberAge, blocked_roles: s.blockedRoles, bonus_roles: s.bonusRoles, bonus_entries: s.bonusEntries,
    claim_time: s.claimTime, message: s.message,
  };
}

async function list(args: Args, who: PageCaller, ctx: Ctx) {
  const show = choice(args.show, ["all", "running", "ended", "cancelled"] as const, who, "all"), q = search(args, who), { limit, offset } = pageOf(args, 50), now = Date.now();
  const digits = /^#?\d{1,9}$/.test(q) ? Number(q.replace("#", "")) : -1;
  const values = [who.guild.id, show, show, q, digits, like(q)];
  // Giveaways with a winner waiting to claim come first, the soonest deadline first (staff may reroll them), then the
  // running ones by end time, then the rest, newest first.
  const found = await ctx.sql.query<Giveaway & { claim_next: number | null }>(
    `select * from (select g.*, case when g.status = 'ended' and g.step = '' then (select min(w.claim_by) from giveaways_winners w
       where w.guild_id = g.guild_id and w.number = g.number and w.status = 'won' and w.claim_by >= ?) end as claim_next
     from giveaways_giveaways g where g.guild_id = ? and (? = 'all' or g.status = ?) and (? = '' or g.number = ? or g.prize like ? escape '\\' collate nocase))
     order by claim_next is null, claim_next, status = 'running' desc, case when status = 'running' then ends_at end, number desc limit ? offset ?`, now, ...values, limit, offset);
  const [count] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from giveaways_giveaways where guild_id = ? and (? = 'all' or status = ?) and (? = '' or number = ? or prize like ? escape '\\' collate nocase)", ...values);
  return {
    rows: found.map(g => ({ id: String(g.number), number: g.number, title: PAGE.title(g.number, prizeOf(g)), prize: prizeOf(g), channel_id: g.channel_id, message_id: g.message_id,
      ...statusTag(g, now, g.claim_next !== null), at: g.status === "running" ? g.ends_at : g.ended_at ?? g.ends_at, entries: g.entries })),
    total: count?.n ?? 0,
  };
}

async function one(args: Args, who: PageCaller, ctx: Ctx) {
  const g = await getGiveaway(ctx, who.guild.id, numberArg(args.giveaway, who));
  if (!g) return who.refuse(PAGE.noSuch);
  const now = Date.now(), winners = await winnersOf(ctx, g), won = current(winners);
  const purged = now > g.ends_at + ENTRIES_KEPT_MS, settledEnd = g.status === "ended" && g.step === "";
  const pool = settledEnd && !purged && g.entries > 0 ? await poolTickets(ctx, g) : 0;
  const empty = settledEnd ? Math.max(0, g.winners - won.length) : 0;
  // Reroll a winner offers only the winners without a Reroll on their own row in Who was drawn (drawn(): a winner
  // waiting to claim, with the same entries kept and someone never drawn): one who claimed, or any winner when there's
  // no time to claim. So each winner has one Reroll.
  const free = won.filter(w => !waitingClaim(w, g, now));
  const row: Row = {
    number: g.number, prize: prizeOf(g), ...statusTag(g, now, winners.some(w => waitingClaim(w, g, now))), channel_id: g.channel_id, message_id: g.message_id, host: nameOf(g.host_name),
    starts_at: g.starts_at, entered_line: PAGE.enteredAll(g.entries, g.tickets), winners: g.winners,
    // "Ends" while it runs; past its end (being drawn) the draw line says what is happening, and an end has ended_at.
    ...(g.status === "running" && now < g.ends_at ? { ends_at: g.ends_at } : {}),
    can_end_now: g.status === "running" && g.step === "" && now < g.ends_at,
    can_finish: g.step !== "" || (g.status === "running" && now >= g.ends_at),
    can_reroll: settledEnd && !purged && free.length > 0 && pool > 0,
    can_draw_empty: settledEnd && !purged && empty > 0 && pool > 0,
    can_cancel: g.status === "running",
    has_entries: g.entries > 0 && !purged && g.status !== "cancelled", has_drawn: winners.length > 0,
  };
  if (g.about) row.about = fitText(cleanText(g.about), MAX_ABOUT);
  if (g.role_id) row.role_id = g.role_id;
  if (g.level > 0) row.level = g.level;
  if (g.ended_at) row.ended_at = g.ended_at;
  if (g.status === "cancelled") row.ended_line = g.ended_by ? PAGE.cancelledBy(nameOf(g.ended_by)) : PAGE.cancelledOnly;
  else if (g.ended_by) row.ended_line = PAGE.endedEarly(nameOf(g.ended_by));
  if (g.status === "ended") {
    const names = won.map(w => nameOf(w.name));
    row.won_line = names.length ? PAGE.wonBy(names) : (await stoppedAtCap(ctx, g, winners)) ? PAGE.drawStopped : g.entries ? PAGE.nobodyCould : PAGE.nobodyEntered;
  }
  if (g.redraws) row.redraws_line = PAGE.redraws(g.redraws);
  // The DM is an extra beside the channel's announcement, sent later from the queue: nothing here knows which went.
  if (GIVEAWAYS_DM && g.status === "ended" && won.length) row.dm_line = PAGE.dmLine;
  if (row.can_finish) row.draw_line = g.tries >= MAX_TRIES ? PAGE.drawStuck : g.busy_since ? PAGE.drawWaiting : PAGE.drawRunning;
  if (purged && g.status === "ended") row.cleared_line = PAGE.cleared(lengthWords(ENTRIES_KEPT_MS));
  if (row.can_end_now) row.end_title = PAGE.endTitle(g.number);
  if (row.can_finish) row.finish_title = PAGE.finishTitle(g.number);
  if (row.can_draw_empty) Object.assign(row, { empty_title: PAGE.emptyTitle(g.number), empty_line: PAGE.emptyLine(empty) });
  const choices = row.can_reroll ? free.map(w => ({ label: nameOf(w.name), value: w.user_id })) : [];
  if (row.can_reroll) Object.assign(row, { reroll_title: PAGE.rerollTitle(g.number), ...(choices.length === 1 ? { reroll_default: choices[0]!.value } : {}) });
  return { ...row, reroll_choices: choices };
}

/**
 * Who was drawn, in the order of the draw, paged: what happened to each, and a warning for new accounts. A winner who
 * hasn't claimed yet says until when, with Reroll while someone new can be drawn (its confirm says how long they
 * still have, as staff who reroll a winner mid-window take a prize they could still claim). A round that stopped at its skip
 * cap drew 2,000 people or more, so the list pages (each row needs the whole draw for its names).
 */
async function drawn(args: Args, who: PageCaller, ctx: Ctx) {
  const g = await getGiveaway(ctx, who.guild.id, numberArg(args.giveaway, who)), { limit, offset } = pageOf(args, 50);
  if (!g) return { rows: [], total: 0 };
  const now = Date.now(), winners = await winnersOf(ctx, g), names = new Map(winners.map(w => [w.user_id, nameOf(w.name)]));
  const shown = winners.slice(offset, offset + limit);
  // Reroll on a row, as Reroll a winner offers it: entries kept, and someone never drawn left to draw.
  const pool = shown.some(w => waitingClaim(w, g, now)) && now <= g.ends_at + ENTRIES_KEPT_MS ? await poolTickets(ctx, g) : 0;
  const rows = shown.map(w => {
    const by = winners.find(o => o.replaces === w.user_id);
    const reason = w.status === "skipped" ? PAGE.skipReason[w.reason] ?? PAGE.skipReason.other!
      : (w.status === "replaced" || w.status === "expired") && by ? PAGE.replacedBy(names.get(by.user_id)!) : w.reason === "unchecked" ? PAGE.unchecked : "";
    const account = w.drawn_at - accountMadeAt(w.user_id), joined = w.joined_at === null ? Infinity : w.drawn_at - w.joined_at;
    const warn = (w.status === "won" || w.status === "claimed") && (account < NEW_ACCOUNT_WARN_MS || joined < NEW_MEMBER_WARN_MS)
      ? PAGE.newWinner(account < NEW_ACCOUNT_WARN_MS ? lengthWords(Math.max(0, account)) : null, joined < NEW_MEMBER_WARN_MS ? lengthWords(Math.max(0, joined)) : null) : "";
    const waiting = waitingClaim(w, g, now), reroll = waiting && pool > 0;
    return { id: w.user_id, user_id: w.user_id, number: g.number, name: names.get(w.user_id)!, tag: waiting ? PAGE.drawn.waiting! : PAGE.drawn[w.status] ?? w.status,
      tone: waiting ? "warning" : w.status === "won" || w.status === "claimed" ? "success" : "muted", drawn_at: w.drawn_at,
      ...(waiting ? { claim_by: w.claim_by! } : {}), can_reroll: reroll,
      ...(reroll ? { reroll_title: PAGE.rerollOne(names.get(w.user_id)!), reroll_line: PAGE.rerollWait(names.get(w.user_id)!, leftWords(w.claim_by! - now)) } : {}),
      ...(reason ? { reason_line: reason } : {}), ...(warn ? { warn_line: warn } : {}) };
  });
  return { rows, total: winners.length };
}

/** Who entered, first in first, paged, by name or user ID. Gone 30 days after the end. */
async function entries(args: Args, who: PageCaller, ctx: Ctx) {
  const number = numberArg(args.giveaway, who), q = search(args, who), { limit, offset } = pageOf(args, 50);
  const values = [who.guild.id, number, q, q, like(q)];
  const found = await ctx.sql.query<{ user_id: string; name: string; tickets: number; entered_at: number }>(
    `select user_id, name, tickets, entered_at from giveaways_entries where guild_id = ? and number = ? and (? = '' or user_id = ? or name like ? escape '\\' collate nocase)
     order by entered_at, user_id limit ? offset ?`, ...values, limit, offset);
  const [count] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from giveaways_entries where guild_id = ? and number = ? and (? = '' or user_id = ? or name like ? escape '\\' collate nocase)", ...values);
  return { rows: found.map(e => ({ id: e.user_id, user_id: e.user_id, name: nameOf(e.name), tickets: e.tickets, entered_at: e.entered_at })), total: count?.n ?? 0 };
}

async function admin(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const view = choice(args.view, ["summary", "list", "one", "drawn", "entries"] as const, who, "summary");
  if (view === "list") return list(args, who, ctx);
  if (view === "one") return one(args, who, ctx);
  if (view === "drawn") return drawn(args, who, ctx);
  if (view === "entries") return entries(args, who, ctx);
  return summary(who, ctx, core);
}

/**
 * What Start's form would post, as Discord draws it: the post of a giveaway not saved yet. An unfinished form shows its
 * nearest. With `kind: "win"`, Settings' form: the winners' announcement.
 */
async function preview(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  if (args.kind === "win") return winPreview(args, who, ctx, core);
  const guild = who.guild.id, now = Date.now(), s = await core.settings(guild);
  const text = (value: unknown, most: number) => (typeof value === "string" ? value.trim().slice(0, most) : "");
  const runs = typeof args.giveaways_runs_for === "number" && args.giveaways_runs_for >= MIN_DURATION && args.giveaways_runs_for <= MAX_DURATION ? args.giveaways_runs_for : DAY;
  const winners = typeof args.winners === "number" && Number.isInteger(args.winners) ? Math.min(MAX_WINNERS, Math.max(1, args.winners)) : 1;
  const role = typeof args.giveaways_only_role === "string" && /^\d{15,21}$/.test(args.giveaways_only_role) && args.giveaways_only_role !== guild ? args.giveaways_only_role : null;
  const [next] = await ctx.sql.query<{ n: number }>("select coalesce(max(number), 0) + 1 as n from giveaways_giveaways where guild_id = ?", guild);
  const g: Giveaway = {
    guild_id: guild, number: next?.n ?? 1, channel_id: "", message_id: "", host_id: who.user.id, host_name: who.user.name,
    prize: text(args.prize, MAX_PRIZE) || PAGE.previewPrize, about: text(args.about, MAX_ABOUT), winners, role_id: role,
    level: LEVEL_RULE && typeof args.level === "number" && Number.isInteger(args.level) && args.level > 0 ? args.level : 0, ping_role: null,
    status: "running", starts_at: now, ends_at: now + runs, ended_at: null, ended_by: "", late_ms: 0, entries: 0, tickets: 0,
    shown_entries: 0, shown_at: now, seed: "", round: 0, step: "", tries: 0, redraws: 0, round_by: "", busy_since: 0,
  };
  return { layout: runningPost(g, s).layout };
}

/**
 * The announcement Settings' Winner message and Time to claim a prize would post, as Discord draws it: for the newest
 * giveaway that ended (else the newest not cancelled, else "Your prize"), won by the person using the page. A field the form doesn't hold
 * yet keeps the saved setting; an empty Winner message is the default, as saving it would be.
 */
async function winPreview(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const guild = who.guild.id, now = Date.now(), s = await core.settings(guild);
  const [newest] = await ctx.sql.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and status <> 'cancelled' order by status = 'ended' desc, number desc limit 1", guild);
  const message = typeof args.message === "string" ? meant("message", args.message.slice(0, 1_000)) as string : s.message;
  const claim = args.giveaways_claim_time;
  const claimTime = typeof claim === "number" && Number.isInteger(claim) && claim >= 0 && claim <= SETTINGS.claimTime.max ? claim : s.claimTime;
  const g: Giveaway = {
    guild_id: guild, number: newest?.number ?? 1, channel_id: newest?.channel_id ?? "", message_id: newest?.message_id ?? "", host_id: newest?.host_id ?? who.user.id,
    host_name: newest?.host_name ?? who.user.name, prize: newest ? newest.prize : PAGE.previewPrize, about: "", winners: 1, role_id: null, level: 0, ping_role: null,
    status: "ended", starts_at: now, ends_at: now, ended_at: now, ended_by: "", late_ms: 0, entries: newest?.entries || 1, tickets: newest?.tickets || 1,
    shown_entries: 0, shown_at: now, seed: "", round: 1, step: "", tries: 0, redraws: 0, round_by: "", busy_since: 0,
  };
  const winner = { user_id: who.user.id, name: who.user.name } as Winner;
  return { layout: announcement(g, { ...s, message, claimTime }, [winner], null, core.module("tickets") !== null, { have: 1, stopped: false }).layout };
}

// ── Running giveaways from the page: Manage Server, asked of Discord on every press ──

const START_WORDS: Record<string, string> = { everyone: PAGE.everyone };

async function start(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const guild = who.guild.id;
  if (args.winners !== undefined && (typeof args.winners !== "number" || !Number.isInteger(args.winners))) who.refuse(TEXT.winnersRange(MAX_WINNERS));
  const options: StartOptions = {
    prize: textArg(args.prize, who).trim(), about: textArg(args.about, who).trim(), winners: (args.winners as number | undefined) ?? 1,
    role: args.giveaways_only_role === undefined ? null : idArg(args.giveaways_only_role, who),
    level: LEVEL_RULE && args.level !== undefined ? args.level as number : null,
  };
  const problem = startProblem(core, guild, options);
  if (problem) who.refuse(START_WORDS[problem.why] ?? problem.text);
  const runs = args.giveaways_runs_for;
  if (typeof runs !== "number" || !Number.isInteger(runs) || runs < MIN_DURATION || runs > MAX_DURATION) return who.refuse(PAGE.runsFor(lengthWords(MIN_DURATION), lengthWords(MAX_DURATION)));
  const picked = args.giveaways_post_channel === undefined ? null : idArg(args.giveaways_post_channel, who);
  // Where it goes: the pick, else the Giveaway channel. The presser must see and post there, as Discord's channel
  // option lists only channels they see (one read: their permissions in that channel).
  const started = await startGiveaway(ctx, core, guild, who.user, options, Date.now() + runs, async s => {
    const channel = picked ?? s.channel;
    if (!channel) return who.refuse(PAGE.pickChannel);
    if (!who.preview) {
      const held = await ctx.discord.memberPermissions(guild, who.user.id, channel).catch(() => null);
      if (!held?.includes("view") || !held.includes("send")) who.refuse(PAGE.cantPost);
    }
    return channel;
  });
  if (!started.ok) return who.refuse(started.why === "full" ? TEXT.tooMany(MAX_RUNNING) : PAGE.postProblem[started.problem] ?? PAGE.postProblem.other!);
  return { done: PAGE.started(started.g.number, lengthWords(runs)) };
}

async function run(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const action = choice(args.action, ["start", "end", "reroll", "cancel"] as const, who);
  if (action === "start") return start(args, who, ctx, core);
  const number = numberArg(args.giveaway, who), by = who.user.name;
  if (action === "cancel") {
    const cancelled = await cancelNow(ctx, core, who.guild.id, number, by);
    if (cancelled === "gone") who.refuse(PAGE.noSuch);
    if (cancelled === "cancelledAlready") who.refuse(PAGE.wasCancelled(number));
    if (cancelled === "ended") who.refuse(PAGE.cancelEnded(number));
    return { done: PAGE.isCancelled(number) };
  }
  // Read again at the press: a stale tab, or two staff at once.
  const g = await getGiveaway(ctx, who.guild.id, number);
  if (!g) return who.refuse(PAGE.noSuch);
  if (g.status === "cancelled") who.refuse(PAGE.wasCancelled(number));
  if (action === "end") {
    const ending = await endGiveaway(ctx, core, g, by);
    // Only "endedAlready" comes before the round runs. After it, a refusal would undo what the round saved (a cancel
    // for a deleted post, whose staff log line is already sent), so every other outcome is done words.
    if (ending.kind === "endedAlready") who.refuse(PAGE.endedAlready(number));
    if (ending.kind === "cancelled") return { done: PAGE.postDeleted };
    if (ending.kind === "ending") return { done: PAGE.ending(number) };
    const names = ending.won.map(w => nameOf(w.name));
    if (ending.stopped) return { done: PAGE.endedStopped(number, names) };
    return { done: names.length ? PAGE.endedWon(number, names) : ending.after.entries ? PAGE.endedNobodyCould(number) : PAGE.endedNobody(number) };
  }
  const member = args.member === undefined ? null : idArg(args.member, who);
  // Draw for the empty places says so (`empty`), and never replaces a winner: from a window that wasn't read again,
  // after someone already drew for them, it is refused. Reroll a winner always names the winner it replaces. Reroll on
  // a waiting winner's row says so too (`waiting`): a winner who claimed since, or whose time ran out, stays.
  if (args.empty === true && (member || args.waiting === true)) who.refuse(PAGE.reload);
  if (args.empty !== true && !member) who.refuse(PAGE.pickWinner);
  const done = args.empty === true ? await drawEmptyPlaces(ctx, core, g, by) : await rerollGiveaway(ctx, core, g, by, member, args.waiting === true);
  switch (done.kind) {
    case "drawing": return who.refuse(PAGE.stillBeing(number));
    case "notEnded": return who.refuse(PAGE.notEnded(number));
    case "cleared": return who.refuse(PAGE.cleared(lengthWords(ENTRIES_KEPT_MS)));
    case "didntWin": return who.refuse(PAGE.notAWinner);
    case "pickOne": return who.refuse(PAGE.pickWinner);
    case "claimedSince": return who.refuse(PAGE.claimedSince(nameOf(done.old.name)));
    case "timeUp": return who.refuse(PAGE.timeUpSince(nameOf(done.old.name)));
    case "nobodyNew": return who.refuse(PAGE.nobodyNew);
    case "noWinnerToReplace": return who.refuse(PAGE.noWinnerToReplace(number));
    case "noEmpty": return who.refuse(PAGE.noEmpty);
    case "drawingNew": return { done: PAGE.drawingNew(number) };
    case "drew": return { done: PAGE.drew(nameOf(done.fresh.name), nameOf(done.old.name)) };
    case "noNewWinner": return { done: done.stopped ? PAGE.noNewWinnerStopped(nameOf(done.old.name)) : PAGE.noNewWinner(nameOf(done.old.name)) };
    case "nobodyElse": return { done: done.stopped ? PAGE.nobodyElseStopped : PAGE.nobodyElse };
    case "drewFree": return { done: PAGE.drewFree(done.fresh.map(w => nameOf(w.name)), done.stopped) };
  }
}

// ── Settings: what /settings does, for the module's own keys ──

/**
 * The Settings form's fields, the settings they change, and each one's name in `was` (summary's `settings`, which the
 * form starts on). A picker, duration or multiple field carries the module's id, as two modules' fields in one bot
 * can't share a name with different types. A channel picker left empty sends nothing, which clears it (the form always
 * holds both); an empty Winner message is the default, as in /settings. Every channel and role here comes from a
 * picker Field (Ping a role's too, added with ROLE_PINGS), whose channelTypes are its setting's own kinds or fewer, and
 * is checked again by the method (core.checkSettingIn).
 */
const SETTING_FIELDS: ReadonlyArray<readonly [field: string, key: Key, was: string]> = [
  ["giveaways_channel", "channel", "channel"], ["giveaways_log_channel", "logChannel", "log_channel"], ["giveaways_ping_role", "pingRole", "ping_role"],
  ["giveaways_account_age", "accountAge", "account_age"], ["giveaways_member_age", "memberAge", "member_age"],
  ["giveaways_blocked_roles", "blockedRoles", "blocked_roles"], ["giveaways_bonus_roles", "bonusRoles", "bonus_roles"],
  ["bonus_entries", "bonusEntries", "bonus_entries"], ["giveaways_claim_time", "claimTime", "claim_time"], ["message", "message", "message"],
];

/** A field's value as the form means it: an empty picker is none, an empty Winner message the default. Undefined: a field it doesn't send. */
function meant(key: Key, value: unknown): unknown {
  const kind = SETTINGS[key].kind;
  if (value === undefined || value === null) return kind === "channel" || kind === "role" ? null : key === "message" ? SETTINGS.message.default : undefined;
  return key === "message" && typeof value === "string" && !value.trim() ? SETTINGS.message.default : value;
}

/**
 * Save what the person changed in the form: a field that differs from what the form loaded (`was`). A field left as it
 * loaded is never saved, even when /settings or another tab changed that setting since the page opened (the page
 * doesn't refresh). Only the changed fields are checked, as /settings checks the one it changes.
 */
async function saveSettings(args: Args, who: PageCaller, ctx: Ctx, core: GiveawaysCore) {
  const guild = who.guild.id, hidden: readonly Key[] = ROLE_PINGS ? [] : ["pingRole"];
  const was = args.was as Args | undefined;
  if (!was || typeof was !== "object" || Array.isArray(was)) return who.refuse(PAGE.reload);
  const loads = SETTING_FIELDS.filter(([, key]) => !hidden.includes(key)).map(([, , name]) => name);
  if (Object.keys(was).some(name => !loads.includes(name))) return who.refuse(PAGE.reload);
  const now = await core.settings(guild) as Record<Key, unknown>;
  const changes: Array<[Key, unknown]> = [];
  for (const [field, key, name] of SETTING_FIELDS) {
    if (hidden.includes(key)) {
      if (args[field] !== undefined) who.refuse(PAGE.reload);
      continue;
    }
    const value = meant(key, args[field]);
    if (value === undefined || JSON.stringify(value) === JSON.stringify(meant(key, was[name]))) continue;
    let checked = core.checkSetting(key, value);
    if (!checked.ok) return who.refuse(checked.words);
    // Already so (another tab or /settings made the same change): nothing to save.
    if (JSON.stringify(checked.value) === JSON.stringify(now[key])) continue;
    // A channel or role that changes must be this server's, of the setting's kinds, as /settings' pickers offer (one
    // read of its channels or roles each; a setting left as it is costs none). The page's picker Fields check it too,
    // but only where this bot's page offers the method, and a bot can have the method without the page.
    const kind = SETTINGS[key].kind;
    if (kind === "channel" || kind === "role" || kind === "roles") {
      try {
        checked = await core.checkSettingIn(guild, key, value);
      } catch (error) {
        if (isBusy(error)) return who.refuse(PAGE.postProblem.busy!);
        throw error;
      }
      if (!checked.ok) return who.refuse(checked.words);
    }
    changes.push([key, checked.value]);
  }
  for (const [key, value] of changes) await core.setSetting(guild, key, value as never);
  return { done: changes.length ? PAGE.saved(changes.map(([key]) => SETTINGS[key].label)) : PAGE.nothingChanged };
}

// ── The schemas: closed, every field the page reads ──

const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const array = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const giveaway: JsonSchema = { type: "integer", minimum: 1 }, id: JsonSchema = { type: "string", maxLength: 21 };
/** The most pages a list has: 50,000 entries at 10 a page, as the page shows them (a bound, so an offset stays small). */
const paging = { page: { type: "integer", minimum: 1, maximum: 5_000 } as JsonSchema, limit: { type: "integer", minimum: 1 } as JsonSchema, q: { type: "string", maxLength: 200 } as JsonSchema };
const roleRow = object({ id: string });

const boardRow = object({
  ...fields(integer, "id number winners entries level"), ...fields(number, "ends_at ended_at drawn_at claim_by"),
  ...fields(string, "prize about host channel_id message_id role_id entered_line chance_line cant_line closed_line tag tone state_line claim_label won_line your_line claimed_line redraw_line skipped_line late_line ended_line"),
  ...fields(string, "entered_fact winner_names nobody_line you_won_line you_in_line out_line"),
  ...fields(boolean, "in can_join can_leave can_claim"),
}, ["id", "number", "prize"]);
const boardOutput = object({
  ...fields(integer, "running_count mine to_claim wins claim_giveaway total"), ...fields(string, "claim_line claim_label account_line member_line blocked_line bonus_line claim_rule_line"),
  running: array(boardRow), rows: array(boardRow), blocked_roles: array(roleRow), bonus_roles: array(roleRow),
}, []);
const boardEmpty = { running_count: 0, mine: 0, to_claim: 0, wins: 0, running: [], rows: [], total: 0, blocked_roles: [], bonus_roles: [] };

/** The settings as `summary` gives them, which the Settings form starts on and sends back as `was`. */
const settingsFields: Record<string, JsonSchema> = {
  ...fields(string, "channel log_channel ping_role message"), ...fields(integer, "account_age member_age bonus_entries claim_time"),
  blocked_roles: array(string), bonus_roles: array(string),
};
const settingsShape = object(settingsFields, ["account_age", "member_age", "bonus_entries", "claim_time", "message", "blocked_roles", "bonus_roles"]);
const adminRow = object({
  ...fields(string, "id user_id title prize channel_id message_id tag tone name reason_line warn_line reroll_title reroll_line"), ...fields(integer, "number entries tickets"),
  ...fields(number, "at drawn_at entered_at claim_by"), can_reroll: boolean,
}, ["id"]);
const adminOutput = object({
  ...fields(integer, "running entries ended_week waiting total number winners level"), ...fields(number, "starts_at ends_at ended_at"),
  ...fields(string, "who_line owner_line prize about tag tone channel_id message_id host entered_line role_id ended_line won_line redraws_line draw_line cleared_line end_title finish_title reroll_title reroll_default empty_title empty_line dm_line"),
  ...fields(boolean, "can_end_now can_finish can_reroll can_draw_empty can_cancel has_entries has_drawn"),
  settings: settingsShape, rows: array(adminRow), reroll_choices: array(object({ label: string, value: string })),
}, []);
const defaults = { account_age: SETTINGS.accountAge.default, member_age: SETTINGS.memberAge.default, bonus_entries: SETTINGS.bonusEntries.default, claim_time: SETTINGS.claimTime.default, message: SETTINGS.message.default, blocked_roles: [], bonus_roles: [] };
const adminEmpty = { running: 0, entries: 0, ended_week: 0, waiting: 0, rows: [], total: 0, reroll_choices: [], settings: defaults };

/** Start's fields. */
const startFields = {
  prize: { type: "string", maxLength: 1_000 } as JsonSchema, about: { type: "string", maxLength: 4_000 } as JsonSchema, winners: integer,
  giveaways_runs_for: integer, giveaways_post_channel: id, giveaways_only_role: id, level: integer,
};
/** Settings' fields, and `was`: what the form loaded. */
const settingsInput: Record<string, JsonSchema> = {
  ...fields(id, "giveaways_channel giveaways_log_channel giveaways_ping_role"), ...fields(integer, "giveaways_account_age giveaways_member_age giveaways_claim_time bonus_entries"),
  giveaways_blocked_roles: { type: "array", items: id, maxItems: 10 }, giveaways_bonus_roles: { type: "array", items: id, maxItems: 10 }, message: { type: "string", maxLength: 1_000 },
  was: object(settingsFields, []),
};
/**
 * The live previews read their form's fields as the form holds them (and the form's args), unfinished ones too:
 * Start's (`action`), whose numbers that aren't whole yet are taken, and preview shows its nearest (it refuses
 * nothing); and Settings' (`kind: "win"`, the Message's own arg, and `was`).
 */
const previewInput = object({
  action: oneOf("start"), kind: oneOf("win"), ...fields(string, "prize about giveaways_post_channel giveaways_only_role"), ...fields(number, "winners giveaways_runs_for level"),
  ...settingsInput,
}, []);
/** The post as card() lays it out (views.ts runningPost): one container of texts, a separator and the Join row. */
const button = object({ ...fields(string, "type customId label style emoji url"), disabled: boolean }, []);
const part = object({ ...fields(string, "type content"), divider: boolean, components: array(button) }, []);
const previewOutput = object({ layout: array(object({ ...fields(string, "type content"), accentColor: integer, components: array(part) }, [])) });
const done = object({ done: string });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    board: { needs: [], run: board, empty: boardEmpty, output: boardOutput, input: object({ ...paging, view: oneOf("home", "mine", "ended") }, []) },
    admin: { needs, run: admin, empty: adminEmpty, output: adminOutput,
      input: object({ ...paging, view: oneOf("summary", "list", "one", "drawn", "entries"), show: oneOf("all", "running", "ended", "cancelled"), giveaway }, []) },
    preview: { needs, run: preview, empty: { layout: [] }, output: previewOutput, input: previewInput },
  },
  methods: {
    entry: { needs: [], output: done, run: entry, input: object({ action: oneOf("join", "leave", "claim"), giveaway }) },
    run: { needs, output: done, run, input: object({ action: oneOf("start", "end", "reroll", "cancel"), giveaway, member: id, empty: boolean, waiting: boolean, ...startFields }, ["action"]) },
    settings: { needs, output: done, run: saveSettings, input: object(settingsInput, []) },
  },
};
