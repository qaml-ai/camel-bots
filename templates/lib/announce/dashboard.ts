// Announcements on the web. Reads stay in the selected server and never repair timers or check channels.
// Actions use the same functions as the Discord composer and cards, after fresh checks of the caller.
import type { CommandPermission, Ctx, Json, JsonSchema } from "camel-bots";
import { canonicalZone, classifyRefusal, errorText, fitText, isBusy, localDate, nextRepeat, zonedTime, type ModuleUi, type PageCaller, type Repeat, type When } from "../core/index.ts";
import { ZONES } from "../core/panel.ts";
import { EVERYONE, HOSTS, LIMITS, ROLE_PINGS, TEXT } from "./config.ts";
import { PAGE } from "./copy.ts";
import { SETTINGS, settingsChanged, pingRoleOf, type AnnounceCore } from "./settings.ts";
import { countRows, getRow, ruleOf, type PostRow } from "./store.ts";
import { createPost, pictureOK, validatePostTime, type PostRefusal } from "./composer.ts";
import { deletePost, pausePost, unpost, updatePost } from "./posts.ts";
import { postName, postNow, resumePost } from "./deliver.ts";
import { checkChannel, passes } from "./channels.ts";
import { describeRule, postMessage, shortRule, zoneName } from "./views.ts";

type Args = Record<string, unknown>;
type Row = Record<string, Json>;
const needs = ["manageServer"] as const;
const acts = ["manageServer", ...HOSTS] as const;
const DAY = 86_400_000;
const WHEN = ["now", "once", "daily", "weekdays", "weekly", "fortnightly", "monthly", "hours"] as const;
const HOURS = ["2", "3", "4", "6", "8", "12"] as const;
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
const bare = (text: string) => cleanText(text).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
/** One scan finds, in order: a web address (kept as it is, ids and all, so links survive), then each mention, time,
 * command or emoji, then a bare id. Everything but an address is shown in the page's own words. */
const MARKUP = /https?:\/\/[^\s<>]+|<@&\d+>|<@!?\d+>|<#\d+>|<t:-?\d+(?::[a-zA-Z])?>|<\/[^<>]*?:\d+>|<a?:[^:<>]+:\d+>|\b\d{15,}\b/g;
/** How the page shows a piece of markup, or null when it stays as it is. A time is its written date (UTC), a channel
 * `#…`, a role or person `@role` or `@user`, a command `/name`, an emoji `:name:`, an id "[an ID]". */
function shownAs(token: string): string | null {
  if (token.startsWith("http")) return null;
  if (token.startsWith("<@&")) return PAGE.role;
  if (token.startsWith("<@")) return PAGE.member;
  if (token.startsWith("<#")) return PAGE.channel;
  if (token.startsWith("<t:")) {
    const date = new Date(Number(token.slice(3).split(":")[0]!.replace(">", "")) * 1000);
    return Number.isNaN(date.getTime()) ? null : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
  if (token.startsWith("</")) return `/${token.slice(2, token.lastIndexOf(":"))}`;
  if (token.startsWith("<")) return `:${token.slice(token.indexOf(":") + 1, token.lastIndexOf(":"))}:`;
  return PAGE.hiddenId;
}
/** Page prose and editable defaults have no Discord notation or raw snowflakes (outside web addresses). */
const plain = (text: string) => bare(text).replace(MARKUP, token => shownAs(token) ?? token);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Edited words keep their markup. The stored text's page form and the submitted text share a start and an end, and
 * what each had in them goes back exactly where it was. Only in the edited middle does a token go back, and only where
 * its page form stands there as a whole word: the same kind in the order it had, as many times as it was there. A page
 * word never becomes markup anywhere else, and nothing is invented. */
function restoreMarkup(stored: string, submitted: string): string {
  const original = bare(stored);
  const found: { token: string; form: string; at: number }[] = [];
  let shown = "", last = 0;
  for (const match of original.matchAll(MARKUP)) {
    const form = shownAs(match[0]);
    shown += original.slice(last, match.index);
    last = match.index + match[0].length;
    if (form !== null) found.push({ token: match[0], form, at: shown.length });
    shown += form ?? match[0];
  }
  shown += original.slice(last);
  let head = 0;
  while (head < shown.length && head < submitted.length && shown[head] === submitted[head]) head++;
  let tail = 0;
  while (tail < shown.length - head && tail < submitted.length - head
    && shown[shown.length - 1 - tail] === submitted[submitted.length - 1 - tail]) tail++;
  const shift = submitted.length - shown.length, edit = submitted.length - tail;
  const put: { at: number; end: number; token: string }[] = [], middle = new Map<string, string[]>();
  for (const { token, form, at } of found) {
    if (at + form.length <= head) put.push({ at, end: at + form.length, token });
    else if (at >= shown.length - tail) put.push({ at: at + shift, end: at + form.length + shift, token });
    else middle.set(form, [...middle.get(form) ?? [], token]);
  }
  if (middle.size) {
    const forms = [...middle.keys()].sort((a, b) => b.length - a.length).map(escaped);
    const word = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${forms.join("|")})(?![\\p{L}\\p{N}_])`, "gu");
    word.lastIndex = head;
    for (let match = word.exec(submitted); match && match.index + match[0].length <= edit; match = word.exec(submitted)) {
      const token = middle.get(match[0])?.shift();
      if (token) put.push({ at: match.index, end: match.index + match[0].length, token });
    }
  }
  let out = "", from = 0;
  for (const { at, end, token } of put.sort((a, b) => a.at - b.at)) { out += submitted.slice(from, at) + token; from = end; }
  return out + submitted.slice(from);
}
const nameOf = (post: PostRow) => fitText(plain(postName(post)), 100) || PAGE.name;
const isGone = (error: unknown) => /10008|Unknown Message/.test(errorText(error));
const reason = (kind: string) => PAGE.reasons[kind] ?? PAGE.reasons.other!;
const choicesFor = (zone: string) => (ZONES.some(([value]) => value === zone) ? ZONES : [[zone, zoneName(zone)] as [string, string], ...ZONES])
  .map(([value, label]) => ({ value, label: bare(label) }));
const zoneFor = (zone: string) => canonicalZone(zone) ?? "UTC";
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}
function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.reload);
  return bare(value);
}
function bool(value: unknown, fallback: boolean, who: PageCaller): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") who.refuse(PAGE.reload);
  return value;
}
function postId(value: unknown, who: PageCaller): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) who.refuse(PAGE.gone);
  return value;
}
async function findPost(ctx: Ctx, who: PageCaller, value: unknown): Promise<PostRow> {
  const post = await getRow<PostRow>(ctx, "announce_posts", who.guild.id, postId(value, who));
  if (!post || post.state === "deleted") who.refuse(PAGE.gone);
  return post;
}
function pageOf(args: Args) {
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const page = whole(args.page) ? Math.min(args.page, 100_000) : 1;
  const limit = whole(args.limit) ? Math.min(args.limit, 25) : 25;
  return { limit, offset: (page - 1) * limit };
}
function dateWords(at: number, zone: string): string {
  // The local calendar date and wall clock use core's same zone helpers as repeat scheduling.
  const [year, month, day] = localDate(at, zone).split("-").map(Number);
  const midnight = zonedTime({ year: year!, month: month!, day: day!, hour: 0, minute: 0 }, zone);
  const date = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "long", day: "numeric" }).format(midnight);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(at);
  return PAGE.dateTime(date, time, zoneName(zone));
}
/** Older Discord composers can make intervals (every 3 days, every hour) the approved form cannot express.
 * Do not silently replace one with the form's daily or six-hour default when someone only edits the words. */
function formCanEdit(post: PostRow): boolean {
  const rule = ruleOf(post);
  return !rule || (rule.kind === "daily" ? (rule.every ?? 1) === 1
    : rule.kind === "hours" ? HOURS.includes(String(rule.every) as typeof HOURS[number]) : true);
}
function flags(post: PostRow, sent = false) {
  return {
    on: post.state === "scheduled",
    can_switch: !!post.rule && (post.state === "scheduled" || post.state === "paused"),
    can_edit: !sent && !post.code_key && post.state !== "sent" && formCanEdit(post),
    // A sent one-off's own button says "Post it again"; every other post says "Post it now".
    can_now: post.state !== "deleted" && post.state !== "sent", can_again: post.state === "sent", can_unsend: !!post.last_message_id, can_delete: post.state !== "deleted",
  };
}
function statusLine(post: PostRow): string {
  const state = post.state === "missed" ? PAGE.missed
    : post.reason ? reason(post.reason) : post.state === "paused" ? post.rule ? PAGE.off : PAGE.offOnce : "";
  return [state, post.code_key ? PAGE.codePost : !formCanEdit(post) ? PAGE.customSchedule : ""].filter(Boolean).join(" ");
}
async function postDetail(args: Args, who: PageCaller, ctx: Ctx): Promise<Row> {
  if (typeof args.post !== "number" || !Number.isSafeInteger(args.post) || args.post < 1) return {};
  const [post] = await ctx.sql.query<PostRow>(
    "select * from announce_posts where guild_id = ? and id = ? and state != 'deleted'", who.guild.id, args.post);
  if (!post) return {};
  const rule = ruleOf(post), zone = zoneFor(post.zone);
  return {
    title: plain(post.title).slice(0, 200), body: plain(post.body).slice(0, 3000),
    picture: bare(post.picture).slice(0, 500), channel_id: post.channel_id,
    ...(post.last_channel_id ? { last_channel_id: post.last_channel_id } : {}),
    ...(post.last_message_id ? { last_message_id: post.last_message_id } : {}),
    when: !rule ? "once" : rule.kind === "weekly" && rule.every === 2 ? "fortnightly" : rule.kind,
    ...(post.next_at !== null ? { at_iso: new Date(post.next_at).toISOString() } : {}),
    days: rule?.kind === "weekly" ? rule.days.map(String) : [], day: rule?.kind === "monthly" ? rule.day : 1,
    hours: rule?.kind === "hours" ? String(rule.every) : "6", time: rule && rule.kind !== "hours" ? rule.time : "09:00",
    zone, zone_choices: choicesFor(zone), ping_list: post.ping_list === 1, ping_role: post.ping_role === 1,
  };
}

function postWindowFields(post: PostRow) {
  const rule = ruleOf(post);
  // The post's own zone: its window shows and picks its time on that clock.
  return { channel_id: post.channel_id, status_line: statusLine(post), ...flags(post), zone: zoneFor(post.zone),
    ...(rule ? { repeat_line: fitText(PAGE.repeat(describeRule(rule), zoneName(zoneFor(post.zone))), 200) } : {}),
    // The line under the window's Next names that zone, only while Next shows.
    ...(post.state === "scheduled" && post.next_at !== null ? { next_at: post.next_at, zone_label: PAGE.zoneLabel(zoneName(zoneFor(post.zone))) } : {}) };
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) {
  const guild = who.guild.id, since = Date.now() - 30 * DAY;
  const settings = await core.settings(guild), zone = zoneFor(await core.timezone(guild));
  const scheduled = await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and state in ('scheduled', 'paused')", guild);
  const repeating = await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and state in ('scheduled', 'paused') and rule is not null", guild);
  const sent = await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and state != 'deleted' and last_at >= ?", guild, since);
  const ping_list = await countRows(ctx, "select count(*) as n from announce_people where guild_id = ? and pings = 1", guild);
  const waiting = await countRows(ctx, "select count(*) as n from announce_reminders where guild_id = ? and state = 'pending'", guild);
  const problems = await core.problems(guild);
  // Count a post only once even when its row is beyond the ten shown here.
  const postsWithoutProblem = await countRows(ctx,
    `select count(*) as n from announce_posts where guild_id = ?
     and (state in ('failed', 'missed') or (state = 'paused' and reason != ''))
     and ('post-' || id) not in (select value from json_each(?))`, guild, JSON.stringify(problems.map(row => row.purpose)));
  const attention = postsWithoutProblem + problems.length;
  const found = await ctx.sql.query<PostRow>(
    `select * from announce_posts where guild_id = ?
     and (state in ('failed', 'missed') or (state = 'paused' and reason != ''))
     order by updated_at desc, id desc limit 10`, guild);
  // The rows open the post window, so a post's row carries what that window shows (the data answer's add-only fields).
  const attention_rows: Array<Record<string, string | number | boolean>> = found.map(post => ({ ...postWindowFields(post), id: post.id, name: nameOf(post), reason_line: statusLine(post),
    can_resume: post.state === "paused" && !!post.rule, can_now: true }));
  const shown = new Set(found.map(post => `post-${post.id}`));
  // Core's problems (a channel the bot can't post in, say) are not posts: they have a List of their own that opens nothing.
  const problem_rows: Array<Record<string, string | number>> = [];
  for (const [index, row] of problems.entries()) {
    if (attention_rows.length + problem_rows.length === 10) break;
    if (shown.has(row.purpose)) continue;
    const name = row.purpose.startsWith("remind") ? PAGE.remindersLabel : row.purpose === "staff-alerts" ? PAGE.staffAlerts
      : /^posts?(-channel)?$/.test(row.purpose) ? PAGE.postsChannel : PAGE.name;
    problem_rows.push({ id: -(index + 1), name, reason_line: plain(row.text), ...(row.channel ? { channel: row.channel } : {}) });
  }
  const zoneSet = zone !== "UTC" || !!await ctx.kv.get(`announce:utc:${guild}`);
  // While the zone was never set the settings form starts on "Not set (UTC)", which writes nothing.
  const setup_zone = zoneSet ? zone : "", setup_zone_choices = zoneSet ? choicesFor(zone) : [{ value: "", label: PAGE.zoneNotSet }, ...choicesFor(zone)];
  return { scheduled, repeating, sent, ping_list, attention, attention_rows, problem_rows, problem_count: problem_rows.length,
    post_channel: settings.postChannel ?? "", alert_channel: settings.alertChannel ?? "", reminder_channel: settings.reminderChannel ?? "",
    style: settings.postStyle, color: settings.postColor, ping_list_on: settings.pingList, reminders_on: settings.reminders,
    reminders_hint: PAGE.reminders(settings.reminders, `/${core.command("remind")}`, waiting),
    zone, zone_choices: choicesFor(zone), setup_zone, setup_zone_choices, zone_line: zoneSet ? PAGE.zoneLine(zoneName(zone)) : PAGE.zoneUnset };
}

async function posts(args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) {
  const view = choice(args.view, ["coming", "sent"], who);
  const show = choice(args.show, ["all", "repeating", "once", "paused"], who, "all");
  const q = textArg(args.q, who).trim().slice(0, 100), coming = view === "coming";
  const { limit, offset } = pageOf(args);
  const guild = who.guild.id, search = like(q);
  const filters = [show, show, show, show, q, search, search];
  // Keep the total even when the requested page is empty. Only the page's posts need their words for postName.
  type Match = (PostRow | { id: null }) & { total: number };
  const found = coming ? await ctx.sql.query<Match>(
    `with matching as (
       select id, next_at from announce_posts where guild_id = ? and state in ('scheduled', 'paused', 'failed', 'missed')
       and (? = 'all' or (? = 'repeating' and rule is not null) or (? = 'once' and rule is null) or (? = 'paused' and state = 'paused'))
       and (? = '' or title like ? escape '\\' or body like ? escape '\\')
     )
     select p.*, tally.total from (select count(*) as total from matching) as tally
     left join (select id from matching order by next_at is null, next_at, id limit ? offset ?) as page on true
     left join announce_posts as p on p.guild_id = ? and p.id = page.id
     order by p.next_at is null, p.next_at, p.id`, guild, ...filters, limit, offset, guild)
    : await ctx.sql.query<Match>(
    `with matching as (
       select id, last_at from announce_posts where guild_id = ? and state != 'deleted' and last_at >= ?
       and (? = 'all' or (? = 'repeating' and rule is not null) or (? = 'once' and rule is null) or (? = 'paused' and state = 'paused'))
       and (? = '' or title like ? escape '\\' or body like ? escape '\\')
     )
     select p.*, tally.total from (select count(*) as total from matching) as tally
     left join (select id from matching order by last_at desc, id desc limit ? offset ?) as page on true
     left join announce_posts as p on p.guild_id = ? and p.id = page.id
     order by p.last_at desc, p.id desc`, guild, Date.now() - 30 * DAY, ...filters, limit, offset, guild);
  const rows: Row[] = [];
  for (const post of found) {
    if (post.id === null || post.state === "deleted") continue;
    const rule = ruleOf(post), zone = zoneFor(post.zone);
    const row: Row = { id: post.id, name: nameOf(post), channel_id: post.channel_id,
      repeat_line: rule ? fitText(PAGE.repeat(describeRule(rule), zoneName(zone)), 200) : "",
      ...(rule ? { repeat_short: fitText(shortRule(rule), 60) } : {}),
      // A one-off has no switch (it can't be resumed), so its tag says it is once.
      state: coming && post.state === "scheduled" && !rule ? PAGE.once : PAGE.state[post.state], tone: post.state === "failed" || post.state === "missed" || !!post.reason ? "danger" : post.state === "scheduled" ? "success" : "muted",
      status_line: statusLine(post), ...flags(post, !coming), zone,
    };
    if (post.state === "scheduled" && post.next_at !== null) Object.assign(row, { next_at: post.next_at, zone_label: PAGE.zoneLabel(zoneName(zone)) });
    if (!coming) {
      row.posts = post.posts;
      row.where = PAGE.where;
      if (post.last_at !== null) row.last_at = post.last_at;
      if (post.last_channel_id) row.last_channel_id = post.last_channel_id;
      if (post.last_message_id) row.last_message_id = post.last_message_id;
    }
    rows.push(row);
  }
  // The server's zone (UTC while it is unset, as the handlers use): staff read the table's times on that clock.
  return { rows, total: found[0]?.total ?? 0, zone: zoneFor(await core.timezone(guild)) };
}

/** The form builds a Repeat directly; the preview tolerates unfinished fields without inventing a saved time. */
function readWhen(args: Args, fallbackZone: string, now: number, who: PageCaller, old?: PostRow, strict = true): When | null {
  const invalid = (words: string): null => { if (strict) who.refuse(words); return null; };
  const mode = choice(args.when, WHEN, who, "now");
  if (mode === "now") return null;
  const zone = textArg(args.zone, who) || fallbackZone;
  if (!choicesFor(fallbackZone).some(entry => entry.value === zone) && zone !== old?.zone) return invalid(PAGE.pickZone);
  if (!canonicalZone(zone)) return invalid(PAGE.pickZone);
  let when: When;
  if (mode === "once") {
    const picked = textArg(args.announce_at, who);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/.test(picked)) return invalid(PAGE.pickAt);
    const at = Date.parse(picked);
    if (!Number.isFinite(at)) return invalid(PAGE.pickAt);
    when = { at, zone };
  } else {
    const previous = old && ruleOf(old);
    let repeat: Repeat;
    if (mode === "hours") {
      const hours = textArg(args.hours, who) || "6";
      if (!HOURS.includes(hours as typeof HOURS[number])) return invalid(Number(hours) < 1 ? PAGE.often : PAGE.pickHours);
      repeat = { kind: "hours", every: Number(hours), anchor: previous?.kind === "hours" && previous.every === Number(hours) ? previous.anchor : now };
    } else {
      const time = textArg(args.announce_time, who);
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return invalid(PAGE.pickTime);
      if (mode === "weekly" || mode === "fortnightly") {
        const days = args.announce_days;
        if (!Array.isArray(days) || !days.length || days.length > 7 || days.some(day => typeof day !== "string" || !/^[0-6]$/.test(day)) || new Set(days).size !== days.length) return invalid(PAGE.pickDays);
        const sorted = days.map(Number).sort((a, b) => a - b);
        // Every other week counts from the first time it goes out, as the Discord composer does. An edit keeps the old anchor.
        const anchor = previous?.kind === "weekly" && previous.every === 2 && previous.anchor !== undefined ? previous.anchor
          : nextRepeat({ kind: "weekly", days: sorted, time }, now, zone);
        repeat = { kind: "weekly", days: sorted, time, ...(mode === "fortnightly" ? { every: 2, anchor } : {}) };
      } else if (mode === "monthly") {
        const day = args.day ?? 1;
        if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 31) return invalid(PAGE.pickDay);
        repeat = { kind: "monthly", time, day };
      } else repeat = { kind: mode, time };
    }
    when = { repeat, zone, at: nextRepeat(repeat, now, zone) };
  }
  if (strict) {
    const bad = validatePostTime(when, now);
    if (bad) refusePost(bad, who);
  }
  return when;
}
function refusePost(result: PostRefusal, who: PageCaller): never {
  const words: Record<PostRefusal["kind"], string> = { picture: PAGE.badPicture, text: PAGE.badText,
    time: PAGE.pickAt, past: PAGE.past, far: PAGE.far, often: PAGE.often, limit: PAGE.full,
    channel: reason(result.problem ?? "other"), send: reason(result.problem ?? "other") };
  return who.refuse(words[result.kind]);
}

async function preview(args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) {
  const settings = await core.settings(who.guild.id);
  const old = args.post === undefined ? undefined : await getRow<PostRow>(ctx, "announce_posts", who.guild.id, postId(args.post, who));
  if (args.post !== undefined && (!old || old.state === "deleted")) return { card: { content: PAGE.previewGone } };
  const saved = !!old && Object.keys(args).every(key => key === "post");
  const zone = zoneFor(old?.zone ?? await core.timezone(who.guild.id));
  const when = saved ? null : readWhen(args, zone, Date.now(), who, old ?? undefined, false);
  const title = saved ? old!.title : textArg(args.title, who), body = saved ? old!.body : textArg(args.text, who);
  const picture = saved ? old!.picture : textArg(args.picture, who);
  const ping = saved ? old!.ping_list === 1 : bool(args.ping_list, !when?.repeat, who);
  return { card: postMessage({ title: plain(title).slice(0, 200), body: plain(body).slice(0, 3000),
    picture: pictureOK(picture) ? bare(picture).slice(0, 500) : "", variant: saved ? old!.variant : 0,
    zone: when?.zone ?? zone, style: settings.postStyle, color: settings.postColor, bell: settings.pingList && ping, preview: true,
  }, saved ? old!.next_at ?? Date.now() : when?.at ?? Date.now(), 1) };
}

/** These checks use the caller, never the bot's permissions; an unreadable channel grants nothing. The server check is
 * not here: a channel picked for a new post is checked against the server's listing in save (a saved post's own channel,
 * thread or not, is kept as it is), and a setting's by core.checkSettingIn. `viewOnly`: taking a message
 * down needs only View Channel. `unread` runs when the caller's read fails, to say why in better words (the channel
 * is gone, or the bot can't reach it); returning true there carries on without rights. */
async function channelRights(ctx: Ctx, who: PageCaller, channel: string, viewOnly = false, unread?: () => Promise<boolean | void>): Promise<readonly CommandPermission[]> {
  if (!/^\d{17,20}$/.test(channel)) who.refuse(PAGE.pickChannel);
  // Preview's people and channels are stand-ins, as they are in compose's who.can gate.
  if (who.preview) {
    if (!await (viewOnly ? who.can("view") : who.can("view", "send"))) who.refuse(viewOnly ? PAGE.channelSee : PAGE.channelRights);
    return await who.can("mentionEveryone") ? ["view", "send", "mentionEveryone"] : ["view", "send"];
  }
  let permissions;
  try { permissions = await ctx.discord.memberPermissions(who.guild.id, who.user.id, channel); }
  catch {
    if (unread && await unread()) return [];
    return who.refuse(PAGE.channelRead);
  }
  if (!permissions?.includes("view") || (!viewOnly && !permissions.includes("send"))) who.refuse(viewOnly ? PAGE.channelSee : PAGE.channelRights);
  return permissions;
}
/** core.checkSettingIn's listing of the server's channels, refused by Discord: words for the person, not a fault. A wait
 * (busy) is thrown, as core throws it. */
function inServer<T>(check: Promise<T>, who: PageCaller): Promise<T> {
  return check.catch(error => { if (isBusy(error)) throw error; return who.refuse(PAGE.channelRead); });
}
async function checkFresh(ctx: Ctx, core: AnnounceCore, who: PageCaller, channel: string): Promise<void> {
  const check = await checkChannel(ctx, core, who.guild.id, channel, true);
  if (!passes(check)) who.refuse(reason(check));
}
async function checkPings(ctx: Ctx, who: PageCaller, permissions: readonly CommandPermission[], words: string, role: string | null): Promise<void> {
  const mayMention = permissions.includes("mentionEveryone");
  if (EVERYONE && (/@(?:everyone|here)\b/.test(words) || role === who.guild.id) && !mayMention) who.refuse(PAGE.everyone);
  if (!ROLE_PINGS) return;
  const ids = [...new Set([...words.matchAll(/<@&(\d+)>/g)].map(match => match[1]!))];
  if (role && role !== who.guild.id && !ids.includes(role)) ids.push(role);
  // The everyone role follows EVERYONE, not mentionable; its id can appear as an explicit role mention too.
  if (ids.includes(who.guild.id) && EVERYONE && !mayMention) who.refuse(PAGE.everyone);
  const ordinary = ids.filter(id => id !== who.guild.id);
  if (!ordinary.length) return;
  let roles;
  try { roles = await ctx.discord.listRoles(who.guild.id); }
  catch { return who.refuse(PAGE.roleRead); }
  for (const id of ordinary) {
    const found = roles.find(entry => entry.id === id);
    if (!found) who.refuse(PAGE.roleGone);
    if (!found.mentionable && !mayMention) who.refuse(PAGE.roleRights);
  }
}

async function save(args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) {
  const old = args.post === undefined ? undefined : await findPost(ctx, who, args.post);
  if (old?.code_key) who.refuse(PAGE.codePost);
  if (old?.state === "sent") who.refuse(PAGE.sentEdit);
  if (old && !formCanEdit(old)) who.refuse(PAGE.customSchedule);
  // An old tab's edit form offered "Post it now": it must never end a repeat. Posting again is the act's "now".
  if (old && args.when === "now") who.refuse(PAGE.reload);
  const channel = textArg(args.announce_channel, who);
  let title = textArg(args.title, who), text = textArg(args.text, who);
  // An unchanged plain default must not silently erase a saved mention's source notation.
  // The form shows the page text cut as postDetail cuts it, so compare against that.
  const typed = { title: title.length, text: text.length };
  // A time reads longer on the page than in Discord's notation, so saved words near the limit were shown cut: an edit
  // would lose their end. It is refused, never cut.
  const fits = (stored: string, most: number) => { if (plain(stored).length > most) who.refuse(PAGE.timesTooLong); };
  if (old && title === plain(old.title).slice(0, 200)) title = bare(old.title);
  else if (old) { fits(old.title, 200); title = restoreMarkup(old.title, title); }
  if (old && text === plain(old.body).slice(0, 3000)) text = bare(old.body);
  else if (old) { fits(old.body, 3000); text = restoreMarkup(old.body, text); }
  // The page counted its own words; with the mentions and times put back the text can be longer. Say so, never cut it.
  if (typed.text <= 3000 && text.length > 3000) who.refuse(PAGE.restoredLongText);
  if (typed.title <= 200 && title.length > 200) who.refuse(PAGE.restoredLongTitle);
  const picture = textArg(args.picture, who).trim();
  if (!text.trim() || text.length > 3000) who.refuse(PAGE.badText);
  if (title.length > 200) who.refuse(PAGE.longTitle);
  if (picture.length > 500) who.refuse(PAGE.longPicture);
  if (!pictureOK(picture)) who.refuse(PAGE.badPicture);
  const zone = zoneFor(old?.zone ?? await core.timezone(who.guild.id));
  const when = readWhen(args, zone, Date.now(), who, old);
  const settings = await core.settings(who.guild.id);
  const ping = bool(args.ping_list, old ? old.ping_list === 1 : !when?.repeat, who);
  const role = bool(args.ping_role, old ? old.ping_role === 1 : !when?.repeat, who);
  if (old && !["scheduled", "paused"].includes(old.state) && when &&
    await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and state in ('scheduled', 'paused')", who.guild.id) >= LIMITS.posts) who.refuse(PAGE.full);
  // A channel picked now must be one the server lists (text or announcement), so a thread or another server's id is refused here
  // even from a hand-made call. A saved post's own channel is kept as it is: it may be a thread (round 2's N1).
  if (/^\d{17,20}$/.test(channel) && (!old || channel !== old.channel_id)) {
    const listed = await inServer(core.checkSettingIn(who.guild.id, "postChannel", channel), who);
    if (!listed.ok || listed.value !== channel) who.refuse(PAGE.otherServer);
  }
  const permissions = await channelRights(ctx, who, channel);
  await checkPings(ctx, who, permissions, `${title}\n${text}`, role ? pingRoleOf(settings) : null);
  await checkFresh(ctx, core, who, channel);
  if (!old) {
    const result = await createPost(ctx, core, who.guild.id, who.user.id, { channel, title, text, picture, when, zone, ping_list: ping, ping_role: role });
    if (!result.ok) refusePost(result, who);
    if (result.kind === "queued") who.refuse(PAGE.retryBusy);
    return { done: result.kind === "posted" ? PAGE.posted : PAGE.scheduled(dateWords(result.at, when?.zone ?? zone)) };
  }
  // Failed/missed posts get a new schedule; paused repeats stay off when edited. Refusing an immediate send
  // rolls back the edit, its timer change and any retry postNow prepared.
  const state = when ? old.state === "paused" && !!when.repeat ? "paused" : "scheduled" : "paused";
  await updatePost(ctx, core, old, { channel_id: channel, title, body: text, picture,
    ping_list: settings.pingList && ping ? 1 : 0, ping_role: pingRoleOf(settings) && role ? 1 : 0,
    state, updated_at: Date.now(), updated_by: who.user.id }, when ?? { at: Date.now(), zone });
  if (!when) return sendNow(await findPost(ctx, who, old.id), ctx, core, who);
  return { done: PAGE.saved };
}
async function sendNow(post: PostRow, ctx: Ctx, core: AnnounceCore, who: PageCaller) {
  const result = await postNow(ctx, core, post);
  if (result.ok) return { done: PAGE.posted };
  if (result.problem === "busy") who.refuse(PAGE.retryBusy);
  return who.refuse(reason(result.problem));
}

async function act(args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) {
  const what = choice(args.what, ["on", "resume", "now", "delete", "unsend"], who);
  const post = await findPost(ctx, who, args.post);
  if (what === "delete") { await deletePost(ctx, core, post); return { done: PAGE.deleted }; }
  if (what === "unsend") {
    if (!post.last_message_id) who.refuse(PAGE.noMessage);
    const where = post.last_channel_id ?? post.channel_id;
    // The caller must see the channel. One the bot can't reach (deleted, removed, hidden) can't show the caller anything:
    // unpost clears or answers it as the card does. A busy check asks to try again.
    await channelRights(ctx, who, where, true, async () => {
      const check = await checkChannel(ctx, core, who.guild.id, where, true);
      if (check === "busy") who.refuse(reason("busy"));
      return !passes(check);
    });
    // A message that is already gone is cleared as the card clears it, and said so.
    let gone = false;
    const probe: Ctx = { ...ctx, discord: { ...ctx.discord, async delete(id, channel) {
      try { await ctx.discord.delete(id, channel); }
      catch (error) { gone = isGone(error); throw error; }
    } } };
    const result = await unpost(probe, core, post);
    if (result === TEXT.busyLater) who.refuse(PAGE.retryBusy);
    if (result !== TEXT.deleted) who.refuse(reason("other"));
    return { done: gone ? PAGE.alreadyDeleted : PAGE.deleted };
  }
  if (what === "on" && args.on === undefined) who.refuse(PAGE.reload);
  const on = what === "on" ? bool(args.on, false, who) : true;
  if (!on) {
    if (post.state !== "scheduled") who.refuse(PAGE.alreadyOff);
    await pausePost(ctx, core, post, { updated_at: Date.now(), updated_by: who.user.id });
    return { done: post.rule ? PAGE.off : PAGE.offOnce };
  }
  if (what !== "now") {
    if (post.state === "scheduled") who.refuse(PAGE.alreadyOn);
    if (post.state !== "paused" || !post.rule) who.refuse(PAGE.notRepeating);
  }
  const permissions = await channelRights(ctx, who, post.channel_id, false, () => checkFresh(ctx, core, who, post.channel_id));
  const settings = await core.settings(who.guild.id);
  await checkPings(ctx, who, permissions, `${post.title}\n${post.body}`, post.ping_role ? pingRoleOf(settings) : null);
  if (what === "now") { await checkFresh(ctx, core, who, post.channel_id); return sendNow(post, ctx, core, who); }
  // resumePost checks the bot's channel afresh itself and handles its timer and failure bookkeeping.
  const result = await resumePost(ctx, core, post);
  if (!result.ok) {
    if (result.text === TEXT.checkRetry.replace("{channel}", `<#${post.channel_id}>`)) who.refuse(reason("busy"));
    const fresh = await findPost(ctx, who, post.id);
    who.refuse(reason(fresh.reason || "other"));
  }
  const fresh = await findPost(ctx, who, post.id);
  return { done: PAGE.resumed(dateWords(fresh.next_at!, zoneFor(fresh.zone))) };
}

/** Discord can't roll back a delivered message. A page send makes the announcement its only Discord write.
 * sendPost already queues all remaining ping lines on busy; alert edits use announceJob's closed-alert job.
 * Of the alert edits only a busy one refuses (the rest are best effort, as on the card); a gone sent message is unpost's to clear. */
function postAction(run: typeof save) {
  return async (args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) => {
    const sending = args.when === "now" || args.what === "now";
    const alertEdits: Parameters<Ctx["discord"]["edit"]>[] = [];
    let refused: string | undefined;
    const failure = (error: unknown) => isBusy(error) || classifyRefusal(errorText(error)) === "busy" ? PAGE.retryBusy : reason("other");
    const discord: Ctx["discord"] = { ...ctx.discord,
      async edit(...args) {
        if (sending) {
          alertEdits.push(args);
          return;
        }
        // Only a busy edit stops the action. Any other failure is best effort, as closeAlert is in Discord.
        try { await ctx.discord.edit(...args); }
        catch (error) {
          if (failure(error) === PAGE.retryBusy) refused = PAGE.retryBusy;
          throw error;
        }
      },
      async delete(id, channel) {
        try { await ctx.discord.delete(id, channel); }
        catch (error) {
          // A message that is already gone is unpost's to clear (act says so).
          if (!isGone(error)) refused = failure(error);
          throw error;
        }
      },
    };
    let delivered = false;
    const delivery: AnnounceCore = { ...core, async post(to, message) {
      // Hand the follow-up pings to sendPost's queue path. No Discord call for them in the page transaction.
      if (delivered) return { ok: false, problem: "busy", text: PAGE.retryBusy };
      try {
        const result = await core.post(to, message);
        delivered = result.ok;
        return result;
      }
      catch (error) { return who.refuse(failure(error)); }
    } };
    const result = await run(args, who, { ...ctx, discord }, delivery);
    if (refused) who.refuse(refused);
    if (alertEdits.length) await core.queue.add(who.guild.id, "edit-alert",
      alertEdits.map(([id, message, channel]) => ({ id, message, channel, post: args.post, closed: true })), "send");
    return result;
  };
}

async function settings(args: Args, who: PageCaller, ctx: Ctx, core: AnnounceCore) {
  const key = choice(args.key, ["pingList", "reminders", "form"], who), guild = who.guild.id;
  const writes: Array<[keyof typeof SETTINGS, unknown]> = [];
  let zone: string | undefined;
  if (key === "form") {
    for (const [field, setting] of [["announce_post_channel", "postChannel"], ["announce_alert_channel", "alertChannel"], ["announce_reminder_channel", "reminderChannel"]] as const) {
      if (args[field] !== undefined) writes.push([setting, args[field] === "" ? null : args[field]]);
    }
    if (args.style !== undefined) writes.push(["postStyle", args.style]);
    if (args.announce_color !== undefined) writes.push(["postColor", args.announce_color]);
    zone = args.zone === undefined ? undefined : textArg(args.zone, who);
    if (zone) {
      const current = zoneFor(await core.timezone(guild));
      if (!choicesFor(current).some(entry => entry.value === zone)) who.refuse(PAGE.pickZone);
      // Only a real change is written. While the zone was never set, "UTC" is a choice and "" is not choosing.
      const set = current !== "UTC" || !!await ctx.kv.get(`announce:utc:${guild}`);
      if (zone === current && set) zone = undefined;
    } else zone = undefined;
  } else {
    if (args.on === undefined) who.refuse(PAGE.reload);
    writes.push([key, args.on]);
  }
  for (const [key, value] of writes) {
    // A channel or role setting must be this server's (core.checkSettingIn), even from a picker Field: a bot can have
    // these methods without the page, and then nothing else checks a hand-made call's ids.
    const kind = SETTINGS[key].kind as string;
    const check = ["channel", "channels", "role", "roles"].includes(kind) ? await inServer(core.checkSettingIn(guild, key, value), who) : core.checkSetting(key, value);
    if (!check.ok) who.refuse(check.words);
    if (SETTINGS[key].kind === "channel" && typeof check.value === "string") {
      await channelRights(ctx, who, check.value);
      await checkFresh(ctx, core, who, check.value);
    }
    await core.setSetting(guild, key, check.value);
  }
  await settingsChanged(guild, writes.map(([setting]) => setting), ctx, core);
  if (zone !== undefined) {
    await core.setGeneral(guild, "timezone", zone);
    if (zone === "UTC") await ctx.kv.set(`announce:utc:${guild}`, true);
  }
  return { done: PAGE.saved };
}

// Closed, explicitly typed schemas keep typechecking small. Optional fields are omitted, never null.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const array = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const oneOf = (...values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const choices: JsonSchema = array(object({ label: string, value: string }));
const id: JsonSchema = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const attentionRow: JsonSchema = object({ id: integer, name: string, reason_line: string, channel: string, can_resume: boolean, can_now: boolean,
  ...fields(string, "channel_id status_line repeat_line zone zone_label"), ...fields(boolean, "on can_switch can_edit can_again can_unsend can_delete"), next_at: number }, ["id", "name", "reason_line", "can_resume", "can_now"]);
const problemRow: JsonSchema = object({ id: integer, name: string, reason_line: string, channel: string }, ["id", "name", "reason_line"]);
const overviewOutput: JsonSchema = object({ ...fields(integer, "scheduled repeating sent ping_list attention color problem_count"), attention_rows: array(attentionRow), problem_rows: array(problemRow),
  ...fields(string, "post_channel alert_channel reminder_channel style reminders_hint zone setup_zone zone_line"), zone_choices: choices, setup_zone_choices: choices,
  ...fields(boolean, "ping_list_on reminders_on") });
const postRow: JsonSchema = object({ id, ...fields(string, "name channel_id repeat_line repeat_short state tone status_line last_channel_id last_message_id where zone zone_label"),
  ...fields(boolean, "on can_switch can_edit can_now can_again can_unsend can_delete"), ...fields(number, "next_at last_at"), posts: integer,
}, ["id", "name", "channel_id", "repeat_line", "state", "tone", "status_line", "on", "can_switch", "can_edit", "can_now", "can_again", "can_unsend", "can_delete"]);
const postOutput: JsonSchema = object({ ...fields(string, "title picture channel_id when at_iso hours time zone last_channel_id last_message_id"),
  body: { type: "string", maxLength: 3000 }, day: integer, days: array(string), zone_choices: choices, ping_list: boolean, ping_role: boolean,
}, []);
// postMessage emits either a container with text, a gallery and button rows, or plain content and an image embed.
const buttonSchema: JsonSchema = object({ type: oneOf("button"), customId: string, label: string, style: string });
const buttonRow: JsonSchema = object({ type: oneOf("row"), components: array(buttonSchema) });
const component: JsonSchema = object({ type: oneOf("text", "gallery", "row"), content: string,
  items: array(object({ url: string })), components: array(buttonSchema) }, ["type"]);
const card: JsonSchema = object({ content: string, components: array(buttonRow),
  embeds: array(object({ image: object({ url: string }) })),
  layout: array(object({ type: oneOf("container"), accentColor: integer, components: array(component) })),
}, []);
const previewOutput: JsonSchema = object({ card });
const formFields: Record<string, JsonSchema> = {
  post: id, announce_channel: string, title: { type: "string", maxLength: 200 }, text: { type: "string", maxLength: 3000 },
  picture: { type: "string", maxLength: 500 }, when: oneOf(...WHEN), announce_at: string,
  announce_days: { type: "array", items: oneOf("0", "1", "2", "3", "4", "5", "6"), maxItems: 7 },
  day: integer, hours: string, announce_time: string, zone: string, ping_list: boolean, ping_role: boolean,
};
const postsInput: JsonSchema = object({ view: oneOf("coming", "sent"), show: oneOf("all", "repeating", "once", "paused"), q: string,
  page: { type: "integer", minimum: 1, maximum: 100_000 }, limit: integer }, ["view"]);
const saveInput: JsonSchema = object(formFields, ["announce_channel", "text", "when"]);
const previewInput: JsonSchema = object(formFields, []);
const actInput: JsonSchema = object({ post: id, what: oneOf("on", "resume", "now", "delete", "unsend"), on: boolean }, ["post", "what"]);
const settingsInput: JsonSchema = object({ key: oneOf("pingList", "reminders", "form"), on: boolean,
  ...fields(string, "announce_post_channel announce_alert_channel announce_reminder_channel zone"), style: oneOf("card", "plain"),
  announce_color: { type: "integer", minimum: 0, maximum: 0xffffff } }, ["key"]);
const done: JsonSchema = object({ done: string });

export const announceUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, input: object({}), output: overviewOutput, run: overview,
      empty: { scheduled: 0, repeating: 0, sent: 0, ping_list: 0, attention: 0, attention_rows: [], problem_rows: [], problem_count: 0, post_channel: "", alert_channel: "", reminder_channel: "",
        style: SETTINGS.postStyle.default, color: SETTINGS.postColor.default, ping_list_on: SETTINGS.pingList.default, reminders_on: SETTINGS.reminders.default,
        reminders_hint: PAGE.reminders(true, "/remind", 0), zone: "UTC", zone_choices: choicesFor("UTC"), setup_zone: "", setup_zone_choices: [{ value: "", label: PAGE.zoneNotSet }, ...choicesFor("UTC")], zone_line: PAGE.zoneUnset } },
    posts: { needs, input: postsInput, output: object({ rows: array(postRow), total: integer, zone: string }, ["rows", "total"]), empty: { rows: [], total: 0 }, run: posts },
    post: { needs, input: object({ post: integer }), output: postOutput, empty: {}, run: postDetail },
    preview: { needs, input: previewInput, output: previewOutput, empty: { card: { content: "" } }, run: preview },
  },
  methods: {
    save: { needs: acts, input: saveInput, output: done, run: postAction(save) },
    act: { needs: acts, input: actInput, output: done, run: postAction(act) },
    settings: { needs: acts, input: settingsInput, output: done, run: settings },
  },
};
