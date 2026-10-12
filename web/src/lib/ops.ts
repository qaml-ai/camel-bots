import type { OpsBot, OpsHour, OpsRange, OpsSignup, OpsUser } from "@/api";

/**
 * The team's dashboard's figures (`/ops`), from /ops/mcp's rows: the same definitions as the claude.ai dashboard it
 * replaces. "Outside" is everyone but the team's accounts (OPS_MCP_USERS and operator-made ones, `team` in the rows).
 * "Used" is the tools' (src/ops/queries.ts USAGE_SQL): events in which a bot did something, seen or quiet (it saved data,
 * called an outside service or used AI without posting), never messages it only saw.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const outside = <T extends { team: boolean }>(rows: T[]): T[] => rows.filter((row) => !row.team);

/** Outside bots' events of the last 7 days from before what bots did was recorded: in no usage figure (0 from an older node). */
export const untracked7d = (bots: OpsBot[]) => outside(bots).reduce((sum, bot) => sum + (bot.untracked_7d ?? 0), 0);

export interface Kpis {
  /** Outside accounts. */
  signups: number;
  /** Of them, with a bot. */
  built: number;
  /** Of them, with a published (live) bot. */
  published: number;
  /** Outside bots used in the last 7 days (events_7d: used events, quiet ones included), and how many times. */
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
  return `${count(k.signups)} outside people have signed up; ${count(k.published)} published a bot and ${count(k.activeBots)} of their bots were used ${count(k.events)} times this week.${tokens}`;
}

export interface FunnelStep {
  step: string;
  users: number;
  /** Of the step before (null for the first, or when the one before had none). */
  share: number | null;
  /** Whether this step loses the most people of any (and loses some). */
  worst: boolean;
}

/**
 * Outside accounts at each step: signed up, made a bot, published one, a bot used in the last 7 days (events_7d, quiet
 * use included).
 */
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

/** The Bot activity chart's ranges: hourly bars for a day or a week (its time-of-day rhythm), daily bars past that. */
export const ACTIVITY_RANGES = [
  { key: "24h", label: "24 hours", range: { by: "hour", hours: 24 } },
  { key: "7d", label: "7 days", range: { by: "hour", hours: 168 } },
  { key: "30d", label: "30 days", range: { by: "day", days: 30 } },
  { key: "90d", label: "90 days", range: { by: "day", days: 90 } },
] as const satisfies ReadonlyArray<{ key: string; label: string; range: OpsRange }>;
export type ActivityRangeKey = (typeof ACTIVITY_RANGES)[number]["key"];

/**
 * What the chart stacks: used events (events_hourly's `used`, src/ops/queries.ts USAGE_SQL) by what the bot did, in
 * this order from the bottom. A kind not named here is "other". Quiet use (events_hourly's `quiet`: a message, reaction,
 * join or schedule the bot worked on without posting) is a group of its own, whatever its kind, and counts as use. An
 * agent's turns and tool calls are AI work, a layer of their own: the event that started them is here already.
 */
export const ACTIVITY_GROUPS = [
  { key: "commands", label: "Commands and buttons", kinds: ["command", "interaction"] },
  { key: "messages", label: "Responded to messages", kinds: ["message", "reaction"] },
  { key: "quiet", label: "Worked quietly", kinds: [] },
  { key: "schedules", label: "Scheduled posts", kinds: ["schedule"] },
  { key: "members", label: "Joins and leaves", kinds: ["member"] },
  { key: "other", label: "Other", kinds: [] },
] as const;
export type ActivityGroup = (typeof ACTIVITY_GROUPS)[number]["key"];
const groupOf = (kind: string): ActivityGroup => ACTIVITY_GROUPS.find((group) => (group.kinds as readonly string[]).includes(kind))?.key ?? "other";

export interface ActivityBar {
  /** The hour's or the UTC day's start, ms. */
  at: number;
  /** Used events that ran ok, by group (quiet ones in `quiet`). */
  used: Record<ActivityGroup, number>;
  /** Agents' turns and tool calls: in no usage figure. */
  ai: number;
  /** Every failed event, whatever it was. */
  failed: number;
  /** Events the bot ran on and did nothing visible for. */
  heard: number;
}

export interface Activity {
  bars: ActivityBar[];
  /** The groups with any used event in the range, in ACTIVITY_GROUPS' order: the legend's. */
  groups: ActivityGroup[];
  /** Events in the range from before what bots did was recorded (or from an older node, which doesn't say): in no bar. */
  untracked: number;
}

const emptyBar = (at: number): ActivityBar => ({ at, used: Object.fromEntries(ACTIVITY_GROUPS.map((group) => [group.key, 0])) as Record<ActivityGroup, number>, ai: 0, failed: 0, heard: 0 });

/**
 * Outside bots' events over `range`, oldest first, one bar per UTC hour (or UTC day), the current one last and ones
 * with none 0: used events by group (quiet use its own), AI work, failures, and what bots only heard. A row without
 * `used` (an older node's) is untracked, one without `quiet` (a node from before it) has none (its quiet work is in
 * heard), and by day a row not at a UTC midnight (an older node answers hours whatever it is asked) is left out.
 */
export function activity(rows: OpsHour[], range: OpsRange, now = Date.now()): Activity {
  const step = range.by === "day" ? DAY : HOUR;
  const length = range.by === "day" ? range.days : range.hours;
  const by = new Map<number, ActivityBar>();
  const seen = new Set<ActivityGroup>();
  let untracked = 0;
  const last = Math.floor(now / step) * step;
  const first = last - (length - 1) * step;
  for (const row of rows) {
    const at = Date.parse(row.hour);
    if (row.team || at < first || at > last || at % step !== 0) continue;
    const bar = by.get(at) ?? emptyBar(at);
    bar.failed += row.failed;
    by.set(at, bar);
    if (row.used === undefined) {
      untracked += row.ok;
      continue;
    }
    const group = groupOf(row.kind);
    bar.used[group] += row.used;
    if (row.used) seen.add(group);
    bar.used.quiet += row.quiet ?? 0;
    if (row.quiet) seen.add("quiet");
    bar.ai += row.ai ?? 0;
    bar.heard += row.heard ?? 0;
    untracked += row.untracked ?? 0;
  }
  return {
    bars: Array.from({ length }, (_, index) => by.get(first + index * step) ?? emptyBar(first + index * step)),
    groups: ACTIVITY_GROUPS.map((group) => group.key).filter((key) => seen.has(key)),
    untracked,
  };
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
