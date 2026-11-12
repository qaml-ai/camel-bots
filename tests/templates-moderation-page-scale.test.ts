// Moderation's dashboard at scale: 10,000 cases over 2,000 members in guild A, and 300 in guild B under the same case
// and member ids, written straight into the bot's database in a few big inserts. Texts are 500 characters, many of
// them all `"` and `\` (two characters of JSON each) or emoji, and the first open cases and their appeals, the newest
// History page and member 0's Record are built from the longest rows the page can get. Every list pages,
// filters and searches with totals that match counts of our own; every answer stays under camel's 64,000 characters at
// a list's largest page and at a limit of 200 (held to that page); every read is timed, the slowest of each handler
// printed; and neither server's rows reach the other's answers. The handlers are templates/lib/moderation/dashboard.ts;
// the rig is templates-moderation-rig.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { IDS, PAGE_PEOPLE, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { ADA, BO, DAY, HOUR, rigWith, skip } from "./templates-moderation-rig.ts";

const options = { skip, timeout: 600_000 };
const A = IDS.guildA, B = IDS.guildB;
const MINUTE = 60_000;
const MEMBERS = 2_000, CASES = 10_000, IN_B = 300;
/** Cases 1 to 60: open Protect minors flags with appeals, on members 0 to 9, each part of their rows as long as it gets, 29½ days old (Needs a look keeps 30 days, so they lead it). */
const WORST = 60;
/** The newest cases: warns and notes on member 0 by a moderator with the longest name, their reasons all `"` and `\`. */
const NEWEST = 50;
/** A case with Discord's longest message (4,000 characters, all `"` and `\`), a long appeal and its answer. */
const LONG = 5_000;
/** Each list's largest page (the spec's `most`). */
const MOST = { open: 25, appeals: 25, all: 50, member: 25, people: 100 } as const;
/** Generous bounds: a whole call, and one statement (the bot database's own limit). */
const CALL_MS = 5_000, STATEMENT_MS = 1_000;
/** "Strikes last": the setting's default, which these tests leave alone. */
const STRIKES_LAST = 30 * DAY;

// ── The seed ──

/** `start`, then `unit` over and over, to exactly `length` UTF-16 units (an "x" fills what an emoji can't). */
function fillTo(start: string, length: number, unit: string): string {
  let text = start;
  while (text.length + unit.length <= length) text += unit;
  return text + "x".repeat(length - text.length);
}
/** All `"` and `\`: escaping's worst. */
const quotes = (length: number, start = "") => fillTo(start, length, `"\\`);
const STYLES = [
  (start: string, length: number) => quotes(length, start),
  (start: string, length: number) => fillTo(start, length, "🐫😀"),
  (start: string, length: number) => fillTo(start, length, "you are so rude to everyone here "),
];
const SAME = (mark: string) => fillTo(`${mark} the same message from many people `, 500, "buy cheap followers now ");

const memberId = (n: number) => `5${String(n).padStart(17, "0")}`;
const tag = (n: number) => String(n).padStart(4, "0");
/** A member's name: 32 characters of `"` and `\` (members 0 to 9 among them), emoji, % and _, plain, or none (the page says "Member"). */
function nameFor(n: number): string {
  if (n % 97 === 0 && n > 0) return "";
  if (n < 10 || n % 10 === 0) return quotes(32, tag(n));
  if (n % 10 === 1) return `${tag(n)} ${"🐫".repeat(13)}`;
  if (n % 10 === 2) return `${tag(n)} 50%_off \\o/`;
  return `Alpha ${tag(n)}`;
}
const avatarFor = (n: number) => [`https://cdn.discordapp.com/avatars/${memberId(n)}/${"a1b2c3d4".repeat(4)}.png`, `https://media.example/a/${n}.png`, ""][n % 3]!;

const DEE = PAGE_PEOPLE.staff.user;
const QUOTED = { id: "300000000000000007", name: quotes(32) };
const STAFF = [ADA, BO, DEE, QUOTED, { id: "300000000000000008", name: "" }];
const HANDLERS = [ADA.id, BO.id, "", "300000000000000009"];
const KINDS = ["remove", "unsure", "warn", "urgent", "remove", "safety", "timeout", "note", "remove", "ban", "unsure", "kick", "remove",
  "discord-ban", "warn", "untimeout", "urgent", "unban", "note", "purge", "unstrike", "discord-kick", "discord-timeout", "discord-unban", "allowappeals"];
const BOT_KINDS = ["remove", "unsure", "urgent", "safety"];
const RULES: Record<string, string[]> = { remove: ["respect", "hate", "words", "invites", "spam", "sexual"], unsure: ["respect", "sexual", "hate"], urgent: ["threats", "minors"], safety: ["selfharm"] };
const AI_RULES = new Set(["respect", "hate", "sexual", "spam", "threats", "minors", "selfharm"]);
/** The last one isn't a channel of the server any more. */
const CHANNELS = [IDS.general, "200000000000000031", "200000000000000032", "200000000000000099"];
const LENGTHS = [10 * MINUTE, HOUR, DAY, 7 * DAY];

/** When the seed was written: every case's time is counted back from it. */
let SEEDED = 0;

/**
 * How long ago guild A's case i was: the worst block 29½ days, the rest from under 60 days back to now. No case sits
 * within 90 minutes of a whole number of days back, so the 7- and 30-day windows (History's, the strikes', Needs a
 * look's) hold the same cases however long the run takes; the newest 100 are from the last 80 minutes, so "today" has
 * some at any hour but the first.
 */
function ageOf(i: number): number {
  if (i <= WORST) return 29 * DAY + 12 * HOUR - i * MINUTE;
  const rank = CASES - i;
  if (rank < 100) return (10 + rank * 0.7) * MINUTE;
  return Math.floor((rank * 60) / CASES) * DAY + (90 + ((rank * 7_919) % 1_260)) * MINUTE;
}

/** Whose guild A's case i is: members 0 to 9 have about a hundred each (so the worst block's are flagged often), member 0 the newest. */
function memberOf(i: number): number {
  if (i <= WORST) return (i - 1) % 10;
  if (i > CASES - NEWEST) return 0;
  if (i > 9_000) return i % 10;
  return (i * 7) % MEMBERS;
}

function statusOf(kind: string, i: number, bot: boolean): string {
  const s = (i * 31) % 12;
  if (bot && s < 3) return "open";
  if (s === 7) return "undone";
  if (bot && (s === 8 || s === 9) && (kind === "unsure" || kind === "safety")) return "dismissed";
  if (s === 10 && kind === "safety") return "onit";
  return "right";
}

function notesFor(kind: string, rule: string, i: number, worst: boolean, status: string): string {
  const why = { name: "Why", value: "It breaks the rule **Be respectful**. \\*really\\*" };
  if (worst) return JSON.stringify({ kind: "minorsHeld", embed: { title: "Urgent · Protect minors", fields: [why] }, ban: 1_234 });
  switch (kind) {
    case "remove": return i % 13 === 0 ? "" : JSON.stringify({ kind: "removal", embed: { title: "Removed · Be respectful", fields: [why] } });
    case "unsure": return JSON.stringify({ kind: "unsure", embed: { title: `${status === "open" || i % 2 ? "Unsure" : "Deleted"} · Be respectful`, fields: [why] } });
    case "urgent": return JSON.stringify(rule === "minors" ? { kind: "minorsHeld", embed: { title: `${i % 4 ? "Urgent" : "Deleted"} · Protect minors`, fields: [why] } }
      : { kind: "urgent", embed: { title: "Urgent · No threats or doxxing", fields: [why] } });
    case "safety": return JSON.stringify({ kind: "safety", embed: { title: "Check on them", fields: [why] } });
    case "warn": case "timeout": case "kick": case "ban": case "note":
      return i % 3 ? "" : JSON.stringify({ kind: "staff", embed: { title: "Staff action", fields: kind === "ban" && i % 2 ? [{ name: "Length", value: "7 days" }] : [] } });
    default: return "";
  }
}

type Seeded = Record<string, string | number>;

/** Case i of a server, as the bot keeps it. Guild B's are member i - 1's, named Bravo; each server's words carry its mark. */
function caseIn(guild: string, i: number): Seeded {
  const inA = guild === A, worst = inA && i <= WORST, newest = inA && i > CASES - NEWEST, long = inA && i === LONG;
  const n = inA ? memberOf(i) : i - 1, mark = inA ? "GUILD-A" : "GUILD-B";
  const kind = worst ? "urgent" : newest ? (i % 2 ? "note" : "warn") : long ? "remove" : KINDS[i % KINDS.length]!;
  const bot = BOT_KINDS.includes(kind), rules = RULES[kind];
  const rule = worst ? "minors" : long ? "respect" : rules ? rules[i % rules.length]! : "";
  const at = SEEDED - Math.round(inA ? ageOf(i) : i * 2 * HOUR + 30 * MINUTE);
  const appealed = worst || long || (["remove", "warn", "timeout", "ban", "kick"].includes(kind) && i % 7 === 6);
  const answer = worst ? "" : long ? "kept" : ["accepted", "kept", ""][Math.floor(i / 7) % 3]!;
  const status = appealed && answer ? answer : worst ? "open" : statusOf(kind, i, bot);
  const strikes = kind === "urgent" ? 2 : kind === "warn" ? 1 : kind === "remove" ? (rule === "hate" ? 2 : rule === "invites" && i % 2 ? 0 : 1) : 0;
  const look = worst ? 0 : Math.floor(i / KINDS.length) % 5;
  const text = long ? quotes(4_000, `${mark} ${i} `) : !bot || look === 4 ? "" : look === 3 ? SAME(mark)
    : STYLES[look]!(`${mark} ${i} `, i % 50 === 1 ? 2_000 : 500);
  const ticket = worst || answer ? -1 : Math.floor(i / 7) % 11;
  const appeal = appealed ? JSON.stringify({
    what: STYLES[worst || long || i % 2 ? 0 : 1]!(`${mark} appeal ${i} `, 1_000), why: quotes(500, `${mark} why `), at: Math.min(at + 30 * MINUTE, SEEDED), gone: i % 2 === 0,
    ...(answer ? { answer, note: quotes(500, `${mark} note `) } : {}),
    ...(ticket === 2 ? { ticket: 12, ticketChannel: "200000000000000033" } : ticket === 5 ? { ticket: 7 } : {}),
  }) : "";
  const by = bot ? { id: "", name: "" } : newest ? QUOTED : STAFF[i % STAFF.length]!;
  const reason = long ? quotes(500, `${mark} why `) : bot ? (i % 4 === 0 ? "It breaks the rule **Be respectful**." : "")
    : kind === "unstrike" ? `#${Math.max(1, i - 40)}` : kind === "purge" ? `${(i % 90) + 2} messages in <#${IDS.general}>`
      : kind.startsWith("discord-") ? (i % 2 ? "Raiding" : "") : kind === "untimeout" || kind === "unban" ? "Served their time"
        : kind === "allowappeals" ? "" : STYLES[newest || i % 2 ? 0 : 2]!(`${mark} ${i} `, 500);
  const until = worst ? SEEDED + 7 * DAY : kind === "timeout" ? at + LENGTHS[i % 4]! : kind === "discord-timeout" ? at + HOUR
    : kind === "urgent" ? at + DAY : kind === "remove" && i % 6 === 0 ? at + 10 * MINUTE : 0;
  return {
    guild_id: guild, case_id: i, user_id: memberId(n), user_name: inA ? (i % 7 === 0 && !worst && !newest ? "" : nameFor(n)) : `Bravo ${tag(n)}`,
    user_avatar: i % 5 === 0 ? "" : avatarFor(n), kind, rule_id: rule, strikes, cleared: strikes && i % 17 === 0 ? 1 : 0,
    by_id: by.id, by_name: by.name, reason, channel_id: bot ? CHANNELS[i % 4]! : "", message_id: bot ? `7${String(i).padStart(17, "0")}` : "",
    text, files: bot && (i % 11 === 0 || long) ? JSON.stringify(["a.png", "b.png"]) : "", score: AI_RULES.has(rule) ? 0.8 + (i % 20) / 100 : 0,
    status, appeal, timed_out_until: until, notes: notesFor(kind, rule, i, worst, status), at,
    handled_by: bot && status !== "open" ? HANDLERS[i % 4]! : "",
  };
}

/** Rows into a table in one statement: a JSON list, read back with json_each. */
function insertRows(rig: TemplateRig, table: string, rows: Seeded[]) {
  const columns = Object.keys(rows[0]!);
  rig.execIn(String(rows[0]!.guild_id), `insert into ${table} (${columns.join(", ")}) select ${columns.map(column => `json_extract(value, '$.${column}')`).join(", ")} from json_each(?)`, JSON.stringify(rows));
}

type Timed = { sql: string; ms: number };
let timing: Timed[] | null = null;
/** Times each statement the bot's code runs, at the database (run.sql keeps the statements, not their times). */
function timeStatements(rig: TemplateRig) {
  for (const guild of [A, B]) {
    const db = (rig as unknown as { store(guild: string): Record<"query" | "exec", (sql: string, params: unknown[]) => unknown> }).store(guild);
    for (const method of ["query", "exec"] as const) {
      const real = db[method].bind(db);
      db[method] = (sql, params) => {
        const started = performance.now();
        try { return real(sql, params); } finally { timing?.push({ sql, ms: performance.now() - started }); }
      };
    }
  }
}

async function seed(): Promise<TemplateRig> {
  const rig = await rigWith();
  await rig.command("mod history", {}, { guild: B });
  SEEDED = Date.now();
  const started = performance.now();
  for (const [guild, count] of [[A, CASES], [B, IN_B]] as const) {
    const rows = Array.from({ length: count }, (_, k) => caseIn(guild, k + 1));
    for (let k = 0; k < rows.length; k += 1_000) insertRows(rig, "moderation_cases", rows.slice(k, k + 1_000));
  }
  insertRows(rig, "moderation_members", Array.from({ length: MEMBERS }, (_, n) => ({ guild_id: A, user_id: memberId(n), first_seen: SEEDED - 90 * DAY, messages: 10, no_appeals: n % 50 === 0 ? 1 : 0 })));
  const raiders = Array.from({ length: 500 }, (_, k) => `6${String(k).padStart(17, "0")}`);
  insertRows(rig, "moderation_raids", [
    { guild_id: A, raid_id: 1, started_at: SEEDED - 3 * DAY, last_sign_at: SEEDED - 3 * DAY, ends_at: SEEDED - 3 * DAY + HOUR, signs: "", counts: JSON.stringify({ deleted: 1, timedOut: 0, held: 0, banned: 0, ban: 0 }), raiders: "[]", state: "off" },
    { guild_id: A, raid_id: 2, started_at: SEEDED - 4 * MINUTE, last_sign_at: SEEDED - MINUTE, ends_at: SEEDED + HOUR, signs: "12 joins in a minute\nThe same message from 30 accounts", counts: JSON.stringify({ deleted: 40, timedOut: 12, held: 3, banned: 0, ban: 0 }), raiders: JSON.stringify(raiders), state: "on" },
  ]);
  const bytes = [A, B].reduce((total, guild) => total + rig.queryIn<{ bytes: number }>(guild, "select sum(length(text) + length(reason) + length(appeal) + length(notes)) as bytes from moderation_cases")[0]!.bytes, 0);
  console.log(`seed: ${CASES + IN_B} cases (${Math.round(bytes / 1024)} K characters of text, reasons, appeals and notes) in ${Math.round(performance.now() - started)} ms`);
  timeStatements(rig);
  return rig;
}

let seeded: Promise<TemplateRig> | undefined;
const rigAtScale = () => (seeded ??= seed());
after(async () => { if (seeded) (await seeded).close(); });

// ── Reading, timed and measured ──

type Read = { handler: string; guild: string; args: Record<string, unknown>; ms: number; wallMs: number; chars: number; json: string; statement: Timed; gets: number };
const reads: Read[] = [];

/**
 * What a fetch's Discord reads cost the live host in GETs (src/discord/host.ts): a permission read is the member, the
 * server and its roles; a channel list is one GET, or three when a channel shuts someone out (the bot's own view is
 * worked out then); botRole is the bot's member and the roles.
 */
const GETS: Record<string, number> = { memberPermissions: 3, listChannels: 3, fetchMember: 1, getServer: 1, listRoles: 1, botRole: 2 };
/**
 * A person's window reads role order for its flags (core.mayActOn, botMayActOn); a case's, the name of who handled it,
 * and (code review ruling 22) whether the bot's role is above a member whose staff timeout is still on, as the
 * Appeals list does for such a timeout's appeal.
 */
const ROLE_ORDER = ["fetchMember", "getServer", "listRoles", "botRole"];
const ALSO: Record<string, readonly string[]> = { person: ROLE_ORDER, case: ROLE_ORDER, "cases appeals": ROLE_ORDER };
/**
 * Security round one, ruling 14: a fetch makes at most one permission read (for the flags that take Ban, Kick or
 * Timeout Members, or staff for someone camel doesn't call a manager) and one channel list; History and People ask
 * Discord nothing. The fetch's GETs, at most.
 */
function heldToTheBound(handler: string, args: Record<string, unknown>, run: Run): number {
  const at = `moderation_${handler} ${JSON.stringify(args)}`, asked = new Map<string, number>();
  for (const call of run.calls) asked.set(call.method, (asked.get(call.method) ?? 0) + 1);
  if (handler === "people" || (handler === "cases" && args.view === "all")) assert.deepEqual(run.calls, [], `${at} asks Discord nothing`);
  assert.ok((asked.get("memberPermissions") ?? 0) <= 1, `${at}: ${asked.get("memberPermissions")} permission reads`);
  assert.ok((asked.get("listChannels") ?? 0) <= 1, `${at}: ${asked.get("listChannels")} channel lists`);
  if (handler === "case") assert.ok((asked.get("fetchMember") ?? 0) <= 1, `${at}: ${asked.get("fetchMember")} members`);
  const also = [...(ALSO[handler] ?? []), ...(ALSO[`${handler} ${String(args.view)}`] ?? [])];
  assert.deepEqual([...asked.keys()].filter(method => method !== "memberPermissions" && method !== "listChannels" && !also.includes(method)), [], `${at}: nothing else`);
  return run.calls.reduce((gets, call) => gets + (GETS[call.method] ?? 1), 0);
}

/**
 * A page data read, as `who` (the owner by default, so every flag and line is drawn): ok, under camel's result limit,
 * under CALL_MS, and no statement past STATEMENT_MS. Each is kept for the timing table and the two servers' check.
 */
async function read<T = Record<string, any>>(rig: TemplateRig, handler: string, args: Record<string, unknown> = {}, who: PagePerson = "owner"): Promise<T> {
  timing = [];
  const started = performance.now();
  const run = await rig.pageAs(who, "data", `moderation_${handler}`, args);
  const ms = performance.now() - started, timed = timing;
  timing = null;
  assert.equal(run.outcome.ok, true, `moderation_${handler} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}`);
  const json = JSON.stringify(run.outcome.result);
  const statement = timed.reduce((slowest, next) => (next.ms > slowest.ms ? next : slowest), { sql: "", ms: 0 });
  const gets = heldToTheBound(handler, args, run);
  reads.push({ handler, guild: PAGE_PEOPLE[who].guild, args, ms, wallMs: run.outcome.wallMs, chars: json.length, json, statement, gets });
  assert.ok(json.length <= PAGE_LIMITS.resultCharacters, `moderation_${handler} ${JSON.stringify(args)}: ${json.length} characters of JSON`);
  assert.ok(ms < CALL_MS, `moderation_${handler} ${JSON.stringify(args)}: ${Math.round(ms)} ms`);
  assert.ok(statement.ms < STATEMENT_MS, `moderation_${handler} ${JSON.stringify(args)}: ${Math.round(statement.ms)} ms on ${statement.sql}`);
  return run.outcome.result as T;
}

type Row = Record<string, unknown> & { id: string | number };
type List = { rows: Row[]; total: number };
/** Each list's heaviest page seen (its JSON characters), by label: the size test reads it again at a limit of 200. */
const largest = new Map<string, { page: number; chars: number }>();

/**
 * A list's pages at `limit` (every one, or the first, a middle one and the last) and one past the last: each with the
 * whole total and its own slice of `expected`, the one past the end `{ rows: [], total }`. The rows read, in order.
 */
async function pages(rig: TemplateRig, label: string, handler: string, args: Record<string, unknown>, limit: number,
  expected: ReadonlyArray<string | number>, every: boolean, who: PagePerson = "owner"): Promise<Row[]> {
  const last = Math.ceil(expected.length / limit);
  const which = every ? Array.from({ length: last + 1 }, (_, k) => k + 1) : [...new Set([1, Math.max(1, Math.ceil(last / 2)), Math.max(1, last), last + 1])];
  const rows: Row[] = [];
  for (const page of which) {
    const list = await read<List>(rig, handler, { ...args, page, limit }, who);
    assert.deepEqual({ total: list.total, ids: list.rows.map(row => row.id) }, { total: expected.length, ids: expected.slice((page - 1) * limit, page * limit) }, `${label}: page ${page} of ${last}`);
    if (page > last) assert.deepEqual(list, { rows: [], total: expected.length }, `${label}: past the last page`);
    rows.push(...list.rows);
    const chars = JSON.stringify(list).length;
    if (chars > (largest.get(label)?.chars ?? 0)) largest.set(label, { page, chars });
  }
  return rows;
}

// ── What we count ourselves ──

const OPEN_EVER = "status = 'open' and by_id = '' and kind in ('remove', 'unsure', 'urgent', 'safety') and notes not like '%\"raid\":true%'";
/** Needs a look: the open cases of the last 30 days (bind `lookSince()`). */
const OPEN = `${OPEN_EVER} and at > ?`;
const lookSince = () => Date.now() - 30 * DAY;
/** Each view's rows and order, in our own words. */
const VIEWS = {
  open: { where: OPEN, order: "kind <> 'urgent', kind <> 'safety', case_id" },
  appeals: { where: "appeal <> '' and json_type(appeal, '$.answer') is null and status in ('open', 'right')", order: "json_extract(appeal, '$.at'), case_id" },
  all: { where: "1 = 1", order: "case_id desc" },
  member: { where: "user_id = ?", order: "case_id desc" },
};
function caseIds(rig: TemplateRig, guild: string, where: string, params: Array<string | number>, order: string): number[] {
  return rig.queryIn<{ case_id: number }>(guild, `select case_id from moderation_cases where guild_id = ? and (${where}) order by ${order}`, guild, ...params).map(row => row.case_id);
}
const countOf = (rig: TemplateRig, guild: string, where: string, ...params: Array<string | number>) =>
  rig.queryIn<{ n: number }>(guild, `select count(*) as n from moderation_cases where guild_id = ? and (${where})`, guild, ...params)[0]!.n;

/** The server's midnight: UTC, as nobody picked a time zone. */
const midnight = (now: number) => now - (now % DAY);
/** A check that counts "today", run again if midnight passed while it ran. */
async function today(check: () => Promise<void>) {
  const day = midnight(Date.now());
  try { await check(); } catch (error) { if (midnight(Date.now()) === day) throw error; await check(); }
}

const WHAT: Record<string, string> = {
  warn: "kind = 'warn'", timeout: "kind in ('timeout', 'discord-timeout')", kick: "kind in ('kick', 'discord-kick')",
  ban: "kind in ('ban', 'discord-ban')", remove: "kind in ('remove', 'urgent') and by_id = ''", note: "kind = 'note'",
};
const BY: Record<string, string> = { bot: "by_id = ''", staff: "by_id <> ''" };
type Filters = { what?: string; by?: string; when?: string; q?: string };
/** History's matches for its filters, in our own words: the name search by instr, not like. */
function historyIds(rig: TemplateRig, guild: string, filters: Filters, now = Date.now()): number[] {
  const where = ["1 = 1"], params: Array<string | number> = [];
  if (filters.what) where.push(WHAT[filters.what]!);
  if (filters.by) where.push(BY[filters.by]!);
  if (filters.when) {
    where.push(filters.when === "today" ? "at >= ?" : "at > ?");
    params.push(filters.when === "today" ? midnight(now) : now - (filters.when === "7d" ? 7 : 30) * DAY);
  }
  const q = filters.q?.trim() ?? "";
  if (/^\d+$/.test(q)) { where.push("(case_id = ? or user_id = ? or instr(user_name, ?) > 0)"); params.push(Number(q), q, q); }
  else if (q) { where.push("instr(lower(user_name), lower(?)) > 0"); params.push(q); }
  return caseIds(rig, guild, where.join(" and "), params, VIEWS.all.order);
}

type Person = { id: string; strikes: number; last_at: number; cases: number; name: string };
/** People as the list shows them, worked out here from every case: most strikes that still count, then the latest case. */
function peopleIn(rig: TemplateRig, guild: string, now = Date.now()): Person[] {
  const found = new Map<string, Person & { named: number }>();
  for (const c of rig.queryIn<{ case_id: number; user_id: string; user_name: string; strikes: number; cleared: number; status: string; at: number }>(guild,
    "select case_id, user_id, user_name, strikes, cleared, status, at from moderation_cases where guild_id = ?", guild)) {
    if (!c.user_id) continue;
    const person = found.get(c.user_id) ?? { id: c.user_id, strikes: 0, last_at: 0, cases: 0, name: "Member", named: 0 };
    person.cases += 1;
    person.last_at = Math.max(person.last_at, c.at);
    if (c.strikes > 0 && !c.cleared && c.status !== "undone" && c.status !== "accepted" && c.at > now - STRIKES_LAST) person.strikes += c.strikes;
    if (c.user_name && c.case_id > person.named) Object.assign(person, { name: c.user_name, named: c.case_id });
    found.set(c.user_id, person);
  }
  return [...found.values()].map(({ named: _, ...person }) => person)
    .sort((a, b) => b.strikes - a.strikes || b.last_at - a.last_at || (a.id < b.id ? -1 : 1));
}
const shown = (rows: Row[]) => rows.map(row => ({ id: row.id, strikes: row.strikes, last_at: row.last_at, cases: row.cases, name: row.name }));

// ── The lists ──

test("the seed: 10,000 cases over 2,000 members in guild A and 300 in guild B under the same case and member ids, every kind and status, 500-character texts, appeals waiting, strikes in and out of the window", options, async () => {
  const rig = await rigAtScale();
  const [a] = rig.query("select count(*) as cases, count(distinct user_id) as members, count(distinct kind) as kinds, count(distinct status) as statuses, max(case_id) as last from moderation_cases where guild_id = ?", A);
  assert.deepEqual({ ...a }, { cases: CASES, members: MEMBERS, kinds: 18, statuses: 7, last: CASES });
  const [b] = rig.queryIn(B, "select count(*) as cases, count(distinct user_id) as members from moderation_cases where guild_id = ?", B);
  assert.deepEqual({ ...b }, { cases: IN_B, members: IN_B });
  const aIds = new Set(rig.query<{ case_id: number }>("select case_id from moderation_cases").map(row => row.case_id));
  const aPeople = new Set(rig.query<{ user_id: string }>("select user_id from moderation_cases").map(row => row.user_id));
  const otherRows = rig.queryIn<{ case_id: number; user_id: string }>(B, "select case_id, user_id from moderation_cases");
  assert.equal(otherRows.filter(row => aIds.has(row.case_id)).length, IN_B, "case ids overlap across physical stores");
  assert.equal(new Set(otherRows.filter(row => aPeople.has(row.user_id)).map(row => row.user_id)).size, IN_B, "member ids overlap across physical stores");
  const now = Date.now();
  assert.ok(countOf(rig, A, "length(text) = 500") > 1_500);
  assert.ok(countOf(rig, A, "length(text) = 500 and instr(text, '\"\\\"\\') > 0") > 500, "texts of `\"` and `\\`");
  assert.ok(countOf(rig, A, "instr(text, '🐫') > 0") > 500, "texts of emoji");
  assert.ok(countOf(rig, A, VIEWS.appeals.where) > 2 * MOST.appeals, "appeals waiting");
  assert.ok(countOf(rig, A, "strikes > 0 and at > ?", now - STRIKES_LAST) > 1_000 && countOf(rig, A, "strikes > 0 and at <= ?", now - STRIKES_LAST) > 1_000, "strikes in and out of the window");
  assert.ok(countOf(rig, A, "kind = 'note'") > 500);
});

test("the overview counts all 10,000 cases: open as the open list's total, removed and undone today, the people with strikes, and the raid that is on", options, async () => {
  const rig = await rigAtScale();
  await today(async () => {
    const since = midnight(Date.now());
    const overview = await read(rig, "overview");
    assert.equal(overview.open, countOf(rig, A, OPEN, lookSince()));
    assert.ok(overview.open < countOf(rig, A, OPEN_EVER), "open cases older than 30 days aren't counted");
    assert.equal(overview.removed, countOf(rig, A, "by_id = '' and kind in ('remove', 'urgent') and at >= ?", since));
    assert.equal(overview.undone, countOf(rig, A, "by_id = '' and kind in ('remove', 'urgent') and status = 'undone' and at >= ?", since), "today's bot removals now undone");
    assert.equal(overview.people, peopleIn(rig, A).filter(person => person.strikes > 0).length);
    assert.equal(overview.raid.raid_id, "2");
    assert.equal(overview.raid.accounts, 500);
    assert.equal(overview.raid.ban_title, "Ban 500 accounts?");
  });
});

test("Needs a look pages through every open case of the last 30 days at its largest page, Urgent first, then Check on them, then the oldest; each page has the whole total, and past the last nothing; older open cases are left out", options, async () => {
  const rig = await rigAtScale();
  const expected = caseIds(rig, A, VIEWS.open.where, [lookSince()], VIEWS.open.order);
  assert.ok(expected.length > 10 * MOST.open, `${expected.length} open cases`);
  const older = countOf(rig, A, `${OPEN_EVER} and at <= ?`, lookSince());
  assert.ok(older > 10 * MOST.open, `${older} open cases older than 30 days, left out`);
  const rows = await pages(rig, "open", "cases", { view: "open" }, MOST.open, expected, true);
  assert.deepEqual(rows.slice(0, WORST).map(row => row.tag), Array(WORST).fill("Urgent"), "the worst block's urgent flags lead");
});

test("Appeals pages through every waiting appeal at its largest page, the oldest appeal first", options, async () => {
  const rig = await rigAtScale();
  const expected = caseIds(rig, A, VIEWS.appeals.where, [], VIEWS.appeals.order);
  assert.ok(expected.length > 4 * MOST.appeals, `${expected.length} appeals waiting`);
  await pages(rig, "appeals", "cases", { view: "appeals" }, MOST.appeals, expected, true);
});

test("History pages through all 10,000 cases newest first: page 1, a middle page and the last at its largest page, and past the last nothing", options, async () => {
  const rig = await rigAtScale();
  const expected = caseIds(rig, A, VIEWS.all.where, [], VIEWS.all.order);
  assert.equal(expected.length, CASES);
  await pages(rig, "all", "cases", { view: "all" }, MOST.all, expected, false);
  // A missing filter is "all": the same pages.
  await pages(rig, "all", "cases", { view: "all", what: "all", by: "all", when: "all" }, MOST.all, expected, false);
});

test("History's filters each count every match and page through them: what, by, when, and several together", options, async () => {
  const rig = await rigAtScale();
  const each: Filters[] = [
    ...Object.keys(WHAT).map(what => ({ what })), ...Object.keys(BY).map(by => ({ by })), ...["today", "7d", "30d"].map(when => ({ when })),
    { what: "remove", by: "bot", when: "30d" }, { what: "ban", by: "staff", when: "7d" }, { what: "note", when: "today" },
  ];
  for (const filters of each) {
    await today(async () => {
      const expected = historyIds(rig, A, filters);
      // Just after midnight (UTC) "today" can rightly hold nothing.
      assert.ok((expected.length > 0 || filters.when === "today") && expected.length < CASES, `${JSON.stringify(filters)}: ${expected.length} cases`);
      await pages(rig, `all ${JSON.stringify(filters)}`, "cases", { view: "all", ...filters }, MOST.all, expected, false);
    });
  }
});

test("History's search counts every match: a name in any case (case-insensitive, % and _ taken as written), a member's user id, a case number, and a search with filters", options, async () => {
  const rig = await rigAtScale();
  const searches: Array<{ filters: Filters; at?: (ids: number[]) => void }> = [
    { filters: { q: "ALPHA 012" } },
    { filters: { q: "%_" }, at: ids => assert.equal(ids.length, countOf(rig, A, "instr(user_name, '%_') > 0")) },
    { filters: { q: memberId(1_234) }, at: ids => assert.deepEqual(ids, caseIds(rig, A, "user_id = ?", [memberId(1_234)], "case_id desc")) },
    { filters: { q: " 9876 " }, at: ids => assert.deepEqual(ids, [9_876]) },
    { filters: { q: "alpha 01", what: "warn", by: "staff", when: "30d" } },
  ];
  for (const { filters, at } of searches) {
    const expected = historyIds(rig, A, filters);
    assert.ok(expected.length > 0, JSON.stringify(filters));
    at?.(expected);
    await pages(rig, `all ${JSON.stringify(filters)}`, "cases", { view: "all", ...filters }, MOST.all, expected, false);
  }
});

test("a member's Record pages through their hundred-odd cases newest first, and a member with a few has one page", options, async () => {
  const rig = await rigAtScale();
  for (const n of [0, 97, 1_999]) {
    const expected = caseIds(rig, A, VIEWS.member.where, [memberId(n)], VIEWS.member.order);
    if (n === 0) assert.ok(expected.length > 4 * MOST.member, `${expected.length} cases`);
    await pages(rig, `member ${n}`, "cases", { view: "member", member: memberId(n) }, MOST.member, expected, true);
  }
});

test("People pages by most strikes, then the latest case, with each person's strikes that still count, cases and newest name: who=strikes (also when left out), who=all, and searches", options, async () => {
  const rig = await rigAtScale();
  const everyone = peopleIn(rig, A), striking = everyone.filter(person => person.strikes > 0);
  assert.equal(everyone.length, MEMBERS);
  assert.ok(striking.length > MOST.people && striking.length < MEMBERS, `${striking.length} people with strikes`);
  const struck = await pages(rig, "people", "people", { who: "strikes" }, MOST.people, striking.map(person => person.id), true);
  assert.deepEqual(shown(struck), striking);
  await pages(rig, "people", "people", {}, MOST.people, striking.map(person => person.id), false);
  const all = await pages(rig, "people all", "people", { who: "all" }, MOST.people, everyone.map(person => person.id), true);
  assert.deepEqual(shown(all), everyone);
  for (const [q, who] of [["alpha 01", "all"], ["ALPHA 01", "strikes"], [memberId(7), "all"], ["%_", "all"]] as const) {
    const matching = new Set(rig.query<{ user_id: string }>("select distinct user_id from moderation_cases where guild_id = ? and (user_id = ? or instr(lower(user_name), lower(?)) > 0)", A, q, q).map(row => row.user_id));
    const expected = (who === "all" ? everyone : striking).filter(person => matching.has(person.id)).map(person => person.id);
    assert.ok(expected.length > 0, `${q}: someone matches`);
    await pages(rig, `people ${q} ${who}`, "people", { q, who }, MOST.people, expected, false);
  }
});

test("each list's heaviest page stays under camel's 64,000 characters at its largest limit and at a limit of 200 (held to that size), and so does the case with Discord's longest message", options, async () => {
  const rig = await rigAtScale();
  const lists = [
    ["open", "cases", { view: "open" }, MOST.open], ["appeals", "cases", { view: "appeals" }, MOST.appeals],
    ["all", "cases", { view: "all" }, MOST.all], ["member 0", "cases", { view: "member", member: memberId(0) }, MOST.member],
    ["people", "people", { who: "strikes" }, MOST.people], ["people all", "people", { who: "all" }, MOST.people],
  ] as const;
  const sizes: string[] = [];
  for (const [label, handler, args, most] of lists) {
    for (const page of new Set([1, largest.get(label)?.page ?? 1])) {
      const atMost = await read<List>(rig, handler, { ...args, page, limit: most });
      const at200 = await read<List>(rig, handler, { ...args, page, limit: 200 });
      assert.equal(atMost.rows.length, Math.min(most, atMost.total - (page - 1) * most), `${label} page ${page}: a full page`);
      assert.deepEqual({ total: at200.total, ids: at200.rows.map(row => row.id) }, { total: atMost.total, ids: atMost.rows.map(row => row.id) }, `${label} page ${page}: 200 is held to ${most}`);
      const chars = Math.max(JSON.stringify(atMost).length, JSON.stringify(at200).length);
      assert.ok(chars <= PAGE_LIMITS.resultCharacters, `${label} page ${page}: ${chars} characters`);
      sizes.push(`${label} page ${page} (${atMost.rows.length} rows): ${chars.toLocaleString("en-US")} characters`);
    }
  }
  const long = await read(rig, "case", { case: LONG });
  assert.equal(long.text.length, 4_000, "the case keeps the whole text");
  sizes.push(`case ${LONG} (4,000-character text, appeal and answer): ${JSON.stringify(long).length.toLocaleString("en-US")} characters`);
  console.log(`largest answers, of ${PAGE_LIMITS.resultCharacters.toLocaleString("en-US")}:\n  ${sizes.join("\n  ")}`);
});

test("guild B's 300 cases never show in guild A's answers, and guild A's 10,000 never in guild B's, for the same case numbers and members", options, async () => {
  const rig = await rigAtScale();
  const shared = memberId(5);
  // Guild B, read by Flo (Manage Server there): each list is B's own, counted and ordered as B's rows alone are.
  const inB = (view: keyof typeof VIEWS, params: Array<string | number> = []) => caseIds(rig, B, VIEWS[view].where, params, VIEWS[view].order);
  await pages(rig, "B open", "cases", { view: "open" }, MOST.open, inB("open", [lookSince()]), true, "otherServer");
  await pages(rig, "B appeals", "cases", { view: "appeals" }, MOST.appeals, inB("appeals"), true, "otherServer");
  await pages(rig, "B all", "cases", { view: "all" }, MOST.all, inB("all"), true, "otherServer");
  await pages(rig, "B all q", "cases", { view: "all", q: "alpha" }, MOST.all, [], true, "otherServer");
  await pages(rig, "B member", "cases", { view: "member", member: shared }, MOST.member, inB("member", [shared]), true, "otherServer");
  const peopleB = peopleIn(rig, B);
  assert.deepEqual(shown(await pages(rig, "B people all", "people", { who: "all" }, MOST.people, peopleB.map(person => person.id), true, "otherServer")), peopleB);
  await pages(rig, "B people", "people", { who: "strikes" }, MOST.people, peopleB.filter(person => person.strikes > 0).map(person => person.id), true, "otherServer");
  const overviewB = await read(rig, "overview", {}, "otherServer");
  assert.equal(overviewB.open, countOf(rig, B, OPEN, lookSince()));
  assert.equal(overviewB.raid, undefined, "guild A's raid is guild A's");
  assert.equal((await read(rig, "person", { member: shared }, "otherServer")).strikes, peopleB.find(person => person.id === shared)!.strikes);
  // A message's words: a safety rule's come as spoiler_text (look ruling 21), case 5 is one in each server.
  const words = (answer: Record<string, any>) => answer.text ?? answer.spoiler_text;
  assert.match(words(await read(rig, "case", { case: 5 }, "otherServer")), /^GUILD-B 5 /);
  const gone = await rig.pageAs("otherServer", "data", "moderation_case", { case: 9_876 });
  assert.equal(gone.outcome.reason, "refused");
  assert.equal(gone.outcome.error, "That case is gone.");
  // Guild A, for the same numbers and member: A's alone.
  assert.match(words(await read(rig, "case", { case: 5 })), /^GUILD-A 5 /);
  assert.equal((await read(rig, "person", { member: shared })).strikes, peopleIn(rig, A).find(person => person.id === shared)!.strikes);
  await pages(rig, "A member 5", "cases", { view: "member", member: shared }, MOST.member, caseIds(rig, A, VIEWS.member.where, [shared], VIEWS.member.order), true);
  // Every answer this file read, by server: nothing of the other server's in it.
  const fromB = reads.filter(found => found.guild === B), fromA = reads.filter(found => found.guild === A);
  assert.ok(fromB.length > 10 && fromA.length > 10);
  for (const found of fromA) assert.doesNotMatch(found.json, /GUILD-B|Bravo/, `${found.handler} ${JSON.stringify(found.args)} in guild A`);
  for (const found of fromB) {
    assert.doesNotMatch(found.json, /GUILD-A|Alpha/, `${found.handler} ${JSON.stringify(found.args)} in guild B`);
    const names = ((JSON.parse(found.json) as { rows?: Row[] }).rows ?? []).map(row => row.name).filter(name => name !== undefined);
    for (const name of names) assert.match(String(name), /^Bravo \d{4}$/, `${found.handler} ${JSON.stringify(found.args)} in guild B`);
  }
});

test("each fetch of the page, as the owner and as a manager, holds ruling 14's bound on Discord reads; a manager's staff flags cost none (the Record asks nothing); the GETs of each are printed", options, async () => {
  const rig = await rigAtScale();
  const fetches: Array<[string, Record<string, unknown>]> = [
    ["overview", {}], ["cases", { view: "open", page: 1, limit: 10 }], ["people", { who: "strikes", page: 1, limit: 10 }],
    ["cases", { view: "appeals", page: 1, limit: 10 }], ["cases", { view: "all", what: "all", by: "all", when: "all", page: 1, limit: 10 }],
    ["person", { member: memberId(0) }], ["cases", { view: "member", member: memberId(0), page: 1, limit: 10 }], ["case", { case: 1 }],
  ];
  const gets: Record<string, number[]> = {};
  for (const who of ["owner", "manager"] as const) {
    const before = reads.length;
    for (const [handler, args] of fetches) await read(rig, handler, args, who);
    gets[who] = reads.slice(before).map(found => found.gets);
  }
  const named = fetches.map(([handler, args]) => `${handler}${args.view ? ` ${args.view}` : ""}`);
  // Member 0's Record has strikes that count, so its flags need staff: the owner's is one permission read, a manager's none.
  const record = named.indexOf("cases member");
  assert.deepEqual([gets.owner![record], gets.manager![record]], [GETS.memberPermissions, 0]);
  console.log(`Discord GETs per fetch, at most (10,000 cases, the raid on):\n  ${named.map((name, i) => `${name}: owner ${gets.owner![i]}, manager ${gets.manager![i]}`).join("\n  ")}`);
});

test("every read answers in under 5 s with no statement past the database's 1 s, and the slowest read of each handler is printed", options, async () => {
  const rig = await rigAtScale();
  for (const n of [0, 1, 2, 9, 50, 97, 1_234, 1_999]) await read(rig, "person", { member: memberId(n) });
  // The newest case of each kind, the worst block's first and the longest.
  const newest = rig.query<{ id: number }>("select max(case_id) as id from moderation_cases where guild_id = ? group by kind", A).map(row => row.id);
  for (const id of [1, LONG, ...newest]) await read(rig, "case", { case: id });
  await read(rig, "overview");
  const handlers = ["overview", "cases", "people", "person", "case"];
  const lines = handlers.map(handler => {
    const timed = reads.filter(found => found.handler === handler);
    assert.ok(timed.length > 0, `${handler} was read`);
    const slowest = timed.reduce((most, next) => (next.ms > most.ms ? next : most));
    const statement = timed.reduce((most, next) => (next.statement.ms > most.statement.ms ? next : most)).statement;
    return `moderation_${handler}: slowest ${Math.round(slowest.ms)} ms (run's own wall ${slowest.wallMs} ms) of ${timed.length} reads, ${JSON.stringify(slowest.args)} in ${slowest.guild === A ? "guild A" : "guild B"}; slowest statement ${statement.ms.toFixed(1)} ms: ${statement.sql.replace(/\s+/g, " ").slice(0, 160)}`;
  });
  console.log(`slowest reads on ${hostname()} (10,000 cases, ${reads.length} reads):\n  ${lines.join("\n  ")}`);
  for (const found of reads) {
    assert.ok(found.ms < CALL_MS, `${found.handler} ${JSON.stringify(found.args)}: ${Math.round(found.ms)} ms`);
    assert.ok(found.statement.ms < STATEMENT_MS, `${found.handler} ${JSON.stringify(found.args)}: ${found.statement.ms} ms`);
  }
});
