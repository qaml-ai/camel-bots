import type { OpsBot, OpsHour, OpsSignup, OpsUser } from "@/api";

/**
 * The team's dashboard's figures (`/ops`), from /ops/mcp's rows: the same definitions as the claude.ai dashboard it
 * replaces. "Outside" is everyone but the team's accounts (OPS_MCP_USERS and operator-made ones, `team` in the rows).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const outside = <T extends { team: boolean }>(rows: T[]): T[] => rows.filter((row) => !row.team);

export interface Kpis {
  /** Outside accounts. */
  signups: number;
  /** Of them, with a bot. */
  built: number;
  /** Of them, with a published (live) bot. */
  published: number;
  /** Outside bots that handled an event in the last 7 days, and how many events. */
  activeBots: number;
  events: number;
  /** Outside accounts' own Discord apps, and how many of those need a new token. */
  ownApps: number;
  needsToken: number;
}

export function kpis(users: OpsUser[], bots: OpsBot[]): Kpis {
  const people = outside(users), theirs = outside(bots);
  const apps = people.flatMap((user) => user.own_apps);
  return {
    signups: people.length,
    built: people.filter((user) => user.bots > 0).length,
    published: people.filter((user) => user.live_bots > 0).length,
    activeBots: theirs.filter((bot) => bot.events_7d > 0).length,
    events: theirs.reduce((sum, bot) => sum + bot.events_7d, 0),
    ownApps: apps.length,
    needsToken: apps.filter((app) => app.status === "needs_token").length,
  };
}

export const count = (value: number) => value.toLocaleString("en-US");

/** The page's one-line summary. */
export function takeaway(k: Kpis): string {
  const tokens = k.needsToken ? ` ${count(k.needsToken)} of ${count(k.ownApps)} own Discord apps need a new token.` : "";
  return `${count(k.signups)} outside people have signed up; ${count(k.published)} published a bot and ${count(k.activeBots)} of their bots handled ${count(k.events)} events this week.${tokens}`;
}

export interface FunnelStep {
  step: string;
  users: number;
  /** Of the step before (null for the first, or when the one before had none). */
  share: number | null;
  /** Whether this step loses the most people of any (and loses some). */
  worst: boolean;
}

/** Outside accounts at each step: signed up, made a bot, published one, a bot in use in the last 7 days. */
export function funnel(users: OpsUser[]): FunnelStep[] {
  const people = outside(users);
  const steps = [
    { step: "Signed up", users: people.length },
    { step: "Made a bot", users: people.filter((user) => user.bots > 0).length },
    { step: "Published", users: people.filter((user) => user.live_bots > 0).length },
    { step: "Bot in use", users: people.filter((user) => user.events_7d > 0).length },
  ];
  const losses = steps.map((entry, index) => (index ? steps[index - 1].users - entry.users : 0));
  const worst = losses.indexOf(Math.max(...losses));
  return steps.map((entry, index) => ({
    ...entry,
    share: index && steps[index - 1].users ? entry.users / steps[index - 1].users : null,
    worst: index === worst && losses[index] > 0,
  }));
}

export interface HourBar {
  /** The hour's start, ms. */
  at: number;
  ok: number;
  failed: number;
}

/**
 * Outside bots' events per UTC hour over the last `hours` (every kind summed), oldest first, one bar per hour: hours
 * with none are 0, the current hour last.
 */
export function activityByHour(rows: OpsHour[], hours: number, now = Date.now()): HourBar[] {
  const by = new Map<number, HourBar>();
  for (const row of rows) {
    if (row.team) continue;
    const at = Date.parse(row.hour);
    const bar = by.get(at) ?? { at, ok: 0, failed: 0 };
    bar.ok += row.ok;
    bar.failed += row.failed;
    by.set(at, bar);
  }
  const last = Math.floor(now / HOUR) * HOUR;
  return Array.from({ length: hours }, (_, index) => {
    const at = last - (hours - 1 - index) * HOUR;
    return by.get(at) ?? { at, ok: 0, failed: 0 };
  });
}

export interface SignupDays {
  /** YYYY-MM-DD (UTC), oldest first, every day of the range. */
  days: string[];
  /** Sources, most sign-ups first; past `most`, the rest fold into "other". */
  sources: string[];
  /** counts[day][source] */
  counts: Array<Record<string, number>>;
  total: number;
}

/** Outside sign-ups per UTC day over the last `days` (today last), by source. */
export function signupsByDay(rows: OpsSignup[], days: number, now = Date.now(), most = 5): SignupDays {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.source, (totals.get(row.source) ?? 0) + row.count);
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([source]) => source);
  const kept = ranked.length > most ? ranked.slice(0, most - 1) : ranked;
  const sources = ranked.length > most ? [...kept, "other"] : kept;
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const list = Array.from({ length: days }, (_, index) => new Date(today - (days - 1 - index) * DAY).toISOString().slice(0, 10));
  const at = new Map(list.map((day, index) => [day, index]));
  const counts = list.map(() => Object.fromEntries(sources.map((source) => [source, 0])) as Record<string, number>);
  let total = 0;
  for (const row of rows) {
    const index = at.get(row.day);
    if (index === undefined) continue;
    counts[index][kept.includes(row.source) ? row.source : "other"] += row.count;
    total += row.count;
  }
  return { days: list, sources, counts, total };
}

/** An own app as the tables show it: "Mochi App (ready)". */
export const appLabel = (app: { name: string; status: string }) => `${app.name} (${app.status})`;

/** A user row for the table: own apps as one sortable, searchable string. */
export type UserRow = Omit<OpsUser, "own_apps"> & { own_apps: string; apps: OpsUser["own_apps"] };
export const userRows = (users: OpsUser[]): UserRow[] => users.map((user) => ({ ...user, own_apps: user.own_apps.map(appLabel).join(", "), apps: user.own_apps }));

export type SortDir = 1 | -1;
export interface Sort<K extends string> {
  key: K;
  dir: SortDir;
}
/** Text columns sort A to Z first; numbers and times, highest and newest first. */
const TEXT_KEYS = ["name", "owner", "ref", "runs_on", "own_apps"];
export function nextSort<K extends string>(sort: Sort<K>, key: K): Sort<K> {
  return { key, dir: sort.key === key ? (-sort.dir as SortDir) : TEXT_KEYS.includes(key) ? 1 : -1 };
}
/** Numbers as numbers, everything else as text; nulls as "" (first going up, last going down). */
export function sortRows<T extends object>(rows: T[], sort: Sort<string>): T[] {
  const value = (row: T) => {
    const raw = (row as Record<string, unknown>)[sort.key];
    return typeof raw === "number" ? raw : raw == null ? "" : String(raw);
  };
  return [...rows].sort((a, b) => {
    const left = value(a), right = value(b);
    return (left < right ? -1 : left > right ? 1 : 0) * sort.dir;
  });
}

const has = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());
/** By name, own apps or where they came from; the team's only when asked. */
export const filterUsers = (rows: UserRow[], query: string, team: boolean) =>
  rows.filter((row) => (team || !row.team) && (!query.trim() || has(`${row.name} ${row.own_apps} ${row.ref ?? ""}`, query)));
/** By name, owner or what it runs on; the team's only when asked. */
export const filterBots = (rows: OpsBot[], query: string, team: boolean) =>
  rows.filter((row) => (team || !row.team) && (!query.trim() || has(`${row.name ?? ""} ${row.owner ?? ""} ${row.runs_on}`, query)));

/** "5m ago", "3h ago", "2d ago"; "" for never. */
export function shortAgo(at: string | null, now = Date.now()): string {
  if (!at) return "";
  const minutes = Math.max(0, (now - Date.parse(at)) / 60_000);
  return minutes < 60 ? `${Math.round(minutes)}m ago` : minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

/** "Oct 9, 14:03", local time. */
export function when(at: string | null): string {
  if (!at) return "";
  const date = new Date(at);
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

/** "$521" of "$1,000", and the share spent (null without a cap). */
export function spend(spent: number | null, cap: number | null): { spent: string; cap: string | null; share: number | null } {
  const usd = (value: number) => `$${Math.round(value).toLocaleString("en-US")}`;
  return { spent: spent === null ? "—" : usd(spent), cap: cap ? usd(cap) : null, share: spent !== null && cap ? spent / cap : null };
}
