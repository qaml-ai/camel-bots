// Tickets' dashboard reads and actions. Managers read every type; actions check the ticket's staff again.
// Cards and pages share staff.ts, close.ts and setup.ts. Only PAGE supplies the page's words.
import type { Ctx, FetchedMessage, JsonSchema } from "camel-bots";
import { fitText, formatNumber, isBusy, joinList, localDate, roleMention, userMention, zonedParts, zonedTime, type ModuleUi, type PageCaller } from "../core/index.ts";
import { CLOSED_WINDOW, MAX_REOPENS, MEMBERS_MAY_ADD, PAGE, PANELS, ROLE_PINGS, TEXT, TICKET_TYPES, type Panel } from "./config.ts";
import { SETTINGS, teamKey, teamOf, type TicketSettings, type TicketsCore } from "./settings.ts";
import { getFaq, getTicket, listPanels, pingRows, type Ticket } from "./store.ts";
import { closesAt, firstAnswer, inWindow, panelVersion, span, typeName, typeOf, waitsOnStaff } from "./cards.ts";
import { changeMember, claimTicket, joinTicket, moveTicket, noteTicket, pingedNow, prioritizeTicket, rolePing, setMyPings, staffNow, takeTicket, ticketAccess, typesHandled, unclaimTicket, type Result, type TicketWho } from "./staff.ts";
import { askToCloseTicket, closeNow, reopenTicket } from "./close.ts";
import { hidden, postPanelNow, saveFaqText, settingsChanged } from "./setup.ts";
import { statsOf, type Stats } from "./queue.ts";

type Args = Record<string, unknown>;
type Row = Record<string, unknown>;
const DAY = 86_400_000;
/** Control, direction and zero-width characters (tabs and line breaks stay). */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
/** A Discord time (`<t:…>`) in words, in the server's time zone (UTC when it isn't known). */
function timeWords(seconds: string, zone: string): string {
  const at = Number(seconds) * 1000;
  if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return "";
  const p = zonedParts(at, zone), two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)} ${zone}`;
}
/**
 * The page's one cleaner for words a person, a module or Discord wrote (answers, notes, reasons, names, problems,
 * messages): no control, direction or zero-width characters, and Discord's markup as words, never as markup or a bare
 * id: a person "@someone" (or their name, from `names`), a role "@role", a channel "#channel", a time as a date, a
 * command "/name", an emoji ":name:". Only the two Settings markdown fields may contain live Discord mentions.
 */
function words(text: string, max = 1000, how: { names?: ReadonlyMap<string, string>; zone?: string } = {}): string {
  return fitText(text.replace(HIDDEN, "").replace(/<@!?(\d+)>/g, (_, id: string) => `@${how.names?.get(id) || PAGE.someone}`)
    .replace(/<@&\d+>/g, `@${PAGE.roleWord}`).replace(/<#\d+>/g, `#${PAGE.channelWord}`)
    .replace(/<t:(-?\d+)(?::[a-zA-Z])?>/g, (_, seconds: string) => timeWords(seconds, how.zone ?? "UTC"))
    .replace(/<\/([^:>]+):\d+>/g, "/$1").replace(/<a?:([^:>]+):\d+>/g, ":$1:")
    .replace(/\d{15,}/g, PAGE.someone), max);
}
const namesOf = (types: readonly string[]) => joinList(types.map(id => words(typeOf(id)?.name ?? id, 100)));
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;
const search = (q: string) => q.trim().slice(0, 100);
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${/^\d{1,21}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;

function pageOf(args: Args, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, most);
  return { limit, offset: (page - 1) * limit };
}
function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.refusal.reload);
  return value as T;
}
function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.refusal.reload);
  return value;
}
/** A Discord id the page sent (a member, a channel, a message). */
function idArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.refusal.reload);
  return value;
}
function numberArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) who.refuse(PAGE.refusal.reload);
  return value;
}
function midnight(zone: string, now: number): number {
  const [year, month, day] = localDate(now, zone).split("-").map(Number);
  return zonedTime({ year: year!, month: month!, day: day!, hour: 0, minute: 0 }, zone);
}

// Fixed SQL, shared by the tiles, filters, counts and ordering. No submitted value becomes SQL text.
const OPEN = "status = 'open'";
const CLOSING = `(${OPEN} and close_asked_at <> 0)`;
const AI = "(ai_state in ('waiting', 'answering') and asked_at = 0)";
const STAFF = `(${OPEN} and not ${CLOSING} and not ${AI} and last_side = 'member')`;
const UNCLAIMED = `(${OPEN} and claimed_by = '')`;
const MINE = `(${OPEN} and claimed_by = ?)`;
const MEMBER = `(${OPEN} and not ${CLOSING} and not ${AI} and not ${STAFF})`;
const PRIORITY_TONES = ["muted", "default", "warning", "danger"] as const;
type Standing = "staff" | "ai" | "member" | "closing" | "closed";
type StandingRow = Pick<Ticket, "status" | "close_asked_at" | "ai_state" | "asked_at" | "last_side" | "last_at" | "closed_at">;
function state(t: StandingRow): Standing {
  if (t.status === "closed") return "closed";
  if (t.close_asked_at) return "closing";
  if ((t.ai_state === "waiting" || t.ai_state === "answering") && !t.asked_at) return "ai";
  return waitsOnStaff(t) ? "staff" : "member";
}
const tone = (standing: Standing) => standing === "staff" ? "warning" : standing === "member" ? "default" : "muted";
const since = (t: StandingRow) => state(t) === "staff" ? Math.max(t.last_at, t.asked_at) : t.last_at;
function stands(t: StandingRow, s: TicketSettings, now: number, line = false, name = ""): string {
  const standing = state(t), wait = span(Math.max(0, now - since(t))), left = closesAt(t, s) - now;
  if (standing === "staff") return line ? PAGE.standsLine.staff(wait) : PAGE.stands.staff(wait);
  if (standing === "member") return line ? PAGE.standsLine.member(name, wait) : PAGE.stands.member(wait);
  if (standing === "ai") return line ? PAGE.standsLine.ai : PAGE.stands.ai;
  if (standing === "closed") return line ? PAGE.standsLine.closed(span(Math.max(0, now - t.closed_at))) : PAGE.stands.closed(span(Math.max(0, now - t.closed_at)));
  return line ? (left > 0 ? PAGE.standsLine.closing(span(left)) : PAGE.standsLine.closingNow)
    : (left > 0 ? PAGE.stands.closing(span(left)) : PAGE.stands.closingNow);
}
const shownType = (t: Pick<Ticket, "type" | "type_name">) => typeOf(t.type) ? words(typeName(t), 100) : PAGE.typeRemoved(words(t.type_name || t.type, 100));
const ratingCell = (stats: Stats) => stats.rating === undefined ? PAGE.noRating : PAGE.ratingCell(stats.rating.toFixed(1), stats.rated);
const channelGone = (t: Ticket, s: TicketSettings, now: number) => !!t.extra.gone || (t.status === "closed" && t.kind === "channel" && now >= t.closed_at + s.deleteAfter);

const capital = (text: string) => text ? text[0]!.toUpperCase() + text.slice(1) : text;
/** Settings' Ticket types row. Types and panels are code, so a new server's page shows them too. */
const typeRow = (type: (typeof TICKET_TYPES)[number], handledBy: string, team: string[]) =>
  ({ id: type.id, type: words(`${type.emoji} ${type.name}`, 120), form_line: PAGE.formLine(type.questions?.length ?? 0), handled_by: handledBy, team });
/**
 * Who's pinged for a type: the people a new ticket pings, and how many more on the list weren't checked; else the
 * server's owner, else nobody (the staff channel has it).
 */
const pingedRow = (type: (typeof TICKET_TYPES)[number], pinged: { ids: string[]; owner: boolean; more: number }) =>
  ({ id: type.id, type: words(`${type.emoji} ${type.name}`, 120), pinged: pinged.more ? PAGE.pingedMore(pinged.ids.map(userMention).join(" "), pinged.more)
    : pinged.ids.length ? pinged.ids.map(userMention).join(" ") : pinged.owner ? PAGE.ownerPinged : PAGE.nobodyPinged });
const panelRow = (panel: Panel) => ({ id: panel.id, title: words(panel.title, 200), offers_line: PAGE.offers(namesOf(panel.types)) });
/**
 * A problem's line: core's own words for the kinds of a post's refusal it words itself (the bot isn't added, may not
 * post, can't see, the channel is gone), else tickets' own by its purpose, never Discord's or the host's text.
 */
const problemLine = (problem: { purpose: string; kind: string; text: string }) =>
  /^(not_added|no_permission|no_access|gone)$/.test(problem.kind) ? words(problem.text, 300)
    : problem.kind === "invalid" ? PAGE.problemInvalid : Object.hasOwn(PAGE.problem, problem.purpose) ? PAGE.problem[problem.purpose]! : PAGE.problemOther;
/** Stats' "Open now, by type": every type of this bot, then any removed type that still has open tickets. */
function openByType(read: Array<{ type: string; type_name: string; open: number; waiting: number; unclaimed: number }>) {
  const known = TICKET_TYPES.map(type => read.find(t => t.type === type.id) ?? { type: type.id, type_name: type.name, open: 0, waiting: 0, unclaimed: 0 });
  return [...known, ...read.filter(t => !typeOf(t.type))].map(t => ({ id: t.type, type: shownType(t), open: t.open, waiting: t.waiting, unclaimed: t.unclaimed }));
}

async function overview(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<Row> {
  const part = choice(args.part, ["top", "stats", "setup", "pinged"], who, "top"), guild = who.guild.id, now = Date.now();
  if (part === "top") {
    const today = midnight(await core.timezone(guild), now);
    // Only the fixed fragments above are built into the statement; every value is a parameter.
    const statement = `select count(case when ${OPEN} then 1 end) as open, count(case when ${STAFF} then 1 end) as waiting,
        count(case when ${UNCLAIMED} then 1 end) as unclaimed, count(case when status = 'closed' and closed_at >= ? then 1 end) as closed_today,
        count(*) as total from tickets_tickets where guild_id = ?`;
    const [counts] = await ctx.sql.query<{ open: number; waiting: number; unclaimed: number; closed_today: number; total: number }>(statement, today, guild);
    // Waiting longest: the ticket waiting on staff the longest, as its queue row counts the wait.
    const oldest = `select number, max(last_at, asked_at) as since from tickets_tickets where guild_id = ? and ${STAFF} order by since, number limit 1`;
    const [longest] = await ctx.sql.query<{ number: number; since: number }>(oldest, guild);
    // A new server's next step: no ticket yet and no panel to open one from.
    const started = !!counts?.total || (await listPanels(ctx, guild)).length > 0;
    return { open: counts?.open ?? 0, waiting: counts?.waiting ?? 0, unclaimed: counts?.unclaimed ?? 0, closed_today: counts?.closed_today ?? 0,
      ...(longest ? { longest: capital(span(Math.max(0, now - longest.since))), longest_hint: PAGE.longestHint(longest.number) } : { longest: PAGE.nobodyWaiting }),
      ...(started ? {} : { start_line: PAGE.startLine }) };
  }
  if (part === "stats") {
    // Each period reads as /ticket queue's Stats does, so the page and the card agree.
    const week = await statsOf(ctx, core, guild, null, 7), month = await statsOf(ctx, core, guild, null, 30), all = await statsOf(ctx, core, guild, null, 0);
    const period = (id: string, label: string, count: Stats) => ({ id, label, opened: count.opened, closed: count.closed, rating: ratingCell(count),
      ...(count.first_half === undefined ? {} : { first_half: count.first_half, first_most: count.first_most! }),
      ...(count.close_half === undefined ? {} : { close_half: count.close_half }) });
    // The last 30 calendar days in the server's time zone, today included. Each midnight is its own, so a day when the
    // clocks change needn't have 24 hours.
    const zone = await core.timezone(guild), dayZero = Date.parse(`${localDate(now, zone)}T00:00:00Z`);
    const starts = Array.from({ length: 31 }, (_, i) => {
      const day = new Date(dayZero + (i - 29) * DAY).toISOString().slice(0, 10);
      const [year, month, date] = day.split("-").map(Number);
      return { day, at: zonedTime({ year: year!, month: month!, day: date!, hour: 0, minute: 0 }, zone) };
    });
    const days = starts.slice(0, 30).map(start => ({ id: start.day, day: start.day, opened: 0, closed: 0 }));
    const dayOf = (at: number) => days.findIndex((_, i) => at >= starts[i]!.at && at < starts[i + 1]!.at);
    for (const { at } of await ctx.sql.query<{ at: number }>("select opened_at as at from tickets_tickets where guild_id = ? and opened_at >= ?", guild, starts[0]!.at)) {
      const i = dayOf(at);
      if (i >= 0) days[i]!.opened++;
    }
    for (const { at } of await ctx.sql.query<{ at: number }>("select closed_at as at from tickets_tickets where guild_id = ? and status = 'closed' and closed_at >= ?", guild, starts[0]!.at)) {
      const i = dayOf(at);
      if (i >= 0) days[i]!.closed++;
    }
    // Only the fixed fragments above are built into the statement; every value is a parameter.
    const grouped = `select type, substr(max(type_name), 1, 100) as type_name, count(*) as open, count(case when ${STAFF} then 1 end) as waiting,
        count(case when ${UNCLAIMED} then 1 end) as unclaimed from tickets_tickets where guild_id = ? and status = 'open' group by type order by type`;
    const byType = await ctx.sql.query<{ type: string; type_name: string; open: number; waiting: number; unclaimed: number }>(grouped, guild);
    const s = await core.settings(guild);
    return { periods: [period("7d", PAGE.periods.week, week), period("30d", PAGE.periods.month, month), period("all", PAGE.periods.all, all)], days,
      by_type: openByType(byType),
      ...(all.opened ? {} : { stats_line: PAGE.statsStart }),
      staff: month.staff.map(person => ({ id: person.id, user_id: person.id, helped: person.helped, closed: person.closed,
        rating: person.ratings.length ? PAGE.ratingCell((person.ratings.reduce((sum, n) => sum + n, 0) / person.ratings.length).toFixed(1), person.ratings.length) : PAGE.noRating })),
      ...(s.ai === "answer" ? { ai_line: PAGE.aiSolved(formatNumber(month.solved), formatNumber(month.opened)) } : {}),
      ...(all.capped ? { cap_line: PAGE.capped } : {}) };
  }
  const s = await core.settings(guild);
  if (part === "pinged") {
    // Who's pinged (a fold, read only while it's open): whom a new ticket of each type pings now, as the ping finds them
    // (staff for the type right now). One member read for each person on a ping list, so never on every Settings refresh.
    const pingedByType = await pageBusy(who, pingedNow(ctx, core, guild, !!s.logChannel));
    return { pinged_types: TICKET_TYPES.map(type => pingedRow(type, pingedByType[type.id]!)) };
  }
  const helpdesk = core.module("helpdesk"), types = await pageBusy(who, typesHandled(ctx, core, guild, who.user.id));
  const pinged = (await pingRows(ctx, guild, who.user.id)).some(found => found.on === 1 && types.includes(found.type));
  const typeRows = TICKET_TYPES.map(type => {
    const team = teamOf(s, type.id);
    return typeRow(type, team.length ? team.map(roleMention).join(" ") : s.staffRoles.length ? PAGE.sameAsStaff : PAGE.noRoles, team);
  });
  const posted = await listPanels(ctx, guild);
  // The AI set to answer with nothing to answer from (ai.ts answers only with FAQ words or a FAQ channel).
  const faqEmpty = !helpdesk && s.ai === "answer" && !s.faqChannel && !(await getFaq(ctx, guild)).text.trim();
  // The module's problems, as /settings lists them at the top of its page, each in tickets' own words (problemLine).
  // A problem about a channel says "the channel" and carries its id, shown as a mention beside it.
  const problems = (await core.problems(guild)).map(problem =>
    ({ id: problem.purpose, text: problemLine(problem), at: problem.at, ...(problem.channel ? { channel: problem.channel } : {}) }));
  return { problems, staffRoles: s.staffRoles, where: s.where, maxOpen: s.maxOpen, ai: s.ai, remindStaff: s.remindStaff, quietClose: s.quietClose, deleteAfter: s.deleteAfter,
    ratings: s.ratings, transcripts: s.transcripts, role_pings: ROLE_PINGS, faq_here: !helpdesk, can_ping: types.length > 0, pinged,
    ...Object.fromEntries((["logChannel", "transcriptChannel", "category", "blockedRole", "pingRole", "faqChannel"] as const).filter(key => s[key] !== null).map(key => [key, s[key]])),
    ...(helpdesk ? { helpdesk_line: PAGE.helpdesk(await helpdesk.noteCount(guild)) } : { faq_text: words((await getFaq(ctx, guild)).text, 4000) }),
    ...(faqEmpty ? { faq_empty_line: PAGE.faqEmpty } : {}),
    ...(types.length ? { ping_line: PAGE.pingLine(namesOf(types)) } : { no_ping_line: PAGE.noPing }),
    ...(ROLE_PINGS && s.pingRole && !(await rolePing(ctx, guild, s)) ? { ping_role_line: PAGE.pingRoleOff } : {}), types: typeRows,
    panels: PANELS.map(panelRow),
    posted: posted.map(row => { const panel = PANELS.find(panel => panel.id === row.panel_id); return {
      id: row.message_id, message_id: row.message_id, channel_id: row.channel_id, panel_title: panel ? words(panel.title, 200) : PAGE.panelGone,
      posted_at: row.posted_at, stale: !!panel && row.version !== panelVersion(panel) }; }) };
}

// Lists never read answers, notes or extra; even a page of very large tickets stays small.
const LIST_BASE = "number, type, substr(type_name, 1, 100) as type_name, opener_id, substr(opener_name, 1, 100) as opener_name, opened_at";
const LIST_STATE = "status, close_asked_at, ai_state, asked_at, last_side, last_at, closed_at";
type ListTicket = Pick<Ticket, "number" | "type" | "type_name" | "opener_id" | "opener_name" | "opened_at" | "priority" | "claimed_by" | "closed_by" | "rating"> & StandingRow;
function listHead(t: ListTicket): Row {
  return { id: t.number, number: t.number, ref: `#${t.number}`, title: `${typeOf(t.type)?.emoji ?? "🎫"} ${words(typeName(t), 100)} #${t.number}`,
    type_name: shownType(t), name: words(t.opener_name, 100), avatar: avatarOf(t.opener_id), opener_id: t.opener_id, opened_at: t.opened_at, removed: !typeOf(t.type) };
}
async function tickets(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<Row> {
  const view = choice(args.view, ["open", "closed", "member"], who), guild = who.guild.id, now = Date.now();
  for (const key of ["page", "limit"] as const) if (args[key] !== undefined) numberArg(args[key], who);
  if (typeof args.page === "number" && args.page > 1000) who.refuse(PAGE.refusal.reload);
  const { limit, offset } = pageOf(args, 25), type = textArg(args.type, who), q = search(textArg(args.q, who));
  if (args.type !== undefined && type !== "all" && !typeOf(type)) who.refuse(PAGE.refusal.reload);
  const conditions = ["guild_id = ?"], params: Array<string | number> = [guild];
  if (type && type !== "all") { conditions.push("type = ?"); params.push(type); }
  if (q) {
    const terms = ["opener_name like ? escape '\\'"], values: Array<string | number> = [like(q)];
    const digits = q.replace(/^#/, "");
    if (/^\d+$/.test(digits) && Number.isSafeInteger(Number(digits))) { terms.push("number = ?"); values.push(Number(digits)); }
    if (/^\d{15,21}$/.test(digits)) { terms.push("opener_id = ?"); values.push(digits); }
    conditions.push(`(${terms.join(" or ")})`); params.push(...values);
  }
  let columns = LIST_BASE, order: string;
  if (view === "open") {
    conditions.push(OPEN);
    const show = choice(args.show, ["all", "staff", "unclaimed", "mine", "member", "closing"], who, "all");
    if (show !== "all") conditions.push({ staff: STAFF, unclaimed: UNCLAIMED, mine: MINE, member: MEMBER, closing: CLOSING }[show]);
    if (show === "mine") params.push(who.user.id);
    columns += `, ${LIST_STATE}, priority, claimed_by`;
    order = `case when ${STAFF} then 0 else 1 end, case when ${UNCLAIMED} then 0 else 1 end, priority desc, case when ${STAFF} then max(last_at, asked_at) else last_at end, number`;
  } else if (view === "closed") {
    conditions.push("status = 'closed'");
    const when = choice(args.when, ["all", "today", "7d", "30d"], who, "all"), rating = choice(args.rating, ["all", "rated", "low"], who, "all");
    if (when !== "all") { conditions.push("closed_at >= ?"); params.push(when === "today" ? midnight(await core.timezone(guild), now) : now - (when === "7d" ? 7 : 30) * DAY); }
    if (rating !== "all") conditions.push(rating === "rated" ? "rating > 0" : "rating in (1, 2)");
    columns += ", closed_at, closed_by, rating"; order = "closed_at desc, number desc";
  } else {
    conditions.push("opener_id = ?"); params.push(idArg(args.member, who));
    if (args.except !== undefined) { conditions.push("number <> ?"); params.push(numberArg(args.except, who)); }
    columns += `, ${LIST_STATE}`; order = "opened_at desc, number desc";
  }
  // Only fixed fragments (the conditions, columns and order above) are built into the statements; values are parameters.
  const where = conditions.join(" and ");
  const counting = `select count(*) as total from tickets_tickets where ${where}`, listing = `select ${columns} from tickets_tickets where ${where} order by ${order} limit ? offset ?`;
  const [count] = await ctx.sql.query<{ total: number }>(counting, ...params);
  const read = await ctx.sql.query<ListTicket>(listing, ...params, limit, offset);
  const s = view === "closed" ? null : await core.settings(guild);
  const rows = read.map(t => ({ ...listHead(t), ...(view === "open" ? {
    stands: stands(t, s!, now), stands_tone: tone(state(t)), priority: PAGE.priority[t.priority] ?? PAGE.priority[1], priority_tone: PRIORITY_TONES[t.priority] ?? "default",
    ...(t.claimed_by ? { claimer_id: t.claimed_by } : {}) } : view === "closed" ? {
    closed_at: t.closed_at, ...(t.closed_by ? { closed_by: t.closed_by } : {}), took: Math.max(0, t.closed_at - t.opened_at), ...(t.rating > 0 ? { stars: PAGE.stars(t.rating) } : {})
  } : { stands: stands(t, s!, now), opened_line: PAGE.opened(span(Math.max(0, now - t.opened_at))) }) }));
  return { rows, total: count?.total ?? 0, type_choices: typeChoices() };
}

const NOTES_SHOWN = 15;
const NO_ACTIONS = { can_join: false, can_claim: false, can_take: false, can_unclaim: false, can_note: false, can_priority: false, can_move: false, can_close: false, can_reopen: false, can_add: false };
/** A message preview: words(), with its people named, its times in the server's zone, and Discord's formatting taken out. */
function messageWords(text: string, names: Map<string, string>, zone: string): string {
  return fitText(words(text, 4000, { names, zone })
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]*>/g, "")
    .replace(/\\([\\`*_~|\[\]()>#])/g, "$1").replace(/[`*_~|]/g, "").replace(/^\s*(?:#{1,6}\s+|>\s*|[-+]\s+|\d+\.\s+)/gm, "")
    .replace(/\d{15,}/g, PAGE.someone).trim(), 400);
}
async function ticket(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<Row> {
  const number = numberArg(args.number, who), guild = who.guild.id;
  if (args.part !== undefined) choice(args.part, ["messages"], who);
  const t = await getTicket(ctx, guild, number);
  if (!t) who.refuse(PAGE.refusal.gone);
  const s = await core.settings(guild), now = Date.now(), gone = channelGone(t, s, now);
  if (args.part === "messages") {
    if (gone) return { ...NO_ACTIONS, messages: [], messages_line: PAGE.messagesGone };
    let messages: FetchedMessage[];
    try { messages = await ctx.discord.fetchMessages(t.channel_id, { limit: 50 }); }
    catch (error) {
      if (isBusy(error)) who.refuse(PAGE.refusal.busy);
      return { ...NO_ACTIONS, messages: [], messages_line: PAGE.messagesCant };
    }
    messages.sort((a, b) => a.at - b.at || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const names = new Map<string, string>([[t.opener_id, words(t.opener_name, 100)], ...t.notes.map(note => [note.by, words(note.name, 100)] as [string, string]), ...messages.map(message => [message.author.id, words(message.author.name, 100)] as [string, string])]);
    const zone = await core.timezone(guild);
    return { ...NO_ACTIONS, messages: messages.map(message => {
      const text = messageWords(message.content, names, zone);
      // The current SDK drops components. An empty bot message is our best available sign of a layout card;
      // keep the explicit components check for a host that supplies them. Stickers are not cards.
      const card = !!message.embeds?.length || !!(message as FetchedMessage & { components?: unknown[] }).components?.length
        || (message.author.bot && !message.content.trim() && !message.stickers?.length);
      return { id: message.id, name: words(message.author.name, 100), avatar: message.author.avatar || avatarOf(message.author.id), at: message.at,
        detail: message.author.bot ? PAGE.botWord : message.author.id === t.opener_id ? PAGE.role.opener : t.members.includes(message.author.id) ? PAGE.role.added : PAGE.staffWord,
        ...(text || card ? { text: text || PAGE.card } : {}), ...(message.attachments?.length ? { files_line: PAGE.attached(message.attachments.length) } : {}) };
    }), messages_line: PAGE.messages(messages.length) };
  }
  // The cards' rules (ruleOf): staff for its type for most; the opener also closes or reopens their own, and adds people
  // with MEMBERS_MAY_ADD. A flag only hides a button: act checks again.
  const staff = await pageBusy(who, staffNow(ctx, core, guild, who.user.id, t.type)), may = staff === "yes", opener = who.user.id === t.opener_id, open = t.status === "open";
  // One's own ticket (opened or added to) keeps its staff notes, and the AI's summary written from them, from them, as the
  // cards keep them from the member: "The member never sees notes." stays true.
  const own = opener || t.members.includes(who.user.id);
  const can = open && may, adds = open && (may || (opener && MEMBERS_MAY_ADD)), otherTypes = TICKET_TYPES.filter(type => type.id !== t.type);
  // People: a member's part ("Opened it", "Added"), then a staff member's in one sentence ("Staff. Has it, joined and wrote in it.").
  const people = new Map<string, { member: string[]; staff: string[] }>();
  const person = (id: string, role: string, staff = false) => {
    if (!id) return;
    const roles = people.get(id) ?? { member: [], staff: [] }, list = staff ? roles.staff : roles.member;
    if (!list.includes(role)) list.push(role);
    people.set(id, roles);
  };
  person(t.opener_id, PAGE.role.opener);
  for (const id of t.members) if (id !== t.opener_id) person(id, PAGE.role.added);
  person(t.claimed_by, open ? PAGE.staffRole.has : PAGE.staffRole.had, true);
  for (const id of t.joined) person(id, PAGE.staffRole.joined, true);
  for (const id of t.helpers) person(id, PAGE.staffRole.helper, true);
  const roleLine = (roles: { member: string[]; staff: string[] }) =>
    [...roles.member, ...(roles.staff.length ? [PAGE.staffLine(capital(joinList(roles.staff)))] : [])].join(". ");
  // Their other tickets: how many open and closed, and the list's order.
  const [others] = await ctx.sql.query<{ open: number; closed: number }>(
    "select count(case when status = 'open' then 1 end) as open, count(case when status = 'closed' then 1 end) as closed from tickets_tickets where guild_id = ? and opener_id = ? and number <> ?",
    guild, t.opener_id, number);
  const files = [t.extra.files?.length ? PAGE.files(t.extra.files.length) : "", t.extra.tooBig?.length ? PAGE.tooBig(t.extra.tooBig.length) : ""].filter(Boolean).join(" ");
  const first = t.first_reply_at ? PAGE.firstAfter(span(firstAnswer(t))) : "";
  // Join only beside someone else's claim: unclaimed, Claim lets them in too, so the window offers one way to take it.
  const result: Row = { can_join: can && !!t.claimed_by && t.claimed_by !== who.user.id && !t.joined.includes(who.user.id) && !t.helpers.includes(who.user.id),
    can_claim: can && !t.claimed_by,
    can_take: can && !!t.claimed_by && t.claimed_by !== who.user.id, can_unclaim: can && !!t.claimed_by,
    can_note: can, can_priority: can, can_move: can && otherTypes.length > 0, can_close: open && (may || opener), can_add: adds,
    can_reopen: !open && (may || opener) && inWindow(t, s, now) && !t.extra.gone && t.reopens < MAX_REOPENS,
    // An open ticket's state is its own line; a closed one's is How it ended.
    ...(open ? { stands_line: stands(t, s, now, true, words(t.opener_name, 100)), priority: t.priority, priority_tag: PAGE.priority[t.priority] ?? PAGE.priority[1],
      priority_tone: PRIORITY_TONES[t.priority] ?? "default", ...(t.claimed_by ? { claimer_id: t.claimed_by } : { has_line: PAGE.nobodyYet }) } : {}),
    first_line: first || (open ? PAGE.noFirstYet : PAGE.noFirst),
    ...(gone ? { gone_line: t.extra.gone ? PAGE.gone : PAGE.channelDeleted } : { channel_id: t.channel_id }),
    ...(t.extra.heading ? { heading: words(t.extra.heading, 300) } : {}),
    answers: t.answers.map((answer, i) => ({ id: String(i), label: words(answer.label, 100), value: words(answer.value, 1000) })),
    lines: (t.extra.lines ?? []).map((line, i) => ({ id: String(i), text: words(line, 300) })), ...(files ? { files_line: files } : {}),
    wrote: !!(t.answers.length || t.extra.lines?.length || t.extra.heading || files),
    // The newest NOTES_SHOWN notes, so a window stays under the result limit however many there are.
    notes: own ? [] : t.notes.slice(-NOTES_SHOWN).map((note, i) => ({ id: String(t.notes.length - Math.min(t.notes.length, NOTES_SHOWN) + i), name: words(note.name, 100), avatar: avatarOf(note.by), at: note.at, text: words(note.text, 1000) })),
    ...(own ? { notes_hidden_line: opener ? PAGE.notesHidden.opener : PAGE.notesHidden.added }
      : t.notes.length > NOTES_SHOWN ? { notes_line: PAGE.notesMore(NOTES_SHOWN, t.notes.length) } : t.notes.length > 1 ? { notes_line: PAGE.notesOrder } : {}),
    people: [...people].map(([id, roles]) => ({ id, number, ref: `#${number}`, user_id: id, member: id, role_line: roleLine(roles), can_remove: adds && id !== t.opener_id && t.members.includes(id) })),
    ...(others && (others.open || others.closed) ? { others_line: PAGE.othersLine(others.open, others.closed) } : {}),
    move_choices: otherTypes.map(type => ({ label: words(`${type.emoji} ${type.name}`, 120), value: type.id })),
    close_choices: [{ label: PAGE.closeNow, value: "now" }, ...(may ? [{ label: PAGE.closeAsk(span(s.quietClose ? s.quietClose / 2 : DAY)), value: "ask" }] : [])],
    close_line: PAGE.closeLine(span(t.kind === "channel" ? s.deleteAfter : CLOSED_WINDOW), s.ratings && t.rating >= 0),
    reopen_line: PAGE.reopenLine(Math.max(0, MAX_REOPENS - t.reopens - 1)), take_line: t.staff_channel_id ? PAGE.takeLine : PAGE.takeLineQuiet };
  if (!open) Object.assign(result, { closed_at: t.closed_at, ...(t.closed_by ? { closed_by: t.closed_by } : {}), took_line: capital(span(Math.max(0, t.closed_at - t.opened_at))),
    ...(t.rating > 0 ? { rating_line: PAGE.rating(t.rating) } : t.rating === -1 ? { rating_line: PAGE.notAsked } : {}),
    ...(t.close_reason ? { reason: words(t.close_reason, 1000) } : {}), ...(t.outcome ? { outcome: words(t.outcome, 1000) } : {}),
    ...(t.rating_note ? { rating_note: words(t.rating_note, 1000) } : {}), ...(t.summary && !own ? { summary: words(t.summary, 1000) } : {}) });
  if (t.transcript_message_id) {
    result.transcript_message = t.transcript_message_id;
    const channel = t.transcript_message_id === t.staff_message_id ? t.staff_channel_id : t.extra.transcriptChannel || s.transcriptChannel;
    if (channel) result.transcript_channel = channel;
  } else if (!open) result.transcript_line = !s.transcripts ? PAGE.noTranscriptOff : !s.transcriptChannel && !t.staff_message_id ? PAGE.noTranscriptPlace : PAGE.noTranscriptYet;
  if (open || (!t.extra.gone && t.reopens < MAX_REOPENS)) {
    const type = words(typeName(t), 100);
    const missing = staff === "timedOut" ? PAGE.timedOut : !open && !inWindow(t, s, now) ? PAGE.closedForGood
      : staff === "yes" ? "" : opener ? PAGE.own(type, open) : PAGE.notStaff(type);
    if (missing) result.missing_line = missing;
  }
  return result;
}

/** No card or Discord error text crosses into a page response. */
function pageResult(result: Result, who: PageCaller, type = "", action = ""): { done: string } {
  if (!result.ok) {
    if (result.why === "gone") who.refuse(PAGE.refusal.gone);
    if (result.why === "timedOut") who.refuse(PAGE.refusal.timedOut);
    if (result.why === "staff") who.refuse(result.said === "noTypes" ? PAGE.refusal.noTypes : PAGE.refusal.staff(type));
    if (result.why === "discord") who.refuse(result.said === "cantAdd" && action === "add" ? PAGE.refusal.cantAddThread : PAGE.refusal.cantChange);
    if (result.said === "closed" && action === "close") who.refuse(PAGE.refusal.alreadyClosed);
    const refused: Record<string, string> = { closed: PAGE.refusal.closed, open: PAGE.refusal.open, alreadyClosed: PAGE.refusal.alreadyClosed,
      closedForGood: PAGE.refusal.closedForGood, noReopenGone: PAGE.refusal.noReopenGone, noMoreReopens: PAGE.refusal.noMoreReopens,
      hasIt: PAGE.refusal.hasIt, writeNote: PAGE.refusal.writeNote, pickPriority: PAGE.refusal.reload, pickType: PAGE.refusal.pickType, bot: PAGE.refusal.bot, isOpener: PAGE.refusal.isOpener };
    who.refuse(refused[result.said] ?? PAGE.refusal.reload);
  }
  const done: Record<string, string> = { joined: PAGE.done.joined, alreadyIn: PAGE.done.alreadyIn, canSee: PAGE.done.canSee, claimed: PAGE.done.claimed, yours: PAGE.done.yours,
    unclaimed: PAGE.done.unclaimed, noteSaved: PAGE.done.noteSaved, movedKeepsName: PAGE.done.movedKeepsName, closed: PAGE.done.closed,
    reopened: PAGE.done.reopened, reopenedPrivately: PAGE.done.reopened, added: PAGE.done.added, removed: PAGE.done.removed, pingOff: PAGE.done.pingOff };
  return { done: done[result.said] ?? PAGE.done.nothing };
}
/**
 * Whether the caller may read a channel's messages, read fresh from Discord: View Channel and Read Message History
 * there. Refused in tickets' words when they can't, or when Discord won't say (a server that added the bot by link and
 * didn't allow it to read roles).
 */
async function mayRead(who: PageCaller, ctx: Ctx, channel: string): Promise<void> {
  let held: string[] | null;
  try { held = await ctx.discord.memberPermissions(who.guild.id, who.user.id, channel); }
  catch (error) {
    if (isBusy(error)) who.refuse(PAGE.refusal.busy);
    who.refuse(PAGE.refusal.faqUnchecked);
  }
  if (!held?.includes("view") || !held.includes("history")) who.refuse(PAGE.refusal.faqHidden);
}
/** Catch only the operation, never who.refuse: its timeout words are a refusal, not a busy Discord. */
async function pageBusy<T>(who: PageCaller, work: Promise<T>): Promise<T> {
  try { return await work; }
  catch (error) {
    if (isBusy(error)) who.refuse(PAGE.refusal.busy);
    throw error;
  }
}
/**
 * Who may do each action, as the card or command it matches: the staff card's rule (staff for the ticket's type) for
 * most; Close it now and Reopen also the opener (`/ticket close`, the welcome card, the closed card); Add and Remove the
 * opener too with MEMBERS_MAY_ADD (`/ticket add-member`). No page-only rule: the page answers as Discord does.
 */
function ruleOf(action: string, how: string): TicketWho {
  if ((action === "close" && how === "now") || action === "reopen") return "openerOrStaff";
  return (action === "add" || action === "remove") && MEMBERS_MAY_ADD ? "openerOrStaff" : "staff";
}
async function act(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<{ done: string }> {
  const action = choice(args.action, ["join", "claim", "take", "unclaim", "note", "priority", "move", "close", "reopen", "add", "remove", "pings"], who), guild = who.guild.id;
  if (action === "pings") {
    if (typeof args.on !== "boolean") who.refuse(PAGE.refusal.reload);
    const result = await pageBusy(who, setMyPings(ctx, core, guild, who.user.id, args.on));
    if (!result.ok) return pageResult(result, who);
    return result.said === "pingOff" ? { done: PAGE.done.pingOff } : { done: result.said === "pingOn" ? PAGE.done.pingOn(namesOf(result.types)) : PAGE.done.pingOffOwner(namesOf(result.types)) };
  }
  const number = numberArg(args.number, who), t = await getTicket(ctx, guild, number);
  if (!t) who.refuse(PAGE.refusal.gone);
  const how = action === "close" ? choice(args.how, ["now", "ask"], who, "now") : "now", type = words(typeName(t), 100);
  // Who may and the ticket's state first, so a refusal names the real reason; the plain function checks both again.
  const refused = await pageBusy(who, ticketAccess(ctx, core, t, who.user.id, action === "reopen" ? "closed" : "open", "", ruleOf(action, how)));
  if (refused) return pageResult(refused, who, type, action);
  let result: Result;
  if (action === "join") result = await pageBusy(who, joinTicket(ctx, core, guild, who.user, number));
  else if (action === "claim") result = await pageBusy(who, claimTicket(ctx, core, guild, who.user, number));
  else if (action === "take") {
    // The window showed someone else had it: if it's theirs now, there's nothing to take.
    if (t.claimed_by === who.user.id) who.refuse(PAGE.refusal.yoursAlready);
    result = await pageBusy(who, takeTicket(ctx, core, guild, who.user, number));
  } else if (action === "unclaim") {
    if (!t.claimed_by) who.refuse(PAGE.refusal.nobodyHasIt);
    result = await pageBusy(who, unclaimTicket(ctx, core, guild, who.user, number));
  } else if (action === "note") result = await pageBusy(who, noteTicket(ctx, core, guild, who.user, number, textArg(args.note, who)));
  else if (action === "priority") {
    const priority = args.priority;
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 3) who.refuse(PAGE.refusal.reload);
    if (priority === t.priority) who.refuse(PAGE.refusal.samePriority);
    result = await pageBusy(who, prioritizeTicket(ctx, core, guild, who.user, number, priority));
    if (result.ok) return { done: PAGE.done.priority(PAGE.priority[priority]!) };
  } else if (action === "move") {
    const to = typeOf(textArg(args.to, who));
    if (!to) who.refuse(PAGE.refusal.pickType);
    // Already there (a press again, or a window from before): done, and nothing is renamed or said again.
    if (to.id === t.type) return { done: PAGE.done.movedAlready(words(to.name, 100)) };
    result = await pageBusy(who, moveTicket(ctx, core, guild, who.user, number, to.id));
    if (result.ok && result.said === "moved") return { done: PAGE.done.moved(words(to.name, 100)) };
  } else if (action === "close") {
    const reason = textArg(args.reason, who).trim();
    if (how === "ask") {
      if (t.close_asked_at) who.refuse(PAGE.refusal.askedAlready);
      const asked = await pageBusy(who, askToCloseTicket(ctx, core, guild, who.user, number, reason));
      if (asked.ok) return { done: PAGE.done.asked(span(Math.max(0, asked.at - Date.now()))) };
      result = asked;
    } else result = await pageBusy(who, closeNow(ctx, core, guild, who.user, number, reason, ruleOf(action, how)));
  } else if (action === "reopen") result = await pageBusy(who, reopenTicket(ctx, core, guild, who.user, number, null));
  else {
    // The free checks first, then one Discord read for the person (in the server, a bot, their name for the ticket's line).
    const adding = action === "add", member = idArg(adding ? args.tickets_member : args.member, who);
    if (!adding && member === t.opener_id) who.refuse(PAGE.refusal.isOpener);
    if (!adding && !t.members.includes(member)) who.refuse(PAGE.refusal.notIn);
    if (adding && (t.opener_id === member || t.members.includes(member))) who.refuse(PAGE.refusal.inAlready);
    const found = await pageBusy(who, core.member(guild, member));
    if (adding && !found) who.refuse(PAGE.refusal.notInServer);
    if (adding && found?.bot) who.refuse(PAGE.refusal.bot);
    result = await pageBusy(who, changeMember(ctx, core, guild, who.user, number, member, adding,
      { reply: false, openerMay: MEMBERS_MAY_ADD, bot: adding ? found?.bot : undefined, name: found?.name }));
  }
  return pageResult(result, who, type, action);
}

type SettingKey = keyof typeof SETTINGS;
/** Each settings Form on the page: the settings it saves, by the field that sends each (pickers and durations are tickets_). */
const SETTING_FORMS = {
  staff: { staffRoles: "tickets_staffRoles", logChannel: "tickets_logChannel", transcriptChannel: "tickets_transcriptChannel" },
  opening: { where: "where", category: "tickets_category", deleteAfter: "tickets_deleteAfter", maxOpen: "maxOpen", blockedRole: "tickets_blockedRole" },
  ping: { pingRole: "tickets_pingRole" },
  quiet: { remindStaff: "tickets_remindStaff", quietClose: "tickets_quietClose" },
  ratings: { ratings: "ratings" },
  transcripts: { transcripts: "transcripts" },
  ai: { ai: "ai" },
} as const satisfies Record<string, Partial<Record<SettingKey, string>>>;
/** Shown only while tickets are private channels: the server drops them from a form that hides them. */
const CHANNEL_ONLY: readonly SettingKey[] = ["category", "deleteAfter"];

/**
 * Save settings as /settings does: each value checked by core.checkSettingIn (as /settings checks it, and a channel or
 * role as being this server's; its words when one doesn't fit, and nothing saved), the module's hidden settings refused,
 * then `confirm` with the checked values (a page-only check, which refuses before anything is saved), then
 * core.setSetting for each that changed and the module's own settingsChanged once with them. The keys that changed.
 */
async function saveSettings(who: PageCaller, ctx: Ctx, core: TicketsCore, values: Partial<Record<SettingKey, unknown>>,
  confirm?: (checked: ReadonlyMap<SettingKey, unknown>, current: TicketSettings) => Promise<void>): Promise<SettingKey[]> {
  const guild = who.guild.id, unused = hidden(guild, ctx, core), current = await core.settings(guild), checked: Array<[SettingKey, unknown]> = [];
  for (const [key, value] of Object.entries(values) as Array<[SettingKey, unknown]>) {
    if (unused.includes(key)) who.refuse(PAGE.refusal.hidden);
    const check = await pageBusy(who, core.checkSettingIn(guild, key, value));
    if (!check.ok) who.refuse(check.words);
    checked.push([key, check.value]);
  }
  if (confirm) await confirm(new Map(checked), current);
  const changed: SettingKey[] = [];
  for (const [key, value] of checked) {
    if (JSON.stringify(current[key]) === JSON.stringify(value)) continue;
    await core.setSetting(guild, key, value as never);
    changed.push(key);
  }
  if (changed.length) await settingsChanged(guild, changed, ctx, core);
  return changed;
}

/**
 * One settings Form. A picker left empty isn't sent, so in a form that shows it that means none. A number, duration,
 * choice or switch not sent stays as it is, and so do the channel-only fields while tickets are threads.
 */
function formValues(form: keyof typeof SETTING_FORMS, args: Args, where: unknown): Partial<Record<SettingKey, unknown>> {
  const values: Partial<Record<SettingKey, unknown>> = {};
  for (const [key, field] of Object.entries(SETTING_FORMS[form]) as Array<[SettingKey, string]>) {
    if (CHANNEL_ONLY.includes(key) && where !== "channel") continue;
    const kind = SETTINGS[key].kind;
    if (args[field] !== undefined) values[key] = args[field];
    else if (kind === "channel" || kind === "role") values[key] = null;
    else if (kind === "roles") values[key] = [];
  }
  return values;
}

async function setup(args: Args, who: PageCaller, ctx: Ctx, core: TicketsCore): Promise<{ done: string }> {
  const action = choice(args.action, ["settings", "team", "panel", "faq"], who), guild = who.guild.id;
  if (action === "settings") {
    const form = choice(args.form, Object.keys(SETTING_FORMS) as Array<keyof typeof SETTING_FORMS>, who);
    const where = args.where ?? (await core.settings(guild)).where;
    const changed = await saveSettings(who, ctx, core, formValues(form, args, where));
    return { done: changed.length ? PAGE.done.saved(joinList(changed.map(key => SETTINGS[key].label))) : PAGE.done.nothing };
  }
  if (action === "team") {
    const type = typeOf(textArg(args.type, who));
    if (!type) who.refuse(PAGE.refusal.typeGone);
    // An empty role picker sends []: Ticket staff handle the type again.
    const roles = args.tickets_team ?? [];
    await saveSettings(who, ctx, core, { [teamKey(type.id)]: roles });
    return { done: Array.isArray(roles) && roles.length ? PAGE.done.team(words(type.name, 100)) : PAGE.done.teamStaff(words(type.name, 100)) };
  }
  if (action === "faq") {
    if (core.module("helpdesk")) who.refuse(PAGE.refusal.helpdesk);
    const typed = fitText(textArg(args.faq, who).trim(), 4000);
    // The AI reads a new FAQ channel's messages and answers ticket openers from them: only one the caller can read.
    await saveSettings(who, ctx, core, { faqChannel: args.tickets_faqChannel ?? null }, async (checked, current) => {
      const channel = checked.get("faqChannel");
      if (typeof channel === "string" && channel !== current.faqChannel) await mayRead(who, ctx, channel);
    });
    // The box shows the FAQ cleaned (words()); sent back unchanged, the FAQ stays as it was typed, mentions and all.
    const saved = (await getFaq(ctx, guild)).text, text = typed === words(saved, 4000).trim() ? saved : typed;
    const result = await saveFaqText(ctx, guild, text);
    return { done: result.said === "faqSaved" ? PAGE.done.faqSaved(formatNumber(text.length)) : PAGE.done.faqCleared };
  }
  let channel: string, panel: Panel | undefined;
  if (args.message !== undefined) {
    if (args.panel !== undefined || args.tickets_channel !== undefined) who.refuse(PAGE.refusal.reload);
    const message = idArg(args.message, who), posted = (await listPanels(ctx, guild)).find(row => row.message_id === message);
    if (!posted) who.refuse(PAGE.refusal.panelGone);
    panel = PANELS.find(panel => panel.id === posted.panel_id);
    if (!panel) who.refuse(PAGE.refusal.panelGone);
    channel = posted.channel_id;
  } else {
    panel = PANELS.find(panel => panel.id === textArg(args.panel, who));
    if (!panel) who.refuse(PAGE.refusal.reload);
    channel = idArg(args.tickets_channel, who);
  }
  const result = await pageBusy(who, postPanelNow(ctx, core, guild, channel, who.user.id, panel));
  if (!result.ok) who.refuse(result.said === "notText" ? PAGE.refusal.notText : PAGE.refusal.cantPost);
  return { done: result.warnings.includes(TEXT.warnThreads) ? PAGE.done.postedThreads : result.updated ? PAGE.done.updated : PAGE.done.posted };
}

// ─── Schemas: closed, every field the page reads; a field that doesn't apply is left out (no nulls) ───

const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const list = (row: JsonSchema): JsonSchema => ({ type: "array", items: row });
const ids: JsonSchema = { type: "array", items: { type: "string", maxLength: 20 }, maxItems: 25 };
const id: JsonSchema = { type: "string", maxLength: 20 };
const ticketNumber: JsonSchema = { type: "integer", minimum: 1 };
const choiceSchema = object({ label: string, value: string });
const needs = ["manageServer"] as const;

/**
 * `part` top: the tiles and intro. stats: the Stats tab. setup: the Settings tab (every setting's value, types, panels,
 * the viewer's pings). pinged: Who's pinged, read only while its fold is open.
 */
const overviewOutput = object({
  // top
  ...fields(integer, "open waiting unclaimed closed_today"), ...fields(string, "longest longest_hint start_line"),
  // stats
  periods: list(object({ id: string, label: string, ...fields(integer, "opened closed"), ...fields(number, "first_half first_most close_half"), rating: string }, ["id", "label", "opened", "closed", "rating"])),
  days: list(object({ id: string, day: string, ...fields(integer, "opened closed") })),
  by_type: list(object({ id: string, type: string, ...fields(integer, "open waiting unclaimed") })),
  staff: list(object({ id: string, user_id: string, ...fields(integer, "helped closed"), rating: string })),
  ...fields(string, "ai_line cap_line stats_line"),
  // setup: the module's problems (core's words), then the settings' values as the Forms' defaults (a channel or role left out when none)
  problems: list(object({ id: string, text: string, at: number, channel: string }, ["id", "text", "at"])),
  staffRoles: ids, ...fields(string, "logChannel transcriptChannel where category blockedRole pingRole ai faqChannel"),
  ...fields(integer, "maxOpen remindStaff quietClose deleteAfter"), ...fields(boolean, "ratings transcripts role_pings faq_here can_ping pinged"),
  ...fields(string, "faq_text faq_empty_line helpdesk_line ping_line no_ping_line ping_role_line"),
  types: list(object({ id: string, type: string, form_line: string, handled_by: string, team: ids })),
  // pinged
  pinged_types: list(object({ id: string, type: string, pinged: string })),
  panels: list(object({ id: string, title: string, offers_line: string })),
  posted: list(object({ id: string, message_id: string, channel_id: string, panel_title: string, posted_at: number, stale: boolean })),
}, []);

/** A row of a list: the window's head reads `title name avatar opened_at removed`, and sends `number` and `opener_id`. */
const ticketRow = object({
  id: integer, number: integer, ...fields(string, "ref title type_name name avatar opener_id"), opened_at: number, removed: boolean,
  // open
  ...fields(string, "stands stands_tone priority priority_tone claimer_id"),
  // member (their other tickets)
  opened_line: string,
  // closed
  closed_at: number, closed_by: string, took: number, stars: string,
}, ["id", "number", "ref", "title", "type_name", "name", "avatar", "opener_id", "opened_at", "removed"]);

const ticketFlags = fields(boolean, "can_join can_claim can_take can_unclaim can_note can_priority can_move can_close can_reopen can_add");

const ticketOutput = object({
  ...ticketFlags,
  ...fields(string, "priority_tag priority_tone stands_line claimer_id has_line first_line channel_id gone_line heading files_line"),
  wrote: boolean,
  answers: list(object({ id: string, label: string, value: string })),
  lines: list(object({ id: string, text: string })),
  notes: list(object({ id: string, name: string, avatar: string, at: number, text: string })),
  priority: integer, closed_at: number,
  ...fields(string, "took_line closed_by rating_line reason outcome rating_note summary transcript_channel transcript_message transcript_line"),
  people: list(object({ id: string, number: integer, ref: string, user_id: string, member: string, role_line: string, can_remove: boolean })),
  move_choices: list(choiceSchema), close_choices: list(choiceSchema),
  ...fields(string, "close_line reopen_line take_line missing_line notes_line notes_hidden_line others_line"),
  // part messages
  messages: list(object({ id: string, name: string, avatar: string, at: number, detail: string, text: string, files_line: string }, ["id", "name", "avatar", "at"])),
  messages_line: string,
}, Object.keys(ticketFlags));

/** One method per permission boundary: `act` is ticket staff's (each action checks staff for that ticket's type), `setup` the server's settings. */
const actInput = object({
  action: oneOf("join", "claim", "take", "unclaim", "note", "priority", "move", "close", "reopen", "add", "remove", "pings"),
  number: ticketNumber, note: { type: "string", maxLength: 1000 }, priority: { type: "integer", minimum: 0, maximum: 3 }, to: string, how: oneOf("now", "ask"),
  reason: { type: "string", maxLength: 200 },
  tickets_member: id, member: id, on: boolean,
}, ["action"]);

const setupInput = object({
  action: oneOf("settings", "team", "panel", "faq"),
  form: oneOf("staff", "opening", "ping", "quiet", "ratings", "transcripts", "ai"),
  tickets_staffRoles: ids, ...fields(id, "tickets_logChannel tickets_transcriptChannel tickets_category tickets_blockedRole tickets_pingRole tickets_faqChannel tickets_channel"),
  where: oneOf("thread", "channel"), maxOpen: integer, ai: oneOf("off", "sort", "answer"),
  ...fields(integer, "tickets_remindStaff tickets_quietClose tickets_deleteAfter"), ...fields(boolean, "ratings transcripts"),
  type: string, tickets_team: ids, panel: string, message: id, faq: { type: "string", maxLength: 4000 },
}, ["action"]);

const done = object({ done: string });

const typeChoices = () => [{ label: PAGE.everyType, value: "all" }, ...TICKET_TYPES.map(type => ({ label: words(type.name, 100), value: type.id }))];
const defaults = Object.fromEntries(Object.entries(SETTINGS).flatMap(([key, setting]) => "default" in setting ? [[key, setting.default]] : []));
/**
 * What `overview` answers before the module's tables exist: every part at once, from the code's own defaults (the
 * settings, the ticket types and panels), so a new server's page shows what the bot does and the next step.
 */
const NEW_SERVER = {
  open: 0, waiting: 0, unclaimed: 0, closed_today: 0, longest: PAGE.nobodyWaiting, start_line: PAGE.startLine,
  periods: [["7d", PAGE.periods.week], ["30d", PAGE.periods.month], ["all", PAGE.periods.all]].map(([id, label]) => ({ id, label, opened: 0, closed: 0, rating: PAGE.noRating })),
  days: [], by_type: openByType([]), staff: [], stats_line: PAGE.statsStart,
  problems: [], staffRoles: [], ...defaults, role_pings: ROLE_PINGS, faq_here: true, can_ping: false, pinged: false,
  types: TICKET_TYPES.map(type => typeRow(type, PAGE.noRoles, [])),
  // Nobody is staff yet and there's no staff channel, so a new ticket pings the server's owner (never PING_USERS unchecked).
  pinged_types: TICKET_TYPES.map(type => pingedRow(type, { ids: [], owner: true, more: 0 })),
  // The AI answers by default, and there's no FAQ yet.
  ...(defaults.ai === "answer" ? { faq_empty_line: PAGE.faqEmpty } : {}),
  panels: PANELS.map(panelRow), posted: [],
};

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: {
      needs, run: overview, output: overviewOutput, input: object({ part: oneOf("top", "stats", "setup", "pinged") }, []),
      empty: NEW_SERVER,
    },
    tickets: {
      needs, run: tickets, empty: { rows: [], total: 0, type_choices: typeChoices() },
      input: object({
        view: oneOf("open", "closed", "member"), page: { type: "integer", minimum: 1, maximum: 1_000 }, limit: integer, q: string,
        show: oneOf("all", "staff", "unclaimed", "mine", "member", "closing"), type: string, when: oneOf("all", "today", "7d", "30d"),
        rating: oneOf("all", "rated", "low"), member: id, except: ticketNumber,
      }, ["view"]),
      output: object({ rows: list(ticketRow), total: integer, type_choices: list(choiceSchema) }, ["rows", "total", "type_choices"]),
    },
    ticket: {
      needs, run: ticket, input: object({ number: ticketNumber, part: oneOf("messages") }, ["number"]), output: ticketOutput,
      empty: Object.fromEntries(Object.keys(ticketFlags).map(key => [key, false])),
    },
  },
  methods: {
    act: { needs, input: actInput, output: done, run: act },
    setup: { needs, input: setupInput, output: done, run: setup },
  },
};
