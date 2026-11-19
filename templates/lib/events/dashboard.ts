// Events' dashboard reads and actions. Members see announced events in channels they can see; methods check again
// and call the card's own functions. config.ts keeps the page's words.
import type { CommandPermission, Ctx, JsonSchema, SqlValue } from "camel-bots";
import { canonicalZone, isBusy, nextRepeat, zonedParts, type ModuleUi, type PageCaller, type Repeat, type When } from "../core/index.ts";
import { ZONES } from "../core/panel.ts";
import { EVENT_LENGTH, HOSTS, PAGE, TEXT } from "./config.ts";
import { asEvent, createEvent, type EventValues } from "./plan.ts";
import { answerEvent, cancelEvent, changeEvent, pingEvent, type ChangeValues } from "./rsvp.ts";
import { SETTINGS, type EventsCore } from "./settings.ts";
import { getEvent, ruleOf, type EventRow, type Rsvp } from "./store.ts";
import { repostEvent, resumeEvent } from "./timeline.ts";
import { checkChannel, describeRule, eventCard, passes, quietTitle, zoneName, type Check } from "./views.ts";

const MINUTE = 60_000, DAY = 86_400_000, MAX_PAGE = 1_000_000, RESULT_CHARS = 63_000;
const needs = ["manageServer"] as const, hosts = ["manageServer", ...HOSTS] as const;
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean>;
type ListedEvent = EventRow & { going: number; waiting: number };
type Mine = Pick<Rsvp, "status" | "at"> & { event_id: number };
const cleanText = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
// Multiline words keep their line breaks; every other control character still goes.
const cleanLines = (text: string) => text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
const bare = (text: string) => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A Discord time as it is written on the page: its date and clock in UTC, so two different times read differently. */
function timeWords(token: string): string {
  const found = /^<t:(-?\d{1,12})(?::[A-Za-z])?>$/.exec(token), at = found ? new Date(Number(found[1]) * 1000) : null;
  if (!at || Number.isNaN(at.getTime())) return PAGE.timeMention;
  const hour = at.getUTCHours();
  return `${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}, ${at.getUTCFullYear()}, ${hour % 12 || 12}:${String(at.getUTCMinutes()).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"} UTC`;
}

/**
 * Clean before cutting: a cut through a mention must not leave half of Discord's notation on the page. Ids inside links
 * (15 digits or more) stay as they are, so a link survives an edit; any other long id reads "…".
 */
function clean(text: string, lines = false): string {
  return bare((lines ? cleanLines : cleanText)(text))
    .replace(/<@&\d+>/g, PAGE.roleMention).replace(/<@!?\d+>/g, PAGE.userMention).replace(/<#\d+>/g, PAGE.channelMention)
    .replace(/<t:[^>]*>/g, timeWords).replace(/<\/([^:>]+):\d+>/g, "/$1")
    .replace(/<a?:([^:>]+):\d+>/g, ":$1:")
    // Also hide incomplete notation in text someone pasted or an older card already cut.
    .replace(/<@[^>\s]*(?:>|$)?/g, PAGE.userMention).replace(/<#[^>\s]*(?:>|$)?/g, PAGE.channelMention)
    .replace(/<t:[^>\s]*(?:>|$)?/g, PAGE.timeMention).replace(/<\//g, "/").replace(/<a?:/g, ":")
    .replace(/(https?:\/\/\S*)|\d{15,}/g, (found, link?: string) => link ?? "…");
}
const plain = (text: string, lines = false): string => clean(text, lines).trim();
/** Discord's notation that `plain` rewrites into words (a channel, a role, a person, a time, a command, an emoji). */
const MARKUP = /<@&\d+>|<@!?\d+>|<#\d+>|<t:[^>]*>|<\/[^:>]+:\d+>|<a?:[^:>]+:\d+>/g;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Edited text keeps its markup. The saved text's cleaned form (what the form showed) and the submitted text share a
 * prefix and a suffix; a mention, time, command or emoji there goes back exactly where it was. In the edited middle a
 * token goes back only where its cleaned form stands as a whole word, each kind in its saved order and once for each
 * time it was there. A page word never becomes markup anywhere else, and nothing is invented.
 */
export function restoreMarkup(stored: string, submitted: string, lines = false): string {
  const sub = bare((lines ? cleanLines : cleanText)(submitted));
  const marks: Array<{ at: number; words: string; token: string }> = [];
  let shown = "", last = 0;
  for (const found of stored.matchAll(MARKUP)) {
    shown += clean(stored.slice(last, found.index), lines);
    const words = clean(found[0], lines);
    marks.push({ at: shown.length, words, token: found[0] });
    shown += words;
    last = found.index + found[0].length;
  }
  shown += clean(stored.slice(last), lines);
  const lead = shown.length - shown.trimStart().length;
  shown = shown.trim();
  for (const mark of marks) mark.at -= lead;
  if (!marks.length) return sub;
  let head = 0;
  while (head < shown.length && head < sub.length && shown[head] === sub[head]) head++;
  let tail = 0;
  while (tail < shown.length - head && tail < sub.length - head && shown[shown.length - 1 - tail] === sub[sub.length - 1 - tail]) tail++;
  const puts: Array<{ from: number; to: number; token: string }> = [];
  const middle = marks.filter(mark => {
    const end = mark.at + mark.words.length;
    if (end <= head) puts.push({ from: mark.at, to: end, token: mark.token });
    else if (mark.at >= shown.length - tail) puts.push({ from: sub.length - (shown.length - mark.at), to: sub.length - (shown.length - end), token: mark.token });
    else return true;
    return false;
  });
  // The edited middle: one queue of tokens per cleaned form, in their saved order, and one scan left to right over all
  // the forms at once, so a token of one kind never hides a token of another that the new words put first.
  const queues = new Map<string, string[]>();
  for (const mark of middle) queues.set(mark.words, [...queues.get(mark.words) ?? [], mark.token]);
  if (queues.size) {
    const forms = [...queues.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
    const word = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${forms.join("|")})(?![\\p{L}\\p{N}_])`, "gu");
    const stop = sub.length - tail;
    word.lastIndex = head;
    for (let match = word.exec(sub); match && match.index + match[0].length <= stop; match = word.exec(sub)) {
      const token = queues.get(match[0])?.shift();
      if (token) puts.push({ from: match.index, to: match.index + match[0].length, token });
    }
  }
  let out = "", at = 0;
  for (const put of puts.sort((a, b) => a.from - b.from)) { out += sub.slice(at, put.from) + put.token; at = put.to; }
  return out + sub.slice(at);
}
const nameOf = (text: string) => plain(text).slice(0, 80) || PAGE.member;
const isId = (value: unknown): value is string => typeof value === "string" && /^\d{15,21}$/.test(value) && BigInt(value) < 2n ** 64n;
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${isId(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;
const open = (event: EventRow) => ["scheduled", "live", "paused"].includes(event.state);
const announced = (event: EventRow) => ["scheduled", "live"].includes(event.state) && event.message_id !== null;
const reminderChoices = Object.entries(TEXT.remindChoices).map(([value, label]) => ({ label: plain(label), value }));
const zoneChoices = (zone: string) => [
  ...(!ZONES.some(([value]) => value === zone) ? [{ label: plain(zoneName(zone)), value: zone }] : []),
  ...ZONES.map(([value, label]) => ({ label: plain(label), value })),
];

function pageOf(args: Args, most: number) {
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? Math.min(args.page, MAX_PAGE) : 1;
  const limit = Math.min(whole(args.limit) ? args.limit : most === 25 ? 12 : 25, most);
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
function memberArg(value: unknown, who: PageCaller): string {
  if (!isId(value)) who.refuse(PAGE.reload);
  return value;
}
function eventArg(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) who.refuse(PAGE.reload);
  return value;
}
function numberArg(value: unknown, fallback: number, min: number, max: number, who: PageCaller): number {
  if (value === undefined) value = fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) who.refuse(PAGE.reload);
  return value;
}

/** Each permission read is fresh for this call; a failed read never grants access. */
function viewer(who: PageCaller, ctx: Ctx) {
  let manager: Promise<boolean> | undefined, host: Promise<boolean> | undefined;
  const channels = new Map<string, Promise<CommandPermission[] | null>>();
  const permissions = (channel: string) => {
    if (!channels.has(channel)) channels.set(channel, ctx.discord.memberPermissions(who.guild.id, who.user.id, channel).catch(() => null));
    return channels.get(channel)!;
  };
  return {
    manager: () => manager ??= who.can("manageServer").catch(() => false),
    host: () => host ??= who.can("manageServer", ...HOSTS).catch(() => false),
    sees: async (channel: string) => (await permissions(channel))?.includes("view") ?? false,
    posts: async (channel: string) => { const p = await permissions(channel); return !!p?.includes("view") && p.includes("send"); },
    mentionsEveryone: async (channel: string) => (await permissions(channel))?.includes("mentionEveryone") ?? false,
  };
}

async function foundEvent(value: unknown, who: PageCaller, ctx: Ctx): Promise<EventRow> {
  const found = await getEvent(ctx, who.guild.id, eventArg(value, who));
  if (!found) who.refuse(PAGE.gone);
  return found;
}
/** Whether the page text, as the submitter sent it, is the cleaned form of what is stored (cut as the list cuts it). */
function unchanged(sent: string, stored: string, most: number, lines = false): boolean {
  const shown = plain(stored, lines).slice(0, most);
  // A long answer may have been cut once more with "…" to fit the host's size limit.
  return sent === shown || (sent.endsWith("…") && sent.length > 1 && shown.startsWith(sent.slice(0, -1)));
}
/** @everyone and @here in words the bot will post or ping with: only with Mention Everyone in that channel. */
async function checkEveryone(view: ReturnType<typeof viewer>, who: PageCaller, channel: string, ...words: string[]): Promise<void> {
  if (words.some(text => /@(?:everyone|here)\b/.test(text)) && !await view.mentionsEveryone(channel)) who.refuse(PAGE.everyone);
}
/**
 * The text when it holds an @everyone or @here the saved words didn't have (a newly typed one, or @here swapped for
 * @everyone: each is counted on its own), else "": unchanged words still save.
 */
const typed = (text: string, stored = ""): string => {
  const count = (value: string, mention: string) => (value.match(new RegExp(`@${mention}\\b`, "g")) ?? []).length;
  return ["everyone", "here"].some(mention => count(text, mention) > count(stored, mention)) ? text : "";
};
function notClosed(found: EventRow, who: PageCaller): void {
  if (found.state === "ended") who.refuse(PAGE.over);
  if (found.state === "cancelled") who.refuse(PAGE.wasCancelled);
}
/** A listing of the server's channels that Discord refused is words for the person, not a fault. A wait (busy) is thrown, as core throws it. */
function listed<T>(read: Promise<T>, who: PageCaller): Promise<T> {
  return read.catch(error => { if (isBusy(error)) throw error; return who.refuse(PAGE.channelRead); });
}
function checkWords(check: Check): string {
  return check === "not_added" ? PAGE.notAdded : check === "no_access" ? PAGE.noAccess : check === "gone" ? PAGE.channelGone : PAGE.busy;
}
async function waitingNumber(ctx: Ctx, guild: string, event: number, user: string, at: number): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'waiting' and (at < ? or (at = ? and user_id <= ?))",
    guild, event, at, at, user);
  return row?.n ?? 0;
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: EventsCore) {
  const guild = who.guild.id, settings = await core.settings(guild), zone = await core.timezone(guild);
  const [counts] = await ctx.sql.query<{ coming: number; attention: number; going: number; waiting: number }>(
    `select count(*) as coming, coalesce(sum(e.state = 'paused' or e.card_gone = 1), 0) as attention,
       coalesce(sum((select count(*) from events_rsvps r where r.guild_id = ? and r.event_id = e.id and r.status = 'going')), 0) as going,
       coalesce(sum((select count(*) from events_rsvps r where r.guild_id = ? and r.event_id = e.id and r.status = 'waiting')), 0) as waiting
     from events_events e where e.guild_id = ? and e.state in ('scheduled', 'live', 'paused')`, guild, guild, guild);
  const attention = await ctx.sql.query<EventRow>(
    "select * from events_events where guild_id = ? and state in ('scheduled', 'live', 'paused') and (state = 'paused' or card_gone = 1) order by starts_at, id limit 10", guild);
  // The newest problem core knows of for this module (a channel the bot can't post in, say), in core's plain words.
  const problem = (await core.problems(guild))[0];
  // A zone nobody chose reads as UTC; the form shows it as "Not set" so saving other settings never makes UTC the choice.
  const unset = zone === "UTC" && !(await ctx.kv.get(`events:utc:${guild}`));
  return {
    ...(counts ?? { coming: 0, going: 0, waiting: 0, attention: 0 }),
    // Only managers read this answer, so only they are pointed at the Plan an event tab (and only while nothing is planned).
    ...(counts?.coming ? {} : { plan_hint: PAGE.planHint }),
    ...(problem ? { problem_line: plain(problem.text).slice(0, 300), ...(problem.channel ? { problem_channel: problem.channel } : {}) } : {}),
    attention_rows: attention.map(event => ({ id: event.id,
      line: plain([event.state === "paused" ? PAGE.pausedLine(plain(event.title)) : "", event.card_gone === 1 ? PAGE.cardGoneLine(plain(event.title)) : ""].filter(Boolean).join(" ")),
      can_resume: event.state === "paused", can_repost: event.card_gone === 1 })),
    event_channel: settings.eventChannel ?? "", alert_channel: settings.alertChannel ?? "", reminder: settings.eventReminder,
    reminder_choices: reminderChoices, zone: unset ? "" : zone, zone_choices: unset ? [{ label: PAGE.notSet, value: "" }, ...zoneChoices(zone)] : zoneChoices(zone), plan_line: plain(unset ? PAGE.planUnset : PAGE.planLine(zoneName(zone))), ...(unset ? { plan_unset: true } : {}),
    // The zone the Plan form picks its start in: the server's, UTC while unset, as the handlers use it.
    plan_zone: zone,
  };
}

// One fixed statement for both views (the view, the 30 days, the show filter and the search are bound values), so no value
// is ever built into the SQL text.
const LIST_SQL = "select e.*, (select count(*) from events_rsvps r where r.guild_id = ? and r.event_id = e.id and r.status = 'going') as going, (select count(*) from events_rsvps r where r.guild_id = ? and r.event_id = e.id and r.status = 'waiting') as waiting from events_events e where e.guild_id = ? and ((? = 'upcoming' and ((? = 1 and e.state in ('scheduled', 'live', 'paused')) or (? = 0 and e.state in ('scheduled', 'live') and e.message_id is not null))) or (? = 'past' and e.state in ('ended', 'cancelled') and e.ends_at >= ? and (e.state = 'cancelled' or e.ends_at <= ?) and (? = '' or e.state = ?) and (? = '' or e.title like ? escape '\\'))) order by case when ? = 'past' then -e.ends_at else e.starts_at end, case when ? = 'past' then -e.id else e.id end limit ? offset ?";
const COUNT_SQL = "select count(*) as n from events_events e where e.guild_id = ? and ((? = 'upcoming' and ((? = 1 and e.state in ('scheduled', 'live', 'paused')) or (? = 0 and e.state in ('scheduled', 'live') and e.message_id is not null))) or (? = 'past' and e.state in ('ended', 'cancelled') and e.ends_at >= ? and (e.state = 'cancelled' or e.ends_at <= ?) and (? = '' or e.state = ?) and (? = '' or e.title like ? escape '\\')))";

async function list(args: Args, who: PageCaller, ctx: Ctx, core: EventsCore) {
  const kind = choice(args.view, ["upcoming", "past"] as const, who), guild = who.guild.id, view = viewer(who, ctx);
  const manager = await view.manager();
  if (kind === "past" && !manager) who.refuse(PAGE.pastManagers);
  // Past is for managers: its table shows times in the server's zone (UTC while unset). Members' views keep their own.
  const zone = kind === "past" ? { zone: await core.timezone(guild) } : {};
  // "" is the filter's Everything.
  const show = args.show === undefined || args.show === "" ? undefined : choice(args.show, ["ended", "cancelled"] as const, who);
  const q = textArg(args.q, who).trim().slice(0, 100), { limit, offset } = pageOf(args, kind === "upcoming" ? 25 : 50);
  const now = Date.now();
  const values: SqlValue[] = [guild, kind, manager ? 1 : 0, manager ? 1 : 0, kind, now - 30 * DAY, now, show ?? "", show ?? "", q, like(q)];
  let found = await ctx.sql.query<ListedEvent>(LIST_SQL, guild, guild, ...values, kind, kind, manager ? limit : 200, manager ? offset : 0);
  let total: number;
  if (manager) {
    const [count] = await ctx.sql.query<{ n: number }>(COUNT_SQL, ...values);
    total = count?.n ?? 0;
  } else {
    // Bound Discord reads before filtering and paging. An unseen channel, or one past the first three, never contributes to the total.
    // At most three channels a call, the soonest events' first (found is in time order): a read costs one Discord check each.
    const channels = [...new Set(found.map(event => event.channel_id))].slice(0, 3);
    const visible = new Set((await Promise.all(channels.map(async channel => await view.sees(channel) ? channel : ""))).filter(Boolean));
    found = found.filter(event => visible.has(event.channel_id));
    total = found.length;
    found = found.slice(offset, offset + limit);
  }
  if (!found.length) return { rows: [], total, ...zone };
  // Only the caller's answers are read for member rows; host and other member ids are never returned.
  const answers = await ctx.sql.query<Mine>(
    "select event_id, status, at from events_rsvps where guild_id = ? and user_id = ? and event_id in (select value from json_each(?))",
    guild, who.user.id, JSON.stringify(found.map(event => event.id)));
  const mine = new Map(answers.map(answer => [answer.event_id, answer])), host = manager && await view.host();
  // A host picks and reads times on the clock a change saves with: the server's zone, UTC while unset (save's `when`).
  const hostZone = host ? canonicalZone(await core.timezone(guild)) ?? "UTC" : "UTC";
  const rows: Row[] = [];
  for (const event of found) {
    const answer = mine.get(event.id), rule = ruleOf(event), card = event.message_id !== null && event.card_gone === 0;
    // An event whose card was deleted is still on, so people can still answer it here; only the link to the card goes.
    const canAnswer = announced(event);
    const row: Row = {
      id: event.id, title: plain(event.title).slice(0, 100), starts_at: event.starts_at, ends_at: event.ends_at,
      start_iso: new Date(event.starts_at).toISOString().slice(0, 16) + "Z", length: event.ends_at - event.starts_at,
      place: plain(event.place).slice(0, 100), details: plain(event.details, true).slice(0, 1_000), host_name: plain(event.host_name).slice(0, 80),
      ...(event.spots === null ? {} : { spots: event.spots }), spots_line: plain(PAGE.goingLine(event.going, event.spots, event.waiting)),
      channel_id: event.channel_id, ...(card ? { message_id: event.message_id! } : {}), going: event.going,
      can_going: canAnswer && answer?.status !== "going" && answer?.status !== "waiting",
      can_maybe: canAnswer && answer?.status !== "maybe", can_no: canAnswer && answer?.status !== "no",
    };
    if (rule) row.repeat_line = plain(PAGE.repeatLine(describeRule(rule), zoneName(event.series_zone ?? event.zone)));
    if (event.state !== "scheduled") Object.assign(row, { state_tag: PAGE.state[event.state],
      state_tone: event.state === "live" ? "success" : event.state === "paused" ? "warning" : event.state === "cancelled" ? "danger" : "muted" });
    if (answer) Object.assign(row, {
      mine_tag: answer.status === "waiting" ? PAGE.mine.waiting(await waitingNumber(ctx, guild, event.id, who.user.id, answer.at)) : PAGE.mine[answer.status],
      mine_tone: answer.status === "going" ? "success" : answer.status === "waiting" ? "warning" : answer.status === "no" ? "muted" : "default",
    });
    if (host) Object.assign(row, { can_host: open(event), can_edit: open(event), can_cancel: open(event),
      can_stop: open(event) && rule?.kind === "weekly", can_call_off: open(event) && rule?.kind !== "weekly", can_all: open(event) && rule?.kind === "weekly" && rule.days.length === 1,
      cancel_line: plain(PAGE.cancelLine(event.going)),
      // The window's When, Change it and Change every week use it; the line under When names it.
      zone: hostZone, zone_label: PAGE.zoneLabel(zoneName(hostZone)) });
    rows.push(row);
  }
  // Fifty past events with long details can exceed the host's 64,000-character answer. Keep every paged row;
  // shorten only the displayed text, leaving room for JSON escaping as well as the fields themselves.
  for (const key of ["details", "place", "title", "host_name", "repeat_line"]) {
    let size = JSON.stringify({ rows, total }).length;
    if (size <= RESULT_CHARS) break;
    for (const row of rows) {
      const text = row[key];
      if (typeof text !== "string" || text.length <= 1) continue;
      const before = JSON.stringify(text).length, remove = Math.min(text.length - 1, size - RESULT_CHARS + 1);
      row[key] = text.slice(0, text.length - remove) + "…";
      size -= before - JSON.stringify(row[key]).length;
      if (size <= RESULT_CHARS) break;
    }
  }
  return { rows, total, ...zone };
}

async function people(args: Args, who: PageCaller, ctx: Ctx) {
  const guild = who.guild.id, event = eventArg(args.event, who), { limit, offset } = pageOf(args, 50);
  if (!await getEvent(ctx, guild, event)) return { rows: [], total: 0 };
  // One grouped count gives the total and where the waiting list sits in the order, so a later page numbers its queue right.
  const counts = await ctx.sql.query<{ status: string; n: number }>("select status, count(*) as n from events_rsvps where guild_id = ? and event_id = ? group by status", guild, event);
  const of = (status: string) => counts.find(row => row.status === status)?.n ?? 0;
  const total = counts.reduce((sum, row) => sum + row.n, 0);
  const found = await ctx.sql.query<Rsvp>(
    `select user_id, name, status, at from events_rsvps where guild_id = ? and event_id = ?
     order by case status when 'going' then 0 when 'waiting' then 1 when 'maybe' then 2 else 3 end, at, user_id limit ? offset ?`, guild, event, limit, offset);
  const rows: Row[] = [];
  let waiting = Math.min(Math.max(offset - of("going"), 0), of("waiting")), size = JSON.stringify({ rows: [], total }).length;
  for (const person of found) {
    const row: Row = { id: person.user_id, user_id: person.user_id, name: nameOf(person.name), avatar: avatarOf(person.user_id),
      status: person.status === "waiting" ? PAGE.answer.waiting(++waiting) : PAGE.answer[person.status],
      tone: person.status === "going" ? "success" : person.status === "waiting" ? "warning" : person.status === "no" ? "muted" : "default", at: person.at };
    // A page is at most 50 rows, far under the host's limit; this guard only stops a freak row from breaking the answer.
    size += JSON.stringify(row).length + (rows.length ? 1 : 0);
    if (size > RESULT_CHARS) break;
    rows.push(row);
  }
  return { rows, total };
}

/** The page's picker, date, duration and multiple Fields carry the module's id (`events_start`): the methods read the module's own names. */
const FIELD_NAMES: Record<string, string> = { events_start: "start", events_length: "length", events_days: "days", events_channel: "channel",
  events_event_channel: "event_channel", events_alert_channel: "alert_channel", events_member: "member" };
const named = (args: Args): Args => Object.fromEntries(Object.entries(args).map(([key, value]) => [FIELD_NAMES[key] ?? key, value]));

const REPEATS = ["once", "weekly", "fortnightly"] as const, DAYS = ["0", "1", "2", "3", "4", "5", "6"] as const;
const STATUSES = ["going", "maybe", "no"] as const;
function startOf(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}
function future(at: number, who: PageCaller): void {
  const now = Date.now();
  if (at <= now) who.refuse(PAGE.past);
  if (at > now + 366 * DAY) who.refuse(PAGE.far);
}

/** Preview and save use the same wall-clock rule, including the first chosen day and fortnightly anchor. */
function buildWhen(start: number, repeat: typeof REPEATS[number], days: readonly string[], length: number, zone: string): When {
  if (repeat === "once") return { at: start, zone, length };
  const p = zonedParts(start, zone), chosen = [...new Set(days.map(Number))].sort((a, b) => a - b);
  const rule: Extract<Repeat, { kind: "weekly" }> = {
    kind: "weekly", time: `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`, days: chosen.length ? chosen : [p.weekday],
  };
  const at = rule.days.includes(p.weekday) ? start : nextRepeat(rule, start - 1, zone);
  return { at, zone, length, repeat: { ...rule, ...(repeat === "fortnightly" ? { every: 2 as const } : {}), anchor: at } };
}

async function preview(sent: Args, who: PageCaller, _ctx: Ctx, core: EventsCore) {
  const args = named(sent);
  const settings = await core.settings(who.guild.id), zone = await core.timezone(who.guild.id);
  const text = (key: string) => typeof args[key] === "string" ? (args[key] as string).trim() : "";
  const start = startOf(args.start) ?? Date.now() + 3_600_000;
  const length = typeof args.length === "number" && Number.isInteger(args.length) && args.length >= 15 * MINUTE && args.length <= DAY ? args.length : EVENT_LENGTH;
  const repeat = REPEATS.includes(args.repeat as typeof REPEATS[number]) ? args.repeat as typeof REPEATS[number] : "once";
  const days = Array.isArray(args.days) ? args.days.filter((day): day is string => typeof day === "string" && /^[0-6]$/.test(day)).slice(0, 7) : [];
  const channel = text("channel") || settings.eventChannel || "";
  const values: EventValues = { title: quietTitle(text("title")) || PAGE.yourEvent, place: text("place"), details: text("details"),
    spots: typeof args.spots === "number" && Number.isInteger(args.spots) && args.spots >= 1 && args.spots <= 1_000 ? args.spots : null,
    channel, home: channel, remind: Object.hasOwn(TEXT.remindChoices, text("reminder")) ? text("reminder") : settings.eventReminder,
    when: buildWhen(start, repeat, days, length, zone), role: null };
  return eventCard({ guild_id: who.guild.id, id: 0, ...asEvent(who.user, values) }, [], { preview: true });
}

async function save(sent: Args, who: PageCaller, ctx: Ctx, core: EventsCore): Promise<{ done: string }> {
  const args = named(sent);
  const guild = who.guild.id, found = args.event === undefined ? null : await foundEvent(args.event, who, ctx), view = viewer(who, ctx);
  if (found) notClosed(found, who);
  // The bot rewrites its card, and may post or ping, in the event's channel: the caller needs to post there, before any write.
  if (found && !await view.posts(found.channel_id)) who.refuse(PAGE.cantPost);
  let title = quietTitle(textArg(args.title, who).trim());
  if (!title) who.refuse(PAGE.needName);
  if (title.length > 100) who.refuse(PAGE.reload);
  const at = startOf(args.start);
  if (at === null) who.refuse(PAGE.reload);
  const length = numberArg(args.length, found ? found.ends_at - found.starts_at : EVENT_LENGTH, 15 * MINUTE, DAY, who);
  let place = textArg(args.place, who).trim(), details = textArg(args.details, who).trim();
  const spots = args.spots === undefined ? null : numberArg(args.spots, 1, 1, 1_000, who);
  const scope = choice(args.scope, ["one", "all"] as const, who, "one");
  if (found) {
    const rule = ruleOf(found);
    if (scope === "all" && !rule) who.refuse(PAGE.noRepeat);
    if (scope === "all" && (rule?.kind !== "weekly" || rule.days.length !== 1)) who.refuse(PAGE.onlyThis);
    // The form shows the page's cleaned text: a field left as shown keeps the text as it was written (mentions, links, times).
    // An edited field keeps the markup the saved text had (restoreMarkup), and its line breaks.
    // A time reads longer on the page than in Discord's notation, so a saved text near the limit was shown cut: an edit
    // would lose its end. It is refused, never cut.
    const words: string[] = [], fits = (stored: string, most: number, lines = false) => { if (plain(stored, lines).length > most) who.refuse(PAGE.timesTooLong); };
    if (unchanged(title, found.title, 100)) title = found.title; else { fits(found.title, 100); title = restoreMarkup(found.title, title); words.push(typed(title, found.title)); }
    if (unchanged(place, found.place, 100)) place = found.place; else { fits(found.place, 100); place = restoreMarkup(found.place, place); words.push(typed(place, found.place)); }
    if (scope !== "all") {
      if (unchanged(details, found.details, 1_000, true)) details = found.details; else { fits(found.details, 1_000, true); details = restoreMarkup(found.details, details, true); words.push(typed(details, found.details)); }
    }
    // Mentions and links are longer than the words that stand for them: never cut what the host wrote.
    if (title.length > 100) who.refuse(PAGE.tooLong("title", 100));
    if (place.length > 100) who.refuse(PAGE.tooLong("place", 100));
    if (scope !== "all" && details.length > 1_000) who.refuse(PAGE.tooLong("details", 1_000));
    await checkEveryone(view, who, found.channel_id, ...words);
    const values: ChangeValues = { title, place, spots, ...(scope === "all" ? {} : { details }) };
    const moved = Math.floor(at / MINUTE) !== Math.floor(found.starts_at / MINUTE);
    if (moved) future(at, who);
    // The form drops seconds; saving the same minute must not move or ping a series.
    if (moved || length !== found.ends_at - found.starts_at) values.when = { at, zone: await core.timezone(guild), length };
    await changeEvent(ctx, core, found, values, scope === "all");
    return { done: PAGE.changed };
  }
  future(at, who);
  const repeat = choice(args.repeat, REPEATS, who, "once");
  if (args.days !== undefined && (!Array.isArray(args.days) || args.days.length > 7)) who.refuse(PAGE.reload);
  const days = ((args.days ?? []) as unknown[]).map(day => choice(day, DAYS, who));
  const settings = await core.settings(guild), zone = await core.timezone(guild);
  const channel = textArg(args.channel, who) || settings.eventChannel;
  if (!channel) who.refuse(PAGE.needChannel);
  memberArg(channel, who);
  // A new event's channel is one of the server's text or announcement channels (no threads), as /settings' picker lists them.
  if (channel !== settings.eventChannel && !(await listed(ctx.discord.listChannels(guild), who)).some(found => found.id === channel && (found.type === "text" || found.type === "announcement"))) who.refuse(PAGE.pickChannel);
  if (!await view.posts(channel)) who.refuse(PAGE.cantPost);
  await checkEveryone(view, who, channel, title, place, details);
  const remind = typeof args.reminder === "string" && Object.hasOwn(TEXT.remindChoices, args.reminder) ? args.reminder : settings.eventReminder;
  const when = buildWhen(at, repeat, days, length, zone);
  future(when.at, who);
  const result = await createEvent(ctx, core, guild, who.user, { title, place, details, spots, channel, home: channel, remind, when, role: null }, { fresh: true });
  if (!result.ok) {
    if (result.why === "tooMany") who.refuse(PAGE.tooMany);
    if (result.why === "check") who.refuse(checkWords(result.check));
    who.refuse(result.busy ? PAGE.busy : PAGE.postFailed);
  }
  return { done: PAGE.posted };
}

async function cancel(args: Args, who: PageCaller, ctx: Ctx, core: EventsCore) {
  const found = await foundEvent(args.event, who, ctx), what = choice(args.what, ["this", "all", "stop"] as const, who);
  notClosed(found, who);
  if (!await viewer(who, ctx).posts(found.channel_id)) who.refuse(PAGE.cantPost);
  if (what !== "this" && !found.rule) who.refuse(PAGE.noRepeat);
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and event_id = ? and status = 'going'", who.guild.id, found.id);
  await cancelEvent(ctx, core, found, what);
  return { done: what === "stop" ? PAGE.stopped : what === "all" ? PAGE.cancelledAll : count?.n ? PAGE.cancelledTold : PAGE.cancelled };
}

async function host(sent: Args, who: PageCaller, ctx: Ctx, core: EventsCore) {
  const args = named(sent);
  const found = await foundEvent(args.event, who, ctx), action = choice(args.action, ["ping", "resume", "repost", "answer"] as const, who);
  const guild = who.guild.id, view = viewer(who, ctx);
  if (action === "ping") {
    notClosed(found, who);
    const message = textArg(args.message, who).trim();
    if (!message || message.length > 1_500) who.refuse(PAGE.writeMessage);
    if (!await view.posts(found.channel_id)) who.refuse(PAGE.cantPost);
    await checkEveryone(view, who, found.channel_id, message);
    const result = await pingEvent(ctx, core, found, message);
    if (result.wait) who.refuse(PAGE.pingWait(Math.max(1, Math.ceil(result.wait / MINUTE))));
    if (!result.ok) who.refuse(PAGE.nobodyGoing);
    return { done: PAGE.pinged };
  }
  if (action === "resume") {
    if (!await viewer(who, ctx).posts(found.channel_id)) who.refuse(PAGE.cantPost);
    const said = await resumeEvent(ctx, core, guild, found.id);
    if (!said) who.refuse(PAGE.notPaused);
    if (said === TEXT.busyLater) return { done: PAGE.retrying };
    if (said.startsWith("✅ Event #")) return { done: PAGE.resumed };
    who.refuse(PAGE.resumeFailed);
  }
  if (action === "repost") {
    if (!await view.posts(found.channel_id)) who.refuse(PAGE.cantPost);
    if (found.card_gone !== 1) who.refuse(PAGE.cardUp);
    // A busy Discord queues this event's repost (the bot tries again itself): a second press would queue another. The
    // queue sets this event's own wait (repostEvent); a zero-length cooldown only asks, and never blocks another card.
    if (await core.cooldown(guild, String(found.id), "repost", 0)) who.refuse(PAGE.repostQueued);
    const said = await repostEvent(ctx, core, found);
    if (said === TEXT.cardBack) return { done: PAGE.cardBack };
    if (said === TEXT.busyLater) return { done: PAGE.retrying };
    who.refuse(PAGE.repostFailed);
  }
  notClosed(found, who);
  if (!await view.posts(found.channel_id)) who.refuse(PAGE.cantPost);
  const member = memberArg(args.member, who), status = choice(args.status, STATUSES, who, "going");
  const person = await core.member(guild, member);
  if (!person) who.refuse(PAGE.notMember);
  if (person.bot) who.refuse(PAGE.botMember);
  const name = nameOf(person.name), result = await answerEvent(ctx, core, found, member, name, status);
  // An unchanged answer has no `now`; read it again instead of guessing from the card's words.
  const [answer] = await ctx.sql.query<Pick<Rsvp, "status" | "at">>(
    "select status, at from events_rsvps where guild_id = ? and event_id = ? and user_id = ?", guild, found.id, member);
  const now = result.now ?? answer?.status;
  const done = !result.changed ? now === "waiting" ? PAGE.alreadyWaiting(name) : PAGE.alreadyGoing(name)
    : now === "waiting" ? PAGE.addedWaiting(name, await waitingNumber(ctx, guild, found.id, member, answer!.at))
      : now === "maybe" ? PAGE.addedMaybe(name) : now === "no" ? PAGE.addedNo(name) : PAGE.addedGoing(name);
  return { done: plain(done).slice(0, 200) };
}

async function signup(args: Args, who: PageCaller, ctx: Ctx, core: EventsCore) {
  const guild = who.guild.id, view = viewer(who, ctx), id = eventArg(args.event, who), status = choice(args.status, STATUSES, who);
  // The database first, with no Discord read: a missing event, and one that isn't announced (a paused series, no card yet,
  // ended or cancelled), refuse in the same words as one the caller can't see, below.
  const found = await getEvent(ctx, guild, id);
  if (!found || !announced(found)) who.refuse(PAGE.gone);
  // Everyone, managers too, needs to see the event's channel; a hidden member reads it as a missing event. One Discord read.
  // A manager is told what is missing: they see the event on the page, and can fix the permission.
  if (!await view.sees(found.channel_id)) who.refuse(await view.manager() ? PAGE.needView : PAGE.gone);
  // Only then the answer they already have, from the database, so someone who lost the channel learns nothing from it.
  const [mine] = await ctx.sql.query<Pick<Rsvp, "status" | "at">>("select status, at from events_rsvps where guild_id = ? and event_id = ? and user_id = ?", guild, found.id, who.user.id);
  if (mine) {
    if (status === "going" && mine.status === "going") return { done: plain(TEXT.already) };
    if (status === "going" && mine.status === "waiting") return { done: plain(TEXT.full.replace("{n}", String(await waitingNumber(ctx, guild, found.id, who.user.id, mine.at)))).slice(0, 200) };
    if (status === mine.status) return { done: status === "maybe" ? PAGE.alreadyMaybe : PAGE.alreadyNo };
  }
  // Only then the short wait and the timed-out check, so neither says an event exists. The wait reads the caller's own
  // answers (no rows of its own): this event's answer changed under 3 seconds ago, or any answer of theirs under 1.
  const [recent] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_rsvps where guild_id = ? and user_id = ? and at > ?", guild, who.user.id, Date.now() - 1_000);
  if ((mine && mine.at > Date.now() - 3_000) || recent?.n) who.refuse(PAGE.waitAnswer);
  if (((await core.member(guild, who.user.id))?.timedOutUntil ?? 0) > Date.now()) who.refuse(PAGE.timedOut);
  const result = await answerEvent(ctx, core, found, who.user.id, nameOf(who.user.name), status);
  return { done: plain(result.said).slice(0, 200) };
}

async function settings(sent: Args, who: PageCaller, ctx: Ctx, core: EventsCore) {
  const args = named(sent);
  const guild = who.guild.id, view = viewer(who, ctx);
  const eventChannel = textArg(args.event_channel, who) || null, alertChannel = textArg(args.alert_channel, who) || null;
  const reminder = args.reminder === undefined ? undefined : choice(args.reminder, Object.keys(TEXT.remindChoices), who);
  let zone: string | null = null;
  // "" is "Not set (UTC)": nothing to write.
  if (args.zone !== undefined && args.zone !== "") {
    try { zone = canonicalZone(textArg(args.zone, who)); } catch { who.refuse(PAGE.badZone); }
    if (!zone) who.refuse(PAGE.badZone);
  }
  // Every value is checked as /settings checks it, before any write.
  const checked: Record<string, unknown> = {};
  for (const [key, value] of [["eventChannel", eventChannel], ["alertChannel", alertChannel], ...(reminder === undefined ? [] : [["eventReminder", reminder]])] as const) {
    // The channels must be this server's (core.checkSettingIn), even from a picker Field: a bot can have these methods
    // without the page, and then nothing else checks a hand-made call's ids.
    const check = key === "eventReminder" ? core.checkSetting(key, value) : await listed(core.checkSettingIn(who.guild.id, key, value), who);
    if (!check.ok) who.refuse(plain(check.words).slice(0, 200));
    checked[key] = check.value;
  }
  const channels = [...new Set([eventChannel, alertChannel].filter((channel): channel is string => channel !== null))];
  for (const channel of channels) if (!await view.posts(channel)) who.refuse(PAGE.cantPost);
  // checkChannel writes only check state/timers, rolled back with a refusal; it never sends to Discord.
  for (const channel of channels) {
    const check = await checkChannel(ctx, core, guild, channel, true);
    if (!passes(check)) who.refuse(checkWords(check));
  }
  if (zone && zone !== await core.timezone(guild)) {
    try { await core.setGeneral(guild, "timezone", zone); } catch { who.refuse(PAGE.badZone); }
  }
  // Events has no settingsChanged of its own: /settings has nothing more to run after a write.
  for (const [key, value] of Object.entries(checked)) await core.setSetting(guild, key as keyof typeof SETTINGS, value as never);
  if (zone === "UTC") await ctx.kv.set(`events:utc:${guild}`, true);
  return { done: PAGE.saved };
}

// Closed schemas list only page fields. Ids used by DiscordLink and member pickers stay in their dedicated fields.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const eventId: JsonSchema = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const choicesOutput: JsonSchema = { type: "array", items: object({ label: string, value: string }) };
const overviewOutput: JsonSchema = object({
  plan_unset: boolean, ...fields(integer, "coming going waiting attention"), ...fields(string, "event_channel alert_channel reminder zone plan_line plan_zone plan_hint problem_line problem_channel"),
  reminder_choices: choicesOutput, zone_choices: choicesOutput,
  attention_rows: { type: "array", items: object({ id: integer, line: string, can_resume: boolean, can_repost: boolean }) },
}, ["coming", "going", "waiting", "attention", "event_channel", "alert_channel", "reminder", "zone", "plan_line", "plan_zone", "reminder_choices", "zone_choices", "attention_rows"]);
const eventOutput: JsonSchema = object({
  ...fields(integer, "id starts_at ends_at length spots going"),
  ...fields(string, "title start_iso place details spots_line repeat_line host_name channel_id message_id state_tag state_tone mine_tag mine_tone cancel_line zone zone_label"),
  ...fields(boolean, "can_going can_maybe can_no can_host can_edit can_cancel can_stop can_all can_call_off"),
}, ["id", "title", "starts_at", "ends_at", "start_iso", "length", "place", "details", "spots_line", "host_name", "channel_id", "going", "can_going", "can_maybe", "can_no"]);
const listOutput: JsonSchema = object({ rows: { type: "array", items: eventOutput }, total: integer, zone: string }, ["rows", "total"]);
const peopleOutput: JsonSchema = object({ rows: { type: "array", items: object({ ...fields(string, "id user_id name avatar status tone"), at: integer }) }, total: integer });
const doneOutput: JsonSchema = object({ done: string });
const planFields: Record<string, JsonSchema> = {
  title: { type: "string", maxLength: 100 }, events_start: string, events_length: { type: "integer", minimum: 15 * MINUTE, maximum: DAY },
  place: { type: "string", maxLength: 100 }, details: { type: "string", maxLength: 1_000 }, spots: { type: "integer", minimum: 1, maximum: 1_000 },
  repeat: oneOf(...REPEATS), events_days: { type: "array", items: oneOf(...DAYS), maxItems: 7 }, events_channel: string, reminder: string,
};
// An unfinished form can have out-of-range values; preview falls back without refusing them.
const previewInput: JsonSchema = object({ ...fields(string, "title events_start place details repeat events_channel reminder"),
  events_length: { type: "number" }, spots: { type: "number" }, events_days: { type: "array", items: string } }, []);
const cardButton = object({ ...fields(string, "type customId label style url"), disabled: boolean }, []);
const cardPart = object({ ...fields(string, "type content"), components: { type: "array", items: cardButton } }, []);
const previewOutput: JsonSchema = object({ layout: { type: "array", items: object({ type: string, accentColor: integer, components: { type: "array", items: cardPart } }, []) } });
const emptyList = { rows: [], total: 0 };
const method = (input: JsonSchema, run: typeof save, permissions: readonly CommandPermission[] = hosts) => ({ needs: permissions, input, output: doneOutput, run });

export const eventsUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, output: overviewOutput, empty: {
      coming: 0, going: 0, waiting: 0, attention: 0, attention_rows: [], event_channel: "", alert_channel: "", reminder: "30m",
      reminder_choices: reminderChoices, zone: "", zone_choices: [{ label: PAGE.notSet, value: "" }, ...zoneChoices("UTC")], plan_line: PAGE.planUnset, plan_unset: true, plan_zone: "UTC",
    } },
    list: { needs: [], run: list, output: listOutput, empty: emptyList, input: object({ view: oneOf("upcoming", "past"), show: oneOf("", "ended", "cancelled"),
      q: string, page: { type: "integer", minimum: 1, maximum: MAX_PAGE }, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["view"]) },
    people: { needs, run: people, output: peopleOutput, empty: emptyList, input: object({ event: eventId, page: { type: "integer", minimum: 1, maximum: MAX_PAGE }, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["event"]) },
    // preview returns eventCard unchanged: its container, with text, separator and a row of buttons.
    preview: { needs, run: preview, output: previewOutput, empty: { layout: [] }, input: previewInput },
  },
  methods: {
    save: method(object({ ...planFields, event: eventId, scope: oneOf("one", "all") }, ["title", "events_start"]), save),
    cancel: method(object({ event: eventId, what: oneOf("this", "all", "stop") }), cancel),
    host: method(object({ event: eventId, action: oneOf("ping", "resume", "repost", "answer"), message: { type: "string", maxLength: 1_500 },
      events_member: string, status: oneOf(...STATUSES) }, ["event", "action"]), host),
    signup: method(object({ event: eventId, status: oneOf(...STATUSES) }), signup, []),
    settings: method(object({ events_event_channel: string, events_alert_channel: string, reminder: string, zone: string }, []), settings, needs),
  },
};
