// Verification's dashboard reads and actions (page.tsx). Reads stay in this server and change nothing; actions call the
// same plain functions as the cards (staff.ts), which check the person again. The page's words are PAGE in config.ts.
// Every handler needs Manage Server, so a manager's reads ask Discord nothing; each press asks Discord fresh.
import type { Ctx, Json, JsonSchema, SqlValue } from "camel-bots";
import { fitText, isBusy, type ModuleUi, type PageCaller } from "../core/index.ts";
import { CHANNELS, DAY, GAME, KICKS, PAGE, RAID_WINDOW_MS, TEXT, denyAllReason } from "./config.ts";
import { SETTINGS, hiddenKeys, type VerificationCore, type VerificationSettings } from "./settings.ts";
import { isVerified } from "./check.ts";
import { robloxApi, robloxLine } from "./roblox.ts";
import { overlapOf, panelMode, roleProblem, settingsChanged } from "./setup.ts";
import { approve, deny, denyAll, postPanelAgain, raidEnd, raidKeep, raidOn, removeVerification, resetRecord, unlinkMinecraft, verifyNow, type Result } from "./staff.ts";
import { countEvents, getLink, getMember, getServer, signalsOf, type EventKind, type Member } from "./store.ts";
import { bare, madeAt, pageWords as words, panelCard, parseList, plain, sentence, span } from "./views.ts";

type Args = Record<string, unknown>;
const needs = ["manageServer"] as const;
const MINUTE = 60_000;
/** "5 minutes ago", or "just now" under a minute (span never says less than a minute). */
const ago = (ms: number) => PAGE.ago(ms < MINUTE ? null : span(ms));
type Row = Record<string, string | number | boolean>;
const raidReason = (text: string) => words(plain(text).replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/^[ \t]*(?:#{1,6}|-#|>)\s+/gm, "").replace(/[*_~|]/g, "")).trim();

function pageOf(args: Args) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  // 25 rows at most: a page of Waiting's answers, reasons and signals stays under the 64,000-character result.
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, 25);
  return { limit, offset: (page - 1) * limit };
}

function choiceArg<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.refusal.reload);
  return value as T;
}

function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.refusal.reload);
  return value;
}

function memberArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.refusal.reload);
  return value;
}

const search = (args: Args, who: PageCaller) => textArg(args.q, who).trim().slice(0, 100);
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

function viewer(who: PageCaller) {
  let staff: Promise<boolean> | undefined, kick: Promise<boolean> | undefined;
  const isStaff = () => staff ??= who.can("manageServer").catch(() => false);
  return { staff: isStaff, may: (p: "kick") => kick ??= isStaff().then(ok => ok && who.can("manageServer", p)).catch(() => false) };
}

function avatarOf(id: string, stored: string): string {
  return stored.startsWith("https://cdn.discordapp.com/") ? bare(stored)
    : `https://cdn.discordapp.com/embed/avatars/${/^\d{1,20}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
}

function rowOf(row: { user_id: string; name: string | null; avatar: string | null; at: number }): Row {
  return { id: row.user_id, user_id: row.user_id, name: plain(row.name ?? "") || PAGE.unknown, avatar: avatarOf(row.user_id, row.avatar ?? ""), at: row.at };
}

/** Resolve mentions from this server's stored names in one read, without asking Discord. */
async function reasonsOf(ctx: Ctx, guild: string, texts: readonly string[]) {
  const ids = [...new Set(texts.flatMap(text => [...bare(text).matchAll(/<@!?(\d+)>/g)].map(match => match[1]!)))];
  const rows = ids.length ? await ctx.sql.query<{ user_id: string; name: string }>(
    "select user_id, name from verification_members where guild_id = ? and user_id in (select value from json_each(?))", guild, JSON.stringify(ids)) : [];
  const names = new Map(rows.map(row => [row.user_id, plain(row.name) || PAGE.someone]));
  return (text: string) => plain(bare(text).replace(/<@!?(\d+)>/g, (_, id: string) => names.get(id) ?? PAGE.someone));
}

/** Each signal a sentence of its own: "Answered quickly. No profile picture." */
const signalsLine = (signals: string, clean: (text: string) => string) => parseList(signals).map(clean).filter(Boolean).map(sentence).join(". ");

/** An account's age: span's words, but months from 60 days to a year ("11 months", not "359 days"), then years ("1 year"). */
function age(ms: number): string {
  if (ms >= 365 * DAY) { const years = Math.floor(ms / (365 * DAY)); return `${years} ${years === 1 ? "year" : "years"}`; }
  return ms >= 60 * DAY ? `${Math.floor(ms / (30 * DAY))} months` : span(ms);
}

/** Deny's window when the bot won't remove them too: without KICKS, how to do it; with it, the permission it needs. */
const removeLine = (core: VerificationCore) => (KICKS ? PAGE.missing.kick : PAGE.removeHow(!!core.module("moderation")));

/** A few staff names at most; a failed read uses the same words as a missing member. */
function staffNames(core: VerificationCore, who: PageCaller, most = 5) {
  const names = new Map<string, Promise<string>>();
  return (id: string): Promise<string> => {
    if (id === who.user.id) return Promise.resolve(PAGE.you);
    if (!id) return Promise.resolve(PAGE.staffMember);
    if (!names.has(id) && names.size < most) names.set(id, core.member(who.guild.id, id).then(member => plain(member?.name ?? "") || PAGE.staffMember).catch(error => {
      if (isBusy(error)) throw error;
      return PAGE.staffMember;
    }));
    return names.get(id) ?? Promise.resolve(PAGE.staffMember);
  };
}

async function memberNow(core: VerificationCore, who: PageCaller, id: string) {
  try { return await core.member(who.guild.id, id); }
  catch (error) { if (isBusy(error)) throw error; who.refuse(PAGE.refusal.busy); }
}

function pageWords(who: PageCaller, result: Result) {
  if (!result.ok) who.refuse(result.page);
  return { done: result.page };
}

// ── Reads ──

/**
 * The tiles, the raid box or the quiet box, the chart, the settings the Settings tab's fields start on, and the flags
 * that show a bot's own settings sets. With `part: "panel"` (the panel Form's own arg, which its live preview sends
 * with `panelMessage` as typed), only `panel`: the Verify panel as panelCard draws it.
 */
async function overview(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  const guild = who.guild.id, now = Date.now(), settings = await core.settings(guild);
  if (args.part !== undefined) {
    choiceArg(args.part, ["panel"], who);
    const server = await ctx.discord.getServer(guild).catch(error => {
      if (isBusy(error)) throw error;
      return { name: who.guild.name, icon: null };
    });
    return { panel: panelCard({ ...settings, panelMessage: words(args.panelMessage == null ? settings.panelMessage : textArg(args.panelMessage, who)) },
      { name: words(server.name), icon: server.icon }, panelMode(core, settings), !!core.module("tickets")) };
  }
  const staff = await viewer(who).staff(), server = await getServer(ctx, guild), raid = await core.raid.get(guild);
  const setUp = !!(settings.verifiedRole && server?.panel_message && server.panel_channel);
  const [wait] = await ctx.sql.query<{ n: number; oldest: number | null; newest: number | null }>(
    "select count(*) as n, min(at) as oldest, max(at) as newest from verification_members where guild_id = ? and status = 'pending'", guild);
  const waiting = wait?.n ?? 0;
  const passed = (await countEvents(ctx, guild, "pass", now - DAY)).people;
  const missed = (await countEvents(ctx, guild, "miss", now - DAY)).people;
  const [unfinished] = await ctx.sql.query<{ n: number }>("select count(*) as n from verification_members where guild_id = ? and status = 'started' and at > ?", guild, now - DAY);
  const [never] = await ctx.sql.query<{ n: number }>(
    `select count(distinct e.user_id) as n from verification_events e where e.guild_id = ? and e.kind = 'join' and e.at > ?
      and not exists (select 1 from verification_members m where m.guild_id = ? and m.user_id = e.user_id)`, guild, now - 7 * DAY, guild);
  const midnight = Math.floor(now / DAY) * DAY, first = midnight - 13 * DAY;
  const counts = await ctx.sql.query<{ day: number; kind: EventKind; n: number }>(
    `select cast(at / ? as integer) as day, kind, count(distinct user_id) as n from verification_events
      where guild_id = ? and kind in ('pass', 'staff', 'miss') and at >= ? and at < ? group by day, kind`, DAY, guild, first, midnight + DAY);
  const days = Array.from({ length: 14 }, (_, i) => {
    const at = first + i * DAY, day = at / DAY;
    const count = (kind: EventKind) => counts.find(row => row.day === day && row.kind === kind)?.n ?? 0;
    return { day: new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }), passed: count("pass"), waited: count("staff"), missed: count("miss") };
  });
  const staffRoles = await core.staffRoles(guild), initial = fieldsOf(settings, hiddenKeys(core), staffRoles);
  const clean = raid ? await reasonsOf(ctx, guild, [raid.reason]) : plain;
  // The module's own problems, as /settings shows them, newest first, with the row's channel id shown beside them as
  // Discord shows a channel. A refused post is said in the page's own words by its kind, never Discord's or the host's
  // (core's join the channel with a colon). The module's own problems (core.problem: kind "other", and "raid" without
  // a channel, as its post refusals always have one) keep their own words, as core makes them plain ("the role"),
  // except the two that point at the page: the panel's (Post the Verify button again) and staff roles' (Settings).
  const problems = (await core.problems(guild)).slice(0, 3).map(problem => {
    const own = problem.kind === "other" && OWN_PROBLEMS.includes(problem.purpose) && (problem.purpose !== "raid" || !problem.channel);
    const overlap = problem.purpose === "staff-roles" ? overlapOf(settings, staffRoles) : null;
    const text = !own ? PAGE.problemKind[problem.kind] ?? PAGE.problemPost
      : problem.purpose === "panel" ? PAGE.problemPanel(core.command("setup"))
      : overlap ? PAGE.problemStaff(TEXT.overlap[overlap]) : plain(problem.text);
    return { id: problem.purpose, text, at: problem.at, ...(problem.channel ? { channel: problem.channel } : {}) };
  }).filter(problem => problem.text);
  // Not set up: never (the first panel sets started_at), or a server set up before that lost its Verified role or panel.
  const setupLine = setUp ? null : !server?.started_at ? PAGE.setup(core.command("setup"))
    : !settings.verifiedRole ? PAGE.stopped.role(core.command("setup")) : PAGE.stopped.panel(core.command("setup"));
  return {
    waiting, passed, missed, unfinished: unfinished?.n ?? 0, set_up: setUp, ...(setupLine ? { setup_line: setupLine } : {}),
    ...(setUp ? { panel_channel: server!.panel_channel! } : {}),
    ...(waiting ? { oldest_line: PAGE.oldest(span(now - wait!.oldest!)), newest_wait_at: wait!.newest!, deny_all_title: PAGE.denyAllTitle(waiting), deny_all_line: PAGE.denyAllLine(denyAllReason(!!raid)) } : {}),
    ...(waiting >= 2 && !raid && staff ? { deny_all_label: PAGE.denyAllLabel(waiting) } : {}),
    help_line: PAGE.help(core.command("pending"), core.command("lookup")), ...((never?.n ?? 0) > 0 ? { never_line: PAGE.never(never!.n) } : {}),
    ...(problems.length ? { problems } : {}),
    ...(raid ? { raid: { started_line: PAGE.raidStarted(ago(now - raid.since), raidReason(clean(raid.reason))), mode_line: TEXT.raidChanges[settings.raidMode], ends_line: PAGE.raidEnds(span(raid.until - now)),
      ...(waiting > 0 && staff ? { deny_all_label: PAGE.denyAllLabel(waiting) } : {}) } }
      : { quiet: quietOf(settings, (await countEvents(ctx, guild, "start", now - RAID_WINDOW_MS)).young, staff) }),
    days, active: days.some(day => day.passed || day.waited || day.missed), settings: initial,
    welcome_on: !!core.module("welcome"), roblox_on: !!robloxApi(core), minecraft_on: GAME === "minecraft", kicks_on: KICKS, channels_on: CHANNELS,
  };
}

/** The calm-day box: new accounts verifying in the last 2 minutes against Raid mode at, and Turn on raid mode. */
function quietOf(settings: VerificationSettings, young: number, staff: boolean) {
  return { raid_at: settings.raidAt, young, ...(settings.raidAt > 0 ? { hint_line: PAGE.quietHint(settings.raidAt) } : { manual_line: PAGE.quietManual }),
    start_line: TEXT.raidChanges[settings.raidMode], can_start: staff };
}

/** The module's own problems (core.problem's purposes); every other purpose is a post core.post was refused. */
const OWN_PROBLEMS: readonly string[] = ["panel", "verified-role", "no-staff", "raid", "gate", "safety", "staff-roles"];

/**
 * What the Settings tab's fields start on: each setting under its field's name (a picker's or a duration's prefixed),
 * and General's staff roles, which the staff part saves through core.setGeneral.
 */
function fieldsOf(settings: VerificationSettings, hidden: ReadonlyArray<keyof typeof SETTINGS>, staffRoles: readonly string[]) {
  const initial: Record<string, string | number | boolean | string[]> = {};
  for (const name of Object.values(SETTINGS_PARTS).flat()) {
    if (name === "verification_staffRoles") { initial[name] = [...staffRoles]; continue; }
    const key = name.replace(/^verification_/, "") as keyof typeof SETTINGS;
    if (hidden.includes(key)) continue;
    const value = settings[key], kind = SETTINGS[key].kind;
    if (value !== null) initial[name] = typeof value === "string" && kind !== "role" && kind !== "channel" ? words(value) : Array.isArray(value) ? [...value] : value as string | number | boolean;
  }
  return initial;
}

/** Didn't finish's Stopped at choices, and Activity's What choices. */
const stepChoices = (roblox: boolean) => (["any", "emoji", "question", "agree", ...(roblox ? ["roblox" as const] : []), ...(GAME === "minecraft" ? ["minecraft" as const] : []), "break", "none"] as Array<keyof typeof PAGE.step>);
const eventKinds = (): EventKind[] => ["pass", "staff", "miss", "start", "join", ...(KICKS ? ["kick" as const] : [])];
const whatChoices = () => (["all" as const, ...eventKinds()]).map(value => ({ label: PAGE.what[value], value }));

type EventRow = { user_id: string; at: number; kind: EventKind; account_at: number; young: number; name: string | null; avatar: string | null };
const TONES: Record<EventKind, string> = { pass: "success", staff: "warning", miss: "danger", kick: "danger", join: "muted", start: "default" };

/** Staff's decision on someone, as the first row of their last 30 days: turned away, verification removed, or let in. */
async function decisionOf(ctx: Ctx, core: VerificationCore, who: PageCaller, user: string, since: number): Promise<Row | null> {
  const row = await getMember(ctx, who.guild.id, user);
  if (!row || !row.by || row.at <= since) return null;
  const kind = row.status === "denied" ? "denied" : row.status === "removed" ? "removed" : row.status === "approved" || row.status === "verified" ? "letIn" : null;
  if (!kind) return null;
  return { ...rowOf(row), id: `decision:${row.status}:${row.at}`, what: PAGE.decision[kind], tone: kind === "denied" ? "danger" : kind === "removed" ? "muted" : "success",
    line: PAGE.byWho(await staffNames(core, who, 1)(row.by)) };
}

/**
 * One list: `view` waiting, unfinished, turned, activity, or member (one person's last 30 days). Each view's SQL is
 * written out whole, its filters as `(? = 'any' or …)` with the values bound, never built from them.
 */
async function people(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  const guild = who.guild.id, now = Date.now(), { limit, offset } = pageOf(args), q = search(args, who), match = [q, q, like(q)];
  const view = choiceArg(args.view, ["waiting", "unfinished", "turned", "activity", "member"], who);
  const access = viewer(who), roblox = robloxApi(core);
  if (view === "activity" || view === "member") {
    const kinds = eventKinds();
    const what = choiceArg(args.what, ["all", ...kinds], who, "all");
    const when = choiceArg(args.when, ["day", "week", "month"], who, "month");
    const since = now - (view === "member" ? 30 : when === "day" ? 1 : when === "week" ? 7 : 30) * DAY;
    // kind in (…) reads one range of the (guild, kind, at, user) key per kind, Everything included.
    const member = view === "member" ? memberArg(args.member, who) : "";
    // A member's last 30 days starts with staff's decision on them (their record's status, by and at): no event keeps it.
    const decided = view === "member" ? await decisionOf(ctx, core, who, member, since) : null;
    const first = decided ? 1 : 0, skip = Math.max(0, offset - first), take = offset === 0 ? limit - first : limit;
    const values: SqlValue[] = [guild, JSON.stringify(what === "all" ? kinds : [what]), since, member, member];
    const [count] = q
      ? await ctx.sql.query<{ n: number }>(
        `select count(*) as n from verification_events e left join verification_members m on m.guild_id = e.guild_id and m.user_id = e.user_id
          where e.guild_id = ? and e.kind in (select value from json_each(?)) and e.at > ? and (? = '' or e.user_id = ?)
          and (? = '' or e.user_id = ? or m.name like ? escape '\\' collate nocase)`, ...values, ...match)
      : await ctx.sql.query<{ n: number }>(
        "select count(*) as n from verification_events e where e.guild_id = ? and e.kind in (select value from json_each(?)) and e.at > ? and (? = '' or e.user_id = ?)", ...values);
    const events = count?.n ?? 0;
    let found: EventRow[] = [];
    if (skip < events && take > 0 && q) {
      found = await ctx.sql.query<EventRow>(
        `select e.user_id, e.at, e.kind, e.account_at, e.young, m.name, m.avatar from verification_events e left join verification_members m on m.guild_id = e.guild_id and m.user_id = e.user_id
          where e.guild_id = ? and e.kind in (select value from json_each(?)) and e.at > ? and (? = '' or e.user_id = ?)
          and (? = '' or e.user_id = ? or m.name like ? escape '\\' collate nocase) order by e.at desc, e.kind, e.user_id limit ? offset ?`, ...values, ...match, take, skip);
    } else if (skip < events && take > 0) {
      // Without a search, names come after the page is cut: one lookup for its rows, not one per event.
      const rows = await ctx.sql.query<Omit<EventRow, "name" | "avatar">>(
        `select e.user_id, e.at, e.kind, e.account_at, e.young from verification_events e where e.guild_id = ? and e.kind in (select value from json_each(?)) and e.at > ?
          and (? = '' or e.user_id = ?) order by e.at desc, e.kind, e.user_id limit ? offset ?`, ...values, take, skip);
      const named = await ctx.sql.query<{ user_id: string; name: string; avatar: string }>(
        "select user_id, name, avatar from verification_members where guild_id = ? and user_id in (select value from json_each(?))", guild, JSON.stringify([...new Set(rows.map(row => row.user_id))]));
      const names = new Map(named.map(row => [row.user_id, row]));
      found = rows.map(row => ({ ...row, name: names.get(row.user_id)?.name ?? null, avatar: names.get(row.user_id)?.avatar ?? null }));
    }
    // Activity's Details names only a new account (under 30 days when it happened, the raid rule's); a member's own
    // history says nothing on each row (its window shows the account's age once).
    const rows: Row[] = found.map(row => ({ ...rowOf(row), ...(row.kind === "join" && !row.name ? { name: PAGE.joined } : {}),
      id: `${row.kind}:${row.at}:${row.user_id}`, what: PAGE.what[row.kind], tone: TONES[row.kind],
      ...(view === "activity" && row.young ? { line: PAGE.youngAccount(span(row.at - (row.account_at || madeAt(row.user_id)))) } : {}) }));
    return { rows: offset === 0 && decided ? [decided, ...rows] : rows, total: events + first,
      ...(view === "activity" ? { whats: whatChoices() } : {}) };
  }
  const steps = stepChoices(!!roblox);
  let found: Array<Member & { step?: keyof typeof PAGE.step }> = [], total = 0;
  if (view === "waiting") {
    const age = choiceArg(args.age, ["any", "day", "week", "month", "older"], who, "any");
    // When the account was made: the row's, else Discord's clock in the id. "Under a day" is made since a day ago.
    const cutoff = now - (age === "day" ? 1 : age === "week" ? 7 : 30) * DAY, values: SqlValue[] = [guild, age, age, cutoff, age, cutoff, ...match];
    const [count] = await ctx.sql.query<{ n: number }>(
      `select count(*) as n from verification_members m where m.guild_id = ? and m.status = 'pending'
        and (? = 'any' or (? = 'older' and coalesce(nullif(m.account_at, 0), (cast(m.user_id as integer) >> 22) + 1420070400000) <= ?)
          or (? != 'older' and coalesce(nullif(m.account_at, 0), (cast(m.user_id as integer) >> 22) + 1420070400000) > ?))
        and (? = '' or m.user_id = ? or m.name like ? escape '\\' collate nocase)`, ...values);
    total = count?.n ?? 0;
    if (offset < total) found = await ctx.sql.query<Member>(
      `select m.* from verification_members m where m.guild_id = ? and m.status = 'pending'
        and (? = 'any' or (? = 'older' and coalesce(nullif(m.account_at, 0), (cast(m.user_id as integer) >> 22) + 1420070400000) <= ?)
          or (? != 'older' and coalesce(nullif(m.account_at, 0), (cast(m.user_id as integer) >> 22) + 1420070400000) > ?))
        and (? = '' or m.user_id = ? or m.name like ? escape '\\' collate nocase) order by m.at, m.user_id limit ? offset ?`, ...values, limit, offset);
  } else if (view === "unfinished") {
    const since = choiceArg(args.since, ["day", "week", "month", "quarter"], who, "day");
    const step = choiceArg(args.step, steps, who, "any");
    // Where they stopped: their open step (a primary-key lookup), else on a break, else none.
    const values: SqlValue[] = [guild, now - (since === "day" ? 1 : since === "week" ? 7 : since === "month" ? 30 : 90) * DAY, step, now, step, ...match];
    const [count] = await ctx.sql.query<{ n: number }>(
      `select count(*) as n from verification_members m left join verification_attempts a on a.guild_id = m.guild_id and a.user_id = m.user_id
        where m.guild_id = ? and m.status = 'started' and m.at > ? and (? = 'any' or coalesce(a.kind, case when m.break_until > ? then 'break' else 'none' end) = ?)
        and (? = '' or m.user_id = ? or m.name like ? escape '\\' collate nocase)`, ...values);
    total = count?.n ?? 0;
    if (offset < total) found = await ctx.sql.query<Member & { step: keyof typeof PAGE.step }>(
      `select m.*, coalesce(a.kind, case when m.break_until > ? then 'break' else 'none' end) as step
        from verification_members m left join verification_attempts a on a.guild_id = m.guild_id and a.user_id = m.user_id
        where m.guild_id = ? and m.status = 'started' and m.at > ? and (? = 'any' or coalesce(a.kind, case when m.break_until > ? then 'break' else 'none' end) = ?)
        and (? = '' or m.user_id = ? or m.name like ? escape '\\' collate nocase) order by m.at desc, m.user_id limit ? offset ?`, now, ...values, limit, offset);
  } else {
    const show = choiceArg(args.show, ["denied", "removed"], who, "denied");
    const values: SqlValue[] = [guild, show, ...match];
    const [count] = await ctx.sql.query<{ n: number }>(
      "select count(*) as n from verification_members m where m.guild_id = ? and m.status = ? and (? = '' or m.user_id = ? or m.name like ? escape '\\' collate nocase)", ...values);
    total = count?.n ?? 0;
    if (offset < total) found = await ctx.sql.query<Member>(
      "select m.* from verification_members m where m.guild_id = ? and m.status = ? and (? = '' or m.user_id = ? or m.name like ? escape '\\' collate nocase) order by m.at desc, m.user_id limit ? offset ?",
      ...values, limit, offset);
  }
  const staff = view !== "unfinished" && found.length ? await access.staff() : false;
  const rows: Row[] = [];
  if (view === "waiting") {
    const clean = await reasonsOf(ctx, guild, found.flatMap(row => [row.reason, ...parseList(row.signals)]));
    const names = roblox && found.length ? await roblox.namesOf(guild, found.map(row => row.user_id)) : {};
    const kick = KICKS && staff && found.some(row => row.user_id !== who.user.id) ? await access.may("kick") : false;
    for (const row of found) {
      const can = staff && row.user_id !== who.user.id, reason = clean(row.reason), signals = signalsLine(row.signals, clean);
      rows.push({ ...rowOf(row), account_line: PAGE.account(age(now - (row.account_at || madeAt(row.user_id))), row.joined_at ? span(now - row.joined_at) : null),
        ...(row.left_at ? { tag: PAGE.tag.left, tone: "muted" } : {}), ...(row.denials > 0 ? { denied_line: PAGE.denialsBefore(row.denials) } : {}),
        ...(reason ? { why_line: PAGE.why(reason) } : {}), ...(row.answer ? { answer: fitText(plain(row.answer), 500) } : {}),
        ...(signals ? { signals_line: `${signals}.` } : {}), ...(names[row.user_id] ? { roblox_line: PAGE.roblox(plain(names[row.user_id]!), null) } : {}),
        // Someone who left can't be let in (they'd get in with one tap on coming back); Deny still records the decision.
        can_approve: can && !row.left_at, can_deny: can, can_kick: can && kick, ...(can && !kick ? { remove_line: removeLine(core) } : {}) });
    }
  } else if (view === "unfinished") {
    const misses = found.length ? await ctx.sql.query<{ user_id: string; n: number }>(
      `select user_id, count(distinct at) as n from verification_events where guild_id = ? and kind = 'miss' and at > ?
        and user_id in (select value from json_each(?)) group by user_id`, guild, now - DAY, JSON.stringify(found.map(row => row.user_id))) : [];
    const counts = new Map(misses.map(row => [row.user_id, row.n]));
    for (const row of found) rows.push({ ...rowOf(row), step_name: stepName(row.step ?? "none", row.at, now), account_age: age(now - (row.account_at || madeAt(row.user_id))), misses: counts.get(row.user_id) ?? 0 });
  } else {
    const name = staffNames(core, who);
    // No tag: the filter above shows one status at a time.
    for (const row of found) rows.push({ ...rowOf(row),
      by_line: row.status !== "denied" ? PAGE.by.removed(await name(row.by)) : PAGE.by.denied(await name(row.by)),
      ...(row.deny_reason ? { deny_reason: fitText(plain(row.deny_reason), 500) } : {}), ...(row.denials >= 2 ? { denials_line: PAGE.denials(row.denials) } : {}),
      can_reset: staff && row.user_id !== who.user.id });
  }
  return { rows, total, ...(view === "unfinished" ? { steps: steps.map(value => ({ label: PAGE.step[value], value })) } : {}) };
}

/** Where someone stopped, for Didn't finish's column: their step, else between steps, else no longer kept (a day). */
function stepName(step: keyof typeof PAGE.step, at: number, now: number): string {
  if (step !== "none") return PAGE.step[step] ?? PAGE.stepCell.none;
  return at < now - DAY ? PAGE.stepCell.old : PAGE.stepCell.none;
}

/** One person's record, for the Member window, and which buttons it shows. */
async function person(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  const guild = who.guild.id, user = memberArg(args.member, who), now = Date.now();
  const member = await memberNow(core, who, user), row = await getMember(ctx, guild, user), settings = await core.settings(guild);
  const access = viewer(who), staff = await access.staff(), can = staff && user !== who.user.id;
  const verified = !!member && isVerified(member, settings), waiting = row?.status === "pending";
  const clean = await reasonsOf(ctx, guild, waiting && row ? [row.reason, ...parseList(row.signals)] : []);
  const reason = waiting && row ? clean(row.reason) : "", name = staffNames(core, who, 1);
  let status = !row ? verified ? PAGE.status.hasRole : PAGE.status.none
    : row.status === "pending" ? PAGE.status.waiting(now - row.at < MINUTE ? null : span(now - row.at))
    : row.status === "denied" ? PAGE.status.denied(await name(row.by), ago(now - row.at))
    : row.status === "removed" ? PAGE.status.removed
    : row.status === "approved" ? PAGE.status.away(await name(row.by))
    : row.status === "started" ? await startedLine(ctx, guild, row, now)
    : row.by ? PAGE.status.letIn(await name(row.by), ago(now - row.at)) : PAGE.status.verified(ago(now - row.at), TEXT.how[row.via] ?? "");
  if (!member) status += ` ${row?.left_at ? PAGE.status.left(ago(now - row.left_at)) : PAGE.status.notIn}`;
  const misses = (await signalsOf(ctx, guild, user, 0)).today;
  const missesLine = misses > 0 ? PAGE.misses(misses) + await missesAt(ctx, guild, user, row, misses) : "";
  const link = GAME === "minecraft" ? await getLink(ctx, guild, user) : null;
  const roblox = await robloxLine(core, guild, user, (name, rank) => PAGE.roblox(plain(name), rank ? plain(rank) : null));
  const kick = KICKS && can && waiting ? await access.may("kick") : false;
  let remove = can && !!member && verified, missing = "";
  if (remove) {
    try {
      const why = await core.mayActOn(guild, who.user.id, user, "take roles from");
      if (why) { remove = false; missing = plain(why); }
    } catch (error) {
      if (isBusy(error)) throw error;
      remove = false; missing = PAGE.refusal.busy;
    }
  }
  if (!staff) missing = PAGE.missing.notStaff;
  else if (!missing && KICKS && can && waiting && !kick) missing = PAGE.missing.kick;
  const signals = waiting && row ? signalsLine(row.signals, clean) : "";
  return {
    status_line: status, account_at: row?.account_at || madeAt(user), ...(member ? { joined_at: member.joinedAt } : {}), ...(row?.rules_at ? { rules_at: row.rules_at } : {}),
    ...(row?.answer ? { answer: plain(row.answer), question_line: PAGE.question(plain(settings.question)) } : {}),
    ...(row?.status === "denied" && row.deny_reason ? { deny_reason: fitText(plain(row.deny_reason), 500) } : {}),
    ...(waiting && reason ? { why_line: PAGE.why(reason) } : {}), ...(signals ? { signals_line: `${signals}.` } : {}),
    ...(missesLine ? { misses_line: missesLine } : {}), ...(row && row.break_until > now ? { break_line: PAGE.onBreak(span(row.break_until - now)) } : {}),
    ...(roblox ? { roblox_line: roblox } : {}), ...(link ? { minecraft_line: PAGE.minecraft(plain(link.account_name), plain(link.edition)) } : {}),
    // Someone who left can't be let in from here; Deny still records the decision.
    can_approve: can && waiting && !!member, can_deny: can && waiting, can_kick: kick, ...(can && waiting && !kick ? { remove_line: removeLine(core) } : {}),
    can_verify: can && !!member && !verified && !waiting, can_remove: remove,
    can_reset: can && !!row && (row.status === "denied" || row.break_until > now || misses > 0 || !!row.deny_reason), can_unlink: can && !!link,
    ...(missing ? { missing_line: missing } : {}),
  };
}

/**
 * Where this try's misses were (they pressed Verify at `row.at`), after PAGE.misses: only while they're part-way, as
 * their open step holds the try's plan (a day at most). Misses happen at the emoji and the question only, and the plan
 * counts the question's (answerMisses). Else it says the step isn't kept.
 */
async function missesAt(ctx: Ctx, guild: string, user: string, row: Member | null, misses: number): Promise<string> {
  if (row?.status !== "started") return PAGE.missesAt.unknown;
  const [step] = await ctx.sql.query<{ data: string }>("select data from verification_attempts where guild_id = ? and user_id = ?", guild, user);
  if (!step) return PAGE.missesAt.unknown;
  const [since] = await ctx.sql.query<{ n: number }>(
    "select count(distinct at) as n from verification_events where guild_id = ? and kind = 'miss' and user_id = ? and at >= ?", guild, user, row.at);
  const mine = Math.min(since?.n ?? 0, misses);
  if (!mine) return PAGE.missesAt.unknown;
  let answered = 0;
  try {
    const plan = JSON.parse(step.data) as { answerMisses?: unknown };
    if (typeof plan.answerMisses === "number" && Number.isInteger(plan.answerMisses)) answered = plan.answerMisses;
  } catch { /* an old step's plan: none of its misses counted at the question */ }
  const question = Math.max(0, Math.min(answered, mine)), emoji = mine - question;
  if (question && emoji) return mine === misses ? PAGE.missesAt.mixedAll(emoji, question) : PAGE.missesAt.mixedLast(mine, emoji, question);
  const where = question ? PAGE.missesAt.question : PAGE.missesAt.emoji;
  return mine === misses ? PAGE.missesAt.all(mine, where) : PAGE.missesAt.last(mine, where);
}

/** Didn't finish's window: where they stopped (their step, kept a day), or on a break after misses. */
async function startedLine(ctx: Ctx, guild: string, row: Member, now: number): Promise<string> {
  const when = ago(now - row.at);
  const [step] = await ctx.sql.query<{ kind: string }>("select kind from verification_attempts where guild_id = ? and user_id = ?", guild, row.user_id);
  if (step && PAGE.stoppedAt[step.kind]) return PAGE.status.stopped(when, PAGE.stoppedAt[step.kind]!);
  if (row.break_until > now) return PAGE.status.onBreak(when);
  return row.at < now - DAY ? PAGE.status.startedOld(when) : PAGE.status.started(when);
}

// ── Actions ──

/** Every staff action, by `action`: each calls its plain function in staff.ts, as the cards do. */
async function act(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  const guild = who.guild.id, actor = { id: who.user.id, name: who.user.name };
  const action = choiceArg(args.action, ["approve", "deny", "deny_all", "verify", "remove", "reset", "unlink", "raid_on", "raid_end", "raid_keep", "post_panel"], who);
  let result: Result;
  if (action === "deny_all") {
    if (typeof args.before !== "number" || !Number.isFinite(args.before)) who.refuse(PAGE.refusal.reload);
    const [waiting] = await ctx.sql.query<{ user_id: string }>("select user_id from verification_members where guild_id = ? and status = 'pending' and at <= ? limit 1", guild, args.before);
    if (!waiting) who.refuse(PAGE.refusal.nobody);
    result = await denyAll(ctx, core, guild, actor, args.before);
  } else if (action === "raid_on" || action === "raid_end" || action === "raid_keep") {
    const raid = await core.raid.get(guild);
    if (action === "raid_on") {
      if (raid) who.refuse(PAGE.refusal.raidOn);
      const ms = args.verification_raidFor ?? (await core.settings(guild)).raidLasts;
      if (typeof ms !== "number" || !Number.isFinite(ms)) who.refuse(PAGE.refusal.length);
      result = await raidOn(ctx, core, guild, actor, ms);
    } else {
      if (!raid) who.refuse(PAGE.refusal.raidOff);
      result = action === "raid_end" ? await raidEnd(ctx, core, guild, actor) : await raidKeep(ctx, core, guild, actor);
    }
  } else if (action === "post_panel") result = await postPanelAgain(ctx, core, guild, actor);
  else {
    const user = memberArg(args.member, who);
    if (user === actor.id) who.refuse(PAGE.refusal.own);
    if (action === "verify" || action === "remove") {
      const member = await memberNow(core, who, user);
      if (!member) who.refuse(PAGE.refusal.notIn);
      const verified = isVerified(member, await core.settings(guild));
      if (action === "verify" && verified) who.refuse(PAGE.refusal.verified);
      if (action === "remove" && !verified) who.refuse(PAGE.refusal.notVerified);
    }
    if (action === "unlink" && (GAME !== "minecraft" || !(await getLink(ctx, guild, user)))) who.refuse(PAGE.refusal.noLink);
    // Reset changes a record: someone with none here (another server's id, or nobody) has nothing to reset.
    if (action === "reset" && !(await getMember(ctx, guild, user))) who.refuse(PAGE.refusal.nothingToReset);
    if (action === "approve") result = await approve(ctx, core, guild, actor, user);
    else if (action === "deny") {
      if (args.remove !== undefined && typeof args.remove !== "boolean") who.refuse(PAGE.refusal.reload);
      result = await deny(ctx, core, guild, actor, user, textArg(args.reason, who).trim() || null, args.remove === true);
    } else if (action === "verify") result = await verifyNow(ctx, core, guild, actor, user);
    else if (action === "remove") result = await removeVerification(ctx, core, guild, actor, user);
    else if (action === "reset") result = await resetRecord(ctx, core, guild, actor, user);
    else result = await unlinkMinecraft(ctx, core, guild, actor, user);
  }
  return pageWords(who, result);
}

type Key = keyof typeof SETTINGS;
const sameValue = (a: unknown, b: unknown) => JSON.stringify(Array.isArray(a) ? [...a].sort() : a) === JSON.stringify(Array.isArray(b) ? [...b].sort() : b);

/**
 * One part of the Settings tab, saved as /settings saves it: each field checked by /settings' own checks
 * (core.checkSettingIn), a Verified, Also give or Unverified role with staff powers refused before anything is saved,
 * the changed ones written (core.setSetting; staff roles, General's, through core.setGeneral, first), then the module's
 * settingsChanged once. No staff role may be one verification gives, checked on every save of either side.
 */
async function settings(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  const guild = who.guild.id, current = await core.settings(guild), hidden = hiddenKeys(core);
  const part = choiceArg(args.part, Object.keys(SETTINGS_PARTS) as Array<keyof typeof SETTINGS_PARTS>, who);
  const staffNow = await core.staffRoles(guild);
  const changed = new Map<Key, unknown>();
  let staffRoles: string[] | null = null;
  for (const name of SETTINGS_PARTS[part]) {
    if (name === "verification_staffRoles") {
      // General's staff roles, checked as /settings checks them: this server's roles, never @everyone or a managed one.
      const checked = await core.checkSettingIn(guild, "staffRoles", args[name] ?? []);
      if (!checked.ok) who.refuse(fitText(plain(checked.words), 200));
      const roles = checked.value as string[];
      // A role verification gives would make everyone who passes staff.
      const given = overlapOf(current, roles);
      if (given) who.refuse(PAGE.refusal.staffGiven(TEXT.overlap[given]));
      if (!sameValue(roles, staffNow)) staffRoles = roles;
      continue;
    }
    const key = name.replace(/^verification_/, "") as Key, setting = SETTINGS[key];
    if (hidden.includes(key)) who.refuse(PAGE.refusal.hidden);
    // A picker left empty sends nothing: no channel or role. A switch, number or choice the form didn't send stays.
    const sent = args[name] ?? (setting.kind === "role" || setting.kind === "channel" ? null : setting.kind === "roles" ? [] : undefined);
    if (sent === undefined) continue;
    // A pass (or a join, for the Unverified role) gives these roles, so one that is a staff role (on every save), hands
    // out staff powers or is an integration's (read when it changes) is refused in verification's own words, with
    // nothing saved: first, so they win over core's.
    if (key === "verifiedRole" || key === "alsoGive" || key === "unverifiedRole") {
      const roles = (Array.isArray(sent) ? sent : [sent]).filter((id): id is string => typeof id === "string" && id !== "");
      if (roles.some(role => staffNow.includes(role))) who.refuse(PAGE.refusal.isStaff(TEXT.overlap[key]));
      if (!sameValue(sent, current[key])) {
        for (const role of roles) {
          const problem = await roleProblem(ctx, core, guild, role);
          if (problem) who.refuse(PAGE.refusal.role(problem.why, problem.name ? fitText(plain(problem.name), 40) : null));
        }
      }
    }
    // /settings' own checks, and a channel or role must be this server's (one read for a picker): core's backstop.
    const checked = await core.checkSettingIn(guild, key, sent);
    if (!checked.ok) who.refuse(fitText(plain(checked.words), 200));
    const was = current[key];
    // Text comes back as the page showed it, with any mention as a word: unchanged then, so the mention stays.
    if (sameValue(checked.value, was) || (typeof was === "string" && checked.value === words(was))) continue;
    changed.set(key, checked.value);
  }
  // Staff roles first: core's no for them refuses the whole part before anything else is written.
  if (staffRoles) {
    try { await core.setGeneral(guild, "staffRoles", staffRoles); }
    catch (error) { if (isBusy(error)) throw error; who.refuse(PAGE.refusal.staffRoles); }
  }
  for (const [key, value] of changed) await core.setSetting(guild, key, value as never);
  // setGeneral tells every other module; this one hears it here, once, with its own keys.
  const keys: string[] = [...changed.keys(), ...(staffRoles ? ["core.staffRoles"] : [])];
  if (keys.length) await settingsChanged(guild, keys, ctx, core);
  const labels: string[] = [...changed.keys()].map(key => SETTINGS[key].label as string).concat(staffRoles ? [PAGE.staffRoles] : []);
  return { done: labels.length ? PAGE.done.saved(labels) : PAGE.done.nothing };
}

// ── Schemas ──
// Closed schemas list every field the page reads, including each view's optional fields. A field that doesn't apply
// is left out, never null.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const list = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const member: JsonSchema = { type: "string", maxLength: 21 };
const ids: JsonSchema = list({ type: "string", maxLength: 21 });
/** The most pages a list has: 10,000 rows at 10 a page. */
const paging = { page: { type: "integer", minimum: 1, maximum: 1_000 } as JsonSchema, limit: { type: "integer", minimum: 1, maximum: 25 } as JsonSchema, q: { type: "string", maxLength: 100 } as JsonSchema };
const choice = object({ label: string, value: string });

/** The Verify panel as panelCard draws it (one container: a section with the server's icon or texts, the button row). */
const button = object({ ...fields(string, "type customId label emoji style") }, ["type"]);
const component = object({
  type: string, text: list(string), content: string, divider: boolean,
  accessory: object({ type: string, url: string }), components: list(button),
}, ["type"]);
const panel = object({ layout: list(object({ type: string, accentColor: integer, components: list(component) }, ["type", "components"])) });

/** What each Settings field starts on: the field's name, a picker's or a duration's with the module's prefix. */
const settingsOutput = object({
  ...fields(string, "challenge question goodAnswer rules panelMessage review raidMode minecraftNames"),
  ...fields(string, "verification_rulesChannel verification_staffChannel verification_logChannel verification_verifiedRole verification_unverifiedRole verification_sendTo"),
  verification_alsoGive: ids, verification_staffRoles: ids,
  ...fields(integer, "verification_newAccounts verification_staffYounger verification_raidLasts verification_removeAfter raidAt"),
  ...fields(boolean, "checkNames agreeRules beforeSetup robloxRequired minecraftRequired minecraftOnePer hideVerify removeMisses"),
}, []);
const flags = fields(boolean, "set_up active welcome_on roblox_on minecraft_on kicks_on channels_on");
const overviewOutput = object({
  ...fields(integer, "waiting passed unfinished missed"), newest_wait_at: number,
  ...fields(string, "setup_line panel_channel oldest_line help_line never_line deny_all_title deny_all_line deny_all_label"),
  problems: list(object({ id: string, text: string, at: number, channel: string }, ["id", "text", "at"])),
  ...flags, settings: settingsOutput, panel,
  raid: object({ ...fields(string, "started_line mode_line ends_line deny_all_label") }, ["started_line", "mode_line", "ends_line"]),
  quiet: object({ ...fields(integer, "young raid_at"), ...fields(string, "hint_line manual_line start_line"), can_start: boolean }, ["young", "raid_at", "can_start"]),
  days: list(object({ day: string, ...fields(integer, "passed waited missed") })),
}, []);

const personRow = object({
  ...fields(string, "id user_id name avatar tag tone account_line denied_line why_line answer signals_line roblox_line remove_line step_name account_age by_line deny_reason denials_line what line"),
  ...fields(number, "at"), misses: integer,
  ...fields(boolean, "can_approve can_deny can_kick can_reset"),
}, ["id", "user_id", "name", "avatar", "at"]);
const peopleOutput = object({ rows: list(personRow), total: integer, steps: list(choice), whats: list(choice) }, ["rows", "total"]);

const personFlags = fields(boolean, "can_approve can_deny can_kick can_verify can_remove can_reset can_unlink");
const personOutput = object({
  ...personFlags, ...fields(number, "account_at joined_at rules_at"),
  ...fields(string, "status_line answer question_line deny_reason why_line signals_line misses_line break_line roblox_line minecraft_line missing_line remove_line"),
}, Object.keys(personFlags));

const actInput = object({
  action: oneOf("approve", "deny", "deny_all", "verify", "remove", "reset", "unlink", "raid_on", "raid_end", "raid_keep", "post_panel"),
  member, reason: { type: "string", maxLength: 200 }, remove: boolean, before: number,
  verification_raidFor: integer, // raidOn refuses an out-of-range value in the same words as the card.
}, ["action"]);

/** Each Settings part's fields: the method takes only these from it (a field left empty is cleared). */
export const SETTINGS_PARTS = {
  check: ["challenge", "question", "goodAnswer", "verification_newAccounts", "checkNames", "agreeRules"],
  rules: ["rules", "verification_rulesChannel"],
  staff: ["review", "verification_staffYounger", "verification_staffChannel", "verification_staffRoles", "verification_logChannel"],
  roles: ["verification_verifiedRole", "verification_alsoGive", "verification_unverifiedRole"],
  panel: ["panelMessage"],
  arrival: ["verification_sendTo", "beforeSetup"],
  raid: ["raidAt", "raidMode", "verification_raidLasts"],
  roblox: ["robloxRequired"],
  minecraft: ["minecraftRequired", "minecraftOnePer", "minecraftNames"],
  kicks: ["verification_removeAfter", "removeMisses"],
  channels: ["hideVerify"],
} as const;
const settingsInput = object({
  part: string, // An old Settings form gets the reload message from choiceArg.
  ...fields(string, "challenge review raidMode minecraftNames"),
  question: { type: "string", maxLength: 200 }, goodAnswer: { type: "string", maxLength: 300 },
  rules: { type: "string", maxLength: 1000 }, panelMessage: { type: "string", maxLength: 1000 },
  ...fields(member, "verification_rulesChannel verification_staffChannel verification_logChannel verification_verifiedRole verification_unverifiedRole verification_sendTo"),
  verification_alsoGive: { ...ids, maxItems: 5 } as JsonSchema, verification_staffRoles: { ...ids, maxItems: 25 } as JsonSchema,
  ...fields(integer, "verification_newAccounts verification_staffYounger verification_raidLasts verification_removeAfter raidAt"),
  ...fields(boolean, "checkNames agreeRules beforeSetup robloxRequired minecraftRequired minecraftOnePer hideVerify removeMisses"),
}, ["part"]);

const done = object({ done: string });

// ── A new server ──
// Before the module's tables exist (no event since it was added), core serves these instead of running a read: the
// page says it isn't set up and what to do, and Settings starts on the code's own defaults.

/** Every setting at its default, as core.settings gives a server that changed nothing. */
const DEFAULTS = Object.fromEntries(Object.entries(SETTINGS).map(([key, setting]) =>
  [key, "default" in setting ? setting.default : setting.kind === "roles" ? [] : null])) as unknown as VerificationSettings;

/** Roblox and welcome come with other modules, which a fixed answer can't see: their parts stay hidden until a read. */
const NEW_SERVER = {
  waiting: 0, passed: 0, unfinished: 0, missed: 0, set_up: false, setup_line: PAGE.setupNew, help_line: PAGE.helpNew,
  quiet: quietOf(DEFAULTS, 0, false), days: [], active: false, settings: fieldsOf(DEFAULTS, [], []),
  // The card as plain JSON, as the live preview's answer reaches the page.
  panel: JSON.parse(JSON.stringify(panelCard(DEFAULTS, { name: PAGE.yourServer, icon: null }, GAME === "minecraft" ? "minecraft" : "plain", false))) as Json,
  welcome_on: false, roblox_on: false, minecraft_on: GAME === "minecraft", kicks_on: KICKS, channels_on: CHANNELS,
};

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: {
      needs, run: overview, output: overviewOutput,
      input: object({ part: oneOf("panel"), panelMessage: { type: "string", maxLength: 1000 } }, []),
      empty: NEW_SERVER,
    },
    people: {
      needs, run: people, output: peopleOutput,
      empty: { rows: [], total: 0, steps: stepChoices(false).map(value => ({ label: PAGE.step[value], value })), whats: whatChoices() },
      input: object({
        ...paging, view: oneOf("waiting", "unfinished", "turned", "activity", "member"), member,
        ...fields(string, "age since step show what when"), // The view checks its filter choices with choiceArg.
      }, ["view"]),
    },
    person: {
      needs, run: person, output: personOutput, input: object({ member }),
      empty: { can_approve: false, can_deny: false, can_kick: false, can_verify: false, can_remove: false, can_reset: false, can_unlink: false },
    },
  },
  methods: {
    act: { needs, input: actInput, output: done, run: act },
    settings: { needs, input: settingsInput, output: done, run: settings },
  },
};
