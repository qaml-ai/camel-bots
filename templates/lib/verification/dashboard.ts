// Verification's dashboard reads and actions (page.tsx). Reads stay in this server and change nothing; actions call the
// same plain functions as the cards (staff.ts), which check the person again. The page's words are PAGE in config.ts.
// Every handler needs Manage Server, so a manager's reads ask Discord nothing; each press asks Discord fresh.
import type { Ctx, JsonSchema, SqlValue } from "camel-bots";
import { fitText, isBusy, type ModuleUi, type PageCaller } from "../core/index.ts";
import { CHANNELS, DAY, GAME, KICKS, PAGE, RAID_WINDOW_MS, TEXT } from "./config.ts";
import { SETTINGS, hiddenKeys, type VerificationCore } from "./settings.ts";
import { isVerified } from "./check.ts";
import { robloxApi, robloxLine } from "./roblox.ts";
import { panelMode } from "./setup.ts";
import { approve, deny, denyAll, postPanelAgain, raidEnd, raidKeep, raidOn, removeVerification, resetRecord, unlinkMinecraft, verifyNow, type Result } from "./staff.ts";
import { countEvents, getLink, getMember, getServer, signalsOf, type EventKind, type Member } from "./store.ts";
import { madeAt, panelCard, parseList, sentence, span } from "./views.ts";

type Args = Record<string, unknown>;
const needs = ["manageServer"] as const;
type Row = Record<string, string | number | boolean>;
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
const bare = (text: string) => cleanText(text).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
// Only words reach the page, even when a stored reason was written for a Discord card.
const words = (text: string) => bare(text).replace(/<\/([^:>]+):\d+>/g, "/$1")
  .replace(/<[@#][^>]*>?|<t:[^>]*>?|<\/[^>]*>?|\d{15,}/g, PAGE.someone);
const plain = (text: string) => words(words(text).replace(/\\([\\`*_~|])/g, "$1").replace(/\*\*|__|~~|`|\|\|/g, "")).trim();
const raidReason = (text: string) => words(plain(text).replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/^[ \t]*(?:#{1,6}|-#|>)\s+/gm, "").replace(/[*_~|]/g, "")).trim();

function pageOf(args: Args) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, 50);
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

const signalsLine = (signals: string, clean: (text: string) => string) => parseList(signals).map(clean).filter(Boolean)
  .map((signal, index) => index === 0 ? sentence(signal) : signal).join(". ");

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
  const [unfinished] = await ctx.sql.query<{ n: number }>("select count(*) as n from verification_members where guild_id = ? and status = 'started' and at > ?", guild, now - 7 * DAY);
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
  const initial: Record<string, string | number | boolean | readonly string[]> = {};
  const hidden = hiddenKeys(core);
  for (const name of Object.values(SETTINGS_PARTS).flat()) {
    if (name === "verification_staffRoles") { initial[name] = await core.staffRoles(guild); continue; }
    const key = name.replace(/^verification_/, "") as keyof typeof SETTINGS;
    if (hidden.includes(key)) continue;
    const value = settings[key], kind = SETTINGS[key].kind;
    if (value !== null) initial[name] = typeof value === "string" && kind !== "role" && kind !== "channel" ? words(value) : value;
  }
  const clean = raid ? await reasonsOf(ctx, guild, [raid.reason]) : plain;
  return {
    waiting, passed, missed, unfinished: unfinished?.n ?? 0, set_up: setUp, ...(!setUp ? { setup_line: PAGE.setup(core.command("setup")) } : {}),
    ...(waiting ? { oldest_line: PAGE.oldest(span(now - wait!.oldest!)), newest_wait_at: wait!.newest!, deny_all_title: PAGE.denyAllTitle(waiting), deny_all_line: PAGE.denyAllLine } : {}),
    ...(waiting >= 2 && !raid && staff ? { deny_all_label: PAGE.denyAllLabel(waiting) } : {}),
    help_line: PAGE.help(core.command("pending"), core.command("lookup")), ...((never?.n ?? 0) > 0 ? { never_line: PAGE.never(never!.n) } : {}),
    ...(raid ? { raid: { started_line: PAGE.raidStarted(span(now - raid.since), raidReason(clean(raid.reason))), mode_line: TEXT.raidChanges[settings.raidMode], ends_line: PAGE.raidEnds(span(raid.until - now)), can_deny_all: waiting > 0 && staff } }
      : { quiet: { raid_at: settings.raidAt, young: (await countEvents(ctx, guild, "start", now - RAID_WINDOW_MS)).young,
        ...(settings.raidAt > 0 ? { hint_line: PAGE.quietHint(settings.raidAt, (await countEvents(ctx, guild, "join", now - 7 * DAY)).people > 0) } : { manual_line: PAGE.quietManual }),
        start_line: TEXT.raidChanges[settings.raidMode], can_start: staff } }),
    days, settings: initial, welcome_on: !!core.module("welcome"), roblox_on: !!robloxApi(core), minecraft_on: GAME === "minecraft", kicks_on: KICKS, channels_on: CHANNELS,
  };
}

/** One list: `view` waiting, unfinished, turned, activity, or member (one person's last 30 days). */
async function people(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  const guild = who.guild.id, now = Date.now(), { limit, offset } = pageOf(args), q = search(args, who);
  const view = choiceArg(args.view, ["waiting", "unfinished", "turned", "activity", "member"], who);
  const access = viewer(who), roblox = robloxApi(core);
  if (view === "activity" || view === "member") {
    const kinds: EventKind[] = ["pass", "staff", "miss", "start", "join", ...(KICKS ? ["kick" as const] : [])];
    const what = choiceArg(args.what, ["all", ...kinds], who, "all");
    const when = choiceArg(args.when, ["day", "week", "month"], who, "day");
    const since = now - (view === "member" ? 30 : when === "day" ? 1 : when === "week" ? 7 : 30) * DAY;
    // IN uses one range of the (guild, kind, at, user) key per kind, including Everything.
    const selected = what === "all" ? kinds : [what];
    const where = ["e.guild_id = ?", `e.kind in (${selected.map(() => "?").join(", ")})`, "e.at > ?"];
    const values: SqlValue[] = [guild, ...selected, since];
    if (view === "member") { where.push("e.user_id = ?"); values.push(memberArg(args.member, who)); }
    if (q) { where.push("(e.user_id = ? or m.name like ? escape '\\' collate nocase)"); values.push(q, like(q)); }
    const join = "left join verification_members m on m.guild_id = ? and m.user_id = e.user_id";
    const from = `from verification_events e ${join} where ${where.join(" and ")}`;
    const [count] = await ctx.sql.query<{ n: number }>(`select count(*) as n from verification_events e ${q ? join : ""} where ${where.join(" and ")}`, ...(q ? [guild, ...values] : values));
    const total = count?.n ?? 0;
    const found = offset >= total ? [] : await ctx.sql.query<{ user_id: string; at: number; kind: EventKind; account_at: number; name: string | null; avatar: string | null }>(
      `select e.user_id, e.at, e.kind, e.account_at, m.name, m.avatar ${from} order by e.at desc, e.kind, e.user_id limit ? offset ?`, guild, ...values, limit, offset);
    const tones = { pass: "success", staff: "warning", miss: "danger", kick: "danger", join: "muted", start: "default" };
    return { rows: found.map(row => ({ ...rowOf(row), id: `${row.kind}:${row.at}:${row.user_id}`, what: PAGE.what[row.kind], tone: tones[row.kind], line: PAGE.accountAge(span(row.at - (row.account_at || madeAt(row.user_id)))) })),
      total, ...(view === "activity" ? { whats: ["all" as const, ...kinds].map(value => ({ label: PAGE.what[value], value })) } : {}) };
  }
  const where = ["m.guild_id = ?"], values: SqlValue[] = [guild];
  let from = "verification_members m", order = "m.at desc, m.user_id", extra = "";
  const made = "coalesce(nullif(m.account_at, 0), (cast(m.user_id as integer) >> 22) + 1420070400000)";
  const steps: Array<keyof typeof PAGE.step> = ["any", "emoji", "question", "agree", ...(roblox ? ["roblox" as const] : []), ...(GAME === "minecraft" ? ["minecraft" as const] : []), "break", "none"];
  if (view === "waiting") {
    const age = choiceArg(args.age, ["any", "day", "week", "month", "older"], who, "any");
    where.push("m.status = 'pending'");
    if (age !== "any") {
      where.push(`${made} ${age === "older" ? "<=" : ">"} ?`);
      values.push(now - (age === "day" ? 1 : age === "week" ? 7 : 30) * DAY);
    }
    order = "m.at, m.user_id";
  } else if (view === "unfinished") {
    const since = choiceArg(args.since, ["day", "week", "month", "quarter"], who, "week");
    const step = choiceArg(args.step, steps, who, "any");
    // The attempt is a primary-key lookup in this server. A break matters only with no attempt.
    const atStep = "coalesce(a.kind, case when m.break_until > ? then 'break' else 'none' end)";
    from += " left join verification_attempts a on a.guild_id = ? and a.user_id = m.user_id";
    where.push("m.status = 'started'", "m.at > ?");
    values.push(now - (since === "day" ? 1 : since === "week" ? 7 : since === "month" ? 30 : 90) * DAY);
    if (step !== "any") { where.push(`${atStep} = ?`); values.push(now, step); }
    extra = `, ${atStep} as step`;
  } else {
    const show = choiceArg(args.show, ["denied", "removed"], who, "denied");
    where.push("m.status = ?"); values.push(show);
  }
  if (q) { where.push("(m.user_id = ? or m.name like ? escape '\\' collate nocase)"); values.push(q, like(q)); }
  const clause = `from ${from} where ${where.join(" and ")}`;
  const bound = view === "unfinished" ? [guild, ...values] : values;
  const [count] = await ctx.sql.query<{ n: number }>(`select count(*) as n ${clause}`, ...bound);
  const total = count?.n ?? 0;
  const found = offset >= total ? [] : await ctx.sql.query<Member & { step?: keyof typeof PAGE.step }>(
    `select m.*${extra} ${clause} order by ${order} limit ? offset ?`, ...(view === "unfinished" ? [now, ...bound] : bound), limit, offset);
  const staff = view !== "unfinished" && found.length ? await access.staff() : false;
  const rows: Row[] = [];
  if (view === "waiting") {
    const clean = await reasonsOf(ctx, guild, found.flatMap(row => [row.reason, ...parseList(row.signals)]));
    const names = roblox && found.length ? await roblox.namesOf(guild, found.map(row => row.user_id)) : {};
    const kick = KICKS && staff && found.some(row => row.user_id !== who.user.id) ? await access.may("kick") : false;
    for (const row of found) {
      const can = staff && row.user_id !== who.user.id, reason = clean(row.reason), signals = signalsLine(row.signals, clean);
      rows.push({ ...rowOf(row), account_line: PAGE.account(span(now - (row.account_at || madeAt(row.user_id))), row.joined_at ? span(now - row.joined_at) : null),
        ...(row.left_at ? { tag: PAGE.tag.left, tone: "muted" } : row.denials > 0 ? { tag: PAGE.tag.deniedBefore, tone: "warning" } : {}),
        ...(reason ? { why_line: PAGE.why(reason) } : {}), ...(row.answer ? { answer: fitText(plain(row.answer), 500) } : {}),
        ...(signals ? { signals_line: `${signals}.` } : {}), ...(names[row.user_id] ? { roblox_line: PAGE.roblox(plain(names[row.user_id]!), null) } : {}),
        can_approve: can, can_deny: can, can_kick: can && kick });
    }
  } else if (view === "unfinished") {
    const misses = found.length ? await ctx.sql.query<{ user_id: string; n: number }>(
      `select user_id, count(distinct at) as n from verification_events where guild_id = ? and kind = 'miss' and at > ?
        and user_id in (select value from json_each(?)) group by user_id`, guild, now - DAY, JSON.stringify(found.map(row => row.user_id))) : [];
    const counts = new Map(misses.map(row => [row.user_id, row.n]));
    for (const row of found) rows.push({ ...rowOf(row), step_name: PAGE.step[row.step ?? "none"] ?? PAGE.step.none, account_age: span(now - (row.account_at || madeAt(row.user_id))), misses: counts.get(row.user_id) ?? 0 });
  } else {
    const name = staffNames(core, who);
    for (const row of found) rows.push({ ...rowOf(row), tag: row.status === "denied" ? PAGE.tag.denied : PAGE.tag.removed, tone: row.status === "denied" ? "danger" : "muted",
      by_line: row.status === "denied" ? PAGE.by.denied(await name(row.by)) : PAGE.by.removed(await name(row.by)),
      ...(row.deny_reason ? { deny_reason: fitText(plain(row.deny_reason), 500) } : {}), ...(row.denials >= 2 ? { denials_line: PAGE.denials(row.denials) } : {}),
      can_reset: staff && row.user_id !== who.user.id });
  }
  return { rows, total, ...(view === "unfinished" ? { steps: steps.map(value => ({ label: PAGE.step[value], value })) } : {}) };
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
    : row.status === "pending" ? PAGE.status.waiting(span(now - row.at), reason)
    : row.status === "denied" ? PAGE.status.denied(await name(row.by), span(now - row.at))
    : row.status === "removed" ? PAGE.status.removed
    : row.status === "approved" ? PAGE.status.away(await name(row.by))
    : row.status === "started" ? PAGE.status.started(span(now - row.at))
    : row.by ? PAGE.status.letIn(await name(row.by), span(now - row.at)) : PAGE.status.verified(span(now - row.at), TEXT.how[row.via] ?? "");
  if (!member) status += ` ${row?.left_at ? PAGE.status.left(span(now - row.left_at)) : PAGE.status.notIn}`;
  const misses = (await signalsOf(ctx, guild, user, 0)).today;
  const link = GAME === "minecraft" ? await getLink(ctx, guild, user) : null;
  const roblox = await robloxLine(core, guild, user, (name, rank) => PAGE.roblox(plain(name), rank ? plain(rank) : null));
  const kick = KICKS && can && waiting ? await access.may("kick") : false;
  let remove = can && !!member && verified, missing = "";
  if (remove) {
    try {
      const why = await core.mayActOn(guild, who.user.id, user, "take roles from");
      if (why) { remove = false; missing = plain(why); }
    } catch { remove = false; missing = PAGE.refusal.busy; }
  }
  if (!staff) missing = PAGE.missing.notStaff;
  else if (!missing && KICKS && can && waiting && !kick) missing = PAGE.missing.kick;
  const signals = waiting && row ? signalsLine(row.signals, clean) : "";
  return {
    status_line: status, account_at: row?.account_at || madeAt(user), ...(member ? { joined_at: member.joinedAt } : {}), ...(row?.rules_at ? { rules_at: row.rules_at } : {}),
    ...(row?.answer ? { answer: plain(row.answer), question_line: PAGE.question(plain(settings.question)) } : {}),
    ...(waiting && reason ? { why_line: PAGE.why(reason) } : {}), ...(signals ? { signals_line: `${signals}.` } : {}),
    ...(misses > 0 ? { misses_line: PAGE.misses(misses) } : {}), ...(row && row.break_until > now ? { break_line: PAGE.onBreak(span(row.break_until - now)) } : {}),
    ...(roblox ? { roblox_line: roblox } : {}), ...(link ? { minecraft_line: PAGE.minecraft(plain(link.account_name), plain(link.edition)) } : {}),
    can_approve: can && waiting, can_deny: can && waiting, can_kick: kick, can_verify: can && !!member && !verified && !waiting, can_remove: remove,
    can_reset: can && !!row && (row.status === "denied" || row.break_until > now || misses > 0 || !!row.deny_reason), can_unlink: can && !!link,
    ...(missing ? { missing_line: missing } : {}),
  };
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

/** One part of the Settings tab, saved as /settings saves it. */
async function settings(args: Args, who: PageCaller, ctx: Ctx, core: VerificationCore) {
  void args; void who; void ctx; void core;
  throw new Error("not built");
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
const paging = { page: { type: "integer", minimum: 1, maximum: 1_000 } as JsonSchema, limit: { type: "integer", minimum: 1, maximum: 50 } as JsonSchema, q: { type: "string", maxLength: 100 } as JsonSchema };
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
const flags = fields(boolean, "set_up welcome_on roblox_on minecraft_on kicks_on channels_on");
const overviewOutput = object({
  ...fields(integer, "waiting passed unfinished missed"), newest_wait_at: number,
  ...fields(string, "setup_line oldest_line help_line never_line deny_all_title deny_all_line deny_all_label"),
  ...flags, settings: settingsOutput, panel,
  raid: object({ ...fields(string, "started_line mode_line ends_line"), can_deny_all: boolean }),
  quiet: object({ ...fields(integer, "young raid_at"), ...fields(string, "hint_line manual_line start_line"), can_start: boolean }, ["young", "raid_at", "can_start"]),
  days: list(object({ day: string, ...fields(integer, "passed waited missed") })),
}, []);

const personRow = object({
  ...fields(string, "id user_id name avatar tag tone account_line why_line answer signals_line roblox_line step_name account_age by_line deny_reason denials_line what line"),
  ...fields(number, "at"), misses: integer,
  ...fields(boolean, "can_approve can_deny can_kick can_reset"),
}, ["id", "user_id", "name", "avatar", "at"]);
const peopleOutput = object({ rows: list(personRow), total: integer, steps: list(choice), whats: list(choice) }, ["rows", "total"]);

const personFlags = fields(boolean, "can_approve can_deny can_kick can_verify can_remove can_reset can_unlink");
const personOutput = object({
  ...personFlags, ...fields(number, "account_at joined_at rules_at"),
  ...fields(string, "status_line answer question_line why_line signals_line misses_line break_line roblox_line minecraft_line missing_line"),
}, Object.keys(personFlags));

const actInput = object({
  action: oneOf("approve", "deny", "deny_all", "verify", "remove", "reset", "unlink", "raid_on", "raid_end", "raid_keep", "post_panel"),
  member, reason: { type: "string", maxLength: 200 }, remove: boolean, before: number,
  verification_raidFor: { type: "integer", minimum: 300_000, maximum: 86_400_000 },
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
  part: oneOf(...Object.keys(SETTINGS_PARTS)),
  ...fields(string, "challenge review raidMode minecraftNames"),
  question: { type: "string", maxLength: 200 }, goodAnswer: { type: "string", maxLength: 300 },
  rules: { type: "string", maxLength: 1000 }, panelMessage: { type: "string", maxLength: 1000 },
  ...fields(member, "verification_rulesChannel verification_staffChannel verification_logChannel verification_verifiedRole verification_unverifiedRole verification_sendTo"),
  verification_alsoGive: { ...ids, maxItems: 5 } as JsonSchema, verification_staffRoles: { ...ids, maxItems: 25 } as JsonSchema,
  ...fields(integer, "verification_newAccounts verification_staffYounger verification_raidLasts verification_removeAfter raidAt"),
  ...fields(boolean, "checkNames agreeRules beforeSetup robloxRequired minecraftRequired minecraftOnePer hideVerify removeMisses"),
}, ["part"]);

const done = object({ done: string });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: {
      needs, run: overview, output: overviewOutput,
      input: object({ part: oneOf("panel"), panelMessage: { type: "string", maxLength: 1000 } }, []),
      empty: { waiting: 0, passed: 0, unfinished: 0, missed: 0, days: [], set_up: false, welcome_on: false, roblox_on: false, minecraft_on: false, kicks_on: false, channels_on: false },
    },
    people: {
      needs, run: people, output: peopleOutput, empty: { rows: [], total: 0 },
      input: object({
        ...paging, view: oneOf("waiting", "unfinished", "turned", "activity", "member"), member,
        age: oneOf("any", "day", "week", "month", "older"), since: oneOf("day", "week", "month", "quarter"),
        step: oneOf("any", "emoji", "question", "agree", "roblox", "minecraft", "break", "none"),
        show: oneOf("denied", "removed"), what: oneOf("all", "pass", "staff", "miss", "start", "join", "kick"), when: oneOf("day", "week", "month"),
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
